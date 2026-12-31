package replay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/state"
)

// Result-state strings returned by PreparePicturesForOutbox.
const (
	PictureResultReady             = "ready"
	PictureResultFailed            = "failed"
	PictureResultDeferredTransient = "deferred_transient"
	PictureResultUnknownStopped    = "unknown_stopped"
)

const c07MaxLastErrorLen = 500

// PictureDeps bundles the dependencies for the pre-replay picture transfer stage.
// Now is an optional wall-clock Unix-seconds provider (nil -> time.Now().Unix).
type PictureDeps struct {
	Store *state.Store
	S3    s3.API
	API   ezapi.API
	Now   func() int64
}

// c07PictureUnknownContext is the JSON object stored in in_flight.payload_json
// when a picture upload stops in state='unknown' (stage='picture_upload').
//
// Exact JSON keys (consumed by C09 recover.go / commands.go):
//   - "payload":          original outbox transaction payload (env.Payload)
//   - "offlinePictures":  declared offline picture refs (env.OfflinePictures)
//   - "pictureIDs":       server picture IDs already completed before the stuck item ([] when none)
//   - "stagingKey":       staging key of the stuck picture (also in in_flight.staging_key)
//   - "clientSessionId":  clientSessionId of the stuck picture (also in in_flight.client_session_id)
//   - "sha256":           declared sha256 of the stuck picture (helps bind_pic)
//   - "obKey":            relative outbox object key (also kept in the bucket)
//   - "envelope":         full original outbox envelope
type c07PictureUnknownContext struct {
	Payload         map[string]any               `json:"payload"`
	OfflinePictures []protocol.OfflinePictureRef `json:"offlinePictures"`
	PictureIDs      []string                     `json:"pictureIDs"`
	StagingKey      string                       `json:"stagingKey"`
	ClientSessionID string                       `json:"clientSessionId"`
	SHA256          string                       `json:"sha256"`
	OutboxKey       string                       `json:"obKey"`
	Envelope        protocol.OutboxEnvelope      `json:"envelope"`
}

