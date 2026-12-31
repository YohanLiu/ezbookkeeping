package replay

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// ---------------------------------------------------------------------------
// C08 test doubles (distinct names from C07 pictures_test.go)
// ---------------------------------------------------------------------------

type c08EventS3 struct {
	mu       sync.Mutex
	objects  map[string][]byte
	putErr   map[string]error
	events   []string
	putCount int
}

func newC08EventS3() *c08EventS3 {
	return &c08EventS3{
		objects: make(map[string][]byte),
		putErr:  make(map[string]error),
	}
}

func (f *c08EventS3) PutObject(_ context.Context, key string, body []byte, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = append(f.events, "PUT "+key)
	if err := f.putErr[key]; err != nil {
		return "", err
	}
	f.objects[key] = append([]byte(nil), body...)
	f.putCount++
	return "etag", nil
}

func (f *c08EventS3) GetObject(_ context.Context, key string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = append(f.events, "GET "+key)
	b, ok := f.objects[key]
	if !ok {
		return nil, fmt.Errorf("%w: %s", s3.ErrNotFound, key)
	}
	return append([]byte(nil), b...), nil
}

func (f *c08EventS3) DeleteObject(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = append(f.events, "DELETE "+key)
	delete(f.objects, key)
	return nil
}

func (f *c08EventS3) ListObjects(_ context.Context, prefix string, startAfter string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]s3.ObjectInfo, 0)
	for k := range f.objects {
		if strings.HasPrefix(k, prefix) && (startAfter == "" || k > startAfter) {
			out = append(out, s3.ObjectInfo{Key: k})
		}
	}
	// Return in reverse lexical order so tests prove queue sorts rather than trusts LIST order.
	// Return in reverse lexical order so tests prove queue sorts rather than trusts LIST order.
	keys := make([]string, 0, len(out))
	for _, o := range out {
		keys = append(keys, o.Key)
	}
	sortStringsDesc(keys)
	res := make([]s3.ObjectInfo, 0, len(keys))
	for _, k := range keys {
		res = append(res, s3.ObjectInfo{Key: k})
	}
	return res, nil
}

func sortStringsDesc(keys []string) {
	// insertion sort descending
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] > keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
}

func (f *c08EventS3) resetEvents() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = nil
}

func (f *c08EventS3) snapshotEvents() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.events...)
}

func (f *c08EventS3) has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.objects[key]
	return ok
}

func (f *c08EventS3) body(key string) []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]byte(nil), f.objects[key]...)
}

type c08MockAPI struct {
	mu          sync.Mutex
	addPayloads [][]byte
	addOffsets  []int
	uploads     int
	removes     int
	onAdd       func(idx int, payload []byte) ezapi.Result
	onUpload    func() ezapi.Result
}

func (m *c08MockAPI) AddTransaction(_ context.Context, payload []byte, offsetMin int) ezapi.Result {
	m.mu.Lock()
	idx := len(m.addPayloads)
	m.addPayloads = append(m.addPayloads, append([]byte(nil), payload...))
	m.addOffsets = append(m.addOffsets, offsetMin)
	hook := m.onAdd
	m.mu.Unlock()
	if hook != nil {
		return hook(idx, payload)
	}
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: fmt.Sprint(70000 + idx)}
}

func (m *c08MockAPI) UploadPicture(_ context.Context, _ string, _ []byte, _ string) ezapi.Result {
	m.mu.Lock()
	m.uploads++
	hook := m.onUpload
	m.mu.Unlock()
	if hook != nil {
		return hook()
	}
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "501"}
}

func (m *c08MockAPI) RemoveUnusedPicture(_ context.Context, _ []string) ezapi.Result {
	m.mu.Lock()
	m.removes++
	m.mu.Unlock()
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}

func (m *c08MockAPI) addCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.addPayloads)
}

func (m *c08MockAPI) addOrderComments() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.addPayloads))
	for _, b := range m.addPayloads {
		var mp map[string]any
		_ = json.Unmarshal(b, &mp)
		c, _ := mp["comment"].(string)
		out = append(out, c)
	}
	return out
}

// c08Mirror is a real SQLite mirror DB in t.TempDir() read through C06's
// snapshot.ReadSnapshotTables, so D14 readback exercises the exact C06 contract.
type c08Mirror struct {
	t    *testing.T
	path string
	db   *sql.DB
}

func newC08Mirror(t *testing.T) *c08Mirror {
	t.Helper()
	path := t.TempDir() + "/mirror.db"
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatalf("open mirror sqlite: %v", err)
	}
	db.SetMaxOpenConns(1)
	for _, name := range snapshot.TableNames {
		spec, ok := snapshot.GetTableSpec(name)
		if !ok {
			t.Fatalf("GetTableSpec %s missing", name)
		}
		if _, err := db.Exec(snapshot.CreateTableDDL(spec)); err != nil {
			t.Fatalf("create mirror table %s: %v", name, err)
		}
	}
	t.Cleanup(func() { _ = db.Close() })
	return &c08Mirror{t: t, path: path, db: db}
}

func (m *c08Mirror) insertRow(table string, kv map[string]any) {
	m.t.Helper()
	spec, ok := snapshot.GetTableSpec(table)
	if !ok {
		m.t.Fatalf("unknown table %s", table)
	}
	valid := make(map[string]bool)
	for _, c := range spec.EffectiveSelectCols() {
		valid[c] = true
	}
	cols := make([]string, 0, len(kv))
	args := make([]any, 0, len(kv))
	for k, v := range kv {
		if !valid[k] {
			m.t.Fatalf("column %s not in mirror table %s", k, table)
		}
		cols = append(cols, snapshot.QuoteIdentifier(k))
		args = append(args, v)
	}
	placeholders := make([]string, len(cols))
	for i := range placeholders {
		placeholders[i] = "?"
	}
	q := fmt.Sprintf(`INSERT INTO %s (%s) VALUES (%s)`,
		snapshot.QuoteIdentifier(spec.EffectivePhysicalName()), strings.Join(cols, ","), strings.Join(placeholders, ","))
	if _, err := m.db.Exec(q, args...); err != nil {
		m.t.Fatalf("insert into %s: %v", table, err)
	}
}

func (m *c08Mirror) addTxRow(id string, txTimeMs int64, extra map[string]any) {
	kv := map[string]any{
		"transaction_id":   id,
		"uid":              "1",
		"deleted":          false,
		"type":             3,
		"account_id":       "100",
		"transaction_time": txTimeMs,
		"amount":           int64(500),
		"related_id":       "0",
	}
	for k, v := range extra {
		kv[k] = v
	}
	m.insertRow("transaction", kv)
}

func (m *c08Mirror) loader(counter *atomic.Int64) LoadSnapshotFunc {
	return func(ctx context.Context) (snapshot.Snapshot, error) {
		if counter != nil {
			counter.Add(1)
		}
		db, err := sql.Open("sqlite3", m.path)
		if err != nil {
			return nil, err
		}
		defer db.Close()
		return snapshot.ReadSnapshotTables(ctx, db)
	}
}

