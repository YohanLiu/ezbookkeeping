package changes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/state"
)

// ---------------------------------------------------------------------------
// Offline fakes (distinct names from publisher_test.go)
// ---------------------------------------------------------------------------

type confirmFakeS3 struct {
	mu          sync.Mutex
	objects     map[string][]byte
	deleteErrs  map[string][]error // per-key queue of injected DeleteObject errors
	deleteCount map[string]int
	putErr      error
}

func newConfirmFakeS3() *confirmFakeS3 {
	return &confirmFakeS3{
		objects:     make(map[string][]byte),
		deleteErrs:  make(map[string][]error),
		deleteCount: make(map[string]int),
	}
}

func (f *confirmFakeS3) PutObject(_ context.Context, relKey string, body []byte, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.putErr != nil {
		return "", f.putErr
	}
	f.objects[relKey] = append([]byte(nil), body...)
	return "etag-confirm-fake", nil
}

func (f *confirmFakeS3) GetObject(_ context.Context, relKey string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.objects[relKey]
	if !ok {
		return nil, fmt.Errorf("%w: %s", s3.ErrNotFound, relKey)
	}
	return append([]byte(nil), b...), nil
}

func (f *confirmFakeS3) DeleteObject(_ context.Context, relKey string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleteCount[relKey]++
	if q := f.deleteErrs[relKey]; len(q) > 0 {
		err := q[0]
		f.deleteErrs[relKey] = q[1:]
		if err != nil {
			return err
		}
	}
	delete(f.objects, relKey)
	return nil
}

func (f *confirmFakeS3) ListObjects(_ context.Context, prefix string, _ string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]s3.ObjectInfo, 0)
	for k := range f.objects {
		if strings.HasPrefix(k, prefix) {
			out = append(out, s3.ObjectInfo{Key: k})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

func (f *confirmFakeS3) has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.objects[key]
	return ok
}

func (f *confirmFakeS3) putJSON(key string, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.objects[key] = data
}

type confirmMockEzAPI struct {
	mu               sync.Mutex
	removeCalls      [][]string
	removeOutcome    ezapi.Outcome
	removeFailAtCall int // 1-based call index to fail once; 0 = never
}

func (m *confirmMockEzAPI) AddTransaction(_ context.Context, _ []byte, _ int) ezapi.Result {
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess}
}

func (m *confirmMockEzAPI) UploadPicture(_ context.Context, _ string, _ []byte, _ string) ezapi.Result {
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess}
}

func (m *confirmMockEzAPI) RemoveUnusedPicture(_ context.Context, pictureIDs []string) ezapi.Result {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := append([]string(nil), pictureIDs...)
	m.removeCalls = append(m.removeCalls, cp)
	if m.removeFailAtCall > 0 && len(m.removeCalls) == m.removeFailAtCall {
		out := m.removeOutcome
		if out == "" {
			out = ezapi.OutcomeUnknown
		}
		return ezapi.Result{Outcome: out, Err: errors.New("injected remove_unused failure")}
	}
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}

func (m *confirmMockEzAPI) calls() [][]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([][]string, len(m.removeCalls))
	for i, c := range m.removeCalls {
		out[i] = append([]string(nil), c...)
	}
	return out
}

