package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func testCtx(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func columnInfo(t *testing.T, db *sql.DB, table string) (map[string]sqlColumn, []string) {
	t.Helper()
	rows, err := db.Query("PRAGMA table_info(" + table + ")")
	if err != nil {
		t.Fatalf("PRAGMA table_info(%s): %v", table, err)
	}
	defer rows.Close()

	cols := make(map[string]sqlColumn)
	var order []string
	for rows.Next() {
		var c sqlColumn
		var notNull int
		var defVal sql.NullString
		if err := rows.Scan(&c.cid, &c.name, &c.colType, &notNull, &defVal, &c.pk); err != nil {
			t.Fatalf("scan table_info(%s): %v", table, err)
		}
		c.notNull = notNull != 0
		c.hasDefault = defVal.Valid
		if defVal.Valid {
			c.defaultVal = defVal.String
		}
		cols[c.name] = c
		order = append(order, c.name)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("table_info(%s) rows: %v", table, err)
	}
	return cols, order
}

type sqlColumn struct {
	cid        int
	name       string
	colType    string
	notNull    bool
	hasDefault bool
	defaultVal string
	pk         int
}

func tableCount(t *testing.T, q interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}, table string) int {
	t.Helper()
	var n int
	if err := q.QueryRowContext(context.Background(), "SELECT COUNT(*) FROM "+table).Scan(&n); err != nil {
		t.Fatalf("count %s: %v", table, err)
	}
	return n
}

func TestDBOpenCloseReopenIdempotent(t *testing.T) {
	if len(SchemaMigrations) != CurrentSchemaVersion {
		t.Fatalf("len(SchemaMigrations)=%d, CurrentSchemaVersion=%d", len(SchemaMigrations), CurrentSchemaVersion)
	}
	if _, err := Open(""); err == nil {
		t.Fatal("Open(\"\") expected error, got nil")
	}

	dbPath := filepath.Join(t.TempDir(), "nested", "state-subdir", "state.db")
	ctx := testCtx(t)

	s, err := Open(dbPath)
	if err != nil {
		t.Fatalf("first Open: %v", err)
	}
	if err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx,
			`INSERT INTO daemon_meta (key, value) VALUES ('persist_check', 'keep-me')`)
		return err
	}); err != nil {
		t.Fatalf("insert meta on first open: %v", err)
	}

	var uv int
	if err := s.DB().QueryRowContext(ctx, "PRAGMA user_version").Scan(&uv); err != nil {
		t.Fatalf("query user_version: %v", err)
	}
	if uv != CurrentSchemaVersion {
		t.Fatalf("user_version=%d, want %d", uv, CurrentSchemaVersion)
	}

	// Multiple sequential Close calls must be safe.
	if err := s.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}

	for round := 1; round <= 3; round++ {
		s, err = Open(dbPath)
		if err != nil {
			t.Fatalf("reopen #%d: %v", round, err)
		}
		var val string
		if err := s.DB().QueryRowContext(ctx,
			`SELECT value FROM daemon_meta WHERE key = 'persist_check'`).Scan(&val); err != nil {
			t.Fatalf("reopen #%d read persisted row: %v", round, err)
		}
		if val != "keep-me" {
			t.Fatalf("reopen #%d value=%q, want keep-me", round, val)
		}
		if err := s.DB().QueryRowContext(ctx, "PRAGMA user_version").Scan(&uv); err != nil {
			t.Fatalf("reopen #%d user_version: %v", round, err)
		}
		if uv != CurrentSchemaVersion {
			t.Fatalf("reopen #%d user_version=%d, want %d", round, uv, CurrentSchemaVersion)
		}
		if err := s.Close(); err != nil {
			t.Fatalf("reopen #%d Close: %v", round, err)
		}
	}

	// A database from a newer schema version must be refused cleanly.
	s, err = Open(dbPath)
	if err != nil {
		t.Fatalf("open before user_version bump: %v", err)
	}
	if _, err := s.DB().ExecContext(ctx, "PRAGMA user_version = 999"); err != nil {
		t.Fatalf("set user_version=999: %v", err)
	}
	_ = s.Close()
	if s2, err := Open(dbPath); err == nil {
		_ = s2.Close()
		t.Fatal("Open with user_version=999 expected error, got nil")
	}
}

