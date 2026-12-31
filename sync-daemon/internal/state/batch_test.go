package state

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func c04OpenStore(t *testing.T) *Store {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open state.db: %v", err)
	}
	t.Cleanup(func() {
		_ = st.Close()
	})
	return st
}

func c04Ctx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func c04ScalarInt64(t *testing.T, ctx context.Context, st *Store, query string, args ...any) int64 {
	t.Helper()
	var v int64
	if err := st.DB().QueryRowContext(ctx, query, args...).Scan(&v); err != nil {
		t.Fatalf("query %q: %v", query, err)
	}
	return v
}

func TestBatchCreatePendingBatchVisibilityAndNoOverwrite(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	// Fresh store: no pending batch, non-nil empty hashes, zero cursors.
	got, err := st.GetPendingBatch(ctx)
	if err != nil || got != nil {
		t.Fatalf("fresh GetPendingBatch = (%v, %v), want (nil, nil)", got, err)
	}
	hashes, err := st.LoadAllRowHashes(ctx)
	if err != nil {
		t.Fatalf("LoadAllRowHashes: %v", err)
	}
	if hashes == nil || len(hashes) != 0 {
		t.Fatalf("fresh LoadAllRowHashes = %#v, want non-nil empty map", hashes)
	}
	issued, published, lastKey, err := st.GetBatchCursors(ctx)
	if err != nil || issued != 0 || published != 0 || lastKey != "" {
		t.Fatalf("fresh GetBatchCursors = (%d, %d, %q, %v)", issued, published, lastKey, err)
	}

	// Pre-seed published cursor so we can verify Create only bumps issued.
	if err := st.SetMetaInt(ctx, "last_published_batch_seq", 2); err != nil {
		t.Fatalf("SetMetaInt: %v", err)
	}
	if err := st.SetMeta(ctx, "last_changes_key", "changes/old.json"); err != nil {
		t.Fatalf("SetMeta: %v", err)
	}

	pb := PendingBatch{
		BatchSeq:      5,
		ObjectKey:     "changes/5.json",
		EnvelopeBytes: []byte{0x00, 0x01, 0xff, 0x7f, 0x00, 'a'},
		HashDeltas: []HashDelta{
			{Table: "transaction", RecordID: "1", Hash: "h-tx-1"},
			{Table: "account", RecordID: "9", Hash: ""}, // delete delta
		},
		CreatedAt: 1700000005,
	}
	if err := st.CreatePendingBatchTx(ctx, pb); err != nil {
		t.Fatalf("first CreatePendingBatchTx: %v", err)
	}

	got, err = st.GetPendingBatch(ctx)
	if err != nil || got == nil {
		t.Fatalf("GetPendingBatch after create = (%v, %v)", got, err)
	}
	if got.BatchSeq != 5 || got.ObjectKey != pb.ObjectKey || got.CreatedAt != pb.CreatedAt {
		t.Fatalf("pending batch scalars mismatch: got %+v, want %+v", got, pb)
	}
	if !bytes.Equal(got.EnvelopeBytes, pb.EnvelopeBytes) {
		t.Fatalf("EnvelopeBytes mismatch: got %v, want %v", got.EnvelopeBytes, pb.EnvelopeBytes)
	}
	if !reflect.DeepEqual(got.HashDeltas, pb.HashDeltas) {
		t.Fatalf("HashDeltas mismatch: got %+v, want %+v", got.HashDeltas, pb.HashDeltas)
	}

	// Verify hash_delta_json uses camelCase recordId key and non-null array.
	var rawDeltaJSON string
	if err := st.DB().QueryRowContext(ctx, `SELECT hash_delta_json FROM pending_batch WHERE id = 1`).Scan(&rawDeltaJSON); err != nil {
		t.Fatalf("select hash_delta_json: %v", err)
	}
	if !json.Valid([]byte(rawDeltaJSON)) || !strings.Contains(rawDeltaJSON, `"recordId":"1"`) {
		t.Fatalf("hash_delta_json not expected JSON with recordId: %s", rawDeltaJSON)
	}

	// issued = 5, published unchanged (2), last_changes_key unchanged.
	issued, published, lastKey, err = st.GetBatchCursors(ctx)
	if err != nil {
		t.Fatalf("GetBatchCursors: %v", err)
	}
	if issued != 5 || published != 2 || lastKey != "changes/old.json" {
		t.Fatalf("after create cursors = (%d, %d, %q), want (5, 2, changes/old.json)", issued, published, lastKey)
	}

	// snapshot_row_hash must NOT be touched on create.
	hashes, err = st.LoadAllRowHashes(ctx)
	if err != nil || len(hashes) != 0 {
		t.Fatalf("after create LoadAllRowHashes = (%#v, %v), want unchanged empty", hashes, err)
	}
	if n := c04ScalarInt64(t, ctx, st, `SELECT COUNT(*) FROM snapshot_row_hash`); n != 0 {
		t.Fatalf("snapshot_row_hash count = %d, want 0", n)
	}

	// Immediate second CreatePendingBatchTx must fail with ErrPendingBatchExists
	// and leave original batch bytes, seq, issued cursor untouched.
	pb2 := PendingBatch{
		BatchSeq:      6,
		ObjectKey:     "changes/6.json",
		EnvelopeBytes: []byte("different-envelope-6"),
		HashDeltas:    []HashDelta{{Table: "transaction", RecordID: "99", Hash: "other"}},
	}
	err = st.CreatePendingBatchTx(ctx, pb2)
	if !errors.Is(err, ErrPendingBatchExists) {
		t.Fatalf("second CreatePendingBatchTx err = %v, want ErrPendingBatchExists", err)
	}

	gotAfter, err := st.GetPendingBatch(ctx)
	if err != nil || gotAfter == nil {
		t.Fatalf("GetPendingBatch after rejected second create: (%v, %v)", gotAfter, err)
	}
	if gotAfter.BatchSeq != 5 || !bytes.Equal(gotAfter.EnvelopeBytes, pb.EnvelopeBytes) ||
		gotAfter.ObjectKey != pb.ObjectKey || gotAfter.CreatedAt != pb.CreatedAt ||
		!reflect.DeepEqual(gotAfter.HashDeltas, pb.HashDeltas) {
		t.Fatalf("original pending batch was modified: got %+v, want %+v", gotAfter, pb)
	}
	issued, published, lastKey, err = st.GetBatchCursors(ctx)
	if err != nil || issued != 5 || published != 2 || lastKey != "changes/old.json" {
		t.Fatalf("cursors after rejected create = (%d, %d, %q, %v), want unchanged (5, 2, ...)", issued, published, lastKey, err)
	}
}

