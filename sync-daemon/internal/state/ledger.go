package state

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ledgerSQLChunkSize bounds the number of bound parameters per SQLite IN clause
// so batch queries/updates stay well below SQLite's variable-number limit.
const ledgerSQLChunkSize = 500

// ledgerSelectCols lists the 16 replay_ledger columns in struct field order.
// Nullable columns use COALESCE so they scan directly into plain Go strings/int64
// ("" for NULL text, 0 for NULL error_code).
const ledgerSelectCols = `device_id, seq,
	COALESCE(local_id, ''), COALESCE(related_local_id, ''),
	status, COALESCE(code, ''), COALESCE(error_code, 0),
	COALESCE(error_message, ''), COALESCE(payload_hash, ''),
	COALESCE(server_id, ''), COALESCE(related_server_id, ''),
	COALESCE(row_ids_json, '{}'), ack_body, COALESCE(uploaded_picture_ids, '[]'),
	replayed_at, confirmed`

const ledgerInsertSQL = `INSERT INTO replay_ledger (
	device_id, seq, local_id, related_local_id, status, code, error_code,
	error_message, payload_hash, server_id, related_server_id,
	row_ids_json, ack_body, uploaded_picture_ids, replayed_at, confirmed
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, seq) DO NOTHING`

// LedgerEntry mirrors one row of replay_ledger (all 16 columns).
//
// NULL / empty conventions:
//   - Nullable TEXT columns (LocalID, RelatedLocalID, Code, ErrorMessage,
//     PayloadHash, ServerID, RelatedServerID) are exposed as plain strings: NULL
//     scans back as "". On insert/update, "" is bound as SQL NULL for these
//     nullable columns so DB NULL semantics (indexes, IS NULL) stay clean.
//   - ErrorCode (error_code, nullable INTEGER): NULL scans back as 0; 0 is bound
//     as SQL NULL on write (both map to 0 on read).
//   - Status ("success" or "failed") and AckBody are NOT NULL in SQLite and bound
//     verbatim. RowIDsJSON defaults to "{}" and UploadedPictureIDs defaults to
//     "[]" on insert when left "" (local copy only; caller struct is never mutated).
//   - ReplayedAt (Unix seconds) defaults to time.Now().Unix() on insert when 0.
//   - Confirmed is stored as 1/0 and scanned via confirmed != 0.
//
// RowIDsJSON holds a JSON object string of map[string][]string (e.g.
// {"transaction":["1"],"transaction_tag_index":["2"]}); use RowIDsMap /
// SetRowIDsMap or ParseRowIDsJSON to convert. UploadedPictureIDs holds a JSON
// array string of server picture IDs (e.g. ["123"]); use UploadedPictureIDsSlice.
type LedgerEntry struct {
	DeviceID           string
	Seq                int64
	LocalID            string
	RelatedLocalID     string
	Status             string
	Code               string
	ErrorCode          int64
	ErrorMessage       string
	PayloadHash        string
	ServerID           string
	RelatedServerID    string
	RowIDsJSON         string
	AckBody            string
	UploadedPictureIDs string
	ReplayedAt         int64
	Confirmed          bool
}

// ParseRowIDsJSON strictly parses a row_ids_json string into map[string][]string.
// An empty or whitespace-only string yields an empty non-nil map and nil error.
// Invalid JSON (or non-object JSON) returns an error.
func ParseRowIDsJSON(raw string) (map[string][]string, error) {
	if strings.TrimSpace(raw) == "" {
		return map[string][]string{}, nil
	}
	var m map[string][]string
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, fmt.Errorf("state: parse row_ids_json: %w", err)
	}
	if m == nil {
		m = map[string][]string{}
	}
	return m, nil
}

// ParseUploadedPictureIDsJSON strictly parses an uploaded_picture_ids JSON array
// string into a non-nil []string. Empty/whitespace input yields []string{}.
func ParseUploadedPictureIDsJSON(raw string) ([]string, error) {
	if strings.TrimSpace(raw) == "" {
		return []string{}, nil
	}
	var ids []string
	if err := json.Unmarshal([]byte(raw), &ids); err != nil {
		return nil, fmt.Errorf("state: parse uploaded_picture_ids: %w", err)
	}
	if ids == nil {
		ids = []string{}
	}
	return ids, nil
}

