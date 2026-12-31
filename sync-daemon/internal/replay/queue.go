package replay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

const c08ReplayBatchSize = 50

// OutboxCandidate is one validated outbox envelope queued for replay in current epoch.
type OutboxCandidate struct {
	OutboxKey string
	DeviceID  string
	Seq       int64
	Envelope  protocol.OutboxEnvelope
}

// BuildCandidateQueue lists all outbox/<dev>/<12-digit seq>.json objects, filters
// out ledger hits (deleting their residual outbox objects) and in_flight hits, and
// returns candidates sorted by (deviceID string asc, numeric seq asc).
//
// Bucket outbox deletion rule for in_flight hits (conservative): delete ONLY when
// in_flight is stage='transaction' AND state='unknown' with non-empty payload_json
// (the finalPayload is already durable in state.db). picture_upload-stage rows keep
// the bucket outbox because C09/C07 picture recovery relies on the original envelope.
//
// picDeps is accepted for signature compatibility; picture staging runs after
// candidate queue construction and precheck in RunReplayStage.
func BuildCandidateQueue(ctx context.Context, deps ReplayDeps, picDeps *PictureDeps) ([]OutboxCandidate, error) {
	_ = picDeps
	if deps.Store == nil || deps.S3 == nil {
		return nil, errors.New("replay: BuildCandidateQueue: nil Store or S3 dependency")
	}

	objs, err := deps.S3.ListObjects(ctx, "outbox/", "")
	if err != nil {
		return nil, fmt.Errorf("replay: list outbox objects: %w", err)
	}

	candidates := make([]OutboxCandidate, 0, len(objs))
	for _, obj := range objs {
		key := obj.Key
		dev, seq, ok := s3.ParseOutboxKey(key)
		if !ok || !strings.HasPrefix(key, "outbox/") {
			c08Warnf(deps, "skipping non-standard outbox key %q", key)
			continue
		}

		led, lErr := deps.Store.GetLedger(ctx, dev, seq)
		if lErr != nil {
			return nil, fmt.Errorf("replay: GetLedger for %s/%d: %w", dev, seq, lErr)
		}
		if led != nil {
			// Ledger conclusion already exists -> never requeue; clean residual outbox.
			if dErr := deps.S3.DeleteObject(ctx, key); dErr != nil {
				c08Warnf(deps, "DELETE ledger-hit residual outbox %s failed: %v", key, dErr)
			}
			continue
		}

		inf, iErr := deps.Store.GetInFlight(ctx, dev, seq)
		if iErr != nil {
			return nil, fmt.Errorf("replay: GetInFlight for %s/%d: %w", dev, seq, iErr)
		}
		if inf != nil {
			if inf.Stage == protocol.StageTransaction && inf.State == protocol.StateUnknown && strings.TrimSpace(inf.PayloadJSON) != "" {
				if dErr := deps.S3.DeleteObject(ctx, key); dErr != nil {
					c08Warnf(deps, "DELETE transaction-unknown residual outbox %s failed: %v", key, dErr)
				}
			}
			continue
		}

		raw, gErr := deps.S3.GetObject(ctx, key)
		if gErr != nil {
			if errors.Is(gErr, s3.ErrNotFound) {
				continue
			}
			c08Warnf(deps, "GET outbox %s failed, skipping this round: %v", key, gErr)
			continue
		}
		var env protocol.OutboxEnvelope
		if uErr := json.Unmarshal(raw, &env); uErr != nil {
			c08Warnf(deps, "skipping malformed outbox JSON %s: %v", key, uErr)
			continue
		}
		if env.Seq != seq {
			c08Warnf(deps, "skipping outbox %s: envelope seq %d != key seq %d", key, env.Seq, seq)
			continue
		}
		if env.DeviceID != dev {
			c08Warnf(deps, "skipping outbox %s: envelope deviceId %q != key deviceId %q", key, env.DeviceID, dev)
			continue
		}
		if env.Epoch != deps.Epoch {
			// Never replay across epochs; leave object untouched for owner/ops.
			c08Warnf(deps, "skipping outbox %s: envelope epoch %d != current epoch %d", key, env.Epoch, deps.Epoch)
			continue
		}

		candidates = append(candidates, OutboxCandidate{
			OutboxKey: key,
			DeviceID:  dev,
			Seq:       seq,
			Envelope:  env,
		})
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].DeviceID != candidates[j].DeviceID {
			return candidates[i].DeviceID < candidates[j].DeviceID
		}
		return candidates[i].Seq < candidates[j].Seq
	})
	return candidates, nil
}

