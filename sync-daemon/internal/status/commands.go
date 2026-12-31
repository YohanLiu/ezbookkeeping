package status

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"sync-daemon/internal/protocol"
)

// enqueueMu serializes filename allocation within this process so concurrent
// EnqueueCommand calls never overwrite each other's files (even on coarse ms clocks).
var enqueueMu sync.Mutex

var (
	safeIDRe      = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	alnumOnlyRe   = regexp.MustCompile(`[^A-Za-z0-9]+`)
	allowedAction = map[string]bool{
		protocol.ActionBindTx:            true,
		protocol.ActionReplayOnce:        true,
		protocol.ActionReturnFailed:      true,
		protocol.ActionBindPic:           true,
		protocol.ActionRetryPicUpload:    true,
		protocol.ActionAbandonPicAndFail: true,
	}
)

// validateCommand checks the inbox command fields and required per-type fields.
func validateCommand(cmd protocol.InboxCommand) error {
	if !allowedAction[cmd.Type] {
		return fmt.Errorf("status: unsupported command type %q", cmd.Type)
	}
	dev := strings.TrimSpace(cmd.DeviceID)
	if dev == "" || strings.Contains(dev, ":") || strings.ContainsAny(dev, `/\`+"\x00") {
		return fmt.Errorf("status: invalid deviceId %q (must be non-empty and contain no ':')", cmd.DeviceID)
	}
	if cmd.Seq <= 0 {
		return fmt.Errorf("status: seq must be > 0, got %d", cmd.Seq)
	}
	switch cmd.Type {
	case protocol.ActionBindTx:
		if strings.TrimSpace(cmd.ServerID) == "" {
			return errors.New("status: bind_tx requires non-empty serverId")
		}
	case protocol.ActionBindPic:
		if strings.TrimSpace(cmd.PictureID) == "" {
			return errors.New("status: bind_pic requires non-empty pictureId")
		}
	}
	return nil
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

// EnqueueCommand validates cmd and atomically writes it to inboxDir as
// <unixMs:13>-<alnumID>.json (0600 file, 0700 dir) via a hidden temp file
// (.cmd-*.tmp) in the same directory followed by os.Rename, so the daemon's
// inbox consumer (C14) never observes a half-written JSON file.
// Returns the final base filename (not the full path).
func EnqueueCommand(inboxDir string, cmd protocol.InboxCommand) (string, error) {
	if strings.TrimSpace(inboxDir) == "" {
		return "", errors.New("status: inboxDir must not be empty")
	}
	if err := validateCommand(cmd); err != nil {
		return "", err
	}
	if cmd.ID == "" {
		cmd.ID = fmt.Sprintf("%d%s", time.Now().UnixNano(), randomHex(4))
	}
	// Suffix must be pure alphanumeric ([A-Za-z0-9]+) to strictly match
	// <13-digit ms>-<alphanumeric>.json; invalid characters are stripped or
	// replaced by a random timestamp-based suffix to prevent path traversal.
	suffix := alnumOnlyRe.ReplaceAllString(cmd.ID, "")
	if suffix == "" {
		suffix = fmt.Sprintf("%d%s", time.Now().UnixNano(), randomHex(2))
	}
	if cmd.CreatedAt == 0 {
		// Align with protocol.InboxCommand doc: Unix milliseconds (same unit as filename).
		cmd.CreatedAt = time.Now().UnixMilli()
	}
	data, err := json.Marshal(cmd)
	if err != nil {
		return "", fmt.Errorf("status: marshal command: %w", err)
	}

	if err := os.MkdirAll(inboxDir, 0o700); err != nil {
		return "", fmt.Errorf("status: mkdir inbox: %w", err)
	}

	enqueueMu.Lock()
	defer enqueueMu.Unlock()

	tsMs := time.Now().UnixMilli()
	baseID := suffix
	filename := fmt.Sprintf("%d-%s.json", tsMs, baseID)
	for i := 0; ; i++ {
		if _, statErr := os.Stat(filepath.Join(inboxDir, filename)); os.IsNotExist(statErr) {
			break
		}
		// Disambiguate duplicate IDs / concurrent callers sharing the same ms tick.
		suffix = fmt.Sprintf("%s%s", baseID, randomHex(4))
		filename = fmt.Sprintf("%d-%s.json", tsMs, suffix)
	}

	tmpFile, err := os.CreateTemp(inboxDir, ".cmd-*.tmp")
	if err != nil {
		return "", fmt.Errorf("status: create temp command file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		cleanup()
		return "", fmt.Errorf("status: chmod temp command file: %w", err)
	}
	if _, err := tmpFile.Write(data); err != nil {
		cleanup()
		return "", fmt.Errorf("status: write temp command file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("status: close temp command file: %w", err)
	}

	finalPath := filepath.Join(inboxDir, filename)
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("status: rename command into inbox: %w", err)
	}
	return filename, nil
}
