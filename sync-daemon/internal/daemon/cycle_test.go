package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"sync-daemon/internal/config"
	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

type fakeS3 struct {
	mu      sync.Mutex
	objs    map[string][]byte
	putFail map[string]bool
	tl      *timeline
}

func newFakeS3(tl *timeline) *fakeS3 {
	return &fakeS3{objs: map[string][]byte{}, putFail: map[string]bool{}, tl: tl}
}

func (f *fakeS3) PutObject(_ context.Context, key string, body []byte, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.tl != nil {
		f.tl.add("PUT " + key)
	}
	if f.putFail[key] {
		return "", errors.New("mock s3 PUT 500 for " + key)
	}
	f.objs[key] = append([]byte(nil), body...)
	return "etag", nil
}

func (f *fakeS3) GetObject(_ context.Context, key string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.objs[key]
	if !ok {
		return nil, fmt.Errorf("%w: %s", s3.ErrNotFound, key)
	}
	return append([]byte(nil), b...), nil
}

func (f *fakeS3) DeleteObject(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.tl != nil {
		f.tl.add("DELETE " + key)
	}
	delete(f.objs, key)
	return nil
}

func (f *fakeS3) ListObjects(_ context.Context, prefix string, startAfter string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []s3.ObjectInfo{}
	for k := range f.objs {
		if strings.HasPrefix(k, prefix) && (startAfter == "" || k > startAfter) {
			out = append(out, s3.ObjectInfo{Key: k})
		}
	}
	return out, nil
}

func (f *fakeS3) keysWithPrefix(prefix string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []string{}
	for k := range f.objs {
		if strings.HasPrefix(k, prefix) {
			out = append(out, k)
		}
	}
	return out
}

type fakeAPI struct {
	mu    sync.Mutex
	tl    *timeline
	count int
	onAdd func(idx int) ezapi.Result
}

func (a *fakeAPI) AddTransaction(_ context.Context, _ []byte, _ int) ezapi.Result {
	a.mu.Lock()
	idx := a.count
	a.count++
	if a.tl != nil {
		a.tl.add(fmt.Sprintf("POST #%d", idx+1))
	}
	hook := a.onAdd
	a.mu.Unlock()
	if hook != nil {
		return hook(idx)
	}
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: fmt.Sprint(70000 + idx)}
}

func (a *fakeAPI) UploadPicture(_ context.Context, _ string, _ []byte, _ string) ezapi.Result {
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "501"}
}

func (a *fakeAPI) RemoveUnusedPicture(_ context.Context, _ []string) ezapi.Result {
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}

func (a *fakeAPI) addCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.count
}

type timeline struct {
	mu     sync.Mutex
	events []string
}

func (t *timeline) add(ev string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.events = append(t.events, ev)
	t.mu.Unlock()
}

func (t *timeline) list() []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]string(nil), t.events...)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

func openMirror(t *testing.T) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "prod.db")
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatalf("open mirror: %v", err)
	}
	db.SetMaxOpenConns(1)
	for _, name := range snapshot.TableNames {
		spec, ok := snapshot.GetTableSpec(name)
		if !ok {
			t.Fatalf("missing table spec %s", name)
		}
		if _, err := db.Exec(snapshot.CreateTableDDL(spec)); err != nil {
			t.Fatalf("create table %s: %v", name, err)
		}
	}
	t.Cleanup(func() { _ = db.Close() })
	return path, db
}

func insertTxRow(t *testing.T, db *sql.DB, id string, txTimeMs int64, comment string) {
	t.Helper()
	_, err := db.Exec(`INSERT INTO "transaction"
		(transaction_id, uid, deleted, type, account_id, transaction_time, amount, related_id, category_id, comment, created_unix_time)
		VALUES (?, '1', 0, 3, '100', ?, 500, '0', '10', ?, ?)`, id, txTimeMs, comment, time.Now().Unix())
	if err != nil {
		t.Fatalf("insert tx %s: %v", id, err)
	}
}

func makeOutboxEnv(dev string, seq int64, timeSec int64) protocol.OutboxEnvelope {
	payload := map[string]any{
		"type":            float64(3),
		"time":            float64(timeSec),
		"utcOffset":       float64(480),
		"sourceAccountId": "100",
		"sourceAmount":    float64(500),
		"categoryId":      "10",
		"comment":         fmt.Sprintf("tx-%d", seq),
		"clientSessionId": fmt.Sprintf("csid-%d", seq),
		"pictureIds":      []any{},
	}
	return protocol.OutboxEnvelope{
		V:               1,
		Epoch:           1,
		DeviceID:        dev,
		Seq:             seq,
		LocalID:         fmt.Sprint(-seq),
		ClientSessionID: fmt.Sprintf("csid-%d", seq),
		CreatedAt:       timeSec,
		PayloadHash:     strings.Repeat("a", 64),
		Payload:         payload,
	}
}

