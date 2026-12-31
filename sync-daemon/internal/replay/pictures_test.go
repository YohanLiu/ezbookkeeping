package replay

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/state"
)

// ---------------------------------------------------------------------------
// Test doubles (offline, thread-safe for -race)
// ---------------------------------------------------------------------------

type fakePutRecord struct {
	key         string
	body        []byte
	contentType string
}

type fakeS3Client struct {
	mu      sync.Mutex
	objects map[string][]byte
	getErr  map[string]error

	puts    []fakePutRecord
	gets    []string
	deletes []string
}

func newFakeS3Client() *fakeS3Client {
	return &fakeS3Client{
		objects: make(map[string][]byte),
		getErr:  make(map[string]error),
	}
}

func (f *fakeS3Client) PutObject(_ context.Context, relKey string, body []byte, contentType string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := append([]byte(nil), body...)
	f.objects[relKey] = cp
	f.puts = append(f.puts, fakePutRecord{key: relKey, body: cp, contentType: contentType})
	return "etag-fake", nil
}

func (f *fakeS3Client) GetObject(_ context.Context, relKey string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gets = append(f.gets, relKey)
	if err := f.getErr[relKey]; err != nil {
		return nil, err
	}
	data, ok := f.objects[relKey]
	if !ok {
		return nil, fmt.Errorf("%w: %s", s3.ErrNotFound, relKey)
	}
	return append([]byte(nil), data...), nil
}

func (f *fakeS3Client) DeleteObject(_ context.Context, relKey string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, relKey)
	f.deletes = append(f.deletes, relKey)
	return nil
}

func (f *fakeS3Client) ListObjects(_ context.Context, _ string, _ string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]s3.ObjectInfo, 0, len(f.objects))
	for k := range f.objects {
		out = append(out, s3.ObjectInfo{Key: k})
	}
	return out, nil
}

func (f *fakeS3Client) getCountFor(key string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, k := range f.gets {
		if k == key {
			n++
		}
	}
	return n
}

func (f *fakeS3Client) hasPutKey(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range f.puts {
		if p.key == key {
			return true
		}
	}
	return false
}

type uploadCall struct {
	ext       string
	sha256Hex string
	sessionID string
}

type mockEzAPI struct {
	mu sync.Mutex

	uploadCalls []uploadCall
	addTxCalls  int
	removeCalls int

	onUpload func(callIndex int, ext string, data []byte, clientSessionID string) ezapi.Result
}

func (m *mockEzAPI) AddTransaction(_ context.Context, _ []byte, _ int) ezapi.Result {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.addTxCalls++
	return ezapi.Result{Outcome: ezapi.OutcomeUnknown, StatusCode: 500}
}

func (m *mockEzAPI) UploadPicture(_ context.Context, ext string, data []byte, clientSessionID string) ezapi.Result {
	m.mu.Lock()
	idx := len(m.uploadCalls)
	sum := sha256.Sum256(data)
	m.uploadCalls = append(m.uploadCalls, uploadCall{ext: ext, sha256Hex: hex.EncodeToString(sum[:]), sessionID: clientSessionID})
	hook := m.onUpload
	m.mu.Unlock()

	if hook != nil {
		return hook(idx, ext, data, clientSessionID)
	}
	return ezapi.Result{Outcome: ezapi.OutcomeUnknown, StatusCode: 500}
}

func (m *mockEzAPI) RemoveUnusedPicture(_ context.Context, _ []string) ezapi.Result {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.removeCalls++
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}

func (m *mockEzAPI) counts() (uploads, addTx, remove int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.uploadCalls), m.addTxCalls, m.removeCalls
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

