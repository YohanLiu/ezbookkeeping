package daemon

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"sync-daemon/internal/changes"
	"sync-daemon/internal/config"
	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/replay"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// RunnerDeps holds all dependencies for one flock-protected daemon cycle.
type RunnerDeps struct {
	Cfg                  *config.Config
	Store                *state.Store
	S3                   s3.API
	API                  ezapi.API
	LoadSnapshot         replay.LoadSnapshotFunc
	Now                  func() time.Time
	ForceExportBootstrap bool
	OnStep               func(step string)
}

func (d RunnerDeps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d RunnerDeps) loadSnapshot() replay.LoadSnapshotFunc {
	if d.LoadSnapshot != nil {
		return d.LoadSnapshot
	}
	prodPath := ""
	if d.Cfg != nil {
		prodPath = d.Cfg.ProdDBPath
	}
	return NewDefaultLoadSnapshot(prodPath)
}

func (d RunnerDeps) redact(text string) string {
	if d.Cfg == nil {
		return text
	}
	return config.Redact(text, d.Cfg.AccessKey, d.Cfg.SecretKey, d.Cfg.APIToken)
}

// NewDefaultLoadSnapshot returns a production snapshot loader that uses SQLite
// Online Backup into a fresh temp directory (never touching -journal files) and
// reads the mirror tables from the read-only snapshot copy.
func NewDefaultLoadSnapshot(prodDBPath string) replay.LoadSnapshotFunc {
	return func(ctx context.Context) (snapshot.Snapshot, error) {
		dir, err := os.MkdirTemp("", "ebk-dbsnap-")
		if err != nil {
			return nil, fmt.Errorf("daemon: create snapshot temp dir: %w", err)
		}
		defer os.RemoveAll(dir)

		tmpPath := filepath.Join(dir, "snap.db")
		if usedVac, err := snapshot.OnlineBackupWithFallback(prodDBPath, tmpPath); err != nil {
			return nil, fmt.Errorf("daemon: online backup production db: %w", err)
		} else if usedVac {
			log.Printf("daemon: warn: Online Backup failed; snapshot completed via VACUUM INTO fallback")
		}
		db, err := sql.Open("sqlite3", tmpPath+"?mode=ro")
		if err != nil {
			return nil, fmt.Errorf("daemon: open snapshot db: %w", err)
		}
		defer db.Close()

		snap, err := snapshot.ReadSnapshotTables(ctx, db)
		if err != nil {
			return nil, fmt.Errorf("daemon: read snapshot tables: %w", err)
		}
		return snap, nil
	}
}

// ProbeProductionSchema backs up prodDBPath to a temp file and runs
// snapshot.ProbeSchema against PRAGMA table_info on that backup copy.
func ProbeProductionSchema(ctx context.Context, prodDBPath string) (missingCritical []string, unknownNewCols []string, err error) {
	dir, err := os.MkdirTemp("", "ebk-schemaprobe-")
	if err != nil {
		return nil, nil, fmt.Errorf("daemon: create schema probe temp dir: %w", err)
	}
	defer os.RemoveAll(dir)

	tmpPath := filepath.Join(dir, "probe.db")
	if _, err := snapshot.OnlineBackupWithFallback(prodDBPath, tmpPath); err != nil {
		return nil, nil, fmt.Errorf("daemon: online backup for schema probe: %w", err)
	}
	db, err := sql.Open("sqlite3", tmpPath+"?mode=ro")
	if err != nil {
		return nil, nil, fmt.Errorf("daemon: open schema probe db: %w", err)
	}
	defer db.Close()

	return snapshot.ProbeSchema(ctx, db)
}