func TestBatchCreatePendingBatchNilDefaults(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	before := time.Now().Unix()
	pb := PendingBatch{
		BatchSeq:  7,
		ObjectKey: "changes/7.json",
		// EnvelopeBytes nil, HashDeltas nil, CreatedAt 0 -> defaults.
	}
	if err := st.CreatePendingBatchTx(ctx, pb); err != nil {
		t.Fatalf("CreatePendingBatchTx nil fields: %v", err)
	}
	after := time.Now().Unix()

	got, err := st.GetPendingBatch(ctx)
	if err != nil || got == nil {
		t.Fatalf("GetPendingBatch: (%v, %v)", got, err)
	}
	if got.HashDeltas == nil || len(got.HashDeltas) != 0 {
		t.Fatalf("HashDeltas = %#v, want non-nil empty slice", got.HashDeltas)
	}
	if got.EnvelopeBytes == nil || len(got.EnvelopeBytes) != 0 {
		t.Fatalf("EnvelopeBytes = %#v, want non-nil empty slice", got.EnvelopeBytes)
	}
	if got.CreatedAt < before || got.CreatedAt > after {
		t.Fatalf("default CreatedAt = %d, want in [%d, %d]", got.CreatedAt, before, after)
	}

	var rawDeltaJSON string
	if err := st.DB().QueryRowContext(ctx, `SELECT hash_delta_json FROM pending_batch WHERE id = 1`).Scan(&rawDeltaJSON); err != nil {
		t.Fatalf("select hash_delta_json: %v", err)
	}
	if rawDeltaJSON != "[]" {
		t.Fatalf("hash_delta_json = %q, want %q (never null)", rawDeltaJSON, "[]")
	}

	// Committing a batch with nil/empty deltas also works and advances cursors.
	applied, err := st.CommitPendingBatchPublishedTx(ctx, 7)
	if err != nil || !applied {
		t.Fatalf("CommitPendingBatchPublishedTx = (%v, %v), want (true, nil)", applied, err)
	}
	issued, published, lastKey, err := st.GetBatchCursors(ctx)
	if err != nil || issued != 7 || published != 7 || lastKey != "changes/7.json" {
		t.Fatalf("cursors after empty-delta commit = (%d, %d, %q, %v)", issued, published, lastKey, err)
	}
}