func newTestStore(t *testing.T) *state.Store {
	t.Helper()
	st, err := state.Open(t.TempDir() + "/state.db")
	if err != nil {
		t.Fatalf("open state.db: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func sha256HexBytes(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func makePicItem(key, content, csid string) protocol.OfflinePictureRef {
	return protocol.OfflinePictureRef{
		Key:             key,
		Sha256:          sha256HexBytes([]byte(content)),
		Ext:             "jpg",
		ClientSessionID: csid,
	}
}

func makeOutboxEnv(seq int64, pics []protocol.OfflinePictureRef) protocol.OutboxEnvelope {
	payload := map[string]any{
		"type":            float64(3),
		"time":            float64(1750000000),
		"utcOffset":       float64(480),
		"sourceAmount":    float64(1200),
		"clientSessionId": "outer-csid",
		"pictureIds":      []any{},
	}
	payloadBytes, _ := json.Marshal(payload)
	return protocol.OutboxEnvelope{
		V:               1,
		Epoch:           3,
		DeviceID:        "dev1",
		Seq:             seq,
		LocalID:         "-42",
		RelatedLocalID:  nil,
		ClientSessionID: "outer-csid",
		CreatedAt:       1750000001,
		PayloadHash:     sha256HexBytes(payloadBytes),
		OfflinePictures: pics,
		Payload:         payload,
	}
}

// ---------------------------------------------------------------------------
// Pure payload tests
// ---------------------------------------------------------------------------

func TestBuildFinalPayload(t *testing.T) {
	raw := map[string]any{
		"type":            3,
		"time":            1750000000,
		"clientSessionId": "csid-1",
		"pictureIds":      []string{},
	}
	origJSON, _ := json.Marshal(raw)
	origSum := sha256HexBytes(origJSON)

	b, hash, err := BuildFinalPayload(raw, nil)
	if err != nil {
		t.Fatalf("BuildFinalPayload err: %v", err)
	}
	if hash != origSum {
		t.Fatalf("hash %s != sha256(json.Marshal(raw)) %s", hash, origSum)
	}
	var decoded map[string]any
	if err := json.Unmarshal(b, &decoded); err != nil {
		t.Fatalf("unmarshal final: %v", err)
	}
	if pics, ok := decoded["pictureIds"].([]any); !ok || len(pics) != 0 {
		t.Fatalf("expected non-null [] pictureIds, got %T %v", decoded["pictureIds"], decoded["pictureIds"])
	}
	if strings.Contains(string(b), `"pictureIds":null`) {
		t.Fatalf("pictureIds marshaled to null: %s", b)
	}

	// Non-empty pictureIDs replaces slice in returned payload only; raw map untouched.
	b2, hash2, err := BuildFinalPayload(raw, []string{"11", "22"})
	if err != nil || hash2 == origSum {
		t.Fatalf("expected different hash for non-empty pics: hash2=%s err=%v", hash2, err)
	}
	var decoded2 map[string]any
	_ = json.Unmarshal(b2, &decoded2)
	if got := decoded2["pictureIds"].([]any); len(got) != 2 || got[0] != "11" || got[1] != "22" {
		t.Fatalf("unexpected pictureIds order: %v", got)
	}
	afterJSON, _ := json.Marshal(raw)
	if string(afterJSON) != string(origJSON) {
		t.Fatalf("rawPayload was mutated: before=%s after=%s", origJSON, afterJSON)
	}

	// Missing clientSessionId returns error, never panics.
	if _, _, err := BuildFinalPayload(map[string]any{"pictureIds": []string{}}, nil); err == nil {
		t.Fatal("expected error for missing clientSessionId")
	}

	// ExtractPayloadTimeSec valid & invalid cases.
	for _, tc := range []struct {
		v    any
		want int64
		ok   bool
	}{
		{float64(1750000000), 1750000000, true},
		{json.Number("1750000001"), 1750000001, true},
		{"1750000002", 1750000002, true},
		{int64(1750000003), 1750000003, true},
		{int(1750000004), 1750000004, true},
		{float64(1750000000.5), 0, false},
		{float64(1750000000000), 0, false}, // ms timestamp rejected by <1e11 bound
		{0, 0, false},
		{-100, 0, false},
		{"abc", 0, false},
	} {
		got, err := ExtractPayloadTimeSec(map[string]any{"time": tc.v})
		if tc.ok && (err != nil || got != tc.want) {
			t.Errorf("ExtractPayloadTimeSec(%v) = (%d, %v), want %d", tc.v, got, err, tc.want)
		}
		if !tc.ok && err == nil {
			t.Errorf("ExtractPayloadTimeSec(%v) expected error, got %d", tc.v, got)
		}
	}
	if _, err := ExtractPayloadTimeSec(map[string]any{}); err == nil {
		t.Fatal("expected error for missing time")
	}
	if _, err := ExtractPayloadTimeSec(nil); err == nil {
		t.Fatal("expected error for nil payload")
	}

	if got := ExtractUTCOffset(map[string]any{"utcOffset": float64(-480)}); got != -480 {
		t.Errorf("ExtractUTCOffset(-480) = %d", got)
	}
	if got := ExtractUTCOffset(map[string]any{"utcOffset": "junk"}); got < -840 || got > 840 {
		t.Errorf("fallback offset out of range: %d", got)
	}
	if got := ExtractUTCOffset(nil); got < -840 || got > 840 {
		t.Errorf("nil payload fallback offset out of range: %d", got)
	}
}

// ---------------------------------------------------------------------------
// PreparePicturesForOutbox scenarios
// ---------------------------------------------------------------------------

func TestPreparePictures_NoOfflinePictures(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	fS3 := newFakeS3Client()
	api := &mockEzAPI{}
	env := makeOutboxEnv(7, nil)
	obKey := s3.OutboxKey(env.DeviceID, env.Seq)

	prep, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, obKey, env)
	if err != nil || stateOut != PictureResultReady {
		t.Fatalf("got state=%q err=%v, want ready", stateOut, err)
	}
	wantBytes, _ := json.Marshal(env.Payload)
	if string(prep.FinalPayload) != string(wantBytes) {
		t.Fatalf("FinalPayload bytes differ:\ngot  %s\nwant %s", prep.FinalPayload, wantBytes)
	}
	if prep.FinalPayloadHash != sha256HexBytes(wantBytes) {
		t.Fatalf("hash mismatch")
	}
	if prep.InFlightClaimed {
		t.Fatal("expected InFlightClaimed=false for zero-picture item")
	}
	if prep.ReqTimeSec != 1750000000 || prep.UTCOffsetMin != 480 || prep.LocalID != "-42" || prep.OutboxKey != obKey {
		t.Fatalf("unexpected prep metadata: %+v", prep)
	}
	if len(prep.UploadedPictureIDs) != 0 || prep.UploadedPictureIDs == nil {
		t.Fatalf("expected non-nil empty UploadedPictureIDs, got %#v", prep.UploadedPictureIDs)
	}
	rows, lErr := st.ListInFlight(ctx, state.InFlightFilter{})
	if lErr != nil || len(rows) != 0 {
		t.Fatalf("expected 0 in_flight rows, got %d err=%v", len(rows), lErr)
	}
	u, a, r := api.counts()
	if u != 0 || a != 0 || r != 0 || len(fS3.gets) != 0 || len(fS3.puts) != 0 {
		t.Fatalf("unexpected I/O for pictureless item: uploads=%d addTx=%d s3gets=%d s3puts=%d", u, a, len(fS3.gets), len(fS3.puts))
	}
}

func TestPreparePictures_TwoUploadsPersistMapBeforeNextAndSwitchStage(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	fS3 := newFakeS3Client()
	p1 := makePicItem("staging_pictures/dev1/p1.jpg", "bytes-1", "pic-csid-1")
	p2 := makePicItem("staging_pictures/dev1/p2.jpg", "bytes-2", "pic-csid-2")
	fS3.objects[p1.Key] = []byte("bytes-1")
	fS3.objects[p2.Key] = []byte("bytes-2")
	env := makeOutboxEnv(8, []protocol.OfflinePictureRef{p1, p2})
	origPayloadJSON, _ := json.Marshal(env.Payload)

	api := &mockEzAPI{}
	api.onUpload = func(callIndex int, _ string, _ []byte, csid string) ezapi.Result {
		if callIndex == 1 {
			// Acceptance ②: first picture mapping MUST already be persisted in DB
			// when the second UploadPicture call begins.
			up, err := st.GetUploadedPictureByStagingKey(context.Background(), p1.Key)
			if err != nil || up == nil || up.ServerPictureID != "501" {
				t.Errorf("expected first pic mapping persisted before 2nd upload, got %+v err=%v", up, err)
			}
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "502"}
		}
		if csid != "pic-csid-1" {
			t.Errorf("expected picture csid pic-csid-1 passed to UploadPicture, got %q", csid)
		}
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "501"}
	}

	obKey := s3.OutboxKey(env.DeviceID, env.Seq)
	prep, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, obKey, env)
	if err != nil || stateOut != PictureResultReady {
		t.Fatalf("state=%q err=%v", stateOut, err)
	}
	if !prep.InFlightClaimed {
		t.Fatal("expected InFlightClaimed=true for with-picture ready item")
	}
	if len(prep.UploadedPictureIDs) != 2 || prep.UploadedPictureIDs[0] != "501" || prep.UploadedPictureIDs[1] != "502" {
		t.Fatalf("unexpected UploadedPictureIDs: %v", prep.UploadedPictureIDs)
	}
	var fp map[string]any
	if err := json.Unmarshal(prep.FinalPayload, &fp); err != nil {
		t.Fatalf("unmarshal FinalPayload: %v", err)
	}
	fpPics := fp["pictureIds"].([]any)
	if len(fpPics) != 2 || fpPics[0] != "501" || fpPics[1] != "502" {
		t.Fatalf("FinalPayload pictureIds wrong order: %v", fpPics)
	}
	if prep.FinalPayloadHash != sha256HexBytes(prep.FinalPayload) || prep.FinalPayloadHash == env.PayloadHash {
		t.Fatalf("FinalPayloadHash check failed")
	}
	// Original env.Payload map must not have been mutated.
	afterPayloadJSON, _ := json.Marshal(env.Payload)
	if string(afterPayloadJSON) != string(origPayloadJSON) {
		t.Fatalf("env.Payload mutated: %s", afterPayloadJSON)
	}

	inf, iErr := st.GetInFlight(ctx, env.DeviceID, env.Seq)
	if iErr != nil || inf == nil {
		t.Fatalf("expected in_flight row, got nil err=%v", iErr)
	}
	allInf, _ := st.ListInFlight(ctx, state.InFlightFilter{})
	if len(allInf) != 1 {
		t.Fatalf("expected exactly 1 in_flight row, got %d", len(allInf))
	}
	if inf.Stage != protocol.StageTransaction || inf.State != protocol.StatePosting {
		t.Fatalf("expected stage=transaction state=posting, got %s/%s", inf.Stage, inf.State)
	}
	if inf.PayloadJSON != string(prep.FinalPayload) || inf.PayloadHash != prep.FinalPayloadHash {
		t.Fatal("in_flight payload_json/payload_hash not switched to finalPayload")
	}
	if inf.ClientSessionID != env.ClientSessionID || inf.ReqTimeSec != 1750000000 || inf.LocalID != env.LocalID {
		t.Fatalf("in_flight context fields mismatch: %+v", inf)
	}
	u, a, r := api.counts()
	if u != 2 || a != 0 || r != 0 {
		t.Fatalf("expected 2 uploads, 0 addTx, 0 removeUnused; got %d/%d/%d", u, a, r)
	}
}