// PreparePicturesForOutbox runs the pre-transaction picture staging/upload stage
// for one outbox envelope and assembles FinalPayload.
//
// Return contract (prep, resultState, err):
//   - ("ready", err == nil): FinalPayload is ready for C08 ExecutePreparedBatch.
//       * len(env.OfflinePictures) == 0: NO in_flight row was claimed/created by
//         C07 and prep.InFlightClaimed == false; C08 claims in_flight itself.
//       * len(env.OfflinePictures) > 0: C07 claimed in_flight and switched the
//         SAME (device_id, seq) row atomically in one UPDATE to
//         stage='transaction', state='posting', payload_json=string(FinalPayload),
//         payload_hash=FinalPayloadHash. prep.InFlightClaimed == true so C08
//         must NOT call ClaimInFlight again (it may POST FinalPayload directly).
//   - ("failed", err == nil): deterministic picture failure (staging 404, sha256
//     mismatch, or UploadPicture OutcomeFailed). A failed replay_ledger row
//     (code='picture_upload_rejected') and in_flight deletion were committed
//     atomically via CommitDeterminedLedger; failed ack was PUT to bucket
//     (unless ledger already existed) and bucket outbox was DELETEd. No
//     transaction POST was made; caller must NOT POST this item. Caller should
//     continue with the next candidate.
//   - ("deferred_transient", err == nil): skipped this round without posting a
//     transaction (in_flight claim contention — already in ledger or in_flight —
//     or transient S3 download / map-read error where C07's in_flight claim was
//     cleaned up). Already-uploaded pictures remain persisted in
//     uploaded_picture_map and are reused next round. Caller continues to next
//     candidate (does NOT stop the round).
//   - ("unknown_stopped", err == nil): UploadPicture outcome is unknown (or 200
//     without pictureId, or map conflict conservatively stopped). in_flight is
//     marked stage='picture_upload', state='unknown' with context JSON in
//     payload_json and the wall-clock submit time in submitted_at. Bucket outbox
//     is KEPT, replay_ledger untouched, no further uploads or transaction POST.
//     Caller MUST stop starting new replays for the rest of this round.
//   - ("", err != nil): real local error (invalid payload time/clientSessionId,
//     nil deps, or a state.db write error on ClaimInFlight / stage switch / ledger
//     commit). Caller should log/skip this candidate and NOT POST it. C07 never
//     panics on bad input.
func PreparePicturesForOutbox(ctx context.Context, deps PictureDeps, obKey string, env protocol.OutboxEnvelope) (prep PreparedItem, resultState string, err error) {
	if deps.Store == nil || deps.S3 == nil || deps.API == nil {
		return PreparedItem{}, "", fmt.Errorf("replay: PreparePicturesForOutbox: nil Store, S3, or API dependency")
	}
	nowWall := c07nowFunc(deps.Now)
	if obKey == "" {
		obKey = s3.OutboxKey(env.DeviceID, env.Seq)
	}

	reqTimeSec, err := ExtractPayloadTimeSec(env.Payload)
	if err != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: invalid payload time for %s/%d: %w", env.DeviceID, env.Seq, err)
	}
	utcOffsetMin := ExtractUTCOffset(env.Payload)

	// Shallow copy of payload so env.Payload is NEVER mutated.
	rawCopy := make(map[string]any, len(env.Payload)+1)
	for k, v := range env.Payload {
		rawCopy[k] = v
	}
	cs, csOK := rawCopy["clientSessionId"].(string)
	if !csOK || strings.TrimSpace(cs) == "" {
		rawCopy["clientSessionId"] = env.ClientSessionID
	}
	csAfter, csAfterOK := rawCopy["clientSessionId"].(string)
	if !csAfterOK || strings.TrimSpace(csAfter) == "" {
		return PreparedItem{}, "", fmt.Errorf("replay: missing clientSessionId in payload and envelope for %s/%d", env.DeviceID, env.Seq)
	}

	// Case: no offline pictures -> do NOT claim in_flight (C08 claims transaction stage).
	if len(env.OfflinePictures) == 0 {
		finalPayload, finalHash, bErr := BuildFinalPayload(rawCopy, []string{})
		if bErr != nil {
			return PreparedItem{}, "", fmt.Errorf("replay: build final payload without pictures: %w", bErr)
		}
		return PreparedItem{
			OutboxKey:          obKey,
			DeviceID:           env.DeviceID,
			Seq:                env.Seq,
			Envelope:           env,
			FinalPayload:       finalPayload,
			FinalPayloadHash:   finalHash,
			UploadedPictureIDs: []string{},
			LocalID:            env.LocalID,
			RelatedLocalID:     env.RelatedLocalID,
			UTCOffsetMin:       utcOffsetMin,
			ReqTimeSec:         reqTimeSec,
			InFlightClaimed:    false,
		}, PictureResultReady, nil
	}

	// Case: offline pictures present -> claim picture_upload in_flight slot first.
	envJSON, mErr := json.Marshal(env)
	if mErr != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: marshal original outbox envelope: %w", mErr)
	}
	claimNow := nowWall()
	claimed, cErr := deps.Store.ClaimInFlight(ctx, state.InFlight{
		DeviceID:        env.DeviceID,
		Seq:             env.Seq,
		LocalID:         env.LocalID,
		RelatedLocalID:  c07derefStr(env.RelatedLocalID),
		Stage:           protocol.StagePictureUpload,
		State:           protocol.StatePosting,
		ClientSessionID: env.ClientSessionID,
		ReqTimeSec:      reqTimeSec,
		SubmittedAt:     claimNow,
		PayloadJSON:     string(envJSON),
		PayloadHash:     env.PayloadHash,
		CreatedAt:       claimNow,
		UpdatedAt:       claimNow,
	})
	if cErr != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: claim in_flight for picture upload %s/%d: %w", env.DeviceID, env.Seq, cErr)
	}
	if !claimed {
		// Already in replay_ledger or already claimed in in_flight (possibly unknown
		// recovery owned by C09): never reprocess here.
		return PreparedItem{}, PictureResultDeferredTransient, nil
	}

	pictureIDs := make([]string, 0, len(env.OfflinePictures))
	for i, item := range env.OfflinePictures {
		// 1. Idempotency map lookup — NEVER treat a DB error as a cache miss.
		up, gErr := deps.Store.GetUploadedPictureByStagingKey(ctx, item.Key)
		if gErr != nil {
			// Transient DB read error: release our own claim (no unknown POST exists
			// for the current picture; earlier uploads are safely in map) so next
			// round can retry cleanly.
			c07deleteInFlightWarn(ctx, deps.Store, env.DeviceID, env.Seq)
			log.Printf("replay: warning: uploaded_picture_map lookup failed for %s (%s/%d picture %d), deferring: %v", item.Key, env.DeviceID, env.Seq, i, gErr)
			return PreparedItem{}, PictureResultDeferredTransient, nil
		}
		if up != nil && up.ServerPictureID != "" {
			pictureIDs = append(pictureIDs, up.ServerPictureID)
			continue
		}

		// 2. Download staging bytes from S3.
		data, sErr := deps.S3.GetObject(ctx, item.Key)
		if sErr != nil {
			if c07isS3NotFound(sErr) {
				// Deterministic input failure: staging object missing. Current picture
				// was never POSTed to backend.
				return c07failPictureDeterministic(ctx, deps, nowWall, obKey, env, pictureIDs, 0, "staging picture not found in S3 (local file missing)")
			}
			// Transient S3 error (timeout / 5xx / network reset): release claim and
			// defer. Earlier uploaded pictures remain mapped and are NOT re-uploaded.
			c07deleteInFlightWarn(ctx, deps.Store, env.DeviceID, env.Seq)
			log.Printf("replay: warning: transient S3 GetObject failed for %s (%s/%d picture %d), deferring: %v", item.Key, env.DeviceID, env.Seq, i, sErr)
			return PreparedItem{}, PictureResultDeferredTransient, nil
		}

		// 3. Verify sha256 (case-insensitive hex compare on normalized lowercase).
		gotSHA := c07sha256Hex(data)
		wantSHA := strings.ToLower(strings.TrimSpace(item.Sha256))
		if gotSHA != wantSHA {
			log.Printf("replay: warning: staging sha256 mismatch for %s (%s/%d picture %d): got %s want %s", item.Key, env.DeviceID, env.Seq, i, gotSHA, wantSHA)
			return c07failPictureDeterministic(ctx, deps, nowWall, obKey, env, pictureIDs, 0, "staging sha256 mismatch")
		}

		// 4. Upload picture to backend. Capture wall-clock submit time right before
		//    the HTTP call for the unknown picture window [submitted_at-60, now].
		//    Per spec, pass item.ClientSessionID verbatim to UploadPicture and to
		//    uploaded_picture_map / in_flight.client_session_id for this picture.
		submittedAtSec := nowWall()
		res := deps.API.UploadPicture(ctx, item.Ext, data, item.ClientSessionID)

		// CRITICAL: branch on res.Outcome (D20 tri-state), never on res.ErrorCode alone.
		switch res.Outcome {
		case ezapi.OutcomeSuccess:
			// P05 code fact: UploadPicture populates res.PictureID from result.pictureId
			// (result.go: PictureID set for UploadPicture; MainServerID is only for
			// result.id of AddTransaction and is intentionally NOT set from pictureId).
			picID := res.PictureID
			if picID == "" {
				// Safety stop: never proceed with an empty pictureId.
				return c07stopPictureUnknown(ctx, deps, nowWall, obKey, env, reqTimeSec, pictureIDs, item, submittedAtSec,
					"upload picture succeeded without pictureId")
			}
			_, pErr := deps.Store.PutUploadedPicture(ctx, state.UploadedPicture{
				StagingKey:      item.Key,
				ServerPictureID: picID,
				SHA256:          item.Sha256,
				ClientSessionID: item.ClientSessionID,
				UploadedAt:      nowWall(),
			})
			if pErr != nil {
				if errors.Is(pErr, state.ErrPictureMapConflict) {
					// Conservative stop on conflicting existing mapping. Mark picture
					// unknown with staging_key set; C09 RecoverInFlight sees map hit
					// for staging_key and cleans in_flight so next round reuses the
					// existing map mapping without re-uploading.
					log.Printf("replay: warning: uploaded_picture_map conflict for %s -> %s: %v", item.Key, picID, pErr)
					return c07stopPictureUnknown(ctx, deps, nowWall, obKey, env, reqTimeSec, pictureIDs, item, submittedAtSec,
						fmt.Sprintf("uploaded_picture_map conflict: %v", pErr))
				}
				// Transient DB write failure AFTER HTTP 200 (same window as a crash
				// between 200 and map commit): KEEP in_flight(stage='picture_upload',
				// state='posting') for C09 conservative recovery; never delete claim
				// (blind retry could double-upload) and never continue to next picture.
				return PreparedItem{}, "", fmt.Errorf("replay: persist uploaded picture mapping for %s after 200: %w", item.Key, pErr)
			}
			// Only append after PutUploadedPicture transaction has committed.
			pictureIDs = append(pictureIDs, picID)

		case ezapi.OutcomeFailed:
			// Deterministic 4xx rejection — do NOT POST transaction, do NOT write map
			// for this failed picture, preserve earlier pictures' map rows and staging.
			msg := res.ErrorMessage
			if msg == "" {
				msg = "picture upload rejected by server"
			}
			return c07failPictureDeterministic(ctx, deps, nowWall, obKey, env, pictureIDs, int64(res.ErrorCode), msg)

		case ezapi.OutcomeUnknown:
			return c07stopPictureUnknown(ctx, deps, nowWall, obKey, env, reqTimeSec, pictureIDs, item, submittedAtSec,
				c07pictureResultSummary(res))

		default:
			// Unrecognized outcome -> treat conservatively as unknown, never fall through.
			return c07stopPictureUnknown(ctx, deps, nowWall, obKey, env, reqTimeSec, pictureIDs, item, submittedAtSec,
				c07pictureResultSummary(res))
		}
	}

	// All pictures ready: build finalPayload and atomically switch the existing
	// (device_id, seq) in_flight row to stage='transaction', state='posting' in ONE
	// UPDATE (PK unchanged -> no release/reclaim gap).
	finalPayload, finalHash, bErr := BuildFinalPayload(rawCopy, pictureIDs)
	if bErr != nil {
		// All uploads succeeded and are already in map, so releasing claim is safe.
		c07deleteInFlightWarn(ctx, deps.Store, env.DeviceID, env.Seq)
		return PreparedItem{}, "", fmt.Errorf("replay: build final payload with pictures: %w", bErr)
	}

	switchNow := nowWall()
	resExec, uErr := deps.Store.DB().ExecContext(ctx, `UPDATE in_flight SET
		stage = 'transaction', state = 'posting', payload_json = ?, payload_hash = ?,
		client_session_id = ?, req_time_sec = ?, local_id = ?, related_local_id = ?,
		submitted_at = ?, updated_at = ?
		WHERE device_id = ? AND seq = ?`,
		string(finalPayload), finalHash,
		c07nullStr(env.ClientSessionID), reqTimeSec, env.LocalID, c07nullStr(c07derefStr(env.RelatedLocalID)),
		switchNow, switchNow,
		env.DeviceID, env.Seq)
	if uErr != nil {
		// Keep in_flight row (stage='picture_upload' state='posting', all uploads in map)
		// for C09 recovery rather than risking blind re-uploads.
		return PreparedItem{}, "", fmt.Errorf("replay: switch in_flight to transaction stage %s/%d: %w", env.DeviceID, env.Seq, uErr)
	}
	affected, raErr := resExec.RowsAffected()
	if raErr != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: rows affected switching in_flight %s/%d: %w", env.DeviceID, env.Seq, raErr)
	}
	if affected != 1 {
		return PreparedItem{}, "", fmt.Errorf("replay: expected 1 in_flight row updated for %s/%d, got %d", env.DeviceID, env.Seq, affected)
	}

	return PreparedItem{
		OutboxKey:          obKey,
		DeviceID:           env.DeviceID,
		Seq:                env.Seq,
		Envelope:           env,
		FinalPayload:       finalPayload,
		FinalPayloadHash:   finalHash,
		UploadedPictureIDs: append([]string{}, pictureIDs...),
		LocalID:            env.LocalID,
		RelatedLocalID:     env.RelatedLocalID,
		UTCOffsetMin:       utcOffsetMin,
		ReqTimeSec:         reqTimeSec,
		InFlightClaimed:    true,
	}, PictureResultReady, nil
}