func putOutbox(t *testing.T, s3c *fakeS3, env protocol.OutboxEnvelope) {
	t.Helper()
	b, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("marshal outbox: %v", err)
	}
	s3c.objs[s3.OutboxKey(env.DeviceID, env.Seq)] = b
}

func newCycleDeps(t *testing.T, prodPath string, s3c *fakeS3, api *fakeAPI) (RunnerDeps, *state.Store) {
	t.Helper()
	stateDir := t.TempDir()
	store, err := state.Open(filepath.Join(stateDir, "state.db"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cfg := &config.Config{
		ProdDBPath: prodPath,
		StateDir:   stateDir,
	}
	return RunnerDeps{
		Cfg:          cfg,
		Store:        store,
		S3:           s3c,
		API:          api,
		LoadSnapshot: NewDefaultLoadSnapshot(prodPath),
	}, store
}

// ---------------------------------------------------------------------------
// ① flock non-blocking + RunOnce lock-busy behavior
// ---------------------------------------------------------------------------

func TestAcquireLockNonBlockingAndRunOnceBusy(t *testing.T) {
	prodPath, _ := openMirror(t)
	tl := &timeline{}
	s3c := newFakeS3(tl)
	api := &fakeAPI{}
	deps, _ := newCycleDeps(t, prodPath, s3c, api)

	l1, err := AcquireLock(deps.Cfg.StateDir)
	if err != nil {
		t.Fatalf("AcquireLock #1: %v", err)
	}

	start := time.Now()
	_, err2 := AcquireLock(deps.Cfg.StateDir)
	elapsed := time.Since(start)
	if !errors.Is(err2, ErrLockBusy) || !IsLockBusy(err2) {
		t.Fatalf("second AcquireLock err = %v, want ErrLockBusy", err2)
	}
	if elapsed > 50*time.Millisecond {
		t.Fatalf("AcquireLock blocked for %v (>50ms)", elapsed)
	}

	ran, report, err := RunOnce(context.Background(), deps)
	if err != nil || ran {
		t.Fatalf("RunOnce while lock held: ran=%v report=%v err=%v", ran, report, err)
	}
	if api.addCount() != 0 {
		t.Fatalf("POST count while lock busy = %d, want 0", api.addCount())
	}
	if err := l1.Release(); err != nil {
		t.Fatalf("Release: %v", err)
	}
	if _, err := os.Stat(filepath.Join(deps.Cfg.StateDir, "state.db.lock")); err != nil {
		t.Fatalf("lock file must NOT be deleted on Release: %v", err)
	}

	ran, _, err = RunOnce(context.Background(), deps)
	if err != nil || !ran {
		t.Fatalf("RunOnce after Release: ran=%v err=%v", ran, err)
	}
}

// ---------------------------------------------------------------------------
// ② Order: confirm before outbox POST, changes after replay
// ---------------------------------------------------------------------------

func TestCycleOrderConfirmBeforeReplayBeforeChanges(t *testing.T) {
	prodPath, prodDB := openMirror(t)
	tl := &timeline{}
	s3c := newFakeS3(tl)
	api := &fakeAPI{tl: tl}
	deps, store := newCycleDeps(t, prodPath, s3c, api)
	baseSec := time.Now().Unix() - 10
	api.onAdd = func(idx int) ezapi.Result {
		insertTxRow(t, prodDB, fmt.Sprint(70000+idx), (baseSec+10)*1000, "tx-2")
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: fmt.Sprint(70000 + idx)}
	}

	// Pre-existing unconfirmed ledger row seq=1 so confirm has something to confirm.
	if _, err := store.CommitDeterminedLedger(context.Background(), state.LedgerEntry{
		DeviceID: "dev1", Seq: 1, LocalID: "-1", Status: protocol.StatusSuccess,
		ServerID: "70001", AckBody: `{"ok":true}`, RowIDsJSON: `{}`, UploadedPictureIDs: `[]`,
		ReplayedAt: time.Now().Unix(),
	}); err != nil {
		t.Fatalf("seed ledger: %v", err)
	}
	s3c.objs[s3.AckKey("dev1", 1)] = []byte(`{"ok":true}`)
	confirmBody, _ := json.Marshal(protocol.ConfirmEnvelope{
		V: 1, Epoch: 1, DeviceID: "dev1", CreatedAt: time.Now().Unix(), AckedSeqs: []int64{1},
	})
	confirmKey := "confirm/dev1/1700000000000.json"
	s3c.objs[confirmKey] = confirmBody

	// One outbox candidate for seq=2.
	putOutbox(t, s3c, makeOutboxEnv("dev1", 2, baseSec))

	var steps []string
	deps.OnStep = func(step string) { steps = append(steps, step) }
	ran, _, err := RunOnce(context.Background(), deps)
	if err != nil || !ran {
		t.Fatalf("RunOnce: ran=%v err=%v", ran, err)
	}

	idxOfStep := func(name string) int {
		for i, s := range steps {
			if s == name {
				return i
			}
		}
		return -1
	}
	iConfirm, iReplay, iChanges := idxOfStep("confirm"), idxOfStep("replay"), idxOfStep("changes")
	if iConfirm < 0 || iReplay < 0 || iChanges < 0 || !(iConfirm < iReplay && iReplay < iChanges) {
		t.Fatalf("step order wrong: %v", steps)
	}

	events := tl.list()
	pos := func(sub string) int {
		for i, e := range events {
			if strings.Contains(e, sub) {
				return i
			}
		}
		return -1
	}
	pConfirmDel := pos("DELETE " + confirmKey)
	pPost := pos("POST #1")
	pChangesPut := pos("PUT changes/")
	if pConfirmDel < 0 || pPost < 0 || pConfirmDel > pPost {
		t.Fatalf("confirm deletion (%d) must happen before first POST (%d): %v", pConfirmDel, pPost, events)
	}
	if pChangesPut < 0 || pChangesPut < pPost {
		t.Fatalf("changes PUT (%d) must happen after replay POST (%d)", pChangesPut, pPost)
	}
	led, err := store.GetLedger(context.Background(), "dev1", 1)
	if err != nil || led == nil || !led.Confirmed {
		t.Fatalf("ledger seq=1 should be confirmed: %+v err=%v", led, err)
	}
}

// ---------------------------------------------------------------------------
// ③ Pending batch PUT 500 -> no new changes batch, replay acks still PUT
// ---------------------------------------------------------------------------

func TestPendingBatchFailureDoesNotBlockReplayAcks(t *testing.T) {
	prodPath, prodDB := openMirror(t)
	tl := &timeline{}
	s3c := newFakeS3(tl)
	api := &fakeAPI{tl: tl}
	deps, store := newCycleDeps(t, prodPath, s3c, api)

	pbKey := "changes/000000000009-1700000000000.json"
	err := store.CreatePendingBatchTx(context.Background(), state.PendingBatch{
		BatchSeq: 9, ObjectKey: pbKey, EnvelopeBytes: []byte(`{"frozen":true}`), CreatedAt: time.Now().Unix(),
	})
	if err != nil {
		t.Fatalf("CreatePendingBatchTx: %v", err)
	}
	s3c.putFail[pbKey] = true

	baseSec := time.Now().Unix() - 20
	api.onAdd = func(idx int) ezapi.Result {
		insertTxRow(t, prodDB, fmt.Sprint(70000+idx), baseSec*1000, "tx")
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: fmt.Sprint(70000 + idx)}
	}
	putOutbox(t, s3c, makeOutboxEnv("dev1", 1, baseSec))

	ran, report, err := RunOnce(context.Background(), deps)
	if err != nil || !ran {
		t.Fatalf("RunOnce: ran=%v err=%v report=%v", ran, err, report)
	}
	if got := s3c.keysWithPrefix("changes/"); len(got) != 0 {
		t.Fatalf("no new changes/ object should exist, got %v", got)
	}
	acks := s3c.keysWithPrefix("acks/")
	if len(acks) != 1 {
		t.Fatalf("replay ack should still be PUT into bucket, acks=%v", acks)
	}
}