func TestBatchCommitPendingBatchPublishedLifecycle(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	// Seed pre-existing snapshot_row_hash rows.
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO snapshot_row_hash (table_name, record_id, row_hash) VALUES
		 ('transaction', '1', 'oldhash'),
		 ('account', '9', 'gonehash'),
		 ('account', '123', 'keephash')`); err != nil {
		t.Fatalf("seed snapshot_row_hash: %v", err)
	}
	beforeHashes, err := st.LoadAllRowHashes(ctx)
	if err != nil {
		t.Fatalf("LoadAllRowHashes before: %v", err)
	}

	pb := PendingBatch{
		BatchSeq:      5,
		ObjectKey:     "changes/5.json",
		EnvelopeBytes: []byte(`{"v":1,"batchSeq":5}`),
		HashDeltas: []HashDelta{
			{Table: "transaction", RecordID: "1", Hash: "newhash"},   // upsert existing
			{Table: "transaction", RecordID: "2", Hash: "hash2"},     // insert new
			{Table: "transaction", RecordID: "123", Hash: "hash123"}, // key with \x00 separator
			{Table: "account", RecordID: "9", Hash: ""},              // delete existing
			{Table: "account", RecordID: "404", Hash: ""},            // delete absent (no-op)
		},
		CreatedAt: 1700000100,
	}
	if err := st.CreatePendingBatchTx(ctx, pb); err != nil {
		t.Fatalf("CreatePendingBatchTx: %v", err)
	}

	// 1. Wrong expectedBatchSeq -> error, rollback, nothing changed.
	applied, err := st.CommitPendingBatchPublishedTx(ctx, 99)
	if applied || err == nil {
		t.Fatalf("wrong-seq commit = (%v, %v), want (false, non-nil err)", applied, err)
	}
	if !errors.Is(err, ErrPendingBatchSeqMismatch) {
		t.Fatalf("wrong-seq commit err = %v, want errors.Is ErrPendingBatchSeqMismatch", err)
	}

	stillPending, err := st.GetPendingBatch(ctx)
	if err != nil || stillPending == nil {
		t.Fatalf("pending_batch should still exist after failed commit: (%v, %v)", stillPending, err)
	}
	if stillPending.BatchSeq != 5 || !bytes.Equal(stillPending.EnvelopeBytes, pb.EnvelopeBytes) {
		t.Fatalf("pending_batch changed after failed commit: %+v", stillPending)
	}
	hashesAfterFail, err := st.LoadAllRowHashes(ctx)
	if err != nil || !reflect.DeepEqual(hashesAfterFail, beforeHashes) {
		t.Fatalf("snapshot_row_hash changed after failed commit: %#v vs %#v (err=%v)", hashesAfterFail, beforeHashes, err)
	}
	issued, published, lastKey, err := st.GetBatchCursors(ctx)
	if err != nil || issued != 5 || published != 0 || lastKey != "" {
		t.Fatalf("cursors changed after failed commit: (%d, %d, %q, %v)", issued, published, lastKey, err)
	}

	// 2. Correct expectedBatchSeq -> applied=true, hashes applied, meta updated, row deleted.
	applied, err = st.CommitPendingBatchPublishedTx(ctx, 5)
	if err != nil || !applied {
		t.Fatalf("correct-seq commit = (%v, %v), want (true, nil)", applied, err)
	}

	hashes, err := st.LoadAllRowHashes(ctx)
	if err != nil {
		t.Fatalf("LoadAllRowHashes after commit: %v", err)
	}
	wantHashes := map[string]string{
		"transaction\x001":   "newhash",
		"transaction\x002":   "hash2",
		"transaction\x00123": "hash123",
		"account\x00123":     "keephash",
	}
	if !reflect.DeepEqual(hashes, wantHashes) {
		t.Fatalf("snapshot_row_hash after commit = %#v, want %#v", hashes, wantHashes)
	}
	if _, exists := hashes["account\x009"]; exists {
		t.Fatalf("deleted row key %q still present in LoadAllRowHashes", "account\x009")
	}
	if v := hashes["transaction\x00123"]; v != "hash123" {
		t.Fatalf(`exact key "transaction\x00123" = %q, want "hash123"`, v)
	}

	issued, published, lastKey, err = st.GetBatchCursors(ctx)
	if err != nil || issued != 5 || published != 5 || lastKey != pb.ObjectKey {
		t.Fatalf("cursors after commit = (%d, %d, %q, %v), want (5, 5, %q)", issued, published, lastKey, err, pb.ObjectKey)
	}

	gone, err := st.GetPendingBatch(ctx)
	if err != nil || gone != nil {
		t.Fatalf("pending_batch after commit = (%v, %v), want (nil, nil)", gone, err)
	}
	if n := c04ScalarInt64(t, ctx, st, `SELECT COUNT(*) FROM pending_batch`); n != 0 {
		t.Fatalf("pending_batch row count after commit = %d, want 0", n)
	}

	// 3. Second identical call -> (false, nil) and no side effects (idempotent).
	appliedAgain, err := st.CommitPendingBatchPublishedTx(ctx, 5)
	if err != nil || appliedAgain {
		t.Fatalf("second commit = (%v, %v), want (false, nil)", appliedAgain, err)
	}
	hashesSecond, err := st.LoadAllRowHashes(ctx)
	if err != nil || !reflect.DeepEqual(hashesSecond, wantHashes) {
		t.Fatalf("hashes changed on idempotent second commit: %#v (err=%v)", hashesSecond, err)
	}
	issued2, published2, lastKey2, err := st.GetBatchCursors(ctx)
	if err != nil || issued2 != 5 || published2 != 5 || lastKey2 != pb.ObjectKey {
		t.Fatalf("cursors changed on idempotent second commit: (%d, %d, %q, %v)", issued2, published2, lastKey2, err)
	}

	// 4. Corrupt hash_delta_json must roll back without partial hash writes.
	if err := st.CreatePendingBatchTx(ctx, PendingBatch{
		BatchSeq: 6, ObjectKey: "changes/6.json", EnvelopeBytes: []byte("x"),
	}); err != nil {
		t.Fatalf("CreatePendingBatchTx seq 6: %v", err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE pending_batch SET hash_delta_json = '{not-valid-json' WHERE id = 1`); err != nil {
		t.Fatalf("corrupt hash_delta_json: %v", err)
	}
	appliedBad, err := st.CommitPendingBatchPublishedTx(ctx, 6)
	if appliedBad || err == nil {
		t.Fatalf("corrupt json commit = (%v, %v), want (false, error)", appliedBad, err)
	}
	if still := c04ScalarInt64(t, ctx, st, `SELECT COUNT(*) FROM pending_batch WHERE id = 1`); still != 1 {
		t.Fatalf("pending_batch deleted despite rollback (count=%d)", still)
	}
	hashesAfterBad, err := st.LoadAllRowHashes(ctx)
	if err != nil || !reflect.DeepEqual(hashesAfterBad, wantHashes) {
		t.Fatalf("hashes changed after corrupt-json rollback: %#v (err=%v)", hashesAfterBad, err)
	}
}

