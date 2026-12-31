package replay

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"strings"
	"sync"
	"time"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// LoadSnapshotFunc takes a consistent snapshot of the 10 mirror tables (in
// production C14 backs up the live SQLite DB to a temp dir and calls
// snapshot.ReadSnapshotTables). Injected into tests as a counting/dynamic loader.
type LoadSnapshotFunc func(ctx context.Context) (snapshot.Snapshot, error)

// ReplayDeps bundles dependencies shared by C08 replay execution and C09/C14 callers.
type ReplayDeps struct {
	Store        *state.Store
	S3           s3.API
	API          ezapi.API
	LoadSnapshot LoadSnapshotFunc
	Epoch        int64
	DeviceID     string // compatibility field; outbox traversal covers all devices
	Now          func() int64
	Logger       *log.Logger
}

// SuccessRecord records one AddTransaction OutcomeSuccess whose final ledger/ack
// flush awaits the unified D14 snapshot readback.
type SuccessRecord struct {
	OutboxKey          string
	DeviceID           string
	Seq                int64
	LocalID            string
	RelatedLocalID     *string
	ServerID           string
	PayloadHash        string
	UploadedPictureIDs []string
	StagingKeys        []string
}

// BatchResult summarizes one ExecutePreparedBatch / RunReplayStage run.
type BatchResult struct {
	SuccessCount        int
	FailedCount         int
	UnknownStopped      bool
	FirstUnknownRef     string
	RecoveredKnownCount int
}

const (
	c08StagingPicturesPrefix = "staging_pictures/"
	c08MaxLastErrorLen       = 500
)

// Package-level guard asserting the same (dev, seq) is never executed concurrently
// by two ExecutePreparedBatch calls in this process (claim in state.db is the
// cross-process/persistent guard).
var (
	c08InProgressMu sync.Mutex
	c08InProgress   = make(map[string]bool)
)

func c08AcquireInProgress(key string) bool {
	c08InProgressMu.Lock()
	defer c08InProgressMu.Unlock()
	if c08InProgress[key] {
		return false
	}
	c08InProgress[key] = true
	return true
}

func c08ReleaseInProgress(key string) {
	c08InProgressMu.Lock()
	delete(c08InProgress, key)
	c08InProgressMu.Unlock()
}

func c08NowSec(deps ReplayDeps) int64 {
	if deps.Now != nil {
		return deps.Now()
	}
	return time.Now().Unix()
}

func c08Logger(deps ReplayDeps) *log.Logger {
	if deps.Logger != nil {
		return deps.Logger
	}
	return log.Default()
}

func c08Warnf(deps ReplayDeps, format string, args ...any) {
	c08Logger(deps).Printf("replay WARN: "+format, args...)
}

func c08DerefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func c08StrPtrOrNil(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func c08NonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func c08RowMaps(rows []snapshot.RowData) []map[string]any {
	out := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		out = append(out, map[string]any(r))
	}
	return out
}

func c08FailedCodeForResult(res ezapi.Result) string {
	if ezapi.IsBeforeBalanceModificationErrCode(res.ErrorCode) ||
		res.ErrorCode == 2*100000+5*1000+28 || // Normal(CATEGORY_NORMAL=2, sub=5, idx=28) -> 205028
		strings.Contains(res.ErrorMessage, "ErrCannotAddTransactionBeforeBalanceModificationTransaction") ||
		strings.Contains(strings.ToLower(res.ErrorMessage), "cannot add transaction before balance modification transaction") {
		return protocol.CodeBeforeBalanceModification
	}
	if res.AuthError {
		return protocol.CodeAuthError
	}
	return protocol.CodeServerRejected
}

func c08ResultSummary(res ezapi.Result) string {
	msg := fmt.Sprintf("transaction unknown: status=%d errorCode=%d msg=%s body=%s err=%v",
		res.StatusCode, res.ErrorCode, res.ErrorMessage, string(res.RawBody), res.Err)
	r := []rune(msg)
	if len(r) > c08MaxLastErrorLen {
		msg = string(r[:c08MaxLastErrorLen])
	}
	return msg
}