func newConfirmStore(t *testing.T) *state.Store {
	t.Helper()
	st, err := state.Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("open state.db: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func insertConfirmLedger(t *testing.T, st *state.Store, dev string, seq int64, status, picIDs string) {
	t.Helper()
	ins, err := st.InsertLedgerIgnore(context.Background(), state.LedgerEntry{
		DeviceID:           dev,
		Seq:                seq,
		Status:             status,
		AckBody:            `{"status":"` + status + `"}`,
		UploadedPictureIDs: picIDs,
		ReplayedAt:         1700000000,
	})
	if err != nil || !ins {
		t.Fatalf("insert ledger %s/%d: inserted=%v err=%v", dev, seq, ins, err)
	}
}

func confirmDeps(st *state.Store, s3c s3.API, api ezapi.API, epoch int64) ConfirmDeps {
	return ConfirmDeps{Store: st, S3: s3c, API: api, Epoch: epoch, Now: func() int64 { return 1700000100 }}
}

// ---------------------------------------------------------------------------
// Manifest tests
// ---------------------------------------------------------------------------

func TestManifest_CreateWhenMissingAndPreserveEpoch(t *testing.T) {
	ctx := context.Background()
	s3c := newConfirmFakeS3()

	m, err := EnsureManifest(ctx, s3c, "uid-1001")
	if err != nil {
		t.Fatalf("EnsureManifest on empty bucket: %v", err)
	}
	if m.Epoch != 1 || m.V != 1 || m.SchemaVersion != 1 || m.UID != "uid-1001" || m.BootstrapKey != "" || m.UpdatedAt <= 0 {
		t.Fatalf("unexpected initial manifest: %+v", m)
	}
	stored, err := s3c.GetObject(ctx, s3.ManifestKey())
	if err != nil {
		t.Fatalf("manifest not uploaded: %v", err)
	}
	var storedM protocol.Manifest
	if err := json.Unmarshal(stored, &storedM); err != nil || storedM != m {
		t.Fatalf("uploaded manifest mismatch: %+v vs %+v (err=%v)", storedM, m, err)
	}

	// Pre-existing epoch=5 manifest must never be reset to 1.
	m5 := protocol.Manifest{V: 1, UID: "uid-1001", Epoch: 5, SchemaVersion: 1, BootstrapKey: "snapshot/bootstrap-1700000000000.json.gz", UpdatedAt: 12345}
	s3c.putJSON(s3.ManifestKey(), m5)
	got, err := EnsureManifest(ctx, s3c, "uid-1001")
	if err != nil {
		t.Fatalf("EnsureManifest existing epoch=5: %v", err)
	}
	if got.Epoch != 5 || got != m5 {
		t.Fatalf("EnsureManifest reset or altered manifest: got %+v want %+v", got, m5)
	}
	after, _ := s3c.GetObject(ctx, s3.ManifestKey())
	var afterM protocol.Manifest
	if err := json.Unmarshal(after, &afterM); err != nil || afterM.Epoch != 5 {
		t.Fatalf("bucket manifest epoch changed: %+v err=%v", afterM, err)
	}

	// SaveManifest updates bootstrapKey and keeps epoch=5.
	m5.BootstrapKey = "snapshot/bootstrap-1700000999999.json.gz"
	if err := SaveManifest(ctx, s3c, m5); err != nil {
		t.Fatalf("SaveManifest: %v", err)
	}
	got, err = EnsureManifest(ctx, s3c, "uid-1001")
	if err != nil || got.Epoch != 5 || got.BootstrapKey != m5.BootstrapKey {
		t.Fatalf("SaveManifest result wrong: %+v err=%v", got, err)
	}
}

func TestManifest_UnsupportedVersionAndErrors(t *testing.T) {
	ctx := context.Background()
	s3c := newConfirmFakeS3()
	s3c.putJSON(s3.ManifestKey(), protocol.Manifest{V: 2, Epoch: 3, SchemaVersion: 1})
	if _, err := EnsureManifest(ctx, s3c, "uid-1001"); err == nil {
		t.Fatal("expected error for unsupported v=2")
	}
	s3c.putJSON(s3.ManifestKey(), protocol.Manifest{V: 1, Epoch: 3, SchemaVersion: 2})
	if _, err := EnsureManifest(ctx, s3c, "uid-1001"); err == nil {
		t.Fatal("expected error for unsupported schemaVersion=2")
	}
}

// ---------------------------------------------------------------------------
// Confirm tests
// ---------------------------------------------------------------------------

func TestConfirm_AckedSeqsScopesToDeviceAndDeletesAcksOnly(t *testing.T) {
	ctx := context.Background()
	st := newConfirmStore(t)
	s3c := newConfirmFakeS3()
	api := &confirmMockEzAPI{}

	insertConfirmLedger(t, st, "devA", 1, "success", `["p1"]`)
	insertConfirmLedger(t, st, "devB", 1, "success", `["pB"]`)

	ackKeyA := s3.AckKey("devA", 1)
	ackKeyB := s3.AckKey("devB", 1)
	s3c.objects[ackKeyA] = []byte(`{}`)
	s3c.objects[ackKeyB] = []byte(`{}`)
	// Staging picture mapping for p1 must NOT be cleaned for ackedSeqs.
	if _, err := st.PutUploadedPicture(ctx, state.UploadedPicture{StagingKey: "staging_pictures/devA/u1.jpg", ServerPictureID: "p1"}); err != nil {
		t.Fatal(err)
	}
	s3c.objects["staging_pictures/devA/u1.jpg"] = []byte("img")

	confirmKey := s3.ConfirmKey("devA", 1700000000000, "ab12")
	s3c.putJSON(confirmKey, protocol.ConfirmEnvelope{
		V: 1, Epoch: 1, DeviceID: "devA", CreatedAt: 1700000000,
		AckedSeqs: []int64{1, 999}, IgnoredSeqs: []int64{},
	})

	processed, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1))
	if err != nil || processed != 1 {
		t.Fatalf("ProcessConfirms processed=%d err=%v", processed, err)
	}

	la, err := st.GetLedger(ctx, "devA", 1)
	if err != nil || la == nil || !la.Confirmed || la.Status != "success" {
		t.Fatalf("devA seq=1 ledger wrong: %+v err=%v", la, err)
	}
	lb, err := st.GetLedger(ctx, "devB", 1)
	if err != nil || lb == nil || lb.Confirmed {
		t.Fatalf("devB seq=1 must remain unconfirmed: %+v err=%v", lb, err)
	}
	if s3c.has(ackKeyA) {
		t.Fatal("acks/devA/000000000001.json should be deleted")
	}
	if !s3c.has(ackKeyB) {
		t.Fatal("devB ack must not be touched")
	}
	if s3c.has(confirmKey) {
		t.Fatal("confirm object should be consumed and deleted")
	}
	if len(api.calls()) != 0 {
		t.Fatalf("RemoveUnusedPicture must NOT be called for ackedSeqs, got %v", api.calls())
	}
	if !s3c.has("staging_pictures/devA/u1.jpg") {
		t.Fatal("staging picture must NOT be deleted for ackedSeqs")
	}
}