// ---------------------------------------------------------------------------
// ④ Unknown stops further POSTs but ack + hold-tagged changes still publish
// ---------------------------------------------------------------------------

func TestUnknownStopsPostButPublishesHoldAndAck(t *testing.T) {
	prodPath, prodDB := openMirror(t)
	tl := &timeline{}
	s3c := newFakeS3(tl)
	api := &fakeAPI{tl: tl}
	deps, store := newCycleDeps(t, prodPath, s3c, api)

	baseSec := time.Now().Unix() - 100
	baseMs := baseSec * 1000
	api.onAdd = func(idx int) ezapi.Result {
		switch idx {
		case 0:
			insertTxRow(t, prodDB, "9001", baseMs, "tx-1")
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "9001"}
		case 1:
			// Server actually committed tx 2 (or a matching candidate exists) but returned 500.
			insertTxRow(t, prodDB, "9002", baseMs+10_000, "tx-2")
			return ezapi.Result{Outcome: ezapi.OutcomeUnknown, StatusCode: 500, Err: errors.New("mock http 500")}
		default:
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "9999"}
		}
	}
	putOutbox(t, s3c, makeOutboxEnv("dev1", 1, baseSec))
	putOutbox(t, s3c, makeOutboxEnv("dev1", 2, baseSec+10))
	putOutbox(t, s3c, makeOutboxEnv("dev1", 3, baseSec+20))

	ran, report, err := RunOnce(context.Background(), deps)
	if err != nil || !ran {
		t.Fatalf("RunOnce: ran=%v err=%v", ran, err)
	}
	if api.addCount() != 2 {
		t.Fatalf("POST count = %d, want 2 (third POST must be stopped)", api.addCount())
	}
	if report["unknownStopped"] != true {
		t.Fatalf("report unknownStopped = %v, want true", report["unknownStopped"])
	}
	if _, ok := s3c.objs[s3.AckKey("dev1", 1)]; !ok {
		t.Fatalf("ack for successful seq=1 missing from bucket")
	}

	foundHold := false
	for _, k := range s3c.keysWithPrefix("changes/") {
		var env protocol.ChangeEnvelope
		if uerr := json.Unmarshal(s3c.objs[k], &env); uerr != nil {
			continue
		}
		for _, row := range env.Rows {
			if row.Origin == protocol.OriginHold && row.ReplayRef == "hold:dev1:2" {
				foundHold = true
			}
		}
	}
	if !foundHold {
		t.Fatalf("changes batch missing hold-tagged row for unknown seq=2")
	}
	inf, err := store.GetInFlight(context.Background(), "dev1", 2)
	if err != nil || inf == nil || inf.State != protocol.StateUnknown {
		t.Fatalf("in_flight seq=2 should be unknown: %+v err=%v", inf, err)
	}
}

