package replay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

const (
	c09NowSec  int64 = 1_700_000_000
	c09SelfUID       = "1"
)

type c09FakeS3 struct {
	mu      sync.Mutex
	objects map[string][]byte
}

func newC09FakeS3() *c09FakeS3 {
	return &c09FakeS3{objects: make(map[string][]byte)}
}

func (f *c09FakeS3) PutObject(_ context.Context, key string, body []byte, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.objects[key] = append([]byte(nil), body...)
	return "etag-c09", nil
}

func (f *c09FakeS3) GetObject(_ context.Context, key string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.objects[key]
	if !ok {
		return nil, fmt.Errorf("%w: %s", s3.ErrNotFound, key)
	}
	return append([]byte(nil), b...), nil
}

func (f *c09FakeS3) DeleteObject(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, key)
	return nil
}

func (f *c09FakeS3) ListObjects(_ context.Context, prefix string, _ string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []s3.ObjectInfo
	for k := range f.objects {
		if strings.HasPrefix(k, prefix) {
			out = append(out, s3.ObjectInfo{Key: k})
		}
	}
	return out, nil
}

func (f *c09FakeS3) has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.objects[key]
	return ok
}

type c09SpyAPI struct {
	mu         sync.Mutex
	addCalls   int
	uploadCall int
	onAdd      func(callIdx int, payload []byte) ezapi.Result
}

func (m *c09SpyAPI) AddTransaction(_ context.Context, payload []byte, _ int) ezapi.Result {
	m.mu.Lock()
	m.addCalls++
	idx := m.addCalls
	hook := m.onAdd
	m.mu.Unlock()
	if hook != nil {
		return hook(idx, payload)
	}
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "99001"}
}

func (m *c09SpyAPI) UploadPicture(_ context.Context, _ string, _ []byte, _ string) ezapi.Result {
	m.mu.Lock()
	m.uploadCall++
	m.mu.Unlock()
	return ezapi.Result{Outcome: ezapi.OutcomeUnknown, StatusCode: 500}
}

func (m *c09SpyAPI) RemoveUnusedPicture(_ context.Context, _ []string) ezapi.Result {
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}

func (m *c09SpyAPI) counts() (int, int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.addCalls, m.uploadCall
}