// RowIDsMap returns RowIDsJSON decoded as map[string][]string.
// It returns a non-nil empty map when RowIDsJSON is empty, "null", or invalid JSON;
// callers that must distinguish malformed JSON should use ParseRowIDsJSON.
func (e LedgerEntry) RowIDsMap() map[string][]string {
	m, err := ParseRowIDsJSON(e.RowIDsJSON)
	if err != nil {
		return map[string][]string{}
	}
	return m
}

// SetRowIDsMap encodes m as JSON into e.RowIDsJSON. A nil map (or marshal failure,
// which cannot occur for map[string][]string) sets "{}".
func (e *LedgerEntry) SetRowIDsMap(m map[string][]string) {
	if m == nil {
		e.RowIDsJSON = "{}"
		return
	}
	b, err := json.Marshal(m)
	if err != nil {
		e.RowIDsJSON = "{}"
		return
	}
	e.RowIDsJSON = string(b)
}

// UploadedPictureIDsSlice returns UploadedPictureIDs decoded as a non-nil []string.
// Empty, "null", or invalid JSON yields []string{}; use
// ParseUploadedPictureIDsJSON when strict error reporting is needed.
func (e LedgerEntry) UploadedPictureIDsSlice() []string {
	ids, err := ParseUploadedPictureIDsJSON(e.UploadedPictureIDs)
	if err != nil {
		return []string{}
	}
	return ids
}

func ledgerNullString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func ledgerNullInt64(v int64) any {
	if v == 0 {
		return nil
	}
	return v
}

func ledgerBoolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func scanLedgerEntry(scanner interface{ Scan(dest ...any) error }) (LedgerEntry, error) {
	var e LedgerEntry
	var confirmed int64
	err := scanner.Scan(
		&e.DeviceID, &e.Seq,
		&e.LocalID, &e.RelatedLocalID,
		&e.Status, &e.Code, &e.ErrorCode,
		&e.ErrorMessage, &e.PayloadHash,
		&e.ServerID, &e.RelatedServerID,
		&e.RowIDsJSON, &e.AckBody, &e.UploadedPictureIDs,
		&e.ReplayedAt, &confirmed,
	)
	if err != nil {
		return LedgerEntry{}, err
	}
	e.Confirmed = confirmed != 0
	return e, nil
}

func ledgerInsertArgs(e LedgerEntry) []any {
	rowIDs := e.RowIDsJSON
	if rowIDs == "" {
		rowIDs = "{}"
	}
	pics := e.UploadedPictureIDs
	if pics == "" {
		pics = "[]"
	}
	replayedAt := e.ReplayedAt
	if replayedAt == 0 {
		replayedAt = time.Now().Unix()
	}
	return []any{
		e.DeviceID, e.Seq,
		ledgerNullString(e.LocalID), ledgerNullString(e.RelatedLocalID),
		e.Status, ledgerNullString(e.Code), ledgerNullInt64(e.ErrorCode),
		ledgerNullString(e.ErrorMessage), ledgerNullString(e.PayloadHash),
		ledgerNullString(e.ServerID), ledgerNullString(e.RelatedServerID),
		rowIDs, e.AckBody, pics, replayedAt, ledgerBoolToInt(e.Confirmed),
	}
}

// GetLedger fetches one replay_ledger row by (deviceID, seq). Returns (nil, nil)
// when no row exists. Reads outside WithTx on s.db.
func (s *Store) GetLedger(ctx context.Context, deviceID string, seq int64) (*LedgerEntry, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+ledgerSelectCols+` FROM replay_ledger WHERE device_id = ? AND seq = ?`,
		deviceID, seq)
	e, err := scanLedgerEntry(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("state: get ledger: %w", err)
	}
	return &e, nil
}