func c08SeedOutbox(t *testing.T, s3c *c08EventS3, env protocol.OutboxEnvelope) string {
	t.Helper()
	b, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("marshal env: %v", err)
	}
	key := s3.OutboxKey(env.DeviceID, env.Seq)
	s3c.objects[key] = b
	return key
}

func c08MakeEnv(epoch int64, dev string, seq int64, timeSec int64, srcAcct, dstAcct string) protocol.OutboxEnvelope {
	payload := map[string]any{
		"type":            float64(3),
		"time":            float64(timeSec),
		"utcOffset":       float64(480),
		"sourceAccountId": srcAcct,
		"sourceAmount":    float64(500),
		"categoryId":      "10",
		"comment":         fmt.Sprintf("c%02d", seq),
		"clientSessionId": fmt.Sprintf("csid-%s-%d", dev, seq),
		"pictureIds":      []any{},
	}
	if dstAcct != "" {
		payload["destinationAccountId"] = dstAcct
	}
	pb, _ := json.Marshal(payload)
	var rel *string
	if dstAcct != "" {
		r := fmt.Sprint(-1000 - seq)
		rel = &r
	}
	return protocol.OutboxEnvelope{
		V:               1,
		Epoch:           epoch,
		DeviceID:        dev,
		Seq:             seq,
		LocalID:         fmt.Sprint(-seq),
		RelatedLocalID:  rel,
		ClientSessionID: payload["clientSessionId"].(string),
		CreatedAt:       timeSec,
		PayloadHash:     sha256HexBytes(pb),
		Payload:         payload,
	}
}

func c08Deps(st *state.Store, s3c *c08EventS3, api *c08MockAPI, load LoadSnapshotFunc) ReplayDeps {
	return ReplayDeps{
		Store:        st,
		S3:           s3c,
		API:          api,
		LoadSnapshot: load,
		Epoch:        3,
		Now:          func() int64 { return 1760000000 },
	}
}

func c08ReadAck(t *testing.T, s3c *c08EventS3, dev string, seq int64) protocol.AckEnvelope {
	t.Helper()
	b := s3c.body(s3.AckKey(dev, seq))
	if len(b) == 0 {
		t.Fatalf("no ack at %s", s3.AckKey(dev, seq))
	}
	var ack protocol.AckEnvelope
	if err := json.Unmarshal(b, &ack); err != nil {
		t.Fatalf("unmarshal ack: %v", err)
	}
	return ack
}

// ---------------------------------------------------------------------------
// Error-code anchor test (pkg/errs/error.go formula)
// ---------------------------------------------------------------------------

func TestExecutorErrorCodeAnchorAndFailedMappings(t *testing.T) {
	// pkg/errs/error.go: Code = Category*100000 + SubCategory*1000 + Index;
	// CATEGORY_NORMAL=2, NormalSubcategoryTransaction=5, index=28 (transaction.go:35).
	const formula = int32(2)*100000 + int32(5)*1000 + int32(28)
	if formula != 205028 || int32(ezapi.ErrCodeBeforeBalanceModification) != formula {
		t.Fatalf("before-balance error code mismatch: formula=%d ezapi=%d", formula, ezapi.ErrCodeBeforeBalanceModification)
	}

	cases := []struct {
		name string
		res  ezapi.Result
		want string
	}{
		{"before_balance code", ezapi.Result{Outcome: ezapi.OutcomeFailed, ErrorCode: 205028, ErrorMessage: "cannot add transaction before balance modification transaction"}, protocol.CodeBeforeBalanceModification},
		{"before_balance message", ezapi.Result{Outcome: ezapi.OutcomeFailed, ErrorCode: 999, ErrorMessage: "ErrCannotAddTransactionBeforeBalanceModificationTransaction"}, protocol.CodeBeforeBalanceModification},
		{"auth", ezapi.Result{Outcome: ezapi.OutcomeFailed, ErrorCode: 202001, AuthError: true}, protocol.CodeAuthError},
		{"server rejected", ezapi.Result{Outcome: ezapi.OutcomeFailed, ErrorCode: 205007, ErrorMessage: "too much"}, protocol.CodeServerRejected},
	}
	for _, tc := range cases {
		if got := c08FailedCodeForResult(tc.res); got != tc.want {
			t.Errorf("%s: got code %q want %q", tc.name, got, tc.want)
		}
	}
}

// ---------------------------------------------------------------------------
// Queue candidate filtering & sorting (acceptance ① and ⑦)
// ---------------------------------------------------------------------------