func TestBatchCommitPendingBatchEmptyDeltasSlice(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	if err := st.CreatePendingBatchTx(ctx, PendingBatch{
		BatchSeq:      11,
		ObjectKey:     "changes/11.json",
		EnvelopeBytes: []byte("env11"),
		HashDeltas:    []HashDelta{},
		CreatedAt:     12345,
	}); err != nil {
		t.Fatalf("CreatePendingBatchTx: %v", err)
	}
	var rawDelta string
	if err := st.DB().QueryRowContext(ctx, `SELECT hash_delta_json FROM pending_batch WHERE id = 1`).Scan(&rawDelta); err != nil {
		t.Fatalf("read hash_delta_json: %v", err)
	}
	var parsed []HashDelta
	if err := json.Unmarshal([]byte(rawDelta), &parsed); err != nil || parsed == nil {
		t.Fatalf("hash_delta_json %q must unmarshal to non-nil array, got %v / %v", rawDelta, parsed, err)
	}

	applied, err := st.CommitPendingBatchPublishedTx(ctx, 11)
	if err != nil || !applied {
		t.Fatalf("CommitPendingBatchPublishedTx = (%v, %v)", applied, err)
	}
	hashes, err := st.LoadAllRowHashes(ctx)
	if err != nil || hashes == nil || len(hashes) != 0 {
		t.Fatalf("LoadAllRowHashes = (%#v, %v), want non-nil empty", hashes, err)
	}
	_, published, lastKey, err := st.GetBatchCursors(ctx)
	if err != nil || published != 11 || lastKey != "changes/11.json" {
		t.Fatalf("cursors = (published=%d, key=%q, err=%v)", published, lastKey, err)
	}
}

