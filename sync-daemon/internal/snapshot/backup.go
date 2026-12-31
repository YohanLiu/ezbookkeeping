package snapshot

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mattn/go-sqlite3"

	"sync-daemon/internal/s3"
)

const (
	// backupSourceBusyTimeoutMS is the short busy_timeout on read-only source
	// connections (3s): a locked source fails fast instead of hanging a round.
	backupSourceBusyTimeoutMS = 3000
	// backupStallLimit bounds how long sqlite3_backup_step may report BUSY/LOCKED
	// (returned by go-sqlite3 Step as (false, nil)) without copying pages.
	backupStallLimit = 3 * time.Second
	// backupStepPages is the page batch size per sqlite3_backup_step call.
	backupStepPages = 256
)

// sqliteFileURI builds a properly URL-escaped file: URI (safe for spaces, '?',
// '#', '%' and non-ASCII characters in paths).
func sqliteFileURI(absPath string, params map[string]string) string {
	u := &url.URL{Scheme: "file", Path: absPath}
	q := make(url.Values, len(params))
	for k, v := range params {
		q.Set(k, v)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

func sqliteSourceRODSN(absPath string) string {
	return sqliteFileURI(absPath, map[string]string{
		"mode":          "ro",
		"_query_only":   "1",
		"_busy_timeout": fmt.Sprint(backupSourceBusyTimeoutMS),
	})
}

func sqliteTargetDSN(absPath string) string {
	// Deliberately NO journal_mode=WAL: target stays in rollback journal mode.
	return sqliteFileURI(absPath, map[string]string{
		"_busy_timeout": fmt.Sprint(backupSourceBusyTimeoutMS),
	})
}

// OnlineBackupSQLite backs up the SQLite database at srcPath into dstPath using
// the native SQLite Online Backup API via mattn/go-sqlite3.
//
// The source is opened strictly read-only (mode=ro&_query_only=1, 3s busy
// timeout) and its journal_mode or -journal files are never modified/deleted.
// The destination stays in rollback (DELETE) journal mode. Partial temporary
// target files (created next to dstPath, never next to srcPath) are removed on
// any error, and dstPath is published atomically via rename on success.
func OnlineBackupSQLite(srcPath, dstPath string) (retErr error) {
	if strings.TrimSpace(srcPath) == "" || strings.TrimSpace(dstPath) == "" {
		return errors.New("snapshot: OnlineBackupSQLite requires non-empty srcPath and dstPath")
	}
	srcAbs, err := filepath.Abs(srcPath)
	if err != nil {
		return fmt.Errorf("snapshot: resolve source path: %w", err)
	}
	dstAbs, err := filepath.Abs(dstPath)
	if err != nil {
		return fmt.Errorf("snapshot: resolve destination path: %w", err)
	}

	srcDB, err := sql.Open("sqlite3", sqliteSourceRODSN(srcAbs))
	if err != nil {
		return fmt.Errorf("snapshot: open read-only source: %w", err)
	}
	srcDB.SetMaxOpenConns(1)
	defer srcDB.Close()

	dstDir := filepath.Dir(dstAbs)
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return fmt.Errorf("snapshot: create destination dir: %w", err)
	}
	tmpFile, err := os.CreateTemp(dstDir, "."+filepath.Base(dstAbs)+".tmp-*")
	if err != nil {
		return fmt.Errorf("snapshot: create temp target: %w", err)
	}
	tmpPath := tmpFile.Name()
	if closeErr := tmpFile.Close(); closeErr != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("snapshot: close temp target placeholder: %w", closeErr)
	}
	// Start from a non-existent file so SQLite initializes it cleanly.
	_ = os.Remove(tmpPath)
	defer func() {
		if retErr != nil {
			_ = os.Remove(tmpPath)
			_ = os.Remove(tmpPath + "-journal")
		}
	}()

	dstDB, err := sql.Open("sqlite3", sqliteTargetDSN(tmpPath))
	if err != nil {
		return fmt.Errorf("snapshot: open destination: %w", err)
	}
	dstDB.SetMaxOpenConns(1)
	defer dstDB.Close()

	if err := runOnlineBackupStepLoop(context.Background(), srcDB, dstDB); err != nil {
		return err
	}

	// Ensure the destination header stays rollback journal (never WAL), even if
	// a WAL-mode source ever passes through page 1 header bytes.
	ctx := context.Background()
	var jm string
	if err := dstDB.QueryRowContext(ctx, "PRAGMA journal_mode=DELETE").Scan(&jm); err != nil {
		return fmt.Errorf("snapshot: set target journal_mode=DELETE: %w", err)
	}
	if !strings.EqualFold(jm, "delete") {
		return fmt.Errorf("snapshot: unexpected target journal_mode %q", jm)
	}
	if err := dstDB.Close(); err != nil {
		return fmt.Errorf("snapshot: close destination DB: %w", err)
	}
	if err := os.Rename(tmpPath, dstAbs); err != nil {
		return fmt.Errorf("snapshot: publish snapshot file: %w", err)
	}
	return nil
}