// GetLedgerBatch fetches replay_ledger rows for the given seqs of one device and
// returns a non-nil map keyed by seq. Missing seqs are omitted from the map.
// An empty seqs slice returns an empty non-nil map immediately without querying.
// Queries are chunked by 500 seqs to respect SQLite variable limits.
func (s *Store) GetLedgerBatch(ctx context.Context, deviceID string, seqs []int64) (map[int64]*LedgerEntry, error) {
	out := make(map[int64]*LedgerEntry, len(seqs))
	if len(seqs) == 0 {
		return out, nil
	}

	for start := 0; start < len(seqs); start += ledgerSQLChunkSize {
		end := start + ledgerSQLChunkSize
		if end > len(seqs) {
			end = len(seqs)
		}
		chunk := seqs[start:end]

		var sb strings.Builder
		sb.WriteString(`SELECT ` + ledgerSelectCols + ` FROM replay_ledger WHERE device_id = ? AND seq IN (`)
		args := make([]any, 0, len(chunk)+1)
		args = append(args, deviceID)
		for i, seq := range chunk {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteByte('?')
			args = append(args, seq)
		}
		sb.WriteByte(')')

		rows, err := s.db.QueryContext(ctx, sb.String(), args...)
		if err != nil {
			return nil, fmt.Errorf("state: get ledger batch: %w", err)
		}
		for rows.Next() {
			e, err := scanLedgerEntry(rows)
			if err != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("state: get ledger batch scan: %w", err)
			}
			out[e.Seq] = &e
		}
		rowsErr := rows.Err()
		_ = rows.Close()
		if rowsErr != nil {
			return nil, fmt.Errorf("state: get ledger batch rows: %w", rowsErr)
		}
	}
	return out, nil
}

// HasLedgerByServerID reports whether any replay_ledger row has server_id equal
// to the given non-empty serverID (used by manual instruction A to prevent
// binding one server transaction to two local seqs, and candidate exclusion).
//
// It matches `WHERE server_id = ?` without filtering on status or confirmed
// (plan lines 1027 & 1037). An empty serverID returns (false, nil) so rows whose
// server_id is NULL/"" are never matched by accident.
func (s *Store) HasLedgerByServerID(ctx context.Context, serverID string) (bool, error) {
	if serverID == "" {
		return false, nil
	}
	var exists int
	err := s.db.QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM replay_ledger WHERE server_id = ?)`, serverID).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("state: has ledger by server_id: %w", err)
	}
	return exists != 0, nil
}

// InsertLedgerIgnoreTx inserts a replay_ledger row using the provided tx, with
// `ON CONFLICT(device_id, seq) DO NOTHING` so an existing ledger conclusion
// (status, ack_body, etc.) is NEVER overwritten.
//
// It uses ONLY the supplied tx (never s.db, s.mu, or nested WithTx), so it is
// safe to call inside s.WithTx. Returns inserted=true iff a row was inserted.
// Defaults applied to a local copy (never mutating caller's e):
// ReplayedAt==0 -> time.Now().Unix(), RowIDsJSON=="" -> "{}", UploadedPictureIDs=="" -> "[]".
func (s *Store) InsertLedgerIgnoreTx(ctx context.Context, tx *sql.Tx, e LedgerEntry) (inserted bool, err error) {
	if tx == nil {
		return false, errors.New("state: InsertLedgerIgnoreTx nil tx")
	}
	res, err := tx.ExecContext(ctx, ledgerInsertSQL, ledgerInsertArgs(e)...)
	if err != nil {
		return false, fmt.Errorf("state: insert ledger ignore: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("state: insert ledger ignore rows affected: %w", err)
	}
	return n == 1, nil
}

// InsertLedgerIgnore is a non-transactional-caller convenience wrapper around
// InsertLedgerIgnoreTx that runs its own s.WithTx (do NOT call from inside WithTx).
func (s *Store) InsertLedgerIgnore(ctx context.Context, e LedgerEntry) (bool, error) {
	inserted := false
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var err error
		inserted, err = s.InsertLedgerIgnoreTx(ctx, tx, e)
		return err
	})
	if err != nil {
		return false, err
	}
	return inserted, nil
}

// ListUnconfirmedLedgers returns all replay_ledger rows with confirmed = 0,
// ordered by device_id ASC, seq ASC. Returns a non-nil empty slice when none.
func (s *Store) ListUnconfirmedLedgers(ctx context.Context) ([]LedgerEntry, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+ledgerSelectCols+` FROM replay_ledger WHERE confirmed = 0 ORDER BY device_id ASC, seq ASC`)
	if err != nil {
		return nil, fmt.Errorf("state: list unconfirmed ledgers: %w", err)
	}
	defer rows.Close()

	out := make([]LedgerEntry, 0)
	for rows.Next() {
		e, err := scanLedgerEntry(rows)
		if err != nil {
			return nil, fmt.Errorf("state: list unconfirmed ledgers scan: %w", err)
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("state: list unconfirmed ledgers rows: %w", err)
	}
	return out, nil
}

// ListUnconfirmedLedgerSeqsByDevice returns seqs of unconfirmed (confirmed = 0)
// ledger rows for one device, ordered by seq ASC. Returns a non-nil empty slice
// when none.
func (s *Store) ListUnconfirmedLedgerSeqsByDevice(ctx context.Context, deviceID string) ([]int64, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq FROM replay_ledger WHERE confirmed = 0 AND device_id = ? ORDER BY seq ASC`, deviceID)
	if err != nil {
		return nil, fmt.Errorf("state: list unconfirmed ledger seqs: %w", err)
	}
	defer rows.Close()

	out := make([]int64, 0)
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			return nil, fmt.Errorf("state: list unconfirmed ledger seqs scan: %w", err)
		}
		out = append(out, seq)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("state: list unconfirmed ledger seqs rows: %w", err)
	}
	return out, nil
}

