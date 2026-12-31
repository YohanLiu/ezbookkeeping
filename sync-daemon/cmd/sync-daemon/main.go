// Command sync-daemon is the production entry point for the offline-sync Mac
// daemon. By default it runs a single flock-protected cycle (--once).
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"sync-daemon/internal/changes"
	"sync-daemon/internal/config"
	"sync-daemon/internal/daemon"
	"sync-daemon/internal/ezapi"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/replay"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
	"sync-daemon/internal/status"
)

const defaultConfigPath = "~/.config/ebk-sync/config.yaml"

const rebuildUsageNote = `灾备重建操作属于破坏性运维步骤，必须同时显式传入 --i-understand-rebuild 才会执行，且一次只能指定以下其中一个：
  --restore-state-from <state.db.gz 路径>   从备份恢复 state.db（置 state_db_restored_from_backup=true）
  --clear-restored-flag                     人工核对桶内残留后清除恢复标记（置 false）
  --rebuild-from-scratch                    无备份全毁重建：隔离清空 outbox/acks/confirm，manifest.epoch+1 并导出新 bootstrap`

type cliDeps struct {
	stdout io.Writer
	stderr io.Writer

	loadConfig   func(path string) (*config.Config, config.ResolvedSecrets, error)
	newS3Client  func(cfg *config.Config, secrets config.ResolvedSecrets) (s3.API, error)
	newAPIClient func(cfg *config.Config, secrets config.ResolvedSecrets) ezapi.API
	loadSnapshot func(prodDBPath string) replay.LoadSnapshotFunc
	openStore    func(dbPath string) (*state.Store, error)
	openReadOnly func(dbPath string) (*sql.DB, error)
	runOnce      func(ctx context.Context, deps daemon.RunnerDeps) (bool, map[string]any, error)
	execOnce     func(ctx context.Context, selfExe, configPath string) error
	selfExe      func() (string, error)
	startStatus  func(ctx context.Context, addr string, handler http.Handler) error
	now          func() time.Time
}

func defaultCLIDeps() *cliDeps {
	d := &cliDeps{
		stdout:       os.Stdout,
		stderr:       os.Stderr,
		loadConfig:   config.Load,
		loadSnapshot: daemon.NewDefaultLoadSnapshot,
		openStore:    state.Open,
		openReadOnly: func(dbPath string) (*sql.DB, error) {
			return sql.Open("sqlite3", "file:"+dbPath+"?mode=ro&_busy_timeout=2000")
		},
		runOnce: daemon.RunOnce,
		selfExe: os.Executable,
		now:     time.Now,
	}
	d.newS3Client = func(cfg *config.Config, secrets config.ResolvedSecrets) (s3.API, error) {
		return s3.NewClient(s3.Config{
			Endpoint:         cfg.Endpoint,
			Region:           cfg.Region,
			Bucket:           cfg.Bucket,
			AccessKey:        secrets.AccessKey,
			SecretKey:        secrets.SecretKey,
			RootPrefix:       cfg.RootPrefix,
			UsePathStyle:     cfg.UsePathStyle,
			VirtualHostStyle: !cfg.UsePathStyle,
			Timeout:          time.Duration(cfg.HTTPTimeoutSec) * time.Second,
		})
	}
	d.newAPIClient = func(cfg *config.Config, secrets config.ResolvedSecrets) ezapi.API {
		c := ezapi.NewClient(cfg.EZAPIBaseURL, secrets.APIToken)
		c.HTTPClient.Timeout = time.Duration(cfg.HTTPTimeoutSec) * time.Second
		return c
	}
	d.execOnce = func(ctx context.Context, selfExe, configPath string) error {
		cmd := exec.CommandContext(ctx, selfExe, "--once", "--config", configPath)
		return cmd.Run()
	}
	d.startStatus = func(ctx context.Context, addr string, handler http.Handler) error {
		return status.StartStatusServer(ctx, addr, handler)
	}
	return d
}

// secretBox stores the most recently resolved credentials so main-level panic
// recovery and fatal error logging can redact even unexpected failures.
type secretBox struct {
	mu      sync.RWMutex
	secrets config.ResolvedSecrets
	extra   [3]string
}

func (b *secretBox) set(secrets config.ResolvedSecrets, cfg *config.Config) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.secrets = secrets
	if cfg != nil {
		b.extra = [3]string{cfg.AccessKey, cfg.SecretKey, cfg.APIToken}
	}
}

func (b *secretBox) redact(text string) string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return config.Redact(text, b.secrets.AccessKey, b.secrets.SecretKey, b.secrets.APIToken, b.extra[0], b.extra[1], b.extra[2])
}

