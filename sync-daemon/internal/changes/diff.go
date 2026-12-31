// Package changes builds per-row change envelopes from snapshot diffs and
// publishes them to S3 through the state.db transactional outbox (pending_batch).
package changes

import (
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// BuildChangeRows computes the pure row diff between prevHashes (last published
// row fingerprints keyed by snapshot.RowKey(table, recordID)) and snap, mapping
// each changed row to a protocol.ChangeRow and a matching state.HashDelta.
//
// Rules:
//   - upsert -> Op="upsert", Data is a copy of the full RowData, delta Hash is the
//     row hash (RowHash(Data)).
//   - hard delete (present in prevHashes, absent from snap) -> Op="delete",
//     Data stays nil (omitted in JSON via omitempty), delta Hash is "" (delete
//     marker understood by state.Store.CommitPendingBatchPublishedTx).
//   - soft-delete flips (deleted false->true) change the row hash and therefore
//     appear as ordinary upserts with Data["deleted"] == true.
//   - rows present in tags (keyed by snapshot.RowKey) with non-empty tag.Origin
//     receive Origin and ReplayRef; untagged rows (including account rows not
//     passed in tags) keep Origin/ReplayRef "" (omitted in JSON).
//
// The returned slices are aligned 1:1 (same deterministic (table, recordID)
// ordering produced by snapshot.Diff). BuildChangeRows is pure: it performs no
// DB or S3 calls and never mutates snap, prevHashes, or tags.
func BuildChangeRows(snap snapshot.Snapshot, prevHashes map[string]string, tags map[string]protocol.RowTag) ([]protocol.ChangeRow, []state.HashDelta) {
	diffs := snapshot.Diff(prevHashes, snap)
	rows := make([]protocol.ChangeRow, 0, len(diffs))
	deltas := make([]state.HashDelta, 0, len(diffs))

	for _, d := range diffs {
		row := protocol.ChangeRow{
			Table:    d.Table,
			RecordID: d.RecordID,
			Op:       protocol.OpDelete,
		}
		hash := ""
		if d.Op == snapshot.OpUpsert {
			row.Op = protocol.OpUpsert
			data := make(map[string]any, len(d.Data))
			for k, v := range d.Data {
				data[k] = v
			}
			row.Data = data
			hash = d.Hash
			if hash == "" {
				hash = snapshot.RowHash(d.Data)
			}
		}

		if tag, ok := tags[snapshot.RowKey(d.Table, d.RecordID)]; ok && tag.Origin != "" {
			row.Origin = tag.Origin
			row.ReplayRef = tag.ReplayRef
		}

		rows = append(rows, row)
		deltas = append(deltas, state.HashDelta{
			Table:    d.Table,
			RecordID: d.RecordID,
			Hash:     hash,
		})
	}

	return rows, deltas
}