// c07failPictureDeterministic writes the failed replay_ledger row + deletes
// in_flight in ONE CommitDeterminedLedger tx, then PUTs the failed ack to the
// bucket and DELETEs the bucket outbox object.
//
// uploadedIDs is the list of server picture IDs already uploaded successfully
// before this failure (never includes the failed picture). Previous
// uploaded_picture_map rows and staging_pictures S3 objects are preserved.
// NEVER calls AddTransaction or RemoveUnusedPicture.
func c07failPictureDeterministic(
	ctx context.Context,
	deps PictureDeps,
	nowWall func() int64,
	obKey string,
	env protocol.OutboxEnvelope,
	uploadedIDs []string,
	errorCode int64,
	errorMessage string,
) (PreparedItem, string, error) {
	nowSec := nowWall()
	ack := protocol.NewFailedAck(env.Epoch, env.DeviceID, env.Seq, env.LocalID, env.RelatedLocalID,
		protocol.CodePictureUploadRejected, errorCode, errorMessage)
	ack.ReplayedAt = nowSec
	ackJSON, err := json.Marshal(ack)
	if err != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: marshal failed picture ack: %w", err)
	}

	picsJSON, err := json.Marshal(append([]string{}, uploadedIDs...))
	if err != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: marshal uploaded_picture_ids: %w", err)
	}

	entry := state.LedgerEntry{
		DeviceID:           env.DeviceID,
		Seq:                env.Seq,
		LocalID:            env.LocalID,
		RelatedLocalID:     c07derefStr(env.RelatedLocalID),
		Status:             protocol.StatusFailed,
		Code:               protocol.CodePictureUploadRejected,
		ErrorCode:          errorCode,
		ErrorMessage:       errorMessage,
		PayloadHash:        env.PayloadHash, // original envelope payload hash (before finalPayload)
		RowIDsJSON:         "{}",
		AckBody:            string(ackJSON),
		UploadedPictureIDs: string(picsJSON), // non-nil slice -> "[]" or ["id",...]
		ReplayedAt:         nowSec,
		Confirmed:          false,
	}

	inserted, cErr := deps.Store.CommitDeterminedLedger(ctx, entry)
	if cErr != nil {
		// Deterministic failure has NO unknown upload state for the current picture
		// (never POSTed or 4xx-rejected) and earlier uploads are in map, so best-effort
		// releasing our claim avoids stranding a picture_upload posting row for C09.
		c07deleteInFlightWarn(ctx, deps.Store, env.DeviceID, env.Seq)
		return PreparedItem{}, "", fmt.Errorf("replay: commit failed picture ledger %s/%d: %w", env.DeviceID, env.Seq, cErr)
	}

	if inserted {
		// Ledger durably holds ack_body; if bucket PUT fails, C13 RepairMissingAcks
		// can resend it from replay_ledger.ack_body.
		ackKey := s3.AckKey(env.DeviceID, env.Seq)
		if _, pErr := deps.S3.PutObject(ctx, ackKey, ackJSON, "application/json"); pErr != nil {
			log.Printf("replay: warning: PUT failed picture ack %s failed (ledger has ack_body): %v", ackKey, pErr)
		}
	} else {
		// Ledger conclusion already existed (inserted=false): never overwrite the
		// bucket's existing ack object with a potentially different conclusion.
		log.Printf("replay: warning: replay_ledger already has conclusion for %s/%d; skipping ack overwrite", env.DeviceID, env.Seq)
	}

	// Safe to DELETE bucket outbox once CommitDeterminedLedger committed (ack_body
	// is durable in replay_ledger).
	if dErr := deps.S3.DeleteObject(ctx, obKey); dErr != nil {
		log.Printf("replay: warning: DELETE outbox %s after picture failure failed: %v", obKey, dErr)
	}

	return PreparedItem{}, PictureResultFailed, nil
}