func TestQueueCandidateSortAndFilters(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	s3c := newC08EventS3()
	mirror := newC08Mirror(t)

	// Seed ledger hit on (dev1, seq=50) -> must be skipped AND deleted from bucket.
	if _, err := st.CommitDeterminedLedger(ctx, state.LedgerEntry{
		DeviceID: "dev1", Seq: 50, LocalID: "-50", Status: protocol.StatusSuccess,
		ServerID: "9999", RowIDsJSON: "{}", UploadedPictureIDs: "[]", AckBody: "{}",
	}); err != nil {
		t.Fatal(err)
	}
	// Seed in_flight picture_upload unknown (must be KEPT in bucket and skipped).
	if _, err := st.ClaimInFlight(ctx, state.InFlight{
		DeviceID: "dev1", Seq: 51, LocalID: "-51", Stage: protocol.StagePictureUpload,
		State: protocol.StateUnknown, PayloadJSON: `{"payload":{}}`, ReqTimeSec: 1750000000,
	}); err != nil {
		t.Fatal(err)
	}
	// Seed in_flight transaction unknown with finalPayload (bucket outbox cleaned, skipped).
	if _, err := st.ClaimInFlight(ctx, state.InFlight{
		DeviceID: "dev1", Seq: 52, LocalID: "-52", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, PayloadJSON: `{"time":1750000000}`, ReqTimeSec: 1750000000,
	}); err != nil {
		t.Fatal(err)
	}

	seqs := []int64{10, 2, 1, 7, 3, 9, 5, 8, 4, 6}
	for _, s := range seqs {
		env := c08MakeEnv(3, "dev1", s, 1700000000, "100", "")
		c08SeedOutbox(t, s3c, env)
		mirror.addTxRow(fmt.Sprint(8000+s), 1700000000*1000+int64(s)*10, nil)
	}
	// Multi-device ordering: dev10 string < dev2, dev1 sorts before both.
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev10", 2, 1700000000, "100", ""))
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev2", 1, 1700000000, "100", ""))
	mirror.addTxRow("8000", 1700000001000, nil) // only needed if POSTed; not POSTed in BuildCandidateQueue

	// Residual ledger/in_flight outbox objects in bucket.
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 50, 1700000000, "100", ""))
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 51, 1700000000, "100", ""))
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 52, 1700000000, "100", ""))

	// Invalid keys, epoch mismatch, seq mismatch, deviceId mismatch, malformed JSON.
	s3c.objects["outbox/dev1/123.json"] = []byte("{}")             // 3 digits -> invalid key
	s3c.objects["outbox/bad:dev/000000000060.json"] = []byte("{}") // bad device ID
	c08SeedOutbox(t, s3c, c08MakeEnv(2, "dev1", 61, 1700000000, "100", ""))
	seqMismatch := c08MakeEnv(3, "dev1", 62, 1700000000, "100", "")
	bWrongSeq, _ := json.Marshal(seqMismatch)
	s3c.objects[s3.OutboxKey("dev1", 63)] = bWrongSeq // key seq 63 != envelope seq 62
	devMismatch := c08MakeEnv(3, "devOther", 64, 1700000000, "100", "")
	bDevM, _ := json.Marshal(devMismatch)
	s3c.objects[s3.OutboxKey("dev1", 64)] = bDevM
	s3c.objects[s3.OutboxKey("dev1", 65)] = []byte("{not-json")

	cands, err := BuildCandidateQueue(ctx, c08Deps(st, s3c, &c08MockAPI{}, mirror.loader(nil)), nil)
	if err != nil {
		t.Fatalf("BuildCandidateQueue err: %v", err)
	}
	if len(cands) != 12 { // dev1 seq 1..10 (10) + dev10 seq2 + dev2 seq1
		t.Fatalf("expected 12 candidates, got %d: %+v", len(cands), cands)
	}
	// Expected order: dev1 seq1..10, then dev10 seq2, then dev2 seq1 (string ascending: "dev1" < "dev10" < "dev2").
	wantOrder := []string{}
	for s := 1; s <= 10; s++ {
		wantOrder = append(wantOrder, fmt.Sprintf("dev1:%d", s))
	}
	wantOrder = append(wantOrder, "dev10:2", "dev2:1")
	gotOrder := make([]string, 0, len(cands))
	for _, c := range cands {
		gotOrder = append(gotOrder, fmt.Sprintf("%s:%d", c.DeviceID, c.Seq))
	}
	if strings.Join(gotOrder, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("candidate order mismatch:\n got %v\nwant %v", gotOrder, wantOrder)
	}

	// Ledger residual deleted; transaction unknown outbox deleted; picture_upload unknown kept.
	if s3c.has(s3.OutboxKey("dev1", 50)) || s3c.has(s3.OutboxKey("dev1", 52)) {
		t.Fatal("ledger-hit or tx-unknown outbox should have been deleted")
	}
	if !s3c.has(s3.OutboxKey("dev1", 51)) {
		t.Fatal("picture_upload unknown outbox must be kept")
	}
	// Epoch mismatch object must be left alone (never cross-epoch replay).
	if !s3c.has(s3.OutboxKey("dev1", 61)) {
		t.Fatal("epoch-mismatch outbox must remain in bucket")
	}

	// Run full stage with a recording API to verify strict serial POST order 1..10.
	s3c.resetEvents()
	var addOrder []string
	api := &c08MockAPI{}
	api.onAdd = func(_ int, payload []byte) ezapi.Result {
		var mp map[string]any
		_ = json.Unmarshal(payload, &mp)
		addOrder = append(addOrder, mp["comment"].(string))
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: fmt.Sprint(9000 + len(addOrder))}
	}
	// Seed mirror readback rows for all 12 candidates' server IDs 9001..9012.
	for i := 1; i <= 12; i++ {
		mirror.addTxRow(fmt.Sprint(9000+i), 1750000000000+int64(i)*1000, nil)
	}
	res, err := RunReplayStage(ctx, c08Deps(st, s3c, api, mirror.loader(nil)))
	if err != nil || res.UnknownStopped {
		t.Fatalf("RunReplayStage res=%+v err=%v", res, err)
	}
	// Order of candidates: dev1 seq1..10 (comments c01..c10), dev10 seq2 (c02), dev2 seq1 (c01).
	wantComments := []string{"c01", "c02", "c03", "c04", "c05", "c06", "c07", "c08", "c09", "c10", "c02", "c01"}
	if strings.Join(addOrder, ",") != strings.Join(wantComments, ",") {
		t.Fatalf("POST order wrong:\n got %v\nwant %v", addOrder, wantComments)
	}
	if api.addCount() != 12 {
		t.Fatalf("epoch/seq/dev mismatch items must not POST; total AddTx=%d want 12", api.addCount())
	}
}