func c09OpenStore(t *testing.T) *state.Store {
	t.Helper()
	st, err := state.Open(t.TempDir() + "/state.db")
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func c09BaseTxPayload(reqTimeSec int64) map[string]any {
	return map[string]any{
		"type":                 3,
		"categoryId":           "2001",
		"time":                 reqTimeSec,
		"utcOffset":            480,
		"sourceAccountId":      "1001",
		"destinationAccountId": "0",
		"sourceAmount":         12345,
		"destinationAmount":    0,
		"hideAmount":           false,
		"tagIds":               []string{"3001"},
		"pictureIds":           []string{},
		"comment":              "coffee",
		"notes":                "note body",
		"clientSessionId":      "csid-c09-1",
	}
}

func c09PayloadJSON(t *testing.T, m map[string]any) string {
	t.Helper()
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return string(b)
}

func c09SeedTransferSnapshot(snap snapshot.Snapshot, mainID, relID string, txTimeMs, createdSec int64) {
	if snap[snapshot.TableTransaction] == nil {
		snap[snapshot.TableTransaction] = map[string]snapshot.RowData{}
	}
	snap[snapshot.TableUser]["u1"] = snapshot.RowData{"uid": c09SelfUID}
	snap[snapshot.TableTransaction][mainID] = snapshot.RowData{
		"transaction_id":     mainID,
		"uid":                c09SelfUID,
		"deleted":            false,
		"type":               int64(4),
		"category_id":        "2001",
		"account_id":         "1001",
		"related_account_id": "1002",
		"transaction_time":   txTimeMs,
		"amount":             int64(12345),
		"related_id":         relID,
		"comment":            "coffee",
		"created_unix_time":  createdSec,
	}
	snap[snapshot.TableTransaction][relID] = snapshot.RowData{
		"transaction_id":     relID,
		"uid":                c09SelfUID,
		"deleted":            false,
		"type":               int64(5),
		"category_id":        "2001",
		"account_id":         "1002",
		"related_account_id": "1001",
		"transaction_time":   txTimeMs + 1,
		"amount":             int64(12345),
		"related_id":         mainID,
		"comment":            "coffee",
		"created_unix_time":  createdSec,
	}
	if snap[snapshot.TableTransactionTagIndex] == nil {
		snap[snapshot.TableTransactionTagIndex] = map[string]snapshot.RowData{}
	}
	snap[snapshot.TableTransactionTagIndex]["ti-"+mainID] = snapshot.RowData{
		"tag_index_id":   "ti-" + mainID,
		"transaction_id": mainID,
		"tag_id":         "3001",
		"uid":            c09SelfUID,
		"deleted":        false,
	}
	if snap[snapshot.TableTransactionNotes] == nil {
		snap[snapshot.TableTransactionNotes] = map[string]snapshot.RowData{}
	}
	snap[snapshot.TableTransactionNotes][mainID] = snapshot.RowData{
		"transaction_id": mainID,
		"content":        "note body",
		"uid":            c09SelfUID,
		"deleted":        false,
	}
	if snap[snapshot.TableTransactionPictureInfo] == nil {
		snap[snapshot.TableTransactionPictureInfo] = map[string]snapshot.RowData{}
	}
	snap[snapshot.TableTransactionPictureInfo]["pic-"+mainID] = snapshot.RowData{
		"picture_id":        "pic-" + mainID,
		"transaction_id":    mainID,
		"picture_extension": "jpg",
		"uid":               c09SelfUID,
		"deleted":           false,
		"created_unix_time": createdSec,
	}
}

func c09NewSnapshot() snapshot.Snapshot {
	return snapshot.Snapshot{
		snapshot.TableUser:                   map[string]snapshot.RowData{"u1": {"uid": c09SelfUID}},
		snapshot.TableTransaction:            map[string]snapshot.RowData{},
		snapshot.TableTransactionTagIndex:    map[string]snapshot.RowData{},
		snapshot.TableTransactionNotes:       map[string]snapshot.RowData{},
		snapshot.TableTransactionPictureInfo: map[string]snapshot.RowData{},
	}
}

func c09TransferPayload(reqTimeSec int64) map[string]any {
	m := c09BaseTxPayload(reqTimeSec)
	m["type"] = 4
	m["destinationAccountId"] = "1002"
	m["destinationAmount"] = 12345
	return m
}

func c09Claim(t *testing.T, st *state.Store, f state.InFlight) {
	t.Helper()
	ok, err := st.ClaimInFlight(context.Background(), f)
	if err != nil || !ok {
		t.Fatalf("ClaimInFlight(%s/%d) ok=%v err=%v", f.DeviceID, f.Seq, ok, err)
	}
}

func c09Deps(st *state.Store, s3c *c09FakeS3, api *c09SpyAPI, snap snapshot.Snapshot) ReplayDeps {
	return ReplayDeps{
		Store:    st,
		S3:       s3c,
		API:      api,
		Epoch:    1,
		DeviceID: "dev1",
		Now:      func() int64 { return c09NowSec },
		LoadSnapshot: func(_ context.Context) (snapshot.Snapshot, error) {
			return snap, nil
		},
	}
}

func c09DecodeCandidateJSON(t *testing.T, raw string) (string, []map[string]any) {
	t.Helper()
	var env map[string]any
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		t.Fatalf("candidate_json invalid JSON %q: %v", raw, err)
	}
	kind, _ := env["kind"].(string)
	arr, _ := env["candidates"].([]any)
	out := make([]map[string]any, 0, len(arr))
	for _, v := range arr {
		if m, ok := v.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return kind, out
}

// ① known_server_id auto-closes into success ledger + ack with 0 POSTs.
func TestRecoverKnownServerIDAutoClose(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}

	payload := c09TransferPayload(c09NowSec - 60)
	payload["pictureIds"] = []string{"pic-88001"}
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 10, LocalID: "-10", RelatedLocalID: "-11",
		Stage: protocol.StageTransaction, State: protocol.StatePosting,
		KnownServerID: "88001", ReqTimeSec: c09NowSec - 60, SubmittedAt: c09NowSec - 5,
		PayloadJSON: c09PayloadJSON(t, payload), PayloadHash: "hash10",
	})

	snap := c09NewSnapshot()
	c09SeedTransferSnapshot(snap, "88001", "88002", (c09NowSec-60)*1000+500, c09NowSec-5)

	s3c.objects[s3.OutboxKey("dev1", 10)] = []byte(`{"seq":10}`)
	if _, err := st.PutUploadedPicture(ctx, state.UploadedPicture{
		StagingKey: "staging_pictures/dev1/known.jpg", ServerPictureID: "pic-88001", UploadedAt: c09NowSec - 10,
	}); err != nil {
		t.Fatal(err)
	}
	s3c.objects["staging_pictures/dev1/known.jpg"] = []byte("img")

	if err := RecoverInFlight(ctx, c09Deps(st, s3c, api, snap)); err != nil {
		t.Fatalf("RecoverInFlight: %v", err)
	}

	led, err := st.GetLedger(ctx, "dev1", 10)
	if err != nil || led == nil || led.Status != protocol.StatusSuccess || led.ServerID != "88001" {
		t.Fatalf("ledger not success: %+v err=%v", led, err)
	}
	if len(led.RowIDsMap()[snapshot.TableTransaction]) != 2 {
		t.Fatalf("expected both legs in row_ids_json: %s", led.RowIDsJSON)
	}
	inf, _ := st.GetInFlight(ctx, "dev1", 10)
	if inf != nil {
		t.Fatalf("in_flight not deleted: %+v", inf)
	}
	if !s3c.has(s3.AckKey("dev1", 10)) {
		t.Fatal("success ack not PUT to bucket")
	}
	var ack protocol.AckEnvelope
	if err := json.Unmarshal(s3c.objects[s3.AckKey("dev1", 10)], &ack); err != nil || ack.Status != protocol.StatusSuccess {
		t.Fatalf("bad ack body: %+v err=%v", ack, err)
	}
	if s3c.has(s3.OutboxKey("dev1", 10)) {
		t.Fatal("bucket outbox should be deleted")
	}
	if s3c.has("staging_pictures/dev1/known.jpg") {
		t.Fatal("associated staging picture should be deleted")
	}
	if addN, upN := api.counts(); addN != 0 || upN != 0 {
		t.Fatalf("expected 0 API calls, got add=%d upload=%d", addN, upN)
	}
}

