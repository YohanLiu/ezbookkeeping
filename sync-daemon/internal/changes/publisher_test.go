package changes

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// ---------------------------------------------------------------------------
// Fake S3 with full PUT audit log and failure hooks
// ---------------------------------------------------------------------------

type putAttempt struct {
	key  string
	sha  string
	body []byte
	seq  int // monotonic call sequence number
}

type fakeChangeS3 struct {
	mu       sync.Mutex
	objects  map[string][]byte
	attempts []putAttempt
	counter  int

	// beforeWriteErr, if set for a key prefix, fails BEFORE writing to the bucket map.
	beforeWriteErr map[string]error
	// afterWriteHook runs AFTER writing to objects map and BEFORE returning from PutObject.
	// Used both for assertions and for simulating "PUT landed but response lost / crash".
	afterWriteHook func(relKey string, body []byte) error
}

func newFakeChangeS3() *fakeChangeS3 {
	return &fakeChangeS3{
		objects:        make(map[string][]byte),
		beforeWriteErr: make(map[string]error),
	}
}

func (f *fakeChangeS3) PutObject(_ context.Context, relKey string, body []byte, _ string) (string, error) {
	f.mu.Lock()
	f.counter++
	f.attempts = append(f.attempts, putAttempt{
		key:  relKey,
		sha:  sha256HexOf(body),
		body: append([]byte(nil), body...),
		seq:  f.counter,
	})
	f.mu.Unlock()

	for prefix, err := range f.beforeWriteErr {
		if strings.HasPrefix(relKey, prefix) && err != nil {
			return "", err
		}
	}

	f.mu.Lock()
	f.objects[relKey] = append([]byte(nil), body...)
	f.mu.Unlock()

	if err := f.hookForTest(relKey, body); err != nil {
		return "", err
	}
	return "etag-fake", nil
}

func (f *fakeChangeS3) GetObject(_ context.Context, relKey string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.objects[relKey]
	if !ok {
		return nil, s3.ErrNotFound
	}
	return append([]byte(nil), b...), nil
}

func (f *fakeChangeS3) DeleteObject(_ context.Context, relKey string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, relKey)
	return nil
}

func (f *fakeChangeS3) ListObjects(_ context.Context, prefix string, _ string) ([]s3.ObjectInfo, error) {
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

func (f *fakeChangeS3) changePutAttempts() []putAttempt {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]putAttempt, 0)
	for _, a := range f.attempts {
		if strings.HasPrefix(a.key, "changes/") {
			out = append(out, a)
		}
	}
	return out
}

func (f *fakeChangeS3) allPutAttemptsSnapshot() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.attempts)
}

func (f *fakeChangeS3) setAfterWriteHook(h func(string, []byte) error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.afterWriteHook = h
}

// Safe concurrent wrapper around f.afterWriteHook read.
func (f *fakeChangeS3) hookForTest(relKey string, body []byte) error {
	f.mu.Lock()
	h := f.afterWriteHook
	f.mu.Unlock()
	if h != nil {
		return h(relKey, body)
	}
	return nil
}