func TestPreparePictures_ReusesExistingMapWithoutS3OrUpload(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	p1 := makePicItem("staging_pictures/dev1/map1.jpg", "bytes-map-1", "csid-map-1")
	p2 := makePicItem("staging_pictures/dev1/map2.jpg", "bytes-map-2", "csid-map-2")
	if _, err := st.PutUploadedPicture(ctx, state.UploadedPicture{
		StagingKey: p1.Key, ServerPictureID: "7001", SHA256: p1.Sha256, ClientSessionID: p1.ClientSessionID, UploadedAt: 1750000000,
	}); err != nil {
		t.Fatalf("seed PutUploadedPicture: %v", err)
	}
	fS3 := newFakeS3Client()
	// Deliberately DO NOT put p1 bytes in S3 — a cache miss would fail or call GetObject.
	fS3.objects[p2.Key] = []byte("bytes-map-2")
	env := makeOutboxEnv(9, []protocol.OfflinePictureRef{p1, p2})

	api := &mockEzAPI{}
	api.onUpload = func(_ int, _ string, data []byte, _ string) ezapi.Result {
		if string(data) != "bytes-map-2" {
			t.Errorf("unexpected upload bytes: %q", data)
		}
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "7002"}
	}

	prep, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, s3.OutboxKey(env.DeviceID, env.Seq), env)
	if err != nil || stateOut != PictureResultReady {
		t.Fatalf("state=%q err=%v", stateOut, err)
	}
	if fS3.getCountFor(p1.Key) != 0 {
		t.Fatalf("expected 0 S3 GetObject for map-hit picture, got %d", fS3.getCountFor(p1.Key))
	}
	if u, _, _ := api.counts(); u != 1 {
		t.Fatalf("expected 1 UploadPicture call (only uncached picture), got %d", u)
	}
	if len(prep.UploadedPictureIDs) != 2 || prep.UploadedPictureIDs[0] != "7001" || prep.UploadedPictureIDs[1] != "7002" {
		t.Fatalf("unexpected picture IDs: %v", prep.UploadedPictureIDs)
	}
}

