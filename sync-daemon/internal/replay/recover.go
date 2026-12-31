package replay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// Candidate describes one matching server transaction (main leg) found by the
// read-only snapshot lookup for a transaction-stage unknown in_flight row.
// Serialized into in_flight.candidate_json under {"kind":"transaction","candidates":[...]}.
type Candidate struct {
	ServerID             string   `json:"serverId"`
	RelatedServerID      string   `json:"relatedServerId"`
	Type                 int64    `json:"type"`
	AccountID            string   `json:"accountId"`
	DestinationAccountID string   `json:"destinationAccountId"`
	Amount               float64  `json:"amount"`
	RelatedAccountAmount float64  `json:"relatedAccountAmount"`
	CategoryID           string   `json:"categoryId"`
	TimeSec              int64    `json:"timeSec"`
	TransactionTime      int64    `json:"transactionTime"`
	CreatedUnixTime      int64    `json:"createdUnixTime"`
	Comment              string   `json:"comment"`
	Notes                string   `json:"notes"`
	TagIDs               []string `json:"tagIds"`
}

// PictureCandidate describes one unassociated server picture (transaction_id=0)
// found in the snapshot for a picture_upload-stage unknown in_flight row.
// Serialized under {"kind":"picture","candidates":[...]}.
type PictureCandidate struct {
	PictureID       string `json:"pictureId"`
	Ext             string `json:"ext"`
	CreatedUnixTime int64  `json:"createdUnixTime"`
}

type c09TxCandidateJSON struct {
	Kind       string      `json:"kind"`
	Candidates []Candidate `json:"candidates"`
}

type c09PicCandidateJSON struct {
	Kind       string             `json:"kind"`
	Candidates []PictureCandidate `json:"candidates"`
}