// runOnlineBackupStepLoop performs the full Online Backup step loop while all
// *sqlite3.SQLiteConn values are inside their respective Conn.Raw callbacks.
// database/sql may reuse or close raw driver connections once Raw returns, so
// raw handles are never touched outside the callback scope.
func runOnlineBackupStepLoop(ctx context.Context, srcDB, dstDB *sql.DB) error {
	dstConn, err := dstDB.Conn(ctx)
	if err != nil {
		return fmt.Errorf("snapshot: acquire destination conn: %w", err)
	}
	defer dstConn.Close()

	srcConn, err := srcDB.Conn(ctx)
	if err != nil {
		return fmt.Errorf("snapshot: acquire source conn: %w", err)
	}
	defer srcConn.Close()

	return srcConn.Raw(func(srcRaw any) error {
		srcSqlite, ok := srcRaw.(*sqlite3.SQLiteConn)
		if !ok {
			return fmt.Errorf("snapshot: unexpected source raw conn type %T", srcRaw)
		}
		return dstConn.Raw(func(dstRaw any) error {
			dstSqlite, ok := dstRaw.(*sqlite3.SQLiteConn)
			if !ok {
				return fmt.Errorf("snapshot: unexpected destination raw conn type %T", dstRaw)
			}
			bk, err := dstSqlite.Backup("main", srcSqlite, "main")
			if err != nil {
				return fmt.Errorf("snapshot: sqlite3 backup init failed: %w", err)
			}
			closed := false
			defer func() {
				if !closed {
					_ = bk.Close()
				}
			}()

			lastProgress := time.Now()
			prevRemaining := -1
			for {
				// go-sqlite3 Step returns (false, nil) on SQLITE_BUSY/SQLITE_LOCKED
				// and never invokes the busy handler itself, so detect stalls.
				done, stepErr := bk.Step(backupStepPages)
				if stepErr != nil {
					return fmt.Errorf("snapshot: backup step failed: %w", stepErr)
				}
				if done {
					break
				}
				rem := bk.Remaining()
				if prevRemaining < 0 || rem < prevRemaining {
					lastProgress = time.Now()
				}
				prevRemaining = rem
				if time.Since(lastProgress) >= backupStallLimit {
					return fmt.Errorf("snapshot: source database busy/locked: backup made no progress for %s (%d pages remaining): %w",
						backupStallLimit, rem, sqlite3.ErrBusy)
				}
				time.Sleep(50 * time.Millisecond)
			}

			closed = true
			if err := bk.Finish(); err != nil {
				return fmt.Errorf("snapshot: backup finish failed: %w", err)
			}
			return nil
		})
	})
}

