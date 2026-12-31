package state

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ErrPendingBatchExists is returned by CreatePendingBatchTx when a row already
// exists in pending_batch (an earlier issued batch has not been committed yet).
// The existing batch is never overwritten.
var ErrPendingBatchExists = errors.New("pending batch already exists (uncommitted batch in pending_batch)")

// ErrPendingBatchSeqMismatch is returned by CommitPendingBatchPublishedTx when
// the pending batch's batch_seq differs from expectedBatchSeq. The transaction
// rolls back without applying hashes or deleting pending_batch.
var ErrPendingBatchSeqMismatch = errors.New("pending batch batch_seq does not match expected batch_seq")

// HashDelta describes one row-hash change of an issued changes batch.
//
// Hash == "" means DELETE the fingerprint for (Table, RecordID) from
// snapshot_row_hash; any non-empty Hash means upsert that hash.
// JSON tags match snapshot.HashDelta ("table", "recordId", "hash") so field-by-
// field and direct struct conversions are both compatible.
type HashDelta struct {
	Table    string `json:"table"`
	RecordID string `json:"recordId"`
	Hash     string `json:"hash"`
}

// PendingBatch mirrors the single outbox row (id = 1) in pending_batch.
//
// HashDeltas is serialized to / deserialized from the hash_delta_json column as
// a JSON array ([]HashDelta). It is never marshaled as a top-level struct.
type PendingBatch struct {
	BatchSeq      int64
	ObjectKey     string
	EnvelopeBytes []byte
	HashDeltas    []HashDelta
	CreatedAt     int64
}

