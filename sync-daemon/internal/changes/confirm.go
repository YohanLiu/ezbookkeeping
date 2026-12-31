package changes

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"strings"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/state"
)

// confirmLedgerChunkSize bounds bound parameters per SQLite IN clause (<=200).
const confirmLedgerChunkSize = 200

// ConfirmDeps holds the dependencies of ProcessConfirms.
type ConfirmDeps struct {
	Store *state.Store
	S3    s3.API
	API   ezapi.API
	Epoch int64
	// Now supplies current Unix seconds when needed; nil falls back to time.Now.
	Now func() int64
}

// ProcessConfirms consumes confirm/ objects in deterministic order. Callers must
// already hold the daemon flock.
//
// Per confirm object: (1) commit ledger confirmed=1 in one SQLite transaction,
// (2) delete acks, (3) for ignoredSeqs clean residual outbox and unused staging
// pictures, and only (4) delete the confirm/ object itself. Any non-NotFound
// failure in steps 2-4 aborts immediately and leaves the confirm/ object in the
// bucket for idempotent retry on the next round.
func ProcessConfirms(ctx context.Context, deps ConfirmDeps) (processed int, err error) {
	objs, err := deps.S3.ListObjects(ctx, s3.ConfirmPrefix(), "")
	if err != nil {
		return 0, fmt.Errorf("changes: list confirm objects: %w", err)
	}

	keys := make([]string, 0, len(objs))
	for _, obj := range objs {
		if strings.HasPrefix(obj.Key, s3.ConfirmPrefix()) && strings.HasSuffix(obj.Key, ".json") {
			keys = append(keys, obj.Key)
		}
	}
	sort.Strings(keys)

	for _, key := range keys {
		dev, ok := confirmDeviceFromKey(key)
		if !ok {
			log.Printf("changes: warn: skipping confirm with invalid key %q (expect confirm/<deviceId>/<file>.json)", key)
			continue
		}

		raw, err := deps.S3.GetObject(ctx, key)
		if err != nil {
			if errors.Is(err, s3.ErrNotFound) {
				continue
			}
			return processed, fmt.Errorf("changes: get confirm %q: %w", key, err)
		}

		var env protocol.ConfirmEnvelope
		if uerr := json.Unmarshal(raw, &env); uerr != nil {
			log.Printf("changes: warn: skipping malformed confirm %q: %v (left in bucket)", key, uerr)
			continue
		}
		if env.DeviceID != dev {
			log.Printf("changes: warn: skipping confirm %q: envelope deviceId %q != key deviceId %q (left in bucket)", key, env.DeviceID, dev)
			continue
		}
		if env.Epoch != deps.Epoch {
			if derr := deps.S3.DeleteObject(ctx, key); derr != nil && !errors.Is(derr, s3.ErrNotFound) {
				return processed, fmt.Errorf("changes: delete stale-epoch confirm %q: %w", key, derr)
			}
			continue
		}

		acked := normalizeConfirmSeqs(env.AckedSeqs)
		ignored := normalizeConfirmSeqs(env.IgnoredSeqs)
		union := mergeConfirmSeqs(acked, ignored)

		// 1. Commit ledger confirmation durably BEFORE touching remote objects.
		if len(union) > 0 {
			err := deps.Store.WithTx(ctx, func(tx *sql.Tx) error {
				for start := 0; start < len(union); start += confirmLedgerChunkSize {
					end := start + confirmLedgerChunkSize
					if end > len(union) {
						end = len(union)
					}
					chunk := union[start:end]
					args := make([]any, 0, len(chunk)+1)
					args = append(args, dev)
					placeholders := make([]string, len(chunk))
					for i, seq := range chunk {
						args = append(args, seq)
						placeholders[i] = "?"
					}
					q := `UPDATE replay_ledger SET confirmed = 1 WHERE device_id = ? AND seq IN (` +
						strings.Join(placeholders, ",") + `)`
					if _, eerr := tx.ExecContext(ctx, q, args...); eerr != nil {
						return eerr
					}
				}
				return nil
			})
			if err != nil {
				return processed, fmt.Errorf("changes: mark ledger confirmed for device %q: %w", dev, err)
			}
		}

		// 2. Delete acks for ackedSeqs ∪ ignoredSeqs (404 idempotent).
		for _, seq := range union {
			ackKey := s3.AckKey(dev, seq)
			if derr := deps.S3.DeleteObject(ctx, ackKey); derr != nil && !errors.Is(derr, s3.ErrNotFound) {
				return processed, fmt.Errorf("changes: delete ack %q: %w", ackKey, derr)
			}
		}

		// 3. Extra cleanup ONLY for ignoredSeqs.
		for _, seq := range ignored {
			outboxKey := s3.OutboxKey(dev, seq)
			if derr := deps.S3.DeleteObject(ctx, outboxKey); derr != nil && !errors.Is(derr, s3.ErrNotFound) {
				return processed, fmt.Errorf("changes: delete residual outbox %q: %w", outboxKey, derr)
			}

			var picJSON string
			qerr := deps.Store.DB().QueryRowContext(ctx,
				`SELECT COALESCE(uploaded_picture_ids, '[]') FROM replay_ledger WHERE device_id = ? AND seq = ?`,
				dev, seq).Scan(&picJSON)
			if errors.Is(qerr, sql.ErrNoRows) {
				continue
			}
			if qerr != nil {
				return processed, fmt.Errorf("changes: query uploaded_picture_ids for %q seq %d: %w", dev, seq, qerr)
			}
			var picIDs []string
			if uerr := json.Unmarshal([]byte(picJSON), &picIDs); uerr != nil {
				return processed, fmt.Errorf("changes: parse uploaded_picture_ids %q for %q seq %d: %w", picJSON, dev, seq, uerr)
			}
			if len(picIDs) == 0 {
				continue
			}
			if deps.API == nil {
				return processed, fmt.Errorf("changes: nil ezapi client for ignoredSeqs picture cleanup of %q seq %d", dev, seq)
			}
			res := deps.API.RemoveUnusedPicture(ctx, picIDs)
			if res.Outcome != ezapi.OutcomeSuccess {
				return processed, fmt.Errorf("changes: RemoveUnusedPicture failed for %q seq %d (outcome=%s, errorCode=%d, err=%v)",
					dev, seq, res.Outcome, res.ErrorCode, res.Err)
			}
			for _, picID := range picIDs {
				stagingKey, found, lerr := deps.Store.GetStagingKeyByServerPictureID(ctx, picID)
				if lerr != nil {
					return processed, fmt.Errorf("changes: lookup staging key for picture %q: %w", picID, lerr)
				}
				if !found || stagingKey == "" {
					continue
				}
				if derr := deps.S3.DeleteObject(ctx, stagingKey); derr != nil && !errors.Is(derr, s3.ErrNotFound) {
					return processed, fmt.Errorf("changes: delete staging picture %q: %w", stagingKey, derr)
				}
			}
		}

		// 4. Finally delete the consumed confirm object itself.
		if derr := deps.S3.DeleteObject(ctx, key); derr != nil && !errors.Is(derr, s3.ErrNotFound) {
			return processed, fmt.Errorf("changes: delete confirm %q: %w", key, derr)
		}
		processed++
	}

	return processed, nil
}

func confirmDeviceFromKey(key string) (string, bool) {
	rest, ok := strings.CutPrefix(key, s3.ConfirmPrefix())
	if !ok || !strings.HasSuffix(rest, ".json") {
		return "", false
	}
	parts := strings.Split(rest, "/")
	if len(parts) != 2 {
		return "", false
	}
	dev := parts[0]
	if !s3.ValidateDeviceID(dev) || parts[1] == "" {
		return "", false
	}
	return dev, true
}

func normalizeConfirmSeqs(seqs []int64) []int64 {
	seen := make(map[int64]struct{}, len(seqs))
	out := make([]int64, 0, len(seqs))
	for _, s := range seqs {
		if s <= 0 {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

func mergeConfirmSeqs(a, b []int64) []int64 {
	merged := make([]int64, 0, len(a)+len(b))
	merged = append(merged, a...)
	merged = append(merged, b...)
	return normalizeConfirmSeqs(merged)
}