// FailWithoutPost writes a deterministic failed conclusion for an outbox envelope
// that must never be POSTed (e.g. MODIFY_BALANCE precheck blocker). It commits the
// failed replay_ledger row with the complete failed ack_body (and deletes any
// matching in_flight row) in one transaction, then PUTs the failed ack (when newly
// inserted) and DELETEs the bucket outbox object.
func FailWithoutPost(ctx context.Context, deps ReplayDeps, env protocol.OutboxEnvelope, code string, errorCode int64, message string) error {
	if deps.Store == nil || deps.S3 == nil {
		return errors.New("replay: FailWithoutPost: nil Store or S3 dependency")
	}
	nowSec := c08NowSec(deps)
	epoch := deps.Epoch
	if epoch == 0 {
		epoch = env.Epoch
	}
	ack := protocol.NewFailedAck(epoch, env.DeviceID, env.Seq, env.LocalID, env.RelatedLocalID, code, errorCode, message)
	ack.ReplayedAt = nowSec
	ackJSON, mErr := json.Marshal(ack)
	if mErr != nil {
		return fmt.Errorf("replay: FailWithoutPost marshal ack: %w", mErr)
	}

	payloadHash := env.PayloadHash
	if payloadHash == "" {
		if rawPayload, err := json.Marshal(env.Payload); err == nil {
			payloadHash = c07sha256Hex(rawPayload)
		}
	}

	entry := state.LedgerEntry{
		DeviceID:           env.DeviceID,
		Seq:                env.Seq,
		LocalID:            env.LocalID,
		RelatedLocalID:     c08DerefStr(env.RelatedLocalID),
		Status:             protocol.StatusFailed,
		Code:               code,
		ErrorCode:          errorCode,
		ErrorMessage:       message,
		PayloadHash:        payloadHash,
		RowIDsJSON:         "{}",
		AckBody:            string(ackJSON),
		UploadedPictureIDs: "[]",
		ReplayedAt:         nowSec,
		Confirmed:          false,
	}
	inserted, cErr := deps.Store.CommitDeterminedLedger(ctx, entry)
	if cErr != nil {
		return fmt.Errorf("replay: FailWithoutPost commit ledger %s/%d: %w", env.DeviceID, env.Seq, cErr)
	}

	if inserted {
		ackKey := s3.AckKey(env.DeviceID, env.Seq)
		if _, pErr := deps.S3.PutObject(ctx, ackKey, ackJSON, "application/json"); pErr != nil {
			c08Warnf(deps, "FailWithoutPost PUT ack %s failed (ledger holds ack_body): %v", ackKey, pErr)
		}
	}
	// Ledger ack_body is durable -> bucket outbox can always be deleted.
	obKey := s3.OutboxKey(env.DeviceID, env.Seq)
	if dErr := deps.S3.DeleteObject(ctx, obKey); dErr != nil {
		c08Warnf(deps, "FailWithoutPost DELETE outbox %s failed: %v", obKey, dErr)
	}
	return nil
}