// RecoverInFlight recovers leftover in_flight rows at startup / step 0.
// Caller MUST hold the daemon flock. Never automatically re-POSTs a transaction
// or re-uploads a picture; all unknown checks are read-only snapshot lookups.
func RecoverInFlight(ctx context.Context, deps ReplayDeps) error {
	if deps.Store == nil {
		return errors.New("replay: RecoverInFlight: nil Store")
	}
	store := deps.Store

	// 1. Ledger-first mutex reconciliation: keep ledger, delete residual in_flight.
	if _, err := store.ReconcileLedgerMutex(ctx); err != nil {
		return fmt.Errorf("replay: RecoverInFlight ReconcileLedgerMutex: %w", err)
	}

	// 2. Classify all remaining in_flight rows.
	rows, err := store.ListInFlight(ctx, state.InFlightFilter{})
	if err != nil {
		return fmt.Errorf("replay: RecoverInFlight ListInFlight: %w", err)
	}

	var (
		picUnknownList   []state.InFlight
		txUnknownList    []state.InFlight
		knownSuccessRecs []SuccessRecord
	)

	for _, f := range rows {
		switch f.Stage {
		case protocol.StagePictureUpload:
			stagingKey := f.StagingKey
			if stagingKey == "" {
				stagingKey = c09PictureContextStagingKey(f.PayloadJSON)
			}
			if stagingKey != "" {
				up, mErr := store.GetUploadedPictureByStagingKey(ctx, stagingKey)
				if mErr != nil {
					return fmt.Errorf("replay: RecoverInFlight lookup uploaded_picture_map %s: %w", stagingKey, mErr)
				}
				if up != nil && up.ServerPictureID != "" {
					// Picture already uploaded and mapped: release in_flight so next
					// round re-claims the bucket outbox and reuses map entries.
					if dErr := store.DeleteInFlight(ctx, f.DeviceID, f.Seq); dErr != nil {
						return fmt.Errorf("replay: RecoverInFlight DeleteInFlight mapped picture %s/%d: %w", f.DeviceID, f.Seq, dErr)
					}
					continue
				}
			}
			// Unmapped picture stage (including leftover state='posting' from a crash):
			// conservatively treat as unknown, NEVER auto re-upload.
			// IMPORTANT: keep the bucket outbox object untouched here so that after
			// bind_pic / retry_pic_upload the next normal LIST re-discovers the original
			// envelope and resumes with uploaded_picture_map hits.
			if f.State == protocol.StatePosting {
				msg := "进程重启，图片上传阶段未决转 unknown（保守核查，不自动重传）"
				if mErr := store.MarkInFlightUnknown(ctx, f.DeviceID, f.Seq, msg, nil); mErr != nil {
					return fmt.Errorf("replay: RecoverInFlight mark picture posting unknown %s/%d: %w", f.DeviceID, f.Seq, mErr)
				}
				f.State = protocol.StateUnknown
				f.LastError = msg
			}
			picUnknownList = append(picUnknownList, f)

		case protocol.StageTransaction:
			if strings.TrimSpace(f.KnownServerID) != "" {
				// Ownership known (HTTP 200 received before crash): close via D14
				// readback + FlushSuccessRecords, ZERO transaction POSTs.
				picIDs := c09PayloadPictureIDs(f.PayloadJSON)
				var stagingKeys []string
				for _, pid := range picIDs {
					if key, ok, kErr := store.GetStagingKeyByServerPictureID(ctx, pid); kErr == nil && ok && key != "" {
						stagingKeys = append(stagingKeys, key)
					}
				}
				knownSuccessRecs = append(knownSuccessRecs, SuccessRecord{
					OutboxKey:          s3.OutboxKey(f.DeviceID, f.Seq),
					DeviceID:           f.DeviceID,
					Seq:                f.Seq,
					LocalID:            f.LocalID,
					RelatedLocalID:     c08StrPtrOrNil(f.RelatedLocalID),
					ServerID:           f.KnownServerID,
					PayloadHash:        f.PayloadHash,
					UploadedPictureIDs: picIDs,
					StagingKeys:        stagingKeys,
				})
				continue
			}
			if f.State == protocol.StatePosting {
				msg := "进程重启未决转 unknown（原 posting 无 known_server_id，不自动重 POST）"
				if mErr := store.MarkInFlightUnknown(ctx, f.DeviceID, f.Seq, msg, nil); mErr != nil {
					return fmt.Errorf("replay: RecoverInFlight mark tx posting unknown %s/%d: %w", f.DeviceID, f.Seq, mErr)
				}
				f.State = protocol.StateUnknown
				f.LastError = msg
			}
			txUnknownList = append(txUnknownList, f)

		default:
			c08Warnf(deps, "RecoverInFlight: unknown stage %q for %s/%d, leaving untouched", f.Stage, f.DeviceID, f.Seq)
		}
	}

	// Close known-success records through C08's unified D14 readback (its own snapshot).
	if len(knownSuccessRecs) > 0 {
		if deps.LoadSnapshot == nil {
			return errors.New("replay: RecoverInFlight: nil LoadSnapshot for known_server_id flush")
		}
		if err := FlushSuccessRecords(ctx, deps, knownSuccessRecs); err != nil {
			return fmt.Errorf("replay: RecoverInFlight FlushSuccessRecords: %w", err)
		}
	}

	// 3. Read-only snapshot candidate lookup for unknown lists (at most ONE snapshot).
	if len(picUnknownList)+len(txUnknownList) == 0 {
		return nil
	}
	if deps.LoadSnapshot == nil {
		return errors.New("replay: RecoverInFlight: nil LoadSnapshot for unknown candidate lookup")
	}
	snap, err := deps.LoadSnapshot(ctx)
	if err != nil {
		// Preserve every row's previous candidate_json (never clear on failed lookup).
		return fmt.Errorf("replay: RecoverInFlight unknown candidate LoadSnapshot failed (previous candidates kept): %w", err)
	}

	ledgerServerIDs, err := c09LedgerServerIDSet(ctx, store)
	if err != nil {
		return err
	}
	nowSec := c08NowSec(deps)
	selfUID := c09SnapshotSelfUID(snap)

	for _, f := range txUnknownList {
		cands := MatchUnknownTxCandidates(snap, f, nowSec, ledgerServerIDs)
		if cands == nil {
			cands = []Candidate{}
		}
		payload, mErr := json.Marshal(c09TxCandidateJSON{Kind: "transaction", Candidates: cands})
		if mErr != nil {
			return fmt.Errorf("replay: RecoverInFlight marshal tx candidates: %w", mErr)
		}
		if uErr := store.UpdateInFlightCandidates(ctx, f.DeviceID, f.Seq, string(payload)); uErr != nil {
			return fmt.Errorf("replay: RecoverInFlight UpdateInFlightCandidates tx %s/%d: %w", f.DeviceID, f.Seq, uErr)
		}
	}

	for _, f := range picUnknownList {
		cands := c09MatchUnknownPictureCandidates(snap, f, nowSec, selfUID)
		payload, mErr := json.Marshal(c09PicCandidateJSON{Kind: "picture", Candidates: cands})
		if mErr != nil {
			return fmt.Errorf("replay: RecoverInFlight marshal picture candidates: %w", mErr)
		}
		if uErr := store.UpdateInFlightCandidates(ctx, f.DeviceID, f.Seq, string(payload)); uErr != nil {
			return fmt.Errorf("replay: RecoverInFlight UpdateInFlightCandidates pic %s/%d: %w", f.DeviceID, f.Seq, uErr)
		}
	}

	return nil
}

