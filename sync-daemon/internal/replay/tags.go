package replay

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// BuildReplayAndHoldTags builds the D19 origin/replayRef tag map keyed by
// snapshot.RowKey(table, recordID).
//   - origin="replay", replayRef="<dev>:<seq>" for unconfirmed success ledger rows
//     (via row_ids_json) and in_flight rows with known_server_id (via snapshot expand).
//   - origin="hold", replayRef="hold:<dev>:<seq>" for transaction-stage unknown
//     candidates' expanded rows, never overriding an existing replay tag.
//
// Only transaction-related tables are tagged; account / picture-stage rows never enter.
func BuildReplayAndHoldTags(ctx context.Context, store *state.Store, snap snapshot.Snapshot) (map[string]protocol.RowTag, error) {
	out := make(map[string]protocol.RowTag)
	if store == nil {
		return out, fmt.Errorf("replay: BuildReplayAndHoldTags: nil store")
	}

	// Lightweight in-memory indexes over snap.
	txByID := make(map[string]snapshot.RowData, len(snap[snapshot.TableTransaction]))
	for k, row := range snap[snapshot.TableTransaction] {
		if row == nil {
			continue
		}
		id := c08ToIDString(row["transaction_id"])
		if id == "" {
			id = k
		}
		txByID[id] = row
	}
	tagsByTx := make(map[string][]string)
	for _, row := range snap[snapshot.TableTransactionTagIndex] {
		if row == nil || c08ToBool(row["deleted"]) {
			continue
		}
		txID := c08ToIDString(row["transaction_id"])
		tiID := c08ToIDString(row["tag_index_id"])
		if txID != "" && tiID != "" {
			tagsByTx[txID] = append(tagsByTx[txID], tiID)
		}
	}
	notesByTx := make(map[string]string)
	for _, row := range snap[snapshot.TableTransactionNotes] {
		if row == nil || c08ToBool(row["deleted"]) {
			continue
		}
		txID := c08ToIDString(row["transaction_id"])
		if txID != "" {
			notesByTx[txID] = txID
		}
	}
	picsByTx := make(map[string][]string)
	for _, row := range snap[snapshot.TableTransactionPictureInfo] {
		if row == nil || c08ToBool(row["deleted"]) {
			continue
		}
		txID := c08ToIDString(row["transaction_id"])
		pid := c08ToIDString(row["picture_id"])
		if txID != "" && pid != "" {
			picsByTx[txID] = append(picsByTx[txID], pid)
		}
	}

	// expandTxKeys expands a main-leg server transaction ID into snapshot.RowKey
	// strings for its main leg, second leg (via related_id), tag_index rows, notes
	// row (PK is transaction_id), and transaction_picture_info rows (PK picture_id).
	expandTxKeys := func(mainID string) []string {
		mainID = strings.TrimSpace(mainID)
		if mainID == "" {
			return nil
		}
		keys := []string{snapshot.RowKey(snapshot.TableTransaction, mainID)}
		if mainRow, ok := txByID[mainID]; ok && mainRow != nil {
			relID := c08ToIDString(mainRow["related_id"])
			if relID != "" && relID != "0" {
				keys = append(keys, snapshot.RowKey(snapshot.TableTransaction, relID))
			}
		}
		for _, tiID := range tagsByTx[mainID] {
			keys = append(keys, snapshot.RowKey(snapshot.TableTransactionTagIndex, tiID))
		}
		if noteTxID, ok := notesByTx[mainID]; ok {
			keys = append(keys, snapshot.RowKey(snapshot.TableTransactionNotes, noteTxID))
		}
		for _, pid := range picsByTx[mainID] {
			keys = append(keys, snapshot.RowKey(snapshot.TableTransactionPictureInfo, pid))
		}
		return keys
	}

	// (1) Confirmed-ownership replay tags from unconfirmed success ledger rows.
	ledRows, err := store.DB().QueryContext(ctx,
		`SELECT device_id, seq, COALESCE(server_id, ''), COALESCE(row_ids_json, '{}')
		 FROM replay_ledger WHERE status = ? AND confirmed = 0`,
		protocol.StatusSuccess)
	if err != nil {
		return nil, fmt.Errorf("replay: BuildReplayAndHoldTags query replay_ledger: %w", err)
	}
	type ledgerTagRow struct {
		dev    string
		seq    int64
		server string
		rowIDs string
	}
	var ledList []ledgerTagRow
	for ledRows.Next() {
		var r ledgerTagRow
		if err := ledRows.Scan(&r.dev, &r.seq, &r.server, &r.rowIDs); err != nil {
			ledRows.Close()
			return nil, fmt.Errorf("replay: BuildReplayAndHoldTags scan ledger: %w", err)
		}
		ledList = append(ledList, r)
	}
	if err := ledRows.Err(); err != nil {
		ledRows.Close()
		return nil, fmt.Errorf("replay: BuildReplayAndHoldTags ledger rows: %w", err)
	}
	ledRows.Close()

	for _, r := range ledList {
		tag := protocol.RowTag{
			Origin:    protocol.OriginReplay,
			ReplayRef: fmt.Sprintf("%s:%d", r.dev, r.seq),
		}
		count := 0
		if m, pErr := state.ParseRowIDsJSON(r.rowIDs); pErr == nil {
			for table, ids := range m {
				for _, id := range ids {
					if strings.TrimSpace(id) == "" {
						continue
					}
					out[snapshot.RowKey(table, id)] = tag
					count++
				}
			}
		}
		if count == 0 && r.server != "" {
			for _, k := range expandTxKeys(r.server) {
				out[k] = tag
			}
		}
	}

	// (1b) in_flight rows whose known_server_id is already non-empty also get replay.
	inFlights, err := store.ListInFlight(ctx, state.InFlightFilter{})
	if err != nil {
		return nil, fmt.Errorf("replay: BuildReplayAndHoldTags ListInFlight: %w", err)
	}
	for _, f := range inFlights {
		ksid := strings.TrimSpace(f.KnownServerID)
		if ksid == "" {
			continue
		}
		tag := protocol.RowTag{
			Origin:    protocol.OriginReplay,
			ReplayRef: fmt.Sprintf("%s:%d", f.DeviceID, f.Seq),
		}
		for _, k := range expandTxKeys(ksid) {
			out[k] = tag
		}
	}

	// (2) hold tags for transaction-stage unknown rows without known_server_id.
	// Never overwrite a replay tag and never apply to picture_upload stages.
	for _, f := range inFlights {
		if f.Stage != protocol.StageTransaction || f.State != protocol.StateUnknown || strings.TrimSpace(f.KnownServerID) != "" {
			continue
		}
		if strings.TrimSpace(f.CandidateJSON) == "" {
			continue
		}
		var cj struct {
			Kind       string `json:"kind"`
			Candidates []struct {
				ServerID string `json:"serverId"`
			} `json:"candidates"`
		}
		if err := json.Unmarshal([]byte(f.CandidateJSON), &cj); err != nil || cj.Kind != "transaction" {
			continue
		}
		tag := protocol.RowTag{
			Origin:    protocol.OriginHold,
			ReplayRef: "hold:" + f.DeviceID + ":" + fmt.Sprint(f.Seq),
		}
		for _, cand := range cj.Candidates {
			if strings.TrimSpace(cand.ServerID) == "" {
				continue
			}
			for _, k := range expandTxKeys(cand.ServerID) {
				if _, exists := out[k]; exists {
					continue
				}
				out[k] = tag
			}
		}
	}

	return out, nil
}