// ② & ③ & ④ unknown candidate lookup, hold tags vs replay priority, time baseline, exclusions.
func TestRecoverUnknownCandidateHoldTagsAndTimeWindow(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}

	// 3-day-offline business time vs current wall-clock submission time.
	reqTimeSec := c09NowSec - 3*86400
	inFlightPayload := c09TransferPayload(reqTimeSec)
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 21, LocalID: "-21", RelatedLocalID: "-22",
		Stage: protocol.StageTransaction, State: protocol.StatePosting, KnownServerID: "",
		ReqTimeSec: reqTimeSec, SubmittedAt: c09NowSec,
		PayloadJSON: c09PayloadJSON(t, inFlightPayload), PayloadHash: "ph21",
	})

	snap := c09NewSnapshot()
	// Match: +1200 ms from req_time_sec (deferred slot), created at wall submit time.
	c09SeedTransferSnapshot(snap, "88001", "88002", reqTimeSec*1000+1200, c09NowSec)
	// Out-of-window (+6.5s): must NOT match.
	snap[snapshot.TableTransaction]["88999"] = snapshot.RowData{
		"transaction_id": "88999", "uid": c09SelfUID, "deleted": false, "type": int64(4),
		"category_id": "2001", "account_id": "1001", "related_account_id": "1002",
		"transaction_time": reqTimeSec*1000 + 6500, "amount": int64(12345),
		"related_id": "0", "comment": "coffee", "created_unix_time": c09NowSec,
	}
	// Second leg type=5 with matching window/amount must never be a main candidate.
	snap[snapshot.TableTransaction]["88998"] = snapshot.RowData{
		"transaction_id": "88998", "uid": c09SelfUID, "deleted": false, "type": int64(5),
		"category_id": "2001", "account_id": "1001", "transaction_time": reqTimeSec*1000 + 1000,
		"amount": int64(12345), "related_id": "88001", "comment": "coffee", "created_unix_time": c09NowSec,
	}

	// Pre-bind another ledger row and overlap one tag_index row_id with candidate 88001
	// to verify replay priority over hold on overlapping keys.
	overlapRowIDs := `{"transaction_tag_index":["ti-88001"]}`
	_, err := st.CommitDeterminedLedger(ctx, state.LedgerEntry{
		DeviceID: "dev1", Seq: 99, LocalID: "-99", Status: protocol.StatusSuccess,
		ServerID: "88050", RowIDsJSON: overlapRowIDs, AckBody: `{"status":"success"}`,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Also pre-bind 88777 in ledger and give it a matching tx row: ledgerServerIDs excludes it.
	_, err = st.CommitDeterminedLedger(ctx, state.LedgerEntry{
		DeviceID: "dev2", Seq: 5, LocalID: "-5", Status: protocol.StatusSuccess,
		ServerID: "88777", RowIDsJSON: "{}", AckBody: `{"status":"success"}`,
	})
	if err != nil {
		t.Fatal(err)
	}
	snap[snapshot.TableTransaction]["88777"] = snapshot.RowData{
		"transaction_id": "88777", "uid": c09SelfUID, "deleted": false, "type": int64(4),
		"category_id": "2001", "account_id": "1001", "related_account_id": "1002",
		"transaction_time": reqTimeSec*1000 + 1000, "amount": int64(12345),
		"related_id": "88778", "comment": "coffee", "created_unix_time": c09NowSec,
	}
	snap[snapshot.TableTransaction]["88778"] = snapshot.RowData{
		"transaction_id": "88778", "uid": c09SelfUID, "deleted": false, "type": int64(5),
		"category_id": "2001", "account_id": "1002", "related_account_id": "1001",
		"transaction_time": reqTimeSec*1000 + 1001, "amount": int64(12345),
		"related_id": "88777", "comment": "coffee", "created_unix_time": c09NowSec,
	}

	if err := RecoverInFlight(ctx, c09Deps(st, s3c, api, snap)); err != nil {
		t.Fatalf("RecoverInFlight: %v", err)
	}

	inf, err := st.GetInFlight(ctx, "dev1", 21)
	if err != nil || inf == nil {
		t.Fatalf("in_flight missing: %v", err)
	}
	if inf.State != protocol.StateUnknown {
		t.Fatalf("posting should transition to unknown, got %s", inf.State)
	}
	kind, cands := c09DecodeCandidateJSON(t, inf.CandidateJSON)
	if kind != "transaction" || len(cands) != 1 || cands[0]["serverId"] != "88001" {
		t.Fatalf("unexpected candidates: kind=%s cands=%+v", kind, cands)
	}
	if led, _ := st.GetLedger(ctx, "dev1", 21); led != nil {
		t.Fatalf("unknown candidate must NOT auto-write ledger: %+v", led)
	}
	if addN, upN := api.counts(); addN != 0 || upN != 0 {
		t.Fatalf("0 POSTs expected, got add=%d upload=%d", addN, upN)
	}

	// Direct pure-function check with ledgerServerIDs map parameter.
	onlyOther := MatchUnknownTxCandidates(snap, *inf, c09NowSec, map[string]bool{"88001": true})
	if len(onlyOther) != 1 || onlyOther[0].ServerID != "88777" {
		t.Fatalf("expected only 88777 when 88001 in ledgerServerIDs, got %+v", onlyOther)
	}
	filtered := MatchUnknownTxCandidates(snap, *inf, c09NowSec, map[string]bool{"88001": true, "88777": true})
	if len(filtered) != 0 {
		t.Fatalf("ledgerServerIDs exclusion failed: %+v", filtered)
	}

	tags, err := BuildReplayAndHoldTags(ctx, st, snap)
	if err != nil {
		t.Fatal(err)
	}
	holdRef := "hold:dev1:21"
	wantHold := []string{
		snapshot.RowKey(snapshot.TableTransaction, "88001"),
		snapshot.RowKey(snapshot.TableTransaction, "88002"),
		snapshot.RowKey(snapshot.TableTransactionNotes, "88001"),
		snapshot.RowKey(snapshot.TableTransactionPictureInfo, "pic-88001"),
	}
	for _, k := range wantHold {
		tg, ok := tags[k]
		if !ok || tg.Origin != protocol.OriginHold || tg.ReplayRef != holdRef {
			t.Fatalf("expected hold tag on %q, got %+v (ok=%v)", k, tg, ok)
		}
	}
	// tag_index row ti-88001 is also in ledger row_ids -> stays replay (① > ②).
	if tg := tags[snapshot.RowKey(snapshot.TableTransactionTagIndex, "ti-88001")]; tg.Origin != protocol.OriginReplay {
		t.Fatalf("replay tag must take priority over hold: %+v", tg)
	}
	// Non-candidate rows (88999 out of window, 88777 already ledger-bound) get no hold tag.
	for _, rowKey := range []string{snapshot.RowKey(snapshot.TableTransaction, "88999"), snapshot.RowKey(snapshot.TableTransaction, "88777")} {
		if tg, ok := tags[rowKey]; ok && tg.Origin == protocol.OriginHold {
			t.Fatalf("unexpected hold tag on %s", rowKey)
		}
	}
}

func TestRecoverMultipleCandidatesNoAutoBindAndSnapshotErrorKeepsCandidates(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}
	reqTimeSec := c09NowSec - 100
	payload := c09BaseTxPayload(reqTimeSec)
	// Non-transfer for simple multiple-match setup.
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 31, LocalID: "-31", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, ReqTimeSec: reqTimeSec, SubmittedAt: c09NowSec - 10,
		PayloadJSON: c09PayloadJSON(t, payload), CandidateJSON: `{"kind":"transaction","candidates":[{"serverId":"111"}]}`,
	})

	snap := c09NewSnapshot()
	for _, id := range []string{"88101", "88102"} {
		snap[snapshot.TableTransaction][id] = snapshot.RowData{
			"transaction_id": id, "uid": c09SelfUID, "deleted": false, "type": int64(3),
			"category_id": "2001", "account_id": "1001", "transaction_time": reqTimeSec * 1000,
			"amount": int64(12345), "related_id": "0", "comment": "coffee", "created_unix_time": c09NowSec - 5,
		}
	}
	if err := RecoverInFlight(ctx, c09Deps(st, s3c, api, snap)); err != nil {
		t.Fatal(err)
	}
	inf, _ := st.GetInFlight(ctx, "dev1", 31)
	_, cands := c09DecodeCandidateJSON(t, inf.CandidateJSON)
	if len(cands) != 2 {
		t.Fatalf("expected 2 candidates (not unique), got %+v", cands)
	}
	if led, _ := st.GetLedger(ctx, "dev1", 31); led != nil {
		t.Fatal("multiple candidates must never auto-bind")
	}

	// Snapshot load failure preserves previous candidate_json verbatim.
	deps := c09Deps(st, s3c, api, snap)
	deps.LoadSnapshot = func(_ context.Context) (snapshot.Snapshot, error) {
		return nil, errors.New("backup failed")
	}
	if err := RecoverInFlight(ctx, deps); err == nil {
		t.Fatal("expected error on LoadSnapshot failure")
	}
	after, _ := st.GetInFlight(ctx, "dev1", 31)
	if after.CandidateJSON != inf.CandidateJSON {
		t.Fatalf("candidate_json changed on failed snapshot: %s != %s", after.CandidateJSON, inf.CandidateJSON)
	}
}

