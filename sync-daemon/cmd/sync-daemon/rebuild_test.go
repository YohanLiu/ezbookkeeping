package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sync-daemon/internal/changes"
	"sync-daemon/internal/config"
	"sync-daemon/internal/daemon"
	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/replay"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// memS3 is a pure in-memory s3.API fake with optional fault injection.
type memS3 struct {
	mu            sync.Mutex
	objects       map[string][]byte
	refuseDeleteP string
	ignoreDeleteP string
}

func newMemS3() *memS3 {
	return &memS3{objects: make(map[string][]byte)}
}

func (m *memS3) PutObject(_ context.Context, relKey string, body []byte, _ string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := append([]byte(nil), body...)
	m.objects[relKey] = cp
	return fmt.Sprintf("\"etag-%d\"", len(cp)), nil
}

func (m *memS3) GetObject(_ context.Context, relKey string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.objects[relKey]
	if !ok {
		return nil, fmt.Errorf("%w: %s", s3.ErrNotFound, relKey)
	}
	return append([]byte(nil), b...), nil
}

func (m *memS3) DeleteObject(_ context.Context, relKey string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.refuseDeleteP != "" && strings.HasPrefix(relKey, m.refuseDeleteP) {
		return errors.New("injected delete refusal")
	}
	if m.ignoreDeleteP != "" && strings.HasPrefix(relKey, m.ignoreDeleteP) {
		return nil
	}
	delete(m.objects, relKey)
	return nil
}

func (m *memS3) ListObjects(_ context.Context, relPrefix string, startAfterRel string) ([]s3.ObjectInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []s3.ObjectInfo
	for k, v := range m.objects {
		if !strings.HasPrefix(k, relPrefix) {
			continue
		}
		if startAfterRel != "" && k <= startAfterRel {
			continue
		}
		out = append(out, s3.ObjectInfo{Key: k, Size: int64(len(v))})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

func (m *memS3) putJSON(t *testing.T, key string, v any) {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal %s: %v", key, err)
	}
	if _, err := m.PutObject(context.Background(), key, b, "application/json"); err != nil {
		t.Fatalf("put %s: %v", key, err)
	}
}

func (m *memS3) mustGet(t *testing.T, key string) []byte {
	t.Helper()
	b, err := m.GetObject(context.Background(), key)
	if err != nil {
		t.Fatalf("get %s: %v", key, err)
	}
	return b
}

func (m *memS3) listKeys(t *testing.T, prefix string) []string {
	t.Helper()
	objs, err := m.ListObjects(context.Background(), prefix, "")
	if err != nil {
		t.Fatalf("list %s: %v", prefix, err)
	}
	keys := make([]string, 0, len(objs))
	for _, o := range objs {
		keys = append(keys, o.Key)
	}
	return keys
}

// createMirrorProdDB creates a temporary SQLite production DB containing all 10
// mirror tables defined by snapshot.TableSpecs.
func createMirrorProdDB(t *testing.T) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "prod.db")
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatalf("open prod db: %v", err)
	}
	db.SetMaxOpenConns(1)
	for _, spec := range snapshot.AllTableSpecs() {
		if _, err := db.Exec(snapshot.CreateTableDDL(spec)); err != nil {
			db.Close()
			t.Fatalf("create table %s: %v", spec.Name, err)
		}
	}
	t.Cleanup(func() { _ = db.Close() })
	return path, db
}

func gunzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	gz, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	defer gz.Close()
	out, err := io.ReadAll(gz)
	if err != nil {
		t.Fatalf("gunzip read: %v", err)
	}
	return out
}

func gzipToFile(t *testing.T, srcDB, dstGz string) {
	t.Helper()
	tmpSnap := filepath.Join(t.TempDir(), "snap.db")
	if err := snapshot.OnlineBackupSQLite(srcDB, tmpSnap); err != nil {
		t.Fatalf("online backup: %v", err)
	}
	raw, err := os.ReadFile(tmpSnap)
	if err != nil {
		t.Fatalf("read snapshot: %v", err)
	}
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write(raw); err != nil {
		t.Fatalf("gzip write: %v", err)
	}
	if err := gw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	if err := os.WriteFile(dstGz, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("write gz: %v", err)
	}
}

func insertLedgerRow(t *testing.T, store *state.Store, dev string, seq int64, ackBody string) {
	t.Helper()
	_, err := store.DB().Exec(`INSERT INTO replay_ledger
		(device_id, seq, local_id, status, row_ids_json, ack_body, replayed_at)
		VALUES (?, ?, '-1', 'success', '{}', ?, 1700000000)`, dev, seq, ackBody)
	if err != nil {
		t.Fatalf("insert ledger: %v", err)
	}
}

