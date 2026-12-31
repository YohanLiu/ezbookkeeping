package snapshot

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"sort"
	"strconv"
	"strings"
)

// Database transaction type of the canonical main transfer leg (pkg/models/transaction.go
// TRANSACTION_DB_TYPE_TRANSFER_OUT = 4; second leg is TRANSACTION_DB_TYPE_TRANSFER_IN = 5).
const c06DBTypeTransferOut int64 = 4

// ReadbackIndex holds prebuilt per-snapshot lookup indexes for D14 unified readback so that
// building each AckReadback is O(1) map lookups + O(tags+pictures) slice copies instead of
// rescanning thousands of snapshot rows per transaction.
//
// All indexes are built ONCE per snapshot by NewReadbackIndex and are read-only afterwards:
//   - txByID:       transaction_id string -> non-nil transaction RowData
//   - tagIndexByTx: transaction_id string -> non-deleted transaction_tag_index rows,
//     sorted by numeric tag_index_id ascending (matches upstream
//     `OrderBy("transaction_id asc, tag_index_id asc")` in GetAllTagIdsOfTransactions)
//   - notesByTx:    transaction_id string -> non-deleted transaction_notes row
//   - picInfoByTx:  transaction_id string -> non-deleted transaction_picture_info rows,
//     sorted by numeric picture_id ascending (matches upstream
//     `OrderBy("picture_id asc")` in GetPictureInfosByTransactionIds, and since
//     picture_id is a monotonically increasing generated ID this is also upload order)
type ReadbackIndex struct {
	txByID       map[string]RowData
	tagIndexByTx map[string][]RowData
	notesByTx    map[string]RowData
	picInfoByTx  map[string][]RowData
}

// NewReadbackIndex builds all readback indexes from snap in a single O(N) pass.
// Only non-deleted child rows are indexed (a row is treated as deleted only when its map has a
// non-nil `"deleted"` key whose value converts to true — handles bool, int64 0/1, float64, string).
func NewReadbackIndex(snap Snapshot) *ReadbackIndex {
	idx := &ReadbackIndex{
		txByID:       make(map[string]RowData, len(snap[TableTransaction])),
		tagIndexByTx: make(map[string][]RowData),
		notesByTx:    make(map[string]RowData, len(snap[TableTransactionNotes])),
		picInfoByTx:  make(map[string][]RowData),
	}

	for key, row := range snap[TableTransaction] {
		if row == nil {
			continue
		}
		id := c06IDString(row["transaction_id"])
		if id == "" {
			id = key
		}
		if id != "" {
			idx.txByID[id] = row
		}
	}

	for _, row := range snap[TableTransactionTagIndex] {
		if row == nil || c06RowDeleted(row) {
			continue
		}
		txID := c06IDString(row["transaction_id"])
		if txID == "" {
			continue
		}
		idx.tagIndexByTx[txID] = append(idx.tagIndexByTx[txID], row)
	}
	for txID := range idx.tagIndexByTx {
		list := idx.tagIndexByTx[txID]
		sort.Slice(list, func(i, j int) bool {
			return c06CompareIDStrings(c06IDString(list[i]["tag_index_id"]), c06IDString(list[j]["tag_index_id"])) < 0
		})
	}

	for _, row := range snap[TableTransactionNotes] {
		if row == nil || c06RowDeleted(row) {
			continue
		}
		txID := c06IDString(row["transaction_id"])
		if txID == "" {
			continue
		}
		idx.notesByTx[txID] = row
	}

	for _, row := range snap[TableTransactionPictureInfo] {
		if row == nil || c06RowDeleted(row) {
			continue
		}
		txID := c06IDString(row["transaction_id"])
		if txID == "" {
			continue
		}
		idx.picInfoByTx[txID] = append(idx.picInfoByTx[txID], row)
	}
	for txID := range idx.picInfoByTx {
		list := idx.picInfoByTx[txID]
		sort.Slice(list, func(i, j int) bool {
			return c06CompareIDStrings(c06IDString(list[i]["picture_id"]), c06IDString(list[j]["picture_id"])) < 0
		})
	}

	return idx
}

// BuildReadbackIndex is an alias of NewReadbackIndex.
func BuildReadbackIndex(snap Snapshot) *ReadbackIndex {
	return NewReadbackIndex(snap)
}

