package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"sync-daemon/internal/config"
	"sync-daemon/internal/protocol"
	"sync-daemon/internal/replay"
)

// processInboxCommands consumes top-level <stateDir>/inbox/*.json files in
// filename order while the caller holds flock. Successful commands move to
// inbox/done/; failing or malformed commands move to inbox/failed/ together
// with a redacted .err.txt so they are never retried indefinitely.
func processInboxCommands(ctx context.Context, deps RunnerDeps, rdeps replay.ReplayDeps) (doneCount, failedCount int, retErr error) {
	inboxDir := filepath.Join(deps.Cfg.StateDir, "inbox")
	entries, err := os.ReadDir(inboxDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, 0, nil
		}
		return 0, 0, fmt.Errorf("read inbox dir: %w", err)
	}

	names := make([]string, 0, len(entries))
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".json") {
			continue
		}
		names = append(names, name)
	}
	sort.Strings(names)

	doneDir := filepath.Join(inboxDir, "done")
	failedDir := filepath.Join(inboxDir, "failed")

	for _, name := range names {
		srcPath := filepath.Join(inboxDir, name)
		var cmd protocol.InboxCommand
		raw, rerr := os.ReadFile(srcPath)
		if rerr != nil {
			cmdErr := fmt.Errorf("read command file: %w", rerr)
			if merr := moveFailedInboxCommand(srcPath, failedDir, name, cmdErr, deps); merr != nil {
				retErr = errors.Join(retErr, merr)
			} else {
				failedCount++
			}
			continue
		}
		if uerr := json.Unmarshal(raw, &cmd); uerr != nil {
			cmdErr := fmt.Errorf("unmarshal command: %w", uerr)
			if merr := moveFailedInboxCommand(srcPath, failedDir, name, cmdErr, deps); merr != nil {
				retErr = errors.Join(retErr, merr)
			} else {
				failedCount++
			}
			continue
		}
		if strings.TrimSpace(cmd.DeviceID) == "" || cmd.Seq <= 0 {
			cmdErr := fmt.Errorf("invalid deviceId/seq (%q/%d)", cmd.DeviceID, cmd.Seq)
			if merr := moveFailedInboxCommand(srcPath, failedDir, name, cmdErr, deps); merr != nil {
				retErr = errors.Join(retErr, merr)
			} else {
				failedCount++
			}
			continue
		}

		if eerr := replay.ExecuteManualCommand(ctx, rdeps, cmd); eerr != nil {
			if merr := moveFailedInboxCommand(srcPath, failedDir, name, eerr, deps); merr != nil {
				retErr = errors.Join(retErr, merr)
			} else {
				failedCount++
			}
			continue
		}

		if merr := os.MkdirAll(doneDir, 0700); merr != nil {
			retErr = errors.Join(retErr, fmt.Errorf("mkdir inbox/done: %w", merr))
			continue
		}
		if merr := os.Rename(srcPath, filepath.Join(doneDir, name)); merr != nil {
			retErr = errors.Join(retErr, fmt.Errorf("move command %s to done: %w", name, merr))
			continue
		}
		doneCount++
	}
	return doneCount, failedCount, retErr
}

func moveFailedInboxCommand(srcPath, failedDir, name string, cmdErr error, deps RunnerDeps) error {
	if err := os.MkdirAll(failedDir, 0700); err != nil {
		return fmt.Errorf("mkdir inbox/failed: %w", err)
	}
	if err := os.Rename(srcPath, filepath.Join(failedDir, name)); err != nil {
		return fmt.Errorf("move failed command %s: %w", name, err)
	}
	redacted := config.Redact(cmdErr.Error(), deps.Cfg.AccessKey, deps.Cfg.SecretKey, deps.Cfg.APIToken)
	content := fmt.Sprintf("time: %s\nerror: %s\n", time.Now().Format(time.RFC3339), redacted)
	errName := strings.TrimSuffix(name, ".json") + ".err.txt"
	if err := os.WriteFile(filepath.Join(failedDir, errName), []byte(content), 0600); err != nil {
		return fmt.Errorf("write failed command reason %s: %w", errName, err)
	}
	return nil
}
