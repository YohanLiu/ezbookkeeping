package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "github.com/mattn/go-sqlite3" // register the "sqlite3" driver
)

// Store wraps the daemon's own state.db SQLite database handle and serializes
// write transactions through WithTx.
//
// It must only be used for the daemon's own state.db (which runs in WAL mode),
// never for the production ezbookkeeping database.
type Store struct {
	db *sql.DB
	mu sync.Mutex
}

// Open opens (creating parent directories if needed) the daemon's state.db at
// dbPath with WAL, busy_timeout=5000, foreign_keys=ON and synchronous=NORMAL,
// restricts the pool to a single connection, and runs pending schema migrations
// based on PRAGMA user_version.
func Open(dbPath string) (*Store, error) {
	if dbPath == "" {
		return nil, errors.New("state: dbPath must not be empty")
	}

	dir := filepath.Dir(dbPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("state: create db directory %q: %w", dir, err)
	}

	dsn := "file:" + dbPath + "?_journal_mode=WAL&_busy_timeout=5000&_foreign_keys=on&_synchronous=NORMAL"
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, fmt.Errorf("state: open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("state: ping sqlite: %w", err)
	}

	s := &Store{db: db}
	if err := s.migrate(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}

	return s, nil
}

// Close closes the underlying database connection pool. It is safe to call
// Close more than once and safe to call concurrently with WithTx (Close waits
// for any in-flight WithTx to finish).
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.db.Close()
}

// DB returns the underlying *sql.DB for read queries (or direct SQL by
// downstream packages when outside a WithTx block).
//
// Because the pool has MaxOpenConns(1), callers must NEVER call DB().Query* /
// DB().Exec* from inside a WithTx callback — use the *sql.Tx passed to the
// callback instead, or it will deadlock waiting for the single connection.
func (s *Store) DB() *sql.DB {
	if s == nil {
		return nil
	}
	return s.db
}

// WithTx runs fn inside a single SQLite transaction guarded by the Store's
// mutex so concurrent WithTx calls are serialized.
//
//   - If fn returns an error, the transaction is rolled back and that exact
//     error is returned unwrapped.
//   - If fn panics, the transaction is rolled back, the mutex is released and
//     the panic is re-thrown.
//   - If fn returns nil, the transaction is committed.
//
// WithTx is NOT reentrant: fn must never call WithTx again on the same Store
// (non-reentrant mutex + MaxOpenConns(1) would deadlock), nor use Store.DB()
// inside fn. Pass the provided tx to all SQL queries inside fn.
func (s *Store) WithTx(ctx context.Context, fn func(*sql.Tx) error) error {
	if s == nil || s.db == nil {
		return errors.New("state: nil Store")
	}
	if fn == nil {
		return errors.New("state: nil WithTx callback")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("state: begin tx: %w", err)
	}

	defer func() {
		if p := recover(); p != nil {
			_ = tx.Rollback()
			panic(p)
		}
	}()

	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("state: commit tx: %w", err)
	}
	return nil
}

// migrate applies all schema steps above the current PRAGMA user_version in one
// transaction and updates PRAGMA user_version accordingly.
func (s *Store) migrate(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("state: begin migration tx: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var current int
	if err := tx.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current); err != nil {
		return fmt.Errorf("state: read user_version: %w", err)
	}
	if current > CurrentSchemaVersion {
		return fmt.Errorf("state: db user_version %d is newer than supported %d", current, CurrentSchemaVersion)
	}

	for v := current; v < CurrentSchemaVersion; v++ {
		for _, stmt := range SchemaMigrations[v] {
			if _, err := tx.ExecContext(ctx, stmt); err != nil {
				return fmt.Errorf("state: apply migration %d -> %d: %w", v, v+1, err)
			}
		}
		// SQLite does not allow bound parameters for PRAGMA statements.
		if _, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", v+1)); err != nil {
			return fmt.Errorf("state: set user_version=%d: %w", v+1, err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("state: commit migration tx: %w", err)
	}
	return nil
}