func TestDBPragmasWALAndForeignKeys(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "state.db")
	s, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	ctx := testCtx(t)

	var journalMode string
	if err := s.DB().QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journalMode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if strings.ToLower(journalMode) != "wal" {
		t.Fatalf("journal_mode=%q, want wal", journalMode)
	}

	var foreignKeys int
	if err := s.DB().QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&foreignKeys); err != nil {
		t.Fatalf("query foreign_keys: %v", err)
	}
	if foreignKeys != 1 {
		t.Fatalf("foreign_keys=%d, want 1", foreignKeys)
	}

	var busyTimeout int
	if err := s.DB().QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
		t.Fatalf("query busy_timeout: %v", err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("busy_timeout=%d, want 5000", busyTimeout)
	}

	// foreign_keys is a per-connection setting; verify inside WithTx as well.
	if err := s.WithTx(ctx, func(tx *sql.Tx) error {
		var fk int
		if err := tx.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&fk); err != nil {
			return err
		}
		if fk != 1 {
			return fmt.Errorf("in-tx foreign_keys=%d, want 1", fk)
		}
		return nil
	}); err != nil {
		t.Fatalf("WithTx foreign_keys check: %v", err)
	}

	// Reopen and confirm WAL mode persists on the database file.
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	s, err = Open(dbPath)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer s.Close()
	if err := s.DB().QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&journalMode); err != nil {
		t.Fatalf("reopen journal_mode: %v", err)
	}
	if strings.ToLower(journalMode) != "wal" {
		t.Fatalf("reopen journal_mode=%q, want wal", journalMode)
	}
}