// RunReplayStage executes the full §7.3 outbox replay stage for the current epoch:
// candidate queue -> disaster-recovery guard OR (MODIFY_BALANCE precheck -> C07
// picture staging -> serial POST in sub-batches of up to 50 with one unified D14
// readback per sub-batch). Callers (C14) must hold the daemon flock; an unknown
// outcome sets BatchResult.UnknownStopped and stops new POSTs without returning an
// error so outer daemon steps 4/5 (changes & D15 ack repair) still run.
func RunReplayStage(ctx context.Context, deps ReplayDeps) (BatchResult, error) {
	var total BatchResult
	if deps.Store == nil || deps.S3 == nil || deps.API == nil {
		return total, errors.New("replay: RunReplayStage: nil Store, S3, or API dependency")
	}

	candidates, err := BuildCandidateQueue(ctx, deps, nil)
	if err != nil {
		return total, err
	}
	if len(candidates) == 0 {
		return total, nil
	}

	// Disaster-recovery protection (§8.4.3): restored state.db may miss recent ledger
	// rows. Never POST; park every unhit candidate in in_flight(state='unknown') for
	// C09 read-only snapshot verification.
	restored, rErr := deps.Store.IsStateDBRestoredFromBackup(ctx)
	if rErr != nil {
		return total, fmt.Errorf("replay: IsStateDBRestoredFromBackup: %w", rErr)
	}
	if restored {
		for _, cand := range candidates {
			env := cand.Envelope
			payloadCopy := make(map[string]any, len(env.Payload)+1)
			for k, v := range env.Payload {
				payloadCopy[k] = v
			}
			if cs, ok := payloadCopy["clientSessionId"].(string); !ok || strings.TrimSpace(cs) == "" {
				payloadCopy["clientSessionId"] = env.ClientSessionID
			}
			reqTimeSec, tErr := ExtractPayloadTimeSec(payloadCopy)
			if tErr != nil {
				c08Warnf(deps, "restored-mode candidate %s: invalid payload time: %v", cand.OutboxKey, tErr)
				continue
			}
			payloadJSON, mErr := json.Marshal(payloadCopy)
			if mErr != nil {
				c08Warnf(deps, "restored-mode candidate %s: marshal payload failed: %v", cand.OutboxKey, mErr)
				continue
			}
			now := c08NowSec(deps)
			_, cErr := deps.Store.ClaimInFlight(ctx, state.InFlight{
				DeviceID:        env.DeviceID,
				Seq:             env.Seq,
				LocalID:         env.LocalID,
				RelatedLocalID:  c08DerefStr(env.RelatedLocalID),
				Stage:           protocol.StageTransaction,
				State:           protocol.StateUnknown,
				ClientSessionID: env.ClientSessionID,
				ReqTimeSec:      reqTimeSec,
				KnownServerID:   "",
				SubmittedAt:     now,
				PayloadJSON:     string(payloadJSON),
				PayloadHash:     c07sha256Hex(payloadJSON),
				CreatedAt:       now,
				UpdatedAt:       now,
			})
			if cErr != nil {
				return total, fmt.Errorf("replay: restored-mode claim in_flight %s/%d: %w", env.DeviceID, env.Seq, cErr)
			}
		}
		return total, nil
	}

	// One precheck snapshot for MODIFY_BALANCE constraints (taken BEFORE any POST;
	// the D14 readback snapshot is loaded separately in FlushSuccessRecords after POSTs).
	if deps.LoadSnapshot == nil {
		return total, errors.New("replay: RunReplayStage: nil LoadSnapshot dependency")
	}
	snap, sErr := deps.LoadSnapshot(ctx)
	if sErr != nil {
		return total, fmt.Errorf("replay: precheck LoadSnapshot failed, skipping round: %w", sErr)
	}
	liteRows := c08ModifyBalanceRows(snap)

	picDeps := &PictureDeps{Store: deps.Store, S3: deps.S3, API: deps.API, Now: deps.Now}
	readyBatch := make([]PreparedItem, 0, c08ReplayBatchSize)

	flushReady := func() (bool, error) {
		if len(readyBatch) == 0 {
			return false, nil
		}
		subRes, subErr := ExecutePreparedBatch(ctx, deps, readyBatch)
		readyBatch = readyBatch[:0]
		total.SuccessCount += subRes.SuccessCount
		total.FailedCount += subRes.FailedCount
		if subRes.UnknownStopped {
			total.UnknownStopped = true
			if total.FirstUnknownRef == "" {
				total.FirstUnknownRef = subRes.FirstUnknownRef
			}
		}
		if subErr != nil {
			return false, subErr
		}
		return subRes.UnknownStopped, nil
	}

	for _, cand := range candidates {
		env := cand.Envelope
		payloadTimeSec, tErr := ExtractPayloadTimeSec(env.Payload)
		if tErr != nil {
			c08Warnf(deps, "candidate %s invalid payload time, skipping: %v", cand.OutboxKey, tErr)
			continue
		}
		srcAcct := c08PayloadString(env.Payload, "sourceAccountId")
		dstAcct := c08PayloadString(env.Payload, "destinationAccountId")

		if ezapi.ExtractModifyBalanceBlockers(liteRows, payloadTimeSec, srcAcct, dstAcct) {
			// Find max blocking MODIFY_BALANCE time to suggest the next valid second.
			thresholdMs := payloadTimeSec * 1000
			var maxBlockMs int64
			for _, r := range liteRows {
				if r.Deleted || r.Type != 1 || r.TransactionTime < thresholdMs {
					continue
				}
				if (srcAcct != "" && r.AccountID == srcAcct) || (dstAcct != "" && r.AccountID == dstAcct) {
					if r.TransactionTime > maxBlockMs {
						maxBlockMs = r.TransactionTime
					}
				}
			}
			suggestedSec := payloadTimeSec + 1
			if maxBlockMs > 0 {
				candNext := maxBlockMs/1000 + 1
				if candNext > suggestedSec {
					suggestedSec = candNext
				}
			}
			msg := fmt.Sprintf("cannot add transaction before balance modification transaction: account has MODIFY_BALANCE at %d ms; suggestedTimeSec=%d (move to at least %s)",
				maxBlockMs, suggestedSec, strconv.FormatInt(suggestedSec, 10))
			if fErr := FailWithoutPost(ctx, deps, env, protocol.CodeBeforeBalanceModification,
				int64(ezapi.ErrCodeBeforeBalanceModification), msg); fErr != nil {
				return total, fErr
			}
			total.FailedCount++
			continue
		}

		prep, picState, pErr := PreparePicturesForOutbox(ctx, *picDeps, cand.OutboxKey, env)
		if pErr != nil {
			// Local/DB error: never POST this candidate; keep round moving per candidate.
			c08Warnf(deps, "PreparePicturesForOutbox %s error, skipping candidate: %v", cand.OutboxKey, pErr)
			continue
		}
		switch picState {
		case PictureResultReady:
			readyBatch = append(readyBatch, prep)
			if len(readyBatch) >= c08ReplayBatchSize {
				stopped, fErr := flushReady()
				if fErr != nil {
					return total, fErr
				}
				if stopped {
					return total, nil
				}
			}
		case PictureResultUnknownStopped:
			// Immediate stop of the whole round: do NOT start POSTs for buffered items.
			total.UnknownStopped = true
			if total.FirstUnknownRef == "" {
				total.FirstUnknownRef = fmt.Sprintf("%s:%d", cand.DeviceID, cand.Seq)
			}
			return total, nil
		case PictureResultFailed:
			total.FailedCount++
			// Continue to next candidate.
		default:
			// PictureResultDeferredTransient or any non-ready non-stopped state: continue.
		}
	}

	if _, fErr := flushReady(); fErr != nil {
		return total, fErr
	}
	return total, nil
}