func TestRebuildStateFromScratch_FullFlow(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	fixedNow := time.Date(2026, 12, 31, 12, 34, 56, 0, time.UTC)
	dateStr := fixedNow.Format("2006-01-02")

	// Old state.db with distinct marker + fake -wal / -shm sidecars.
	oldStore, err := state.Open(filepath.Join(stateDir, "state.db"))
	if err != nil {
		t.Fatalf("open old state.db: %v", err)
	}
	if err := oldStore.SetMeta(ctx, "old_marker", "must-be-archived"); err != nil {
		t.Fatalf("set old meta: %v", err)
	}
	insertLedgerRow(t, oldStore, "olddev", 7, `{"old":true}`)
	if err := oldStore.Close(); err != nil {
		t.Fatalf("close old store: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "state.db-wal"), []byte("STALE-WAL-SECRET"), 0o600); err != nil {
		t.Fatalf("write fake wal: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "state.db-shm"), []byte("STALE-SHM"), 0o600); err != nil {
		t.Fatalf("write fake shm: %v", err)
	}

	// Production DB with a couple of baseline rows.
	prodPath, prodDB := createMirrorProdDB(t)
	if _, err := prodDB.Exec(`INSERT INTO account (account_id, uid, name, balance) VALUES (1, 10001, 'Cash', 500)`); err != nil {
		t.Fatalf("insert account: %v", err)
	}
	if _, err := prodDB.Exec(`INSERT INTO "user" (uid, username) VALUES (10001, 'tester')`); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	if _, err := prodDB.Exec(`INSERT INTO "transaction" (transaction_id, uid, comment) VALUES (10, 10001, 'existing')`); err != nil {
		t.Fatalf("insert tx: %v", err)
	}
	loadSnap := daemon.NewDefaultLoadSnapshot(prodPath)
	bootSnap, err := loadSnap(ctx)
	if err != nil {
		t.Fatalf("load boot snapshot: %v", err)
	}
	expectedHashCount := 0
	for _, recs := range bootSnap {
		expectedHashCount += len(recs)
	}
	if expectedHashCount < 3 {
		t.Fatalf("expected at least 3 baseline rows, got %d", expectedHashCount)
	}

	// Bucket fixture.
	bucket := newMemS3()
	out1 := []byte(`{"outbox":"one","seq":1}`)
	out2 := []byte(`{"outbox":"two","seq":2}`)
	_, _ = bucket.PutObject(ctx, "outbox/dev1/000000000001.json", out1, "application/json")
	_, _ = bucket.PutObject(ctx, "outbox/dev2/000000000002.json", out2, "application/json")
	_, _ = bucket.PutObject(ctx, "acks/dev1/000000000001.json", []byte(`{"ack":1}`), "application/json")
	_, _ = bucket.PutObject(ctx, "confirm/dev1/1700000000000-abcd.json", []byte(`{"confirm":1}`), "application/json")
	bucket.putJSON(t, s3.DaemonStateKey(), protocol.DaemonStateFile{
		V: 1, Epoch: 2, LastIssuedBatchSeq: 500, LastChangesKey: "changes/000000000500-1699999999999.json", UpdatedAt: 1700000000,
	})
	// max changes batchSeq = 620, plus a lower one and a non-standard file.
	bucket.putJSON(t, s3.ChangesKey(620, 1700000000000), protocol.ChangeEnvelope{V: 1, Epoch: 2, BatchSeq: 620})
	bucket.putJSON(t, s3.ChangesKey(610, 1700000000000), protocol.ChangeEnvelope{V: 1, Epoch: 2, BatchSeq: 610})
	_, _ = bucket.PutObject(ctx, "changes/not-a-batch.json", []byte(`{}`), "application/json")
	bucket.putJSON(t, s3.ManifestKey(), protocol.Manifest{
		V: 1, UID: "10001", Epoch: 2, SchemaVersion: 1, BootstrapKey: "snapshot/bootstrap-1699999999000.json.gz", UpdatedAt: 1700000000,
	})

	summary, err := RebuildStateFromScratch(ctx, RebuildDeps{
		StateDir:     stateDir,
		S3:           bucket,
		LoadSnapshot: loadSnap,
		UID:          "fallback-uid",
		Now:          func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("RebuildStateFromScratch: %v", err)
	}
	if summary.OldEpoch != 2 || summary.NewEpoch != 3 || summary.BaselineBatchSeq != 1620 ||
		summary.QuarantinedOutboxCount != 2 || summary.ClearedAckConfirmCount != 2 {
		t.Fatalf("unexpected summary: %+v", summary)
	}

	// 1. Bucket prefixes outbox/, acks/, confirm/ all empty.
	for _, prefix := range []string{"outbox/", "acks/", "confirm/"} {
		if keys := bucket.listKeys(t, prefix); len(keys) != 0 {
			t.Fatalf("expected empty %s, got %v", prefix, keys)
		}
	}
	// Quarantine copies exist under quarantine/<date>/outbox/... with identical bytes.
	q1 := "quarantine/" + dateStr + "/outbox/dev1/000000000001.json"
	q2 := "quarantine/" + dateStr + "/outbox/dev2/000000000002.json"
	if !bytes.Equal(bucket.mustGet(t, q1), out1) || !bytes.Equal(bucket.mustGet(t, q2), out2) {
		t.Fatalf("quarantined outbox contents mismatch")
	}

	// Local rebuild-backup-* holds acks/ and confirm/ copies with 0600 perms.
	entries, err := os.ReadDir(stateDir)
	if err != nil {
		t.Fatalf("read stateDir: %v", err)
	}
	var backupDirs []string
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), "rebuild-backup-") {
			backupDirs = append(backupDirs, filepath.Join(stateDir, e.Name()))
		}
	}
	if len(backupDirs) != 1 {
		t.Fatalf("expected 1 rebuild-backup dir, got %v", backupDirs)
	}
	for rel, want := range map[string][]byte{
		"acks/dev1/000000000001.json":          []byte(`{"ack":1}`),
		"confirm/dev1/1700000000000-abcd.json": []byte(`{"confirm":1}`),
	} {
		p := filepath.Join(backupDirs[0], filepath.FromSlash(rel))
		b, rerr := os.ReadFile(p)
		if rerr != nil {
			t.Fatalf("read local backup %s: %v", p, rerr)
		}
		if !bytes.Equal(b, want) {
			t.Fatalf("local backup content mismatch for %s: %s", rel, b)
		}
		info, serr := os.Stat(p)
		if serr != nil {
			t.Fatalf("stat %s: %v", p, serr)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("local backup file mode = %o, want 600", perm)
		}
	}

	// Old state.db / fake WAL renamed aside and absent from active filenames.
	archives, _ := filepath.Glob(filepath.Join(stateDir, "state.db.pre-rebuild-*"))
	if len(archives) != 3 {
		t.Fatalf("expected 3 archived files (db/-wal/-shm), got %v", archives)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "state.db-wal")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old state.db-wal should have been renamed away, stat err=%v", err)
	}
	var foundWAL bool
	for _, a := range archives {
		if strings.HasSuffix(a, "-wal") {
			b, _ := os.ReadFile(a)
			if string(b) == "STALE-WAL-SECRET" {
				foundWAL = true
			}
		}
	}
	if !foundWAL {
		t.Fatalf("archived -wal file with original payload not found among %v", archives)
	}

	// New manifest epoch=3 and bootstrapKey updated.
	var m protocol.Manifest
	if err := json.Unmarshal(bucket.mustGet(t, s3.ManifestKey()), &m); err != nil {
		t.Fatalf("parse new manifest: %v", err)
	}
	if m.Epoch != 3 || m.BootstrapKey == "" || m.BootstrapKey == "snapshot/bootstrap-1699999999000.json.gz" || m.UID != "10001" {
		t.Fatalf("unexpected new manifest: %+v", m)
	}

	// New bootstrap envelope checks.
	envBytes := gunzipBytes(t, bucket.mustGet(t, m.BootstrapKey))
	var env protocol.BootstrapEnvelope
	if err := json.Unmarshal(envBytes, &env); err != nil {
		t.Fatalf("parse bootstrap envelope: %v", err)
	}
	if env.Epoch != 3 || env.BatchSeq != 1620 || env.LastChangesKey != "" || len(env.Tables["transaction"]) != len(bootSnap["transaction"]) {
		t.Fatalf("unexpected bootstrap envelope: epoch=%d batchSeq=%d lastKey=%q txRows=%d", env.Epoch, env.BatchSeq, env.LastChangesKey, len(env.Tables["transaction"]))
	}

	// Open new state.db and verify cursors, meta, baseline hashes and empty ledger.
	newStore, err := state.Open(filepath.Join(stateDir, "state.db"))
	if err != nil {
		t.Fatalf("open rebuilt state.db: %v", err)
	}
	defer newStore.Close()

	issued, published, lastKey, err := newStore.GetBatchCursors(ctx)
	if err != nil {
		t.Fatalf("get cursors: %v", err)
	}
	if issued != 1620 || published != 1620 || lastKey != "" {
		t.Fatalf("cursors = (%d, %d, %q), want (1620, 1620, \"\")", issued, published, lastKey)
	}
	if v, ok, _ := newStore.GetMeta(ctx, "state_db_restored_from_backup"); !ok || v != "false" {
		t.Fatalf("state_db_restored_from_backup = %q ok=%v, want \"false\"", v, ok)
	}
	if _, ok, _ := newStore.GetMeta(ctx, "old_marker"); ok {
		t.Fatalf("old_marker leaked into rebuilt state.db")
	}
	var hashRows, ledgerRows int
	if err := newStore.DB().QueryRow(`SELECT COUNT(*) FROM snapshot_row_hash`).Scan(&hashRows); err != nil {
		t.Fatal(err)
	}
	if err := newStore.DB().QueryRow(`SELECT COUNT(*) FROM replay_ledger`).Scan(&ledgerRows); err != nil {
		t.Fatal(err)
	}
	if hashRows != expectedHashCount {
		t.Fatalf("snapshot_row_hash count = %d, want %d", hashRows, expectedHashCount)
	}
	if ledgerRows != 0 {
		t.Fatalf("replay_ledger should be empty after rebuild, got %d rows", ledgerRows)
	}

	// Subsequent normal diff after inserting 1 new transaction: batchSeq 1621 with ONLY that row.
	if _, err := prodDB.Exec(`INSERT INTO "transaction" (transaction_id, uid, comment) VALUES (11, 10001, 'only-new-tx')`); err != nil {
		t.Fatalf("insert new tx: %v", err)
	}
	snap2, err := loadSnap(ctx)
	if err != nil {
		t.Fatalf("load snap2: %v", err)
	}
	pubDeps := changes.PublisherDeps{Store: newStore, S3: bucket, Epoch: 3, Now: func() time.Time { return fixedNow.Add(time.Second) }}
	publishedOK, batchSeq, err := changes.PublishChanges(ctx, pubDeps, snap2, nil)
	if err != nil || !publishedOK {
		t.Fatalf("PublishChanges: published=%v batchSeq=%d err=%v", publishedOK, batchSeq, err)
	}
	if batchSeq != 1621 {
		t.Fatalf("new batchSeq = %d, want 1621 (strictly > bootstrap cursor 1620)", batchSeq)
	}
	_, _, lastChangesKey, err := newStore.GetBatchCursors(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var chEnv protocol.ChangeEnvelope
	if err := json.Unmarshal(bucket.mustGet(t, lastChangesKey), &chEnv); err != nil {
		t.Fatal(err)
	}
	if chEnv.BatchSeq != 1621 || chEnv.Epoch != 3 {
		t.Fatalf("unexpected changes envelope header: batchSeq=%d epoch=%d", chEnv.BatchSeq, chEnv.Epoch)
	}
	if len(chEnv.Rows) != 1 || chEnv.Rows[0].Table != "transaction" || chEnv.Rows[0].RecordID != "11" {
		t.Fatalf("expected single incremental diff for transaction/11, got %+v", chEnv.Rows)
	}
}

