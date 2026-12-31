package changes

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"time"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/state"
)

// RepairMissingAcks re-uploads ack objects for unconfirmed replay_ledger rows
// (status='success' and 'failed') whose ack key is absent from the bucket.
// The durable ack_body string bytes are PUT verbatim without re-marshaling.
func RepairMissingAcks(ctx context.Context, store *state.Store, client s3.API) (repaired int, err error) {
	objs, err := client.ListObjects(ctx, "acks/", "")
	if err != nil {
		return 0, fmt.Errorf("changes: list acks for repair: %w", err)
	}
	existing := make(map[string]struct{}, len(objs))
	for _, o := range objs {
		existing[o.Key] = struct{}{}
	}

	rows, err := store.DB().QueryContext(ctx,
		`SELECT device_id, seq, ack_body FROM replay_ledger WHERE confirmed = 0`)
	if err != nil {
		return 0, fmt.Errorf("changes: query unconfirmed ledger: %w", err)
	}
	type pendingAck struct {
		deviceID string
		seq      int64
		ackBody  string
	}
	var pending []pendingAck
	for rows.Next() {
		var p pendingAck
		if scanErr := rows.Scan(&p.deviceID, &p.seq, &p.ackBody); scanErr != nil {
			_ = rows.Close()
			return 0, fmt.Errorf("changes: scan unconfirmed ledger: %w", scanErr)
		}
		pending = append(pending, p)
	}
	rowsErr := rows.Err()
	closeErr := rows.Close()
	if rowsErr != nil {
		return 0, fmt.Errorf("changes: iterate unconfirmed ledger: %w", rowsErr)
	}
	if closeErr != nil {
		return 0, fmt.Errorf("changes: close unconfirmed ledger rows: %w", closeErr)
	}

	for _, p := range pending {
		key := s3.AckKey(p.deviceID, p.seq)
		if _, ok := existing[key]; ok {
			continue
		}
		if _, putErr := client.PutObject(ctx, key, []byte(p.ackBody), "application/json"); putErr != nil {
			log.Printf("changes: warn: repair ack put %s failed: %v", key, putErr)
			return repaired, fmt.Errorf("changes: repair put ack %s: %w", key, putErr)
		}
		existing[key] = struct{}{}
		repaired++
	}
	return repaired, nil
}

// MirrorDaemonState uploads daemon_state.json mirroring the store's current
// issued batch cursor, last changes key and the given epoch.
func MirrorDaemonState(ctx context.Context, store *state.Store, client s3.API, epoch int64) error {
	issued, _, lastChangesKey, err := store.GetBatchCursors(ctx)
	if err != nil {
		return fmt.Errorf("changes: get batch cursors for daemon state mirror: %w", err)
	}
	body, err := json.Marshal(protocol.DaemonStateFile{
		V:                  1,
		Epoch:              epoch,
		LastIssuedBatchSeq: issued,
		LastChangesKey:     lastChangesKey,
		UpdatedAt:          time.Now().Unix(),
	})
	if err != nil {
		return fmt.Errorf("changes: marshal daemon_state.json: %w", err)
	}
	if _, err := client.PutObject(ctx, s3.DaemonStateKey(), body, "application/json"); err != nil {
		return fmt.Errorf("changes: put daemon_state.json: %w", err)
	}
	return nil
}