// MatchUnknownTxCandidates pure function: matches candidate main-leg rows in snap
// for an in_flight transaction unknown row. Baseline time window uses f.ReqTimeSec
// (business payload.time), while the wall-clock created_unix_time window uses
// f.SubmittedAt. Excludes transaction_ids present in ledgerServerIDs. Never mutates
// snap or ledger and never auto-binds candidates.
func MatchUnknownTxCandidates(snap snapshot.Snapshot, f state.InFlight, nowSec int64, ledgerServerIDs map[string]bool) []Candidate {
	out := make([]Candidate, 0)
	var payload map[string]any
	if err := json.Unmarshal([]byte(f.PayloadJSON), &payload); err != nil || payload == nil {
		return out
	}

	sourceAccountID := c08ToIDString(payload["sourceAccountId"])
	destAccountID := c08ToIDString(payload["destinationAccountId"])
	categoryID := c08ToIDString(payload["categoryId"])
	comment := c09ToString(payload["comment"])
	apiType := c08ToInt64(payload["type"])
	sourceAmount, hasSrcAmt := c09ToFloat64OK(payload["sourceAmount"])
	destAmount, _ := c09ToFloat64OK(payload["destinationAmount"])
	if !hasSrcAmt || apiType < 2 || apiType > 4 {
		return out
	}

	winStartMs := (f.ReqTimeSec - 5) * 1000
	winEndMs := (f.ReqTimeSec+5)*1000 + 999
	createdStart := f.SubmittedAt - 60
	createdEnd := nowSec + 5
	selfUID := c09SnapshotSelfUID(snap)

	txRows := snap[snapshot.TableTransaction]
	txByID := make(map[string]snapshot.RowData, len(txRows))
	for k, row := range txRows {
		if row == nil {
			continue
		}
		id := c08ToIDString(row["transaction_id"])
		if id == "" {
			id = k
		}
		txByID[id] = row
	}

	notesContent := make(map[string]string)
	for _, row := range snap[snapshot.TableTransactionNotes] {
		if row == nil || c08ToBool(row["deleted"]) {
			continue
		}
		txID := c08ToIDString(row["transaction_id"])
		if txID != "" {
			notesContent[txID] = c09ToString(row["content"])
		}
	}
	tagIDsByTx := make(map[string][]string)
	for _, row := range snap[snapshot.TableTransactionTagIndex] {
		if row == nil || c08ToBool(row["deleted"]) {
			continue
		}
		txID := c08ToIDString(row["transaction_id"])
		tagID := c08ToIDString(row["tag_id"])
		if txID != "" && tagID != "" {
			tagIDsByTx[txID] = append(tagIDsByTx[txID], tagID)
		}
	}
	for k := range tagIDsByTx {
		sort.Strings(tagIDsByTx[k])
	}

	for _, row := range txRows {
		if row == nil || c08ToBool(row["deleted"]) {
			continue
		}
		if selfUID != "" && c08ToIDString(row["uid"]) != selfUID {
			continue
		}
		dbType := c08ToInt64(row["type"])
		// API 2->DB 2, 3->DB 3, 4->DB 4; DB type=5 (second leg) is never a main candidate.
		if dbType != apiType || dbType < 2 || dbType > 4 {
			continue
		}
		mainID := c08ToIDString(row["transaction_id"])
		if mainID == "" || ledgerServerIDs[mainID] {
			continue
		}
		if c08ToIDString(row["account_id"]) != sourceAccountID {
			continue
		}
		rowAmt, okAmt := c09ToFloat64OK(row["amount"])
		if !okAmt || math.Abs(rowAmt-sourceAmount) > 1e-9 {
			continue
		}
		if c08ToIDString(row["category_id"]) != categoryID {
			continue
		}
		txTime := c08ToInt64(row["transaction_time"])
		if txTime < winStartMs || txTime > winEndMs {
			continue
		}
		createdSec := c08ToInt64(row["created_unix_time"])
		if createdSec < createdStart || createdSec > createdEnd {
			continue
		}
		// Strict comment match (payload empty comment requires row comment empty).
		if c09ToString(row["comment"]) != comment {
			continue
		}

		relatedServerID := ""
		relatedAmount := float64(0)
		if dbType == 4 {
			// Transfer: additionally verify related_account_id (when present) and
			// strong-check second leg amount == destinationAmount.
			if destAccountID != "" && destAccountID != "0" {
				if rawRelAcct, exists := row["related_account_id"]; exists && c08ToIDString(rawRelAcct) != "" {
					if c08ToIDString(rawRelAcct) != destAccountID {
						continue
					}
				}
			}
			relID := c08ToIDString(row["related_id"])
			if relID == "" || relID == "0" {
				continue
			}
			relRow, found := txByID[relID]
			if !found || relRow == nil || c08ToBool(relRow["deleted"]) {
				continue
			}
			relAmt, okRelAmt := c09ToFloat64OK(relRow["amount"])
			if !okRelAmt || math.Abs(relAmt-destAmount) > 1e-9 {
				continue
			}
			relatedServerID = c08ToIDString(relRow["transaction_id"])
			if relatedServerID == "" {
				relatedServerID = relID
			}
			relatedAmount = relAmt
		}

		tags := tagIDsByTx[mainID]
		if tags == nil {
			tags = []string{}
		}
		out = append(out, Candidate{
			ServerID:             mainID,
			RelatedServerID:      relatedServerID,
			Type:                 dbType,
			AccountID:            c08ToIDString(row["account_id"]),
			DestinationAccountID: destAccountID,
			Amount:               rowAmt,
			RelatedAccountAmount: relatedAmount,
			CategoryID:           c08ToIDString(row["category_id"]),
			TimeSec:              txTime / 1000,
			TransactionTime:      txTime,
			CreatedUnixTime:      createdSec,
			Comment:              c09ToString(row["comment"]),
			Notes:                notesContent[mainID],
			TagIDs:               append([]string{}, tags...),
		})
	}

	sort.SliceStable(out, func(i, j int) bool {
		ai, ea := strconv.ParseInt(out[i].ServerID, 10, 64)
		aj, eb := strconv.ParseInt(out[j].ServerID, 10, 64)
		if ea == nil && eb == nil {
			return ai < aj
		}
		return out[i].ServerID < out[j].ServerID
	})
	return out
}