func TestRebuildStateFromScratch_LockBusy(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	oldStore, err := state.Open(filepath.Join(stateDir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	_ = oldStore.SetMeta(ctx, "marker", "keep-me")
	_ = oldStore.Close()

	bucket := newMemS3()
	bucket.putJSON(t, s3.ManifestKey(), protocol.Manifest{V: 1, UID: "1", Epoch: 2, SchemaVersion: 1})
	_, _ = bucket.PutObject(ctx, "outbox/dev1/000000000001.json", []byte(`{"keep":1}`), "application/json")

	held, err := daemon.AcquireLock(stateDir)
	if err != nil {
		t.Fatalf("external AcquireLock: %v", err)
	}
	defer held.Release()

	_, err = RebuildStateFromScratch(ctx, RebuildDeps{
		StateDir: stateDir,
		S3:       bucket,
		LoadSnapshot: func(context.Context) (snapshot.Snapshot, error) {
			return snapshot.Snapshot{}, nil
		},
	})
	if !errors.Is(err, ErrLockBusy) || !daemon.IsLockBusy(err) {
		t.Fatalf("expected ErrLockBusy, got %v", err)
	}
	if got := bucket.listKeys(t, "outbox/"); len(got) != 1 {
		t.Fatalf("outbox modified despite lock contention: %v", got)
	}
	if got := bucket.listKeys(t, "quarantine/"); len(got) != 0 {
		t.Fatalf("quarantine written despite lock contention: %v", got)
	}
	var m protocol.Manifest
	_ = json.Unmarshal(bucket.mustGet(t, s3.ManifestKey()), &m)
	if m.Epoch != 2 {
		t.Fatalf("manifest epoch changed to %d", m.Epoch)
	}
	archives, _ := filepath.Glob(filepath.Join(stateDir, "state.db.pre-rebuild-*"))
	if len(archives) != 0 {
		t.Fatalf("state.db renamed despite lock busy: %v", archives)
	}
}

func TestRebuildStateFromScratch_AbortOnResidueAndMissingManifest(t *testing.T) {
	ctx := context.Background()

	t.Run("relist non-empty aborts before touching state.db or manifest", func(t *testing.T) {
		stateDir := t.TempDir()
		oldStore, err := state.Open(filepath.Join(stateDir, "state.db"))
		if err != nil {
			t.Fatal(err)
		}
		_ = oldStore.SetMeta(ctx, "keep", "yes")
		_ = oldStore.Close()

		bucket := newMemS3()
		bucket.ignoreDeleteP = "outbox/"
		bucket.putJSON(t, s3.ManifestKey(), protocol.Manifest{V: 1, UID: "1", Epoch: 5, SchemaVersion: 1})
		_, _ = bucket.PutObject(ctx, "outbox/dev1/000000000009.json", []byte(`{"stubborn":true}`), "application/json")

		_, err = RebuildStateFromScratch(ctx, RebuildDeps{
			StateDir: stateDir,
			S3:       bucket,
			LoadSnapshot: func(context.Context) (snapshot.Snapshot, error) {
				return snapshot.Snapshot{}, nil
			},
		})
		if err == nil || !strings.Contains(err.Error(), "still non-empty") {
			t.Fatalf("expected non-empty abort error, got %v", err)
		}
		archives, _ := filepath.Glob(filepath.Join(stateDir, "state.db.pre-rebuild-*"))
		if len(archives) != 0 {
			t.Fatalf("state.db was renamed despite bucket residue: %v", archives)
		}
		var m protocol.Manifest
		_ = json.Unmarshal(bucket.mustGet(t, s3.ManifestKey()), &m)
		if m.Epoch != 5 {
			t.Fatalf("manifest epoch modified despite abort: %d", m.Epoch)
		}
	})

	t.Run("missing manifest 404 defaults oldEpoch=1 and uses deps.UID", func(t *testing.T) {
		stateDir := t.TempDir()
		bucket := newMemS3()
		bucket.putJSON(t, s3.ChangesKey(12, 1700000000000), protocol.ChangeEnvelope{V: 1, Epoch: 1, BatchSeq: 12})
		s := snapshot.Snapshot{}
		for _, name := range snapshot.TableNames {
			s[name] = map[string]snapshot.RowData{}
		}
		sum, err := RebuildStateFromScratch(ctx, RebuildDeps{
			StateDir: stateDir,
			S3:       bucket,
			LoadSnapshot: func(context.Context) (snapshot.Snapshot, error) {
				return s, nil
			},
			UID: "4242",
		})
		if err != nil {
			t.Fatalf("rebuild without manifest: %v", err)
		}
		if sum.OldEpoch != 1 || sum.NewEpoch != 2 || sum.BaselineBatchSeq != 1012 {
			t.Fatalf("unexpected summary: %+v", sum)
		}
		var m protocol.Manifest
		_ = json.Unmarshal(bucket.mustGet(t, s3.ManifestKey()), &m)
		if m.Epoch != 2 || m.UID != "4242" {
			t.Fatalf("unexpected manifest: %+v", m)
		}
	})
}

type countingAPI struct {
	addCalls atomic.Int32
}

func (c *countingAPI) AddTransaction(context.Context, []byte, int) ezapi.Result {
	c.addCalls.Add(1)
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}
func (c *countingAPI) UploadPicture(context.Context, string, []byte, string) ezapi.Result {
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}
func (c *countingAPI) RemoveUnusedPicture(context.Context, []string) ezapi.Result {
	return ezapi.Result{Outcome: ezapi.OutcomeSuccess, StatusCode: 200}
}

func TestRestoreStateFromBackup_AndClearFlag_WithC08(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	dbPath := filepath.Join(stateDir, "state.db")

	store, err := state.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	insertLedgerRow(t, store, "devSpecial", 42, `{"specialLedger":"keep-me"}`)
	_ = store.SetMetaInt(ctx, "last_issued_batch_seq", 77)
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	backupGz := filepath.Join(t.TempDir(), "state-2026-12-31.db.gz")
	gzipToFile(t, dbPath, backupGz)

	// Mutate state.db after backup + leave a dirty fake -wal next to it.
	store2, err := state.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	insertLedgerRow(t, store2, "devLater", 99, `{"later":true}`)
	_ = store2.Close()
	if err := os.WriteFile(dbPath+"-wal", []byte("DIRTY-WAL-FRAMES"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := RestoreStateFromBackup(ctx, stateDir, backupGz); err != nil {
		t.Fatalf("RestoreStateFromBackup: %v", err)
	}

	// Archived before-restore db and wal exist and hold pre-restore data.
	archives, _ := filepath.Glob(filepath.Join(stateDir, "state.db.before-restore-*"))
	if len(archives) < 2 {
		t.Fatalf("expected before-restore archived db and -wal, got %v", archives)
	}
	walArchived := false
	for _, a := range archives {
		if strings.HasSuffix(a, "-wal") {
			b, _ := os.ReadFile(a)
			if string(b) == "DIRTY-WAL-FRAMES" {
				walArchived = true
			}
		}
	}
	if !walArchived {
		t.Fatalf("dirty -wal was not archived safely: %v", archives)
	}

	rStore, err := state.Open(dbPath)
	if err != nil {
		t.Fatalf("open restored store: %v", err)
	}
	defer rStore.Close()

	led, err := rStore.GetLedger(ctx, "devSpecial", 42)
	if err != nil || led == nil || led.AckBody != `{"specialLedger":"keep-me"}` {
		t.Fatalf("special ledger row not restored: led=%+v err=%v", led, err)
	}
	if later, err := rStore.GetLedger(ctx, "devLater", 99); err != nil || later != nil {
		t.Fatalf("post-backup ledger row should not exist after restore: %+v err=%v", later, err)
	}
	restored, err := rStore.IsStateDBRestoredFromBackup(ctx)
	if err != nil || !restored {
		t.Fatalf("IsStateDBRestoredFromBackup = %v, %v; want true", restored, err)
	}
	if v, _, _ := rStore.GetMeta(ctx, "state_db_restored_from_backup"); v != "true" {
		t.Fatalf("meta value = %q, want \"true\"", v)
	}

	// C08 logic entry: residual unledgered outbox must NOT be POSTed, instead goes unknown.
	bucket := newMemS3()
	env := protocol.OutboxEnvelope{
		V: 1, Epoch: 1, DeviceID: "devUnhit", Seq: 5, LocalID: "-5", ClientSessionID: "cs-unhit-1",
		CreatedAt: 1700000000,
		Payload: map[string]any{
			"type": 2, "time": 1700000000, "amount": 12.5, "categoryId": "10",
			"sourceAccountId": "1", "clientSessionId": "cs-unhit-1", "pictureIds": []any{},
		},
	}
	envBytes, _ := json.Marshal(env)
	_, _ = bucket.PutObject(ctx, s3.OutboxKey("devUnhit", 5), envBytes, "application/json")

	spy := &countingAPI{}
	_, err = replay.RunReplayStage(ctx, replay.ReplayDeps{
		Store: rStore, S3: bucket, API: spy,
		LoadSnapshot: func(context.Context) (snapshot.Snapshot, error) { return snapshot.Snapshot{}, nil },
		Epoch:        1,
		Now:          func() int64 { return 1700000100 },
	})
	if err != nil {
		t.Fatalf("RunReplayStage in restored mode: %v", err)
	}
	if calls := spy.addCalls.Load(); calls != 0 {
		t.Fatalf("restored-from-backup mode POSTed %d transactions, want 0", calls)
	}
	inf, err := rStore.GetInFlight(ctx, "devUnhit", 5)
	if err != nil || inf == nil || inf.State != protocol.StateUnknown {
		t.Fatalf("expected unknown in_flight row for unledgered outbox, got %+v err=%v", inf, err)
	}
	if err := rStore.Close(); err != nil {
		t.Fatal(err)
	}

	// ClearRestoredFlag flips meta back to "false".
	if err := ClearRestoredFlag(ctx, stateDir); err != nil {
		t.Fatalf("ClearRestoredFlag: %v", err)
	}
	checkStore, err := state.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer checkStore.Close()
	if flag, err := checkStore.IsStateDBRestoredFromBackup(ctx); err != nil || flag {
		t.Fatalf("flag after ClearRestoredFlag = %v err=%v, want false", flag, err)
	}
	if v, _, _ := checkStore.GetMeta(ctx, "state_db_restored_from_backup"); v != "false" {
		t.Fatalf("meta after clear = %q, want \"false\"", v)
	}
}

func TestRestoreStateFromBackup_LockBusyAndCorruptGz(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	dbPath := filepath.Join(stateDir, "state.db")
	store, err := state.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	insertLedgerRow(t, store, "keepdev", 1, `{"keep":1}`)
	_ = store.Close()

	// Corrupt (non-gzip) backup file: must fail BEFORE touching existing state.db.
	badGz := filepath.Join(t.TempDir(), "bad.db.gz")
	if err := os.WriteFile(badGz, []byte("not gzip at all"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := RestoreStateFromBackup(ctx, stateDir, badGz); err == nil {
		t.Fatal("expected error on non-gzip backup")
	}
	// Lock busy rejection.
	lk, err := daemon.AcquireLock(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := RestoreStateFromBackup(ctx, stateDir, badGz); !errors.Is(err, ErrLockBusy) {
		t.Fatalf("expected ErrLockBusy for RestoreStateFromBackup, got %v", err)
	}
	if err := ClearRestoredFlag(ctx, stateDir); !errors.Is(err, ErrLockBusy) {
		t.Fatalf("expected ErrLockBusy for ClearRestoredFlag, got %v", err)
	}
	lk.Release()

	s, err := state.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if led, _ := s.GetLedger(ctx, "keepdev", 1); led == nil {
		t.Fatal("original state.db ledger lost after failed restores")
	}
}

func TestRebuildFromBackupRestoreLockHeldByRebuildCLI(t *testing.T) {
	// Guard: rebuild helpers never deadlock or touch files without --i-understand-rebuild,
	// and CLI flags mutually exclude cleanly.
	ctx := context.Background()
	deps := defaultCLIDeps()
	var stderr bytes.Buffer
	deps.stdout = io.Discard
	deps.stderr = &stderr
	deps.loadConfig = func(string) (*config.Config, config.ResolvedSecrets, error) {
		t.Fatal("loadConfig must NOT be called when --i-understand-rebuild is missing")
		return nil, config.ResolvedSecrets{}, nil
	}

	for _, args := range [][]string{
		{"--rebuild-from-scratch", "--config", filepath.Join(t.TempDir(), "missing.yaml")},
		{"--restore-state-from", "/tmp/nonexistent.db.gz"},
		{"--clear-restored-flag"},
		{"--rebuild-from-scratch", "--clear-restored-flag", "--i-understand-rebuild"},
		{"--rebuild-from-scratch", "--i-understand-rebuild", "--once"},
		{"--once", "--loop"},
	} {
		stderr.Reset()
		err := runCLI(ctx, args, deps)
		if err == nil {
			t.Fatalf("expected refusal for args %v, got nil", args)
		}
		if strings.Contains(fmt.Sprint(args[0]), "rebuild") || strings.Contains(fmt.Sprint(args), "restore-state-from") || strings.Contains(fmt.Sprint(args), "clear-restored-flag") {
			if !strings.Contains(err.Error(), "i-understand-rebuild") && len(args) < 3 {
				t.Fatalf("expected usage note mentioning --i-understand-rebuild for %v, got %v", args, err)
			}
		}
	}

	// --help prints flags and returns nil (exit 0).
	stderr.Reset()
	if err := runCLI(ctx, []string{"--help"}, deps); err != nil {
		t.Fatalf("--help returned error: %v", err)
	}
	helpText := stderr.String()
	for _, flagName := range []string{"-config", "-once", "-loop", "-serve-status", "-status", "-export-bootstrap",
		"-restore-state-from", "-clear-restored-flag", "-rebuild-from-scratch", "-i-understand-rebuild"} {
		if !strings.Contains(helpText, flagName) {
			t.Fatalf("--help output missing %s", flagName)
		}
	}
}

func writeTestConfigYAML(t *testing.T, stateDir, prodDBPath, statusListen string) string {
	t.Helper()
	cfgPath := filepath.Join(t.TempDir(), "config.yaml")
	content := fmt.Sprintf(`endpoint: http://127.0.0.1:19999
region: test-region
bucket: test-bucket
usePathStyle: true
accessKeySource: {type: env, name: EBK_TEST_AK}
secretKeySource: {type: env, name: EBK_TEST_SK}
apiTokenSource: {type: env, name: EBK_TEST_TOKEN}
ezapiBaseURL: http://127.0.0.1:19998
prodDBPath: %q
stateDir: %q
statusListen: %q
cronIntervalSec: 300
`, prodDBPath, stateDir, statusListen)
	if err := os.WriteFile(cfgPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EBK_TEST_AK", "super-secret-ak-123456")
	t.Setenv("EBK_TEST_SK", "super-secret-sk-abcdef")
	t.Setenv("EBK_TEST_TOKEN", "super-secret-api-token-xyz")
	return cfgPath
}

func TestCLIStatusOnceExportBootstrapAndLoopOffline(t *testing.T) {
	ctx := context.Background()

	t.Run("status missing then read-only while flock held", func(t *testing.T) {
		stateDir := t.TempDir()
		prodPath, _ := createMirrorProdDB(t)
		cfgPath := writeTestConfigYAML(t, stateDir, prodPath, "")

		deps := defaultCLIDeps()
		var stdout, stderr bytes.Buffer
		deps.stdout = &stdout
		deps.stderr = &stderr
		deps.newS3Client = func(*config.Config, config.ResolvedSecrets) (s3.API, error) {
			t.Fatal("newS3Client should not be needed for --status")
			return nil, nil
		}
		err := runCLI(ctx, []string{"--status", "--config", cfgPath}, deps)
		if err == nil || !strings.Contains(err.Error(), "尚未运行") {
			t.Fatalf("expected not-yet-run message, got %v", err)
		}

		// Create state.db, then hold flock externally: --status must still succeed.
		st, err := state.Open(filepath.Join(stateDir, "state.db"))
		if err != nil {
			t.Fatal(err)
		}
		_ = st.Close()
		lk, err := daemon.AcquireLock(stateDir)
		if err != nil {
			t.Fatal(err)
		}
		defer lk.Release()
		stdout.Reset()
		if err := runCLI(ctx, []string{"--status", "--config", cfgPath}, deps); err != nil {
			t.Fatalf("--status under external flock failed: %v", err)
		}
		if !strings.Contains(stdout.String(), "Sync-daemon status report") {
			t.Fatalf("unexpected status output: %s", stdout.String())
		}
	})

	t.Run("once lock busy exits nil and report redacts env secrets", func(t *testing.T) {
		stateDir := t.TempDir()
		prodPath, _ := createMirrorProdDB(t)
		cfgPath := writeTestConfigYAML(t, stateDir, prodPath, "")

		deps := defaultCLIDeps()
		var stderr bytes.Buffer
		deps.stdout = io.Discard
		deps.stderr = &stderr
		fakeBucket := newMemS3()
		deps.newS3Client = func(*config.Config, config.ResolvedSecrets) (s3.API, error) {
			return fakeBucket, nil
		}
		called := 0
		deps.runOnce = func(context.Context, daemon.RunnerDeps) (bool, map[string]any, error) {
			called++
			return true, map[string]any{"ok": true, "note": "ak=super-secret-ak-123456"}, nil
		}
		if err := runCLI(ctx, []string{"--once", "--config", cfgPath}, deps); err != nil {
			t.Fatalf("--once: %v", err)
		}
		if called != 1 {
			t.Fatalf("runOnce called %d times", called)
		}
		if strings.Contains(stderr.String(), "super-secret-ak-123456") || !strings.Contains(stderr.String(), "***") {
			t.Fatalf("log output was not redacted: %s", stderr.String())
		}

		// Simulate flock busy (ran=false) -> returns nil immediately without error log.
		deps.runOnce = func(context.Context, daemon.RunnerDeps) (bool, map[string]any, error) {
			return false, nil, nil
		}
		stderr.Reset()
		if err := runCLI(ctx, []string{"--config", cfgPath}, deps); err != nil {
			t.Fatalf("default mode lock-busy skip returned error: %v", err)
		}
	})

	t.Run("export-bootstrap end-to-end with fake S3", func(t *testing.T) {
		stateDir := t.TempDir()
		prodPath, _ := createMirrorProdDB(t)
		cfgPath := writeTestConfigYAML(t, stateDir, prodPath, "")
		fakeBucket := newMemS3()

		deps := defaultCLIDeps()
		deps.stdout = io.Discard
		deps.stderr = io.Discard
		deps.newS3Client = func(*config.Config, config.ResolvedSecrets) (s3.API, error) {
			return fakeBucket, nil
		}
		if err := runCLI(ctx, []string{"--export-bootstrap", "--config", cfgPath}, deps); err != nil {
			t.Fatalf("--export-bootstrap: %v", err)
		}
		var m protocol.Manifest
		if err := json.Unmarshal(fakeBucket.mustGet(t, s3.ManifestKey()), &m); err != nil {
			t.Fatal(err)
		}
		if m.BootstrapKey == "" || m.Epoch != 1 {
			t.Fatalf("bootstrapKey not updated in manifest: %+v", m)
		}
	})

	t.Run("loop serve-status afterEnqueue spawns --once subprocess and shutdown cleanly", func(t *testing.T) {
		stateDir := t.TempDir()
		prodPath, _ := createMirrorProdDB(t)
		cfgPath := writeTestConfigYAML(t, stateDir, prodPath, "127.0.0.1:0")
		fakeBucket := newMemS3()

		var capturedHandler http.Handler
		startedCh := make(chan struct{}, 1)
		deps := defaultCLIDeps()
		deps.stdout = io.Discard
		deps.stderr = io.Discard
		deps.newS3Client = func(*config.Config, config.ResolvedSecrets) (s3.API, error) {
			return fakeBucket, nil
		}
		deps.runOnce = func(context.Context, daemon.RunnerDeps) (bool, map[string]any, error) {
			return false, nil, nil
		}
		deps.selfExe = func() (string, error) { return "/fake/path/sync-daemon", nil }
		execCh := make(chan []string, 4)
		deps.execOnce = func(_ context.Context, exe, cPath string) error {
			execCh <- []string{exe, cPath}
			return nil
		}
		deps.startStatus = func(ctx context.Context, addr string, handler http.Handler) error {
			capturedHandler = handler
			startedCh <- struct{}{}
			<-ctx.Done()
			return nil
		}

		loopCtx, cancel := context.WithCancel(ctx)
		done := make(chan error, 1)
		go func() {
			done <- runCLI(loopCtx, []string{"--loop", "--config", cfgPath}, deps)
		}()

		select {
		case <-startedCh:
		case <-time.After(3 * time.Second):
			t.Fatal("status server did not start")
		}
		// Enqueue a bind_tx command via the HTTP handler -> triggers afterEnqueue.
		form := "type=bind_tx&deviceId=dev1&seq=1&serverId=555"
		req := httptest.NewRequest(http.MethodPost, "/command", strings.NewReader(form))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		rec := httptest.NewRecorder()
		capturedHandler.ServeHTTP(rec, req)
		if rec.Code != http.StatusSeeOther {
			t.Fatalf("expected 303 from /command, got %d body=%s", rec.Code, rec.Body.String())
		}
		select {
		case got := <-execCh:
			if got[0] != "/fake/path/sync-daemon" || got[1] != cfgPath {
				t.Fatalf("unexpected execOnce args: %v", got)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("afterEnqueue did not invoke execOnce")
		}
		inboxFiles, _ := filepath.Glob(filepath.Join(stateDir, "inbox", "*.json"))
		if len(inboxFiles) != 1 {
			t.Fatalf("expected 1 queued inbox command file, got %v", inboxFiles)
		}

		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("loop exited with error on cancel: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("loop did not shut down cleanly after ctx cancel")
		}
	})
}
