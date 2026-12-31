package status

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/state"
)

const (
	testTxSeq  int64 = 424242
	testPicSeq int64 = 969696
)

func setupTestStore(t *testing.T) (*state.Store, string, string) {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "state.db")
	store, err := state.Open(dbPath)
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ctx := context.Background()

	txPayload := `{"time":1700000000,"amount":25.5,"comment":"<script>alert(1)</script>"}`
	if _, err := store.ClaimInFlight(ctx, state.InFlight{
		DeviceID:    "dev-test-1",
		Seq:         testTxSeq,
		LocalID:     "-1001",
		Stage:       protocol.StageTransaction,
		State:       protocol.StateUnknown,
		ReqTimeSec:  1700000000,
		SubmittedAt: 1700000005,
		PayloadJSON: txPayload,
		PayloadHash: "hash-tx",
	}); err != nil {
		t.Fatalf("ClaimInFlight tx: %v", err)
	}
	txCand := `{"kind":"transaction","candidates":[{"serverId":"9001","amount":25.5,"accountId":"3","categoryId":"7","timeSec":1700000000,"comment":"<script>alert(1)</script>","notes":"note-9001"}]}`
	if err := store.UpdateInFlightCandidates(ctx, "dev-test-1", testTxSeq, txCand); err != nil {
		t.Fatalf("UpdateInFlightCandidates tx: %v", err)
	}
	if err := store.UpdateInFlightStage(ctx, "dev-test-1", testTxSeq, protocol.StageTransaction); err != nil {
		t.Fatalf("UpdateInFlightStage tx: %v", err)
	}

	picPayload := `{"stagingKey":"staging_pictures/dev-test-1/p.jpg","clientSessionId":"csid-pic-1","secretToken":"example-super-secret-ak"}`
	if _, err := store.ClaimInFlight(ctx, state.InFlight{
		DeviceID:        "dev-test-1",
		Seq:             testPicSeq,
		LocalID:         "-1002",
		Stage:           protocol.StagePictureUpload,
		State:           protocol.StateUnknown,
		StagingKey:      "staging_pictures/dev-test-1/p.jpg",
		ClientSessionID: "csid-pic-1",
		SubmittedAt:     1700000100,
		PayloadJSON:     picPayload,
	}); err != nil {
		t.Fatalf("ClaimInFlight pic: %v", err)
	}
	picCand := `{"kind":"picture","candidates":[{"pictureId":"7001","ext":"jpg","createdUnixTime":1700000000}]}`
	if err := store.UpdateInFlightCandidates(ctx, "dev-test-1", testPicSeq, picCand); err != nil {
		t.Fatalf("UpdateInFlightCandidates pic: %v", err)
	}

	if _, err := store.CommitDeterminedLedger(ctx, state.LedgerEntry{
		DeviceID:   "dev-test-1",
		Seq:        55,
		LocalID:    "-55",
		Status:     protocol.StatusSuccess,
		ServerID:   "80055",
		AckBody:    `{"note":"example-super-secret-ak"}`,
		ReplayedAt: 1700000200,
		Confirmed:  false,
	}); err != nil {
		t.Fatalf("CommitDeterminedLedger: %v", err)
	}
	if _, err := store.DB().Exec(`INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at) VALUES (1, 77, 'changes/000000000077-1700000000000.json', X'01', '{}', 1700000000)`); err != nil {
		t.Fatalf("insert pending_batch: %v", err)
	}
	inboxDir := filepath.Join(dir, "inbox")
	return store, inboxDir, dbPath
}

func extractSection(t *testing.T, htmlBody, id string) string {
	t.Helper()
	re := regexp.MustCompile(`(?s)<section id="` + regexp.QuoteMeta(id) + `">.*?</section>`)
	m := re.FindString(htmlBody)
	if m == "" {
		t.Fatalf("section %s not found in HTML", id)
	}
	return m
}

