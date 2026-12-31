package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

const inFlightSelectCols = `device_id, seq,
	COALESCE(local_id, ''), COALESCE(related_local_id, ''),
	stage, state,
	COALESCE(staging_key, ''), COALESCE(client_session_id, ''),
	COALESCE(req_time_sec, 0), COALESCE(known_server_id, ''),
	submitted_at, payload_json,
	COALESCE(payload_hash, ''), COALESCE(candidate_json, ''),
	COALESCE(last_error, ''), created_at, updated_at`

const inFlightInsertSQL = `INSERT INTO in_flight (
	device_id, seq, local_id, related_local_id, stage, state,
	staging_key, client_session_id, req_time_sec, known_server_id,
	submitted_at, payload_json, payload_hash, candidate_json, last_error,
	created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, seq) DO NOTHING`

// InFlight mirrors one row of in_flight (all 17 columns).
//
// NULL / empty conventions (important for C07/C08/C09 callers):
//   - All nullable TEXT columns (LocalID, RelatedLocalID, StagingKey,
//     ClientSessionID, KnownServerID, PayloadHash, CandidateJSON, LastError) scan
//     via COALESCE(..., ”) into plain strings: NULL scans back as "". On write,
//     "" is bound as SQL NULL. Therefore KnownServerID == "" is the canonical
//     check for "empty / NULL known_server_id", and empty CandidateJSON / LastError
//     round-trip through NULL transparently.
//   - ReqTimeSec (req_time_sec, nullable INTEGER): NULL scans back as 0; 0 is bound
//     as SQL NULL on write.
//   - Stage defaults to "transaction" in ClaimInFlight when left "". State is
//     NOT NULL (callers set e.g. "posting" or "unknown"). PayloadJSON is NOT NULL
//     and bound verbatim.
//   - SubmittedAt, CreatedAt, UpdatedAt (Unix seconds) default to
//     time.Now().Unix() in ClaimInFlight when left 0. ReplayedAt-style timestamps
//     are never mutated on the caller's struct.
type InFlight struct {
	DeviceID        string
	Seq             int64
	LocalID         string
	RelatedLocalID  string
	Stage           string
	State           string
	StagingKey      string
	ClientSessionID string
	ReqTimeSec      int64
	KnownServerID   string
	SubmittedAt     int64
	PayloadJSON     string
	PayloadHash     string
	CandidateJSON   string
	LastError       string
	CreatedAt       int64
	UpdatedAt       int64
}

// InFlightFilter filters ListInFlight. Empty fields mean "no filter on that
// column"; a zero InFlightFilter returns all in_flight rows.
type InFlightFilter struct {
	Stage string
	State string
}

func scanInFlight(scanner interface{ Scan(dest ...any) error }) (InFlight, error) {
	var f InFlight
	err := scanner.Scan(
		&f.DeviceID, &f.Seq,
		&f.LocalID, &f.RelatedLocalID,
		&f.Stage, &f.State,
		&f.StagingKey, &f.ClientSessionID,
		&f.ReqTimeSec, &f.KnownServerID,
		&f.SubmittedAt, &f.PayloadJSON,
		&f.PayloadHash, &f.CandidateJSON,
		&f.LastError, &f.CreatedAt, &f.UpdatedAt,
	)
	if err != nil {
		return InFlight{}, err
	}
	return f, nil
}

// ClaimInFlight atomically claims an (device_id, seq) into in_flight inside ONE
// s.WithTx transaction that does BOTH steps on tx:
//  1. SELECT 1 FROM replay_ledger WHERE device_id = ? AND seq = ? — if a ledger
//     conclusion already exists for (device_id, seq), returns (false, nil) and
//     inserts NOTHING into in_flight.
//  2. INSERT INTO in_flight (...) VALUES (...) ON CONFLICT(device_id, seq) DO
//     NOTHING — returns (res.RowsAffected() == 1, nil).
//
// Because both check and insert happen in one WithTx (serialized by s.mu on the
// same *Store), concurrent ClaimInFlight callers for the same (dev, seq) see
// exactly one winner, and a row can never exist in both replay_ledger and
// in_flight. Never call another Store method that opens WithTx inside here.
//
// Defaults on a local copy: Stage "" -> "transaction"; SubmittedAt/CreatedAt/
// UpdatedAt == 0 -> time.Now().Unix().
func (s *Store) ClaimInFlight(ctx context.Context, f InFlight) (claimed bool, err error) {
	now := time.Now().Unix()
	stage := f.Stage
	if stage == "" {
		stage = "transaction"
	}
	submittedAt := f.SubmittedAt
	if submittedAt == 0 {
		submittedAt = now
	}
	createdAt := f.CreatedAt
	if createdAt == 0 {
		createdAt = now
	}
	updatedAt := f.UpdatedAt
	if updatedAt == 0 {
		updatedAt = now
	}

	claimed = false
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		var one int
		err := tx.QueryRowContext(ctx,
			`SELECT 1 FROM replay_ledger WHERE device_id = ? AND seq = ?`,
			f.DeviceID, f.Seq).Scan(&one)
		if err == nil {
			// Ledger conclusion exists: ledger wins, never insert in_flight.
			claimed = false
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("state: claim check replay_ledger: %w", err)
		}

		res, err := tx.ExecContext(ctx, inFlightInsertSQL,
			f.DeviceID, f.Seq,
			ledgerNullString(f.LocalID), ledgerNullString(f.RelatedLocalID),
			stage, f.State,
			ledgerNullString(f.StagingKey), ledgerNullString(f.ClientSessionID),
			ledgerNullInt64(f.ReqTimeSec), ledgerNullString(f.KnownServerID),
			submittedAt, f.PayloadJSON,
			ledgerNullString(f.PayloadHash), ledgerNullString(f.CandidateJSON),
			ledgerNullString(f.LastError), createdAt, updatedAt,
		)
		if err != nil {
			return fmt.Errorf("state: claim insert in_flight: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("state: claim rows affected: %w", err)
		}
		claimed = n == 1
		return nil
	})
	if err != nil {
		return false, err
	}
	return claimed, nil
}