func TestDBTablesColumnsAndIndexes(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	wantTables := []string{
		"daemon_meta",
		"in_flight",
		"pending_batch",
		"replay_ledger",
		"snapshot_row_hash",
		"uploaded_picture_map",
	}
	rows, err := s.DB().Query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
	if err != nil {
		t.Fatalf("query sqlite_master tables: %v", err)
	}
	var gotTables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan table name: %v", err)
		}
		gotTables = append(gotTables, name)
	}
	rows.Close()
	if !reflect.DeepEqual(gotTables, wantTables) {
		t.Fatalf("tables = %v, want %v", gotTables, wantTables)
	}

	wantCols := map[string][]string{
		"replay_ledger": {
			"device_id", "seq", "local_id", "related_local_id", "status", "code",
			"error_code", "error_message", "payload_hash", "server_id", "related_server_id",
			"row_ids_json", "ack_body", "uploaded_picture_ids", "replayed_at", "confirmed",
		},
		"in_flight": {
			"device_id", "seq", "local_id", "related_local_id", "stage", "state",
			"staging_key", "client_session_id", "req_time_sec", "known_server_id",
			"submitted_at", "payload_json", "payload_hash", "candidate_json",
			"last_error", "created_at", "updated_at",
		},
		"snapshot_row_hash": {"table_name", "record_id", "row_hash"},
		"pending_batch":     {"id", "batch_seq", "object_key", "envelope_bytes", "hash_delta_json", "created_at"},
		"daemon_meta":       {"key", "value"},
		"uploaded_picture_map": {
			"staging_key", "server_picture_id", "sha256", "client_session_id", "uploaded_at",
		},
	}

	for table, expectedCols := range wantCols {
		_, order := columnInfo(t, s.DB(), table)
		if !reflect.DeepEqual(order, expectedCols) {
			t.Errorf("table %s columns = %v, want %v", table, order, expectedCols)
		}
	}

	// Specific assertions called out in task C01 acceptance criteria.
	rlCols, _ := columnInfo(t, s.DB(), "replay_ledger")
	for _, key := range []string{"uploaded_picture_ids", "confirmed", "row_ids_json", "ack_body"} {
		c, ok := rlCols[key]
		if !ok {
			t.Errorf("replay_ledger missing key column %s", key)
			continue
		}
		if !c.notNull {
			t.Errorf("replay_ledger.%s expected NOT NULL", key)
		}
	}
	if rlCols["row_ids_json"].defaultVal != "'{}'" {
		t.Errorf("row_ids_json default = %q, want '{}'", rlCols["row_ids_json"].defaultVal)
	}
	if rlCols["uploaded_picture_ids"].defaultVal != "'[]'" {
		t.Errorf("uploaded_picture_ids default = %q, want '[]'", rlCols["uploaded_picture_ids"].defaultVal)
	}
	if rlCols["confirmed"].defaultVal != "0" {
		t.Errorf("confirmed default = %q, want 0", rlCols["confirmed"].defaultVal)
	}

	ifCols, _ := columnInfo(t, s.DB(), "in_flight")
	for _, key := range []string{"stage", "state", "known_server_id", "payload_json", "staging_key", "created_at", "updated_at"} {
		c, ok := ifCols[key]
		if !ok {
			t.Errorf("in_flight missing key column %s", key)
			continue
		}
		if !c.notNull && (key == "stage" || key == "state" || key == "payload_json" || key == "created_at" || key == "updated_at") {
			t.Errorf("in_flight.%s expected NOT NULL", key)
		}
	}

	// Primary keys.
	wantPK := map[string][]string{
		"replay_ledger":        {"device_id", "seq"},
		"in_flight":            {"device_id", "seq"},
		"snapshot_row_hash":    {"table_name", "record_id"},
		"pending_batch":        {"id"},
		"daemon_meta":          {"key"},
		"uploaded_picture_map": {"staging_key"},
	}
	for table, pkCols := range wantPK {
		cols, _ := columnInfo(t, s.DB(), table)
		var gotPK []string
		for pos := 1; pos <= len(pkCols); pos++ {
			found := ""
			for name, c := range cols {
				if c.pk == pos {
					found = name
					break
				}
			}
			gotPK = append(gotPK, found)
		}
		if !reflect.DeepEqual(gotPK, pkCols) {
			t.Errorf("table %s PK = %v, want %v", table, gotPK, pkCols)
		}
	}

	// Ordinary (non-unique) indexes on exact column lists.
	assertOrdinaryIndex := func(table string, wantIndexCols []string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		// Read all index names first and close rows before issuing further queries
		// on s.DB() (MaxOpenConns(1) forbids nested queries on the pool).
		rows, err := s.DB().QueryContext(ctx, "PRAGMA index_list("+table+")")
		if err != nil {
			t.Fatalf("PRAGMA index_list(%s): %v", table, err)
		}
		type idxMeta struct {
			name   string
			unique int
		}
		var indexes []idxMeta
		for rows.Next() {
			var seq, unique, partial int
			var name, origin string
			if err := rows.Scan(&seq, &name, &unique, &origin, &partial); err != nil {
				rows.Close()
				t.Fatalf("scan index_list: %v", err)
			}
			indexes = append(indexes, idxMeta{name: name, unique: unique})
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			t.Fatalf("index_list rows: %v", err)
		}
		rows.Close()

		found := false
		for _, idx := range indexes {
			if idx.unique != 0 {
				continue
			}
			idxRows, err := s.DB().QueryContext(ctx, "PRAGMA index_info("+idx.name+")")
			if err != nil {
				t.Fatalf("PRAGMA index_info(%s): %v", idx.name, err)
			}
			var idxCols []string
			for idxRows.Next() {
				var seqno, cid int
				var colName sql.NullString
				if err := idxRows.Scan(&seqno, &cid, &colName); err != nil {
					idxRows.Close()
					t.Fatalf("scan index_info: %v", err)
				}
				idxCols = append(idxCols, colName.String)
			}
			if err := idxRows.Err(); err != nil {
				idxRows.Close()
				t.Fatalf("index_info rows: %v", err)
			}
			idxRows.Close()
			if reflect.DeepEqual(idxCols, wantIndexCols) {
				found = true
			}
		}
		if err := rows.Err(); err != nil {
			t.Fatalf("index_list rows: %v", err)
		}
		if !found {
			t.Errorf("table %s missing ordinary non-unique index on %v", table, wantIndexCols)
		}
	}
	assertOrdinaryIndex("replay_ledger", []string{"status", "confirmed"})
	assertOrdinaryIndex("replay_ledger", []string{"server_id"})
	assertOrdinaryIndex("uploaded_picture_map", []string{"server_picture_id"})
}