func TestConfirm_IgnoredSeqsCleansOutboxPicturesAndStaging(t *testing.T) {
	ctx := context.Background()
	st := newConfirmStore(t)
	s3c := newConfirmFakeS3()
	api := &confirmMockEzAPI{}

	insertConfirmLedger(t, st, "devA", 2, "failed", `["p1","p2"]`)
	insertConfirmLedger(t, st, "devB", 2, "success", `["pB"]`)
	for _, p := range []state.UploadedPicture{
		{StagingKey: "staging_pictures/devA/u1.jpg", ServerPictureID: "p1"},
		{StagingKey: "staging_pictures/devA/u2.jpg", ServerPictureID: "p2"},
	} {
		if _, err := st.PutUploadedPicture(ctx, p); err != nil {
			t.Fatal(err)
		}
		s3c.objects[p.StagingKey] = []byte("img")
	}
	s3c.objects[s3.AckKey("devA", 2)] = []byte(`{}`)
	s3c.objects[s3.OutboxKey("devA", 2)] = []byte(`{}`)
	s3c.objects[s3.OutboxKey("devB", 2)] = []byte(`{}`)

	confirmKey := s3.ConfirmKey("devA", 1700000001000, "cd34")
	s3c.putJSON(confirmKey, protocol.ConfirmEnvelope{
		V: 1, Epoch: 1, DeviceID: "devA",
		AckedSeqs: []int64{2, -5, 0}, IgnoredSeqs: []int64{2, 2},
	})

	processed, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1))
	if err != nil || processed != 1 {
		t.Fatalf("ProcessConfirms processed=%d err=%v", processed, err)
	}
	la, _ := st.GetLedger(ctx, "devA", 2)
	if la == nil || !la.Confirmed || la.Status != "failed" {
		t.Fatalf("devA seq=2 ledger wrong: %+v", la)
	}
	lb, _ := st.GetLedger(ctx, "devB", 2)
	if lb == nil || lb.Confirmed {
		t.Fatalf("devB seq=2 must not be touched: %+v", lb)
	}
	for _, gone := range []string{
		s3.AckKey("devA", 2), s3.OutboxKey("devA", 2), confirmKey,
		"staging_pictures/devA/u1.jpg", "staging_pictures/devA/u2.jpg",
	} {
		if s3c.has(gone) {
			t.Fatalf("expected %s to be deleted", gone)
		}
	}
	if !s3c.has(s3.OutboxKey("devB", 2)) {
		t.Fatal("devB outbox must not be deleted")
	}
	calls := api.calls()
	if len(calls) != 1 || len(calls[0]) != 2 || calls[0][0] != "p1" || calls[0][1] != "p2" {
		t.Fatalf("RemoveUnusedPicture args wrong: %v", calls)
	}
}