// ⑤ Command A (bind_tx) semantics, double-bind rejection, and idempotent/already-closed errors.
func TestCommandBindTxAndDoubleBindRejection(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}
	reqTimeSec := c09NowSec - 50

	payload := c09TransferPayload(reqTimeSec)
	payload["pictureIds"] = []string{"pic-88001", "77003"}
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 41, LocalID: "-41", RelatedLocalID: "-42",
		Stage: protocol.StageTransaction, State: protocol.StateUnknown,
		ReqTimeSec: reqTimeSec, SubmittedAt: c09NowSec - 5,
		PayloadJSON: c09PayloadJSON(t, payload), PayloadHash: "ph41",
	})
	// Second unknown row that will try to double-bind.
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 42, LocalID: "-42b", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, ReqTimeSec: reqTimeSec, SubmittedAt: c09NowSec - 5,
		PayloadJSON: c09PayloadJSON(t, payload),
	})

	snap := c09NewSnapshot()
	c09SeedTransferSnapshot(snap, "88001", "88002", reqTimeSec*1000, c09NowSec-4)
	s3c.objects[s3.OutboxKey("dev1", 41)] = []byte(`{"seq":41}`)
	_, _ = st.PutUploadedPicture(ctx, state.UploadedPicture{StagingKey: "staging_pictures/dev1/a.jpg", ServerPictureID: "pic-88001"})
	s3c.objects["staging_pictures/dev1/a.jpg"] = []byte("a")
	_, _ = st.PutUploadedPicture(ctx, state.UploadedPicture{StagingKey: "staging_pictures/dev1/unrelated.jpg", ServerPictureID: "77003"})
	s3c.objects["staging_pictures/dev1/unrelated.jpg"] = []byte("u")

	deps := c09Deps(st, s3c, api, snap)
	err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		ID: "cmd1", Type: protocol.ActionBindTx, DeviceID: "dev1", Seq: 41, ServerID: "88001",
	})
	if err != nil {
		t.Fatalf("bind_tx failed: %v", err)
	}

	led, _ := st.GetLedger(ctx, "dev1", 41)
	if led == nil || led.Status != protocol.StatusSuccess || led.ServerID != "88001" {
		t.Fatalf("bind_tx ledger wrong: %+v", led)
	}
	if led.RelatedServerID != "88002" {
		t.Fatalf("expected related_server_id 88002, got %q", led.RelatedServerID)
	}
	inf, _ := st.GetInFlight(ctx, "dev1", 41)
	if inf != nil {
		t.Fatal("bind_tx should delete in_flight")
	}
	if !s3c.has(s3.AckKey("dev1", 41)) || s3c.has(s3.OutboxKey("dev1", 41)) {
		t.Fatal("bind_tx ack missing or outbox not deleted")
	}
	if s3c.has("staging_pictures/dev1/a.jpg") {
		t.Fatal("associated staging picture should be deleted")
	}
	if !s3c.has("staging_pictures/dev1/unrelated.jpg") {
		t.Fatal("unassociated staging picture must be kept")
	}

	tags, err := BuildReplayAndHoldTags(ctx, st, snap)
	if err != nil {
		t.Fatal(err)
	}
	for k, tg := range tags {
		if tg.Origin == protocol.OriginHold {
			t.Fatalf("hold tag should be empty after bind_tx: %s -> %+v", k, tg)
		}
	}
	if tg := tags[snapshot.RowKey(snapshot.TableTransaction, "88001")]; tg.Origin != protocol.OriginReplay || tg.ReplayRef != "dev1:41" {
		t.Fatalf("expected replay tag dev1:41, got %+v", tg)
	}

	// Double-bind same serverID from another in_flight row must fail and leave state untouched.
	err = ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionBindTx, DeviceID: "dev1", Seq: 42, ServerID: "88001",
	})
	if err == nil {
		t.Fatal("expected double-bind rejection")
	}
	if led42, _ := st.GetLedger(ctx, "dev1", 42); led42 != nil {
		t.Fatal("double-bind rejection must not write ledger")
	}
	if inf42, _ := st.GetInFlight(ctx, "dev1", 42); inf42 == nil {
		t.Fatal("double-bind rejection must keep in_flight")
	}

	// Repeating bind_tx for already-concluded (dev1,41) returns explicit error, 0 POST.
	if err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionBindTx, DeviceID: "dev1", Seq: 41, ServerID: "88001",
	}); err == nil {
		t.Fatal("expected error on already-concluded bind_tx")
	}
	// Invalid server IDs or non-existent snapshot IDs do not write ledger.
	for _, badID := range []string{"", "abc", "-3", "88888"} {
		if err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
			Type: protocol.ActionBindTx, DeviceID: "dev1", Seq: 42, ServerID: badID,
		}); err == nil {
			t.Fatalf("expected error for bad serverId %q", badID)
		}
	}
	if addN, _ := api.counts(); addN != 0 {
		t.Fatalf("bind_tx must make 0 AddTransaction calls, got %d", addN)
	}
}

