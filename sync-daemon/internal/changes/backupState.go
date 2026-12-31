package changes

import (
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

const (
	c13MetaLastBackupAt        = "last_backup_at"
	c13MetaLastBackupSignature = "last_backup_signature"
	c13BackupIntervalSec       = 86400
	c13BackupKeepCount         = 7
	c13BackupKeyPrefix         = "daemon-backup/"
	c13BackupFilePrefix        = "daemon-backup/state-"
	c13BackupFileSuffix        = ".db.gz"
)

// BackupStateDBIfDue backs up the daemon's own state.db to the backup prefix
// once every 24h (or sooner only when ledger/batch cursor content changed after
// >=24h), keeps the newest 7 dated backups and updates daemon_meta markers only
// after full success.
func BackupStateDBIfDue(ctx context.Context, store *state.Store, stateDBPath string, client s3.API, now time.Time) (bool, error) {
	lastBackupAt := int64(0)
	if v, ok, err := store.GetMeta(ctx, c13MetaLastBackupAt); err != nil {
		return false, err
	} else if ok && v != "" {
		if n, parseErr := strconv.ParseInt(strings.TrimSpace(v), 10, 64); parseErr == nil {
			lastBackupAt = n
		}
	}
	if lastBackupAt > 0 && now.Unix()-lastBackupAt < c13BackupIntervalSec {
		return false, nil
	}

	var cnt, maxReplayed, sumSeq int64
	if err := store.DB().QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(MAX(replayed_at), 0), COALESCE(SUM(seq), 0) FROM replay_ledger`).
		Scan(&cnt, &maxReplayed, &sumSeq); err != nil {
		return false, fmt.Errorf("changes: compute ledger signature: %w", err)
	}
	issued, _, _, err := store.GetBatchCursors(ctx)
	if err != nil {
		return false, fmt.Errorf("changes: get issued batch seq for signature: %w", err)
	}
	sig := fmt.Sprintf("count=%d,max_replayed_at=%d,sum_seq=%d,last_issued_batch_seq=%d",
		cnt, maxReplayed, sumSeq, issued)

	if lastBackupAt > 0 {
		prevSig, _, err := store.GetMeta(ctx, c13MetaLastBackupSignature)
		if err != nil {
			return false, err
		}
		if prevSig == sig {
			return false, nil
		}
	}

	tmpDir, err := os.MkdirTemp("", "ebk-statebak-")
	if err != nil {
		return false, fmt.Errorf("changes: create state backup temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	tmpDB := filepath.Join(tmpDir, "state.db")
	if _, err := snapshot.OnlineBackupWithFallback(stateDBPath, tmpDB); err != nil {
		return false, fmt.Errorf("changes: online backup state.db: %w", err)
	}
	if err := snapshot.CheckIntegrity(tmpDB); err != nil {
		return false, fmt.Errorf("changes: check state.db backup integrity: %w", err)
	}
	raw, err := os.ReadFile(tmpDB)
	if err != nil {
		return false, fmt.Errorf("changes: read state.db backup snapshot: %w", err)
	}
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	if _, err := gw.Write(raw); err != nil {
		return false, fmt.Errorf("changes: gzip state.db backup: %w", err)
	}
	if err := gw.Close(); err != nil {
		return false, fmt.Errorf("changes: close state.db gzip stream: %w", err)
	}

	relKey := fmt.Sprintf("daemon-backup/state-%s.db.gz", now.Format("2006-01-02"))
	if _, err := client.PutObject(ctx, relKey, gzBuf.Bytes(), "application/gzip"); err != nil {
		return false, fmt.Errorf("changes: upload state.db backup %s: %w", relKey, err)
	}

	objs, err := client.ListObjects(ctx, c13BackupKeyPrefix, "")
	if err != nil {
		return false, fmt.Errorf("changes: list state backups: %w", err)
	}
	var keys []string
	for _, o := range objs {
		if strings.HasPrefix(o.Key, c13BackupFilePrefix) && strings.HasSuffix(o.Key, c13BackupFileSuffix) {
			keys = append(keys, o.Key)
		}
	}
	sort.Strings(keys)
	if len(keys) > c13BackupKeepCount {
		for _, oldKey := range keys[:len(keys)-c13BackupKeepCount] {
			if err := client.DeleteObject(ctx, oldKey); err != nil {
				return false, fmt.Errorf("changes: delete old state backup %s: %w", oldKey, err)
			}
		}
	}

	if err := store.SetMeta(ctx, c13MetaLastBackupAt, strconv.FormatInt(now.Unix(), 10)); err != nil {
		return false, err
	}
	if err := store.SetMeta(ctx, c13MetaLastBackupSignature, sig); err != nil {
		return false, err
	}
	return true, nil
}