func TestPreparePictures_SecondPictureShaMismatchWritesFailedLedgerAckAndDeletesOutbox(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	p1 := makePicItem("staging_pictures/dev1/s1.jpg", "good-1", "csid-s1")
	p2 := makePicItem("staging_pictures/dev1/s2.jpg", "expected-2", "csid-s2")
	fS3 := newFakeS3Client()
	fS3.objects[p1.Key] = []byte("good-1")
	fS3.objects[p2.Key] = []byte("CORRUPTED-BYTES") // sha256 mismatch
	env := makeOutboxEnv(10, []protocol.OfflinePictureRef{p1, p2})
	obKey := s3.OutboxKey(env.DeviceID, env.Seq)
	fS3.objects[obKey] = []byte(`{"seq":10}`) // bucket outbox object present

	api := &mockEzAPI{}
	api.onUpload = func(_ int, _ string, _ []byte, _ string) ezapi.Result {
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "8001"}
	}

	_, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, obKey, env)
	if err != nil || stateOut != PictureResultFailed {
		t.Fatalf("state=%q err=%v, want failed", stateOut, err)
	}
	led, lErr := st.GetLedger(ctx, env.DeviceID, env.Seq)
	if lErr != nil || led == nil {
		t.Fatalf("expected ledger row, got nil err=%v", lErr)
	}
	if led.Status != protocol.StatusFailed || led.Code != protocol.CodePictureUploadRejected {
		t.Fatalf("ledger status/code mismatch: %s / %s", led.Status, led.Code)
	}
	if led.ErrorMessage != "staging sha256 mismatch" {
		t.Fatalf("unexpected error_message: %q", led.ErrorMessage)
	}
	var uploadedIDs []string
	if err := json.Unmarshal([]byte(led.UploadedPictureIDs), &uploadedIDs); err != nil || len(uploadedIDs) != 1 || uploadedIDs[0] != "8001" {
		t.Fatalf("uploaded_picture_ids mismatch: %q err=%v", led.UploadedPictureIDs, err)
	}
	inf, _ := st.GetInFlight(ctx, env.DeviceID, env.Seq)
	if inf != nil {
		t.Fatal("in_flight row must be deleted after CommitDeterminedLedger")
	}
	ackKey := s3.AckKey(env.DeviceID, env.Seq)
	if !fS3.hasPutKey(ackKey) {
		t.Fatalf("expected failed ack PUT to %s, puts=%v", ackKey, fS3.puts)
	}
	ackObj, _ := fS3.GetObject(ctx, ackKey)
	var ack protocol.AckEnvelope
	if err := json.Unmarshal(ackObj, &ack); err != nil || ack.Status != protocol.StatusFailed || ack.Error == nil || ack.Error.Code != protocol.CodePictureUploadRejected {
		t.Fatalf("invalid failed ack payload: %s (err=%v)", ackObj, err)
	}
	if _, ok := fS3.objects[obKey]; ok {
		t.Fatal("outbox object must be deleted after deterministic failure")
	}
	if led.AckBody != string(ackObj) {
		t.Fatalf("bucket ack bytes differ from durable ledger ack_body")
	}
	if _, ok := fS3.objects[p1.Key]; !ok {
		t.Fatal("uploaded staging object of picture 1 must be preserved")
	}
	up1, _ := st.GetUploadedPictureByStagingKey(ctx, p1.Key)
	if up1 == nil || up1.ServerPictureID != "8001" {
		t.Fatal("uploaded_picture_map of picture 1 must be preserved")
	}
	u, a, r := api.counts()
	if u != 1 || a != 0 || r != 0 {
		t.Fatalf("expected only 1 upload attempt and 0 AddTransaction / RemoveUnused, got %d/%d/%d", u, a, r)
	}
}

