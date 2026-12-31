package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/rand"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"
)

func ledgerTestOpen(t *testing.T) (*Store, context.Context) {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open state.db: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return st, ctx
}

func ledgerTestCount(t *testing.T, st *Store, query string, args ...any) int64 {
	t.Helper()
	var n int64
	if err := st.DB().QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatalf("count query %q: %v", query, err)
	}
	return n
}

func ledgerTestJoinOverlapCount(t *testing.T, st *Store) int64 {
	t.Helper()
	return ledgerTestCount(t, st, `SELECT COUNT(*)
		FROM in_flight f
		JOIN replay_ledger l ON l.device_id = f.device_id AND l.seq = f.seq`)
}

func TestLedgerConcurrentClaimOnlyOneWins(t *testing.T) {
	st, ctx := ledgerTestOpen(t)
	const n = 10

	type res struct {
		claimed bool
		err     error
	}
	results := make([]res, n)
	start := make(chan struct{})
	var ready sync.WaitGroup
	ready.Add(n)
	var wg sync.WaitGroup
	wg.Add(n)

	for i := 0; i < n; i++ {
		go func(i int) {
			defer wg.Done()
			ready.Done()
			<-start
			claimed, err := st.ClaimInFlight(ctx, InFlight{
				DeviceID:    "dev-race",
				Seq:         42,
				LocalID:     fmt.Sprintf("local-%d", i),
				State:       "posting",
				PayloadJSON: fmt.Sprintf(`{"i":%d}`, i),
				PayloadHash: "hash-abc",
			})
			results[i] = res{claimed: claimed, err: err}
		}(i)
	}
	ready.Wait()
	close(start)
	wg.Wait()

	trueCount := 0
	falseCount := 0
	for i, r := range results {
		if r.err != nil {
			t.Errorf("goroutine %d unexpected error: %v", i, r.err)
			continue
		}
		if r.claimed {
			trueCount++
		} else {
			falseCount++
		}
	}
	if trueCount != 1 || falseCount != 9 {
		t.Fatalf("expected exactly 1 true and 9 false, got true=%d false=%d", trueCount, falseCount)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight`); got != 1 {
		t.Fatalf("expected in_flight COUNT(*) == 1, got %d", got)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM replay_ledger`); got != 0 {
		t.Fatalf("expected replay_ledger empty, got %d rows", got)
	}

	f, err := st.GetInFlight(ctx, "dev-race", 42)
	if err != nil || f == nil {
		t.Fatalf("GetInFlight winner: f=%v err=%v", f, err)
	}
	if f.Stage != "transaction" {
		t.Errorf("default Stage: want transaction, got %q", f.Stage)
	}
	if f.SubmittedAt == 0 || f.CreatedAt == 0 || f.UpdatedAt == 0 {
		t.Errorf("timestamps should default to now: %+v", f)
	}
	if f.KnownServerID != "" || f.CandidateJSON != "" || f.LastError != "" || f.ReqTimeSec != 0 {
		t.Errorf("expected empty nullable fields, got %+v", f)
	}
	// Raw NULL check for empty known_server_id on write.
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight WHERE known_server_id IS NULL`); got != 1 {
		t.Errorf("expected known_server_id stored as NULL, got count %d", got)
	}
	exists, err := st.InFlightExists(ctx, "dev-race", 42)
	if err != nil || !exists {
		t.Errorf("InFlightExists: got %v, err %v", exists, err)
	}
	exists, err = st.InFlightExists(ctx, "dev-race", 43)
	if err != nil || exists {
		t.Errorf("InFlightExists(43): want false, got %v, err %v", exists, err)
	}
}

func TestLedgerClaimAfterLedgerRejected(t *testing.T) {
	st, ctx := ledgerTestOpen(t)

	ins, err := st.InsertLedgerIgnore(ctx, LedgerEntry{
		DeviceID: "dev-1", Seq: 7, Status: "success", AckBody: `{"status":"success"}`,
		ServerID: "srv-700",
	})
	if err != nil || !ins {
		t.Fatalf("InsertLedgerIgnore first: ins=%v err=%v", ins, err)
	}
	claimed, err := st.ClaimInFlight(ctx, InFlight{
		DeviceID: "dev-1", Seq: 7, State: "posting", PayloadJSON: `{}`,
	})
	if err != nil {
		t.Fatalf("ClaimInFlight err: %v", err)
	}
	if claimed {
		t.Fatal("ClaimInFlight must return false when replay_ledger already has (dev, seq)")
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight`); got != 0 {
		t.Fatalf("in_flight must stay 0 rows, got %d", got)
	}

	// Also verify a failed ledger row blocks claiming the same seq (seq never reused).
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		ok, err := st.InsertLedgerIgnoreTx(ctx, tx, LedgerEntry{
			DeviceID: "dev-1", Seq: 8, Status: "failed", Code: "server_rejected", AckBody: `{"status":"failed"}`,
		})
		if err != nil || !ok {
			return fmt.Errorf("insert failed ledger: ok=%v err=%w", ok, err)
		}
		// Safe inside WithTx: helpers below must only use tx.
		if _, err := st.InsertLedgerIgnoreTx(ctx, tx, LedgerEntry{
			DeviceID: "dev-1", Seq: 9, Status: "failed", AckBody: "x",
		}); err != nil {
			return err
		}
		return st.MarkLedgerConfirmedInTx(ctx, tx, "dev-1", []int64{8})
	})
	if err != nil {
		t.Fatalf("WithTx InsertLedgerIgnoreTx/MarkLedgerConfirmedInTx: %v", err)
	}
	claimed, err = st.ClaimInFlight(ctx, InFlight{DeviceID: "dev-1", Seq: 8, State: "posting", PayloadJSON: `{}`})
	if err != nil || claimed {
		t.Fatalf("ClaimInFlight over failed ledger: claimed=%v err=%v", claimed, err)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight`); got != 0 {
		t.Fatalf("in_flight still must be 0, got %d", got)
	}
}

func TestLedgerConcurrentClaimVsCommitMutex(t *testing.T) {
	st, ctx := ledgerTestOpen(t)

	// Part 1: same (dev, seq), concurrent CommitDeterminedLedger and ClaimInFlight.
	const workers = 24
	results := make([]bool, workers)
	start := make(chan struct{})
	var ready sync.WaitGroup
	ready.Add(workers)
	var wg sync.WaitGroup
	wg.Add(workers)

	for i := 0; i < workers; i++ {
		go func(i int) {
			defer wg.Done()
			ready.Done()
			<-start
			if i%2 == 0 {
				_, err := st.CommitDeterminedLedger(ctx, LedgerEntry{
					DeviceID: "dev-mix", Seq: 55, Status: "success",
					ServerID: fmt.Sprintf("srv-mix-%d", i),
					AckBody:  fmt.Sprintf(`{"worker":%d}`, i),
				})
				if err != nil {
					t.Errorf("worker %d CommitDeterminedLedger: %v", i, err)
				}
			} else {
				claimed, err := st.ClaimInFlight(ctx, InFlight{
					DeviceID: "dev-mix", Seq: 55, State: "posting", PayloadJSON: `{}`,
				})
				if err != nil {
					t.Errorf("worker %d ClaimInFlight: %v", i, err)
				}
				results[i] = claimed
			}
		}(i)
	}
	ready.Wait()
	close(start)
	wg.Wait()

	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM replay_ledger WHERE device_id = 'dev-mix' AND seq = 55`); got != 1 {
		t.Fatalf("expected replay_ledger 1 row, got %d", got)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight WHERE device_id = 'dev-mix' AND seq = 55`); got != 0 {
		t.Fatalf("expected in_flight 0 rows after mixed race, got %d", got)
	}
	if ledgerTestJoinOverlapCount(t, st) != 0 {
		t.Fatal("replay_ledger and in_flight overlap after concurrent race")
	}
	led, err := st.GetLedger(ctx, "dev-mix", 55)
	if err != nil || led == nil {
		t.Fatalf("GetLedger after race: %v %+v", err, led)
	}
	if inf, err := st.GetInFlight(ctx, "dev-mix", 55); err != nil || inf != nil {
		t.Fatalf("GetInFlight after race: want nil, got %+v err %v", inf, err)
	}

	// Part 2: randomized ops across multiple keys; global cross-table overlap must be 0.
	const keys = 8
	rng := rand.New(rand.NewSource(20261231))
	ops := make([]int, 0, keys*40)
	for k := 0; k < keys; k++ {
		for j := 0; j < 40; j++ {
			ops = append(ops, k)
		}
	}
	rng.Shuffle(len(ops), func(i, j int) { ops[i], ops[j] = ops[j], ops[i] })

	errCh := make(chan error, len(ops))
	var opWg sync.WaitGroup
	for idx, k := range ops {
		opWg.Add(1)
		go func(seqOffset, opKind int) {
			defer opWg.Done()
			dev := fmt.Sprintf("dev-rand-%d", seqOffset%3)
			seq := int64(seqOffset/3 + 1)
			switch opKind % 4 {
			case 0, 1:
				if _, err := st.ClaimInFlight(ctx, InFlight{
					DeviceID: dev, Seq: seq, State: "posting", PayloadJSON: `{"a":1}`,
				}); err != nil {
					errCh <- err
				}
			case 2:
				if _, err := st.CommitDeterminedLedger(ctx, LedgerEntry{
					DeviceID: dev, Seq: seq, Status: "success", ServerID: fmt.Sprintf("srv-%s-%d", dev, seq),
					AckBody: `{"ok":true}`,
				}); err != nil {
					errCh <- err
				}
			case 3:
				if err := st.UpdateKnownServerID(ctx, dev, seq, "srv-probe"); err != nil {
					errCh <- err
				}
			}
		}(k, idx)
	}
	opWg.Wait()
	close(errCh)
	for err := range errCh {
		t.Errorf("random op error: %v", err)
	}

	if got := ledgerTestJoinOverlapCount(t, st); got != 0 {
		t.Fatalf("global cross-table overlap count = %d, want 0", got)
	}
	deleted, err := st.ReconcileLedgerMutex(ctx)
	if err != nil || deleted != 0 {
		t.Fatalf("ReconcileLedgerMutex after clean ops: deleted=%d err=%v, want 0", deleted, err)
	}
}

func TestLedgerCommitDeterminedPreservesExisting(t *testing.T) {
	st, ctx := ledgerTestOpen(t)

	if ok, err := st.ClaimInFlight(ctx, InFlight{
		DeviceID: "dev-c", Seq: 12, LocalID: "loc-12", State: "posting", PayloadJSON: `{"p":1}`,
	}); err != nil || !ok {
		t.Fatalf("pre-claim in_flight: ok=%v err=%v", ok, err)
	}

	callerEntry := LedgerEntry{
		DeviceID: "dev-c", Seq: 12, LocalID: "loc-12", Status: "success",
		ServerID: "srv-12", AckBody: `{"ack":"first"}`, Confirmed: false,
		// RowIDsJSON intentionally "", ReplayedAt 0, UploadedPictureIDs "" to test defaults.
	}
	callerSnapshot := callerEntry
	ins, err := st.CommitDeterminedLedger(ctx, callerEntry)
	if err != nil || !ins {
		t.Fatalf("CommitDeterminedLedger first: ins=%v err=%v", ins, err)
	}
	if callerEntry != callerSnapshot {
		t.Errorf("CommitDeterminedLedger mutated caller's struct: %+v -> %+v", callerSnapshot, callerEntry)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM replay_ledger WHERE device_id = 'dev-c' AND seq = 12`); got != 1 {
		t.Fatalf("replay_ledger count = %d, want 1", got)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight WHERE device_id = 'dev-c' AND seq = 12`); got != 0 {
		t.Fatalf("in_flight count = %d, want 0", got)
	}
	led, err := st.GetLedger(ctx, "dev-c", 12)
	if err != nil || led == nil {
		t.Fatalf("GetLedger: %v", err)
	}
	if led.AckBody != `{"ack":"first"}` || led.Status != "success" {
		t.Errorf("unexpected stored ledger: %+v", led)
	}
	if led.RowIDsJSON != "{}" || led.UploadedPictureIDs != "[]" || led.ReplayedAt == 0 {
		t.Errorf("insert defaults not applied: %+v", led)
	}

	// Second commit on same key with different AckBody and Status must NOT overwrite.
	ins2, err := st.CommitDeterminedLedger(ctx, LedgerEntry{
		DeviceID: "dev-c", Seq: 12, LocalID: "loc-other", Status: "failed",
		Code: "server_rejected", AckBody: `{"ack":"SECOND-DIFFERENT"}`,
	})
	if err != nil {
		t.Fatalf("CommitDeterminedLedger second err: %v", err)
	}
	if ins2 {
		t.Fatal("CommitDeterminedLedger second must return inserted=false on conflict")
	}
	led2, err := st.GetLedger(ctx, "dev-c", 12)
	if err != nil || led2 == nil {
		t.Fatalf("GetLedger after second: %v", err)
	}
	if led2.AckBody != `{"ack":"first"}` || led2.Status != "success" || led2.LocalID != "loc-12" {
		t.Errorf("original ledger conclusion overwritten! got %+v", led2)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight WHERE device_id = 'dev-c' AND seq = 12`); got != 0 {
		t.Fatalf("in_flight must still be 0 after second commit, got %d", got)
	}

	// Even if an orphan in_flight row somehow exists while ledger already exists,
	// CommitDeterminedLedger with inserted=false must still delete in_flight.
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO in_flight (device_id, seq, stage, state, submitted_at, payload_json, created_at, updated_at)
		 VALUES ('dev-c', 12, 'transaction', 'unknown', 100, '{}', 100, 100)`); err != nil {
		t.Fatalf("force insert orphan in_flight: %v", err)
	}
	if ins3, err := st.CommitDeterminedLedger(ctx, LedgerEntry{
		DeviceID: "dev-c", Seq: 12, Status: "failed", AckBody: "third",
	}); err != nil || ins3 {
		t.Fatalf("third CommitDeterminedLedger: ins=%v err=%v", ins3, err)
	}
	if got := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight WHERE device_id = 'dev-c' AND seq = 12`); got != 0 {
		t.Fatalf("orphan in_flight not removed by CommitDeterminedLedger, count=%d", got)
	}
	if led3, _ := st.GetLedger(ctx, "dev-c", 12); led3 == nil || led3.AckBody != `{"ack":"first"}` {
		t.Fatalf("ledger changed during orphan cleanup: %+v", led3)
	}

	// Direct InsertLedgerIgnoreTx inside caller's WithTx with rollback on error.
	rollbackErr := errors.New("rollback trigger")
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		ok1, err := st.InsertLedgerIgnoreTx(ctx, tx, LedgerEntry{
			DeviceID: "dev-c", Seq: 99, Status: "failed", AckBody: "a",
		})
		if err != nil || !ok1 {
			return fmt.Errorf("first in tx: %v %v", ok1, err)
		}
		ok2, err := st.InsertLedgerIgnoreTx(ctx, tx, LedgerEntry{
			DeviceID: "dev-c", Seq: 99, Status: "success", AckBody: "b",
		})
		if err != nil || ok2 {
			return fmt.Errorf("second in tx want insert=false, got %v %v", ok2, err)
		}
		return rollbackErr
	})
	if !errors.Is(err, rollbackErr) {
		t.Fatalf("WithTx rollback err: got %v, want %v", err, rollbackErr)
	}
	if led99, err := st.GetLedger(ctx, "dev-c", 99); err != nil || led99 != nil {
		t.Fatalf("rollback did not undo ledger insert: %+v err=%v", led99, err)
	}
}

