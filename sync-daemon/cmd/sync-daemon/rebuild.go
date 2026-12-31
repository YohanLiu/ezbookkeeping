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
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"sync-daemon/internal/daemon"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/replay"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// ErrLockBusy is returned by the rebuild entry points when another process
// holds the daemon state lock.
var ErrLockBusy = daemon.ErrLockBusy

// RebuildDeps holds the dependencies for RebuildStateFromScratch. Rebuild opens
// and closes its own state.db Store and never uses an external Store handle.
type RebuildDeps struct {
	StateDir     string
	S3           s3.API
	LoadSnapshot replay.LoadSnapshotFunc
	UID          string
	Now          func() time.Time
}

// RebuildSummary reports the outcome of a no-backup epoch+1 rebuild.
type RebuildSummary struct {
	OldEpoch               int64
	NewEpoch               int64
	BaselineBatchSeq       int64
	QuarantinedOutboxCount int
	ClearedAckConfirmCount int
}

// archiveSuffix returns a unique per-run timestamp suffix for renamed files.
func archiveSuffix(now time.Time) string {
	return now.Format("20060102-150405") + "-" + strconv.FormatInt(now.UnixNano(), 10)
}

// renameIfExists moves path to dst when path exists. Missing files are skipped.
func renameIfExists(path, dst string) (bool, error) {
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if err := os.Rename(path, dst); err != nil {
		return false, fmt.Errorf("rename %q to %q: %w", path, dst, err)
	}
	return true, nil
}

// archiveStateDBFiles renames state.db and any -wal / -shm sidecars aside so
// stale WAL frames can never be replayed into a freshly written state.db.
func archiveStateDBFiles(stateDir, newBaseName string) ([]string, error) {
	var archived []string
	for _, pair := range [][2]string{
		{"state.db", newBaseName},
		{"state.db-wal", newBaseName + "-wal"},
		{"state.db-shm", newBaseName + "-shm"},
	} {
		ok, err := renameIfExists(filepath.Join(stateDir, pair[0]), filepath.Join(stateDir, pair[1]))
		if err != nil {
			return archived, err
		}
		if ok {
			archived = append(archived, pair[1])
		}
	}
	return archived, nil
}

// RestoreStateFromBackup implements plan §8.4.3 with-backup recovery: under the
// exclusive daemon flock, archive any existing state.db/-wal/-shm, gunzip the
// backup into a temp file inside stateDir, verify integrity, atomically rename
// it into place, and set daemon_meta.state_db_restored_from_backup = true so C08
// routes bucket outbox misses into unknown verification instead of POSTing.
func RestoreStateFromBackup(ctx context.Context, stateDir string, backupGzPath string) error {
	if strings.TrimSpace(stateDir) == "" {
		return errors.New("rebuild: stateDir must not be empty")
	}
	if strings.TrimSpace(backupGzPath) == "" {
		return errors.New("rebuild: backupGzPath must not be empty")
	}

	lock, err := daemon.AcquireLock(stateDir)
	if err != nil {
		return err
	}
	defer lock.Release()

	f, err := os.Open(backupGzPath)
	if err != nil {
		return fmt.Errorf("rebuild: open backup gzip %q: %w", backupGzPath, err)
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("rebuild: gzip reader on backup %q: %w", backupGzPath, err)
	}
	defer gz.Close()

	tmpFile, err := os.CreateTemp(stateDir, ".state-restore-*.db")
	if err != nil {
		return fmt.Errorf("rebuild: create temp restore file: %w", err)
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath) // no-op once renamed

	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("rebuild: chmod temp restore file: %w", err)
	}
	if _, err := io.Copy(tmpFile, gz); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("rebuild: gunzip backup into temp file: %w", err)
	}
	if err := gz.Close(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("rebuild: close gzip stream: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("rebuild: sync temp restore file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("rebuild: close temp restore file: %w", err)
	}

	// Verify the decompressed database BEFORE touching the current state.db.
	if err := snapshot.CheckIntegrity(tmpPath); err != nil {
		return fmt.Errorf("rebuild: integrity check of restored backup failed: %w", err)
	}

	ts := archiveSuffix(time.Now())
	if _, err := archiveStateDBFiles(stateDir, "state.db.before-restore-"+ts); err != nil {
		return err
	}

	dbPath := filepath.Join(stateDir, "state.db")
	if err := os.Rename(tmpPath, dbPath); err != nil {
		return fmt.Errorf("rebuild: atomically replace state.db: %w", err)
	}
	if err := os.Chmod(dbPath, 0o600); err != nil {
		return fmt.Errorf("rebuild: chmod restored state.db: %w", err)
	}

	store, err := state.Open(dbPath)
	if err != nil {
		return fmt.Errorf("rebuild: open restored state.db: %w", err)
	}
	defer store.Close()

	if err := store.SetStateDBRestoredFromBackup(ctx, true); err != nil {
		return fmt.Errorf("rebuild: set state_db_restored_from_backup=true: %w", err)
	}
	return nil
}