func c08ModifyBalanceRows(snap snapshot.Snapshot) []ezapi.RowDataLite {
	rows := make([]ezapi.RowDataLite, 0, len(snap[snapshot.TableTransaction]))
	for _, row := range snap[snapshot.TableTransaction] {
		if row == nil {
			continue
		}
		rows = append(rows, ezapi.RowDataLite{
			Type:            int(c08ToInt64(row["type"])),
			Deleted:         c08ToBool(row["deleted"]),
			AccountID:       c08ToIDString(row["account_id"]),
			TransactionTime: c08ToInt64(row["transaction_time"]),
		})
	}
	return rows
}

func c08PayloadString(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	return c08ToIDString(m[key])
}

func c08ToIDString(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.FormatInt(int64(x), 10)
	case json.Number:
		return strings.TrimSpace(x.String())
	case float64:
		return strconv.FormatInt(int64(x), 10)
	default:
		return ""
	}
}

func c08ToInt64(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case int:
		return int64(x)
	case float64:
		return int64(x)
	case string:
		n, _ := strconv.ParseInt(strings.TrimSpace(x), 10, 64)
		return n
	case json.Number:
		n, _ := x.Int64()
		return n
	default:
		return 0
	}
}

func c08ToBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case int64:
		return x != 0
	case int:
		return x != 0
	case float64:
		return x != 0
	case string:
		b, _ := strconv.ParseBool(strings.TrimSpace(x))
		return b
	default:
		return false
	}
}