func TestRunReplayStageSerialOrder10AndD18(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	s3c := newC08EventS3()
	mirror := newC08Mirror(t)
	api := &c08MockAPI{}

	// Seed outbox keys in scrambled numeric order (LIST returns them descending).
	seqs := []int64{10, 2, 1, 7, 3, 9, 5, 8, 4, 6}
	for _, s := range seqs {
		env := c08MakeEnv(3, "dev1", s, 1700000000+int64(s), "100", "")
		c08SeedOutbox(t, s3c, env)
	}

	api.onAdd = func(idx int, payload []byte) ezapi.Result {
		var mp map[string]any
		_ = json.Unmarshal(payload, &mp)
		comment := mp["comment"].(string) // c01..c10
		var num int
		_, _ = fmt.Sscanf(comment, "c%02d", &num)
		// Server transaction_time intentionally != payload.time*1000.
		srvTimeMs := (1750000000 + int64(num)) * 1000
		mirror.addTxRow(fmt.Sprint(50000+num), srvTimeMs, map[string]any{"comment": "srv-" + comment})
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: fmt.Sprint(50000 + num)}
	}

	var snapCount atomic.Int64
	var afterFirstAdd atomic.Int64
	var firstAddSeen atomic.Bool
	baseLoader := mirror.loader(nil)
	deps := c08Deps(st, s3c, api, func(ctx context.Context) (snapshot.Snapshot, error) {
		n := snapCount.Add(1)
		if firstAddSeen.Load() {
			afterFirstAdd.Add(1)
		}
		_ = n
		return baseLoader(ctx)
	})
	// Wrap onAdd to flag first AddTransaction timestamp.
	origOnAdd := api.onAdd
	api.onAdd = func(idx int, payload []byte) ezapi.Result {
		firstAddSeen.Store(true)
		return origOnAdd(idx, payload)
	}

	res, err := RunReplayStage(ctx, deps)
	if err != nil {
		t.Fatalf("RunReplayStage err: %v", err)
	}
	if res.SuccessCount != 10 || res.FailedCount != 0 || res.UnknownStopped {
		t.Fatalf("unexpected BatchResult: %+v", res)
	}
	comments := api.addOrderComments()
	for i, c := range comments {
		want := fmt.Sprintf("c%02d", i+1)
		if c != want {
			t.Fatalf("POST order at %d = %s, want %s (all=%v)", i, c, want, comments)
		}
	}
	if got := afterFirstAdd.Load(); got != 1 {
		t.Fatalf("LoadSnapshot calls after first AddTransaction = %d, want exactly 1", got)
	}

	inf, _ := st.ListInFlight(ctx, state.InFlightFilter{})
	if len(inf) != 0 {
		t.Fatalf("in_flight must be empty, got %d rows", len(inf))
	}
	events := s3c.snapshotEvents()
	for s := int64(1); s <= 10; s++ {
		led, lErr := st.GetLedger(ctx, "dev1", s)
		if lErr != nil || led == nil || led.Status != protocol.StatusSuccess {
			t.Fatalf("ledger seq %d invalid: %+v err=%v", s, led, lErr)
		}
		ackKey := s3.AckKey("dev1", s)
		ack := c08ReadAck(t, s3c, "dev1", s)
		wantTxTime := (1750000000 + s) * 1000
		if ack.ServerTransaction == nil || c08ToInt64(ack.ServerTransaction["transaction_time"]) != wantTxTime {
			t.Fatalf("ack %s serverTransactionTime from snapshot expected %d, got %+v", ackKey, wantTxTime, ack.ServerTransaction["transaction_time"])
		}
		if ack.ServerTransactionTime == nil || *ack.ServerTransactionTime != wantTxTime || ack.Error != nil || ack.RelatedServerID != nil {
			t.Fatalf("ack summary fields wrong for seq %d: %+v", s, ack)
		}
		if s3c.has(s3.OutboxKey("dev1", s)) {
			t.Fatalf("outbox %d should be deleted after device_state PUT", s)
		}
		// D18 ordering: DELETE outbox/<dev>/<seq> index > PUT device_state/<dev>.json index.
		putDSIdx, delOutboxIdx := -1, -1
		for i, ev := range events {
			if ev == "PUT "+s3.DeviceStateKey("dev1") {
				putDSIdx = i
			}
			if ev == "DELETE "+s3.OutboxKey("dev1", s) {
				delOutboxIdx = i
			}
		}
		if putDSIdx == -1 || delOutboxIdx == -1 || delOutboxIdx <= putDSIdx {
			t.Fatalf("D18 violated for seq %d: putDSIdx=%d delOutboxIdx=%d", s, putDSIdx, delOutboxIdx)
		}
		// Check ack key is 12-digit padded.
		if !strings.Contains(ackKey, "/0000000000") {
			t.Fatalf("ack key not 12-digit padded: %s", ackKey)
		}
	}
}

// ---------------------------------------------------------------------------
// FlushSuccessRecords: empty, known_server_id recovery, inserted=false, ack PUT fail
// ---------------------------------------------------------------------------

