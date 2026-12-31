package changes

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/state"
)

type c13PutRecord struct {
	key         string
	body        []byte
	contentType string
}

type c13FakeS3 struct {
	mu           sync.Mutex
	objects      map[string][]byte
	contentTypes map[string]string
	puts         []c13PutRecord
	deletes      []string
	pageSize     int
	listCalls    int
	pageFetches  int
	putErrFor    map[string]error
	listErr      error
	deleteErrFor map[string]error
}

func newC13FakeS3() *c13FakeS3 {
	return &c13FakeS3{
		objects:      make(map[string][]byte),
		contentTypes: make(map[string]string),
		putErrFor:    make(map[string]error),
		deleteErrFor: make(map[string]error),
	}
}

func (f *c13FakeS3) PutObject(_ context.Context, relKey string, body []byte, contentType string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err, ok := f.putErrFor[relKey]; ok && err != nil {
		return "", err
	}
	f.objects[relKey] = append([]byte(nil), body...)
	f.contentTypes[relKey] = contentType
	f.puts = append(f.puts, c13PutRecord{key: relKey, body: append([]byte(nil), body...), contentType: contentType})
	return "etag", nil
}

func (f *c13FakeS3) GetObject(_ context.Context, relKey string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.objects[relKey]
	if !ok {
		return nil, s3.ErrNotFound
	}
	return append([]byte(nil), b...), nil
}

func (f *c13FakeS3) DeleteObject(_ context.Context, relKey string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err, ok := f.deleteErrFor[relKey]; ok && err != nil {
		return err
	}
	f.deletes = append(f.deletes, relKey)
	delete(f.objects, relKey)
	return nil
}

// c13ListPage simulates one page fetch of the S3 LIST API.
func (f *c13FakeS3) c13ListPage(prefix, startAfter string, limit int) []s3.ObjectInfo {
	var all []string
	for k := range f.objects {
		if strings.HasPrefix(k, prefix) && k > startAfter {
			all = append(all, k)
		}
	}
	sort.Strings(all)
	if limit > 0 && len(all) > limit {
		all = all[:limit]
	}
	out := make([]s3.ObjectInfo, 0, len(all))
	for _, k := range all {
		out = append(out, s3.ObjectInfo{Key: k, Size: int64(len(f.objects[k]))})
	}
	return out
}

// ListObjects mirrors s3.Client.ListObjects: it paginates internally (in pages
// of f.pageSize when > 0) and returns the full relative-key result set.
func (f *c13FakeS3) ListObjects(_ context.Context, prefix string, startAfter string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listCalls++
	if f.listErr != nil {
		return nil, f.listErr
	}
	pageLimit := f.pageSize
	var result []s3.ObjectInfo
	for {
		page := f.c13ListPage(prefix, startAfter, pageLimit)
		f.pageFetches++
		result = append(result, page...)
		if pageLimit <= 0 || len(page) < pageLimit {
			break
		}
		startAfter = page[len(page)-1].Key
	}
	return result, nil
}

func c13OpenStore(t *testing.T) (string, *state.Store) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "state.db")
	st, err := state.Open(dbPath)
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return dbPath, st
}