func TestBatchGetPendingBatchTxInsideWithTx(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	// Inside WithTx on an empty pending_batch -> (nil, nil), no deadlock.
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		pb, err := st.GetPendingBatchTx(ctx, tx)
		if err != nil || pb != nil {
			t.Fatalf("empty GetPendingBatchTx (method) = (%v, %v)", pb, err)
		}
		pb2, err := GetPendingBatchTx(ctx, tx)
		if err != nil || pb2 != nil {
			t.Fatalf("empty GetPendingBatchTx (package) = (%v, %v)", pb2, err)
		}
		return nil
	}); err != nil {
		t.Fatalf("WithTx (empty): %v", err)
	}

	want := PendingBatch{
		BatchSeq:      42,
		ObjectKey:     "changes/42.json",
		EnvelopeBytes: []byte("tx-envelope"),
		HashDeltas:    []HashDelta{{Table: "user", RecordID: "1", Hash: "abc"}},
		CreatedAt:     1700000042,
	}
	if err := st.CreatePendingBatchTx(ctx, want); err != nil {
		t.Fatalf("CreatePendingBatchTx: %v", err)
	}

	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		got, err := st.GetPendingBatchTx(ctx, tx)
		if err != nil || got == nil {
			return err
		}
		if got.BatchSeq != want.BatchSeq || !bytes.Equal(got.EnvelopeBytes, want.EnvelopeBytes) ||
			!reflect.DeepEqual(got.HashDeltas, want.HashDeltas) {
			t.Fatalf("GetPendingBatchTx inside WithTx = %+v, want %+v", got, want)
		}
		got2, err := GetPendingBatchTx(ctx, tx)
		if err != nil || got2 == nil || got2.BatchSeq != 42 {
			t.Fatalf("package GetPendingBatchTx inside WithTx = (%+v, %v)", got2, err)
		}
		return nil
	}); err != nil {
		t.Fatalf("WithTx (non-empty): %v", err)
	}
}

func TestBatchConcurrentCreateOnlyOneWins(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	const n = 8
	start := make(chan struct{})
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			errs[i] = st.CreatePendingBatchTx(ctx, PendingBatch{
				BatchSeq:      int64(100 + i),
				ObjectKey:     "changes/concurrent.json",
				EnvelopeBytes: []byte{byte(i)},
			})
		}(i)
	}
	close(start)
	wg.Wait()

	successes := 0
	var winnerSeq int64
	for i, err := range errs {
		if err == nil {
			successes++
			winnerSeq = int64(100 + i)
		} else if !errors.Is(err, ErrPendingBatchExists) {
			t.Fatalf("goroutine %d unexpected err: %v", i, err)
		}
	}
	if successes != 1 {
		t.Fatalf("CreatePendingBatchTx successes = %d, want exactly 1", successes)
	}
	got, err := st.GetPendingBatch(ctx)
	if err != nil || got == nil || got.BatchSeq != winnerSeq {
		t.Fatalf("stored pending batch = (%+v, %v), want batch_seq=%d", got, err, winnerSeq)
	}
	issued, _, _, err := st.GetBatchCursors(ctx)
	if err != nil || issued != winnerSeq {
		t.Fatalf("last_issued_batch_seq = (%d, %v), want %d", issued, err, winnerSeq)
	}
}

