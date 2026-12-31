package snapshot

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"

	"sync-daemon/internal/s3"
)

func p03OpenRW(t *testing.T, path string) *sql.DB {
	t.Helper()
	abs, err := filepath.Abs(path)
	if err != nil {
		t.Fatalf("abs path: %v", err)
	}
	db, err := sql.Open("sqlite3", sqliteFileURI(abs, map[string]string{
		"mode":          "rwc",
		"_busy_timeout": "3000",
	}))
	if err != nil {
		t.Fatalf("open sqlite %s: %v", path, err)
	}
	db.SetMaxOpenConns(4)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func p03Exec(t *testing.T, db *sql.DB, q string, args ...any) {
	t.Helper()
	if _, err := db.Exec(q, args...); err != nil {
		t.Fatalf("exec %q: %v", q, err)
	}
}

func p03SeedSource(t *testing.T, dir string) (string, *sql.DB) {
	t.Helper()
	srcPath := filepath.Join(dir, "source.db")
	db := p03OpenRW(t, srcPath)
	var jm string
	if err := db.QueryRow("PRAGMA journal_mode=DELETE").Scan(&jm); err != nil {
		t.Fatalf("journal_mode: %v", err)
	}
	if jm != "delete" {
		t.Fatalf("expected rollback journal mode, got %s", jm)
	}
	p03Exec(t, db, `CREATE TABLE pair_a (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
CREATE TABLE pair_b (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
CREATE TABLE extra_notes (id INTEGER PRIMARY KEY, body BLOB);`)
	for i := 1; i <= 50; i++ {
		p03Exec(t, db, "INSERT INTO pair_a(id, val) VALUES(?, ?)", i, fmt.Sprintf("v-%d", i))
		p03Exec(t, db, "INSERT INTO pair_b(id, val) VALUES(?, ?)", i, fmt.Sprintf("v-%d", i))
		p03Exec(t, db, "INSERT INTO extra_notes(id, body) VALUES(?, ?)", i, []byte(fmt.Sprintf("note-%d", i)))
	}
	return srcPath, db
}

func p03QuerySingleInt(t *testing.T, db *sql.DB, q string) int64 {
	t.Helper()
	var v int64
	if err := db.QueryRow(q).Scan(&v); err != nil {
		t.Fatalf("query %q: %v", q, err)
	}
	return v
}

func p03DirListing(t *testing.T, dir string) map[string]string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir(%s): %v", dir, err)
	}
	out := make(map[string]string, len(entries))
	for _, e := range entries {
		info, err := e.Info()
		if err != nil {
			t.Fatalf("stat entry: %v", err)
		}
		out[e.Name()] = fmt.Sprintf("size=%d;mode=%s;mtime=%d;dir=%v", info.Size(), info.Mode(), info.ModTime().UnixNano(), e.IsDir())
	}
	return out
}

func TestOnlineBackupConcurrentWrites(t *testing.T) {
	dir := t.TempDir()
	srcPath, srcDB := p03SeedSource(t, dir)

	stopCh := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		id := 51
		for {
			select {
			case <-stopCh:
				return
			default:
			}
			tx, err := srcDB.Begin()
			if err != nil {
				continue
			}
			val := fmt.Sprintf("v-%d", id)
			if _, err := tx.Exec("INSERT INTO pair_a(id, val) VALUES(?, ?)", id, val); err == nil {
				if _, err := tx.Exec("INSERT INTO pair_b(id, val) VALUES(?, ?)", id, val); err != nil {
					_ = tx.Rollback()
					continue
				}
			} else {
				_ = tx.Rollback()
				continue
			}
			_ = tx.Commit()
			id++
		}
	}()
	defer func() {
		close(stopCh)
		wg.Wait()
	}()

	for round := 0; round < 3; round++ {
		dstPath := filepath.Join(t.TempDir(), fmt.Sprintf("snap-%d.db", round))
		if err := OnlineBackupSQLite(srcPath, dstPath); err != nil {
			t.Fatalf("round %d OnlineBackupSQLite: %v", round, err)
		}
		if err := CheckIntegrity(dstPath); err != nil {
			t.Fatalf("round %d CheckIntegrity: %v", round, err)
		}

		snapDB, err := sql.Open("sqlite3", sqliteSourceRODSN(dstPath))
		if err != nil {
			t.Fatalf("open snapshot: %v", err)
		}
		ca := p03QuerySingleInt(t, snapDB, "SELECT COUNT(*) FROM pair_a")
		cb := p03QuerySingleInt(t, snapDB, "SELECT COUNT(*) FROM pair_b")
		sumA := p03QuerySingleInt(t, snapDB, "SELECT COALESCE(SUM(id),0) FROM pair_a")
		sumB := p03QuerySingleInt(t, snapDB, "SELECT COALESCE(SUM(id),0) FROM pair_b")
		var jm string
		if err := snapDB.QueryRow("PRAGMA journal_mode").Scan(&jm); err != nil {
			t.Fatalf("target journal_mode query: %v", err)
		}
		_ = snapDB.Close()

		if ca != cb || sumA != sumB || ca < 50 {
			t.Fatalf("round %d inconsistent cross-table snapshot: countA=%d countB=%d sumA=%d sumB=%d", round, ca, cb, sumA, sumB)
		}
		if jm != "delete" {
			t.Fatalf("round %d target journal_mode = %q, want rollback delete (non-WAL)", round, jm)
		}
		t.Logf("round %d snapshot rows=%d, integrity_check=ok, journal_mode=%s", round, ca, jm)
	}
}