func TestLedgerReconcileMutexDeletesDuplicatesKeepsLedger(t *testing.T) {
	st, ctx := ledgerTestOpen(t)

	// 1 overlapping ledger + forced duplicate in_flight, plus 2 clean in_flight rows.
	if ok, err := st.ClaimInFlight(ctx, InFlight{
		DeviceID: "dev-rec", Seq: 10, State: "posting", PayloadJSON: `{"x":1}`,
	}); err != nil || !ok {
		t.Fatalf("claim seq 10: %v", err)
	}
	if ok, err := st.CommitDeterminedLedger(ctx, LedgerEntry{
		DeviceID: "dev-rec", Seq: 10, Status: "success", AckBody: `{"keep":true}`, ServerID: "srv-rec-10",
	}); err != nil || !ok {
		t.Fatalf("commit seq 10: %v", err)
	}
	for _, seq := range []int64{20, 21} {
		if ok, err := st.ClaimInFlight(ctx, InFlight{
			DeviceID: "dev-rec", Seq: seq, State: "posting", PayloadJSON: `{"x":2}`,
		}); err != nil || !ok {
			t.Fatalf("claim seq %d: %v", seq, err)
		}
	}
	// Simulate abnormal dual-existence via raw SQL.
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO in_flight (device_id, seq, stage, state, submitted_at, payload_json, created_at, updated_at)
		 VALUES ('dev-rec', 10, 'transaction', 'unknown', 100, '{"forced":true}', 100, 100)`); err != nil {
		t.Fatalf("raw duplicate insert: %v", err)
	}
	if got := ledgerTestJoinOverlapCount(t, st); got != 1 {
		t.Fatalf("precondition: expected 1 overlapping row, got %d", got)
	}

	deleted, err := st.ReconcileLedgerMutex(ctx)
	if err != nil {
		t.Fatalf("ReconcileLedgerMutex err: %v", err)
	}
	if deleted != 1 {
		t.Fatalf("ReconcileLedgerMutex deleted = %d, want 1", deleted)
	}

	led, err := st.GetLedger(ctx, "dev-rec", 10)
	if err != nil || led == nil || led.AckBody != `{"keep":true}` {
		t.Fatalf("ledger must be kept: %+v err=%v", led, err)
	}
	if f, err := st.GetInFlight(ctx, "dev-rec", 10); err != nil || f != nil {
		t.Fatalf("overlapping in_flight seq=10 should be deleted, got %+v err=%v", f, err)
	}
	for _, seq := range []int64{20, 21} {
		if f, err := st.GetInFlight(ctx, "dev-rec", seq); err != nil || f == nil {
			t.Fatalf("non-overlapping in_flight seq=%d must be untouched: %+v err=%v", seq, f, err)
		}
	}
	if got := ledgerTestJoinOverlapCount(t, st); got != 0 {
		t.Fatalf("overlap count after reconcile = %d, want 0", got)
	}
	if again, err := st.ReconcileLedgerMutex(ctx); err != nil || again != 0 {
		t.Fatalf("second reconcile: deleted=%d err=%v, want 0", again, err)
	}
}

func TestLedgerInFlightUpdatesAndFilters(t *testing.T) {
	st, ctx := ledgerTestOpen(t)

	if f, err := st.GetInFlight(ctx, "nope", 1); err != nil || f != nil {
		t.Fatalf("GetInFlight missing: want (nil,nil), got %+v %v", f, err)
	}

	orig := InFlight{
		DeviceID: "dev-u", Seq: 5, LocalID: "loc-5", RelatedLocalID: "rel-5",
		Stage: "picture_upload", State: "posting", StagingKey: "stg-key-1",
		ClientSessionID: "sess-1", ReqTimeSec: 1735689600, KnownServerID: "",
		SubmittedAt: 1735689700, PayloadJSON: `{"payload":"orig"}`, PayloadHash: "ph1",
		CandidateJSON: `[{"serverId":"cand-old"}]`, LastError: "",
		CreatedAt: 1735689601, UpdatedAt: 1735689602,
	}
	if ok, err := st.ClaimInFlight(ctx, orig); err != nil || !ok {
		t.Fatalf("ClaimInFlight orig: %v", err)
	}
	got, err := st.GetInFlight(ctx, "dev-u", 5)
	if err != nil || got == nil {
		t.Fatalf("GetInFlight: %v", err)
	}
	if *got != orig {
		t.Errorf("full 17-field round-trip mismatch:\n got %+v\nwant %+v", *got, orig)
	}

	// Claim on already-claimed in_flight (no ledger) returns false and does not overwrite.
	if ok, err := st.ClaimInFlight(ctx, InFlight{
		DeviceID: "dev-u", Seq: 5, State: "posting", PayloadJSON: `{"payload":"OTHER"}`,
	}); err != nil || ok {
		t.Fatalf("re-claim existing in_flight: ok=%v err=%v, want false", ok, err)
	}
	if again, _ := st.GetInFlight(ctx, "dev-u", 5); again == nil || again.PayloadJSON != `{"payload":"orig"}` {
		t.Fatalf("re-claim overwrote payload_json: %+v", again)
	}

	// UpdateKnownServerID updates ONLY known_server_id and updated_at.
	// Force updated_at to an old value so we can verify updated_at advances.
	if _, err := st.DB().ExecContext(ctx, `UPDATE in_flight SET updated_at = 1 WHERE device_id = 'dev-u' AND seq = 5`); err != nil {
		t.Fatal(err)
	}
	if err := st.UpdateKnownServerID(ctx, "dev-u", 5, "srv-known-200"); err != nil {
		t.Fatalf("UpdateKnownServerID: %v", err)
	}
	got, _ = st.GetInFlight(ctx, "dev-u", 5)
	if got.KnownServerID != "srv-known-200" {
		t.Errorf("KnownServerID = %q, want srv-known-200", got.KnownServerID)
	}
	if got.UpdatedAt <= 1 {
		t.Errorf("UpdateKnownServerID must bump updated_at, got %d", got.UpdatedAt)
	}
	wantKeep := orig
	wantKeep.KnownServerID = "srv-known-200"
	wantKeep.UpdatedAt = got.UpdatedAt
	if *got != wantKeep {
		t.Errorf("UpdateKnownServerID touched other fields:\n got %+v\nwant %+v", *got, wantKeep)
	}

	// Empty KnownServerID binds NULL and reads back "".
	if err := st.UpdateKnownServerID(ctx, "dev-u", 5, ""); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetInFlight(ctx, "dev-u", 5)
	if got.KnownServerID != "" {
		t.Errorf("expected KnownServerID '' after clearing, got %q", got.KnownServerID)
	}
	if n := ledgerTestCount(t, st, `SELECT COUNT(*) FROM in_flight WHERE device_id='dev-u' AND seq=5 AND known_server_id IS NULL`); n != 1 {
		t.Errorf("cleared known_server_id should be SQL NULL")
	}

	// MarkInFlightUnknown with non-nil candidateJSON updates candidate_json.
	candNew := `[{"serverId":"cand-new"}]`
	if _, err := st.DB().ExecContext(ctx, `UPDATE in_flight SET updated_at = 1 WHERE device_id = 'dev-u' AND seq = 5`); err != nil {
		t.Fatal(err)
	}
	if err := st.MarkInFlightUnknown(ctx, "dev-u", 5, "timeout after POST", &candNew); err != nil {
		t.Fatalf("MarkInFlightUnknown with cand: %v", err)
	}
	got, _ = st.GetInFlight(ctx, "dev-u", 5)
	if got.State != "unknown" || got.LastError != "timeout after POST" || got.CandidateJSON != candNew {
		t.Errorf("MarkInFlightUnknown with cand wrong: %+v", got)
	}
	if got.UpdatedAt <= 1 {
		t.Errorf("MarkInFlightUnknown must bump updated_at")
	}
	if got.PayloadJSON != orig.PayloadJSON || got.KnownServerID != "" || got.Stage != orig.Stage {
		t.Errorf("MarkInFlightUnknown touched unrelated fields: %+v", got)
	}

	// MarkInFlightUnknown with nil candidateJSON preserves existing candidate_json.
	if _, err := st.DB().ExecContext(ctx, `UPDATE in_flight SET updated_at = 1 WHERE device_id = 'dev-u' AND seq = 5`); err != nil {
		t.Fatal(err)
	}
	if err := st.MarkInFlightUnknown(ctx, "dev-u", 5, "5xx server error", nil); err != nil {
		t.Fatalf("MarkInFlightUnknown nil cand: %v", err)
	}
	got, _ = st.GetInFlight(ctx, "dev-u", 5)
	if got.State != "unknown" || got.LastError != "5xx server error" {
		t.Errorf("MarkInFlightUnknown nil cand state/error wrong: %+v", got)
	}
	if got.CandidateJSON != candNew {
		t.Errorf("nil candidateJSON must preserve old candidates, got %q want %q", got.CandidateJSON, candNew)
	}
	if got.UpdatedAt <= 1 {
		t.Errorf("MarkInFlightUnknown nil cand must bump updated_at")
	}

	// UpdateInFlightCandidates updates candidate_json and updated_at only.
	candRound2 := `[{"serverId":"cand-r2"}]`
	if _, err := st.DB().ExecContext(ctx, `UPDATE in_flight SET updated_at = 1 WHERE device_id = 'dev-u' AND seq = 5`); err != nil {
		t.Fatal(err)
	}
	if err := st.UpdateInFlightCandidates(ctx, "dev-u", 5, candRound2); err != nil {
		t.Fatalf("UpdateInFlightCandidates: %v", err)
	}
	got, _ = st.GetInFlight(ctx, "dev-u", 5)
	if got.CandidateJSON != candRound2 || got.UpdatedAt <= 1 {
		t.Errorf("UpdateInFlightCandidates did not update candidates/updated_at: %+v", got)
	}
	if got.State != "unknown" || got.LastError != "5xx server error" {
		t.Errorf("UpdateInFlightCandidates touched State/LastError: %+v", got)
	}

	// UpdateInFlightStage changes only stage and updated_at.
	if err := st.UpdateInFlightStage(ctx, "dev-u", 5, "transaction"); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetInFlight(ctx, "dev-u", 5)
	if got.Stage != "transaction" || got.State != "unknown" || got.CandidateJSON != candRound2 {
		t.Errorf("UpdateInFlightStage unexpected result: %+v", got)
	}

	// Insert additional rows to test ListInFlight ordering & filters.
	more := []InFlight{
		{DeviceID: "dev-a", Seq: 9, Stage: "transaction", State: "posting", PayloadJSON: `{}`},
		{DeviceID: "dev-a", Seq: 2, Stage: "picture_upload", State: "unknown", PayloadJSON: `{}`},
		{DeviceID: "dev-b", Seq: 1, Stage: "transaction", State: "unknown", PayloadJSON: `{}`},
	}
	for _, m := range more {
		if ok, err := st.ClaimInFlight(ctx, m); err != nil || !ok {
			t.Fatalf("claim %v: %v", m, err)
		}
	}

	all, err := st.ListInFlight(ctx, InFlightFilter{})
	if err != nil || len(all) != 4 {
		t.Fatalf("ListInFlight all: len=%d err=%v", len(all), err)
	}
	wantOrder := [][2]any{
		{"dev-a", int64(2)}, {"dev-a", int64(9)}, {"dev-b", int64(1)}, {"dev-u", int64(5)},
	}
	for i, w := range wantOrder {
		if all[i].DeviceID != w[0].(string) || all[i].Seq != w[1].(int64) {
			t.Fatalf("ListInFlight order at %d: got (%s,%d), want %v", i, all[i].DeviceID, all[i].Seq, w)
		}
	}
	if all[0].Stage != "picture_upload" {
		t.Errorf("explicit stage picture_upload was overwritten: %q", all[0].Stage)
	}

	fOnlyStage, err := st.ListInFlight(ctx, InFlightFilter{Stage: "picture_upload"})
	if err != nil || len(fOnlyStage) != 1 || fOnlyStage[0].Seq != 2 || fOnlyStage[0].DeviceID != "dev-a" {
		t.Errorf("filter Stage: %+v err=%v", fOnlyStage, err)
	}
	fBoth, err := st.ListInFlight(ctx, InFlightFilter{Stage: "transaction", State: "unknown"})
	if err != nil || len(fBoth) != 2 {
		// dev-b seq 1 and dev-u seq 5 both stage='transaction' state='unknown'.
		t.Errorf("filter Stage+State: len=%d %+v err=%v, want 2", len(fBoth), fBoth, err)
	}
	fEmpty, err := st.ListInFlight(ctx, InFlightFilter{Stage: "nonexistent"})
	if err != nil || fEmpty == nil || len(fEmpty) != 0 {
		t.Errorf("empty ListInFlight must be non-nil empty slice: %#v err=%v", fEmpty, err)
	}

	// DeleteInFlight & DeleteInFlightTx.
	if err := st.DeleteInFlight(ctx, "dev-b", 1); err != nil {
		t.Fatalf("DeleteInFlight: %v", err)
	}
	if f, _ := st.GetInFlight(ctx, "dev-b", 1); f != nil {
		t.Fatal("DeleteInFlight did not remove row")
	}
	if err := st.DeleteInFlight(ctx, "dev-b", 1); err != nil {
		t.Fatalf("DeleteInFlight idempotent missing: %v", err)
	}

	if err := DeleteInFlightTx(nil, "dev-a", 2); err == nil {
		t.Error("DeleteInFlightTx(nil tx) should return error")
	}
	// Inside WithTx + rollback: row must still exist afterwards.
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		if err := DeleteInFlightTx(tx, "dev-a", 2); err != nil {
			return err
		}
		if err := DeleteInFlightTxContext(ctx, tx, "dev-a", 9); err != nil {
			return err
		}
		return errors.New("force rollback")
	})
	if err == nil || err.Error() != "force rollback" {
		t.Fatalf("expected rollback error, got %v", err)
	}
	if f, _ := st.GetInFlight(ctx, "dev-a", 2); f == nil {
		t.Error("DeleteInFlightTx rolled back row should still exist")
	}
	// Inside WithTx + commit: row removed.
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		return DeleteInFlightTx(tx, "dev-a", 2)
	}); err != nil {
		t.Fatalf("WithTx DeleteInFlightTx: %v", err)
	}
	if f, _ := st.GetInFlight(ctx, "dev-a", 2); f != nil {
		t.Error("DeleteInFlightTx committed row should be gone")
	}
}

func TestLedgerMaxSeq(t *testing.T) {
	st, ctx := ledgerTestOpen(t)

	if m, err := st.MaxLedgerSeq(ctx, "dev-empty"); err != nil || m != 0 {
		t.Fatalf("empty device MaxLedgerSeq: got %d err %v, want 0", m, err)
	}

	// Insert out of order: seq=9 failed first, then seq=3 success, also seq=1.
	entries := []LedgerEntry{
		{DeviceID: "dev-m", Seq: 9, Status: "failed", Code: "server_rejected", AckBody: `{"s":"failed"}`},
		{DeviceID: "dev-m", Seq: 3, Status: "success", AckBody: `{"s":"success"}`, ServerID: "srv-3"},
		{DeviceID: "dev-m", Seq: 1, Status: "success", AckBody: `{"s":"success1"}`, ServerID: "srv-1"},
		{DeviceID: "dev-other", Seq: 99, Status: "success", AckBody: `{"s":"other"}`, ServerID: "srv-other"},
	}
	for _, e := range entries {
		if ok, err := st.InsertLedgerIgnore(ctx, e); err != nil || !ok {
			t.Fatalf("InsertLedgerIgnore %+v: %v", e, err)
		}
	}
	// Higher seq only in in_flight must NOT affect ledger MAX(seq).
	if ok, err := st.ClaimInFlight(ctx, InFlight{
		DeviceID: "dev-m", Seq: 50, State: "posting", PayloadJSON: `{}`,
	}); err != nil || !ok {
		t.Fatalf("claim in_flight seq 50: %v", err)
	}

	m, err := st.MaxLedgerSeq(ctx, "dev-m")
	if err != nil || m != 9 {
		t.Fatalf("MaxLedgerSeq(dev-m) = %d, err=%v; want 9 (success seq=3, failed seq=9)", m, err)
	}
	if mOther, err := st.MaxLedgerSeq(ctx, "dev-other"); err != nil || mOther != 99 {
		t.Fatalf("MaxLedgerSeq(dev-other) = %d, want 99", mOther)
	}
	if mEmpty, err := st.MaxLedgerSeq(ctx, "dev-empty"); err != nil || mEmpty != 0 {
		t.Fatalf("MaxLedgerSeq(dev-empty) = %d, want 0", mEmpty)
	}
	// Confirming rows does not change MAX(seq).
	if err := st.MarkLedgerConfirmed(ctx, "dev-m", []int64{3, 9}); err != nil {
		t.Fatal(err)
	}
	if m, _ := st.MaxLedgerSeq(ctx, "dev-m"); m != 9 {
		t.Fatalf("MaxLedgerSeq after confirm = %d, want 9", m)
	}
}

func TestLedgerGetBatchAndListUnconfirmed(t *testing.T) {
	st, ctx := ledgerTestOpen(t)

	if l, err := st.GetLedger(ctx, "missing", 1); err != nil || l != nil {
		t.Fatalf("GetLedger missing: want (nil,nil), got %+v %v", l, err)
	}
	bEmpty, err := st.GetLedgerBatch(ctx, "dev-x", nil)
	if err != nil || bEmpty == nil || len(bEmpty) != 0 {
		t.Fatalf("GetLedgerBatch empty seqs: %#v err=%v", bEmpty, err)
	}
	// Prove empty seqs does not hit the DB at all (even with cancelled context).
	cancelledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if m, err := st.GetLedgerBatch(cancelledCtx, "dev-x", []int64{}); err != nil || m == nil || len(m) != 0 {
		t.Errorf("GetLedgerBatch empty seqs with cancelled ctx should not query: %v %v", m, err)
	}
	if err := st.MarkLedgerConfirmed(cancelledCtx, "dev-x", nil); err != nil {
		t.Errorf("MarkLedgerConfirmed empty seqs must be no-op nil: %v", err)
	}

	full := LedgerEntry{
		DeviceID: "dev-a", Seq: 2, LocalID: "la2", RelatedLocalID: "ra2", Status: "failed",
		Code: "before_balance_modification", ErrorCode: 5001, ErrorMessage: "balance changed",
		PayloadHash: "ph-a2", ServerID: "srv-a2", RelatedServerID: "rsrv-a2",
		AckBody: `{"status":"failed"}`, ReplayedAt: 1700000002, Confirmed: false,
	}
	full.SetRowIDsMap(map[string][]string{
		"transaction":              {"100", "101"},
		"transaction_tag_index":    {"201"},
		"transaction_picture_info": {"301"},
	})
	picsStr := `["pic1","pic2"]`
	full.UploadedPictureIDs = picsStr
	fullSnapshotBeforeCallerMutationCheck := full

	if ok, err := st.InsertLedgerIgnore(ctx, full); err != nil || !ok {
		t.Fatalf("InsertLedgerIgnore full: %v", err)
	}
	if full != fullSnapshotBeforeCallerMutationCheck {
		t.Errorf("InsertLedgerIgnore mutated caller struct")
	}
	insDup, err := st.InsertLedgerIgnore(ctx, LedgerEntry{
		DeviceID: "dev-a", Seq: 2, Status: "success", AckBody: "overwrite-attempt",
	})
	if err != nil || insDup {
		t.Fatalf("InsertLedgerIgnore dup should be false: %v", err)
	}

	gotFull, err := st.GetLedger(ctx, "dev-a", 2)
	if err != nil || gotFull == nil {
		t.Fatalf("GetLedger full: %v", err)
	}
	if !reflect.DeepEqual(*gotFull, full) {
		t.Errorf("full 16-field round-trip mismatch:\n got %+v\nwant %+v", *gotFull, full)
	}
	rids := gotFull.RowIDsMap()
	if len(rids) != 3 || !reflect.DeepEqual(rids["transaction"], []string{"100", "101"}) {
		t.Errorf("RowIDsMap wrong: %#v", rids)
	}
	if !reflect.DeepEqual(gotFull.UploadedPictureIDsSlice(), []string{"pic1", "pic2"}) {
		t.Errorf("UploadedPictureIDsSlice wrong: %#v", gotFull.UploadedPictureIDsSlice())
	}

	// Helper edge cases.
	if got := (LedgerEntry{RowIDsJSON: "{bad"}).RowIDsMap(); got == nil || len(got) != 0 {
		t.Errorf("RowIDsMap invalid JSON should return non-nil empty map, got %#v", got)
	}
	if _, err := ParseRowIDsJSON("{bad"); err == nil {
		t.Error("ParseRowIDsJSON invalid must error")
	}
	if _, err := ParseUploadedPictureIDsJSON("{not-array}"); err == nil {
		t.Error("ParseUploadedPictureIDsJSON non-array must error")
	}
	if s2 := (LedgerEntry{UploadedPictureIDs: ""}).UploadedPictureIDsSlice(); s2 == nil || len(s2) != 0 {
		t.Errorf("empty UploadedPictureIDsSlice should be non-nil empty slice, got %#v", s2)
	}
	// Other rows for ordering/filtering tests.
	rows := []LedgerEntry{
		{DeviceID: "dev-a", Seq: 1, Status: "success", ServerID: "srv-a1", AckBody: `{"a":1}`},
		{DeviceID: "dev-a", Seq: 5, Status: "success", ServerID: "srv-a5", AckBody: `{"a":5}`, Confirmed: true},
		{DeviceID: "dev-b", Seq: 2, Status: "success", ServerID: "srv-b2", AckBody: `{"b":2}`},
		{DeviceID: "dev-b", Seq: 9, Status: "failed", ServerID: "", AckBody: `{"b":9}`},
	}
	for _, r := range rows {
		if ok, err := st.InsertLedgerIgnore(ctx, r); err != nil || !ok {
			t.Fatalf("insert %v: %v", r, err)
		}
	}

	batch, err := st.GetLedgerBatch(ctx, "dev-a", []int64{5, 999, 1, 2, 1})
	if err != nil {
		t.Fatalf("GetLedgerBatch: %v", err)
	}
	if len(batch) != 3 || batch[1] == nil || batch[2] == nil || batch[5] == nil || batch[999] != nil {
		t.Fatalf("GetLedgerBatch keys wrong: %+v", batch)
	}
	if !batch[5].Confirmed || batch[1].Status != "success" || batch[2].ErrorCode != 5001 {
		t.Errorf("GetLedgerBatch values wrong: %+v / %+v", batch[5], batch[2])
	}
	// Must not return rows from another device with same seq.
	bBatch, err := st.GetLedgerBatch(ctx, "dev-a", []int64{9})
	if err != nil || len(bBatch) != 0 {
		t.Fatalf("GetLedgerBatch cross-device leak: %+v %v", bBatch, err)
	}

	// HasLedgerByServerID.
	if has, err := st.HasLedgerByServerID(ctx, "srv-a1"); err != nil || !has {
		t.Fatalf("HasLedgerByServerID(srv-a1): %v %v", has, err)
	}
	if has, err := st.HasLedgerByServerID(ctx, "srv-nonexistent"); err != nil || has {
		t.Fatalf("HasLedgerByServerID(unknown): %v %v", has, err)
	}
	if has, err := st.HasLedgerByServerID(ctx, ""); err != nil || has {
		t.Fatalf("HasLedgerByServerID('') must be false: %v %v", has, err)
	}

	// ListUnconfirmedLedgers ordering and filtering confirmed=1 out.
	unconf, err := st.ListUnconfirmedLedgers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var unconfKeys [][2]any
	for _, u := range unconf {
		if u.Confirmed {
			t.Errorf("ListUnconfirmedLedgers returned confirmed row: %+v", u)
		}
		unconfKeys = append(unconfKeys, [2]any{u.DeviceID, u.Seq})
	}
	wantUnconf := [][2]any{{"dev-a", int64(1)}, {"dev-a", int64(2)}, {"dev-b", int64(2)}, {"dev-b", int64(9)}}
	if !reflect.DeepEqual(unconfKeys, wantUnconf) {
		t.Errorf("unconfirmed order/keys: got %v want %v", unconfKeys, wantUnconf)
	}
	seqsA, err := st.ListUnconfirmedLedgerSeqsByDevice(ctx, "dev-a")
	if err != nil || !reflect.DeepEqual(seqsA, []int64{1, 2}) {
		t.Errorf("ListUnconfirmedLedgerSeqsByDevice(dev-a): %v %v", seqsA, err)
	}
	seqsNone, err := st.ListUnconfirmedLedgerSeqsByDevice(ctx, "dev-none")
	if err != nil || seqsNone == nil || len(seqsNone) != 0 {
		t.Errorf("empty seqs must be non-nil: %#v %v", seqsNone, err)
	}

	// MarkLedgerConfirmed updates ONLY given device + seqs.
	if err := st.MarkLedgerConfirmed(ctx, "dev-a", []int64{1}); err != nil {
		t.Fatal(err)
	}
	if l1, _ := st.GetLedger(ctx, "dev-a", 1); l1 == nil || !l1.Confirmed {
		t.Error("dev-a seq 1 should be confirmed")
	}
	if lA2, _ := st.GetLedger(ctx, "dev-a", 2); lA2 == nil || lA2.Confirmed {
		t.Error("dev-a seq 2 must remain unconfirmed")
	}
	if lB1, _ := st.GetLedger(ctx, "dev-b", 1); lB1 != nil {
		t.Error("sanity: dev-b has no seq 1")
	}

	// MarkLedgerConfirmedWhere status filter: only status='success' among seqs {2 (failed), 5 (success)}.
	if err := st.MarkLedgerConfirmedWhere(ctx, "dev-a", []int64{2, 5}, "success"); err != nil {
		t.Fatal(err)
	}
	if lA2, _ := st.GetLedger(ctx, "dev-a", 2); lA2 == nil || lA2.Confirmed {
		t.Error("MarkLedgerConfirmedWhere(status=success) must not confirm failed row seq 2")
	}
	if lA5, _ := st.GetLedger(ctx, "dev-a", 5); lA5 == nil || !lA5.Confirmed {
		t.Error("MarkLedgerConfirmedWhere(status=success) should confirm success row seq 5")
	}

	// MarkLedgerConfirmedInTx atomic rollback with caller tx.
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		if err := st.MarkLedgerConfirmedInTx(ctx, tx, "dev-b", []int64{2, 9}); err != nil {
			return err
		}
		return errors.New("rollback mark")
	})
	if err == nil {
		t.Fatal("expected rollback error")
	}
	if seqsB, _ := st.ListUnconfirmedLedgerSeqsByDevice(ctx, "dev-b"); !reflect.DeepEqual(seqsB, []int64{2, 9}) {
		t.Fatalf("MarkLedgerConfirmedInTx rollback failed: seqsB=%v", seqsB)
	}
	if err := st.WithTx(ctx, func(tx *sql.Tx) error {
		return st.MarkLedgerConfirmedInTx(ctx, tx, "dev-b", []int64{2})
	}); err != nil {
		t.Fatal(err)
	}
	if seqsB, _ := st.ListUnconfirmedLedgerSeqsByDevice(ctx, "dev-b"); !reflect.DeepEqual(seqsB, []int64{9}) {
		t.Fatalf("MarkLedgerConfirmedInTx commit got seqsB=%v", seqsB)
	}

	// Chunking >500 seqs for GetLedgerBatch and MarkLedgerConfirmed (600 extra rows).
	const extra = 600
	err = st.WithTx(ctx, func(tx *sql.Tx) error {
		for i := 1; i <= extra; i++ {
			if _, err := st.InsertLedgerIgnoreTx(ctx, tx, LedgerEntry{
				DeviceID: "dev-big", Seq: int64(1000 + i), Status: "success",
				AckBody: fmt.Sprintf(`{"i":%d}`, i),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("bulk insert 600: %v", err)
	}
	querySeqs := make([]int64, 0, extra+20)
	for i := 1; i <= extra; i++ {
		querySeqs = append(querySeqs, int64(1000+i))
	}
	for i := 1; i <= 20; i++ {
		querySeqs = append(querySeqs, int64(9000+i)) // missing seqs
	}
	bigMap, err := st.GetLedgerBatch(ctx, "dev-big", querySeqs)
	if err != nil || len(bigMap) != extra {
		t.Fatalf("chunked GetLedgerBatch: len=%d err=%v, want %d", len(bigMap), err, extra)
	}
	if err := st.MarkLedgerConfirmed(ctx, "dev-big", querySeqs); err != nil {
		t.Fatalf("chunked MarkLedgerConfirmed 620 seqs: %v", err)
	}
	if n := ledgerTestCount(t, st, `SELECT COUNT(*) FROM replay_ledger WHERE device_id='dev-big' AND confirmed=1`); n != extra {
		t.Fatalf("chunked MarkLedgerConfirmed confirmed count = %d, want %d", n, extra)
	}

	// Fresh store ListUnconfirmedLedgers returns non-nil empty slice.
	stEmpty, err := Open(filepath.Join(t.TempDir(), "empty.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer stEmpty.Close()
	if l, err := stEmpty.ListUnconfirmedLedgers(ctx); err != nil || l == nil || len(l) != 0 {
		t.Fatalf("fresh ListUnconfirmedLedgers: %#v %v", l, err)
	}
}