func TestConfirm_DeviceMismatchMalformedAndBadKeysNotDeleted(t *testing.T) {
	ctx := context.Background()
	st := newConfirmStore(t)
	s3c := newConfirmFakeS3()
	api := &confirmMockEzAPI{}

	insertConfirmLedger(t, st, "devA", 1, "success", "[]")
	insertConfirmLedger(t, st, "devB", 1, "success", "[]")

	mismatchKey := s3.ConfirmKey("devB", 1700000000001, "aaaa")
	s3c.putJSON(mismatchKey, protocol.ConfirmEnvelope{V: 1, Epoch: 1, DeviceID: "devA", AckedSeqs: []int64{1}})

	malformedKey := s3.ConfirmKey("devA", 1700000000002, "bbbb")
	s3c.objects[malformedKey] = []byte(`{not valid json`)

	extraSegKey := "confirm/devA/sub/1700000000003-cccc.json"
	s3c.objects[extraSegKey] = []byte(`{"v":1,"epoch":1,"deviceId":"devA","ackedSeqs":[1]}`)

	badDevKey := "confirm/bad.device/1700000000004-dddd.json"
	s3c.objects[badDevKey] = []byte(`{"v":1,"epoch":1,"deviceId":"bad.device","ackedSeqs":[1]}`)

	processed, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1))
	if err != nil || processed != 0 {
		t.Fatalf("expected nothing processed, got processed=%d err=%v", processed, err)
	}
	la, _ := st.GetLedger(ctx, "devA", 1)
	lb, _ := st.GetLedger(ctx, "devB", 1)
	if la.Confirmed || lb.Confirmed {
		t.Fatalf("no ledger may be confirmed by invalid confirms: la=%+v lb=%+v", la, lb)
	}
	for _, k := range []string{mismatchKey, malformedKey, extraSegKey, badDevKey} {
		if !s3c.has(k) {
			t.Fatalf("invalid confirm %q must NOT be deleted", k)
		}
	}
}

func TestConfirm_StaleEpochDeletedWithoutLedgerChange(t *testing.T) {
	ctx := context.Background()
	st := newConfirmStore(t)
	s3c := newConfirmFakeS3()
	api := &confirmMockEzAPI{}

	insertConfirmLedger(t, st, "devA", 1, "success", "[]")
	staleKey := s3.ConfirmKey("devA", 1700000000001, "aaaa")
	s3c.putJSON(staleKey, protocol.ConfirmEnvelope{V: 1, Epoch: 1, DeviceID: "devA", AckedSeqs: []int64{1}, IgnoredSeqs: []int64{1}})

	processed, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 2))
	if err != nil || processed != 0 {
		t.Fatalf("stale epoch ProcessConfirms: processed=%d err=%v", processed, err)
	}
	if s3c.has(staleKey) {
		t.Fatal("stale epoch confirm should be deleted")
	}
	la, _ := st.GetLedger(ctx, "devA", 1)
	if la.Confirmed {
		t.Fatal("stale epoch confirm must not modify ledger")
	}
	if len(api.calls()) != 0 {
		t.Fatal("stale epoch confirm must not trigger picture cleanup")
	}
}