func TestOnlineBackupExclusiveLockTimeoutAndNoPartialFiles(t *testing.T) {
	base := t.TempDir()
	srcDir := filepath.Join(base, "src")
	dstDir := filepath.Join(base, "dst")
	if err := os.MkdirAll(srcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		t.Fatal(err)
	}
	srcPath, srcDB := p03SeedSource(t, srcDir)

	lockConn, err := srcDB.Conn(context.Background())
	if err != nil {
		t.Fatalf("conn: %v", err)
	}
	defer lockConn.Close()
	if _, err := lockConn.ExecContext(context.Background(), "BEGIN EXCLUSIVE"); err != nil {
		t.Fatalf("BEGIN EXCLUSIVE failed: %v", err)
	}

	start := time.Now()
	err = OnlineBackupSQLite(srcPath, filepath.Join(dstDir, "snap.db"))
	elapsed := time.Since(start)

	if _, rbErr := lockConn.ExecContext(context.Background(), "ROLLBACK"); rbErr != nil {
		t.Fatalf("ROLLBACK failed: %v", rbErr)
	}

	if err == nil {
		t.Fatal("expected OnlineBackupSQLite to fail under BEGIN EXCLUSIVE lock, got nil")
	}
	if elapsed < 2500*time.Millisecond {
		t.Fatalf("failed too early (%s) — did not respect ~3s busy window", elapsed)
	}
	if elapsed > 12*time.Second {
		t.Fatalf("took too long (%s) under lock — busy timeout not bounded", elapsed)
	}
	entries, rdErr := os.ReadDir(dstDir)
	if rdErr != nil {
		t.Fatal(rdErr)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("partial temp files left in dst dir: %v", names)
	}
	// Source itself must remain intact and readable after the lock is released.
	if err := CheckIntegrity(srcPath); err != nil {
		t.Fatalf("source DB integrity after lock test: %v", err)
	}
	t.Logf("exclusive lock returned error after %s as expected: %v", elapsed.Round(time.Millisecond), err)
}