func TestExecutorFlushSuccessRecordsRecoveryAndRules(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	s3c := newC08EventS3()
	mirror := newC08Mirror(t)
	api := &c08MockAPI{}

	// Empty records -> LoadSnapshot never called.
	flushCalls := 0
	deps := c08Deps(st, s3c, api, func(context.Context) (snapshot.Snapshot, error) {
		flushCalls++
		return snapshot.Snapshot{}, nil
	})
	if err := FlushSuccessRecords(ctx, deps, nil); err != nil || flushCalls != 0 {
		t.Fatalf("empty FlushSuccessRecords should not snapshot: calls=%d err=%v", flushCalls, err)
	}

	// Seed in_flight with known_server_id for (dev1, seq=7), plus bucket outbox.
	if _, err := st.ClaimInFlight(ctx, state.InFlight{
		DeviceID: "dev1", Seq: 7, LocalID: "-7", Stage: protocol.StageTransaction,
		State: protocol.StatePosting, KnownServerID: "88001", PayloadJSON: `{"time":1700000000}`,
		PayloadHash: "ph", ReqTimeSec: 1700000000,
	}); err != nil {
		t.Fatal(err)
	}
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 7, 1700000000, "100", ""))
	s3c.resetEvents()

	rec := SuccessRecord{
		OutboxKey: s3.OutboxKey("dev1", 7), DeviceID: "dev1", Seq: 7,
		LocalID: "-7", ServerID: "88001", PayloadHash: "ph",
	}
	// ⑤ First LoadSnapshot lacks 88001 -> skip, keep ledger unwritten and in_flight intact.
	if err := FlushSuccessRecords(ctx, deps, []SuccessRecord{rec}); err != nil {
		t.Fatalf("first flush err: %v", err)
	}
	if led, _ := st.GetLedger(ctx, "dev1", 7); led != nil {
		t.Fatal("ledger must NOT be written when snapshot lacks serverId")
	}
	inf, _ := st.GetInFlight(ctx, "dev1", 7)
	if inf == nil || inf.KnownServerID != "88001" {
		t.Fatalf("in_flight with known_server_id must be preserved: %+v", inf)
	}
	if s3c.has(s3.AckKey("dev1", 7)) || !s3c.has(s3.OutboxKey("dev1", 7)) {
		t.Fatal("no ack PUT / no outbox DELETE expected on skipped flush")
	}

	// Next snapshot contains 88001 -> ledger backfilled + ack sent without new POST.
	mirror.addTxRow("88001", 1761111222333, map[string]any{
		"type": 4, "related_id": "88002", "related_account_id": "200",
	})
	mirror.addTxRow("88002", 1761111222334, map[string]any{
		"type": 5, "account_id": "200", "related_id": "88001",
	})
	mirror.insertRow("transaction_tag_index", map[string]any{
		"tag_index_id": "301", "transaction_id": "88001", "tag_id": "11", "uid": "1", "deleted": false,
	})
	mirror.insertRow("transaction_tag_index", map[string]any{
		"tag_index_id": "300", "transaction_id": "88001", "tag_id": "10", "uid": "1", "deleted": false,
	})
	mirror.insertRow("transaction_notes", map[string]any{
		"transaction_id": "88001", "uid": "1", "deleted": false, "content": []byte("note body 中文"),
	})
	mirror.insertRow("transaction_picture_info", map[string]any{
		"picture_id": "401", "transaction_id": "88001", "uid": "1", "deleted": false,
	})

	deps.LoadSnapshot = mirror.loader(nil)
	relLocal := "-8"
	rec.RelatedLocalID = &relLocal
	if err := FlushSuccessRecords(ctx, deps, []SuccessRecord{rec}); err != nil {
		t.Fatalf("second flush err: %v", err)
	}
	led, _ := st.GetLedger(ctx, "dev1", 7)
	if led == nil || led.Status != protocol.StatusSuccess || led.ServerID != "88001" || led.RelatedServerID != "88002" {
		t.Fatalf("ledger backfill mismatch: %+v", led)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 7); inf != nil {
		t.Fatal("in_flight must be deleted after successful flush")
	}
	ack := c08ReadAck(t, s3c, "dev1", 7)
	if ack.ServerID == nil || *ack.ServerID != "88001" || ack.RelatedServerID == nil || *ack.RelatedServerID != "88002" {
		t.Fatalf("two-leg server IDs mismatch: %+v", ack)
	}
	if ack.ServerTransactionTime == nil || *ack.ServerTransactionTime != 1761111222333 ||
		ack.RelatedServerTransactionTime == nil || *ack.RelatedServerTransactionTime != 1761111222334 {
		t.Fatalf("two-leg server times mismatch: %+v", ack)
	}
	if ack.RelatedLocalID == nil || *ack.RelatedLocalID != "-8" {
		t.Fatalf("relatedLocalId must come from original envelope value: %+v", ack.RelatedLocalID)
	}
	if ack.RelatedServerTransaction == nil || ack.ServerNotes == nil || ack.ServerNotes["content"] != "note body 中文" {
		t.Fatalf("relatedServerTransaction / notes readback mismatch: %+v", ack)
	}
	if len(ack.ServerTagIndexIDs) != 2 || ack.ServerTagIndexIDs[0] != "300" || ack.ServerTagIndexIDs[1] != "301" {
		t.Fatalf("tag index IDs sorted numeric expected [300 301], got %v", ack.ServerTagIndexIDs)
	}
	if ack.ServerTransaction["transaction_id"] != "88001" {
		t.Fatalf("serverTransaction.transaction_id mismatch: %+v", ack.ServerTransaction)
	}
	if _, ok := ack.ServerTransaction["transaction_id"].(string); !ok {
		t.Fatalf("serverTransaction.transaction_id must be string: %T", ack.ServerTransaction["transaction_id"])
	}
	if led.RowIDsMap()["transaction"] == nil || len(led.RowIDsMap()["transaction"]) != 2 {
		t.Fatalf("row_ids_json must include both legs: %s", led.RowIDsJSON)
	}
	if api.addCount() != 0 {
		t.Fatalf("FlushSuccessRecords must never POST, AddTransaction calls=%d", api.addCount())
	}
	if s3c.has(s3.OutboxKey("dev1", 7)) {
		t.Fatal("outbox should be cleaned after successful recovery flush")
	}

	// inserted=false: pre-existing ledger ack_body is NEVER overwritten by a new ackBody.
	origAckBody := `{"existing":"ack"}`
	if _, err := st.InsertLedgerIgnore(ctx, state.LedgerEntry{
		DeviceID: "dev1", Seq: 8, LocalID: "-8", Status: protocol.StatusSuccess,
		ServerID: "88001", AckBody: origAckBody, RowIDsJSON: "{}", UploadedPictureIDs: "[]",
	}); err != nil {
		t.Fatal(err)
	}
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 8, 1700000000, "100", ""))
	// Seed an existing bucket ack with distinct sentinel bytes to prove no overwrite.
	s3c.objects[s3.AckKey("dev1", 8)] = []byte(`{"bucket":"original-ack"}`)
	inf8 := state.InFlight{
		DeviceID: "dev1", Seq: 8, LocalID: "-8", Stage: protocol.StageTransaction,
		State: protocol.StatePosting, KnownServerID: "88001", PayloadJSON: "{}",
	}
	// Insert in_flight directly (ClaimInFlight refuses when ledger exists).
	if _, err := st.DB().Exec(`INSERT INTO in_flight (device_id, seq, local_id, stage, state, submitted_at, payload_json, created_at, updated_at) VALUES ('dev1', 8, '-8', 'transaction', 'posting', 1, '{}', 1, 1)`); err != nil {
		t.Fatal(err)
	}
	_ = inf8
	rec8 := rec
	rec8.Seq = 8
	rec8.OutboxKey = s3.OutboxKey("dev1", 8)
	if err := FlushSuccessRecords(ctx, deps, []SuccessRecord{rec8}); err != nil {
		t.Fatal(err)
	}
	if got := string(s3c.body(s3.AckKey("dev1", 8))); got != `{"bucket":"original-ack"}` {
		t.Fatalf("existing bucket ack must not be overwritten on inserted=false, got %s", got)
	}
	if s3c.has(s3.OutboxKey("dev1", 8)) {
		t.Fatal("residual outbox should still be cleaned when ledger already existed")
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 8); inf != nil {
		t.Fatal("residual in_flight should be cleaned when ledger already existed")
	}

	// Ack PUT failure -> ledger durable, but outbox NOT deleted for that new record.
	st2 := newTestStore(t)
	s3c2 := newC08EventS3()
	deps2 := c08Deps(st2, s3c2, api, mirror.loader(nil))
	seedInf, err := st2.ClaimInFlight(ctx, state.InFlight{
		DeviceID: "dev1", Seq: 9, LocalID: "-9", Stage: protocol.StageTransaction,
		State: protocol.StatePosting, KnownServerID: "88001", PayloadJSON: "{}",
	})
	_ = seedInf
	if err != nil {
		t.Fatal(err)
	}
	ob9 := c08SeedOutbox(t, s3c2, c08MakeEnv(3, "dev1", 9, 1700000000, "100", ""))
	s3c2.putErr[s3.AckKey("dev1", 9)] = errors.New("injected S3 PUT failure")
	rec9 := rec
	rec9.Seq = 9
	rec9.OutboxKey = ob9
	if err := FlushSuccessRecords(ctx, deps2, []SuccessRecord{rec9}); err != nil {
		t.Fatal(err)
	}
	if led, _ := st2.GetLedger(ctx, "dev1", 9); led == nil || led.AckBody == "" {
		t.Fatal("ledger ack_body must be committed even when bucket ack PUT fails")
	}
	if !s3c2.has(ob9) {
		t.Fatal("outbox must NOT be deleted when ack PUT failed (spec FlushSuccessRecords rule)")
	}
}

// ---------------------------------------------------------------------------
// ExecutePreparedBatch: 4xx continue, unknown stop, picture claim & direct claim
// ---------------------------------------------------------------------------