// AckReadback is the pure-data readback result for one server main transaction (D14).
// Callers (e.g. replay/changes) assemble protocol.AckEnvelope from these fields — this package
// deliberately does NOT import internal/protocol.
//
// Field shapes match protocol.AckEnvelope server fields (task §2.2):
//   - RelatedServerID, RelatedServerTransaction, RelatedServerTransactionTime are nil (JSON null)
//     when there is no second leg;
//   - ServerNotes is nil RowData (JSON null) when there are no non-deleted notes on the main leg;
//   - ServerTagIndexIDs, ServerTagIndexes, ServerPictureInfos are always non-nil slices
//     (empty `[]string{}` / `[]RowData{}` marshal to JSON `[]`, never `null`);
//   - RowIDs mirrors the `rowIDs` second return value of BuildAckFields for caller convenience.
type AckReadback struct {
	ServerID                     string              `json:"serverId"`
	RelatedServerID              *string             `json:"relatedServerId"`
	ServerTransactionTime        int64               `json:"serverTransactionTime"`
	RelatedServerTransactionTime *int64              `json:"relatedServerTransactionTime"`
	ServerTagIndexIDs            []string            `json:"serverTagIndexIds"`
	ServerTransaction            RowData             `json:"serverTransaction"`
	RelatedServerTransaction     RowData             `json:"relatedServerTransaction"`
	ServerTagIndexes             []RowData           `json:"serverTagIndexes"`
	ServerNotes                  RowData             `json:"serverNotes"`
	ServerPictureInfos           []RowData           `json:"serverPictureInfos"`
	RowIDs                       map[string][]string `json:"rowIDs,omitempty"`
}

// BuildAckFields builds D14 readback fields and the 4-table rowIDs set for a main server
// transaction identified by mainServerID (PK string of `transaction`, e.g. decimal string Y1).
//
// Semantics (verified against pkg/services/transactions.go & pkg/api/transactions.go):
//   - Main row must exist in idx.txByID[mainServerID]; otherwise returns (nil, nil, err) so the
//     caller skips writing ledger / deleting in_flight and retries next round (never panics).
//   - Only main transfer leg DB `type == 4` (TRANSACTION_DB_TYPE_TRANSFER_OUT) links a second leg,
//     via main row's `related_id` (which upstream stores as second leg's transaction_id; second
//     leg's `related_id` points back to main). Non-transfer `type` 1/2/3 have `related_id == "0"`
//     and `type == 5` is itself a second leg — both get nil Related* fields and are never false-linked
//     even if `related_id` is non-zero.
//   - If main `type == 4` but `related_id` is `"0"`/empty or the referenced second leg row is not
//     present in idx.txByID (incomplete snapshot), an error is returned rather than emitting a
//     half-paired success ack.
//   - Tags: upstream creates transaction_tag_index rows ONLY for the main leg (`transaction_id` =
//     main `transaction_id` — see CreateTransaction / doCreateTransaction) and API lookups for
//     type=5 map back to main `RelatedId`; therefore tags are collected from main leg only
//     (`idx.tagIndexByTx[mainID]`), non-deleted only, sorted by tag_index_id ascending.
//   - All returned RowData maps are shallow copies (`clone` per call) so callers mutating one ack
//     never corrupt the shared ReadbackIndex or subsequent acks. Returned slices are freshly allocated.
func BuildAckFields(mainServerID string, idx *ReadbackIndex) (rb *AckReadback, rowIDs map[string][]string, err error) {
	if idx == nil {
		return nil, nil, errors.New("snapshot: BuildAckFields nil ReadbackIndex")
	}
	mainID := strings.TrimSpace(mainServerID)
	if mainID == "" {
		return nil, nil, errors.New("snapshot: BuildAckFields empty mainServerID")
	}

	mainRow, ok := idx.txByID[mainID]
	if !ok || mainRow == nil {
		return nil, nil, fmt.Errorf("snapshot: main transaction %q not found in snapshot", mainID)
	}

	serverID := mainID
	serverTime := c06ToInt64(mainRow["transaction_time"])

	var (
		relatedServerID   *string
		relatedTx         RowData
		relatedServerTime *int64
	)

	if c06ToInt64(mainRow["type"]) == c06DBTypeTransferOut {
		relID := c06IDString(mainRow["related_id"])
		if relID == "" || relID == "0" {
			return nil, nil, fmt.Errorf("snapshot: transfer main transaction %q (type=4) has invalid related_id %q", mainID, relID)
		}
		relRow, found := idx.txByID[relID]
		if !found || relRow == nil {
			return nil, nil, fmt.Errorf("snapshot: second leg transaction %q (related_id of main %q) not found in snapshot", relID, mainID)
		}
		rid := c06IDString(relRow["transaction_id"])
		if rid == "" {
			rid = relID
		}
		relatedServerID = &rid
		relatedTx = c06CloneRow(relRow)
		rt := c06ToInt64(relRow["transaction_time"])
		relatedServerTime = &rt
	}

	tagRows := idx.tagIndexByTx[mainID]
	serverTagIndexes := make([]RowData, 0, len(tagRows))
	serverTagIndexIDs := make([]string, 0, len(tagRows))
	for _, tr := range tagRows {
		serverTagIndexes = append(serverTagIndexes, c06CloneRow(tr))
		serverTagIndexIDs = append(serverTagIndexIDs, c06IDString(tr["tag_index_id"]))
	}

	serverNotes := c06CloneRow(idx.notesByTx[mainID]) // nil when absent -> JSON null

	picRows := idx.picInfoByTx[mainID]
	serverPictureInfos := make([]RowData, 0, len(picRows))
	pictureIDs := make([]string, 0, len(picRows))
	for _, pr := range picRows {
		serverPictureInfos = append(serverPictureInfos, c06CloneRow(pr))
		pictureIDs = append(pictureIDs, c06IDString(pr["picture_id"]))
	}

	txIDs := make([]string, 0, 2)
	txIDs = append(txIDs, mainID)
	if relatedServerID != nil {
		txIDs = append(txIDs, *relatedServerID)
	}

	noteIDs := make([]string, 0, 1)
	if serverNotes != nil {
		// transaction_notes PK is transaction_id == mainID (task line 1007).
		noteIDs = append(noteIDs, mainID)
	}

	rowIDs = map[string][]string{
		TableTransaction:            txIDs,
		TableTransactionTagIndex:    append([]string{}, serverTagIndexIDs...),
		TableTransactionNotes:       noteIDs,
		TableTransactionPictureInfo: pictureIDs,
	}

	rb = &AckReadback{
		ServerID:                     serverID,
		RelatedServerID:              relatedServerID,
		ServerTransactionTime:        serverTime,
		RelatedServerTransactionTime: relatedServerTime,
		ServerTagIndexIDs:            serverTagIndexIDs,
		ServerTransaction:            c06CloneRow(mainRow),
		RelatedServerTransaction:     relatedTx,
		ServerTagIndexes:             serverTagIndexes,
		ServerNotes:                  serverNotes,
		ServerPictureInfos:           serverPictureInfos,
		RowIDs:                       rowIDs,
	}
	return rb, rowIDs, nil
}