func tableCounts(t *testing.T, db *sql.DB) (int, int) {
	t.Helper()
	var nInf, nLed int
	if err := db.QueryRow(`SELECT COUNT(*) FROM in_flight`).Scan(&nInf); err != nil {
		t.Fatalf("count in_flight: %v", err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM replay_ledger`).Scan(&nLed); err != nil {
		t.Fatalf("count ledger: %v", err)
	}
	return nInf, nLed
}

func TestStatusPageEscapingAndSections(t *testing.T) {
	store, inboxDir, _ := setupTestStore(t)
	h := NewStatusHandler(store, inboxDir, "", nil, nil)

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET / status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("Content-Type = %q", ct)
	}
	body := rec.Body.String()
	if strings.Contains(body, "<script>alert(1)</script>") {
		t.Fatalf("unescaped script tag found in HTML")
	}
	if !strings.Contains(body, "&lt;script&gt;alert(1)&lt;/script&gt;") {
		t.Fatalf("escaped script text missing in HTML")
	}
	if !strings.Contains(body, "本页只写命令到本地队列，由持锁主循环串行执行") {
		t.Fatalf("top queue notice missing")
	}

	txSec := extractSection(t, body, "tx-unknown")
	picSec := extractSection(t, body, "pic-unknown")
	if !strings.Contains(txSec, fmt.Sprint(testTxSeq)) || strings.Contains(txSec, fmt.Sprint(testPicSeq)) {
		t.Fatalf("tx section seq mismatch: tx=%v picLeak=%v", strings.Contains(txSec, fmt.Sprint(testTxSeq)), strings.Contains(txSec, fmt.Sprint(testPicSeq)))
	}
	if !strings.Contains(picSec, fmt.Sprint(testPicSeq)) || strings.Contains(picSec, fmt.Sprint(testTxSeq)) {
		t.Fatalf("pic section seq mismatch")
	}
	if strings.Contains(picSec, `value="bind_tx"`) || strings.Contains(picSec, `bind_tx`) {
		t.Fatalf("pic section must not contain bind_tx buttons/forms")
	}
	if !strings.Contains(txSec, `name="bind-dev-test-1-424242"`) {
		t.Fatalf("tx radio group name missing")
	}
}

func TestPostCommandValidBindTx(t *testing.T) {
	store, inboxDir, _ := setupTestStore(t)
	ctx := context.Background()
	beforeInf, _ := store.GetInFlight(ctx, "dev-test-1", testTxSeq)
	beforeLed, _ := store.GetLedger(ctx, "dev-test-1", 55)
	nInfBefore, nLedBefore := tableCounts(t, store.DB())

	var spyCount atomic.Int32
	h := NewStatusHandler(store, inboxDir, "", nil, func() {
		if time.Now().UnixNano() < 0 {
			panic("never")
		}
		spyCount.Add(1)
	})

	form := url.Values{
		"type":     {"bind_tx"},
		"deviceId": {"dev-test-1"},
		"seq":      {fmt.Sprint(testTxSeq)},
		"serverId": {"9001"},
	}
	req := httptest.NewRequest(http.MethodPost, "/command", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("POST /command status = %d, want 303; body=%s", rec.Code, rec.Body.String())
	}
	if loc := rec.Header().Get("Location"); loc != "/" {
		t.Fatalf("Location = %q, want /", loc)
	}

	deadline := time.Now().Add(2 * time.Second)
	for spyCount.Load() != 1 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := spyCount.Load(); got != 1 {
		t.Fatalf("afterEnqueue spy called %d times, want 1", got)
	}

	entries, err := os.ReadDir(inboxDir)
	if err != nil {
		t.Fatalf("ReadDir inbox: %v", err)
	}
	var jsonFiles []string
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("leftover temp file: %s", e.Name())
		}
		if strings.HasSuffix(e.Name(), ".json") {
			jsonFiles = append(jsonFiles, e.Name())
		}
	}
	if len(jsonFiles) != 1 {
		t.Fatalf("inbox json files = %d, want 1", len(jsonFiles))
	}
	if m, _ := regexp.MatchString(`^\d{13}-[A-Za-z0-9]+\.json$`, jsonFiles[0]); !m {
		t.Fatalf("filename %q does not match <13 digits>-<alnum>.json", jsonFiles[0])
	}
	raw, err := os.ReadFile(filepath.Join(inboxDir, jsonFiles[0]))
	if err != nil {
		t.Fatal(err)
	}
	var cmd protocol.InboxCommand
	if err := json.Unmarshal(raw, &cmd); err != nil {
		t.Fatalf("unmarshal command: %v", err)
	}
	if cmd.Type != protocol.ActionBindTx || cmd.DeviceID != "dev-test-1" || cmd.Seq != testTxSeq || cmd.ServerID != "9001" || cmd.CreatedAt == 0 {
		t.Fatalf("unexpected command fields: %+v", cmd)
	}
	if fi, err := os.Stat(filepath.Join(inboxDir, jsonFiles[0])); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("command file mode not 0600: %v %v", fi, err)
	}

	afterInf, _ := store.GetInFlight(ctx, "dev-test-1", testTxSeq)
	afterLed, _ := store.GetLedger(ctx, "dev-test-1", 55)
	nInfAfter, nLedAfter := tableCounts(t, store.DB())
	if nInfAfter != nInfBefore || nLedAfter != nLedBefore {
		t.Fatalf("table row counts changed: (%d,%d) -> (%d,%d)", nInfBefore, nLedBefore, nInfAfter, nLedAfter)
	}
	if beforeInf.State != afterInf.State || beforeInf.CandidateJSON != afterInf.CandidateJSON || beforeInf.SubmittedAt != afterInf.SubmittedAt {
		t.Fatalf("in_flight row mutated by POST")
	}
	if beforeLed.ServerID != afterLed.ServerID || beforeLed.AckBody != afterLed.AckBody {
		t.Fatalf("ledger row mutated by POST")
	}

	// JSON Accept branch
	req2 := httptest.NewRequest(http.MethodPost, "/command", strings.NewReader(url.Values{
		"type": {"replay_once"}, "deviceId": {"dev-test-1"}, "seq": {fmt.Sprint(testTxSeq)},
	}.Encode()))
	req2.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req2.Header.Set("Accept", "application/json")
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), `"queued":true`) {
		t.Fatalf("JSON response branch got %d %s", rec2.Code, rec2.Body.String())
	}
}

func TestPostCommandInvalidRejected(t *testing.T) {
	store, inboxDir, _ := setupTestStore(t)
	h := NewStatusHandler(store, inboxDir, "", nil, nil)

	cases := []url.Values{
		{"type": {"bogus_action"}, "deviceId": {"dev-test-1"}, "seq": {"1"}},
		{"type": {"replay_once"}, "deviceId": {"dev-test-1"}, "seq": {"-1"}},
		{"type": {"bind_tx"}, "deviceId": {"dev-test-1"}, "seq": {"1"}, "serverId": {"9001"}, "id": {"../../evil"}},
		{"type": {"bind_tx"}, "deviceId": {"dev-test-1"}, "seq": {"1"}, "serverId": {"9001"}, "id": {`..\evil`}},
		{"type": {"bind_tx"}, "deviceId": {"dev-test-1"}, "seq": {"1"}},  // missing serverId
		{"type": {"bind_pic"}, "deviceId": {"dev-test-1"}, "seq": {"1"}}, // missing pictureId
	}
	for i, form := range cases {
		req := httptest.NewRequest(http.MethodPost, "/command", strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("case %d expected 400, got %d", i, rec.Code)
		}
	}
	if entries, err := os.ReadDir(inboxDir); err == nil {
		if len(entries) != 0 {
			t.Fatalf("expected empty/nonexistent inbox after invalid posts, got %v", entries)
		}
	} else if !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestQREndpoints(t *testing.T) {
	store, inboxDir, _ := setupTestStore(t)
	fixedPayload := []byte(`{"bucket":"example-bucket","deviceId":"dev-test-1","ak":"example-ak","sk":"example-sk"}`)
	h := NewStatusHandler(store, inboxDir, "", func() ([]byte, error) { return fixedPayload, nil }, nil)

	reqQR := httptest.NewRequest(http.MethodGet, "/qr", nil)
	recQR := httptest.NewRecorder()
	h.ServeHTTP(recQR, reqQR)
	if recQR.Code != http.StatusOK || !strings.Contains(recQR.Body.String(), `<img src="/qr.png" alt="配置二维码">`) || !strings.Contains(recQR.Body.String(), "二维码含桶读写密钥，仅限本机本人查看，切勿截图外传或提交到仓库") {
		t.Fatalf("GET /qr unexpected: %d %s", recQR.Code, recQR.Body.String())
	}

	req := httptest.NewRequest(http.MethodGet, "/qr.png", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /qr.png status = %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/png" {
		t.Fatalf("Content-Type = %q, want image/png", ct)
	}
	magic := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	if !bytes.HasPrefix(rec.Body.Bytes(), magic) {
		t.Fatalf("response missing PNG magic bytes")
	}
	img, err := png.Decode(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatalf("png.Decode: %v", err)
	}
	b := img.Bounds()
	colors := map[uint32]bool{}
	for y := b.Min.Y; y < b.Max.Y && len(colors) < 2; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, a := img.At(x, y).RGBA()
			colors[uint32(r>>8)<<24|uint32(g>>8)<<16|uint32(bl>>8)<<8|uint32(a>>8)] = true
			if len(colors) >= 2 {
				break
			}
		}
	}
	if b.Dx() == 0 || len(colors) < 2 {
		t.Fatalf("decoded QR image is blank")
	}
}

func TestStartStatusServerLoopbackGuard(t *testing.T) {
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	for _, bad := range []string{"0.0.0.0:18999", "192.168.1.20:18999", "[::]:18999", ":18999"} {
		err := StartStatusServer(context.Background(), bad, h)
		if err == nil {
			t.Fatalf("StartStatusServer(%q) expected error, got nil", bad)
		}
	}

	// Grab a free ephemeral loopback port and verify StartStatusServer serves & shuts down.
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probe.Addr().String()
	_ = probe.Close()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- StartStatusServer(ctx, addr, h) }()

	var resp *http.Response
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		resp, err = http.Get("http://" + addr + "/")
		if err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		cancel()
		t.Fatalf("could not reach loopback status server: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status over loopback = %d", resp.StatusCode)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("StartStatusServer returned error on shutdown: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("StartStatusServer did not shut down after ctx cancel")
	}

	// Direct "127.0.0.1:0" listen should also start cleanly and stop on cancel.
	ctx2, cancel2 := context.WithCancel(context.Background())
	done2 := make(chan error, 1)
	go func() { done2 <- StartStatusServer(ctx2, "127.0.0.1:0", h) }()
	time.Sleep(50 * time.Millisecond)
	cancel2()
	select {
	case err := <-done2:
		if err != nil {
			t.Fatalf("127.0.0.1:0 server returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("127.0.0.1:0 server did not shut down")
	}
}

func TestReportReadOnlyAndRenderTextNoSecrets(t *testing.T) {
	_, _, dbPath := setupTestStore(t)
	roDB, err := sql.Open("sqlite3", "file:"+dbPath+"?mode=ro&_busy_timeout=2000")
	if err != nil {
		t.Fatalf("sql.Open mode=ro: %v", err)
	}
	defer roDB.Close()

	rep, err := BuildStatusReport(context.Background(), roDB)
	if err != nil {
		t.Fatalf("BuildStatusReport on mode=ro: %v", err)
	}
	if len(rep.InFlight) != 2 || !rep.HasPendingBatch || rep.PendingBatchSeq != 77 || len(rep.RecentLedger) != 1 {
		t.Fatalf("unexpected report contents: inFlight=%d pending=%v/%d ledger=%d", len(rep.InFlight), rep.HasPendingBatch, rep.PendingBatchSeq, len(rep.RecentLedger))
	}

	var buf bytes.Buffer
	RenderStatusText(&buf, rep)
	out := buf.String()
	if strings.Contains(out, "example-super-secret-ak") {
		t.Fatalf("RenderStatusText leaked secret from payload/ack_body: %s", out)
	}
	if !strings.Contains(out, "424242") || !strings.Contains(out, "969696") {
		t.Fatalf("RenderStatusText missing in-flight rows: %s", out)
	}
}

func TestEnqueueCommandConcurrentUniqueAndSafeID(t *testing.T) {
	inboxDir := filepath.Join(t.TempDir(), "inbox")
	const n = 40
	filenames := make([]string, n)
	var wg sync.WaitGroup
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := ""
			if i%2 == 0 {
				id = "../../bad:id"
			}
			fn, err := EnqueueCommand(inboxDir, protocol.InboxCommand{
				ID:       id,
				Type:     protocol.ActionReplayOnce,
				DeviceID: "dev-test-1",
				Seq:      int64(i + 1),
			})
			filenames[i] = fn
			errs[i] = err
		}(i)
	}
	wg.Wait()
	seen := map[string]bool{}
	re := regexp.MustCompile(`^\d{13}-[A-Za-z0-9]+\.json$`)
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Fatalf("EnqueueCommand[%d] err: %v", i, errs[i])
		}
		if seen[filenames[i]] {
			t.Fatalf("duplicate filename: %s", filenames[i])
		}
		seen[filenames[i]] = true
		if !re.MatchString(filenames[i]) {
			t.Fatalf("filename %q violates format", filenames[i])
		}
	}
	entries, err := os.ReadDir(inboxDir)
	if err != nil || len(entries) != n {
		t.Fatalf("expected %d inbox files, got %d (err=%v)", n, len(entries), err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			t.Fatalf("hidden temp leftover: %s", e.Name())
		}
	}
}