func sha256HexOf(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

func newChangeStore(t *testing.T) *state.Store {
	t.Helper()
	st, err := state.Open(t.TempDir() + "/state.db")
	if err != nil {
		t.Fatalf("open state.db: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func fixedNow(ms int64) func() time.Time {
	return func() time.Time { return time.UnixMilli(ms) }
}

func makeTxRow(id string, amount int64, deleted bool) snapshot.RowData {
	return snapshot.RowData{
		"transaction_id": id,
		"amount":         amount,
		"deleted":        deleted,
	}
}

func makeAccountRow(id string, balance int64) snapshot.RowData {
	return snapshot.RowData{
		"account_id": id,
		"balance":    balance,
	}
}

func hashesOfSnapshot(snap snapshot.Snapshot) map[string]string {
	out := make(map[string]string)
	for table, rows := range snap {
		for id, row := range rows {
			out[snapshot.RowKey(table, id)] = snapshot.RowHash(row)
		}
	}
	return out
}

// simulateMobileApply applies a changes envelope's rows onto a local table->id->RowData map
// the way the mobile client does (upsert writes data, delete removes key).
func simulateMobileApply(t *testing.T, local map[string]map[string]snapshot.RowData, envelopeBytes []byte) {
	t.Helper()
	var env protocol.ChangeEnvelope
	if err := json.Unmarshal(envelopeBytes, &env); err != nil {
		t.Fatalf("unmarshal change envelope: %v", err)
	}
	for _, r := range env.Rows {
		if local[r.Table] == nil {
			local[r.Table] = make(map[string]snapshot.RowData)
		}
		switch r.Op {
		case protocol.OpUpsert:
			copyData := snapshot.RowData{}
			for k, v := range r.Data {
				copyData[k] = v
			}
			local[r.Table][r.RecordID] = copyData
		case protocol.OpDelete:
			delete(local[r.Table], r.RecordID)
		default:
			t.Fatalf("unexpected op %q in change row", r.Op)
		}
	}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

func TestBuildChangeRows_MapsUpsertDeleteAndTagsDeterministically(t *testing.T) {
	snap := snapshot.Snapshot{
		"account": {
			"1":  makeAccountRow("1", 100),  // unchanged -> omitted
			"20": makeAccountRow("20", 500), // new -> upsert without tag
		},
		"transaction": {
			"101": makeTxRow("101", 222, false), // modified + replay tag
			"102": makeTxRow("102", 333, false), // new + hold tag
			"103": makeTxRow("103", 444, true),  // soft-deleted flip -> upsert (no tag)
		},
	}
	prevSnap := snapshot.Snapshot{
		"account": {
			"1": makeAccountRow("1", 100),
			"3": makeAccountRow("3", 300), // hard deleted -> delete row
		},
		"transaction": {
			"101": makeTxRow("101", 111, false),
			"103": makeTxRow("103", 444, false), // deleted false -> true flip
		},
	}
	prevHashes := hashesOfSnapshot(prevSnap)
	origPrevLen := len(prevHashes)

	tags := map[string]protocol.RowTag{
		snapshot.RowKey("transaction", "101"): {Origin: protocol.OriginReplay, ReplayRef: "dev1:7"},
		snapshot.RowKey("transaction", "102"): {Origin: protocol.OriginHold, ReplayRef: "hold:dev1:8"},
		// Explicit tag on an account row to prove tags apply per-row identity; account "20"
		// itself is NOT in tags below, so verify separately without tag:
	}

	rows, deltas := BuildChangeRows(snap, prevHashes, tags)
	if len(rows) != 5 || len(deltas) != 5 {
		t.Fatalf("expected 5 change rows & deltas, got %d / %d (%+v)", len(rows), len(deltas), rows)
	}

	// Deterministic ordering by (Table, RecordID).
	var lastTable, lastID string
	for i, r := range rows {
		if i > 0 && (r.Table < lastTable || (r.Table == lastTable && r.RecordID < lastID)) {
			t.Fatalf("change rows not sorted: (%s,%s) after (%s,%s)", r.Table, r.RecordID, lastTable, lastID)
		}
		lastTable, lastID = r.Table, r.RecordID
	}

	byKey := make(map[string]protocol.ChangeRow)
	deltaByKey := make(map[string]state.HashDelta)
	for i := range rows {
		k := snapshot.RowKey(rows[i].Table, rows[i].RecordID)
		byKey[k] = rows[i]
		deltaByKey[k] = deltas[i]
	}

	// Modified tx 101: upsert with data + replay tag + non-empty hash delta.
	r101 := byKey[snapshot.RowKey("transaction", "101")]
	if r101.Op != protocol.OpUpsert || r101.Data["amount"] != int64(222) && r101.Data["amount"] != float64(222) && r101.Data["amount"] != 222 {
		t.Fatalf("tx 101 row mismatch: %+v", r101)
	}
	if r101.Origin != protocol.OriginReplay || r101.ReplayRef != "dev1:7" {
		t.Fatalf("tx 101 tag mismatch: %+v", r101)
	}
	if deltaByKey[snapshot.RowKey("transaction", "101")].Hash != snapshot.RowHash(snap["transaction"]["101"]) {
		t.Fatal("upsert delta Hash must equal RowHash(Data)")
	}

	// New tx 102: hold tag, and account 20 must have NO origin/replayRef even when tags map non-empty.
	if r102 := byKey[snapshot.RowKey("transaction", "102")]; r102.Origin != protocol.OriginHold || r102.ReplayRef != "hold:dev1:8" {
		t.Fatalf("tx 102 hold tag mismatch: %+v", r102)
	}
	acc20 := byKey[snapshot.RowKey("account", "20")]
	if acc20.Origin != "" || acc20.ReplayRef != "" {
		t.Fatalf("untagged account row must have empty Origin/ReplayRef: %+v", acc20)
	}
	accJSON, _ := json.Marshal(acc20)
	if strings.Contains(string(accJSON), `"origin"`) || strings.Contains(string(accJSON), `"replayRef"`) {
		t.Fatalf("untagged account JSON must omit origin/replayRef: %s", accJSON)
	}

	// Soft-deleted flip tx 103: upsert with deleted=true.
	if r103 := byKey[snapshot.RowKey("transaction", "103")]; r103.Op != protocol.OpUpsert || r103.Data["deleted"] != true {
		t.Fatalf("soft delete flip should be upsert with deleted=true: %+v", r103)
	}

	// Hard-deleted account 3: op=delete, Data omitted in JSON, delta Hash == "".
	delAcc := byKey[snapshot.RowKey("account", "3")]
	if delAcc.Op != protocol.OpDelete {
		t.Fatalf("account 3 should be delete op, got %+v", delAcc)
	}
	delJSON, _ := json.Marshal(delAcc)
	if strings.Contains(string(delJSON), `"data"`) {
		t.Fatalf("delete row JSON must omit data: %s", delJSON)
	}
	if deltaByKey[snapshot.RowKey("account", "3")].Hash != "" {
		t.Fatal("delete delta Hash must be empty string")
	}

	// Purity: prevHashes untouched.
	if len(prevHashes) != origPrevLen {
		t.Fatal("prevHashes mutated")
	}
}

func TestPublishChanges_EmptyDiffDoesNotPublishOrPut(t *testing.T) {
	ctx := context.Background()
	st := newChangeStore(t)
	fS3 := newFakeChangeS3()
	deps := PublisherDeps{Store: st, S3: fS3, Epoch: 2, Now: fixedNow(1750000000000)}

	// Empty store & empty snapshot.
	pub, seq, err := PublishChanges(ctx, deps, snapshot.Snapshot{}, nil)
	if err != nil || pub || seq != 0 {
		t.Fatalf("empty initial snapshot: pub=%v seq=%d err=%v", pub, seq, err)
	}
	if len(fS3.allPutAttemptsSnapshotList()) != 0 {
		t.Fatal("zero S3 PUTs expected on empty initial diff")
	}

	// Publish initial snapshot, then publish identical snapshot again (with new tags).
	snap := snapshot.Snapshot{"transaction": {"1": makeTxRow("1", 100, false)}}
	pub1, seq1, err := PublishChanges(ctx, deps, snap, nil)
	if err != nil || !pub1 || seq1 != 1 {
		t.Fatalf("first publish failed: pub=%v seq=%d err=%v", pub1, seq1, err)
	}
	attemptsBefore := fS3.allPutAttemptsSnapshot()
	issuedBefore, pubSeqBefore, keyBefore, _ := st.GetBatchCursors(ctx)

	tagsLater := map[string]protocol.RowTag{
		snapshot.RowKey("transaction", "1"): {Origin: protocol.OriginReplay, ReplayRef: "dev1:1"},
	}
	pub2, seq2, err := PublishChanges(ctx, deps, snap, tagsLater)
	if err != nil || pub2 || seq2 != 0 {
		t.Fatalf("identical snapshot must not publish: pub=%v seq=%d err=%v", pub2, seq2, err)
	}
	if fS3.allPutAttemptsSnapshot() != attemptsBefore {
		t.Fatal("no new S3 PUT expected when diff is empty")
	}
	pb, _ := st.GetPendingBatch(ctx)
	if pb != nil {
		t.Fatal("pending_batch must be empty after empty diff")
	}
	issuedAfter, pubSeqAfter, keyAfter, _ := st.GetBatchCursors(ctx)
	if issuedAfter != issuedBefore || pubSeqAfter != pubSeqBefore || keyAfter != keyBefore {
		t.Fatalf("cursors changed on empty diff: before=(%d,%d,%s) after=(%d,%d,%s)", issuedBefore, pubSeqBefore, keyBefore, issuedAfter, pubSeqAfter, keyAfter)
	}
}

// allPutAttemptsSnapshotList returns a copy of all attempts.
func (f *fakeChangeS3) allPutAttemptsSnapshotList() []putAttempt {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]putAttempt(nil), f.attempts...)
}

func TestPublishChanges_PersistsPendingBatchBeforePutAndCommitsAfter(t *testing.T) {
	ctx := context.Background()
	st := newChangeStore(t)
	fS3 := newFakeChangeS3()
	snap := snapshot.Snapshot{"transaction": {"10": makeTxRow("10", 555, false)}}

	hookCalled := false
	fS3.setAfterWriteHook(func(relKey string, body []byte) error {
		if !strings.HasPrefix(relKey, "changes/") {
			return nil
		}
		hookCalled = true
		// Inside PutObject execution: pending_batch row MUST already exist locally.
		pb, err := st.GetPendingBatch(ctx)
		if err != nil || pb == nil {
			t.Fatalf("expected pending_batch committed before S3 PUT, got pb=%v err=%v", pb, err)
		}
		if pb.ObjectKey != relKey || !bytes.Equal(pb.EnvelopeBytes, body) || pb.BatchSeq != 1 {
			t.Fatalf("pending_batch content mismatch inside hook: %+v", pb)
		}
		// Fingerprint NOT updated yet at PUT time.
		hashes, _ := st.LoadAllRowHashes(ctx)
		if _, exists := hashes[snapshot.RowKey("transaction", "10")]; exists {
			t.Fatal("snapshot_row_hash must NOT be updated before PUT succeeds")
		}
		issued, published, _, _ := st.GetBatchCursors(ctx)
		if issued != 1 || published != 0 {
			t.Fatalf("expected issued=1 published=0 inside PUT, got issued=%d published=%d", issued, published)
		}
		return nil
	})

	deps := PublisherDeps{Store: st, S3: fS3, Epoch: 5, Now: fixedNow(1750000000123)}
	pub, seq, err := PublishChanges(ctx, deps, snap, nil)
	if err != nil || !pub || seq != 1 {
		t.Fatalf("PublishChanges: pub=%v seq=%d err=%v", pub, seq, err)
	}
	if !hookCalled {
		t.Fatal("expected afterWriteHook to have run during changes PUT")
	}
	fS3.setAfterWriteHook(nil)

	pb, _ := st.GetPendingBatch(ctx)
	if pb != nil {
		t.Fatal("pending_batch must be cleared after successful commit")
	}
	hashes, _ := st.LoadAllRowHashes(ctx)
	wantHash := snapshot.RowHash(snap["transaction"]["10"])
	if hashes[snapshot.RowKey("transaction", "10")] != wantHash {
		t.Fatalf("snapshot_row_hash not updated after commit: %v", hashes)
	}
	issued, published, lastKey, _ := st.GetBatchCursors(ctx)
	if issued != 1 || published != 1 || !strings.HasPrefix(lastKey, "changes/000000000001-") {
		t.Fatalf("published cursors mismatch: issued=%d published=%d lastKey=%s", issued, published, lastKey)
	}

	// Envelope structure check: v=1, epoch=5, batchSeq=1.
	obj := fS3.objects[lastKey]
	var env protocol.ChangeEnvelope
	if err := json.Unmarshal(obj, &env); err != nil || env.V != protocol.ProtocolV || env.Epoch != 5 || env.BatchSeq != 1 || len(env.Rows) != 1 {
		t.Fatalf("unexpected ChangeEnvelope: %+v err=%v", env, err)
	}
	// daemon_state.json best-effort PUT failure only warns; batch still succeeds.
	fS3.mu.Lock()
	fS3.beforeWriteErr[s3.DaemonStateKey()] = errors.New("daemon_state 500")
	fS3.mu.Unlock()
	snap2 := snapshot.Snapshot{"transaction": {"10": makeTxRow("10", 777, false)}}
	pub2, seq2, err := PublishChanges(ctx, deps, snap2, nil)
	if err != nil || !pub2 || seq2 != 2 {
		t.Fatalf("daemon_state failure must not fail PublishChanges: pub=%v seq=%d err=%v", pub2, seq2, err)
	}
	hashes2, _ := st.LoadAllRowHashes(ctx)
	if hashes2[snapshot.RowKey("transaction", "10")] != snapshot.RowHash(snap2["transaction"]["10"]) {
		t.Fatal("second publish fingerprint not updated")
	}
}

func TestPublishChanges_AToBToACrashWindowAndFrozenFlush(t *testing.T) {
	ctx := context.Background()
	st := newChangeStore(t)
	fS3 := newFakeChangeS3()
	deps := PublisherDeps{Store: st, S3: fS3, Epoch: 1, Now: fixedNow(1750000001000)}

	// Initial published state: r = A, batchSeq = 1 (S_0).
	snapA := snapshot.Snapshot{"transaction": {"1": makeTxRow("1", 100, false)}} // A value amount=100
	if pub, seq, err := PublishChanges(ctx, deps, snapA, nil); err != nil || !pub || seq != 1 {
		t.Fatalf("seed batch 1 failed: pub=%v seq=%d err=%v", pub, seq, err)
	}
	hashA := snapshot.RowHash(snapA["transaction"]["1"])
	k := int64(2)

	// 1) Change source to B; PublishChanges k: PUT lands in bucket, but response returns error.
	snapB := snapshot.Snapshot{"transaction": {"1": makeTxRow("1", 200, false)}} // B value amount=200
	tagsB := map[string]protocol.RowTag{
		snapshot.RowKey("transaction", "1"): {Origin: protocol.OriginReplay, ReplayRef: "dev1:55"},
	}
	attemptsBeforeK := fS3.allPutAttemptsSnapshot()
	fS3.setAfterWriteHook(func(relKey string, _ []byte) error {
		if strings.HasPrefix(relKey, "changes/") {
			// Simulate lost response / crash AFTER bucket write.
			return errors.New("simulated response lost after S3 PUT committed")
		}
		return nil
	})

	pubK, seqK, errK := PublishChanges(ctx, deps, snapB, tagsB)
	if errK == nil || pubK || seqK != k {
		t.Fatalf("expected failed response on batch %d, got pub=%v seq=%d err=%v", k, pubK, seqK, errK)
	}
	pb, _ := st.GetPendingBatch(ctx)
	if pb == nil || pb.BatchSeq != k {
		t.Fatalf("expected pending_batch batch_seq=%d still present, got %+v", k, pb)
	}
	hashes, _ := st.LoadAllRowHashes(ctx)
	if hashes[snapshot.RowKey("transaction", "1")] != hashA {
		t.Fatal("snapshot_row_hash must STILL be A after failed publish response")
	}
	issued, publishedCursor, _, _ := st.GetBatchCursors(ctx)
	if issued != k || publishedCursor != 1 {
		t.Fatalf("expected issued=%d published=1 after crash, got %d/%d", k, issued, publishedCursor)
	}
	// Bucket already holds attempt bytes for batch k.
	attemptsAfterK := fS3.allPutAttemptsSnapshot()
	if attemptsAfterK != attemptsBeforeK+1 {
		t.Fatalf("expected exactly 1 changes PUT attempt for failed publish (got delta %d)", attemptsAfterK-attemptsBeforeK)
	}
	firstKAttempts := fS3.changePutAttempts()
	firstKBytes := append([]byte(nil), firstKAttempts[len(firstKAttempts)-1].body...)

	// Clear the PUT error hook.
	fS3.setAfterWriteHook(nil)

	// 2) Source reverts B->A and caller tries PublishChanges directly -> ErrPendingBatchNotFlushed.
	putCountBeforeBlocked := fS3.allPutAttemptsSnapshot()
	snapBackA := snapshot.Snapshot{"transaction": {"1": makeTxRow("1", 100, false)}}
	pubBlocked, seqBlocked, errBlocked := PublishChanges(ctx, deps, snapBackA, map[string]protocol.RowTag{
		snapshot.RowKey("transaction", "1"): {Origin: protocol.OriginHold, ReplayRef: "hold:dev1:99"},
	})
	if !errors.Is(errBlocked, ErrPendingBatchNotFlushed) || pubBlocked || seqBlocked != 0 {
		t.Fatalf("expected ErrPendingBatchNotFlushed, got pub=%v seq=%d err=%v", pubBlocked, seqBlocked, errBlocked)
	}
	if fS3.allPutAttemptsSnapshot() != putCountBeforeBlocked {
		t.Fatal("blocked PublishChanges must perform ZERO S3 PUTs")
	}
	if issuedAfter, _, _, _ := st.GetBatchCursors(ctx); issuedAfter != k {
		t.Fatalf("last_issued_batch_seq must stay %d when blocked, got %d", k, issuedAfter)
	}

	// Also test FlushPendingBatch failing PUT (pre-write error) keeps pending_batch & hashes.
	fS3.mu.Lock()
	fS3.beforeWriteErr["changes/"] = errors.New("network down")
	fS3.mu.Unlock()
	flushedFalse, fErr := FlushPendingBatch(ctx, deps)
	if fErr == nil || flushedFalse {
		t.Fatalf("expected FlushPendingBatch error when PUT fails, got flushed=%v err=%v", flushedFalse, fErr)
	}
	if pbStill, _ := st.GetPendingBatch(ctx); pbStill == nil {
		t.Fatal("pending_batch must survive failed flush PUT")
	}
	if hashesStill, _ := st.LoadAllRowHashes(ctx); hashesStill[snapshot.RowKey("transaction", "1")] != hashA {
		t.Fatal("hashes must not change on failed flush")
	}
	fS3.mu.Lock()
	delete(fS3.beforeWriteErr, "changes/")
	fS3.mu.Unlock()

	// 3) FlushPendingBatch re-PUTs EXACT same key and bytes, then commits B fingerprint.
	flushed, fErr := FlushPendingBatch(ctx, deps)
	if fErr != nil || !flushed {
		t.Fatalf("FlushPendingBatch failed: flushed=%v err=%v", flushed, fErr)
	}
	allKAttempts := fS3.changePutAttempts()
	flushAttempt := allKAttempts[len(allKAttempts)-1]
	if flushAttempt.key != firstKAttempts[len(firstKAttempts)-1].key {
		t.Fatalf("flush PUT key %s != original PUT key %s", flushAttempt.key, firstKAttempts[len(firstKAttempts)-1].key)
	}
	if !bytes.Equal(flushAttempt.body, firstKBytes) {
		t.Fatal("flush PUT bytes are NOT byte-identical to original batch k envelope")
	}
	pbAfterFlush, _ := st.GetPendingBatch(ctx)
	if pbAfterFlush != nil {
		t.Fatal("pending_batch must be cleared after successful flush")
	}
	hashesAfterFlush, _ := st.LoadAllRowHashes(ctx)
	hashB := snapshot.RowHash(snapB["transaction"]["1"])
	if hashesAfterFlush[snapshot.RowKey("transaction", "1")] != hashB {
		t.Fatalf("snapshot_row_hash must advance to B after flushing k (got %s want %s)", hashesAfterFlush[snapshot.RowKey("transaction", "1")], hashB)
	}

	// Flush again with nothing pending -> (false, nil).
	flushedAgain, errAgain := FlushPendingBatch(ctx, deps)
	if errAgain != nil || flushedAgain {
		t.Fatalf("expected (false, nil) on second flush, got (%v, %v)", flushedAgain, errAgain)
	}

	// 4) Now publish r=A again with fresh tags -> batch k+1 = 3 containing r=A.
	tagsA := map[string]protocol.RowTag{
		snapshot.RowKey("transaction", "1"): {Origin: protocol.OriginReplay, ReplayRef: "dev1:56"},
	}
	pubK1, seqK1, errK1 := PublishChanges(ctx, deps, snapBackA, tagsA)
	if errK1 != nil || !pubK1 || seqK1 != k+1 {
		t.Fatalf("expected batch k+1 publish, got pub=%v seq=%d err=%v", pubK1, seqK1, errK1)
	}
	attempts := fS3.changePutAttempts()
	envK1 := attempts[len(attempts)-1].body

	// Simulate mobile applying batch k (B) then batch k+1 (A): final value must be A.
	mobile := map[string]map[string]snapshot.RowData{
		"transaction": {"1": makeTxRow("1", 100, false)},
	}
	simulateMobileApply(t, mobile, firstKBytes)
	if got := mobile["transaction"]["1"]["amount"]; fmt.Sprint(got) != "200" {
		t.Fatalf("after applying batch k mobile amount should be B=200, got %v", got)
	}
	simulateMobileApply(t, mobile, flushAttempt.body)
	simulateMobileApply(t, mobile, envK1)
	if got := mobile["transaction"]["1"]["amount"]; fmt.Sprint(got) != "100" {
		t.Fatalf("after applying batch k+1 mobile amount must return to A=100, got %v", got)
	}

	// Verify envelope k+1 row data holds A and its own tag.
	var envK1Decoded protocol.ChangeEnvelope
	if err := json.Unmarshal(envK1, &envK1Decoded); err != nil {
		t.Fatalf("unmarshal env k+1: %v", err)
	}
	foundA := false
	for _, r := range envK1Decoded.Rows {
		if r.Table == "transaction" && r.RecordID == "1" && r.Op == protocol.OpUpsert {
			foundA = true
			if fmt.Sprint(r.Data["amount"]) != "100" || r.Origin != protocol.OriginReplay || r.ReplayRef != "dev1:56" {
				t.Fatalf("batch k+1 row mismatch: %+v", r)
			}
		}
	}
	if !foundA {
		t.Fatalf("batch k+1 must contain transaction 1 upsert row, rows=%+v", envK1Decoded.Rows)
	}
}

func TestPublishChanges_FrozenOriginTagInPendingBytesSurvivesConfirmChange(t *testing.T) {
	ctx := context.Background()
	st := newChangeStore(t)
	fS3 := newFakeChangeS3()
	deps := PublisherDeps{Store: st, S3: fS3, Epoch: 4, Now: fixedNow(1750000002000)}

	snap := snapshot.Snapshot{"transaction": {"77": makeTxRow("77", 321, false)}}
	tags := map[string]protocol.RowTag{
		snapshot.RowKey("transaction", "77"): {Origin: protocol.OriginReplay, ReplayRef: "dev1:77"},
	}

	// Pre-write network failure: batch never reaches bucket on first attempt.
	fS3.mu.Lock()
	fS3.beforeWriteErr["changes/"] = errors.New("dial tcp timeout")
	fS3.mu.Unlock()

	pub, _, err := PublishChanges(ctx, deps, snap, tags)
	if err == nil || pub {
		t.Fatalf("expected pre-write failure, got pub=%v err=%v", pub, err)
	}
	pb, _ := st.GetPendingBatch(ctx)
	if pb == nil {
		t.Fatal("expected pending_batch after pre-write failure")
	}
	originalBytes := append([]byte(nil), pb.EnvelopeBytes...)
	if !strings.Contains(string(originalBytes), `"origin":"replay"`) || !strings.Contains(string(originalBytes), `"replayRef":"dev1:77"`) {
		t.Fatalf("expected origin/replayRef frozen inside pending bytes: %s", originalBytes)
	}

	// Simulate ledger confirmed=true -> future tag computation yields empty tags.
	fS3.mu.Lock()
	delete(fS3.beforeWriteErr, "changes/")
	fS3.mu.Unlock()

	flushed, err := FlushPendingBatch(ctx, deps)
	if err != nil || !flushed {
		t.Fatalf("flush failed: flushed=%v err=%v", flushed, err)
	}
	gotBucketBytes := fS3.objects[pb.ObjectKey]
	if !bytes.Equal(gotBucketBytes, originalBytes) {
		t.Fatalf("flushed bucket bytes differ from original frozen envelope bytes")
	}
	// Also verify PublishChanges with different tags on unchanged data produces no diff.
	pubSame, _, err := PublishChanges(ctx, deps, snap, map[string]protocol.RowTag{})
	if err != nil || pubSame {
		t.Fatalf("same data with changed tags must not emit new batch: pub=%v err=%v", pubSame, err)
	}
}

func TestChangesKeyPrefixAndSelfCheck(t *testing.T) {
	ts := int64(1750000000123)
	k9 := s3.ChangesKey(9, ts)
	k10 := s3.ChangesKey(10, ts)
	if !strings.HasPrefix(k9, "changes/000000000009-") || !strings.HasPrefix(k10, "changes/000000000010-") {
		t.Fatalf("unexpected 12-digit prefixes: %s, %s", k9, k10)
	}
	if err := c10selfCheckChangesKey(k9, 9); err != nil {
		t.Fatalf("valid key 9 rejected: %v", err)
	}
	if err := c10selfCheckChangesKey(k10, 10); err != nil {
		t.Fatalf("valid key 10 rejected: %v", err)
	}

	badCases := []struct {
		key string
		seq int64
	}{
		{s3.ChangesKey(10, ts), 9},                                 // prefix 10 != expected 9
		{s3.ChangesKey(9, ts), 10},                                 // prefix 9 != expected 10
		{"changes/9-1750000000123.json", 9},                        // not 12 digits
		{"ebk-sync/v1/changes/000000000009-1750000000123.json", 9}, // rootPrefix leaked into relative key
		{"000000000009-1750000000123.json", 9},                     // missing changes/ prefix
		{"changes/000000000009-17500000001.json", 9},               // ts not 13 digits
		{"changes/000000000009-1750000000123", 9},                  // missing .json
		{"changes/000000000000-1750000000123.json", 0},             // zero batchSeq
		{"changes/000000000009-1750000000123.json", -1},            // negative expected batchSeq
	}
	for _, bc := range badCases {
		if err := c10selfCheckChangesKey(bc.key, bc.seq); err == nil {
			t.Errorf("expected self-check failure for key=%q expectedSeq=%d", bc.key, bc.seq)
		}
	}
}