func TestMetaGetSetDeleteAndInt(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	v, ok, err := st.GetMeta(ctx, "missing_key")
	if err != nil || ok || v != "" {
		t.Fatalf("GetMeta missing = (%q, %v, %v), want (\"\", false, nil)", v, ok, err)
	}

	if err := st.SetMeta(ctx, "k1", "hello"); err != nil {
		t.Fatalf("SetMeta: %v", err)
	}
	if v, ok, err = st.GetMeta(ctx, "k1"); err != nil || !ok || v != "hello" {
		t.Fatalf("GetMeta k1 = (%q, %v, %v)", v, ok, err)
	}
	if err := st.SetMeta(ctx, "k1", "world"); err != nil {
		t.Fatalf("SetMeta overwrite: %v", err)
	}
	if v, ok, err = st.GetMeta(ctx, "k1"); err != nil || !ok || v != "world" {
		t.Fatalf("GetMeta k1 after overwrite = (%q, %v, %v)", v, ok, err)
	}
	// Empty string value still has ok == true.
	if err := st.SetMeta(ctx, "empty_key", ""); err != nil {
		t.Fatalf("SetMeta empty: %v", err)
	}
	if v, ok, err = st.GetMeta(ctx, "empty_key"); err != nil || !ok || v != "" {
		t.Fatalf("GetMeta empty_key = (%q, %v, %v), want (\"\", true, nil)", v, ok, err)
	}

	// Int helpers.
	if n, err := st.GetMetaInt(ctx, "no_such_int"); err != nil || n != 0 {
		t.Fatalf("GetMetaInt missing = (%d, %v), want (0, nil)", n, err)
	}
	if n, err := st.GetMetaInt(ctx, "empty_key"); err != nil || n != 0 {
		t.Fatalf("GetMetaInt empty = (%d, %v), want (0, nil)", n, err)
	}
	for _, val := range []int64{0, -1, 42, math.MaxInt64, math.MinInt64} {
		if err := st.SetMetaInt(ctx, "int_key", val); err != nil {
			t.Fatalf("SetMetaInt(%d): %v", val, err)
		}
		if n, err := st.GetMetaInt(ctx, "int_key"); err != nil || n != val {
			t.Fatalf("GetMetaInt after SetMetaInt(%d) = (%d, %v)", val, n, err)
		}
	}
	if err := st.SetMeta(ctx, "int_key", "abc"); err != nil {
		t.Fatalf("SetMeta corrupt int: %v", err)
	}
	if _, err := st.GetMetaInt(ctx, "int_key"); err == nil {
		t.Fatalf("GetMetaInt on corrupt value 'abc' should return error")
	}

	// DeleteMeta removes the row.
	if err := st.DeleteMeta(ctx, "k1"); err != nil {
		t.Fatalf("DeleteMeta: %v", err)
	}
	if _, ok, err := st.GetMeta(ctx, "k1"); err != nil || ok {
		t.Fatalf("GetMeta after DeleteMeta ok = %v (err=%v), want false", ok, err)
	}
	// DeleteMeta on missing key is a no-op.
	if err := st.DeleteMeta(ctx, "k1"); err != nil {
		t.Fatalf("DeleteMeta missing key: %v", err)
	}
}

func TestMetaGetBatchCursorsAndRestoredFlag(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	issued, published, lastKey, err := st.GetBatchCursors(ctx)
	if err != nil || issued != 0 || published != 0 || lastKey != "" {
		t.Fatalf("fresh GetBatchCursors = (%d, %d, %q, %v)", issued, published, lastKey, err)
	}

	if err := st.SetMetaInt(ctx, "last_issued_batch_seq", 30); err != nil {
		t.Fatalf("SetMetaInt issued: %v", err)
	}
	if err := st.SetMetaInt(ctx, "last_published_batch_seq", 28); err != nil {
		t.Fatalf("SetMetaInt published: %v", err)
	}
	if err := st.SetMeta(ctx, "last_changes_key", "changes/batch_28.json"); err != nil {
		t.Fatalf("SetMeta last_changes_key: %v", err)
	}
	issued, published, lastKey, err = st.GetBatchCursors(ctx)
	if err != nil || issued != 30 || published != 28 || lastKey != "changes/batch_28.json" {
		t.Fatalf("GetBatchCursors = (%d, %d, %q, %v)", issued, published, lastKey, err)
	}

	// Corrupt int in one of the three cursor keys -> error.
	if err := st.SetMeta(ctx, "last_published_batch_seq", "not-a-number"); err != nil {
		t.Fatalf("SetMeta corrupt published: %v", err)
	}
	if _, _, _, err := st.GetBatchCursors(ctx); err == nil {
		t.Fatalf("GetBatchCursors should error on corrupt published seq")
	}

	// state_db_restored_from_backup flag lifecycle.
	restored, err := st.IsStateDBRestoredFromBackup(ctx)
	if err != nil || restored {
		t.Fatalf("initial IsStateDBRestoredFromBackup = (%v, %v), want (false, nil)", restored, err)
	}
	if err := st.SetStateDBRestoredFromBackup(ctx, true); err != nil {
		t.Fatalf("SetStateDBRestoredFromBackup(true): %v", err)
	}
	if restored, err = st.IsStateDBRestoredFromBackup(ctx); err != nil || !restored {
		t.Fatalf("IsStateDBRestoredFromBackup after true = (%v, %v)", restored, err)
	}
	if raw, ok, err := st.GetMeta(ctx, "state_db_restored_from_backup"); err != nil || !ok || raw != "true" {
		t.Fatalf("raw state_db_restored_from_backup = (%q, %v, %v), want \"true\"", raw, ok, err)
	}

	if err := st.SetStateDBRestoredFromBackup(ctx, false); err != nil {
		t.Fatalf("SetStateDBRestoredFromBackup(false): %v", err)
	}
	if restored, err = st.IsStateDBRestoredFromBackup(ctx); err != nil || restored {
		t.Fatalf("IsStateDBRestoredFromBackup after false = (%v, %v), want false", restored, err)
	}
}