func TestConfirm_CrashWindowBeforeConfirmDeleteAndRetry(t *testing.T) {
	ctx := context.Background()
	st := newConfirmStore(t)
	s3c := newConfirmFakeS3()
	api := &confirmMockEzAPI{}

	insertConfirmLedger(t, st, "devA", 3, "failed", `["p9"]`)
	if _, err := st.PutUploadedPicture(ctx, state.UploadedPicture{StagingKey: "staging_pictures/devA/u9.jpg", ServerPictureID: "p9"}); err != nil {
		t.Fatal(err)
	}
	s3c.objects["staging_pictures/devA/u9.jpg"] = []byte("img")
	ackKey := s3.AckKey("devA", 3)
	s3c.objects[ackKey] = []byte(`{}`)

	confirmKey := s3.ConfirmKey("devA", 1700000000009, "zz99")
	s3c.putJSON(confirmKey, protocol.ConfirmEnvelope{
		V: 1, Epoch: 1, DeviceID: "devA", AckedSeqs: []int64{}, IgnoredSeqs: []int64{3},
	})

	// Inject failure on deleting acks the first time.
	s3c.deleteErrs[ackKey] = []error{errors.New("injected transient S3 network error on ack delete")}
	processed, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1))
	if err == nil || processed != 0 {
		t.Fatalf("expected error from ack deletion failure, got processed=%d err=%v", processed, err)
	}
	if !s3c.has(confirmKey) {
		t.Fatal("confirm object MUST remain after ack deletion failure")
	}
	if !s3c.has(ackKey) {
		t.Fatal("expected ack object still present after injected failure")
	}
	la, _ := st.GetLedger(ctx, "devA", 3)
	if la == nil || !la.Confirmed {
		t.Fatalf("ledger confirmed must already be committed to 1 before ack deletion: %+v", la)
	}

	// Clear fault (queue exhausted) and retry -> completes idempotently.
	processed, err = ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1))
	if err != nil || processed != 1 {
		t.Fatalf("retry ProcessConfirms processed=%d err=%v", processed, err)
	}
	if s3c.has(confirmKey) || s3c.has(ackKey) {
		t.Fatal("ack and confirm should both be deleted after retry")
	}
	if len(api.calls()) != 1 {
		t.Fatalf("RemoveUnusedPicture runs once (first run aborted at acks delete before step 3), got %d calls", len(api.calls()))
	}
	var rowCount int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM replay_ledger WHERE device_id='devA'`).Scan(&rowCount); err != nil || rowCount != 1 {
		t.Fatalf("ledger must still have exactly 1 row, got %d err=%v", rowCount, err)
	}
}

func TestConfirm_PartialFailureAtConfirmDeleteAndRemoveUnused(t *testing.T) {
	ctx := context.Background()
	st := newConfirmStore(t)
	s3c := newConfirmFakeS3()
	api := &confirmMockEzAPI{}

	insertConfirmLedger(t, st, "devA", 4, "success", "[]")
	confirmKey := s3.ConfirmKey("devA", 1700000000010, "1234")
	s3c.putJSON(confirmKey, protocol.ConfirmEnvelope{V: 1, Epoch: 1, DeviceID: "devA", AckedSeqs: []int64{4}})

	// Failure on deleting the confirm object itself leaves confirm in bucket.
	s3c.deleteErrs[confirmKey] = []error{errors.New("injected confirm delete failure")}
	processed, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1))
	if err == nil || processed != 0 || !s3c.has(confirmKey) {
		t.Fatalf("confirm delete failure must keep confirm: processed=%d err=%v has=%v", processed, err, s3c.has(confirmKey))
	}
	la, _ := st.GetLedger(ctx, "devA", 4)
	if !la.Confirmed {
		t.Fatal("ledger confirmed should be true")
	}
	if processed, err = ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1)); err != nil || processed != 1 || s3c.has(confirmKey) {
		t.Fatalf("retry after confirm delete failure failed: processed=%d err=%v", processed, err)
	}

	// RemoveUnusedPicture failure must abort before staging delete and confirm delete.
	insertConfirmLedger(t, st, "devA", 5, "failed", `["p5"]`)
	if _, err := st.PutUploadedPicture(ctx, state.UploadedPicture{StagingKey: "staging_pictures/devA/u5.jpg", ServerPictureID: "p5"}); err != nil {
		t.Fatal(err)
	}
	s3c.objects["staging_pictures/devA/u5.jpg"] = []byte("img")
	confirmKey2 := s3.ConfirmKey("devA", 1700000000011, "5678")
	s3c.putJSON(confirmKey2, protocol.ConfirmEnvelope{V: 1, Epoch: 1, DeviceID: "devA", IgnoredSeqs: []int64{5}})
	api.removeOutcome = ezapi.OutcomeFailed
	api.removeFailAtCall = len(api.calls()) + 1

	if _, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1)); err == nil {
		t.Fatal("expected error when RemoveUnusedPicture fails")
	}
	if !s3c.has(confirmKey2) || !s3c.has("staging_pictures/devA/u5.jpg") {
		t.Fatal("confirm and staging picture must remain when RemoveUnusedPicture fails")
	}
}

func TestConfirm_ChunkedUpdateOver1050Seqs(t *testing.T) {
	ctx := context.Background()
	st := newConfirmStore(t)
	s3c := newConfirmFakeS3()
	api := &confirmMockEzAPI{}

	const n = 1205
	acked := make([]int64, 0, n)
	ignored := make([]int64, 0, 300)
	for i := int64(1); i <= n; i++ {
		insertConfirmLedger(t, st, "devChunk", i, "success", "[]")
		if i%4 == 0 {
			ignored = append(ignored, i)
		} else {
			acked = append(acked, i)
		}
	}
	confirmKey := s3.ConfirmKey("devChunk", 1700000000020, "ck20")
	s3c.putJSON(confirmKey, protocol.ConfirmEnvelope{
		V: 1, Epoch: 1, DeviceID: "devChunk", AckedSeqs: acked, IgnoredSeqs: ignored,
	})

	processed, err := ProcessConfirms(ctx, confirmDeps(st, s3c, api, 1))
	if err != nil || processed != 1 {
		t.Fatalf("chunked ProcessConfirms failed: processed=%d err=%v", processed, err)
	}
	var confirmedCount int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM replay_ledger WHERE device_id='devChunk' AND confirmed=1`).Scan(&confirmedCount); err != nil {
		t.Fatal(err)
	}
	if confirmedCount != n {
		t.Fatalf("expected all %d rows confirmed, got %d", n, confirmedCount)
	}
	if s3c.has(confirmKey) {
		t.Fatal("confirm should be deleted")
	}
}