// VacuumIntoSnapshot is an alternative snapshot implementation using
// VACUUM INTO from a read-only source connection (never writes to srcPath).
// Partial temporary targets are cleaned up on error.
func VacuumIntoSnapshot(srcPath, dstPath string) (retErr error) {
	if strings.TrimSpace(srcPath) == "" || strings.TrimSpace(dstPath) == "" {
		return errors.New("snapshot: VacuumIntoSnapshot requires non-empty srcPath and dstPath")
	}
	srcAbs, err := filepath.Abs(srcPath)
	if err != nil {
		return fmt.Errorf("snapshot: resolve source path: %w", err)
	}
	dstAbs, err := filepath.Abs(dstPath)
	if err != nil {
		return fmt.Errorf("snapshot: resolve destination path: %w", err)
	}

	// mode=ro guarantees the source is never written; _query_only is omitted
	// because VACUUM INTO is a write-form statement on the target side.
	srcDSN := sqliteFileURI(srcAbs, map[string]string{
		"mode":          "ro",
		"_busy_timeout": fmt.Sprint(backupSourceBusyTimeoutMS),
	})
	srcDB, err := sql.Open("sqlite3", srcDSN)
	if err != nil {
		return fmt.Errorf("snapshot: open read-only source for VACUUM INTO: %w", err)
	}
	srcDB.SetMaxOpenConns(1)
	defer srcDB.Close()

	dstDir := filepath.Dir(dstAbs)
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return fmt.Errorf("snapshot: create destination dir: %w", err)
	}
	tmpFile, err := os.CreateTemp(dstDir, "."+filepath.Base(dstAbs)+".vac-*")
	if err != nil {
		return fmt.Errorf("snapshot: create temp target name: %w", err)
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Close()
	// VACUUM INTO requires the target file not to exist (or be a fresh DB).
	_ = os.Remove(tmpPath)
	defer func() {
		if retErr != nil {
			_ = os.Remove(tmpPath)
			_ = os.Remove(tmpPath + "-journal")
		}
	}()

	escapedTarget := strings.ReplaceAll(tmpPath, "'", "''")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if _, err := srcDB.ExecContext(ctx, "VACUUM INTO '"+escapedTarget+"'"); err != nil {
		return fmt.Errorf("snapshot: VACUUM INTO failed: %w", err)
	}
	if err := os.Rename(tmpPath, dstAbs); err != nil {
		return fmt.Errorf("snapshot: publish vacuum snapshot: %w", err)
	}
	return nil
}

// OnlineBackupWithFallback runs the default OnlineBackupSQLite snapshot first and,
// if it fails (e.g. 3s stall/BUSY timeout under concurrent writes), automatically
// retries once with VacuumIntoSnapshot. Returns whether the fallback was used.
// Both underlying methods clean up partial temp files on failure.
func OnlineBackupWithFallback(srcPath, dstPath string) (bool, error) {
	return runOnlineWithVacuumFallback(srcPath, dstPath, OnlineBackupSQLite, VacuumIntoSnapshot)
}

func runOnlineWithVacuumFallback(srcPath, dstPath string, onlineFn, vacuumFn func(string, string) error) (bool, error) {
	if err := onlineFn(srcPath, dstPath); err != nil {
		if vErr := vacuumFn(srcPath, dstPath); vErr != nil {
			return false, fmt.Errorf("snapshot: online backup failed (%v); fallback VACUUM INTO also failed: %w", err, vErr)
		}
		return true, nil
	}
	return false, nil
}