// ---------------------------------------------------------------------------
// ⑤ Inbox serial commands: valid bind_tx -> done; bad command -> failed (.err.txt)
// ---------------------------------------------------------------------------

func TestInboxSerialBindAndFailedRedacted(t *testing.T) {
	prodPath, prodDB := openMirror(t)
	const secret = "super-secret-key-XYZ-987654"
	insertTxRow(t, prodDB, "88001", time.Now().UnixMilli(), "bound")

	s3c := newFakeS3(nil)
	api := &fakeAPI{}
	deps, store := newCycleDeps(t, prodPath, s3c, api)
	deps.Cfg.SecretKey = secret

	payloadJSON, _ := json.Marshal(makeOutboxEnv("dev1", 10, time.Now().Unix()-30).Payload)
	claimed, err := store.ClaimInFlight(context.Background(), state.InFlight{
		DeviceID: "dev1", Seq: 10, LocalID: "-10", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, PayloadJSON: string(payloadJSON), ReqTimeSec: time.Now().Unix() - 30,
		SubmittedAt: time.Now().Unix(),
	})
	if err != nil || !claimed {
		t.Fatalf("ClaimInFlight: claimed=%v err=%v", claimed, err)
	}

	inboxDir := filepath.Join(deps.Cfg.StateDir, "inbox")
	if err := os.MkdirAll(filepath.Join(inboxDir, "subdir"), 0700); err != nil {
		t.Fatal(err)
	}
	writeCmd := func(name string, cmd protocol.InboxCommand) {
		b, _ := json.Marshal(cmd)
		if err := os.WriteFile(filepath.Join(inboxDir, name), b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeCmd("1000-bind.json", protocol.InboxCommand{
		ID: "bind", Type: protocol.ActionBindTx, DeviceID: "dev1", Seq: 10, ServerID: "88001", CreatedAt: 1000,
	})
	writeCmd("2000-bad.json", protocol.InboxCommand{
		ID: "bad", Type: "unsupported-" + secret, DeviceID: "dev1", Seq: 11, CreatedAt: 2000,
	})
	// Hidden temp file must be ignored.
	if err := os.WriteFile(filepath.Join(inboxDir, ".cmd-tmp.json"), []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}

	ran, report, err := RunOnce(context.Background(), deps)
	if err != nil || !ran {
		t.Fatalf("RunOnce: ran=%v report=%v err=%v", ran, report, err)
	}
	led, err := store.GetLedger(context.Background(), "dev1", 10)
	if err != nil || led == nil || led.Status != protocol.StatusSuccess {
		t.Fatalf("bind_tx ledger not success: %+v err=%v", led, err)
	}
	inf, err := store.GetInFlight(context.Background(), "dev1", 10)
	if err != nil || inf != nil {
		t.Fatalf("in_flight for bound seq should be cleared: %+v err=%v", inf, err)
	}
	if _, err := os.Stat(filepath.Join(inboxDir, "done", "1000-bind.json")); err != nil {
		t.Fatalf("valid command not moved to done/: %v", err)
	}
	if _, err := os.Stat(filepath.Join(inboxDir, "failed", "2000-bad.json")); err != nil {
		t.Fatalf("bad command not moved to failed/: %v", err)
	}
	errFiles, _ := filepath.Glob(filepath.Join(inboxDir, "failed", "*.err.txt"))
	if len(errFiles) != 1 {
		t.Fatalf("expected 1 .err.txt, got %v", errFiles)
	}
	errText, _ := os.ReadFile(errFiles[0])
	if strings.Contains(string(errText), secret) {
		t.Fatalf(".err.txt leaked secret: %s", errText)
	}
	if !strings.Contains(string(errText), "***") {
		t.Fatalf(".err.txt should contain redacted marker: %s", errText)
	}
	if _, err := os.Stat(filepath.Join(inboxDir, ".cmd-tmp.json")); err != nil {
		t.Fatalf("hidden .tmp file must be ignored: %v", err)
	}

	// Second round must NOT re-execute failed command (or the already-done one).
	doneBefore, _ := filepath.Glob(filepath.Join(inboxDir, "done", "*.json"))
	_, report2, err := RunOnce(context.Background(), deps)
	if err != nil {
		t.Fatalf("RunOnce #2: %v", err)
	}
	doneAfter, _ := filepath.Glob(filepath.Join(inboxDir, "done", "*.json"))
	ledAfter, _ := store.GetLedger(context.Background(), "dev1", 10)
	if len(doneBefore) != len(doneAfter) || report2["inboxDone"] != 0 || report2["inboxFailed"] != 0 {
		t.Fatalf("inbox commands re-executed in round 2: report2=%v", report2)
	}
	if ledAfter == nil || ledAfter.Status != protocol.StatusSuccess {
		t.Fatalf("ledger changed on round 2: %+v", ledAfter)
	}
}

// ---------------------------------------------------------------------------
// ⑥ probe_schema gate: missing CriticalCols halts; unknown new column only warns
// ---------------------------------------------------------------------------

func TestProbeSchemaGate(t *testing.T) {
	prodPath, prodDB := openMirror(t)
	if _, err := prodDB.Exec(`ALTER TABLE "transaction" DROP COLUMN amount`); err != nil {
		t.Fatalf("drop amount column: %v", err)
	}
	s3c := newFakeS3(nil)
	api := &fakeAPI{}
	deps, _ := newCycleDeps(t, prodPath, s3c, api)
	putOutbox(t, s3c, makeOutboxEnv("dev1", 1, time.Now().Unix()-10))

	ran, _, err := RunOnce(context.Background(), deps)
	if err == nil || !ran {
		t.Fatalf("RunOnce must run and fail when critical column missing: ran=%v err=%v", ran, err)
	}
	if api.addCount() != 0 {
		t.Fatalf("POST count = %d, want 0 on schema gate failure", api.addCount())
	}
	if got := s3c.keysWithPrefix("changes/"); len(got) != 0 {
		t.Fatalf("changes/ must be empty on schema gate failure, got %v", got)
	}

	// Second case: an extra unknown column must NOT block sync.
	prodPath2, prodDB2 := openMirror(t)
	if _, err := prodDB2.Exec(`ALTER TABLE account ADD COLUMN brand_new_col TEXT`); err != nil {
		t.Fatalf("add unknown column: %v", err)
	}
	s3c2 := newFakeS3(nil)
	deps2, _ := newCycleDeps(t, prodPath2, s3c2, &fakeAPI{})
	ran2, report2, err := RunOnce(context.Background(), deps2)
	if err != nil || !ran2 {
		t.Fatalf("unknown new column should not halt sync: ran=%v err=%v report=%v", ran2, err, report2)
	}
	if cols, ok := report2["unknownNewCols"].([]string); !ok || len(cols) == 0 {
		t.Fatalf("expected unknownNewCols recorded in report, got %v", report2["unknownNewCols"])
	}
}
