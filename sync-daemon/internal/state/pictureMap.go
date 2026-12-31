package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// ErrPictureMapConflict is returned by PutUploadedPicture when staging_key is
// already mapped to a DIFFERENT server_picture_id. The original mapping is left
// untouched (transaction rolls back).
var ErrPictureMapConflict = errors.New("uploaded_picture_map staging_key already mapped to different server_picture_id")

const uploadedPictureSelectCols = `staging_key, server_picture_id, sha256, COALESCE(client_session_id, ''), uploaded_at`

// UploadedPicture mirrors one row of uploaded_picture_map.
//
// ClientSessionID follows the C02 NULL/empty convention: SQL NULL scans back as
// "" via COALESCE, and "" is bound as SQL NULL on insert.
type UploadedPicture struct {
	StagingKey      string
	ServerPictureID string
	SHA256          string
	ClientSessionID string
	UploadedAt      int64
}

func scanUploadedPicture(scanner interface{ Scan(dest ...any) error }) (UploadedPicture, error) {
	var u UploadedPicture
	if err := scanner.Scan(&u.StagingKey, &u.ServerPictureID, &u.SHA256, &u.ClientSessionID, &u.UploadedAt); err != nil {
		return UploadedPicture{}, err
	}
	return u, nil
}

// GetUploadedPictureByStagingKey fetches one uploaded_picture_map row by its
// staging_key. Returns (nil, nil) when no mapping exists.
//
// Outside WithTx ONLY: queries s.db directly.
func (s *Store) GetUploadedPictureByStagingKey(ctx context.Context, stagingKey string) (*UploadedPicture, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+uploadedPictureSelectCols+` FROM uploaded_picture_map WHERE staging_key = ?`,
		stagingKey)
	u, err := scanUploadedPicture(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("state: get uploaded_picture_map by staging_key: %w", err)
	}
	return &u, nil
}

// PutUploadedPicture records a staging_key -> server_picture_id mapping inside
// ONE internally opened s.WithTx transaction (all SQL on tx only):
//   - staging_key already mapped to the SAME server_picture_id: returns
//     (true, nil) — idempotent success, existing row (sha256, client_session_id,
//     uploaded_at) is NOT overwritten.
//   - staging_key already mapped to a DIFFERENT server_picture_id: returns
//     (false, wrapped ErrPictureMapConflict) and rolls back — original mapping
//     is unchanged.
//   - staging_key not present: inserts a new row and returns (false, nil).
//     UploadedAt == 0 defaults to time.Now().Unix(); ClientSessionID == "" is
//     stored as SQL NULL.
//
// Opens its own WithTx — MUST NOT be called inside another WithTx callback.
func (s *Store) PutUploadedPicture(ctx context.Context, u UploadedPicture) (already bool, err error) {
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		var existingServerID string
		err := tx.QueryRowContext(ctx,
			`SELECT COALESCE(server_picture_id, '') FROM uploaded_picture_map WHERE staging_key = ?`,
			u.StagingKey).Scan(&existingServerID)
		if err == nil {
			if existingServerID == u.ServerPictureID {
				already = true
				return nil
			}
			return fmt.Errorf("%w: staging_key=%s (existing server_picture_id=%s, got %s)",
				ErrPictureMapConflict, u.StagingKey, existingServerID, u.ServerPictureID)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("state: check uploaded_picture_map: %w", err)
		}

		uploadedAt := u.UploadedAt
		if uploadedAt == 0 {
			uploadedAt = time.Now().Unix()
		}
		var clientSessionID any
		if u.ClientSessionID != "" {
			clientSessionID = u.ClientSessionID
		}

		if _, err := tx.ExecContext(ctx,
			`INSERT INTO uploaded_picture_map (staging_key, server_picture_id, sha256, client_session_id, uploaded_at)
			 VALUES (?, ?, ?, ?, ?)`,
			u.StagingKey, u.ServerPictureID, u.SHA256, clientSessionID, uploadedAt); err != nil {
			return fmt.Errorf("state: insert uploaded_picture_map: %w", err)
		}
		already = false
		return nil
	})
	if err != nil {
		return false, err
	}
	return already, nil
}

// GetStagingKeyByServerPictureID reverse-looks-up a staging key by server
// picture_id (uses idx_uploaded_picture_map_server_picture_id). When multiple
// staging keys map to the same pictureID, the earliest uploaded_at (ties broken
// by staging_key ASC) is returned deterministically. Returns ("", false, nil)
// when no mapping exists.
//
// Outside WithTx ONLY: queries s.db directly.
func (s *Store) GetStagingKeyByServerPictureID(ctx context.Context, pictureID string) (string, bool, error) {
	var stagingKey string
	err := s.db.QueryRowContext(ctx,
		`SELECT staging_key FROM uploaded_picture_map
		 WHERE server_picture_id = ?
		 ORDER BY uploaded_at ASC, staging_key ASC LIMIT 1`,
		pictureID).Scan(&stagingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("state: get staging_key by server_picture_id: %w", err)
	}
	return stagingKey, true, nil
}

// ListUploadedPictures returns all uploaded_picture_map rows ordered by
// staging_key ASC. The returned slice is always non-nil (empty []UploadedPicture{}
// when the table is empty).
//
// Outside WithTx ONLY: queries s.db directly.
func (s *Store) ListUploadedPictures(ctx context.Context) ([]UploadedPicture, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+uploadedPictureSelectCols+` FROM uploaded_picture_map ORDER BY staging_key ASC`)
	if err != nil {
		return nil, fmt.Errorf("state: list uploaded_picture_map: %w", err)
	}
	defer rows.Close()

	out := []UploadedPicture{}
	for rows.Next() {
		u, err := scanUploadedPicture(rows)
		if err != nil {
			return nil, fmt.Errorf("state: scan uploaded_picture_map row: %w", err)
		}
		out = append(out, u)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("state: iterate uploaded_picture_map rows: %w", err)
	}
	return out, nil
}