func c09MatchUnknownPictureCandidates(snap snapshot.Snapshot, f state.InFlight, nowSec int64, selfUID string) []PictureCandidate {
	out := make([]PictureCandidate, 0)
	submittedAt := f.SubmittedAt
	for _, row := range snap[snapshot.TableTransactionPictureInfo] {
		if row == nil {
			continue
		}
		if _, hasDeleted := row["deleted"]; hasDeleted && c08ToBool(row["deleted"]) {
			continue
		}
		// transaction_id == 0 (compare string form so "0" and numeric 0 both match).
		if c08ToIDString(row["transaction_id"]) != "0" {
			continue
		}
		if selfUID != "" && c08ToIDString(row["uid"]) != selfUID {
			continue
		}
		createdSec := c08ToInt64(row["created_unix_time"])
		if createdSec < submittedAt-60 || createdSec > nowSec {
			continue
		}
		pid := c08ToIDString(row["picture_id"])
		if pid == "" {
			continue
		}
		ext := ""
		if v, ok := row["picture_extension"]; ok {
			ext = c09ToString(v)
		} else if v, ok := row["ext"]; ok {
			ext = c09ToString(v)
		}
		out = append(out, PictureCandidate{PictureID: pid, Ext: ext, CreatedUnixTime: createdSec})
	}
	sort.SliceStable(out, func(i, j int) bool {
		ai, ea := strconv.ParseInt(out[i].PictureID, 10, 64)
		aj, eb := strconv.ParseInt(out[j].PictureID, 10, 64)
		if ea == nil && eb == nil {
			return ai < aj
		}
		return out[i].PictureID < out[j].PictureID
	})
	return out
}