// RunOnce acquires the stateDir flock non-blockingly and runs one cycle.
// When another process holds the lock it immediately returns (false, nil, nil).
func RunOnce(ctx context.Context, deps RunnerDeps) (ran bool, report map[string]any, err error) {
	if deps.Cfg == nil {
		return false, nil, errors.New("daemon: nil Cfg")
	}
	lock, lerr := AcquireLock(deps.Cfg.StateDir)
	if lerr != nil {
		if IsLockBusy(lerr) {
			return false, nil, nil
		}
		return false, nil, lerr
	}
	defer lock.Release()

	report, err = runLockedCycle(ctx, deps)
	return true, report, err
}

func runLockedCycle(ctx context.Context, deps RunnerDeps) (map[string]any, error) {
	report := map[string]any{}
	var stepErrs []string
	addErr := func(step string, err error) {
		if err == nil {
			return
		}
		msg := deps.redact(fmt.Sprintf("%s: %v", step, err))
		stepErrs = append(stepErrs, msg)
		log.Printf("daemon: warn: %s", msg)
	}
	onStep := func(step string) {
		if deps.OnStep != nil {
			deps.OnStep(step)
		}
	}
	finishFatal := func(err error) (map[string]any, error) {
		if err != nil {
			stepErrs = append(stepErrs, deps.redact(err.Error()))
		}
		report["errors"] = stepErrs
		return report, err
	}

	store := deps.Store
	if store == nil || deps.S3 == nil {
		return finishFatal(errors.New("daemon: nil Store or S3 dependency"))
	}

	loadSnap := deps.loadSnapshot()
	nowSec := func() int64 { return deps.now().Unix() }

	// Step 0: manifest.
	onStep("manifest")
	uid := "1"
	manifest, err := changes.EnsureManifest(ctx, deps.S3, uid)
	if err != nil {
		return finishFatal(fmt.Errorf("daemon: ensure manifest: %w", err))
	}
	if manifest.SchemaVersion != 1 {
		return finishFatal(fmt.Errorf("daemon: unsupported manifest schemaVersion %d", manifest.SchemaVersion))
	}
	epoch := manifest.Epoch
	if manifest.UID != "" {
		uid = manifest.UID
	}
	report["epoch"] = epoch

	pubDeps := changes.PublisherDeps{
		Store: store,
		S3:    deps.S3,
		Epoch: epoch,
		Now:   deps.Now,
	}
	rdeps := replay.ReplayDeps{
		Store:        store,
		S3:           deps.S3,
		API:          deps.API,
		LoadSnapshot: loadSnap,
		Epoch:        epoch,
		Now:          nowSec,
	}

	// Step 0 continued: internal recovery + pending batch resend.
	changesBlocked := false
	onStep("recover")
	if _, err := store.ReconcileLedgerMutex(ctx); err != nil {
		addErr("reconcile_ledger_mutex", err)
	}
	if err := replay.RecoverInFlight(ctx, rdeps); err != nil {
		addErr("recover_in_flight", err)
	}
	onStep("probe_unknown") // unknown snapshot probing is performed inside RecoverInFlight above
	flushed, err := changes.FlushPendingBatch(ctx, pubDeps)
	if err != nil {
		// Keep the main flow moving so replay acks and closing steps can still succeed.
		changesBlocked = true
		report["changesBlocked"] = true
		addErr("flush_pending_batch", err)
	} else {
		report["pendingFlushed"] = flushed
	}

	// Schema gate before any transaction POST or new changes publish.
	onStep("probe_schema")
	missingCritical, unknownNewCols, perr := ProbeProductionSchema(ctx, deps.Cfg.ProdDBPath)
	if perr != nil {
		return finishFatal(fmt.Errorf("daemon: probe_schema: %w", perr))
	}
	if len(missingCritical) > 0 {
		return finishFatal(fmt.Errorf("daemon: probe_schema missing critical columns %v; sync stopped", missingCritical))
	}
	if len(unknownNewCols) > 0 {
		report["unknownNewCols"] = unknownNewCols
		log.Printf("daemon: warn: probe_schema unknown new columns: %v", unknownNewCols)
	}

	// Human inbox commands (under flock, before replaying new outbox items).
	onStep("inbox")
	inboxDone, inboxFailed, ierr := processInboxCommands(ctx, deps, rdeps)
	report["inboxDone"] = inboxDone
	report["inboxFailed"] = inboxFailed
	if ierr != nil {
		addErr("inbox", ierr)
	}

	// Step 2: confirm before replay.
	onStep("confirm")
	confirmNow := func() int64 { return deps.now().Unix() }
	processedConfirms, err := changes.ProcessConfirms(ctx, changes.ConfirmDeps{
		Store: store,
		S3:    deps.S3,
		API:   deps.API,
		Epoch: epoch,
		Now:   confirmNow,
	})
	report["confirmsProcessed"] = processedConfirms
	if err != nil {
		addErr("confirm", err)
	}

	// Step 3: replay outbox.
	onStep("replay")
	batchRes, err := replay.RunReplayStage(ctx, rdeps)
	report["replay"] = batchRes
	if batchRes.UnknownStopped {
		report["unknownStopped"] = true
		// Refresh read-only candidate_json for newly-unknown rows so this round's
		// hold tags can reference them immediately (never re-POSTs transactions).
		if rerr := replay.RecoverInFlight(ctx, rdeps); rerr != nil {
			addErr("recover_unknown_after_replay", rerr)
		}
	}
	if err != nil {
		addErr("replay", err)
	}

	// Step 4: changes diff + daemon_state mirror (+ bootstrap export when needed).
	onStep("changes")
	if !changesBlocked {
		pb, pbErr := store.GetPendingBatch(ctx)
		if pbErr != nil {
			addErr("get_pending_batch", pbErr)
			changesBlocked = true
		} else if pb != nil {
			changesBlocked = true
		}
	}
	report["changesBlocked"] = changesBlocked
	if !changesBlocked {
		snap, serr := loadSnap(ctx)
		step4OK := serr == nil
		if serr != nil {
			addErr("changes_load_snapshot", serr)
		} else {
			tags, terr := replay.BuildReplayAndHoldTags(ctx, store, snap)
			if terr != nil {
				step4OK = false
				addErr("changes_build_tags", terr)
			} else {
				published, batchSeq, perr := changes.PublishChanges(ctx, pubDeps, snap, tags)
				report["changesPublished"] = published
				if perr != nil {
					step4OK = false
					addErr("changes_publish", perr)
				} else if published {
					report["changesBatchSeq"] = batchSeq
				}
			}
		}
		if err := changes.MirrorDaemonState(ctx, store, deps.S3, epoch); err != nil {
			addErr("mirror_daemon_state", err)
		}
		if step4OK && (manifest.BootstrapKey == "" || deps.ForceExportBootstrap) {
			bk, berr := changes.ExportBootstrap(ctx, pubDeps, uid,
				func(s snapshot.Snapshot) map[string]protocol.RowTag {
					t, terr := replay.BuildReplayAndHoldTags(ctx, store, s)
					if terr != nil {
						addErr("bootstrap_build_tags", terr)
					}
					return t
				},
				changes.SnapshotProvider(loadSnap),
			)
			if berr != nil {
				addErr("export_bootstrap", berr)
			} else {
				report["bootstrapKey"] = bk
			}
		}
	}

	// Step 5: D15 ledger-driven ack repair.
	onStep("repair_acks")
	repaired, rerr := changes.RepairMissingAcks(ctx, store, deps.S3)
	report["acksRepaired"] = repaired
	if rerr != nil {
		addErr("repair_acks", rerr)
	}

	// Regular protection: daily state.db backup (warn only on failure).
	onStep("backup")
	backedUp, berr := changes.BackupStateDBIfDue(ctx, store, filepath.Join(deps.Cfg.StateDir, "state.db"), deps.S3, deps.now())
	report["stateBackedUp"] = backedUp
	if berr != nil {
		log.Printf("daemon: warn: backup state.db failed: %s", deps.redact(berr.Error()))
	}

	if len(stepErrs) > 0 {
		report["errors"] = stepErrs
	}
	return report, nil
}
