package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Well-known daemon_meta keys.
const (
	metaKeyLastIssuedBatchSeq        = "last_issued_batch_seq"
	metaKeyLastPublishedBatchSeq     = "last_published_batch_seq"
	metaKeyLastChangesKey            = "last_changes_key"
	metaKeyStateDBRestoredFromBackup = "state_db_restored_from_backup"
)

// All methods in this file query s.db directly (one round trip, no WithTx) and
// MUST be called OUTSIDE WithTx callbacks — calling them inside WithTx would
// deadlock on Store's non-reentrant mutex / MaxOpenConns(1). Inside WithTx write
// raw SQL on the passed *sql.Tx directly (as batch.go does).

// GetMeta returns the value for key in daemon_meta. The bool is true when the
// row exists (even if value == "") and false when absent ("", false, nil).
//
// Outside WithTx ONLY.
func (s *Store) GetMeta(ctx context.Context, key string) (string, bool, error) {
	var value string
	err := s.db.QueryRowContext(ctx,
		`SELECT value FROM daemon_meta WHERE "key" = ?`, key).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("state: get meta %q: %w", key, err)
	}
	return value, true, nil
}

// SetMeta upserts key -> value in daemon_meta.
// Outside WithTx ONLY.
func (s *Store) SetMeta(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO daemon_meta ("key", "value") VALUES (?, ?)
		 ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"`,
		key, value)
	if err != nil {
		return fmt.Errorf("state: set meta %q: %w", key, err)
	}
	return nil
}

// DeleteMeta removes key from daemon_meta. Deleting a missing key is a no-op.
// Outside WithTx ONLY.
func (s *Store) DeleteMeta(ctx context.Context, key string) error {
	_, err := s.db.ExecContext(ctx,
		`DELETE FROM daemon_meta WHERE "key" = ?`, key)
	if err != nil {
		return fmt.Errorf("state: delete meta %q: %w", key, err)
	}
	return nil
}

// GetMetaInt reads key as a base-10 int64. Missing or empty/whitespace-only
// values return (0, nil). A non-empty value that is not a valid int64 returns
// an error (callers should treat corrupt numeric cursors as fatal/inspectable).
// Outside WithTx ONLY.
func (s *Store) GetMetaInt(ctx context.Context, key string) (int64, error) {
	value, ok, err := s.GetMeta(ctx, key)
	if err != nil {
		return 0, err
	}
	if !ok || strings.TrimSpace(value) == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("state: parse meta %q value %q as int64: %w", key, value, err)
	}
	return n, nil
}

// SetMetaInt stores val in daemon_meta as a base-10 string.
// Outside WithTx ONLY.
func (s *Store) SetMetaInt(ctx context.Context, key string, val int64) error {
	return s.SetMeta(ctx, key, strconv.FormatInt(val, 10))
}

// GetBatchCursors fetches last_issued_batch_seq, last_published_batch_seq and
// last_changes_key from daemon_meta in ONE query (single round trip).
//
// Missing or empty int keys default to 0; invalid non-empty int values return an
// error. Missing last_changes_key defaults to "".
// Outside WithTx ONLY.
func (s *Store) GetBatchCursors(ctx context.Context) (issued, published int64, lastChangesKey string, err error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT "key", "value" FROM daemon_meta
		 WHERE "key" IN ('last_issued_batch_seq', 'last_published_batch_seq', 'last_changes_key')`)
	if err != nil {
		return 0, 0, "", fmt.Errorf("state: query batch cursors: %w", err)
	}
	defer rows.Close()

	vals := make(map[string]string, 3)
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return 0, 0, "", fmt.Errorf("state: scan batch cursor row: %w", err)
		}
		vals[k] = v
	}
	if err := rows.Err(); err != nil {
		return 0, 0, "", fmt.Errorf("state: iterate batch cursor rows: %w", err)
	}

	parseSeq := func(key string) (int64, error) {
		v, ok := vals[key]
		if !ok || strings.TrimSpace(v) == "" {
			return 0, nil
		}
		n, perr := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		if perr != nil {
			return 0, fmt.Errorf("state: parse meta %q value %q as int64: %w", key, v, perr)
		}
		return n, nil
	}

	issued, err = parseSeq(metaKeyLastIssuedBatchSeq)
	if err != nil {
		return 0, 0, "", err
	}
	published, err = parseSeq(metaKeyLastPublishedBatchSeq)
	if err != nil {
		return 0, 0, "", err
	}
	return issued, published, vals[metaKeyLastChangesKey], nil
}

// IsStateDBRestoredFromBackup reports whether daemon_meta's
// state_db_restored_from_backup key equals the exact string "true".
// Outside WithTx ONLY.
func (s *Store) IsStateDBRestoredFromBackup(ctx context.Context) (bool, error) {
	v, ok, err := s.GetMeta(ctx, metaKeyStateDBRestoredFromBackup)
	if err != nil {
		return false, err
	}
	return ok && v == "true", nil
}

// SetStateDBRestoredFromBackup sets state_db_restored_from_backup to "true" or
// "false" (stored explicitly so the key remains inspectable; IsStateDBRestoredFromBackup
// returns false for "false"). Use DeleteMeta to remove the key entirely.
// Outside WithTx ONLY.
func (s *Store) SetStateDBRestoredFromBackup(ctx context.Context, v bool) error {
	return s.SetMeta(ctx, metaKeyStateDBRestoredFromBackup, strconv.FormatBool(v))
}