func c09LedgerServerIDSet(ctx context.Context, store *state.Store) (map[string]bool, error) {
	set := make(map[string]bool)
	rows, err := store.DB().QueryContext(ctx,
		`SELECT COALESCE(server_id, '') FROM replay_ledger WHERE server_id IS NOT NULL AND server_id != ''`)
	if err != nil {
		return nil, fmt.Errorf("replay: query ledger server_ids: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var sid string
		if err := rows.Scan(&sid); err != nil {
			return nil, fmt.Errorf("replay: scan ledger server_id: %w", err)
		}
		if strings.TrimSpace(sid) != "" {
			set[strings.TrimSpace(sid)] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("replay: iterate ledger server_ids: %w", err)
	}
	return set, nil
}

func c09SnapshotSelfUID(snap snapshot.Snapshot) string {
	for _, row := range snap[snapshot.TableUser] {
		if row != nil {
			if uid := c08ToIDString(row["uid"]); uid != "" {
				return uid
			}
		}
	}
	return ""
}

func c09PictureContextStagingKey(payloadJSON string) string {
	var ctxObj c07PictureUnknownContext
	if err := json.Unmarshal([]byte(payloadJSON), &ctxObj); err == nil {
		return ctxObj.StagingKey
	}
	return ""
}

func c09PayloadPictureIDs(payloadJSON string) []string {
	var m map[string]any
	if err := json.Unmarshal([]byte(payloadJSON), &m); err != nil || m == nil {
		return []string{}
	}
	raw, ok := m["pictureIds"]
	if !ok || raw == nil {
		return []string{}
	}
	arr, ok := raw.([]any)
	if !ok {
		return []string{}
	}
	out := make([]string, 0, len(arr))
	for _, v := range arr {
		if s := c08ToIDString(v); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func c09ToString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case []byte:
		return string(x)
	default:
		return c08ToIDString(x)
	}
}

func c09ToFloat64OK(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	case float32:
		return float64(x), true
	case int64:
		return float64(x), true
	case int:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	default:
		return 0, false
	}
}