// LoadAllRowHashes reads all snapshot_row_hash rows and returns a non-nil map
// keyed by table_name + "\x00" + record_id (identical format to
// snapshot.RowKey(table, recordID); concatenated inline here so package state
// does not import package snapshot).
//
// Outside WithTx ONLY: queries s.db directly. Never call inside a WithTx
// callback (MaxOpenConns(1) + non-reentrant mutex would deadlock).
func (s *Store) LoadAllRowHashes(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT table_name, record_id, row_hash FROM snapshot_row_hash`)
	if err != nil {
		return nil, fmt.Errorf("state: query snapshot_row_hash: %w", err)
	}
	defer rows.Close()

	out := make(map[string]string)
	for rows.Next() {
		var tableName, recordID, rowHash string
		if err := rows.Scan(&tableName, &recordID, &rowHash); err != nil {
			return nil, fmt.Errorf("state: scan snapshot_row_hash: %w", err)
		}
		out[tableName+"\x00"+recordID] = rowHash
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("state: iterate snapshot_row_hash: %w", err)
	}
	return out, nil
}

const pendingBatchSelectCols = `batch_seq, object_key, envelope_bytes, hash_delta_json, created_at`

type rowQuerier interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func queryPendingBatch(ctx context.Context, q rowQuerier) (*PendingBatch, error) {
	row := q.QueryRowContext(ctx,
		`SELECT `+pendingBatchSelectCols+` FROM pending_batch WHERE id = 1`)
	pb, err := scanPendingBatch(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("state: query pending_batch: %w", err)
	}
	return pb, nil
}

func scanPendingBatch(scanner interface{ Scan(dest ...any) error }) (*PendingBatch, error) {
	var (
		pb         PendingBatch
		rawEnv     []byte
		rawDeltaJS string
	)
	if err := scanner.Scan(&pb.BatchSeq, &pb.ObjectKey, &rawEnv, &rawDeltaJS, &pb.CreatedAt); err != nil {
		return nil, err
	}

	// Copy envelope bytes so the returned slice never aliases driver memory
	// (make guarantees non-nil even for an empty blob).
	pb.EnvelopeBytes = make([]byte, len(rawEnv))
	copy(pb.EnvelopeBytes, rawEnv)

	pb.HashDeltas = []HashDelta{}
	trimmed := strings.TrimSpace(rawDeltaJS)
	if trimmed != "" {
		var deltas []HashDelta
		if err := json.Unmarshal([]byte(trimmed), &deltas); err != nil {
			return nil, fmt.Errorf("state: parse hash_delta_json: %w", err)
		}
		if deltas != nil {
			pb.HashDeltas = deltas
		}
	}
	return &pb, nil
}

// GetPendingBatch returns the current pending_batch row (id = 1) or (nil, nil)
// when no batch is pending. HashDeltas and EnvelopeBytes are always non-nil on a
// returned batch, and EnvelopeBytes is a fresh copy.
//
// Outside WithTx ONLY: queries s.db directly. Use GetPendingBatchTx inside a
// WithTx callback.
func (s *Store) GetPendingBatch(ctx context.Context) (*PendingBatch, error) {
	return queryPendingBatch(ctx, s.db)
}

// GetPendingBatchTx returns the pending_batch row (id = 1) using ONLY the
// provided tx, so it is safe to call INSIDE a WithTx callback (never opens a new
// transaction or touches s.db). Returns (nil, nil) when no row exists.
func GetPendingBatchTx(ctx context.Context, tx *sql.Tx) (*PendingBatch, error) {
	if tx == nil {
		return nil, errors.New("state: GetPendingBatchTx called with nil tx")
	}
	return queryPendingBatch(ctx, tx)
}

// GetPendingBatchTx is the *Store method form of package-level GetPendingBatchTx.
// Safe inside WithTx because it only uses the passed tx.
func (s *Store) GetPendingBatchTx(ctx context.Context, tx *sql.Tx) (*PendingBatch, error) {
	return GetPendingBatchTx(ctx, tx)
}

// CreatePendingBatchTx atomically creates the single pending_batch row inside
// ONE internally opened s.WithTx transaction:
//  1. Checks SELECT batch_seq FROM pending_batch WHERE id = 1 on tx: if a row
//     already exists, returns ErrPendingBatchExists and rolls back (never
//     overwrites an uncommitted batch).
//  2. Inserts (id=1, batch_seq, object_key, envelope_bytes, hash_delta_json,
//     created_at). nil HashDeltas is marshaled as "[]" (never "null");
//     CreatedAt == 0 defaults to time.Now().Unix().
//  3. Upserts daemon_meta last_issued_batch_seq = pb.BatchSeq via direct SQL on
//     tx (does NOT touch last_published_batch_seq, last_changes_key, or
//     snapshot_row_hash).
//
// Despite the "Tx" suffix in the spec name, this method takes NO *sql.Tx: it
// opens its own WithTx. MUST NOT be called inside another WithTx callback.
func (s *Store) CreatePendingBatchTx(ctx context.Context, pb PendingBatch) error {
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		var existingSeq int64
		err := tx.QueryRowContext(ctx,
			`SELECT batch_seq FROM pending_batch WHERE id = 1`).Scan(&existingSeq)
		if err == nil {
			return ErrPendingBatchExists
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("state: check existing pending_batch: %w", err)
		}

		deltas := pb.HashDeltas
		if deltas == nil {
			deltas = []HashDelta{}
		}
		deltaJSON, err := json.Marshal(deltas)
		if err != nil {
			return fmt.Errorf("state: marshal hash_delta_json: %w", err)
		}

		envBytes := pb.EnvelopeBytes
		if envBytes == nil {
			// envelope_bytes is NOT NULL: bind an empty blob rather than NULL.
			envBytes = []byte{}
		}
		createdAt := pb.CreatedAt
		if createdAt == 0 {
			createdAt = time.Now().Unix()
		}

		if _, err := tx.ExecContext(ctx,
			`INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
			 VALUES (1, ?, ?, ?, ?, ?)`,
			pb.BatchSeq, pb.ObjectKey, envBytes, string(deltaJSON), createdAt); err != nil {
			return fmt.Errorf("state: insert pending_batch: %w", err)
		}

		if _, err := tx.ExecContext(ctx,
			`INSERT INTO daemon_meta ("key", "value") VALUES ('last_issued_batch_seq', ?)
			 ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"`,
			strconv.FormatInt(pb.BatchSeq, 10)); err != nil {
			return fmt.Errorf("state: update last_issued_batch_seq: %w", err)
		}
		return nil
	})
}