// CheckIntegrity opens dbPath read-only and verifies PRAGMA integrity_check
// returns exactly one row equal to "ok".
func CheckIntegrity(dbPath string) error {
	absPath, err := filepath.Abs(dbPath)
	if err != nil {
		return fmt.Errorf("snapshot: resolve db path: %w", err)
	}
	db, err := sql.Open("sqlite3", sqliteSourceRODSN(absPath))
	if err != nil {
		return fmt.Errorf("snapshot: open snapshot for integrity_check: %w", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	rows, err := db.QueryContext(ctx, "PRAGMA integrity_check")
	if err != nil {
		return fmt.Errorf("snapshot: PRAGMA integrity_check query failed: %w", err)
	}
	var results []string
	for rows.Next() {
		var line string
		if scanErr := rows.Scan(&line); scanErr != nil {
			_ = rows.Close()
			return fmt.Errorf("snapshot: scan integrity_check row: %w", scanErr)
		}
		results = append(results, line)
	}
	rowsErr := rows.Err()
	closeErr := rows.Close()
	if rowsErr != nil {
		return fmt.Errorf("snapshot: iterate integrity_check rows: %w", rowsErr)
	}
	if closeErr != nil {
		return fmt.Errorf("snapshot: close integrity_check rows: %w", closeErr)
	}
	if len(results) != 1 || results[0] != "ok" {
		if len(results) > 5 {
			results = append(results[:5], fmt.Sprintf("... (%d total rows)", len(results)))
		}
		return fmt.Errorf("snapshot: integrity_check not ok: %v", results)
	}
	return nil
}

// SnapshotToTempGzip creates an Online Backup snapshot of srcPath inside a fresh
// os.MkdirTemp("", "ebk-snap-") directory and gzip-compresses it. The returned
// cleanup removes the entire temporary directory; callers should `defer cleanup()`
// after checking err == nil.
func SnapshotToTempGzip(srcPath, innerName string) (gzPath string, cleanup func(), err error) {
	gzPath, _, cleanup, err = snapshotToTempGzipSHA256(srcPath, innerName)
	return gzPath, cleanup, err
}

// snapshotToTempGzipSHA256 additionally returns the sha256 (hex) of the
// uncompressed SQLite snapshot file, computed in the same streaming pass.
func snapshotToTempGzipSHA256(srcPath, innerName string) (gzPath, sha256Hex string, cleanup func(), retErr error) {
	dir, err := os.MkdirTemp("", "ebk-snap-")
	if err != nil {
		return "", "", nil, fmt.Errorf("snapshot: create temp dir: %w", err)
	}
	cleanupFn := func() { _ = os.RemoveAll(dir) }
	defer func() {
		if retErr != nil {
			cleanupFn()
		}
	}()

	name := filepath.Base(strings.TrimSpace(innerName))
	if name == "" || name == "." || name == string(filepath.Separator) {
		name = "snapshot.db"
	}
	snapPath := filepath.Join(dir, name)
	if _, err := OnlineBackupWithFallback(srcPath, snapPath); err != nil {
		return "", "", nil, err
	}

	gzPath = filepath.Join(dir, name+".gz")
	sumHex, err := gzipFileWithSHA256(snapPath, gzPath)
	if err != nil {
		return "", "", nil, err
	}
	return gzPath, sumHex, cleanupFn, nil
}

// gzipFileWithSHA256 gzips src into dst and returns the sha256 hex of the
// uncompressed src content.
func gzipFileWithSHA256(src, dst string) (string, error) {
	in, err := os.Open(src)
	if err != nil {
		return "", fmt.Errorf("snapshot: open snapshot file for gzip: %w", err)
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return "", fmt.Errorf("snapshot: create gzip file: %w", err)
	}
	gw := gzip.NewWriter(out)
	h := sha256.New()

	_, copyErr := io.Copy(io.MultiWriter(gw, h), in)
	gzCloseErr := gw.Close()
	outCloseErr := out.Close()
	if copyErr != nil {
		return "", fmt.Errorf("snapshot: gzip stream failed: %w", copyErr)
	}
	if gzCloseErr != nil {
		return "", fmt.Errorf("snapshot: finish gzip stream: %w", gzCloseErr)
	}
	if outCloseErr != nil {
		return "", fmt.Errorf("snapshot: close gzip file: %w", outCloseErr)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// UploadGzipObject creates a temporary Online Backup snapshot of srcPath,
// gzip-compresses it, PUTs it via s3Client to relKey, removes local temporary
// files, and returns the sha256 hex of the uncompressed SQLite snapshot.
func UploadGzipObject(ctx context.Context, s3Client s3.API, srcPath, innerName, relKey string) (sha256Hex string, err error) {
	if s3Client == nil {
		return "", errors.New("snapshot: UploadGzipObject nil s3 client")
	}
	gzPath, sumHex, cleanup, err := snapshotToTempGzipSHA256(srcPath, innerName)
	if err != nil {
		return "", err
	}
	defer cleanup()

	data, err := os.ReadFile(gzPath)
	if err != nil {
		return "", fmt.Errorf("snapshot: read compressed snapshot: %w", err)
	}
	if _, err := s3Client.PutObject(ctx, relKey, data, "application/gzip"); err != nil {
		return "", fmt.Errorf("snapshot: upload gzip object failed: %w", err)
	}
	return sumHex, nil
}