// GetInFlight returns the in_flight row for (deviceID, seq), or (nil, nil) when
// no such row exists.
func (s *Store) GetInFlight(ctx context.Context, deviceID string, seq int64) (*InFlight, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+inFlightSelectCols+` FROM in_flight WHERE device_id = ? AND seq = ?`,
		deviceID, seq)
	f, err := scanInFlight(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("state: get in_flight: %w", err)
	}
	return &f, nil
}

// InFlightExists reports whether an in_flight row exists for (deviceID, seq).
func (s *Store) InFlightExists(ctx context.Context, deviceID string, seq int64) (bool, error) {
	var exists int
	err := s.db.QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM in_flight WHERE device_id = ? AND seq = ?)`,
		deviceID, seq).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("state: in_flight exists: %w", err)
	}
	return exists != 0, nil
}

// ListInFlight returns in_flight rows matching non-empty filter.Stage and/or
// filter.State, ordered by device_id ASC, seq ASC. An empty filter returns all
// rows. Always returns a non-nil slice.
func (s *Store) ListInFlight(ctx context.Context, filter InFlightFilter) ([]InFlight, error) {
	var sb strings.Builder
	sb.WriteString(`SELECT ` + inFlightSelectCols + ` FROM in_flight`)
	args := make([]any, 0, 2)
	var conds []string
	if filter.Stage != "" {
		conds = append(conds, `stage = ?`)
		args = append(args, filter.Stage)
	}
	if filter.State != "" {
		conds = append(conds, `state = ?`)
		args = append(args, filter.State)
	}
	if len(conds) > 0 {
		sb.WriteString(` WHERE `)
		sb.WriteString(strings.Join(conds, ` AND `))
	}
	sb.WriteString(` ORDER BY device_id ASC, seq ASC`)

	rows, err := s.db.QueryContext(ctx, sb.String(), args...)
	if err != nil {
		return nil, fmt.Errorf("state: list in_flight: %w", err)
	}
	defer rows.Close()

	out := make([]InFlight, 0)
	for rows.Next() {
		f, err := scanInFlight(rows)
		if err != nil {
			return nil, fmt.Errorf("state: list in_flight scan: %w", err)
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("state: list in_flight rows: %w", err)
	}
	return out, nil
}

// UpdateKnownServerID updates ONLY known_server_id and updated_at for
// (deviceID, seq) — never overwrites payload_json, state, stage, candidates, etc.
// An empty serverID stores SQL NULL (so KnownServerID scans back as ""). Updating
// a missing row is a no-op and returns nil. Call outside WithTx.
func (s *Store) UpdateKnownServerID(ctx context.Context, deviceID string, seq int64, serverID string) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE in_flight SET known_server_id = ?, updated_at = ? WHERE device_id = ? AND seq = ?`,
		ledgerNullString(serverID), time.Now().Unix(), deviceID, seq)
	if err != nil {
		return fmt.Errorf("state: update in_flight known_server_id: %w", err)
	}
	return nil
}

// MarkInFlightUnknown sets state = 'unknown', last_error = errMsg and
// updated_at = now. It updates candidate_json ONLY when candidateJSON != nil
// (passing SQL `candidate_json = COALESCE(?, candidate_json)`); when
// candidateJSON is nil the previously persisted candidates are preserved
// untouched. Call outside WithTx.
func (s *Store) MarkInFlightUnknown(ctx context.Context, deviceID string, seq int64, errMsg string, candidateJSON *string) error {
	var candArg any
	if candidateJSON != nil {
		candArg = *candidateJSON
	}
	_, err := s.db.ExecContext(ctx,
		`UPDATE in_flight
		 SET state = 'unknown', last_error = ?,
		     candidate_json = COALESCE(?, candidate_json), updated_at = ?
		 WHERE device_id = ? AND seq = ?`,
		ledgerNullString(errMsg), candArg, time.Now().Unix(), deviceID, seq)
	if err != nil {
		return fmt.Errorf("state: mark in_flight unknown: %w", err)
	}
	return nil
}