// ExecutePreparedBatch serially claims (unless InFlightClaimed) and POSTs prepared
// transaction items, handling D20 outcomes and finally flushing successful items
// through one unified D14 readback in FlushSuccessRecords.
func ExecutePreparedBatch(ctx context.Context, deps ReplayDeps, items []PreparedItem) (BatchResult, error) {
	var res BatchResult
	if len(items) == 0 {
		return res, nil
	}
	if deps.Store == nil || deps.S3 == nil || deps.API == nil {
		return res, errors.New("replay: ExecutePreparedBatch: nil Store, S3, or API dependency")
	}

	var successList []SuccessRecord
	for _, rawItem := range items {
		item := rawItem
		if item.DeviceID == "" {
			item.DeviceID = item.Envelope.DeviceID
		}
		if item.Seq == 0 {
			item.Seq = item.Envelope.Seq
		}
		if item.LocalID == "" {
			item.LocalID = item.Envelope.LocalID
		}
		if item.RelatedLocalID == nil {
			item.RelatedLocalID = item.Envelope.RelatedLocalID
		}
		if item.OutboxKey == "" {
			item.OutboxKey = s3.OutboxKey(item.DeviceID, item.Seq)
		}
		if item.FinalPayloadHash == "" {
			item.FinalPayloadHash = c07sha256Hex(item.FinalPayload)
		}
		if item.ReqTimeSec == 0 {
			if t, err := c08PayloadTimeFromBytes(item.FinalPayload); err == nil {
				item.ReqTimeSec = t
			}
		}

		progressKey := fmt.Sprintf("%s:%d", item.DeviceID, item.Seq)
		if !c08AcquireInProgress(progressKey) {
			c08Warnf(deps, "skipping concurrently executing item %s", progressKey)
			continue
		}

		nextShouldStop, itemErr := func() (bool, error) {
			defer c08ReleaseInProgress(progressKey)

			if !item.InFlightClaimed {
				now := c08NowSec(deps)
				claimed, cErr := deps.Store.ClaimInFlight(ctx, state.InFlight{
					DeviceID:        item.DeviceID,
					Seq:             item.Seq,
					LocalID:         item.LocalID,
					RelatedLocalID:  c08DerefStr(item.RelatedLocalID),
					Stage:           protocol.StageTransaction,
					State:           protocol.StatePosting,
					ClientSessionID: item.Envelope.ClientSessionID,
					ReqTimeSec:      item.ReqTimeSec,
					SubmittedAt:     now,
					PayloadJSON:     string(item.FinalPayload),
					PayloadHash:     item.FinalPayloadHash,
					CreatedAt:       now,
					UpdatedAt:       now,
				})
				if cErr != nil {
					return false, fmt.Errorf("replay: claim in_flight %s: %w", progressKey, cErr)
				}
				if !claimed {
					return false, nil
				}
			} else {
				// C07 (or C09 replay_once) already owns/created the in_flight row:
				// NEVER ClaimInFlight again; ensure stage/state are transaction/posting.
				resUpd, uErr := deps.Store.DB().ExecContext(ctx,
					`UPDATE in_flight SET stage = ?, state = ?, updated_at = ? WHERE device_id = ? AND seq = ?`,
					protocol.StageTransaction, protocol.StatePosting, c08NowSec(deps), item.DeviceID, item.Seq)
				if uErr != nil {
					return false, fmt.Errorf("replay: ensure posting in_flight %s: %w", progressKey, uErr)
				}
				if n, _ := resUpd.RowsAffected(); n != 1 {
					c08Warnf(deps, "in_flight row missing for InFlightClaimed item %s; skipping POST", progressKey)
					return false, nil
				}
			}

			apiRes := deps.API.AddTransaction(ctx, item.FinalPayload, item.UTCOffsetMin)

			switch apiRes.Outcome {
			case ezapi.OutcomeSuccess:
				// Persist known_server_id immediately before doing anything else;
				// if this DB write fails, abort at once and never POST the next item.
				if uErr := deps.Store.UpdateKnownServerID(ctx, item.DeviceID, item.Seq, apiRes.MainServerID); uErr != nil {
					return false, fmt.Errorf("replay: persist known_server_id for %s: %w", progressKey, uErr)
				}
				stagingKeys := make([]string, 0, len(item.UploadedPictureIDs))
				seenStaging := make(map[string]bool)
				for _, picID := range item.UploadedPictureIDs {
					key, ok, mErr := deps.Store.GetStagingKeyByServerPictureID(ctx, picID)
					if mErr != nil {
						c08Warnf(deps, "reverse lookup staging key for picture %s failed: %v", picID, mErr)
						continue
					}
					if ok && key != "" && !seenStaging[key] {
						seenStaging[key] = true
						stagingKeys = append(stagingKeys, key)
					}
				}
				successList = append(successList, SuccessRecord{
					OutboxKey:          item.OutboxKey,
					DeviceID:           item.DeviceID,
					Seq:                item.Seq,
					LocalID:            item.LocalID,
					RelatedLocalID:     item.RelatedLocalID,
					ServerID:           apiRes.MainServerID,
					PayloadHash:        item.FinalPayloadHash,
					UploadedPictureIDs: c08NonNilStrings(append([]string{}, item.UploadedPictureIDs...)),
					StagingKeys:        stagingKeys,
				})
				return false, nil

			case ezapi.OutcomeFailed:
				code := c08FailedCodeForResult(apiRes)
				errorCode := int64(apiRes.ErrorCode)
				msg := apiRes.ErrorMessage
				if msg == "" {
					msg = "transaction rejected by server"
				}
				nowSec := c08NowSec(deps)

				localID := item.LocalID
				relStr := c08DerefStr(item.RelatedLocalID)
				if inf, iErr := deps.Store.GetInFlight(ctx, item.DeviceID, item.Seq); iErr == nil && inf != nil {
					if inf.LocalID != "" {
						localID = inf.LocalID
					}
					relStr = inf.RelatedLocalID
				}
				relPtr := c08StrPtrOrNil(relStr)
				epoch := deps.Epoch
				if epoch == 0 {
					epoch = item.Envelope.Epoch
				}
				ack := protocol.NewFailedAck(epoch, item.DeviceID, item.Seq, localID, relPtr, code, errorCode, msg)
				ack.ReplayedAt = nowSec
				ackJSON, mErr := json.Marshal(ack)
				if mErr != nil {
					return false, fmt.Errorf("replay: marshal failed ack %s: %w", progressKey, mErr)
				}
				picsJSON, _ := json.Marshal(c08NonNilStrings(item.UploadedPictureIDs))
				payloadHash := c07sha256Hex(item.FinalPayload)
				entry := state.LedgerEntry{
					DeviceID:           item.DeviceID,
					Seq:                item.Seq,
					LocalID:            localID,
					RelatedLocalID:     relStr,
					Status:             protocol.StatusFailed,
					Code:               code,
					ErrorCode:          errorCode,
					ErrorMessage:       msg,
					PayloadHash:        payloadHash,
					RowIDsJSON:         "{}",
					AckBody:            string(ackJSON),
					UploadedPictureIDs: string(picsJSON),
					ReplayedAt:         nowSec,
					Confirmed:          false,
				}
				inserted, lErr := deps.Store.CommitDeterminedLedger(ctx, entry)
				if lErr != nil {
					return false, fmt.Errorf("replay: commit failed ledger %s: %w", progressKey, lErr)
				}
				if inserted {
					if _, pErr := deps.S3.PutObject(ctx, s3.AckKey(item.DeviceID, item.Seq), ackJSON, "application/json"); pErr != nil {
						// Ledger durably holds ack_body; D15 / C13 resends missing acks.
						c08Warnf(deps, "PUT failed ack for %s failed (ledger holds ack_body): %v", progressKey, pErr)
					}
				}
				// Ledger ack_body is durable -> safe to delete bucket outbox now.
				if dErr := deps.S3.DeleteObject(ctx, item.OutboxKey); dErr != nil {
					c08Warnf(deps, "DELETE outbox %s after failure failed: %v", item.OutboxKey, dErr)
				}
				res.FailedCount++
				return false, nil

			case ezapi.OutcomeUnknown:
				summary := c08ResultSummary(apiRes)
				if uErr := deps.Store.MarkInFlightUnknown(ctx, item.DeviceID, item.Seq, summary, nil); uErr != nil {
					return false, fmt.Errorf("replay: mark in_flight unknown %s: %w", progressKey, uErr)
				}
				res.UnknownStopped = true
				if res.FirstUnknownRef == "" {
					res.FirstUnknownRef = progressKey
				}
				return true, nil

			default:
				// Unrecognized outcome -> conservatively treat as unknown and stop.
				summary := c08ResultSummary(apiRes)
				if uErr := deps.Store.MarkInFlightUnknown(ctx, item.DeviceID, item.Seq, summary, nil); uErr != nil {
					return false, fmt.Errorf("replay: mark in_flight unknown (default) %s: %w", progressKey, uErr)
				}
				res.UnknownStopped = true
				if res.FirstUnknownRef == "" {
					res.FirstUnknownRef = progressKey
				}
				return true, nil
			}
		}()

		if itemErr != nil {
			return res, itemErr
		}
		if nextShouldStop {
			break
		}
	}

	if len(successList) > 0 {
		if fErr := FlushSuccessRecords(ctx, deps, successList); fErr != nil {
			return res, fErr
		}
		res.SuccessCount += len(successList)
	}
	return res, nil
}