func TestExecutorFailedUnknownAndPictureClaim(t *testing.T) {
	ctx := context.Background()

	t.Run("4xx continues and 5xx unknown stops while flushing earlier success", func(t *testing.T) {
		st := newTestStore(t)
		s3c := newC08EventS3()
		mirror := newC08Mirror(t)
		mirror.addTxRow("61001", 1700000001999, nil)
		mirror.addTxRow("61003", 1700000003999, nil)

		var items []PreparedItem
		for s := int64(1); s <= 3; s++ {
			env := c08MakeEnv(3, "dev1", s, 1700000000+s, "100", "")
			c08SeedOutbox(t, s3c, env)
			prep, stt, err := PreparePicturesForOutbox(ctx, PictureDeps{Store: st, S3: s3c, API: &c08MockAPI{}}, s3.OutboxKey("dev1", s), env)
			if err != nil || stt != PictureResultReady {
				t.Fatalf("prep err=%v stt=%s", err, stt)
			}
			items = append(items, prep)
		}

		api := &c08MockAPI{}
		api.onAdd = func(idx int, _ []byte) ezapi.Result {
			switch idx {
			case 0:
				return ezapi.Classify(400, []byte(`{"errorCode":205007,"errorMessage":"too much in one second"}`), nil, false)
			case 1:
				return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "61001"}
			default:
				return ezapi.Result{Outcome: ezapi.OutcomeFailed, StatusCode: 400, ErrorCode: 205010, ErrorMessage: "third should run"}
			}
		}
		res, err := ExecutePreparedBatch(ctx, c08Deps(st, s3c, api, mirror.loader(nil)), items)
		if err != nil {
			t.Fatal(err)
		}
		if res.FailedCount != 2 || res.SuccessCount != 1 || api.addCount() != 3 {
			t.Fatalf("unexpected result for 4xx continue: %+v addCount=%d", res, api.addCount())
		}
		led1, _ := st.GetLedger(ctx, "dev1", 1)
		if led1 == nil || led1.Status != protocol.StatusFailed || led1.Code != protocol.CodeServerRejected || led1.ErrorCode != 205007 {
			t.Fatalf("ledger 1 failed mismatch: %+v", led1)
		}
		ack1 := c08ReadAck(t, s3c, "dev1", 1)
		if ack1.Status != protocol.StatusFailed || ack1.Error == nil || ack1.Error.Code != protocol.CodeServerRejected || ack1.Error.ErrorCode != 205007 || ack1.ServerID != nil {
			t.Fatalf("ack 1 failed mismatch: %+v", ack1)
		}
		if s3c.has(s3.OutboxKey("dev1", 1)) {
			t.Fatal("failed item outbox should be deleted after ledger commit")
		}
		led3, _ := st.GetLedger(ctx, "dev1", 3)
		if led3 == nil || led3.Code != protocol.CodeServerRejected {
			t.Fatalf("3rd item must continue POSTing after 4xx: %+v", led3)
		}

		// Now separate batch for unknown on 2nd item: 1st succeeds, 3rd never POSTed.
		st2 := newTestStore(t)
		s3c2 := newC08EventS3()
		mirror2 := newC08Mirror(t)
		mirror2.addTxRow("62001", 1700000001000, nil)
		var items2 []PreparedItem
		for s := int64(1); s <= 3; s++ {
			env := c08MakeEnv(3, "dev1", s, 1700000000+s, "100", "")
			c08SeedOutbox(t, s3c2, env)
			prep, _, _ := PreparePicturesForOutbox(ctx, PictureDeps{Store: st2, S3: s3c2, API: &c08MockAPI{}}, s3.OutboxKey("dev1", s), env)
			items2 = append(items2, prep)
		}
		api2 := &c08MockAPI{}
		api2.onAdd = func(idx int, _ []byte) ezapi.Result {
			if idx == 1 {
				return ezapi.Classify(500, []byte(`{"errorCode":200001,"errorMessage":"operation failed"}`), nil, false)
			}
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "62001"}
		}
		res2, err := ExecutePreparedBatch(ctx, c08Deps(st2, s3c2, api2, mirror2.loader(nil)), items2)
		if err != nil {
			t.Fatal(err)
		}
		if !res2.UnknownStopped || res2.FirstUnknownRef != "dev1:2" || res2.SuccessCount != 1 || api2.addCount() != 2 {
			t.Fatalf("unknown stop summary mismatch: %+v addCount=%d", res2, api2.addCount())
		}
		inf2, _ := st2.GetInFlight(ctx, "dev1", 2)
		if inf2 == nil || inf2.State != protocol.StateUnknown || inf2.Stage != protocol.StageTransaction {
			t.Fatalf("item 2 in_flight must be unknown/transaction: %+v", inf2)
		}
		if inf2.SubmittedAt != 1760000000 || inf2.ReqTimeSec != 1700000002 {
			t.Fatalf("submitted_at / req_time_sec must be preserved: %+v", inf2)
		}
		if led, _ := st2.GetLedger(ctx, "dev1", 2); led != nil {
			t.Fatal("no ledger may be written for unknown item 2")
		}
		if !s3c2.has(s3.OutboxKey("dev1", 2)) {
			t.Fatal("bucket outbox for unknown item 2 must be kept")
		}
		led1After, _ := st2.GetLedger(ctx, "dev1", 1)
		if led1After == nil || led1After.Status != protocol.StatusSuccess {
			t.Fatal("prior item 1 success must still be flushed to ledger after unknown stop")
		}
		if !s3c2.has(s3.AckKey("dev1", 1)) {
			t.Fatal("prior item 1 ack must be PUT after unknown stop")
		}
	})

	t.Run("RunReplayStage unknown on item 2 stops item 3", func(t *testing.T) {
		st := newTestStore(t)
		s3c := newC08EventS3()
		mirror := newC08Mirror(t)
		mirror.addTxRow("71001", 1700000001999, nil)
		for s := int64(1); s <= 3; s++ {
			c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", s, 1700000000+s, "100", ""))
		}
		api := &c08MockAPI{}
		calls := 0
		api.onAdd = func(_ int, _ []byte) ezapi.Result {
			calls++
			if calls == 2 {
				return ezapi.Classify(500, []byte(`{"errorCode":200001}`), nil, false)
			}
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, MainServerID: "71001"}
		}
		res, err := RunReplayStage(ctx, c08Deps(st, s3c, api, mirror.loader(nil)))
		if err != nil {
			t.Fatal(err)
		}
		if !res.UnknownStopped || res.FirstUnknownRef != "dev1:2" || api.addCount() != 2 {
			t.Fatalf("RunReplayStage unknown result mismatch: %+v addCount=%d", res, api.addCount())
		}
		if led, _ := st.GetLedger(ctx, "dev1", 1); led == nil || led.Status != protocol.StatusSuccess {
			t.Fatal("RunReplayStage item 1 success ledger missing")
		}
		if led, _ := st.GetLedger(ctx, "dev1", 3); led != nil {
			t.Fatal("item 3 must not be POSTed or concluded")
		}
	})

	t.Run("InFlightClaimed true from picture flow does not re-claim and cleans staging", func(t *testing.T) {
		st := newTestStore(t)
		s3c := newC08EventS3()
		mirror := newC08Mirror(t)
		mirror.addTxRow("91001", 1700000001555, nil)
		picKey := "staging_pictures/dev1/pic-1.jpg"
		picContent := []byte("picture-bytes-1")
		s3c.objects[picKey] = picContent
		env := c08MakeEnv(3, "dev1", 5, 1700000001, "100", "")
		env.OfflinePictures = []protocol.OfflinePictureRef{{
			Key: picKey, Sha256: sha256HexBytes(picContent), Ext: "jpg", ClientSessionID: "pic-csid-1",
		}}
		c08SeedOutbox(t, s3c, env)
		mirror.insertRow("transaction_picture_info", map[string]any{
			"picture_id": "501", "transaction_id": "91001", "uid": "1", "deleted": false,
		})

		api := &c08MockAPI{}
		api.onUpload = func() ezapi.Result {
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, PictureID: "501"}
		}
		api.onAdd = func(_ int, payload []byte) ezapi.Result {
			var mp map[string]any
			_ = json.Unmarshal(payload, &mp)
			pics, ok := mp["pictureIds"].([]any)
			if !ok || len(pics) != 1 || pics[0] != "501" {
				t.Errorf("finalPayload pictureIds wrong: %s", payload)
			}
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "91001"}
		}
		deps := c08Deps(st, s3c, api, mirror.loader(nil))
		res, err := RunReplayStage(ctx, deps)
		if err != nil || res.SuccessCount != 1 {
			t.Fatalf("RunReplayStage picture flow res=%+v err=%v", res, err)
		}
		led, _ := st.GetLedger(ctx, "dev1", 5)
		if led == nil || led.Status != protocol.StatusSuccess || led.UploadedPictureIDs != `["501"]` {
			t.Fatalf("ledger for picture tx mismatch: %+v", led)
		}
		if inf, _ := st.GetInFlight(ctx, "dev1", 5); inf != nil {
			t.Fatal("in_flight must be cleaned after picture tx success")
		}
		if s3c.has(picKey) {
			t.Fatal("staging picture object must be deleted after committed ledger flush")
		}
		ack := c08ReadAck(t, s3c, "dev1", 5)
		if len(ack.ServerPictureInfos) != 1 || ack.ServerPictureInfos[0]["picture_id"] != "501" {
			t.Fatalf("ack serverPictureInfos mismatch: %+v", ack.ServerPictureInfos)
		}

		// Direct ExecutePreparedBatch with InFlightClaimed=true on an existing in_flight
		// row whose state drifted to unknown must ensure posting and POST once without claim.
		st3 := newTestStore(t)
		s3c3 := newC08EventS3()
		mirror3 := newC08Mirror(t)
		mirror3.addTxRow("92001", 1700000001000, nil)
		if _, err := st3.ClaimInFlight(ctx, state.InFlight{
			DeviceID: "dev1", Seq: 77, LocalID: "-77", Stage: protocol.StageTransaction,
			State: protocol.StateUnknown, PayloadJSON: `{"x":1}`, SubmittedAt: 1759999990,
		}); err != nil {
			t.Fatal(err)
		}
		fp := []byte(`{"time":1700000001,"clientSessionId":"cs-x","pictureIds":[]}`)
		item := PreparedItem{
			DeviceID: "dev1", Seq: 77, LocalID: "-77", FinalPayload: fp,
			FinalPayloadHash: sha256HexBytes(fp), ReqTimeSec: 1700000001, UTCOffsetMin: 480,
			InFlightClaimed: true,
		}
		api3 := &c08MockAPI{}
		api3.onAdd = func(_ int, _ []byte) ezapi.Result {
			return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "92001"}
		}
		r3, err := ExecutePreparedBatch(ctx, c08Deps(st3, s3c3, api3, mirror3.loader(nil)), []PreparedItem{item})
		if err != nil || r3.SuccessCount != 1 || api3.addCount() != 1 {
			t.Fatalf("direct InFlightClaimed=true failed: r=%+v err=%v", r3, err)
		}
		if led, _ := st3.GetLedger(ctx, "dev1", 77); led == nil || led.Status != protocol.StatusSuccess {
			t.Fatalf("direct InFlightClaimed=true ledger missing: %+v", led)
		}
		if inf, _ := st3.GetInFlight(ctx, "dev1", 77); inf != nil {
			t.Fatal("direct InFlightClaimed=true in_flight must be cleaned")
		}
	})
}