func TestDBInsertDefaults(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	ctx := testCtx(t)
	if err := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO replay_ledger (device_id, seq, status, ack_body, replayed_at)
			VALUES ('dev1', 1, 'success', '{"ok":true}', 1700000000)`); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO in_flight (device_id, seq, state, submitted_at, payload_json, created_at, updated_at)
			VALUES ('dev1', 2, 'posting', 1700000001, '{}', 1700000001, 1700000001)`); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("WithTx insert defaults: %v", err)
	}

	var rowIDs, picIDs string
	var confirmed int
	if err := s.DB().QueryRowContext(ctx,
		`SELECT row_ids_json, uploaded_picture_ids, confirmed FROM replay_ledger WHERE device_id='dev1' AND seq=1`).
		Scan(&rowIDs, &picIDs, &confirmed); err != nil {
		t.Fatalf("read ledger defaults: %v", err)
	}
	if rowIDs != "{}" || picIDs != "[]" || confirmed != 0 {
		t.Fatalf("defaults got (%q, %q, %d), want ('{}', '[]', 0)", rowIDs, picIDs, confirmed)
	}

	var stage string
	if err := s.DB().QueryRowContext(ctx,
		`SELECT stage FROM in_flight WHERE device_id='dev1' AND seq=2`).Scan(&stage); err != nil {
		t.Fatalf("read in_flight defaults: %v", err)
	}
	if stage != "transaction" {
		t.Fatalf("in_flight default stage = %q, want transaction", stage)
	}
}

func TestDBPendingBatchCheckConstraint(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	ctx := testCtx(t)
	// Valid id=1 insert must succeed.
	if _, err := s.DB().ExecContext(ctx, `
		INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
		VALUES (1, 1, 'changes/000000000001-1.json', x'7b7d', '[]', 1700000000)`); err != nil {
		t.Fatalf("insert id=1 should succeed: %v", err)
	}

	// id=2 must be rejected by CHECK (id = 1).
	if _, err := s.DB().ExecContext(ctx, `
		INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
		VALUES (2, 2, 'changes/000000000002-2.json', x'7b7d', '[]', 1700000000)`); err == nil {
		t.Fatal("insert pending_batch id=2 expected CHECK failure, got nil error")
	}

	// id=0 must also be rejected by CHECK (id = 1).
	if _, err := s.DB().ExecContext(ctx, `
		INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
		VALUES (0, 3, 'k', x'00', '[]', 1)`); err == nil {
		t.Fatal("insert pending_batch id=0 expected CHECK failure, got nil error")
	}

	// Second id=1 must be rejected by PRIMARY KEY uniqueness.
	if _, err := s.DB().ExecContext(ctx, `
		INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
		VALUES (1, 4, 'k', x'00', '[]', 1)`); err == nil {
		t.Fatal("duplicate pending_batch id=1 expected PK failure, got nil error")
	}

	// Single-row outbox must still hold only the original row.
	if n := tableCount(t, s.DB(), "pending_batch"); n != 1 {
		t.Fatalf("pending_batch count = %d, want 1", n)
	}
}