func TestPictureMapPutGetAndConflict(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	// Empty initial state: non-nil empty list, nil lookups.
	list, err := st.ListUploadedPictures(ctx)
	if err != nil || list == nil || len(list) != 0 {
		t.Fatalf("empty ListUploadedPictures = (%#v, %v), want non-nil []", list, err)
	}
	if got, err := st.GetUploadedPictureByStagingKey(ctx, "nope"); err != nil || got != nil {
		t.Fatalf("GetUploadedPictureByStagingKey missing = (%v, %v)", got, err)
	}
	if k, ok, err := st.GetStagingKeyByServerPictureID(ctx, "pic-unknown"); err != nil || ok || k != "" {
		t.Fatalf("GetStagingKeyByServerPictureID missing = (%q, %v, %v)", k, ok, err)
	}

	u1 := UploadedPicture{
		StagingKey:      "staging/a.jpg",
		ServerPictureID: "pic-100",
		SHA256:          "sha256-original",
		ClientSessionID: "session-1",
		UploadedAt:      1700000001,
	}
	// 1st insert -> already=false, err=nil.
	already, err := st.PutUploadedPicture(ctx, u1)
	if err != nil || already {
		t.Fatalf("first PutUploadedPicture = (%v, %v), want (false, nil)", already, err)
	}

	// 2nd identical mapping (even with different sha/session/time) -> (true, nil)
	// and original row fields preserved.
	u1Again := u1
	u1Again.SHA256 = "different-sha-should-not-overwrite"
	u1Again.ClientSessionID = "other-session"
	u1Again.UploadedAt = 1999999999
	already, err = st.PutUploadedPicture(ctx, u1Again)
	if err != nil || !already {
		t.Fatalf("second same-value PutUploadedPicture = (%v, %v), want (true, nil)", already, err)
	}

	got, err := st.GetUploadedPictureByStagingKey(ctx, u1.StagingKey)
	if err != nil || got == nil {
		t.Fatalf("GetUploadedPictureByStagingKey = (%v, %v)", got, err)
	}
	if !reflect.DeepEqual(*got, u1) {
		t.Fatalf("stored row after idempotent put = %+v, want original %+v", *got, u1)
	}

	// 3rd same staging_key with DIFFERENT server_picture_id -> conflict, unchanged.
	u1Conflict := u1
	u1Conflict.ServerPictureID = "pic-999"
	already, err = st.PutUploadedPicture(ctx, u1Conflict)
	if already || err == nil {
		t.Fatalf("conflicting PutUploadedPicture = (%v, %v), want (false, conflict err)", already, err)
	}
	if !errors.Is(err, ErrPictureMapConflict) {
		t.Fatalf("conflict err = %v, want errors.Is ErrPictureMapConflict", err)
	}
	gotAfterConflict, err := st.GetUploadedPictureByStagingKey(ctx, u1.StagingKey)
	if err != nil || gotAfterConflict == nil || !reflect.DeepEqual(*gotAfterConflict, u1) {
		t.Fatalf("original mapping changed after conflict: (%+v, %v), want %+v", gotAfterConflict, err, u1)
	}

	// Reverse lookup by server_picture_id.
	sk, ok, err := st.GetStagingKeyByServerPictureID(ctx, "pic-100")
	if err != nil || !ok || sk != u1.StagingKey {
		t.Fatalf("GetStagingKeyByServerPictureID(pic-100) = (%q, %v, %v)", sk, ok, err)
	}
	// The rejected pic-999 must NOT be in the map.
	if k, ok, err := st.GetStagingKeyByServerPictureID(ctx, "pic-999"); err != nil || ok || k != "" {
		t.Fatalf("rejected pic-999 unexpectedly mapped: (%q, %v, %v)", k, ok, err)
	}
}