func TestPreparePictures_Upload4xxOutcomeFailed(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	p1 := makePicItem("staging_pictures/dev1/f4xx.jpg", "pic-data", "csid-f4xx")
	fS3 := newFakeS3Client()
	fS3.objects[p1.Key] = []byte("pic-data")
	env := makeOutboxEnv(11, []protocol.OfflinePictureRef{p1})
	obKey := s3.OutboxKey(env.DeviceID, env.Seq)
	fS3.objects[obKey] = []byte(`{"seq":11}`)

	api := &mockEzAPI{}
	api.onUpload = func(_ int, _ string, _ []byte, _ string) ezapi.Result {
		return ezapi.Result{Outcome: ezapi.OutcomeFailed, StatusCode: 400, ErrorCode: 21001, ErrorMessage: "unsupported picture"}
	}

	_, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, obKey, env)
	if err != nil || stateOut != PictureResultFailed {
		t.Fatalf("state=%q err=%v", stateOut, err)
	}
	led, _ := st.GetLedger(ctx, env.DeviceID, env.Seq)
	if led == nil || led.Status != protocol.StatusFailed || led.Code != protocol.CodePictureUploadRejected {
		t.Fatalf("ledger mismatch: %+v", led)
	}
	if led.ErrorCode != 21001 || led.ErrorMessage != "unsupported picture" {
		t.Fatalf("ledger error fields mismatch: %+v", led)
	}
	up, _ := st.GetUploadedPictureByStagingKey(ctx, p1.Key)
	if up != nil {
		t.Fatal("failed picture must NOT leave an uploaded_picture_map row")
	}
	inf, _ := st.GetInFlight(ctx, env.DeviceID, env.Seq)
	if inf != nil {
		t.Fatal("in_flight must be cleared")
	}
	if !fS3.hasPutKey(s3.AckKey(env.DeviceID, env.Seq)) {
		t.Fatal("expected failed ack PUT")
	}
	if _, ok := fS3.objects[obKey]; ok {
		t.Fatal("expected bucket outbox deleted")
	}
	u, a, r := api.counts()
	if u != 1 || a != 0 || r != 0 {
		t.Fatalf("expected 1 upload, 0 AddTransaction, 0 RemoveUnused; got %d/%d/%d", u, a, r)
	}
}

