package snapshot

import (
	"sort"
	"strings"
)

// Diff operation kinds (ChangeRow.op uses the same strings).
const (
	OpUpsert = "upsert"
	OpDelete = "delete"
)

// DiffRow describes one change between prevHashes (last published snapshot_row_hash set) and snap.
//   - Op == OpUpsert: Data is the full encoded row, Hash is RowHash(Data) (non-empty).
//     Soft-delete flips (deleted false->true) are ordinary upserts because the row hash changes.
//   - Op == OpDelete: row existed in prevHashes but vanished from snap; Data is nil and Hash is "".
type DiffRow struct {
	Table    string
	RecordID string
	Op       string
	Data     RowData
	Hash     string
}

// HashDelta is one row-hash update to apply to snapshot_row_hash after a changes batch is
// successfully PUT to S3. Same shape as state.HashDelta (C04), kept in package snapshot so
// snapshot does not depend on state. Hash == "" means delete that (table, record_id) hash entry.
type HashDelta struct {
	Table    string `json:"table"`
	RecordID string `json:"recordId"`
	Hash     string `json:"hash"`
}

// HashDelta converts d into its HashDelta entry:
//   - upsert -> Hash = d.Hash (or RowHash(d.Data) when Hash was left empty and Data is set)
//   - delete -> Hash = ""
func (d DiffRow) HashDelta() HashDelta {
	if d.Op == OpUpsert {
		h := d.Hash
		if h == "" && d.Data != nil {
			h = RowHash(d.Data)
		}
		return HashDelta{Table: d.Table, RecordID: d.RecordID, Hash: h}
	}
	return HashDelta{Table: d.Table, RecordID: d.RecordID, Hash: ""}
}

// Diff computes the pure row diff between prevHashes (keyed by RowKey(table, recordID), values are
// RowHash strings) and snap (table -> recordID -> RowData).
//
// Rules:
//  1. key in prevHashes but row missing in snap -> OpDelete (Data=nil, Hash="").
//  2. row in snap and (key missing in prevHashes or prevHash != RowHash(row)) -> OpUpsert (Data=row, Hash=RowHash(row)).
//  3. otherwise unchanged -> omitted.
//
// Ordering is stable and deterministic: sorted lexically by (Table, RecordID) byte order.
// Input maps are never mutated; DiffRow.Data references the snapshot row map read-only.
func Diff(prevHashes map[string]string, snap Snapshot) []DiffRow {
	out := make([]DiffRow, 0)

	// 1) Deletions: keys present in prevHashes but no longer present in snap.
	for key := range prevHashes {
		table, recordID, ok := strings.Cut(key, "\x00")
		if !ok || table == "" || recordID == "" {
			continue // ignore malformed keys not produced by RowKey
		}
		tableRows, tableExists := snap[table]
		_, rowExists := tableRows[recordID]
		if !tableExists || !rowExists {
			out = append(out, DiffRow{
				Table:    table,
				RecordID: recordID,
				Op:       OpDelete,
				Data:     nil,
				Hash:     "",
			})
		}
	}

	// 2) Upserts: new or hash-changed rows in snap (includes soft-delete flips).
	for table, rows := range snap {
		for recordID, row := range rows {
			h := RowHash(row)
			prevH, existed := prevHashes[RowKey(table, recordID)]
			if !existed || prevH != h {
				out = append(out, DiffRow{
					Table:    table,
					RecordID: recordID,
					Op:       OpUpsert,
					Data:     row,
					Hash:     h,
				})
			}
		}
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].Table != out[j].Table {
			return out[i].Table < out[j].Table
		}
		return out[i].RecordID < out[j].RecordID
	})

	return out
}

// HashesFromSnapshot computes RowKey(table, recordID) -> RowHash(row) for every row in snap.
// Useful for building a baseline fingerprint map (e.g. rebuild C17 or tests).
func HashesFromSnapshot(snap Snapshot) map[string]string {
	out := make(map[string]string)
	for table, rows := range snap {
		for recordID, row := range rows {
			out[RowKey(table, recordID)] = RowHash(row)
		}
	}
	return out
}

// HashDeltasFromDiff extracts the []HashDelta corresponding 1:1 to rows (in rows' order):
// upsert -> row hash, delete -> Hash "". Returns a non-nil slice.
func HashDeltasFromDiff(rows []DiffRow) []HashDelta {
	out := make([]HashDelta, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.HashDelta())
	}
	return out
}

// DiffHashes returns hash deltas for transitioning prevHashes to the state described by rows
// (a slice of DiffRow operations). On rows produced by Diff(prevHashes, snap), this is identical
// to HashDeltasFromDiff(rows); rows whose hash already matches prevHashes (or deletes for keys
// absent from prevHashes) are skipped as no-ops. Result order follows rows.
func DiffHashes(prevHashes map[string]string, rows []DiffRow) []HashDelta {
	out := make([]HashDelta, 0, len(rows))
	for _, r := range rows {
		d := r.HashDelta()
		key := RowKey(d.Table, d.RecordID)
		if d.Hash == "" {
			if _, exists := prevHashes[key]; !exists {
				continue
			}
		} else {
			if cur, exists := prevHashes[key]; exists && cur == d.Hash {
				continue
			}
		}
		out = append(out, d)
	}
	return out
}