var activeSecrets secretBox

func redactedError(err error) error {
	if err == nil {
		return nil
	}
	return errors.New(activeSecrets.redact(err.Error()))
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	defer func() {
		if r := recover(); r != nil {
			fmt.Fprintf(os.Stderr, "sync-daemon panic: %s\n", activeSecrets.redact(fmt.Sprint(r)))
			os.Exit(1)
		}
	}()

	if err := runCLI(ctx, os.Args[1:], defaultCLIDeps()); err != nil {
		fmt.Fprintf(os.Stderr, "sync-daemon: %s\n", activeSecrets.redact(err.Error()))
		os.Exit(1)
	}
}

// runCLI parses flags and dispatches to the selected mode. It never calls
// os.Exit directly so tests can invoke it safely in-process.
func runCLI(ctx context.Context, args []string, deps *cliDeps) (retErr error) {
	if deps == nil {
		deps = defaultCLIDeps()
	}
	if deps.stdout == nil {
		deps.stdout = io.Discard
	}
	if deps.stderr == nil {
		deps.stderr = io.Discard
	}
	defer func() {
		if p := recover(); p != nil {
			retErr = errors.New(activeSecrets.redact(fmt.Sprintf("panic: %v", p)))
		}
	}()

	fs := flag.NewFlagSet("sync-daemon", flag.ContinueOnError)
	fs.SetOutput(deps.stderr)
	var (
		cfgPath           = fs.String("config", defaultConfigPath, "YAML config file path (supports leading ~)")
		onceFlag          = fs.Bool("once", false, "run one sync cycle and exit (default mode; exits 0 silently when flock is busy)")
		loopFlag          = fs.Bool("loop", false, "run cycles forever at cronIntervalSec; also serve loopback status page when statusListen is set")
		serveStatusFlag   = fs.Bool("serve-status", false, "serve loopback verification status page and run scheduled cycles like --loop")
		statusFlag        = fs.Bool("status", false, "print read-only status text from state.db and exit (no flock, no writes)")
		exportBootstrap   = fs.Bool("export-bootstrap", false, "hold flock, ensure manifest, export bootstrap and update manifest.bootstrapKey")
		restoreFrom       = fs.String("restore-state-from", "", "restore state.db from a .db.gz backup file (requires --i-understand-rebuild)")
		clearRestoredFlag = fs.Bool("clear-restored-flag", false, "clear state_db_restored_from_backup after manual verification (requires --i-understand-rebuild)")
		rebuildScratch    = fs.Bool("rebuild-from-scratch", false, "no-backup epoch+1 rebuild of state.db and quarantine bucket leftovers (requires --i-understand-rebuild)")
		confirmRebuild    = fs.Bool("i-understand-rebuild", false, "explicit confirmation required for every disaster recovery / rebuild flag")
	)
	fs.Usage = func() {
		fmt.Fprintln(deps.stderr, "Usage: sync-daemon [mode flags] [--config path]")
		fs.PrintDefaults()
		fmt.Fprintln(deps.stderr, "\nDisaster recovery flags (each requires --i-understand-rebuild):")
		fmt.Fprintln(deps.stderr, rebuildUsageNote)
	}

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return redactedError(err)
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected positional arguments %v\n%s", fs.Args(), rebuildUsageNote)
	}

	rebuildCount := 0
	if strings.TrimSpace(*restoreFrom) != "" {
		rebuildCount++
	}
	if *clearRestoredFlag {
		rebuildCount++
	}
	if *rebuildScratch {
		rebuildCount++
	}
	if rebuildCount > 0 || *confirmRebuild {
		if rebuildCount != 1 || !*confirmRebuild {
			return errors.New("拒绝执行灾备操作：每个灾备 flag 都必须单独指定且同时显式传 --i-understand-rebuild。\n" + rebuildUsageNote)
		}
	}

	runModeCount := 0
	for _, b := range []bool{*onceFlag, *loopFlag, *serveStatusFlag, *statusFlag, *exportBootstrap} {
		if b {
			runModeCount++
		}
	}
	if rebuildCount == 0 && runModeCount > 1 {
		return errors.New("mode flags --once / --loop / --serve-status / --status / --export-bootstrap are mutually exclusive")
	}
	if rebuildCount > 0 && runModeCount > 0 {
		return errors.New("disaster recovery flags cannot be combined with normal run/status/bootstrap modes")
	}

	cfg, secrets, err := deps.loadConfig(*cfgPath)
	if err != nil {
		return redactedError(err)
	}
	activeSecrets.set(secrets, cfg)
	redact := func(text string) string {
		return config.Redact(text, secrets.AccessKey, secrets.SecretKey, secrets.APIToken, cfg.AccessKey, cfg.SecretKey, cfg.APIToken)
	}
	logger := log.New(redactingWriter{w: deps.stderr, redact: redact}, "sync-daemon: ", log.LstdFlags)

	// Disaster-recovery operations acquire and manage flock internally.
	if rebuildCount > 0 {
		switch {
		case strings.TrimSpace(*restoreFrom) != "":
			backupPath := strings.TrimSpace(*restoreFrom)
			if err := RestoreStateFromBackup(ctx, cfg.StateDir, backupPath); err != nil {
				return redactedError(err)
			}
			fmt.Fprintf(deps.stdout, "已恢复 %s 到 %s，并置 state_db_restored_from_backup=true（桶内未命中账本的 outbox 将走 unknown 核查，不直接 POST）\n",
				backupPath, filepath.Join(cfg.StateDir, "state.db"))
			return nil
		case *clearRestoredFlag:
			if err := ClearRestoredFlag(ctx, cfg.StateDir); err != nil {
				return redactedError(err)
			}
			fmt.Fprintln(deps.stdout, "已置 state_db_restored_from_backup=false")
			return nil
		case *rebuildScratch:
			s3Client, err := deps.newS3Client(cfg, secrets)
			if err != nil {
				return redactedError(err)
			}
			sum, err := RebuildStateFromScratch(ctx, RebuildDeps{
				StateDir:     cfg.StateDir,
				S3:           s3Client,
				LoadSnapshot: deps.loadSnapshot(cfg.ProdDBPath),
				Now:          deps.now,
			})
			if err != nil {
				return redactedError(err)
			}
			fmt.Fprintf(deps.stdout, "无备份重建完成：epoch %d -> %d, baseline batchSeq=%d, 隔离 outbox=%d 个, 清理 acks/confirm=%d 个\n",
				sum.OldEpoch, sum.NewEpoch, sum.BaselineBatchSeq, sum.QuarantinedOutboxCount, sum.ClearedAckConfirmCount)
			return nil
		}
	}

	// --status is strictly read-only: no flock, no state.Open (which migrates).
	if *statusFlag {
		dbPath := filepath.Join(cfg.StateDir, "state.db")
		if _, err := os.Stat(dbPath); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("state.db 不存在（%s）：daemon 尚未运行，暂无状态可查询", dbPath)
			}
			return redactedError(err)
		}
		db, err := deps.openReadOnly(dbPath)
		if err != nil {
			return redactedError(err)
		}
		defer db.Close()
		rep, err := status.BuildStatusReport(ctx, db)
		if err != nil {
			return redactedError(err)
		}
		status.RenderStatusText(deps.stdout, rep)
		return nil
	}

	s3Client, err := deps.newS3Client(cfg, secrets)
	if err != nil {
		return redactedError(err)
	}
	loadSnap := deps.loadSnapshot(cfg.ProdDBPath)

	// Runner cfg copy carries resolved secrets ONLY for in-process log redaction
	// inside daemon/replay packages (s3.Client was already built above).
	runnerCfg := *cfg
	runnerCfg.AccessKey = secrets.AccessKey
	runnerCfg.SecretKey = secrets.SecretKey
	runnerCfg.APIToken = secrets.APIToken

	if *exportBootstrap {
		lock, err := daemon.AcquireLock(cfg.StateDir)
		if err != nil {
			return redactedError(err)
		}
		defer lock.Release()

		store, err := deps.openStore(filepath.Join(cfg.StateDir, "state.db"))
		if err != nil {
			return redactedError(err)
		}
		defer store.Close()

		uid := "1"
		m, err := changes.EnsureManifest(ctx, s3Client, uid)
		if err != nil {
			return redactedError(err)
		}
		if m.UID != "" {
			uid = m.UID
		}
		pubDeps := changes.PublisherDeps{
			Store: store,
			S3:    s3Client,
			Epoch: m.Epoch,
			Now:   deps.now,
		}
		bk, err := changes.ExportBootstrap(ctx, pubDeps, uid,
			func(s snapshot.Snapshot) map[string]protocol.RowTag {
				tags, terr := replay.BuildReplayAndHoldTags(ctx, store, s)
				if terr != nil {
					logger.Printf("warn: build replay/hold tags: %v", terr)
					return nil
				}
				return tags
			},
			changes.SnapshotProvider(loadSnap),
		)
		if err != nil {
			return redactedError(err)
		}
		fmt.Fprintf(deps.stdout, "bootstrap exported: %s (epoch=%d)\n", bk, m.Epoch)
		return nil
	}

	// Remaining modes: --once (default), --loop, --serve-status.
	mode := "once"
	if *loopFlag || *serveStatusFlag {
		mode = "loop"
	}
	if *serveStatusFlag && cfg.StatusListen == "" {
		return errors.New("--serve-status 需要非空 statusListen（当前配置 statusListen 为空，HTTP 状态页已被禁用）")
	}

	store, err := deps.openStore(filepath.Join(cfg.StateDir, "state.db"))
	if err != nil {
		return redactedError(err)
	}
	defer store.Close()

	apiClient := deps.newAPIClient(cfg, secrets)
	rdeps := daemon.RunnerDeps{
		Cfg:          &runnerCfg,
		Store:        store,
		S3:           s3Client,
		API:          apiClient,
		LoadSnapshot: loadSnap,
		Now:          deps.now,
	}

	runOneCycle := func() bool {
		ran, report, err := deps.runOnce(ctx, rdeps)
		if err != nil {
			logger.Printf("cycle finished with error: %v", err)
		}
		if !ran {
			return false
		}
		if len(report) > 0 {
			if b, jerr := json.Marshal(report); jerr == nil {
				logger.Printf("cycle report: %s", string(b))
			}
		}
		return true
	}

	if mode == "once" {
		ran, report, err := deps.runOnce(ctx, rdeps)
		if err != nil {
			return redactedError(err)
		}
		if !ran {
			// flock held by another cycle/process: exit 0 silently (spec C16).
			return nil
		}
		if report != nil {
			if b, jerr := json.Marshal(report); jerr == nil {
				logger.Printf("report: %s", string(b))
			} else {
				logger.Printf("report: %v", report)
			}
		}
		return nil
	}

	// Loop mode: status server (if configured) + periodic cycles until ctx done.
	loopCtx, cancelLoop := context.WithCancel(ctx)
	defer cancelLoop()

	serverErrCh := make(chan error, 1)
	if cfg.StatusListen != "" {
		inboxDir := filepath.Join(cfg.StateDir, "inbox")
		qrPayloadFunc := func() ([]byte, error) {
			payload := map[string]any{
				"v":          1,
				"s3Endpoint": cfg.Endpoint,
				"s3Region":   cfg.Region,
				"bucket":     cfg.Bucket,
				"rootPrefix": cfg.RootPrefix,
				"accessKey":  secrets.AccessKey,
				"secretKey":  secrets.SecretKey,
			}
			if cfg.MobileMacBaseURL != "" {
				payload["macBaseUrl"] = cfg.MobileMacBaseURL
			}
			return json.Marshal(payload)
		}
		afterEnqueue := func() {
			selfPath := ""
			if deps.selfExe != nil {
				selfPath, _ = deps.selfExe()
			}
			if selfPath == "" {
				logger.Printf("warn: cannot determine executable path for afterEnqueue --once")
				return
			}
			// Child process competes for flock itself; if a cycle is running it exits 0 immediately.
			go func() {
				if err := deps.execOnce(context.Background(), selfPath, *cfgPath); err != nil {
					logger.Printf("warn: afterEnqueue --once exited with: %v", err)
				}
			}()
		}
		handler := status.NewStatusHandler(store, inboxDir, filepath.Join(inboxDir, "failed"), qrPayloadFunc, afterEnqueue)
		go func() {
			serverErrCh <- deps.startStatus(loopCtx, cfg.StatusListen, handler)
		}()
		logger.Printf("status HTTP server listening on http://%s/", cfg.StatusListen)
	}

	interval := time.Duration(cfg.CronIntervalSec) * time.Second
	if interval <= 0 {
		interval = time.Duration(config.DefaultCronIntervalSec) * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	// Run an initial cycle right away, then tick on cronIntervalSec.
	runOneCycle()

	for {
		select {
		case <-loopCtx.Done():
			if cfg.StatusListen != "" {
				select {
				case serr := <-serverErrCh:
					if serr != nil {
						logger.Printf("status server exited: %v", serr)
					}
				case <-time.After(2 * time.Second):
				}
			}
			return nil
		case serr := <-serverErrCh:
			if serr != nil {
				return redactedError(serr)
			}
			return nil
		case <-ticker.C:
			runOneCycle()
		}
	}
}

type redactingWriter struct {
	w      io.Writer
	redact func(string) string
}

func (rw redactingWriter) Write(p []byte) (int, error) {
	out := p
	if rw.redact != nil {
		out = []byte(rw.redact(string(p)))
	}
	n, err := rw.w.Write(out)
	if err == nil && len(out) != len(p) {
		// Report full input consumption so log.Printf never sees a short write.
		return len(p), nil
	}
	return n, err
}