// ⑥ Command B1 (replay_once): precheck candidate abort, exactly-one POST per trigger on unknown, success close.
func TestCommandReplayOnceFlow(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}
	reqTimeSec := c09NowSec - 40
	payload := c09BaseTxPayload(reqTimeSec)
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 51, LocalID: "-51", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, ClientSessionID: "csid-c09-1",
		ReqTimeSec: reqTimeSec, SubmittedAt: c09NowSec - 30,
		PayloadJSON: c09PayloadJSON(t, payload), PayloadHash: "ph51",
	})

	snap := c09NewSnapshot()
	// Initially a matching candidate exists -> abort with ErrNewCandidatesFound, 0 POST.
	snap[snapshot.TableTransaction]["88201"] = snapshot.RowData{
		"transaction_id": "88201", "uid": c09SelfUID, "deleted": false, "type": int64(3),
		"category_id": "2001", "account_id": "1001", "transaction_time": reqTimeSec * 1000,
		"amount": int64(12345), "related_id": "0", "comment": "coffee", "created_unix_time": c09NowSec - 20,
	}
	deps := c09Deps(st, s3c, api, snap)
	err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionReplayOnce, DeviceID: "dev1", Seq: 51,
	})
	if !errors.Is(err, ErrNewCandidatesFound) {
		t.Fatalf("expected ErrNewCandidatesFound, got %v", err)
	}
	if addN, _ := api.counts(); addN != 0 {
		t.Fatalf("candidate recheck abort must do 0 POSTs, got %d", addN)
	}

	// Remove candidate from snapshot; mock returns unknown (500) on POST.
	delete(snap[snapshot.TableTransaction], "88201")
	api.onAdd = func(_ int, _ []byte) ezapi.Result {
		return ezapi.Result{Outcome: ezapi.OutcomeUnknown, StatusCode: 500, ErrorMessage: "internal timeout"}
	}
	err = ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionReplayOnce, DeviceID: "dev1", Seq: 51,
	})
	if err == nil {
		t.Fatal("expected error when replay_once ends unknown")
	}
	inf, _ := st.GetInFlight(ctx, "dev1", 51)
	if inf == nil || inf.State != protocol.StateUnknown {
		t.Fatalf("in_flight must remain unknown after unknown replay_once: %+v", inf)
	}
	if inf.PayloadJSON != string(c09PayloadJSON(t, payload)) || inf.ClientSessionID != "csid-c09-1" {
		t.Fatal("replay_once must keep original payload_json and client_session_id")
	}
	if addN, _ := api.counts(); addN != 1 {
		t.Fatalf("expected exactly +1 AddTransaction call, got %d", addN)
	}
	// A second manual invocation issues one more POST (never an internal loop).
	_ = ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionReplayOnce, DeviceID: "dev1", Seq: 51,
	})
	if addN, _ := api.counts(); addN != 2 {
		t.Fatalf("expected +1 per manual trigger (total 2), got %d", addN)
	}

	// Third manual invocation: mock returns 200 and snapshot gains the new row -> ledger success + ack.
	api.onAdd = func(_ int, _ []byte) ezapi.Result {
		snap[snapshot.TableTransaction]["88333"] = snapshot.RowData{
			"transaction_id": "88333", "uid": c09SelfUID, "deleted": false, "type": int64(3),
			"category_id": "2001", "account_id": "1001", "transaction_time": reqTimeSec * 1000,
			"amount": int64(12345), "related_id": "0", "comment": "coffee", "created_unix_time": c09NowSec,
		}
		return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200, MainServerID: "88333"}
	}
	err = ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionReplayOnce, DeviceID: "dev1", Seq: 51,
	})
	if err != nil {
		t.Fatalf("successful replay_once returned error: %v", err)
	}
	if addN, _ := api.counts(); addN != 3 {
		t.Fatalf("expected total 3 AddTransaction calls, got %d", addN)
	}
	led, _ := st.GetLedger(ctx, "dev1", 51)
	if led == nil || led.Status != protocol.StatusSuccess || led.ServerID != "88333" {
		t.Fatalf("ledger after successful replay_once: %+v", led)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 51); inf != nil {
		t.Fatal("in_flight should be gone after replay_once success")
	}
	if !s3c.has(s3.AckKey("dev1", 51)) {
		t.Fatal("success ack must be PUT after replay_once success")
	}

	// known_server_id non-empty rejects manual replay_once with 0 POST.
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 52, LocalID: "-52", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, KnownServerID: "88333", SubmittedAt: c09NowSec,
		PayloadJSON: c09PayloadJSON(t, payload),
	})
	if err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionReplayOnce, DeviceID: "dev1", Seq: 52,
	}); err == nil {
		t.Fatal("expected rejection of replay_once when known_server_id non-empty")
	}
	if addN, _ := api.counts(); addN != 3 {
		t.Fatalf("known_server_id replay_once must do 0 POST, got total %d", addN)
	}
}