func TestDBConcurrentWithTxIncrements(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	ctx := testCtx(t)
	if _, err := s.DB().ExecContext(ctx, `INSERT INTO daemon_meta (key, value) VALUES ('counter', '0')`); err != nil {
		t.Fatalf("seed counter: %v", err)
	}

	const workers = 20
	var wg sync.WaitGroup
	errCh := make(chan error, workers*2)

	// Concurrent readers outside WithTx using DB() exercise pool behavior too.
	stopReaders := make(chan struct{})
	var readerWG sync.WaitGroup
	readerWG.Add(1)
	go func() {
		defer readerWG.Done()
		for {
			select {
			case <-stopReaders:
				return
			default:
			}
			var n int
			if err := s.DB().QueryRow(`SELECT COUNT(*) FROM daemon_meta`).Scan(&n); err != nil {
				errCh <- fmt.Errorf("concurrent DB() read: %w", err)
				return
			}
		}
	}()

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			err := s.WithTx(ctx, func(tx *sql.Tx) error {
				// Deliberately do read-modify-write (not a single atomic SQL UPDATE)
				// so lost updates would happen without proper serialization.
				var cur string
				if err := tx.QueryRowContext(ctx,
					`SELECT value FROM daemon_meta WHERE key='counter'`).Scan(&cur); err != nil {
					return err
				}
				n, err := strconv.Atoi(cur)
				if err != nil {
					return err
				}
				if _, err := tx.ExecContext(ctx,
					`UPDATE daemon_meta SET value=? WHERE key='counter'`,
					strconv.Itoa(n+1)); err != nil {
					return err
				}
				// Each worker also writes distinct rows across several tables.
				if _, err := tx.ExecContext(ctx, `
					INSERT INTO snapshot_row_hash (table_name, record_id, row_hash)
					VALUES ('transaction', ?, ?)`, fmt.Sprintf("id-%d", id), fmt.Sprintf("hash-%d", id)); err != nil {
					return err
				}
				_, err = tx.ExecContext(ctx, `
					INSERT INTO replay_ledger (device_id, seq, status, ack_body, replayed_at)
					VALUES (?, ?, 'success', '{}', ?)`, "dev", id+1, 1700000000+int64(id))
				return err
			})
			if err != nil {
				errCh <- fmt.Errorf("worker %d WithTx: %w", id, err)
			}
		}(i)
	}

	wg.Wait()
	close(stopReaders)
	readerWG.Wait()
	close(errCh)
	for err := range errCh {
		t.Errorf("concurrent error: %v", err)
	}

	var counter string
	if err := s.DB().QueryRowContext(ctx,
		`SELECT value FROM daemon_meta WHERE key='counter'`).Scan(&counter); err != nil {
		t.Fatalf("read final counter: %v", err)
	}
	if counter != "20" {
		t.Fatalf("counter = %q, want 20 (lost updates!)", counter)
	}
	if n := tableCount(t, s.DB(), "snapshot_row_hash"); n != 20 {
		t.Fatalf("snapshot_row_hash count = %d, want 20", n)
	}
	if n := tableCount(t, s.DB(), "replay_ledger"); n != 20 {
		t.Fatalf("replay_ledger count = %d, want 20", n)
	}
}

func TestDBWithTxRollbackOnError(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	ctx := testCtx(t)
	// Baseline committed row that must remain untouched.
	if _, err := s.DB().ExecContext(ctx,
		`INSERT INTO daemon_meta (key, value) VALUES ('existing', 'before')`); err != nil {
		t.Fatalf("seed baseline: %v", err)
	}

	errBoom := errors.New("intentional failure for rollback")
	gotErr := s.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`UPDATE daemon_meta SET value='after' WHERE key='existing'`); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO daemon_meta (key, value) VALUES ('partial', 'should-not-survive')`); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO replay_ledger (device_id, seq, status, ack_body, replayed_at)
			VALUES ('dev', 1, 'failed', '{}', 1)`); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
			VALUES (1, 1, 'k', x'00', '[]', 1)`); err != nil {
			return err
		}
		return errBoom
	})
	if gotErr != errBoom {
		t.Fatalf("WithTx returned %v, want exact sentinel errBoom", gotErr)
	}

	var val string
	if err := s.DB().QueryRowContext(ctx,
		`SELECT value FROM daemon_meta WHERE key='existing'`).Scan(&val); err != nil {
		t.Fatalf("read existing meta: %v", err)
	}
	if val != "before" {
		t.Fatalf("existing meta value = %q, want before (partial update committed!)", val)
	}
	for _, table := range []string{"replay_ledger", "pending_batch", "snapshot_row_hash"} {
		if n := tableCount(t, s.DB(), table); n != 0 {
			t.Fatalf("%s count after rollback = %d, want 0", table, n)
		}
	}
	if n := tableCount(t, s.DB(), "daemon_meta"); n != 1 {
		t.Fatalf("daemon_meta count after rollback = %d, want 1", n)
	}

	// Store remains fully usable after an error rollback.
	if err := s.WithTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO daemon_meta (key, value) VALUES ('after_rollback', 'ok')`)
		return err
	}); err != nil {
		t.Fatalf("WithTx after rollback failed: %v", err)
	}
}