// ClearRestoredFlag clears state_db_restored_from_backup after an operator has
// finished verifying residual bucket outbox items against the replay ledger.
func ClearRestoredFlag(ctx context.Context, stateDir string) error {
	if strings.TrimSpace(stateDir) == "" {
		return errors.New("rebuild: stateDir must not be empty")
	}
	lock, err := daemon.AcquireLock(stateDir)
	if err != nil {
		return err
	}
	defer lock.Release()

	dbPath := filepath.Join(stateDir, "state.db")
	if _, err := os.Stat(dbPath); err != nil {
		return fmt.Errorf("rebuild: state.db not found in %q: %w", stateDir, err)
	}
	store, err := state.Open(dbPath)
	if err != nil {
		return fmt.Errorf("rebuild: open state.db to clear restored flag: %w", err)
	}
	defer store.Close()

	if err := store.SetStateDBRestoredFromBackup(ctx, false); err != nil {
		return fmt.Errorf("rebuild: clear state_db_restored_from_backup: %w", err)
	}
	return nil
}

func listAllKeys(ctx context.Context, client s3.API, prefix string) ([]string, error) {
	objs, err := client.ListObjects(ctx, prefix, "")
	if err != nil {
		return nil, fmt.Errorf("rebuild: list %q: %w", prefix, err)
	}
	keys := make([]string, 0, len(objs))
	for _, o := range objs {
		if o.Key == "" {
			continue
		}
		keys = append(keys, o.Key)
	}
	return keys, nil
}

// parseChangesBatchSeq extracts the 12-digit batchSeq prefix of a changes/ key.
func parseChangesBatchSeq(key string) (int64, bool) {
	if seq, ok := s3.ParseChangesKey(key); ok {
		return seq, true
	}
	rest, ok := strings.CutPrefix(key, "changes/")
	if !ok || strings.Contains(rest, "/") {
		return 0, false
	}
	prefix, _, _ := strings.Cut(rest, "-")
	if dot := strings.IndexByte(prefix, '.'); dot >= 0 {
		prefix = prefix[:dot]
	}
	if len(prefix) != 12 {
		return 0, false
	}
	for i := 0; i < 12; i++ {
		if prefix[i] < '0' || prefix[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(prefix, 10, 64)
	return n, err == nil
}

func writeLocalRebuildBackupFile(backupDir, relKey string, data []byte) error {
	cleanRel := filepath.Clean(filepath.FromSlash(relKey))
	if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) || filepath.IsAbs(cleanRel) {
		return fmt.Errorf("rebuild: unsafe bucket relative key %q", relKey)
	}
	baseAbs, err := filepath.Abs(backupDir)
	if err != nil {
		return err
	}
	fullAbs, err := filepath.Abs(filepath.Join(backupDir, cleanRel))
	if err != nil {
		return err
	}
	relCheck, err := filepath.Rel(baseAbs, fullAbs)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return fmt.Errorf("rebuild: key %q escapes backup dir", relKey)
	}
	if err := os.MkdirAll(filepath.Dir(fullAbs), 0o700); err != nil {
		return fmt.Errorf("rebuild: mkdir local backup dir: %w", err)
	}
	if err := os.WriteFile(fullAbs, data, 0o600); err != nil {
		return fmt.Errorf("rebuild: write local backup file %q: %w", fullAbs, err)
	}
	if err := os.Chmod(fullAbs, 0o600); err != nil {
		return fmt.Errorf("rebuild: chmod local backup file %q: %w", fullAbs, err)
	}
	return nil
}

func putManifest(ctx context.Context, client s3.API, m protocol.Manifest) error {
	raw, err := json.Marshal(m)
	if err != nil {
		return fmt.Errorf("rebuild: marshal manifest.json: %w", err)
	}
	if _, err := client.PutObject(ctx, s3.ManifestKey(), raw, "application/json"); err != nil {
		return fmt.Errorf("rebuild: put manifest.json: %w", err)
	}
	return nil
}