func c13InsertLedger(t *testing.T, st *state.Store, dev string, seq int64, status, ackBody string, replayedAt int64, confirmed bool) {
	t.Helper()
	cval := 0
	if confirmed {
		cval = 1
	}
	_, err := st.DB().Exec(
		`INSERT INTO replay_ledger (device_id, seq, status, ack_body, replayed_at, confirmed)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		dev, seq, status, ackBody, replayedAt, cval)
	if err != nil {
		t.Fatalf("insert ledger: %v", err)
	}
}

func TestRepairMissingAcks_ReuploadsOnlyMissingUnconfirmed(t *testing.T) {
	ctx := context.Background()
	_, st := c13OpenStore(t)
	fake := newC13FakeS3()

	bodySuccess := `{"b":2, "a":1,"nested":{"z":9,"y":8}}`
	bodyFailed := `{"ok":false,"code":-1001,"msg":"no wallet"}`
	bodyConfirmed := `{"ok":true,"confirmed":true}`
	c13InsertLedger(t, st, "dev1", 1, "success", bodySuccess, 1700000001, false)
	c13InsertLedger(t, st, "dev1", 2, "failed", bodyFailed, 1700000002, false)
	c13InsertLedger(t, st, "dev1", 3, "success", bodyConfirmed, 1700000003, true)

	// Bucket already holds row 1's ack.
	if _, err := fake.PutObject(ctx, s3.AckKey("dev1", 1), []byte(bodySuccess), "application/json"); err != nil {
		t.Fatalf("seed ack: %v", err)
	}
	fake.puts = nil

	repaired, err := RepairMissingAcks(ctx, st, fake)
	if err != nil {
		t.Fatalf("RepairMissingAcks: %v", err)
	}
	if repaired != 1 {
		t.Fatalf("repaired = %d, want 1", repaired)
	}
	if len(fake.puts) != 1 {
		t.Fatalf("PUT count = %d, want 1 (%+v)", len(fake.puts), fake.puts)
	}
	gotPut := fake.puts[0]
	if gotPut.key != s3.AckKey("dev1", 2) {
		t.Fatalf("PUT key = %q, want %q", gotPut.key, s3.AckKey("dev1", 2))
	}
	if !bytes.Equal(gotPut.body, []byte(bodyFailed)) {
		t.Fatalf("PUT bytes = %q, want exact %q", gotPut.body, bodyFailed)
	}
	if gotPut.contentType != "application/json" {
		t.Fatalf("content type = %q, want application/json", gotPut.contentType)
	}

	// Second run: everything is now present in the bucket.
	repaired2, err := RepairMissingAcks(ctx, st, fake)
	if err != nil || repaired2 != 0 {
		t.Fatalf("second RepairMissingAcks = (%d, %v), want (0, nil)", repaired2, err)
	}
	if len(fake.puts) != 1 {
		t.Fatalf("total PUT count after second run = %d, want 1", len(fake.puts))
	}
}

func TestRepairMissingAcks_PaginatedList(t *testing.T) {
	ctx := context.Background()
	_, st := c13OpenStore(t)
	fake := newC13FakeS3()
	fake.pageSize = 100

	// 1200 historical ack objects in the bucket.
	for i := 1; i <= 1200; i++ {
		dev := fmt.Sprintf("dev%02d", (i%6)+1)
		key := s3.AckKey(dev, int64(i))
		fake.objects[key] = []byte(`{"ok":true}`)
	}
	// Two unconfirmed ledger rows whose acks exist on different pages:
	// pick keys that definitely belong to the 1200 seeded set.
	existingKeys := make([]string, 0, 1200)
	for k := range fake.objects {
		existingKeys = append(existingKeys, k)
	}
	sort.Strings(existingKeys)
	dev1, seq1, ok1 := s3.ParseAckKey(existingKeys[5])
	if !ok1 {
		t.Fatalf("parse seeded ack key %q failed", existingKeys[5])
	}
	dev2, seq2, _ := s3.ParseAckKey(existingKeys[1150])
	c13InsertLedger(t, st, dev1, seq1, "success", `{"ok":true}`, 1700000001, false)
	c13InsertLedger(t, st, dev2, seq2, "failed", `{"ok":false}`, 1700000002, false)
	// One unconfirmed row missing from the bucket.
	c13InsertLedger(t, st, "devMissing", 9001, "failed", `{"m":1}`, 1700000003, false)

	repaired, err := RepairMissingAcks(ctx, st, fake)
	if err != nil {
		t.Fatalf("RepairMissingAcks: %v", err)
	}
	if repaired != 1 {
		t.Fatalf("repaired = %d, want 1", repaired)
	}
	if fake.pageFetches < 13 {
		t.Fatalf("pageFetches = %d, want >= 13 (1201 keys / 100 per page)", fake.pageFetches)
	}
	if len(fake.puts) != 1 || fake.puts[0].key != s3.AckKey("devMissing", 9001) {
		t.Fatalf("unexpected PUTs: %+v", fake.puts)
	}
}

func TestRepairMissingAcks_PutFailureReturnsErrorAndProgress(t *testing.T) {
	ctx := context.Background()
	_, st := c13OpenStore(t)
	fake := newC13FakeS3()
	c13InsertLedger(t, st, "devA", 1, "success", `{"s":1}`, 1700000001, false)
	c13InsertLedger(t, st, "devA", 2, "success", `{"s":2}`, 1700000002, false)

	failKey := s3.AckKey("devA", 2)
	fake.putErrFor[failKey] = fmt.Errorf("injected 503")
	repaired, err := RepairMissingAcks(ctx, st, fake)
	if err == nil {
		t.Fatalf("expected PUT error")
	}
	if repaired != 1 {
		t.Fatalf("repaired before failure = %d, want 1", repaired)
	}
	// Clear fault and retry: already-repaired row is skipped by LIST.
	delete(fake.putErrFor, failKey)
	repaired2, err := RepairMissingAcks(ctx, st, fake)
	if err != nil || repaired2 != 1 {
		t.Fatalf("retry RepairMissingAcks = (%d, %v), want (1, nil)", repaired2, err)
	}
	if repaired+repaired2 != 2 {
		t.Fatalf("total repaired across retries = %d, want 2", repaired+repaired2)
	}
}

func TestMirrorDaemonState_MatchesBatchCursors(t *testing.T) {
	ctx := context.Background()
	_, st := c13OpenStore(t)
	fake := newC13FakeS3()

	if err := st.SetMetaInt(ctx, "last_issued_batch_seq", 42); err != nil {
		t.Fatalf("SetMetaInt: %v", err)
	}
	lastKey := "changes/000000000042-1700000000000.json"
	if err := st.SetMeta(ctx, "last_changes_key", lastKey); err != nil {
		t.Fatalf("SetMeta: %v", err)
	}
	issued, _, wantChangesKey, err := st.GetBatchCursors(ctx)
	if err != nil {
		t.Fatalf("GetBatchCursors: %v", err)
	}

	before := time.Now().Unix()
	if err := MirrorDaemonState(ctx, st, fake, 7); err != nil {
		t.Fatalf("MirrorDaemonState: %v", err)
	}
	after := time.Now().Unix()

	raw, err := fake.GetObject(ctx, s3.DaemonStateKey())
	if err != nil {
		t.Fatalf("GetObject daemon_state.json: %v", err)
	}
	var ds protocol.DaemonStateFile
	if err := json.Unmarshal(raw, &ds); err != nil {
		t.Fatalf("unmarshal DaemonStateFile: %v", err)
	}
	if ds.V != 1 || ds.Epoch != 7 || ds.LastIssuedBatchSeq != issued || ds.LastChangesKey != wantChangesKey {
		t.Fatalf("DaemonStateFile = %+v, want V=1 Epoch=7 Issued=%d Key=%q", ds, issued, wantChangesKey)
	}
	if ds.UpdatedAt < before || ds.UpdatedAt > after {
		t.Fatalf("UpdatedAt = %d, want in [%d, %d]", ds.UpdatedAt, before, after)
	}
	if fake.contentTypes[s3.DaemonStateKey()] != "application/json" {
		t.Fatalf("daemon_state.json content type = %q", fake.contentTypes[s3.DaemonStateKey()])
	}
}

func c13Gunzip(t *testing.T, data []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer zr.Close()
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("gunzip read: %v", err)
	}
	return out
}

func TestBackupStateDB_DailyGuardSignatureAndIntegrity(t *testing.T) {
	ctx := context.Background()
	dbPath, st := c13OpenStore(t)
	fake := newC13FakeS3()

	c13InsertLedger(t, st, "devB", 10, "success", `{"ok":true}`, 1700000100, true)
	t0 := time.Date(2026, 12, 31, 8, 0, 0, 0, time.UTC)

	backed, err := BackupStateDBIfDue(ctx, st, dbPath, fake, t0)
	if err != nil || !backed {
		t.Fatalf("first BackupStateDBIfDue = (%v, %v), want (true, nil)", backed, err)
	}
	relKey := "daemon-backup/state-" + t0.Format("2006-01-02") + ".db.gz"
	gzBytes, err := fake.GetObject(ctx, relKey)
	if err != nil {
		t.Fatalf("GetObject %s: %v", relKey, err)
	}
	snapPath := filepath.Join(t.TempDir(), "verify.db")
	if err := os.WriteFile(snapPath, c13Gunzip(t, gzBytes), 0o600); err != nil {
		t.Fatalf("write unzipped snapshot: %v", err)
	}
	vdb, err := sql.Open("sqlite3", snapPath)
	if err != nil {
		t.Fatalf("sql.Open snapshot: %v", err)
	}
	defer vdb.Close()
	var integrity string
	if err := vdb.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("PRAGMA integrity_check = %q, %v", integrity, err)
	}
	var cnt int
	if err := vdb.QueryRow(`SELECT COUNT(*) FROM replay_ledger WHERE device_id='devB' AND seq=10`).Scan(&cnt); err != nil || cnt != 1 {
		t.Fatalf("backup missing ledger row: cnt=%d err=%v", cnt, err)
	}

	// 5 minutes later: skipped by 24h guard.
	backed, err = BackupStateDBIfDue(ctx, st, dbPath, fake, t0.Add(5*time.Minute))
	if err != nil || backed {
		t.Fatalf("5min later BackupStateDBIfDue = (%v, %v), want (false, nil)", backed, err)
	}
	if len(fake.puts) != 1 {
		t.Fatalf("PUT count after 5min = %d, want 1", len(fake.puts))
	}

	// last_backup_at set to 25h ago relative to next check, no data change -> skipped.
	now2 := t0.Add(30 * time.Hour)
	lastAt := now2.Add(-25 * time.Hour).Unix()
	if err := st.SetMeta(ctx, "last_backup_at", strconv.FormatInt(lastAt, 10)); err != nil {
		t.Fatalf("SetMeta last_backup_at: %v", err)
	}
	backed, err = BackupStateDBIfDue(ctx, st, dbPath, fake, now2)
	if err != nil || backed {
		t.Fatalf("25h unchanged BackupStateDBIfDue = (%v, %v), want (false, nil)", backed, err)
	}
	if len(fake.puts) != 1 {
		t.Fatalf("PUT count after unchanged check = %d, want 1", len(fake.puts))
	}

	// Insert a new ledger record -> signature changes -> backup runs.
	c13InsertLedger(t, st, "devB", 11, "success", `{"ok":true}`, 1700000200, false)
	backed, err = BackupStateDBIfDue(ctx, st, dbPath, fake, now2)
	if err != nil || !backed {
		t.Fatalf("after insert BackupStateDBIfDue = (%v, %v), want (true, nil)", backed, err)
	}
	if len(fake.puts) != 2 {
		t.Fatalf("PUT count after new ledger row = %d, want 2", len(fake.puts))
	}
	wantLastAt := strconv.FormatInt(now2.Unix(), 10)
	if got, _, _ := st.GetMeta(ctx, "last_backup_at"); got != wantLastAt {
		t.Fatalf("last_backup_at = %q, want %q", got, wantLastAt)
	}
}

func TestBackupStateDB_RetentionAndFailureKeepsMeta(t *testing.T) {
	ctx := context.Background()
	dbPath, st := c13OpenStore(t)
	fake := newC13FakeS3()

	// Seed 9 old dated backups (plus 1 new = 10 keys, so 3 oldest are pruned to
	// leave exactly 7) and non-matching keys that must never be deleted.
	var seededOld []string
	for day := 1; day <= 9; day++ {
		k := fmt.Sprintf("daemon-backup/state-2026-01-%02d.db.gz", day)
		seededOld = append(seededOld, k)
		fake.objects[k] = []byte("old")
	}
	nonMatching := []string{
		"daemon-backup/notes.txt",
		"daemon-backup/state-2026-01-09.txt",
		"daemon-backup/state-bad.db.gz.tmp",
	}
	for _, k := range nonMatching {
		fake.objects[k] = []byte("keep")
	}

	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	// First attempt fails on PUT: meta must not advance and nothing deleted.
	failKey := "daemon-backup/state-" + now.Format("2006-01-02") + ".db.gz"
	fake.putErrFor[failKey] = fmt.Errorf("bucket unavailable")
	backed, err := BackupStateDBIfDue(ctx, st, dbPath, fake, now)
	if err == nil || backed {
		t.Fatalf("failed PUT BackupStateDBIfDue = (%v, %v), want (false, err)", backed, err)
	}
	if v, _, _ := st.GetMeta(ctx, "last_backup_at"); v != "" {
		t.Fatalf("last_backup_at set on failed upload: %q", v)
	}
	if len(fake.deletes) != 0 {
		t.Fatalf("deletes happened on failed upload: %v", fake.deletes)
	}
	delete(fake.putErrFor, failKey)

	// Retry succeeds: 10 dated backups -> delete 3 oldest, keep newest 7.
	backed, err = BackupStateDBIfDue(ctx, st, dbPath, fake, now)
	if err != nil || !backed {
		t.Fatalf("retry BackupStateDBIfDue = (%v, %v), want (true, nil)", backed, err)
	}
	if len(fake.deletes) != 3 || !c13SameStrings(fake.deletes, seededOld[:3]) {
		t.Fatalf("deleted keys = %v, want %v", fake.deletes, seededOld[:3])
	}
	objs, err := fake.ListObjects(ctx, "daemon-backup/", "")
	if err != nil {
		t.Fatalf("ListObjects: %v", err)
	}
	var datedLeft []string
	for _, o := range objs {
		if strings.HasPrefix(o.Key, "daemon-backup/state-") && strings.HasSuffix(o.Key, ".db.gz") {
			datedLeft = append(datedLeft, o.Key)
		}
	}
	if len(datedLeft) != 7 {
		t.Fatalf("remaining dated backups = %d (%v), want 7", len(datedLeft), datedLeft)
	}
	for _, wantKeep := range append(seededOld[3:], failKey) {
		if _, ok := fake.objects[wantKeep]; !ok {
			t.Fatalf("expected %s to be retained", wantKeep)
		}
	}
	for _, k := range nonMatching {
		if _, ok := fake.objects[k]; !ok {
			t.Fatalf("non-matching key %s was deleted", k)
		}
	}
}

func c13SameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