// ---------------------------------------------------------------------------
// RunReplayStage MODIFY_BALANCE precheck & epoch/seq mismatch & restored flag
// ---------------------------------------------------------------------------

func TestRunReplayStageModifyBalancePrecheckAndSkips(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	s3c := newC08EventS3()
	mirror := newC08Mirror(t)
	api := &c08MockAPI{}

	// Existing MODIFY_BALANCE at transaction_time=1700000001000 on account 100.
	mirror.addTxRow("900001", 1700000001000, map[string]any{"type": 1, "account_id": "100"})
	// Deleted MODIFY_BALANCE on account 300 must NOT block.
	mirror.addTxRow("900002", 1700000009000, map[string]any{"type": 1, "account_id": "300", "deleted": true})
	// MODIFY_BALANCE on destination account 400 blocks transfer at/below it.
	mirror.addTxRow("900003", 1700000005000, map[string]any{"type": 1, "account_id": "400"})

	// seq 1: equal boundary -> blocked; seq 2: +1s -> allowed.
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 1, 1700000001, "100", ""))
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 2, 1700000002, "100", ""))
	// seq 3: account 300 has only deleted modify -> allowed.
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 3, 1700000001, "300", ""))
	// seq 4: transfer destination 400 blocked at equal boundary -> blocked.
	c08SeedOutbox(t, s3c, c08MakeEnv(3, "dev1", 4, 1700000005, "100", "400"))

	mirror.addTxRow("880002", 1700000002000, nil)
	mirror.addTxRow("880003", 1700000001000, nil)

	var postedComments []string
	api.onAdd = func(_ int, b []byte) ezapi.Result {
		var mp map[string]any
		_ = json.Unmarshal(b, &mp)
		postedComments = append(postedComments, mp["comment"].(string))
		id := "880002"
		if mp["comment"] == "c03" {
			id = "880003"
		}
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, MainServerID: id}
	}
	deps := c08Deps(st, s3c, api, mirror.loader(nil))
	res, err := RunReplayStage(ctx, deps)
	if err != nil {
		t.Fatalf("RunReplayStage err: %v", err)
	}
	if res.FailedCount != 2 || res.SuccessCount != 2 || api.addCount() != 2 {
		t.Fatalf("precheck counts mismatch: %+v addCount=%d", res, api.addCount())
	}
	if strings.Join(postedComments, ",") != "c02,c03" {
		t.Fatalf("unexpected POSTed items: %v", postedComments)
	}
	for _, s := range []int64{1, 4} {
		led, _ := st.GetLedger(ctx, "dev1", s)
		if led == nil || led.Status != protocol.StatusFailed || led.Code != protocol.CodeBeforeBalanceModification {
			t.Fatalf("precheck ledger seq %d mismatch: %+v", s, led)
		}
		ack := c08ReadAck(t, s3c, "dev1", s)
		if ack.Error == nil || ack.Error.Code != protocol.CodeBeforeBalanceModification {
			t.Fatalf("precheck ack error mismatch: %+v", ack)
		}
		if !strings.Contains(ack.Error.Message, "1700000006") && s == 1 && !strings.Contains(ack.Error.Message, "1700000002") {
			t.Fatalf("precheck message should include suggested next second: %s", ack.Error.Message)
		}
		if !strings.Contains(ack.Error.Message, "suggestedTimeSec=") {
			t.Fatalf("precheck message missing suggestedTimeSec hint: %s", ack.Error.Message)
		}
		if s3c.has(s3.OutboxKey("dev1", s)) {
			t.Fatalf("precheck failed outbox %d should be deleted", s)
		}
	}
	for _, s := range []int64{2, 3} {
		if led, _ := st.GetLedger(ctx, "dev1", s); led == nil || led.Status != protocol.StatusSuccess {
			t.Fatalf("allowed item %d must have success ledger: %+v", s, led)
		}
	}
	if infAll, _ := st.ListInFlight(ctx, state.InFlightFilter{}); len(infAll) != 0 {
		t.Fatalf("all in_flight rows must be cleaned, got %d", len(infAll))
	}
	// Suggested second for seq 1 must be 1700000002 (floor(1700000001000/1000)+1).
	led1, _ := st.GetLedger(ctx, "dev1", 1)
	if !strings.Contains(led1.ErrorMessage, "suggestedTimeSec=1700000002") {
		t.Fatalf("expected suggestedTimeSec=1700000002 for equal boundary, got %s", led1.ErrorMessage)
	}
}