func TestPictureMapListAndNullableDefaults(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	// Insert in reverse lexical staging_key order to verify ORDER BY staging_key ASC.
	uB := UploadedPicture{StagingKey: "staging/b.jpg", ServerPictureID: "pic-B", SHA256: "shab", ClientSessionID: "", UploadedAt: 0}
	uA := UploadedPicture{StagingKey: "staging/a.jpg", ServerPictureID: "pic-A", SHA256: "shaa", ClientSessionID: "cs-A", UploadedAt: 100}
	if already, err := st.PutUploadedPicture(ctx, uB); err != nil || already {
		t.Fatalf("PutUploadedPicture b = (%v, %v)", already, err)
	}
	if already, err := st.PutUploadedPicture(ctx, uA); err != nil || already {
		t.Fatalf("PutUploadedPicture a = (%v, %v)", already, err)
	}

	// ClientSessionID "" scans back cleanly via COALESCE, UploadedAt defaults to now (>0).
	gotB, err := st.GetUploadedPictureByStagingKey(ctx, uB.StagingKey)
	if err != nil || gotB == nil {
		t.Fatalf("GetUploadedPictureByStagingKey b: (%v, %v)", gotB, err)
	}
	if gotB.ClientSessionID != "" {
		t.Fatalf("ClientSessionID = %q, want empty string", gotB.ClientSessionID)
	}
	if gotB.UploadedAt <= 0 {
		t.Fatalf("default UploadedAt = %d, want > 0", gotB.UploadedAt)
	}
	// Also verify it is stored as SQL NULL when ClientSessionID == "".
	if nullCount := c04ScalarInt64(t, ctx, st,
		`SELECT COUNT(*) FROM uploaded_picture_map WHERE staging_key = ? AND client_session_id IS NULL`, uB.StagingKey); nullCount != 1 {
		t.Fatalf("client_session_id should be NULL when empty, nullCount=%d", nullCount)
	}

	list, err := st.ListUploadedPictures(ctx)
	if err != nil || len(list) != 2 {
		t.Fatalf("ListUploadedPictures = (%v, %v), want 2 rows", list, err)
	}
	if list[0].StagingKey != "staging/a.jpg" || list[1].StagingKey != "staging/b.jpg" {
		t.Fatalf("ListUploadedPictures order = [%s, %s], want ascending staging_key", list[0].StagingKey, list[1].StagingKey)
	}
	if list[0].ClientSessionID != "cs-A" || list[0].SHA256 != "shaa" || list[0].ServerPictureID != "pic-A" {
		t.Fatalf("ListUploadedPictures[0] fields = %+v", list[0])
	}
}

func TestPictureMapConcurrentSameMapping(t *testing.T) {
	st := c04OpenStore(t)
	ctx := c04Ctx(t)

	u := UploadedPicture{
		StagingKey:      "staging/concurrent.jpg",
		ServerPictureID: "pic-concurrent",
		SHA256:          "sha-conc",
		ClientSessionID: "cs-conc",
		UploadedAt:      1700000200,
	}

	const n = 10
	start := make(chan struct{})
	results := make([]bool, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			already, err := st.PutUploadedPicture(ctx, u)
			results[i] = already
			errs[i] = err
		}(i)
	}
	close(start)
	wg.Wait()

	alreadyFalseCount := 0
	alreadyTrueCount := 0
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Fatalf("goroutine %d PutUploadedPicture err: %v", i, errs[i])
		}
		if results[i] {
			alreadyTrueCount++
		} else {
			alreadyFalseCount++
		}
	}
	if alreadyFalseCount != 1 || alreadyTrueCount != 9 {
		t.Fatalf("already=false count = %d, already=true count = %d; want 1 and 9", alreadyFalseCount, alreadyTrueCount)
	}

	list, err := st.ListUploadedPictures(ctx)
	if err != nil || len(list) != 1 {
		t.Fatalf("ListUploadedPictures after concurrent put = (%v, %v), want exactly 1 row", list, err)
	}
	if !reflect.DeepEqual(list[0], u) {
		t.Fatalf("stored picture row = %+v, want %+v", list[0], u)
	}

	// Sequential rapid calls must also never deadlock and stay idempotent.
	for i := 0; i < 20; i++ {
		if already, err := st.PutUploadedPicture(ctx, u); err != nil || !already {
			t.Fatalf("rapid sequential PutUploadedPicture #%d = (%v, %v)", i, already, err)
		}
	}
}