// ⑦ Command B2 (return_failed) writes failed ledger + failed ack, deletes in_flight and releases hold.
func TestCommandReturnFailedReleasesHold(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}
	reqTimeSec := c09NowSec - 30
	payload := c09BaseTxPayload(reqTimeSec)
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 61, LocalID: "-61", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, ReqTimeSec: reqTimeSec, SubmittedAt: c09NowSec - 20,
		PayloadJSON: c09PayloadJSON(t, payload), PayloadHash: "ph61",
	})
	s3c.objects[s3.OutboxKey("dev1", 61)] = []byte(`{"seq":61}`)
	snap := c09NewSnapshot()
	snap[snapshot.TableTransaction]["88401"] = snapshot.RowData{
		"transaction_id": "88401", "uid": c09SelfUID, "deleted": false, "type": int64(3),
		"category_id": "2001", "account_id": "1001", "transaction_time": reqTimeSec * 1000,
		"amount": int64(12345), "related_id": "0", "comment": "coffee", "created_unix_time": c09NowSec - 15,
	}
	deps := c09Deps(st, s3c, api, snap)
	if err := RecoverInFlight(ctx, deps); err != nil {
		t.Fatal(err)
	}
	tagsBefore, _ := BuildReplayAndHoldTags(ctx, st, snap)
	if tagsBefore[snapshot.RowKey(snapshot.TableTransaction, "88401")].Origin != protocol.OriginHold {
		t.Fatalf("expected hold tag before return_failed: %+v", tagsBefore)
	}

	if err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionReturnFailed, DeviceID: "dev1", Seq: 61,
	}); err != nil {
		t.Fatalf("return_failed: %v", err)
	}
	led, _ := st.GetLedger(ctx, "dev1", 61)
	if led == nil || led.Status != protocol.StatusFailed || led.Code != protocol.CodeConfirmedNotCreated {
		t.Fatalf("return_failed ledger wrong: %+v", led)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 61); inf != nil {
		t.Fatal("return_failed should delete in_flight")
	}
	ackRaw, err := s3c.GetObject(ctx, s3.AckKey("dev1", 61))
	if err != nil {
		t.Fatalf("failed ack missing in S3: %v", err)
	}
	var ack protocol.AckEnvelope
	_ = json.Unmarshal(ackRaw, &ack)
	if ack.Status != protocol.StatusFailed || ack.Error == nil || ack.Error.Code != protocol.CodeConfirmedNotCreated {
		t.Fatalf("failed ack envelope wrong: %+v", ack)
	}
	if s3c.has(s3.OutboxKey("dev1", 61)) {
		t.Fatal("return_failed should delete bucket outbox")
	}
	tagsAfter, _ := BuildReplayAndHoldTags(ctx, st, snap)
	for _, tg := range tagsAfter {
		if tg.Origin == protocol.OriginHold && tg.ReplayRef == "hold:dev1:61" {
			t.Fatal("hold tag for seq 61 must be released after return_failed")
		}
	}
	if addN, _ := api.counts(); addN != 0 {
		t.Fatalf("return_failed must do 0 POST, got %d", addN)
	}
}

