package daemon

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// ErrLockBusy is returned when another process holds the daemon state lock.
var ErrLockBusy = errors.New("daemon: lock busy")

// Lock is a held non-blocking flock on <stateDir>/state.db.lock.
type Lock struct {
	f *os.File
}

// AcquireLock takes an exclusive, non-blocking flock for stateDir.
func AcquireLock(stateDir string) (*Lock, error) {
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		return nil, fmt.Errorf("daemon: mkdir state dir: %w", err)
	}
	lockPath := filepath.Join(stateDir, "state.db.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, fmt.Errorf("daemon: open lock file: %w", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("%w: %v", ErrLockBusy, err)
	}
	return &Lock{f: f}, nil
}

// IsLockBusy reports whether err indicates lock contention.
func IsLockBusy(err error) bool {
	return errors.Is(err, ErrLockBusy)
}

// Release unlocks and closes the lock file. It intentionally never deletes
// state.db.lock: unlinking a lock file causes the classic inode race where a new
// process creates and locks a different inode while another process still
// holds (or later locks) the unlinked inode.
func (l *Lock) Release() error {
	if l == nil || l.f == nil {
		return nil
	}
	f := l.f
	l.f = nil
	errUnlock := syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	errClose := f.Close()
	if errUnlock != nil {
		return fmt.Errorf("daemon: flock unlock: %w", errUnlock)
	}
	if errClose != nil {
		return fmt.Errorf("daemon: close lock file: %w", errClose)
	}
	return nil
}