func TestOnlineBackupSourceDirUnchangedWithDummyJournal(t *testing.T) {
	srcDir := filepath.Join(t.TempDir(), "srcdir")
	dstDir := t.TempDir()
	if err := os.MkdirAll(srcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	srcPath, srcDB := p03SeedSource(t, srcDir)
	if err := srcDB.Close(); err != nil {
		t.Fatalf("close seed DB: %v", err)
	}

	journalPath := srcPath + "-journal"
	// A 0-byte leftover -journal file (common after transaction rollback/crash)
	// is not a hot journal, so read-only Online Backup succeeds while never
	// touching or deleting the journal file.
	dummyBytes := []byte{}
	if err := os.WriteFile(journalPath, dummyBytes, 0o644); err != nil {
		t.Fatalf("write dummy journal: %v", err)
	}
	beforeListing := p03DirListing(t, srcDir)
	beforeJournalHash := sha256.Sum256(dummyBytes)

	dstPath := filepath.Join(dstDir, "snap.db")
	if err := OnlineBackupSQLite(srcPath, dstPath); err != nil {
		t.Fatalf("OnlineBackupSQLite: %v", err)
	}
	if err := CheckIntegrity(dstPath); err != nil {
		t.Fatalf("CheckIntegrity(dst): %v", err)
	}

	assertUnchanged := func() {
		afterListing := p03DirListing(t, srcDir)
		if len(beforeListing) != len(afterListing) {
			t.Fatalf("source dir file count changed: before=%v after=%v", beforeListing, afterListing)
		}
		for name, meta := range beforeListing {
			if afterListing[name] != meta {
				t.Fatalf("source dir entry %q changed: before=%s after=%s", name, meta, afterListing[name])
			}
		}
		afterJournal, err := os.ReadFile(journalPath)
		if err != nil {
			t.Fatalf("dummy journal missing after backup: %v", err)
		}
		if sha256.Sum256(afterJournal) != beforeJournalHash {
			t.Fatal("dummy -journal content modified")
		}
	}
	assertUnchanged()

	// Also verify a non-empty dummy -journal is NEVER deleted or modified, even
	// if SQLite refuses hot-journal recovery in read-only mode (SQLITE_READONLY).
	nonEmptyDummy := []byte("dummy-not-a-real-journal-never-delete-this-file")
	if err := os.WriteFile(journalPath, nonEmptyDummy, 0o644); err != nil {
		t.Fatal(err)
	}
	beforeListing = p03DirListing(t, srcDir)
	beforeJournalHash = sha256.Sum256(nonEmptyDummy)
	_ = OnlineBackupSQLite(srcPath, filepath.Join(dstDir, "snap-nonempty.db"))
	assertUnchanged()
}

func TestOnlineBackupSpecialCharsPath(t *testing.T) {
	base := t.TempDir()
	srcDir := filepath.Join(base, "dir with space #? 'quote' 测试")
	if err := os.MkdirAll(srcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	srcPath, srcDB := p03SeedSource(t, srcDir)
	p03Exec(t, srcDB, "INSERT INTO pair_a(id, val) VALUES(999, 'special')")
	p03Exec(t, srcDB, "INSERT INTO pair_b(id, val) VALUES(999, 'special')")
	_ = srcDB.Close()

	dstPath := filepath.Join(t.TempDir(), "dst #? 'name'.db")
	if err := OnlineBackupSQLite(srcPath, dstPath); err != nil {
		t.Fatalf("OnlineBackupSQLite with special chars: %v", err)
	}
	if err := CheckIntegrity(dstPath); err != nil {
		t.Fatalf("CheckIntegrity with special chars: %v", err)
	}
	if err := VacuumIntoSnapshot(srcPath, filepath.Join(t.TempDir(), "vac 'x'.db")); err != nil {
		t.Fatalf("VacuumIntoSnapshot with special chars: %v", err)
	}
}

func TestVacuumIntoSnapshotBasic(t *testing.T) {
	srcPath, _ := p03SeedSource(t, t.TempDir())
	dstPath := filepath.Join(t.TempDir(), "vac.db")
	if err := VacuumIntoSnapshot(srcPath, dstPath); err != nil {
		t.Fatalf("VacuumIntoSnapshot: %v", err)
	}
	if err := CheckIntegrity(dstPath); err != nil {
		t.Fatalf("CheckIntegrity(vacuum dst): %v", err)
	}
	db, err := sql.Open("sqlite3", sqliteSourceRODSN(dstPath))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if n := p03QuerySingleInt(t, db, "SELECT COUNT(*) FROM pair_a"); n != 50 {
		t.Fatalf("vacuum row count = %d, want 50", n)
	}
}

func TestCheckIntegrityRejectsCorruptFile(t *testing.T) {
	srcPath, srcDB := p03SeedSource(t, t.TempDir())
	// Grow DB to multiple pages so page-1 header stays valid while later pages corrupt.
	for i := 100; i < 3000; i++ {
		p03Exec(t, srcDB, "INSERT INTO extra_notes(id, body) VALUES(?, ?)", i, bytes.Repeat([]byte("x"), 512))
	}
	_ = srcDB.Close()

	if err := CheckIntegrity(srcPath); err != nil {
		t.Fatalf("baseline source integrity failed: %v", err)
	}

	data, err := os.ReadFile(srcPath)
	if err != nil {
		t.Fatal(err)
	}
	// Corrupt bytes beyond page 1 header and beyond file offset 4096.
	for i := 4096; i < len(data) && i < 8192; i++ {
		data[i] = 0xFF
	}
	corruptPath := filepath.Join(t.TempDir(), "corrupt.db")
	if err := os.WriteFile(corruptPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckIntegrity(corruptPath); err == nil {
		t.Fatal("expected CheckIntegrity to fail on corrupted pages")
	} else {
		t.Logf("corrupt snapshot correctly rejected: %v", err)
	}
}

func p03Gunzip(t *testing.T, gzData []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(gzData))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("gunzip read: %v", err)
	}
	if err := zr.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return raw
}

func TestSnapshotToTempGzipRoundtripAndCleanup(t *testing.T) {
	srcPath, _ := p03SeedSource(t, t.TempDir())
	tmpBase := t.TempDir()
	t.Setenv("TMPDIR", tmpBase)

	gzPath, cleanup, err := SnapshotToTempGzip(srcPath, "inner-snap.db")
	if err != nil {
		t.Fatalf("SnapshotToTempGzip: %v", err)
	}
	if filepath.Dir(filepath.Dir(gzPath)) != tmpBase {
		t.Fatalf("expected temp dir under TMPDIR %s, got %s", tmpBase, gzPath)
	}

	gzData, err := os.ReadFile(gzPath)
	if err != nil {
		t.Fatalf("read gz: %v", err)
	}
	rawDB := p03Gunzip(t, gzData)
	wantSHA := sha256.Sum256(rawDB)
	gotSHAHex := hex.EncodeToString(wantSHA[:])

	innerRaw, err := os.ReadFile(filepath.Join(filepath.Dir(gzPath), "inner-snap.db"))
	if err != nil {
		t.Fatalf("read inner snapshot file: %v", err)
	}
	innerSHA := sha256.Sum256(innerRaw)
	if hex.EncodeToString(innerSHA[:]) != gotSHAHex {
		t.Fatal("gunzipped bytes do not match inner SQLite snapshot bytes")
	}

	// Write uncompressed round-trip file and verify SQLite integrity.
	rtPath := filepath.Join(t.TempDir(), "roundtrip.db")
	if err := os.WriteFile(rtPath, rawDB, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckIntegrity(rtPath); err != nil {
		t.Fatalf("roundtrip DB integrity: %v", err)
	}

	snapDir := filepath.Dir(gzPath)
	cleanup()
	cleanup() // idempotent
	if _, statErr := os.Stat(snapDir); !os.IsNotExist(statErr) {
		t.Fatalf("temp snapshot dir not removed by cleanup: statErr=%v", statErr)
	}
	entries, _ := os.ReadDir(tmpBase)
	if len(entries) != 0 {
		t.Fatalf("TMPDIR not empty after cleanup: %v", entries)
	}

	// Error path must also clean up its temp directory and return nil/non-panicking cleanup.
	gzBad, badCleanup, badErr := SnapshotToTempGzip(filepath.Join(srcPath, "nonexistent.db"), "x.db")
	if badErr == nil || gzBad != "" {
		t.Fatalf("expected error for missing source, got gz=%q err=%v", gzBad, badErr)
	}
	if badCleanup != nil {
		badCleanup()
	}
	entries, _ = os.ReadDir(tmpBase)
	if len(entries) != 0 {
		t.Fatalf("leftover temp dirs after failed SnapshotToTempGzip: %d", len(entries))
	}
}

type p03FakeS3 struct {
	mu       sync.Mutex
	objects  map[string][]byte
	ctypes   map[string]string
	putCalls int
	putErr   error
}

func newP03FakeS3() *p03FakeS3 {
	return &p03FakeS3{objects: make(map[string][]byte), ctypes: make(map[string]string)}
}

func (f *p03FakeS3) PutObject(_ context.Context, relKey string, body []byte, contentType string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.putCalls++
	if f.putErr != nil {
		return "", f.putErr
	}
	cp := append([]byte(nil), body...)
	f.objects[relKey] = cp
	f.ctypes[relKey] = contentType
	return "fake-etag", nil
}

func (f *p03FakeS3) GetObject(_ context.Context, relKey string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.objects[relKey]
	if !ok {
		return nil, s3.ErrNotFound
	}
	return append([]byte(nil), b...), nil
}

func (f *p03FakeS3) DeleteObject(_ context.Context, relKey string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, relKey)
	return nil
}

func (f *p03FakeS3) ListObjects(_ context.Context, relPrefix, _ string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	keys := make([]string, 0)
	for k := range f.objects {
		if len(relPrefix) == 0 || (len(k) >= len(relPrefix) && k[:len(relPrefix)] == relPrefix) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	out := make([]s3.ObjectInfo, 0, len(keys))
	for _, k := range keys {
		out = append(out, s3.ObjectInfo{Key: k, Size: int64(len(f.objects[k]))})
	}
	return out, nil
}

var _ s3.API = (*p03FakeS3)(nil)

func TestUploadGzipObjectWithFakeS3(t *testing.T) {
	srcPath, _ := p03SeedSource(t, t.TempDir())
	tmpBase := t.TempDir()
	t.Setenv("TMPDIR", tmpBase)

	fake := newP03FakeS3()
	relKey := "backup/test-manual.db.gz"
	sumHex, err := UploadGzipObject(context.Background(), fake, srcPath, "ebk.db", relKey)
	if err != nil {
		t.Fatalf("UploadGzipObject: %v", err)
	}
	got, ok := fake.objects[relKey]
	if !ok || fake.putCalls != 1 {
		t.Fatalf("expected 1 PUT to %q, objects=%v", relKey, fake.objects)
	}
	if fake.ctypes[relKey] != "application/gzip" {
		t.Fatalf("Content-Type = %q, want application/gzip", fake.ctypes[relKey])
	}
	raw := p03Gunzip(t, got)
	rawSum := sha256.Sum256(raw)
	if hex.EncodeToString(rawSum[:]) != sumHex {
		t.Fatalf("returned sha256 %s != sha256 of uncompressed uploaded snapshot %x", sumHex, rawSum)
	}
	if len(raw) < 16 || string(raw[:15]) != "SQLite format 3" {
		t.Fatalf("decompressed object is not a SQLite DB (header=%q)", string(raw[:16]))
	}
	rtPath := filepath.Join(t.TempDir(), "from-s3.db")
	if err := os.WriteFile(rtPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckIntegrity(rtPath); err != nil {
		t.Fatalf("uploaded DB integrity: %v", err)
	}

	// Temp dir must be cleaned up after UploadGzipObject returns.
	entries, _ := os.ReadDir(tmpBase)
	if len(entries) != 0 {
		t.Fatalf("temp files leaked after UploadGzipObject: %v", entries)
	}

	// Upload failure must also clean up local temp files and return error.
	fake.putErr = errors.New("simulated PUT failure")
	sumFail, upErr := UploadGzipObject(context.Background(), fake, srcPath, "ebk.db", "backup/fail.db.gz")
	if upErr == nil || sumFail != "" {
		t.Fatalf("expected upload error, got sum=%q err=%v", sumFail, upErr)
	}
	entries, _ = os.ReadDir(tmpBase)
	if len(entries) != 0 {
		t.Fatalf("temp files leaked after failed UploadGzipObject: %v", entries)
	}
}

func TestOnlineBackupWithFallback(t *testing.T) {
	tmp := t.TempDir()
	srcPath := filepath.Join(tmp, "src.db")
	db, err := sql.Open("sqlite3", sqliteFileURI(srcPath, map[string]string{"mode": "rwc"}))
	if err != nil {
		t.Fatalf("open src: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES ('a'), ('b');`); err != nil {
		db.Close()
		t.Fatalf("seed src: %v", err)
	}
	db.Close()

	// 1) Real path: Online Backup succeeds without fallback.
	dst1 := filepath.Join(tmp, "dst1.db")
	used, err := OnlineBackupWithFallback(srcPath, dst1)
	if err != nil || used {
		t.Fatalf("want used=false err=nil, got used=%v err=%v", used, err)
	}
	if err := CheckIntegrity(dst1); err != nil {
		t.Fatalf("integrity dst1: %v", err)
	}

	// 2) Online Backup fails -> real VACUUM INTO fallback succeeds.
	dst2 := filepath.Join(tmp, "dst2.db")
	used, err = runOnlineWithVacuumFallback(srcPath, dst2, func(string, string) error {
		return errors.New("simulated online backup BUSY timeout")
	}, VacuumIntoSnapshot)
	if err != nil || !used {
		t.Fatalf("want used=true err=nil, got used=%v err=%v", used, err)
	}
	if err := CheckIntegrity(dst2); err != nil {
		t.Fatalf("integrity dst2: %v", err)
	}
	c2, _ := sql.Open("sqlite3", sqliteFileURI(dst2, map[string]string{"mode": "ro"}))
	var n int
	if err := c2.QueryRow(`SELECT COUNT(*) FROM t`).Scan(&n); err != nil || n != 2 {
		c2.Close()
		t.Fatalf("dst2 rows=%d err=%v, want 2 rows", n, err)
	}
	c2.Close()

	// 3) Both fail -> combined error and no partial dst file.
	dst3 := filepath.Join(tmp, "dst3.db")
	used, err = runOnlineWithVacuumFallback(srcPath, dst3,
		func(string, string) error { return errors.New("online down") },
		func(string, string) error { return errors.New("vacuum down") })
	if err == nil || used {
		t.Fatalf("want failure with used=false, got used=%v err=%v", used, err)
	}
	if _, statErr := os.Stat(dst3); !os.IsNotExist(statErr) {
		t.Fatalf("partial dst3 should not exist, stat err=%v", statErr)
	}
}