func TestRunReplayStageEpochSeqMismatchZeroPost(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	s3c := newC08EventS3()
	mirror := newC08Mirror(t)
	api := &c08MockAPI{}

	c08SeedOutbox(t, s3c, c08MakeEnv(2, "dev1", 1, 1700000001, "100", "")) // wrong epoch
	mism := c08MakeEnv(3, "dev1", 9, 1700000001, "100", "")
	c08SeedOutbox(t, s3c, mism)
	delete(s3c.objects, s3.OutboxKey("dev1", 9))
	s3c.objects[s3.OutboxKey("dev1", 10)] = []byte(fmt.Sprintf(`{"v":1,"epoch":3,"deviceId":"dev1","seq":9,"localId":"-9","payload":{}}`))

	deps := c08Deps(st, s3c, api, mirror.loader(nil))
	res, err := RunReplayStage(ctx, deps)
	if err != nil || api.addCount() != 0 || res.SuccessCount != 0 {
		t.Fatalf("epoch/seq mismatch must skip with 0 POST: res=%+v add=%d err=%v", res, api.addCount(), err)
	}
}

func TestRunReplayStageRestoredFromBackupProtection(t *testing.T) {
	ctx := context.Background()
	st := newTestStore(t)
	s3c := newC08EventS3()
	mirror := newC08Mirror(t)
	api := &c08MockAPI{}
	uploadCalls := 0
	api.onUpload = func() ezapi.Result {
		uploadCalls++
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, PictureID: "1"}
	}
	if err := st.SetStateDBRestoredFromBackup(ctx, true); err != nil {
		t.Fatal(err)
	}
	for s := int64(1); s <= 3; s++ {
		env := c08MakeEnv(3, "dev1", s, 1700000000+s, "100", "")
		if s == 3 {
			env.OfflinePictures = []protocol.OfflinePictureRef{{Key: "staging_pictures/dev1/x.jpg", Sha256: "abc", Ext: "jpg", ClientSessionID: "pc"}}
		}
		c08SeedOutbox(t, s3c, env)
	}
	deps := c08Deps(st, s3c, api, mirror.loader(nil))
	res, err := RunReplayStage(ctx, deps)
	if err != nil {
		t.Fatalf("RunReplayStage err: %v", err)
	}
	if api.addCount() != 0 || uploadCalls != 0 || res.SuccessCount != 0 {
		t.Fatalf("restored backup mode must not POST: add=%d upload=%d", api.addCount(), uploadCalls)
	}
	for s := int64(1); s <= 3; s++ {
		inf, _ := st.GetInFlight(ctx, "dev1", s)
		if inf == nil || inf.Stage != protocol.StageTransaction || inf.State != protocol.StateUnknown || inf.KnownServerID != "" {
			t.Fatalf("restored candidate %d in_flight mismatch: %+v", s, inf)
		}
		if inf.ReqTimeSec != 1700000000+s || inf.SubmittedAt != 1760000000 {
			t.Fatalf("restored candidate %d req_time/submitted_at mismatch: %+v", s, inf)
		}
		var pj map[string]any
		if err := json.Unmarshal([]byte(inf.PayloadJSON), &pj); err != nil || pj["time"] == nil {
			t.Fatalf("payload_json must be payload JSON: %s err=%v", inf.PayloadJSON, err)
		}
		if led, _ := st.GetLedger(ctx, "dev1", s); led != nil {
			t.Fatalf("no ledger allowed in restored protection: %+v", led)
		}
	}
}

// ---------------------------------------------------------------------------
// Concurrency claim test (acceptance ⑨)
// ---------------------------------------------------------------------------

func TestExecutorConcurrentSameItemSinglePost(t *testing.T) {
	st := newTestStore(t)
	s3c := newC08EventS3()
	mirror := newC08Mirror(t)
	mirror.addTxRow("95001", 1700000001000, nil)

	fp := []byte(`{"time":1700000001,"clientSessionId":"cs-conc","pictureIds":[]}`)
	mkItem := func() PreparedItem {
		return PreparedItem{
			DeviceID: "dev1", Seq: 99, LocalID: "-99", OutboxKey: s3.OutboxKey("dev1", 99),
			FinalPayload: fp, FinalPayloadHash: sha256HexBytes(fp), ReqTimeSec: 1700000001,
			UTCOffsetMin: 480, InFlightClaimed: false,
		}
	}
	var apiCalls atomic.Int32
	api := &c08MockAPI{}
	api.onAdd = func(_ int, _ []byte) ezapi.Result {
		apiCalls.Add(1)
		time.Sleep(30 * time.Millisecond)
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "95001"}
	}
	deps := c08Deps(st, s3c, api, mirror.loader(nil))

	var wg sync.WaitGroup
	results := make(chan BatchResult, 2)
	errs := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := ExecutePreparedBatch(context.Background(), deps, []PreparedItem{mkItem()})
			results <- r
			errs <- err
		}()
	}
	wg.Wait()
	close(results)
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent ExecutePreparedBatch err: %v", err)
		}
	}
	sumSuccess := 0
	for r := range results {
		sumSuccess += r.SuccessCount
	}
	if api.addCount() != 1 || apiCalls.Load() != 1 || sumSuccess != 1 {
		t.Fatalf("concurrent same (dev,seq) must POST once: addCount=%d sumSuccess=%d", api.addCount(), sumSuccess)
	}
	led, _ := st.GetLedger(context.Background(), "dev1", 99)
	if led == nil || led.Status != protocol.StatusSuccess {
		t.Fatalf("expected one success ledger row, got %+v", led)
	}
}