func TestPreparePictures_UploadOutcomeUnknownMarksInFlightUnknownAndStops(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	p1 := makePicItem("staging_pictures/dev1/u1.jpg", "u-bytes-1", "csid-u1")
	p2 := makePicItem("staging_pictures/dev1/u2.jpg", "u-bytes-2", "csid-u2")
	fS3 := newFakeS3Client()
	fS3.objects[p1.Key] = []byte("u-bytes-1")
	fS3.objects[p2.Key] = []byte("u-bytes-2")
	env := makeOutboxEnv(12, []protocol.OfflinePictureRef{p1, p2})
	obKey := s3.OutboxKey(env.DeviceID, env.Seq)
	fS3.objects[obKey] = []byte(`{"seq":12}`)

	api := &mockEzAPI{}
	var fixedWall int64 = 1750000100
	api.onUpload = func(_ int, _ string, _ []byte, _ string) ezapi.Result {
		return ezapi.Result{Outcome: ezapi.OutcomeUnknown, StatusCode: 0, Err: errors.New("context deadline exceeded")}
	}

	_, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{
		Store: st, S3: fS3, API: api, Now: func() int64 { fixedWall++; return fixedWall },
	}, obKey, env)
	if err != nil || stateOut != PictureResultUnknownStopped {
		t.Fatalf("state=%q err=%v, want unknown_stopped", stateOut, err)
	}
	inf, _ := st.GetInFlight(ctx, env.DeviceID, env.Seq)
	if inf == nil {
		t.Fatal("expected in_flight row preserved for unknown")
	}
	if inf.Stage != protocol.StagePictureUpload || inf.State != protocol.StateUnknown {
		t.Fatalf("expected picture_upload/unknown, got %s/%s", inf.Stage, inf.State)
	}
	if inf.StagingKey != p1.Key || inf.ClientSessionID != "csid-u1" {
		t.Fatalf("staging_key / client_session_id mismatch: %+v", inf)
	}
	if inf.ReqTimeSec != 1750000000 || inf.SubmittedAt <= 0 {
		t.Fatalf("req_time_sec / submitted_at mismatch: %+v", inf)
	}
	if !strings.Contains(inf.PayloadJSON, p1.Key) || !strings.Contains(inf.PayloadJSON, `"offlinePictures"`) {
		t.Fatalf("payload_json must contain original payload & offlinePictures context: %s", inf.PayloadJSON)
	}
	var uctx map[string]any
	if err := json.Unmarshal([]byte(inf.PayloadJSON), &uctx); err != nil {
		t.Fatalf("payload_json is not valid JSON: %v", err)
	}
	if _, ok := uctx["payload"].(map[string]any); !ok {
		t.Fatalf("payload_json missing original transaction payload object: %s", inf.PayloadJSON)
	}
	if led, _ := st.GetLedger(ctx, env.DeviceID, env.Seq); led != nil {
		t.Fatal("ledger must NOT be written on unknown outcome")
	}
	if _, ok := fS3.objects[obKey]; !ok {
		t.Fatal("bucket outbox must be KEPT on unknown outcome")
	}
	if fS3.hasPutKey(s3.AckKey(env.DeviceID, env.Seq)) {
		t.Fatal("no ack may be PUT on unknown outcome")
	}
	if u, a, _ := api.counts(); u != 1 || a != 0 {
		t.Fatalf("expected exactly 1 upload attempt and 0 AddTransaction, got u=%d addTx=%d", u, a)
	}

	// Subsequent attempt must NOT reprocess a row already in in_flight (C09 recovery owns it).
	_, stateOut2, err2 := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, obKey, env)
	if err2 != nil || stateOut2 != PictureResultDeferredTransient {
		t.Fatalf("re-run on unknown in_flight: state=%q err=%v, want deferred_transient", stateOut2, err2)
	}
	if u, _, _ := api.counts(); u != 1 {
		t.Fatalf("re-run must not upload again, got %d uploads", u)
	}
}