// MarkLedgerConfirmed sets confirmed = 1 for the given device's rows whose seq is
// in seqs. An empty seqs slice is a no-op returning nil without touching the DB.
// Runs atomically in its own WithTx (chunked by 500 seqs). Do NOT call inside WithTx.
func (s *Store) MarkLedgerConfirmed(ctx context.Context, deviceID string, seqs []int64) error {
	return s.MarkLedgerConfirmedWhere(ctx, deviceID, seqs, "")
}

// MarkLedgerConfirmedInTx sets confirmed = 1 for (deviceID, seq IN seqs) using
// ONLY the supplied tx (safe inside caller's s.WithTx, e.g. marking confirmed and
// deleting ack objects atomically in C12). Empty seqs is a no-op.
func (s *Store) MarkLedgerConfirmedInTx(ctx context.Context, tx *sql.Tx, deviceID string, seqs []int64) error {
	if tx == nil {
		return errors.New("state: MarkLedgerConfirmedInTx nil tx")
	}
	return markLedgerConfirmedExec(ctx, tx, deviceID, seqs, "")
}

// MarkLedgerConfirmedWhere is like MarkLedgerConfirmed but, when status != "",
// only updates rows whose current status column equals status (statusFilter from
// spec line 920). The status column itself is never modified — only confirmed
// is set to 1. An empty seqs slice is a no-op returning nil.
func (s *Store) MarkLedgerConfirmedWhere(ctx context.Context, deviceID string, seqs []int64, status string) error {
	if len(seqs) == 0 {
		return nil
	}
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		return markLedgerConfirmedExec(ctx, tx, deviceID, seqs, status)
	})
}

func markLedgerConfirmedExec(ctx context.Context, tx *sql.Tx, deviceID string, seqs []int64, status string) error {
	if len(seqs) == 0 {
		return nil
	}
	for start := 0; start < len(seqs); start += ledgerSQLChunkSize {
		end := start + ledgerSQLChunkSize
		if end > len(seqs) {
			end = len(seqs)
		}
		chunk := seqs[start:end]

		var sb strings.Builder
		sb.WriteString(`UPDATE replay_ledger SET confirmed = 1 WHERE device_id = ? AND seq IN (`)
		args := make([]any, 0, len(chunk)+2)
		args = append(args, deviceID)
		for i, seq := range chunk {
			if i > 0 {
				sb.WriteByte(',')
			}
			sb.WriteByte('?')
			args = append(args, seq)
		}
		sb.WriteByte(')')
		if status != "" {
			sb.WriteString(` AND status = ?`)
			args = append(args, status)
		}

		if _, err := tx.ExecContext(ctx, sb.String(), args...); err != nil {
			return fmt.Errorf("state: mark ledger confirmed: %w", err)
		}
	}
	return nil
}

// MaxLedgerSeq returns MAX(seq) across ALL replay_ledger rows for deviceID
// (both status='success' and status='failed', so seq is never reused), or 0 when
// the device has no ledger rows.
func (s *Store) MaxLedgerSeq(ctx context.Context, deviceID string) (int64, error) {
	var maxSeq int64
	err := s.db.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(seq), 0) FROM replay_ledger WHERE device_id = ?`, deviceID).Scan(&maxSeq)
	if err != nil {
		return 0, fmt.Errorf("state: max ledger seq: %w", err)
	}
	return maxSeq, nil
}