type c08FlushItem struct {
	rec     SuccessRecord
	entry   state.LedgerEntry
	ackBody []byte
	obKey   string
}

// FlushSuccessRecords performs ONLY the D14 unified snapshot readback + single-tx
// ledger commit / in_flight deletion + ack PUTs + device_state PUTs + outbox /
// staging picture deletions. It never POSTs transactions and never snapshots when
// len(records) == 0.
func FlushSuccessRecords(ctx context.Context, deps ReplayDeps, records []SuccessRecord) error {
	if len(records) == 0 {
		return nil
	}
	if deps.Store == nil || deps.S3 == nil || deps.LoadSnapshot == nil {
		return errors.New("replay: FlushSuccessRecords: nil Store, S3, or LoadSnapshot dependency")
	}

	// Exactly ONE snapshot load per FlushSuccessRecords call.
	snap, err := deps.LoadSnapshot(ctx)
	if err != nil {
		return fmt.Errorf("replay: FlushSuccessRecords LoadSnapshot: %w", err)
	}
	idx := snapshot.NewReadbackIndex(snap)

	eligible := make([]c08FlushItem, 0, len(records))
	for _, rec := range records {
		rb, rowIDs, bErr := snapshot.BuildAckFields(rec.ServerID, idx)
		if bErr != nil || rb == nil {
			// Missing in snapshot (or incomplete transfer pair): leave ledger and
			// in_flight (with known_server_id) intact so C09 / next retry closes it.
			c08Warnf(deps, "D14 readback for serverId %q (%s:%d) failed, keeping in_flight for retry: %v",
				rec.ServerID, rec.DeviceID, rec.Seq, bErr)
			continue
		}

		nowSec := c08NowSec(deps)
		epoch := deps.Epoch
		ack := protocol.NewSuccessAck(protocol.SuccessAckParams{
			Epoch:                        epoch,
			DeviceID:                     rec.DeviceID,
			Seq:                          rec.Seq,
			LocalID:                      rec.LocalID,
			RelatedLocalID:               rec.RelatedLocalID,
			ServerID:                     rb.ServerID,
			RelatedServerID:              rb.RelatedServerID,
			ServerTransactionTime:        rb.ServerTransactionTime,
			RelatedServerTransactionTime: rb.RelatedServerTransactionTime,
			ServerTagIndexIDs:            rb.ServerTagIndexIDs,
			ServerTransaction:            map[string]any(rb.ServerTransaction),
			RelatedServerTransaction:     map[string]any(rb.RelatedServerTransaction),
			ServerTagIndexes:             c08RowMaps(rb.ServerTagIndexes),
			ServerNotes:                  map[string]any(rb.ServerNotes),
			ServerPictureInfos:           c08RowMaps(rb.ServerPictureInfos),
			ReplayedAt:                   nowSec,
		})
		ackJSON, mErr := json.Marshal(ack)
		if mErr != nil {
			return fmt.Errorf("replay: marshal success ack %s:%d: %w", rec.DeviceID, rec.Seq, mErr)
		}

		if rowIDs == nil {
			rowIDs = map[string][]string{}
		}
		rowIDsJSON, _ := json.Marshal(rowIDs)
		picsJSON, _ := json.Marshal(c08NonNilStrings(rec.UploadedPictureIDs))

		obKey := rec.OutboxKey
		if obKey == "" {
			obKey = s3.OutboxKey(rec.DeviceID, rec.Seq)
		}
		relServerID := c08DerefStr(rb.RelatedServerID)
		eligible = append(eligible, c08FlushItem{
			rec:     rec,
			ackBody: ackJSON,
			obKey:   obKey,
			entry: state.LedgerEntry{
				DeviceID:           rec.DeviceID,
				Seq:                rec.Seq,
				LocalID:            rec.LocalID,
				RelatedLocalID:     c08DerefStr(rec.RelatedLocalID),
				Status:             protocol.StatusSuccess,
				PayloadHash:        rec.PayloadHash,
				ServerID:           rb.ServerID,
				RelatedServerID:    relServerID,
				RowIDsJSON:         string(rowIDsJSON),
				AckBody:            string(ackJSON),
				UploadedPictureIDs: string(picsJSON),
				ReplayedAt:         nowSec,
				Confirmed:          false,
			},
		})
	}

	if len(eligible) == 0 {
		return nil
	}

	// ONE SQLite transaction for all BuildAckFields-eligible records: insert ledger
	// (ignore conflicts) and delete matching in_flight rows. Never call Store methods
	// that open their own WithTx inside this callback.
	insertedFlags := make([]bool, len(eligible))
	if err := deps.Store.WithTx(ctx, func(tx *sql.Tx) error {
		for i := range eligible {
			ins, err := deps.Store.InsertLedgerIgnoreTx(ctx, tx, eligible[i].entry)
			if err != nil {
				return err
			}
			insertedFlags[i] = ins
			if err := state.DeleteInFlightTxContext(ctx, tx, eligible[i].rec.DeviceID, eligible[i].rec.Seq); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return fmt.Errorf("replay: FlushSuccessRecords commit ledger tx: %w", err)
	}

	// Transaction committed. 1) PUT acks for newly-inserted ledger rows only (never
	// overwrite an existing bucket ack of an already-concluded ledger row).
	ackOK := make([]bool, len(eligible))
	devSet := make(map[string]bool)
	for i := range eligible {
		devSet[eligible[i].rec.DeviceID] = true
		if !insertedFlags[i] {
			ackOK[i] = true // existing ack_body belongs to D15; outbox cleanup still desired
			continue
		}
		ackKey := s3.AckKey(eligible[i].rec.DeviceID, eligible[i].rec.Seq)
		if _, pErr := deps.S3.PutObject(ctx, ackKey, eligible[i].ackBody, "application/json"); pErr != nil {
			c08Warnf(deps, "PUT ack %s failed (ledger ack_body durable for D15): %v", ackKey, pErr)
			ackOK[i] = false
			continue
		}
		ackOK[i] = true
	}

	// 2) PUT device_state/<dev>.json BEFORE any DELETE of bucket outbox (D18).
	devs := make([]string, 0, len(devSet))
	for dev := range devSet {
		devs = append(devs, dev)
	}
	sort.Strings(devs)
	dsOK := make(map[string]bool, len(devs))
	for _, dev := range devs {
		maxSeq, mErr := deps.Store.MaxLedgerSeq(ctx, dev)
		if mErr != nil {
			c08Warnf(deps, "MaxLedgerSeq for %s failed; skipping outbox cleanup for this device: %v", dev, mErr)
			continue
		}
		dsFile := protocol.DeviceStateFile{
			V:              protocol.ProtocolV,
			Epoch:          deps.Epoch,
			DeviceID:       dev,
			MaxReplayedSeq: maxSeq,
			UpdatedAt:      c08NowSec(deps),
		}
		dsJSON, mErr := json.Marshal(dsFile)
		if mErr != nil {
			c08Warnf(deps, "marshal device_state for %s failed: %v", dev, mErr)
			continue
		}
		if _, pErr := deps.S3.PutObject(ctx, s3.DeviceStateKey(dev), dsJSON, "application/json"); pErr != nil {
			c08Warnf(deps, "PUT device_state for %s failed; keeping bucket outbox for safety: %v", dev, pErr)
			continue
		}
		dsOK[dev] = true
	}

	// 3) DELETE outbox only after both ledger commit and device_state PUT succeeded
	// (and ack PUT succeeded for newly-inserted rows; failed PUTs rely on D15/C13).
	for i := range eligible {
		dev := eligible[i].rec.DeviceID
		if !dsOK[dev] || !ackOK[i] {
			continue
		}
		if dErr := deps.S3.DeleteObject(ctx, eligible[i].obKey); dErr != nil {
			c08Warnf(deps, "DELETE outbox %s failed: %v", eligible[i].obKey, dErr)
		}
	}

	// 4) Finally DELETE committed staging_pictures objects (from StagingKeys or
	// reverse lookup of uploaded_picture_map). Never fail the flush on cleanup error.
	stagingSet := make(map[string]bool)
	for i := range eligible {
		for _, k := range eligible[i].rec.StagingKeys {
			if strings.TrimSpace(k) != "" {
				stagingSet[k] = true
			}
		}
		for _, picID := range eligible[i].rec.UploadedPictureIDs {
			key, ok, mErr := deps.Store.GetStagingKeyByServerPictureID(ctx, picID)
			if mErr == nil && ok && strings.TrimSpace(key) != "" {
				stagingSet[key] = true
			}
		}
	}
	stagingKeys := make([]string, 0, len(stagingSet))
	for k := range stagingSet {
		if strings.HasPrefix(k, c08StagingPicturesPrefix) {
			stagingKeys = append(stagingKeys, k)
		}
	}
	sort.Strings(stagingKeys)
	for _, k := range stagingKeys {
		if dErr := deps.S3.DeleteObject(ctx, k); dErr != nil {
			c08Warnf(deps, "DELETE staging picture %s failed: %v", k, dErr)
		}
	}

	return nil
}

func c08PayloadTimeFromBytes(b []byte) (int64, error) {
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return 0, err
	}
	return ExtractPayloadTimeSec(m)
}