func TestPreparePictures_Staging404FailsDeterministicAnd5xxDefersCleanly(t *testing.T) {
	ctx := context.Background()

	t.Run("staging 404 is deterministic failure", func(t *testing.T) {
		st := newTestStore(t)
		p1 := makePicItem("staging_pictures/dev1/missing.jpg", "never-uploaded", "csid-miss")
		fS3 := newFakeS3Client() // key absent -> s3.ErrNotFound
		env := makeOutboxEnv(20, []protocol.OfflinePictureRef{p1})
		obKey := s3.OutboxKey(env.DeviceID, env.Seq)
		fS3.objects[obKey] = []byte(`{"seq":20}`)
		api := &mockEzAPI{}

		_, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, obKey, env)
		if err != nil || stateOut != PictureResultFailed {
			t.Fatalf("state=%q err=%v, want failed", stateOut, err)
		}
		led, _ := st.GetLedger(ctx, env.DeviceID, env.Seq)
		if led == nil || led.Code != protocol.CodePictureUploadRejected {
			t.Fatalf("expected picture_upload_rejected ledger, got %+v", led)
		}
		if u, a, _ := api.counts(); u != 0 || a != 0 {
			t.Fatalf("no HTTP upload/AddTx expected for missing staging, got u=%d a=%d", u, a)
		}
		if !fS3.hasPutKey(s3.AckKey(env.DeviceID, env.Seq)) {
			t.Fatal("expected failed ack PUT")
		}
		if _, ok := fS3.objects[obKey]; ok {
			t.Fatal("expected outbox deleted")
		}
	})

	t.Run("transient S3 5xx releases claim and retries cleanly next round", func(t *testing.T) {
		st := newTestStore(t)
		p1 := makePicItem("staging_pictures/dev1/flaky.jpg", "flaky-bytes", "csid-flaky")
		fS3 := newFakeS3Client()
		fS3.objects[p1.Key] = []byte("flaky-bytes")
		fS3.getErr[p1.Key] = &s3.HTTPError{Op: "GetObject", StatusCode: 503, Snippet: "service unavailable"}
		env := makeOutboxEnv(21, []protocol.OfflinePictureRef{p1})
		obKey := s3.OutboxKey(env.DeviceID, env.Seq)
		fS3.objects[obKey] = []byte(`{"seq":21}`)
		api := &mockEzAPI{}
		api.onUpload = func(_ int, _ string, _ []byte, _ string) ezapi.Result {
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "9090"}
		}
		deps := PictureDeps{Store: st, S3: fS3, API: api}

		_, stateOut, err := PreparePicturesForOutbox(ctx, deps, obKey, env)
		if err != nil || stateOut != PictureResultDeferredTransient {
			t.Fatalf("state=%q err=%v, want deferred_transient", stateOut, err)
		}
		if inf, _ := st.GetInFlight(ctx, env.DeviceID, env.Seq); inf != nil {
			t.Fatal("transient defer must release its in_flight claim")
		}
		if led, _ := st.GetLedger(ctx, env.DeviceID, env.Seq); led != nil {
			t.Fatal("transient defer must NOT write ledger")
		}
		if _, ok := fS3.objects[obKey]; !ok {
			t.Fatal("outbox must be kept on transient defer")
		}

		// Next round S3 recovers -> ready.
		delete(fS3.getErr, p1.Key)
		prep, stateOut2, err2 := PreparePicturesForOutbox(ctx, deps, obKey, env)
		if err2 != nil || stateOut2 != PictureResultReady || !prep.InFlightClaimed {
			t.Fatalf("retry after transient recovery: state=%q claimed=%v err=%v", stateOut2, prep.InFlightClaimed, err2)
		}
	})

	t.Run("pre-existing ledger skips via deferred_transient", func(t *testing.T) {
		st := newTestStore(t)
		p1 := makePicItem("staging_pictures/dev1/done.jpg", "done-bytes", "csid-done")
		fS3 := newFakeS3Client()
		fS3.objects[p1.Key] = []byte("done-bytes")
		env := makeOutboxEnv(22, []protocol.OfflinePictureRef{p1})
		if _, err := st.CommitDeterminedLedger(ctx, state.LedgerEntry{
			DeviceID: env.DeviceID, Seq: env.Seq, LocalID: env.LocalID,
			Status: protocol.StatusFailed, Code: "server_rejected",
			RowIDsJSON: "{}", UploadedPictureIDs: "[]", ReplayedAt: 1750000000,
		}); err != nil {
			t.Fatalf("seed ledger: %v", err)
		}
		api := &mockEzAPI{}
		_, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, s3.OutboxKey(env.DeviceID, env.Seq), env)
		if err != nil || stateOut != PictureResultDeferredTransient {
			t.Fatalf("state=%q err=%v, want deferred_transient for ledger-claimed item", stateOut, err)
		}
		if len(fS3.gets) != 0 {
			t.Fatal("no S3 download expected when already in ledger")
		}
	})

	t.Run("outer envelope ClientSessionID fills missing payload clientSessionId without mutating env", func(t *testing.T) {
		st := newTestStore(t)
		fS3 := newFakeS3Client()
		api := &mockEzAPI{}
		env := makeOutboxEnv(23, nil)
		delete(env.Payload, "clientSessionId")

		prep, stateOut, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: fS3, API: api}, "", env)
		if err != nil || stateOut != PictureResultReady {
			t.Fatalf("state=%q err=%v", stateOut, err)
		}
		if _, exists := env.Payload["clientSessionId"]; exists {
			t.Fatal("env.Payload must remain unmodified")
		}
		if !strings.Contains(string(prep.FinalPayload), `"clientSessionId":"outer-csid"`) {
			t.Fatalf("expected outer ClientSessionID injected into FinalPayload, got %s", prep.FinalPayload)
		}
	})
}
