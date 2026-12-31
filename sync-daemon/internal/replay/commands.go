package replay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// ErrNewCandidatesFound is returned by ExecuteManualCommand for replay_once (B1)
// when a fresh pre-replay snapshot check finds >=1 matching server candidates.
// Zero POSTs are made in that case; callers may use errors.Is to recognize it.
var ErrNewCandidatesFound = errors.New("发现疑似已入账候选，请改用绑定已入账指令 (bind_tx)")

// ExecuteManualCommand executes one human inbox command synchronously.
// Caller (C14) MUST hold the flock and invoke serially in the main loop; no
// background goroutines are started. Never loops or retries unknown POSTs.
func ExecuteManualCommand(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error {
	if deps.Store == nil || deps.S3 == nil {
		return errors.New("replay: ExecuteManualCommand: nil Store or S3 dependency")
	}
	if strings.TrimSpace(cmd.DeviceID) == "" || cmd.Seq <= 0 {
		return fmt.Errorf("replay: ExecuteManualCommand: invalid deviceId/seq (%q/%d)", cmd.DeviceID, cmd.Seq)
	}

	switch cmd.Type {
	case protocol.ActionBindTx:
		return c09CmdBindTx(ctx, deps, cmd)
	case protocol.ActionReplayOnce:
		return c09CmdReplayOnce(ctx, deps, cmd)
	case protocol.ActionReturnFailed:
		return c09CmdReturnFailed(ctx, deps, cmd)
	case protocol.ActionBindPic:
		return c09CmdBindPic(ctx, deps, cmd)
	case protocol.ActionRetryPicUpload:
		return c09CmdRetryPicUpload(ctx, deps, cmd)
	case protocol.ActionAbandonPicAndFail:
		return c09CmdAbandonPicAndFail(ctx, deps, cmd)
	default:
		return fmt.Errorf("replay: ExecuteManualCommand: unsupported command type %q", cmd.Type)
	}
}

func c09CmdBindTx(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error {
	serverID := strings.TrimSpace(cmd.ServerID)
	if sidNum, err := strconv.ParseInt(serverID, 10, 64); err != nil || sidNum <= 0 {
		return fmt.Errorf("replay: bind_tx: serverId %q must be a positive integer", cmd.ServerID)
	}
	store := deps.Store
	inf, err := store.GetInFlight(ctx, cmd.DeviceID, cmd.Seq)
	if err != nil {
		return fmt.Errorf("replay: bind_tx GetInFlight: %w", err)
	}
	if inf == nil {
		led, lErr := store.GetLedger(ctx, cmd.DeviceID, cmd.Seq)
		if lErr != nil {
			return fmt.Errorf("replay: bind_tx GetLedger: %w", lErr)
		}
		if led != nil {
			return fmt.Errorf("replay: bind_tx: %s/%d 已结案（replay_ledger 已存在 status=%s），无需绑定", cmd.DeviceID, cmd.Seq, led.Status)
		}
		return fmt.Errorf("replay: bind_tx: 未找到 %s/%d 的 in_flight 行", cmd.DeviceID, cmd.Seq)
	}

	occupied, err := store.HasLedgerByServerID(ctx, serverID)
	if err != nil {
		return fmt.Errorf("replay: bind_tx HasLedgerByServerID: %w", err)
	}
	if occupied {
		return fmt.Errorf("replay: bind_tx: serverId %s 已被其他 replay_ledger 绑定，拒绝一账多绑", serverID)
	}

	if deps.LoadSnapshot == nil {
		return errors.New("replay: bind_tx: nil LoadSnapshot")
	}
	snap, err := deps.LoadSnapshot(ctx)
	if err != nil {
		return fmt.Errorf("replay: bind_tx LoadSnapshot: %w", err)
	}
	idx := snapshot.NewReadbackIndex(snap)
	rb, rowIDs, err := snapshot.BuildAckFields(serverID, idx)
	if err != nil || rb == nil {
		return fmt.Errorf("replay: bind_tx: serverId %s 在快照中读回失败，不绑定: %w", serverID, err)
	}

	nowSec := c08NowSec(deps)
	uploadedPicIDs := c09PayloadPictureIDs(inf.PayloadJSON)
	ack := protocol.NewSuccessAck(protocol.SuccessAckParams{
		Epoch:                        deps.Epoch,
		DeviceID:                     inf.DeviceID,
		Seq:                          inf.Seq,
		LocalID:                      inf.LocalID,
		RelatedLocalID:               c08StrPtrOrNil(inf.RelatedLocalID),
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
	ackJSON, err := json.Marshal(ack)
	if err != nil {
		return fmt.Errorf("replay: bind_tx marshal ack: %w", err)
	}
	if rowIDs == nil {
		rowIDs = map[string][]string{}
	}
	rowIDsJSON, err := json.Marshal(rowIDs)
	if err != nil {
		return fmt.Errorf("replay: bind_tx marshal rowIDs: %w", err)
	}
	picsJSON, err := json.Marshal(c08NonNilStrings(uploadedPicIDs))
	if err != nil {
		return fmt.Errorf("replay: bind_tx marshal picture IDs: %w", err)
	}
	payloadHash := inf.PayloadHash
	if payloadHash == "" {
		payloadHash = c07sha256Hex([]byte(inf.PayloadJSON))
	}

	entry := state.LedgerEntry{
		DeviceID:           inf.DeviceID,
		Seq:                inf.Seq,
		LocalID:            inf.LocalID,
		RelatedLocalID:     inf.RelatedLocalID,
		Status:             protocol.StatusSuccess,
		PayloadHash:        payloadHash,
		ServerID:           rb.ServerID,
		RelatedServerID:    c08DerefStr(rb.RelatedServerID),
		RowIDsJSON:         string(rowIDsJSON),
		AckBody:            string(ackJSON),
		UploadedPictureIDs: string(picsJSON),
		ReplayedAt:         nowSec,
		Confirmed:          false,
	}
	inserted, err := store.CommitDeterminedLedger(ctx, entry)
	if err != nil {
		return fmt.Errorf("replay: bind_tx CommitDeterminedLedger: %w", err)
	}
	if inserted {
		ackKey := s3.AckKey(inf.DeviceID, inf.Seq)
		if _, pErr := deps.S3.PutObject(ctx, ackKey, ackJSON, "application/json"); pErr != nil {
			c08Warnf(deps, "bind_tx PUT ack %s failed (ledger holds ack_body): %v", ackKey, pErr)
		}
	}

	// Ledger is durable -> delete residual bucket outbox.
	obKey := s3.OutboxKey(inf.DeviceID, inf.Seq)
	if dErr := deps.S3.DeleteObject(ctx, obKey); dErr != nil {
		c08Warnf(deps, "bind_tx DELETE outbox %s failed: %v", obKey, dErr)
	}

	// Only clean staging pictures that actually belong to this transaction's
	// picture_info rows; unassociated uploaded pictures are preserved.
	txPicSet := make(map[string]bool, len(rb.ServerPictureInfos))
	for _, pi := range rb.ServerPictureInfos {
		if pid := c08ToIDString(pi["picture_id"]); pid != "" {
			txPicSet[pid] = true
		}
	}
	seenKey := make(map[string]bool)
	for _, picID := range uploadedPicIDs {
		if !txPicSet[picID] {
			continue
		}
		stKey, ok, sErr := store.GetStagingKeyByServerPictureID(ctx, picID)
		if sErr != nil || !ok || !strings.HasPrefix(stKey, c08StagingPicturesPrefix) || seenKey[stKey] {
			continue
		}
		seenKey[stKey] = true
		if dErr := deps.S3.DeleteObject(ctx, stKey); dErr != nil {
			c08Warnf(deps, "bind_tx DELETE staging picture %s failed: %v", stKey, dErr)
		}
	}
	return nil
}

func c09CmdReplayOnce(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error {
	store := deps.Store
	inf, err := store.GetInFlight(ctx, cmd.DeviceID, cmd.Seq)
	if err != nil {
		return fmt.Errorf("replay: replay_once GetInFlight: %w", err)
	}
	if inf == nil {
		return fmt.Errorf("replay: replay_once: %s/%d 的 in_flight 不存在（可能已结案）", cmd.DeviceID, cmd.Seq)
	}
	if inf.Stage != protocol.StageTransaction || inf.State != protocol.StateUnknown {
		return fmt.Errorf("replay: replay_once: 仅允许 stage='transaction' 且 state='unknown' 的行（当前 stage=%s state=%s）", inf.Stage, inf.State)
	}
	if strings.TrimSpace(inf.KnownServerID) != "" {
		return fmt.Errorf("replay: replay_once: known_server_id=%s 非空，系统会自动闭环补账本，拒绝手动重放", inf.KnownServerID)
	}
	if deps.LoadSnapshot == nil {
		return errors.New("replay: replay_once: nil LoadSnapshot")
	}

	// Fresh snapshot check immediately before any POST (0 POST if candidates appear).
	snap, err := deps.LoadSnapshot(ctx)
	if err != nil {
		return fmt.Errorf("replay: replay_once 复查快照失败，未发 POST: %w", err)
	}
	ledgerServerIDs, err := c09LedgerServerIDSet(ctx, store)
	if err != nil {
		return err
	}
	cands := MatchUnknownTxCandidates(snap, *inf, c08NowSec(deps), ledgerServerIDs)
	if len(cands) > 0 {
		if cands == nil {
			cands = []Candidate{}
		}
		cj, mErr := json.Marshal(c09TxCandidateJSON{Kind: "transaction", Candidates: cands})
		if mErr != nil {
			return fmt.Errorf("replay: replay_once marshal candidates: %w", mErr)
		}
		if uErr := store.UpdateInFlightCandidates(ctx, inf.DeviceID, inf.Seq, string(cj)); uErr != nil {
			return fmt.Errorf("replay: replay_once update candidates: %w", uErr)
		}
		return fmt.Errorf("%w（新快照发现 %d 条候选）", ErrNewCandidatesFound, len(cands))
	}

	var payloadMap map[string]any
	if err := json.Unmarshal([]byte(inf.PayloadJSON), &payloadMap); err != nil || payloadMap == nil {
		return fmt.Errorf("replay: replay_once: in_flight payload_json 不是合法 JSON object: %v", err)
	}
	utcOffsetMin := ExtractUTCOffset(payloadMap)
	nowSec := c08NowSec(deps)

	// Switch to posting with fresh submitted_at, keeping original finalPayload /
	// clientSessionId / payload_hash unchanged. Update SQL only (no stage change).
	resUpd, uErr := store.DB().ExecContext(ctx,
		`UPDATE in_flight SET state = ?, submitted_at = ?, updated_at = ? WHERE device_id = ? AND seq = ?`,
		protocol.StatePosting, nowSec, nowSec, inf.DeviceID, inf.Seq)
	if uErr != nil {
		return fmt.Errorf("replay: replay_once mark posting: %w", uErr)
	}
	if n, _ := resUpd.RowsAffected(); n != 1 {
		return fmt.Errorf("replay: replay_once: expected 1 in_flight row updated, got %d", n)
	}

	relPtr := c08StrPtrOrNil(inf.RelatedLocalID)
	item := PreparedItem{
		OutboxKey: s3.OutboxKey(inf.DeviceID, inf.Seq),
		DeviceID:  inf.DeviceID,
		Seq:       inf.Seq,
		Envelope: protocol.OutboxEnvelope{
			V:               protocol.ProtocolV,
			Epoch:           deps.Epoch,
			DeviceID:        inf.DeviceID,
			Seq:             inf.Seq,
			LocalID:         inf.LocalID,
			RelatedLocalID:  relPtr,
			ClientSessionID: inf.ClientSessionID,
		},
		FinalPayload:       []byte(inf.PayloadJSON),
		FinalPayloadHash:   inf.PayloadHash,
		UploadedPictureIDs: c09PayloadPictureIDs(inf.PayloadJSON),
		LocalID:            inf.LocalID,
		RelatedLocalID:     relPtr,
		UTCOffsetMin:       utcOffsetMin,
		ReqTimeSec:         inf.ReqTimeSec,
		InFlightClaimed:    true,
	}

	// Exactly ONE POST via C08 (no loop, no retry on unknown).
	res, execErr := ExecutePreparedBatch(ctx, deps, []PreparedItem{item})
	if execErr != nil {
		return fmt.Errorf("replay: replay_once ExecutePreparedBatch: %w", execErr)
	}
	if res.UnknownStopped {
		return errors.New("重放后仍未确认，仍保持 unknown（不会自动重试，请继续人工核查）")
	}
	return nil
}

func c09CmdReturnFailed(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error {
	inf, err := deps.Store.GetInFlight(ctx, cmd.DeviceID, cmd.Seq)
	if err != nil {
		return fmt.Errorf("replay: return_failed GetInFlight: %w", err)
	}
	if inf == nil {
		return fmt.Errorf("replay: return_failed: %s/%d 的 in_flight 不存在（可能已结案）", cmd.DeviceID, cmd.Seq)
	}
	if inf.Stage != protocol.StageTransaction {
		return fmt.Errorf("replay: return_failed: 要求 stage='transaction'（当前 stage=%s）", inf.Stage)
	}
	uploadedIDs := c09PayloadPictureIDs(inf.PayloadJSON)
	return c09CommitConfirmedNotCreated(ctx, deps, inf, uploadedIDs, "人工确认服务端未创建，按失败返回")
}

func c09CmdBindPic(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error {
	if strings.TrimSpace(cmd.PictureID) == "" {
		return errors.New("replay: bind_pic: pictureId 不能为空")
	}
	inf, err := deps.Store.GetInFlight(ctx, cmd.DeviceID, cmd.Seq)
	if err != nil {
		return fmt.Errorf("replay: bind_pic GetInFlight: %w", err)
	}
	if inf == nil {
		return fmt.Errorf("replay: bind_pic: %s/%d 的 in_flight 不存在（可能已结案）", cmd.DeviceID, cmd.Seq)
	}
	if inf.Stage != protocol.StagePictureUpload {
		return fmt.Errorf("replay: bind_pic: 要求 stage='picture_upload'（当前 stage=%s）", inf.Stage)
	}
	stagingKey := strings.TrimSpace(cmd.StagingKey)
	if stagingKey == "" {
		stagingKey = inf.StagingKey
	}
	sha256 := ""
	picCSID := inf.ClientSessionID
	var ctxObj c07PictureUnknownContext
	if err := json.Unmarshal([]byte(inf.PayloadJSON), &ctxObj); err == nil {
		sha256 = ctxObj.SHA256
		if picCSID == "" {
			picCSID = ctxObj.ClientSessionID
		}
		if stagingKey == "" {
			stagingKey = ctxObj.StagingKey
		}
	}
	if stagingKey == "" {
		return errors.New("replay: bind_pic: stagingKey 为空（指令与 in_flight 均未提供）")
	}

	if _, err := deps.Store.PutUploadedPicture(ctx, state.UploadedPicture{
		StagingKey:      stagingKey,
		ServerPictureID: strings.TrimSpace(cmd.PictureID),
		SHA256:          sha256,
		ClientSessionID: picCSID,
		UploadedAt:      c08NowSec(deps),
	}); err != nil {
		return fmt.Errorf("replay: bind_pic PutUploadedPicture: %w", err)
	}
	// Keep the bucket outbox object: next round LIST re-claims it, reuses the map
	// entry just bound plus previously mapped pictures, and uploads only the rest.
	if err := deps.Store.DeleteInFlight(ctx, inf.DeviceID, inf.Seq); err != nil {
		return fmt.Errorf("replay: bind_pic DeleteInFlight: %w", err)
	}
	return nil
}

func c09CmdRetryPicUpload(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error {
	inf, err := deps.Store.GetInFlight(ctx, cmd.DeviceID, cmd.Seq)
	if err != nil {
		return fmt.Errorf("replay: retry_pic_upload GetInFlight: %w", err)
	}
	if inf == nil {
		return fmt.Errorf("replay: retry_pic_upload: %s/%d 的 in_flight 不存在（可能已结案）", cmd.DeviceID, cmd.Seq)
	}
	if inf.Stage != protocol.StagePictureUpload {
		return fmt.Errorf("replay: retry_pic_upload: 要求 stage='picture_upload'（当前 stage=%s）", inf.Stage)
	}
	// Keep bucket outbox; already-mapped pictures are skipped via uploaded_picture_map.
	if err := deps.Store.DeleteInFlight(ctx, inf.DeviceID, inf.Seq); err != nil {
		return fmt.Errorf("replay: retry_pic_upload DeleteInFlight: %w", err)
	}
	return nil
}

func c09CmdAbandonPicAndFail(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error {
	inf, err := deps.Store.GetInFlight(ctx, cmd.DeviceID, cmd.Seq)
	if err != nil {
		return fmt.Errorf("replay: abandon_pic_and_fail GetInFlight: %w", err)
	}
	if inf == nil {
		return fmt.Errorf("replay: abandon_pic_and_fail: %s/%d 的 in_flight 不存在（可能已结案）", cmd.DeviceID, cmd.Seq)
	}
	if inf.Stage != protocol.StagePictureUpload {
		return fmt.Errorf("replay: abandon_pic_and_fail: 要求 stage='picture_upload'（当前 stage=%s）", inf.Stage)
	}
	uploadedIDs := []string{}
	var ctxObj c07PictureUnknownContext
	if err := json.Unmarshal([]byte(inf.PayloadJSON), &ctxObj); err == nil {
		uploadedIDs = append(uploadedIDs, ctxObj.PictureIDs...)
	}
	// Record the already-uploaded server picture IDs in the failed ledger row so
	// confirm.ignoredSeqs / remove_unused cleanup can later release them. The
	// uploaded_picture_map rows and staging objects are intentionally preserved.
	return c09CommitConfirmedNotCreated(ctx, deps, inf, uploadedIDs, "人工确认服务端未创建整笔交易，放弃图片阶段并标失败")
}

func c09CommitConfirmedNotCreated(ctx context.Context, deps ReplayDeps, inf *state.InFlight, uploadedPicIDs []string, msg string) error {
	nowSec := c08NowSec(deps)
	ack := protocol.NewFailedAck(deps.Epoch, inf.DeviceID, inf.Seq, inf.LocalID,
		c08StrPtrOrNil(inf.RelatedLocalID), protocol.CodeConfirmedNotCreated, 0, msg)
	ack.ReplayedAt = nowSec
	ackJSON, err := json.Marshal(ack)
	if err != nil {
		return fmt.Errorf("replay: marshal confirmed_not_created ack: %w", err)
	}
	picsJSON, err := json.Marshal(c08NonNilStrings(uploadedPicIDs))
	if err != nil {
		return fmt.Errorf("replay: marshal uploaded_picture_ids: %w", err)
	}
	entry := state.LedgerEntry{
		DeviceID:           inf.DeviceID,
		Seq:                inf.Seq,
		LocalID:            inf.LocalID,
		RelatedLocalID:     inf.RelatedLocalID,
		Status:             protocol.StatusFailed,
		Code:               protocol.CodeConfirmedNotCreated,
		ErrorMessage:       msg,
		PayloadHash:        inf.PayloadHash,
		RowIDsJSON:         "{}",
		AckBody:            string(ackJSON),
		UploadedPictureIDs: string(picsJSON),
		ReplayedAt:         nowSec,
		Confirmed:          false,
	}
	inserted, err := deps.Store.CommitDeterminedLedger(ctx, entry)
	if err != nil {
		return fmt.Errorf("replay: CommitDeterminedLedger confirmed_not_created: %w", err)
	}
	if inserted {
		ackKey := s3.AckKey(inf.DeviceID, inf.Seq)
		if _, pErr := deps.S3.PutObject(ctx, ackKey, ackJSON, "application/json"); pErr != nil {
			c08Warnf(deps, "PUT failed ack %s failed (ledger holds ack_body): %v", ackKey, pErr)
		}
	}
	obKey := s3.OutboxKey(inf.DeviceID, inf.Seq)
	if dErr := deps.S3.DeleteObject(ctx, obKey); dErr != nil {
		c08Warnf(deps, "DELETE outbox %s after confirmed_not_created failed: %v", obKey, dErr)
	}
	return nil
}