// ⑧ Picture unknown recovery, picture commands, and ledger+in_flight double residual cleanup.
func TestRecoverPictureUnknownAndPictureCommands(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}

	makePicPayload := func(stagingKey, csid string, doneIDs []string) string {
		env := protocol.OutboxEnvelope{
			V: 1, Epoch: 1, DeviceID: "dev1", Seq: 71, LocalID: "-71", ClientSessionID: csid,
			Payload: c09BaseTxPayload(c09NowSec - 200),
			OfflinePictures: []protocol.OfflinePictureRef{
				{Key: stagingKey, Sha256: "abc", Ext: "png", ClientSessionID: csid},
			},
		}
		ctxObj := c07PictureUnknownContext{
			Payload: env.Payload, OfflinePictures: env.OfflinePictures, PictureIDs: doneIDs,
			StagingKey: stagingKey, ClientSessionID: csid, SHA256: "abc",
			OutboxKey: s3.OutboxKey("dev1", 71), Envelope: env,
		}
		b, err := json.Marshal(ctxObj)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}

	// Picture posting without map hit -> becomes unknown and gets picture candidates.
	stagingKey := "staging_pictures/dev1/picunknown.png"
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 71, LocalID: "-71", Stage: protocol.StagePictureUpload,
		State: protocol.StatePosting, StagingKey: stagingKey, ClientSessionID: "cs-pic-1",
		ReqTimeSec: c09NowSec - 200, SubmittedAt: c09NowSec - 30,
		PayloadJSON: makePicPayload(stagingKey, "cs-pic-1", []string{"77001"}),
	})
	s3c.objects[s3.OutboxKey("dev1", 71)] = []byte(`{"seq":71}`)

	snap := c09NewSnapshot()
	snap[snapshot.TableTransactionPictureInfo]["p-recent"] = snapshot.RowData{
		"picture_id": "77002", "transaction_id": "0", "picture_extension": "png",
		"uid": c09SelfUID, "deleted": false, "created_unix_time": c09NowSec - 20,
	}
	// Too old, other transaction_id, deleted, and other uid -> excluded.
	snap[snapshot.TableTransactionPictureInfo]["p-old"] = snapshot.RowData{
		"picture_id": "77003", "transaction_id": "0", "uid": c09SelfUID, "deleted": false, "created_unix_time": c09NowSec - 120,
	}
	snap[snapshot.TableTransactionPictureInfo]["p-linked"] = snapshot.RowData{
		"picture_id": "77004", "transaction_id": int64(123), "uid": c09SelfUID, "deleted": false, "created_unix_time": c09NowSec - 10,
	}
	snap[snapshot.TableTransactionPictureInfo]["p-otheruid"] = snapshot.RowData{
		"picture_id": "77005", "transaction_id": "0", "uid": "2", "deleted": false, "created_unix_time": c09NowSec - 10,
	}

	deps := c09Deps(st, s3c, api, snap)
	if err := RecoverInFlight(ctx, deps); err != nil {
		t.Fatalf("RecoverInFlight pic: %v", err)
	}
	inf, _ := st.GetInFlight(ctx, "dev1", 71)
	if inf == nil || inf.State != protocol.StateUnknown {
		t.Fatalf("picture posting without map should become unknown: %+v", inf)
	}
	kind, pcands := c09DecodeCandidateJSON(t, inf.CandidateJSON)
	if kind != "picture" || len(pcands) != 1 || pcands[0]["pictureId"] != "77002" {
		t.Fatalf("unexpected picture candidates: kind=%s cands=%+v", kind, pcands)
	}
	tags, _ := BuildReplayAndHoldTags(ctx, st, snap)
	for _, tg := range tags {
		if tg.Origin == protocol.OriginHold {
			t.Fatalf("picture_upload unknown must never produce transaction hold tags: %+v", tg)
		}
	}
	if !s3c.has(s3.OutboxKey("dev1", 71)) {
		t.Fatal("picture unknown recovery must KEEP bucket outbox")
	}

	// bind_pic (stagingKey omitted -> falls back to in_flight.staging_key).
	if err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionBindPic, DeviceID: "dev1", Seq: 71, PictureID: "77002",
	}); err != nil {
		t.Fatalf("bind_pic: %v", err)
	}
	up, err := st.GetUploadedPictureByStagingKey(ctx, stagingKey)
	if err != nil || up == nil || up.ServerPictureID != "77002" {
		t.Fatalf("uploaded_picture_map not written by bind_pic: %+v err=%v", up, err)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 71); inf != nil {
		t.Fatal("bind_pic must delete in_flight")
	}
	if !s3c.has(s3.OutboxKey("dev1", 71)) {
		t.Fatal("bind_pic must KEEP bucket outbox for next round re-claim")
	}

	// retry_pic_upload deletes in_flight and keeps map + outbox.
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 72, LocalID: "-72", Stage: protocol.StagePictureUpload,
		State: protocol.StateUnknown, StagingKey: stagingKey, SubmittedAt: c09NowSec,
		PayloadJSON: makePicPayload(stagingKey, "cs-pic-2", nil),
	})
	if err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionRetryPicUpload, DeviceID: "dev1", Seq: 72,
	}); err != nil {
		t.Fatalf("retry_pic_upload: %v", err)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 72); inf != nil {
		t.Fatal("retry_pic_upload must delete in_flight")
	}
	if up, _ := st.GetUploadedPictureByStagingKey(ctx, stagingKey); up == nil {
		t.Fatal("retry_pic_upload must preserve uploaded_picture_map")
	}

	// abandon_pic_and_fail writes failed confirmed_not_created ledger + ack + deletes outbox.
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 73, LocalID: "-73", Stage: protocol.StagePictureUpload,
		State: protocol.StateUnknown, StagingKey: stagingKey, SubmittedAt: c09NowSec,
		PayloadJSON: makePicPayload(stagingKey, "cs-pic-3", []string{"77002"}),
	})
	if err := ExecuteManualCommand(ctx, deps, protocol.InboxCommand{
		Type: protocol.ActionAbandonPicAndFail, DeviceID: "dev1", Seq: 73,
	}); err != nil {
		t.Fatalf("abandon_pic_and_fail: %v", err)
	}
	led73, _ := st.GetLedger(ctx, "dev1", 73)
	if led73 == nil || led73.Status != protocol.StatusFailed || led73.Code != protocol.CodeConfirmedNotCreated {
		t.Fatalf("abandon_pic_and_fail ledger wrong: %+v", led73)
	}
	if !strings.Contains(led73.UploadedPictureIDs, "77002") {
		t.Fatalf("expected uploaded picture IDs recorded for later cleanup, got %s", led73.UploadedPictureIDs)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 73); inf != nil {
		t.Fatal("abandon_pic_and_fail must delete in_flight")
	}
	if !s3c.has(s3.AckKey("dev1", 73)) {
		t.Fatal("abandon_pic_and_fail must PUT failed ack")
	}

	// Map-hit on picture_upload deletes in_flight immediately (even from posting).
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 74, LocalID: "-74", Stage: protocol.StagePictureUpload,
		State: protocol.StatePosting, StagingKey: stagingKey, SubmittedAt: c09NowSec,
		PayloadJSON: makePicPayload(stagingKey, "cs-pic-4", nil),
	})
	if err := RecoverInFlight(ctx, deps); err != nil {
		t.Fatalf("RecoverInFlight map-hit: %v", err)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 74); inf != nil {
		t.Fatal("map-hit picture_upload row should be deleted by RecoverInFlight")
	}

	// Double residual (ledger + in_flight) -> ledger kept, in_flight removed, 0 POST / 0 LoadSnapshot.
	_, err = st.CommitDeterminedLedger(ctx, state.LedgerEntry{
		DeviceID: "dev1", Seq: 75, LocalID: "-75", Status: protocol.StatusFailed,
		Code: protocol.CodeServerRejected, AckBody: `{"status":"failed"}`,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.DB().ExecContext(ctx, `INSERT INTO in_flight
		(device_id, seq, local_id, stage, state, submitted_at, payload_json, created_at, updated_at)
		VALUES ('dev1', 75, '-75', 'transaction', 'unknown', ?, '{}', ?, ?)`,
		c09NowSec, c09NowSec, c09NowSec)
	if err != nil {
		t.Fatal(err)
	}
	snapCalls := 0
	deps.LoadSnapshot = func(_ context.Context) (snapshot.Snapshot, error) {
		snapCalls++
		return snap, nil
	}
	if err := RecoverInFlight(ctx, deps); err != nil {
		t.Fatalf("RecoverInFlight reconcile: %v", err)
	}
	if led75, _ := st.GetLedger(ctx, "dev1", 75); led75 == nil || led75.Code != protocol.CodeServerRejected {
		t.Fatalf("ledger row should be preserved in double residual: %+v", led75)
	}
	if inf, _ := st.GetInFlight(ctx, "dev1", 75); inf != nil {
		t.Fatal("residual in_flight should be deleted by ReconcileLedgerMutex")
	}
	if addN, upN := api.counts(); addN != 0 || upN != 0 {
		t.Fatalf("expected 0 API calls throughout picture recovery/commands, got add=%d upload=%d", addN, upN)
	}
	if snapCalls != 0 {
		t.Fatalf("expected 0 snapshot loads when only map-hit/reconciled rows exist, got %d", snapCalls)
	}
}

func TestMatchUnknownStrictFieldsAndLedgerExclusionInRecover(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	s3c := newC09FakeS3()
	api := &c09SpyAPI{}
	reqTimeSec := c09NowSec - 50
	payload := c09BaseTxPayload(reqTimeSec)
	f := state.InFlight{
		DeviceID: "dev1", Seq: 81, LocalID: "-81", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, ReqTimeSec: reqTimeSec, SubmittedAt: c09NowSec - 15,
		PayloadJSON: c09PayloadJSON(t, payload),
	}
	c09Claim(t, st, f)

	snap := c09NewSnapshot()
	baseRow := func(id string) snapshot.RowData {
		return snapshot.RowData{
			"transaction_id": id, "uid": c09SelfUID, "deleted": false, "type": int64(3),
			"category_id": "2001", "account_id": "1001", "transaction_time": reqTimeSec * 1000,
			"amount": int64(12345), "related_id": "0", "comment": "coffee", "created_unix_time": c09NowSec - 10,
		}
	}
	snap[snapshot.TableTransaction]["match-ok"] = baseRow("match-ok")
	badAmt := baseRow("bad-amt")
	badAmt["amount"] = float64(12346)
	snap[snapshot.TableTransaction]["bad-amt"] = badAmt
	badCmt := baseRow("bad-cmt")
	badCmt["comment"] = "other"
	snap[snapshot.TableTransaction]["bad-cmt"] = badCmt
	badWall := baseRow("bad-wall")
	badWall["created_unix_time"] = c09NowSec - 120
	snap[snapshot.TableTransaction]["bad-wall"] = badWall

	cands := MatchUnknownTxCandidates(snap, f, c09NowSec, nil)
	if len(cands) != 1 || cands[0].ServerID != "match-ok" {
		t.Fatalf("strict match mismatch: %+v", cands)
	}

	// Pre-insert a ledger row with server_id='match-ok' (different dev/seq) -> RecoverInFlight excludes it.
	_, err := st.CommitDeterminedLedger(ctx, state.LedgerEntry{
		DeviceID: "otherdev", Seq: 9, LocalID: "-9", Status: protocol.StatusSuccess,
		ServerID: "match-ok", RowIDsJSON: "{}", AckBody: `{"status":"success"}`,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := RecoverInFlight(ctx, c09Deps(st, s3c, api, snap)); err != nil {
		t.Fatal(err)
	}
	inf, _ := st.GetInFlight(ctx, "dev1", 81)
	_, got := c09DecodeCandidateJSON(t, inf.CandidateJSON)
	if len(got) != 0 {
		t.Fatalf("RecoverInFlight must exclude ledger-bound server_id from candidates: %+v", got)
	}
	if addN, _ := api.counts(); addN != 0 {
		t.Fatal("no POSTs allowed in unknown candidate recovery")
	}
}

func TestTagsReplayFromKnownInFlightAndConfirmedExclusion(t *testing.T) {
	ctx := context.Background()
	st := c09OpenStore(t)
	snap := c09NewSnapshot()
	c09SeedTransferSnapshot(snap, "88501", "88502", c09NowSec*1000, c09NowSec)

	// in_flight with known_server_id (stage transaction, state posting or unknown) -> replay tags.
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 91, LocalID: "-91", Stage: protocol.StageTransaction,
		State: protocol.StateUnknown, KnownServerID: "88501", SubmittedAt: c09NowSec,
		PayloadJSON: "{}",
	})
	// Confirmed=true ledger row -> must NOT emit replay tag.
	_, err := st.CommitDeterminedLedger(ctx, state.LedgerEntry{
		DeviceID: "dev1", Seq: 92, LocalID: "-92", Status: protocol.StatusSuccess,
		ServerID: "88900", RowIDsJSON: `{"transaction":["88900"]}`, AckBody: `{}`, Confirmed: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Account table keys never appear even if put into a candidate (kind picture ignored).
	snap[snapshot.TableTransactionPictureInfo]["unlinked"] = snapshot.RowData{
		"picture_id": "p-unlinked", "transaction_id": "0", "deleted": false,
	}
	c09Claim(t, st, state.InFlight{
		DeviceID: "dev1", Seq: 93, LocalID: "-93", Stage: protocol.StagePictureUpload,
		State: protocol.StateUnknown, SubmittedAt: c09NowSec, PayloadJSON: "{}",
		CandidateJSON: `{"kind":"transaction","candidates":[{"serverId":"88501"}]}`,
	})

	tags, err := BuildReplayAndHoldTags(ctx, st, snap)
	if err != nil {
		t.Fatal(err)
	}
	if tg := tags[snapshot.RowKey(snapshot.TableTransaction, "88501")]; tg.Origin != protocol.OriginReplay || tg.ReplayRef != "dev1:91" {
		t.Fatalf("expected replay tag from known_server_id in_flight, got %+v", tg)
	}
	if tg := tags[snapshot.RowKey(snapshot.TableTransaction, "88502")]; tg.Origin != protocol.OriginReplay {
		t.Fatalf("expected second leg replay tag, got %+v", tg)
	}
	if _, ok := tags[snapshot.RowKey(snapshot.TableTransaction, "88900")]; ok {
		t.Fatal("confirmed=true ledger row must not be tagged replay")
	}
	if _, ok := tags[snapshot.RowKey(snapshot.TableTransactionPictureInfo, "p-unlinked")]; ok {
		t.Fatal("unrelated transaction_id=0 picture row must not be tagged")
	}
}