// UpdateInFlightCandidates updates ONLY candidate_json and updated_at for
// (deviceID, seq). It never touches state, last_error or known_server_id.
// Per plan §9.2.1, callers should NOT call this when a snapshot verification
// query fails (so previous candidates are preserved). Call outside WithTx.
func (s *Store) UpdateInFlightCandidates(ctx context.Context, deviceID string, seq int64, candidateJSON string) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE in_flight SET candidate_json = ?, updated_at = ? WHERE device_id = ? AND seq = ?`,
		ledgerNullString(candidateJSON), time.Now().Unix(), deviceID, seq)
	if err != nil {
		return fmt.Errorf("state: update in_flight candidates: %w", err)
	}
	return nil
}

// UpdateInFlightStage updates ONLY stage and updated_at for (deviceID, seq),
// e.g. transitioning stage='picture_upload' to stage='transaction' (C07).
// Call outside WithTx.
func (s *Store) UpdateInFlightStage(ctx context.Context, deviceID string, seq int64, stage string) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE in_flight SET stage = ?, updated_at = ? WHERE device_id = ? AND seq = ?`,
		stage, time.Now().Unix(), deviceID, seq)
	if err != nil {
		return fmt.Errorf("state: update in_flight stage: %w", err)
	}
	return nil
}

// DeleteInFlightTx deletes an in_flight row inside the caller-provided tx.
// Package-level function with the exact spec signature (spec line 927) for use
// inside WithTx callbacks: it touches ONLY tx, never Store's mutex or DB pool.
func DeleteInFlightTx(tx *sql.Tx, deviceID string, seq int64) error {
	return DeleteInFlightTxContext(context.Background(), tx, deviceID, seq)
}

// DeleteInFlightTxContext is the context-aware variant of DeleteInFlightTx. It
// uses ONLY tx and is safe inside WithTx.
func DeleteInFlightTxContext(ctx context.Context, tx *sql.Tx, deviceID string, seq int64) error {
	if tx == nil {
		return errors.New("state: DeleteInFlightTx nil tx")
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM in_flight WHERE device_id = ? AND seq = ?`, deviceID, seq); err != nil {
		return fmt.Errorf("state: delete in_flight tx: %w", err)
	}
	return nil
}

// DeleteInFlight deletes an in_flight row outside a WithTx block. Deleting a
// missing row is a no-op and returns nil.
func (s *Store) DeleteInFlight(ctx context.Context, deviceID string, seq int64) error {
	if _, err := s.db.ExecContext(ctx,
		`DELETE FROM in_flight WHERE device_id = ? AND seq = ?`, deviceID, seq); err != nil {
		return fmt.Errorf("state: delete in_flight: %w", err)
	}
	return nil
}

// CommitDeterminedLedger atomically moves a determined result into replay_ledger
// and removes any matching in_flight row in ONE s.WithTx transaction:
//  1. InsertLedgerIgnoreTx writes replay_ledger with ON CONFLICT(device_id, seq)
//     DO NOTHING — an existing ledger conclusion's status / ack_body is NEVER
//     overwritten (inserted=false in that case).
//  2. Regardless of inserted being true or false, DELETE FROM in_flight WHERE
//     device_id = ? AND seq = ? (via DeleteInFlightTxContext on the same tx).
//  3. Single commit on WithTx return.
//
// Guarantees replay_ledger and in_flight never coexist for (device_id, seq) after
// commit. Do NOT call from inside another WithTx (it opens its own WithTx).
func (s *Store) CommitDeterminedLedger(ctx context.Context, e LedgerEntry) (inserted bool, err error) {
	inserted = false
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		ins, err := s.InsertLedgerIgnoreTx(ctx, tx, e)
		if err != nil {
			return err
		}
		inserted = ins
		return DeleteInFlightTxContext(ctx, tx, e.DeviceID, e.Seq)
	})
	if err != nil {
		return false, err
	}
	return inserted, nil
}

// ReconcileLedgerMutex is the per-round defensive self-heal: it deletes any
// in_flight rows that already have a replay_ledger row with the same
// (device_id, seq) ("ledger wins": keep ledger, delete in_flight leftovers), and
// returns the number of deleted in_flight rows.
func (s *Store) ReconcileLedgerMutex(ctx context.Context) (deletedInFlight int64, err error) {
	deletedInFlight = 0
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx,
			`DELETE FROM in_flight WHERE EXISTS (
				SELECT 1 FROM replay_ledger
				WHERE replay_ledger.device_id = in_flight.device_id
				  AND replay_ledger.seq = in_flight.seq
			)`)
		if err != nil {
			return fmt.Errorf("state: reconcile ledger mutex: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("state: reconcile rows affected: %w", err)
		}
		deletedInFlight = n
		return nil
	})
	if err != nil {
		return 0, err
	}
	return deletedInFlight, nil
}