// RebuildStateFromScratch performs the no-backup full-loss disaster rebuild
// (plan §8.4.3 steps 1-5 and task C16): quarantine outbox/, archive and clear
// acks/ + confirm/, advance manifest.epoch by 1, build a fresh state.db with
// high-water k0 and S_boot row-hash baseline, then upload a bootstrap serialized
// from that exact S_boot at batchSeq=k0 and point manifest.bootstrapKey at it.
func RebuildStateFromScratch(ctx context.Context, deps RebuildDeps) (*RebuildSummary, error) {
	if strings.TrimSpace(deps.StateDir) == "" {
		return nil, errors.New("rebuild: StateDir must not be empty")
	}
	if deps.S3 == nil {
		return nil, errors.New("rebuild: S3 dependency must not be nil")
	}
	if deps.LoadSnapshot == nil {
		return nil, errors.New("rebuild: LoadSnapshot dependency must not be nil")
	}
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()
	tsSuffix := archiveSuffix(now)
	dateStr := now.Format("2006-01-02")
	tsMs := now.UnixMilli()

	lock, err := daemon.AcquireLock(deps.StateDir)
	if err != nil {
		return nil, err
	}
	defer lock.Release()

	// ---- Step 1: quarantine outbox/, back up + clear acks/ and confirm/. ----
	outboxKeys, err := listAllKeys(ctx, deps.S3, "outbox/")
	if err != nil {
		return nil, err
	}
	quarantinedOutbox := 0
	for _, key := range outboxKeys {
		data, err := deps.S3.GetObject(ctx, key)
		if err != nil {
			if errors.Is(err, s3.ErrNotFound) {
				continue
			}
			return nil, fmt.Errorf("rebuild: get outbox object %q: %w", key, err)
		}
		quarantineKey := "quarantine/" + dateStr + "/" + key
		if _, err := deps.S3.PutObject(ctx, quarantineKey, data, "application/json"); err != nil {
			return nil, fmt.Errorf("rebuild: quarantine PUT %q failed (outbox original kept): %w", quarantineKey, err)
		}
		if err := deps.S3.DeleteObject(ctx, key); err != nil {
			return nil, fmt.Errorf("rebuild: delete quarantined outbox %q: %w", key, err)
		}
		quarantinedOutbox++
	}

	backupDir := filepath.Join(deps.StateDir, "rebuild-backup-"+tsSuffix)
	clearedAckConfirm := 0
	for _, prefix := range []string{"acks/", "confirm/"} {
		keys, err := listAllKeys(ctx, deps.S3, prefix)
		if err != nil {
			return nil, err
		}
		for _, key := range keys {
			data, err := deps.S3.GetObject(ctx, key)
			if err != nil {
				if errors.Is(err, s3.ErrNotFound) {
					continue
				}
				return nil, fmt.Errorf("rebuild: get %s object %q: %w", prefix, key, err)
			}
			if err := writeLocalRebuildBackupFile(backupDir, key, data); err != nil {
				return nil, err
			}
			if err := deps.S3.DeleteObject(ctx, key); err != nil {
				return nil, fmt.Errorf("rebuild: delete backed-up %s object %q: %w", prefix, key, err)
			}
			clearedAckConfirm++
		}
	}

	// Re-LIST and assert all three prefixes are completely empty before touching
	// local state or manifest. Never proceed with leftovers.
	for _, prefix := range []string{"outbox/", "acks/", "confirm/"} {
		remaining, err := listAllKeys(ctx, deps.S3, prefix)
		if err != nil {
			return nil, err
		}
		if len(remaining) > 0 {
			return nil, fmt.Errorf("rebuild: %s is still non-empty after quarantine/clear (%d remaining, first=%q); aborting before state rebuild", prefix, len(remaining), remaining[0])
		}
	}

	// Read old manifest.json, daemon_state.json and max changes/ batchSeq.
	uid := strings.TrimSpace(deps.UID)
	if uid == "" {
		uid = "1"
	}
	oldEpoch := int64(1)
	oldBootstrapKey := ""
	manifestBytes, err := deps.S3.GetObject(ctx, s3.ManifestKey())
	if err != nil {
		if !errors.Is(err, s3.ErrNotFound) {
			return nil, fmt.Errorf("rebuild: get old manifest.json: %w", err)
		}
	} else {
		var m protocol.Manifest
		if uerr := json.Unmarshal(manifestBytes, &m); uerr != nil {
			return nil, fmt.Errorf("rebuild: parse old manifest.json: %w", uerr)
		}
		if m.Epoch > 0 {
			oldEpoch = m.Epoch
		}
		if m.UID != "" {
			uid = m.UID
		}
		oldBootstrapKey = m.BootstrapKey
	}

	var daemonLastIssued int64
	dsBytes, err := deps.S3.GetObject(ctx, s3.DaemonStateKey())
	if err != nil {
		if !errors.Is(err, s3.ErrNotFound) {
			return nil, fmt.Errorf("rebuild: get daemon_state.json: %w", err)
		}
	} else {
		var ds protocol.DaemonStateFile
		if uerr := json.Unmarshal(dsBytes, &ds); uerr != nil {
			return nil, fmt.Errorf("rebuild: parse daemon_state.json: %w", uerr)
		}
		daemonLastIssued = ds.LastIssuedBatchSeq
	}

	changesKeys, err := listAllKeys(ctx, deps.S3, "changes/")
	if err != nil {
		return nil, err
	}
	var maxChangesSeq int64
	for _, key := range changesKeys {
		if seq, ok := parseChangesBatchSeq(key); ok && seq > maxChangesSeq {
			maxChangesSeq = seq
		}
	}
	highWater := daemonLastIssued
	if maxChangesSeq > highWater {
		highWater = maxChangesSeq
	}
	k0 := highWater + 1000

	// ---- Steps 2-3: archive old state.db/-wal/-shm, create fresh state.db + baseline. ----
	if err := os.MkdirAll(deps.StateDir, 0o700); err != nil {
		return nil, fmt.Errorf("rebuild: mkdir stateDir: %w", err)
	}
	if _, err := archiveStateDBFiles(deps.StateDir, "state.db.pre-rebuild-"+tsSuffix); err != nil {
		return nil, err
	}

	store, err := state.Open(filepath.Join(deps.StateDir, "state.db"))
	if err != nil {
		return nil, fmt.Errorf("rebuild: open new state.db: %w", err)
	}
	defer store.Close()

	sBoot, err := deps.LoadSnapshot(ctx)
	if err != nil {
		return nil, fmt.Errorf("rebuild: load snapshot S_boot: %w", err)
	}
	if sBoot == nil {
		return nil, errors.New("rebuild: LoadSnapshot returned nil snapshot")
	}

	k0Str := strconv.FormatInt(k0, 10)
	if err := store.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM snapshot_row_hash`); err != nil {
			return fmt.Errorf("clear snapshot_row_hash: %w", err)
		}
		stmt, err := tx.PrepareContext(ctx,
			`INSERT INTO snapshot_row_hash (table_name, record_id, row_hash) VALUES (?, ?, ?)`)
		if err != nil {
			return fmt.Errorf("prepare snapshot_row_hash insert: %w", err)
		}
		defer stmt.Close()
		for table, records := range sBoot {
			for recordID, row := range records {
				if _, err := stmt.ExecContext(ctx, table, recordID, snapshot.RowHash(row)); err != nil {
					return fmt.Errorf("insert baseline hash (%s, %s): %w", table, recordID, err)
				}
			}
		}
		for _, kv := range [][2]string{
			{"last_issued_batch_seq", k0Str},
			{"last_published_batch_seq", k0Str},
			{"last_changes_key", ""},
			{"state_db_restored_from_backup", "false"},
		} {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO daemon_meta ("key", "value") VALUES (?, ?)
				 ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"`, kv[0], kv[1]); err != nil {
				return fmt.Errorf("write daemon_meta %s: %w", kv[0], err)
			}
		}
		return nil
	}); err != nil {
		return nil, fmt.Errorf("rebuild: write baseline transaction: %w", err)
	}

	// ---- Step 4-5: epoch+1 manifest FIRST, then same-source bootstrap, then bootstrapKey. ----
	newEpoch := oldEpoch + 1
	manifest := protocol.Manifest{
		V:             protocol.ProtocolV,
		UID:           uid,
		Epoch:         newEpoch,
		SchemaVersion: 1,
		BootstrapKey:  oldBootstrapKey,
		UpdatedAt:     now.Unix(),
	}
	if err := putManifest(ctx, deps.S3, manifest); err != nil {
		return nil, err
	}

	env := protocol.BootstrapEnvelope{
		V:              protocol.ProtocolV,
		Epoch:          newEpoch,
		BatchSeq:       k0,
		LastChangesKey: "",
		CreatedAt:      now.Unix(),
		Tables:         sBoot.ToTablesMap(),
	}
	envRaw, err := json.Marshal(env)
	if err != nil {
		return nil, fmt.Errorf("rebuild: marshal bootstrap envelope: %w", err)
	}
	var gzBuf bytes.Buffer
	gz := gzip.NewWriter(&gzBuf)
	if _, err := gz.Write(envRaw); err != nil {
		return nil, fmt.Errorf("rebuild: gzip bootstrap write: %w", err)
	}
	if err := gz.Close(); err != nil {
		return nil, fmt.Errorf("rebuild: gzip bootstrap close: %w", err)
	}
	bootstrapKey := s3.BootstrapKey(tsMs)
	if _, err := deps.S3.PutObject(ctx, bootstrapKey, gzBuf.Bytes(), "application/gzip"); err != nil {
		return nil, fmt.Errorf("rebuild: put bootstrap %q: %w", bootstrapKey, err)
	}

	manifest.BootstrapKey = bootstrapKey
	manifest.UpdatedAt = nowFn().Unix()
	if err := putManifest(ctx, deps.S3, manifest); err != nil {
		return nil, err
	}

	return &RebuildSummary{
		OldEpoch:               oldEpoch,
		NewEpoch:               newEpoch,
		BaselineBatchSeq:       k0,
		QuarantinedOutboxCount: quarantinedOutbox,
		ClearedAckConfirmCount: clearedAckConfirm,
	}, nil
}