func c06CloneRow(row RowData) RowData {
	if row == nil {
		return nil
	}
	out := make(RowData, len(row))
	for k, v := range row {
		out[k] = v
	}
	return out
}

func c06RowDeleted(row RowData) bool {
	v, ok := row["deleted"]
	if !ok {
		return false
	}
	return c06ToBool(v)
}

func c06ToBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		s := strings.TrimSpace(x)
		if b, err := strconv.ParseBool(s); err == nil {
			return b
		}
		return c06ToInt64(s) != 0
	case []byte:
		return c06ToBool(string(x))
	case int64:
		return x != 0
	case int:
		return x != 0
	case int32:
		return x != 0
	case uint64:
		return x != 0
	case float64:
		return x != 0
	case float32:
		return x != 0
	case json.Number:
		return c06ToInt64(x) != 0
	case nil:
		return false
	default:
		return false
	}
}

func c06ToInt64(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case int:
		return int64(x)
	case int32:
		return int64(x)
	case int16:
		return int64(x)
	case int8:
		return int64(x)
	case uint64:
		return int64(x)
	case uint:
		return int64(x)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0
		}
		return int64(x)
	case float32:
		return int64(x)
	case bool:
		if x {
			return 1
		}
		return 0
	case string:
		s := strings.TrimSpace(x)
		if i, err := strconv.ParseInt(s, 10, 64); err == nil {
			return i
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return int64(f)
		}
		return 0
	case []byte:
		return c06ToInt64(string(x))
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i
		}
		if f, err := x.Float64(); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return int64(f)
		}
		return 0
	case nil:
		return 0
	default:
		return 0
	}
}

func c06IDString(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.FormatInt(int64(x), 10)
	case int32:
		return strconv.FormatInt(int64(x), 10)
	case uint64:
		return strconv.FormatUint(x, 10)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return ""
		}
		if math.Trunc(x) == x {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return strconv.FormatInt(i, 10)
		}
		return strings.TrimSpace(string(x))
	case []byte:
		return strings.TrimSpace(string(x))
	case nil:
		return ""
	default:
		return ""
	}
}

// c06CompareIDStrings compares two ID strings by numeric BigInt value when BOTH parse as base-10
// integers (so "10" sorts after "2" and negative IDs sort numerically), falling back to lexical
// string comparison otherwise (so non-numeric IDs like "Y1"/"Y2" also sort deterministically).
func c06CompareIDStrings(a, b string) int {
	ia, okA := new(big.Int).SetString(a, 10)
	ib, okB := new(big.Int).SetString(b, 10)
	if okA && okB {
		if c := ia.Cmp(ib); c != 0 {
			return c
		}
	}
	return strings.Compare(a, b)
}