// c07stopPictureUnknown marks the already-claimed in_flight row as
// stage='picture_upload', state='unknown' in ONE atomic SQL UPDATE via Store.DB()
// (called OUTSIDE any WithTx). Keeps the bucket outbox object, writes NO ledger
// row, does NOT continue uploading or POST transaction. Returns unknown_stopped.
func c07stopPictureUnknown(
	ctx context.Context,
	deps PictureDeps,
	nowWall func() int64,
	obKey string,
	env protocol.OutboxEnvelope,
	reqTimeSec int64,
	completedIDs []string,
	item protocol.OfflinePictureRef,
	submittedAtSec int64,
	detail string,
) (PreparedItem, string, error) {
	pics := append([]string{}, completedIDs...)
	offline := env.OfflinePictures
	if offline == nil {
		offline = []protocol.OfflinePictureRef{}
	}
	ctxJSON, err := json.Marshal(c07PictureUnknownContext{
		Payload:         env.Payload,
		OfflinePictures: offline,
		PictureIDs:      pics,
		StagingKey:      item.Key,
		ClientSessionID: item.ClientSessionID,
		SHA256:          item.Sha256,
		OutboxKey:       obKey,
		Envelope:        env,
	})
	if err != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: marshal picture unknown context JSON: %w", err)
	}

	lastErr := c07truncate(detail, c07MaxLastErrorLen)
	updatedAt := nowWall()
	res, uErr := deps.Store.DB().ExecContext(ctx, `UPDATE in_flight SET
		stage = 'picture_upload', state = 'unknown', payload_json = ?,
		staging_key = ?, client_session_id = ?, req_time_sec = ?,
		submitted_at = ?, last_error = ?, updated_at = ?
		WHERE device_id = ? AND seq = ?`,
		string(ctxJSON), c07nullStr(item.Key), c07nullStr(item.ClientSessionID), reqTimeSec,
		submittedAtSec, lastErr, updatedAt,
		env.DeviceID, env.Seq)
	if uErr != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: mark picture in_flight unknown %s/%d: %w", env.DeviceID, env.Seq, uErr)
	}
	affected, raErr := res.RowsAffected()
	if raErr != nil {
		return PreparedItem{}, "", fmt.Errorf("replay: rows affected marking picture unknown %s/%d: %w", env.DeviceID, env.Seq, raErr)
	}
	if affected != 1 {
		return PreparedItem{}, "", fmt.Errorf("replay: expected 1 in_flight row marked unknown for %s/%d, got %d", env.DeviceID, env.Seq, affected)
	}

	return PreparedItem{}, PictureResultUnknownStopped, nil
}

func c07nowFunc(now func() int64) func() int64 {
	if now != nil {
		return now
	}
	return func() int64 { return time.Now().Unix() }
}

func c07derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func c07nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func c07deleteInFlightWarn(ctx context.Context, st *state.Store, dev string, seq int64) {
	if err := st.DeleteInFlight(ctx, dev, seq); err != nil {
		log.Printf("replay: warning: DeleteInFlight failed for %s/%d: %v", dev, seq, err)
	}
}

func c07isS3NotFound(err error) bool {
	if errors.Is(err, s3.ErrNotFound) {
		return true
	}
	var he *s3.HTTPError
	if errors.As(err, &he) && he != nil && he.StatusCode == 404 {
		return true
	}
	return false
}

func c07pictureResultSummary(res ezapi.Result) string {
	return fmt.Sprintf("picture upload unknown: status=%d msg=%s err=%v", res.StatusCode, res.ErrorMessage, res.Err)
}

func c07truncate(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen])
}