func TestDBWithTxUncommittedInvisibleToOtherConnections(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "state.db")
	s1, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open s1: %v", err)
	}
	defer s1.Close()

	// A second Store handle opened via Open() on the same file.
	s2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open s2: %v", err)
	}
	defer s2.Close()

	// And a completely independent raw sql.Open connection on the same file.
	rawDB, err := sql.Open("sqlite3", "file:"+dbPath+"?_journal_mode=WAL&_busy_timeout=5000&_foreign_keys=on")
	if err != nil {
		t.Fatalf("raw sql.Open: %v", err)
	}
	defer rawDB.Close()
	rawDB.SetMaxOpenConns(1)
	if err := rawDB.PingContext(testCtx(t)); err != nil {
		t.Fatalf("raw ping: %v", err)
	}

	qctx, qcancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer qcancel()

	countWith := func(q interface {
		QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	}) int {
		var n int
		if err := q.QueryRowContext(qctx, `SELECT COUNT(*) FROM pending_batch WHERE id = 1`).Scan(&n); err != nil {
			t.Fatalf("query pending_batch count: %v", err)
		}
		return n
	}

	if countWith(rawDB) != 0 || countWith(s2.DB()) != 0 {
		t.Fatal("expected pending_batch initially empty on other connections")
	}

	err = s1.WithTx(qctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(qctx, `
			INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
			VALUES (1, 42, 'changes/000000000042-42.json', x'7b2261223a317d', '[{"table":"account"}]', 1700000042)`); err != nil {
			return err
		}

		// Inside the transaction itself the row is visible (read-your-own-writes).
		if n := countWith(tx); n != 1 {
			t.Fatalf("inside tx count = %d, want 1", n)
		}

		// Outside on separate connections (both a second Store and a raw sql.DB)
		// the uncommitted row must NOT be visible.
		if n := countWith(rawDB); n != 0 {
			t.Fatalf("raw separate connection saw %d uncommitted pending_batch rows, want 0", n)
		}
		if n := countWith(s2.DB()); n != 0 {
			t.Fatalf("second Store saw %d uncommitted pending_batch rows, want 0", n)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("WithTx commit failed: %v", err)
	}

	// After commit both other connections can see the committed row.
	if n := countWith(rawDB); n != 1 {
		t.Fatalf("after commit raw connection count = %d, want 1", n)
	}
	if n := countWith(s2.DB()); n != 1 {
		t.Fatalf("after commit second Store count = %d, want 1", n)
	}
}

func TestDBWithTxPanicRollsBack(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	ctx := testCtx(t)

	runPanicTx := func() (recovered any) {
		defer func() {
			recovered = recover()
		}()
		_ = s.WithTx(ctx, func(tx *sql.Tx) error {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at)
				VALUES (1, 7, 'k', x'00', '[]', 1)`); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO daemon_meta (key, value) VALUES ('from_panic', '1')`); err != nil {
				return err
			}
			panic("boom-panic-payload")
		})
		return nil
	}

	done := make(chan any, 1)
	go func() {
		done <- runPanicTx()
	}()

	var recovered any
	select {
	case recovered = <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("WithTx with panic timed out (possible mutex/connection leak)")
	}
	if recovered != "boom-panic-payload" {
		t.Fatalf("recovered = %v, want boom-panic-payload (WithTx must re-panic)", recovered)
	}

	// All writes in the panicking transaction must be rolled back.
	if n := tableCount(t, s.DB(), "pending_batch"); n != 0 {
		t.Fatalf("pending_batch count after panic = %d, want 0", n)
	}
	var n int
	if err := s.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM daemon_meta WHERE key='from_panic'`).Scan(&n); err != nil {
		t.Fatalf("count daemon_meta: %v", err)
	}
	if n != 0 {
		t.Fatalf("daemon_meta from_panic rows = %d, want 0", n)
	}

	// Mutex must have been released: a subsequent WithTx completes promptly.
	afterDone := make(chan error, 1)
	go func() {
		afterDone <- s.WithTx(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx,
				`INSERT INTO daemon_meta (key, value) VALUES ('after_panic', 'ok')`)
			return err
		})
	}()
	select {
	case err := <-afterDone:
		if err != nil {
			t.Fatalf("WithTx after panic error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("WithTx after panic timed out (mutex not released?)")
	}
}