// CommitPendingBatchPublishedTx atomically commits the pending batch as
// published inside ONE internally opened s.WithTx transaction:
//  1. Reads pending_batch (id = 1) on tx. If absent, returns (false, nil)
//     (commits a no-op transaction; idempotent on repeated calls).
//  2. If batch_seq != expectedBatchSeq, returns (false, wrapped
//     ErrPendingBatchSeqMismatch) and rolls back — nothing is changed.
//  3. Parses hash_delta_json and applies each HashDelta to snapshot_row_hash on
//     tx (Hash == "" -> DELETE, else INSERT ... ON CONFLICT DO UPDATE).
//  4. Upserts daemon_meta last_published_batch_seq = batch_seq and
//     last_changes_key = object_key on tx.
//  5. DELETE FROM pending_batch WHERE id = 1 on tx, then commits -> (true, nil).
//
// Any error (including malformed hash_delta_json) rolls back ALL changes.
//
// Despite the "Tx" suffix in the spec name, this method takes NO *sql.Tx: it
// opens its own WithTx. MUST NOT be called inside another WithTx callback.
func (s *Store) CommitPendingBatchPublishedTx(ctx context.Context, expectedBatchSeq int64) (applied bool, err error) {
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		var (
			batchSeq     int64
			objectKey    string
			rawDeltaJSON string
		)
		err := tx.QueryRowContext(ctx,
			`SELECT batch_seq, object_key, hash_delta_json FROM pending_batch WHERE id = 1`).
			Scan(&batchSeq, &objectKey, &rawDeltaJSON)
		if errors.Is(err, sql.ErrNoRows) {
			// Nothing pending: idempotent no-op, commit and report applied=false.
			return nil
		}
		if err != nil {
			return fmt.Errorf("state: read pending_batch for commit: %w", err)
		}

		if batchSeq != expectedBatchSeq {
			return fmt.Errorf("%w: expected %d, found %d", ErrPendingBatchSeqMismatch, expectedBatchSeq, batchSeq)
		}

		deltas := []HashDelta{}
		if trimmed := strings.TrimSpace(rawDeltaJSON); trimmed != "" {
			if err := json.Unmarshal([]byte(trimmed), &deltas); err != nil {
				return fmt.Errorf("state: parse pending hash_delta_json for commit: %w", err)
			}
		}

		if len(deltas) > 0 {
			upsertStmt, err := tx.PrepareContext(ctx,
				`INSERT INTO snapshot_row_hash (table_name, record_id, row_hash) VALUES (?, ?, ?)
				 ON CONFLICT(table_name, record_id) DO UPDATE SET row_hash = excluded.row_hash`)
			if err != nil {
				return fmt.Errorf("state: prepare snapshot_row_hash upsert: %w", err)
			}
			defer upsertStmt.Close()

			deleteStmt, err := tx.PrepareContext(ctx,
				`DELETE FROM snapshot_row_hash WHERE table_name = ? AND record_id = ?`)
			if err != nil {
				return fmt.Errorf("state: prepare snapshot_row_hash delete: %w", err)
			}
			defer deleteStmt.Close()

			for _, d := range deltas {
				if d.Hash == "" {
					if _, err := deleteStmt.ExecContext(ctx, d.Table, d.RecordID); err != nil {
						return fmt.Errorf("state: delete snapshot_row_hash (%s, %s): %w", d.Table, d.RecordID, err)
					}
				} else {
					if _, err := upsertStmt.ExecContext(ctx, d.Table, d.RecordID, d.Hash); err != nil {
						return fmt.Errorf("state: upsert snapshot_row_hash (%s, %s): %w", d.Table, d.RecordID, err)
					}
				}
			}
		}

		if _, err := tx.ExecContext(ctx,
			`INSERT INTO daemon_meta ("key", "value") VALUES ('last_published_batch_seq', ?)
			 ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"`,
			strconv.FormatInt(batchSeq, 10)); err != nil {
			return fmt.Errorf("state: update last_published_batch_seq: %w", err)
		}

		if _, err := tx.ExecContext(ctx,
			`INSERT INTO daemon_meta ("key", "value") VALUES ('last_changes_key', ?)
			 ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"`,
			objectKey); err != nil {
			return fmt.Errorf("state: update last_changes_key: %w", err)
		}

		if _, err := tx.ExecContext(ctx,
			`DELETE FROM pending_batch WHERE id = 1`); err != nil {
			return fmt.Errorf("state: delete committed pending_batch: %w", err)
		}

		applied = true
		return nil
	})
	if err != nil {
		return false, err
	}
	return applied, nil
}
