package snapshot

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strings"
)

// RowData and Snapshot are defined in encode.go (P04) — intentionally NOT redeclared here.

// ReadSnapshotTables reads all 10 logical mirror tables from db into a Snapshot
// keyed by (logical table name -> PK decimal string recordID -> RowData).
//
// Column projection uses SelectColumnsList(spec) (== spec.EffectiveSelectCols()), so `user`
// selects ONLY the 28 non-sensitive whitelist columns — never `SELECT *`, so `password`,
// `salt`, `last_login_unix_time` and other non-whitelisted columns never enter memory.
// Scanning uses ScanRow(spec, rows), whose positional column order is SelectColumnSpecs(spec),
// identical to SelectColumnsList(spec) (verified in encode.go).
//
// Rows are scanned in `ORDER BY <PKCol>` order for deterministic reads, and every one of the
// 10 snap[table] maps is initialized to a non-nil map even when the table has zero rows.
func ReadSnapshotTables(ctx context.Context, db *sql.DB) (Snapshot, error) {
	if db == nil {
		return nil, errors.New("snapshot: ReadSnapshotTables nil db")
	}

	existingTables, err := existingTableNames(ctx, db)
	if err != nil {
		return nil, err
	}

	snap := make(Snapshot, len(TableNames))
	for _, table := range TableNames {
		spec, ok := GetTableSpec(table)
		if !ok {
			return nil, fmt.Errorf("snapshot: missing TableSpec for %q", table)
		}
		if err := c06CheckPKKindID(spec); err != nil {
			return nil, err
		}

		tableRows := make(map[string]RowData)
		snap[table] = tableRows

		query := "SELECT " + SelectColumnsList(spec) +
			" FROM " + QuoteIdentifier(spec.EffectivePhysicalName()) +
			" ORDER BY " + QuoteIdentifier(spec.PKCol)

		if !existingTables[spec.EffectivePhysicalName()] && isOptionalFeatureTable(table) {
			// Optional feature tables (notes / transaction pictures) may not be created on
			// instances where the feature is disabled or schema predates the table.
			continue
		}

		rows, err := db.QueryContext(ctx, query)
		if err != nil {
			return nil, fmt.Errorf("snapshot: query table %q: %w", table, err)
		}

		for rows.Next() {
			row, scanErr := ScanRow(spec, rows)
			if scanErr != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("snapshot: scan row of table %q: %w", table, scanErr)
			}
			recordID := RecordID(spec, row)
			if recordID == "" {
				_ = rows.Close()
				return nil, fmt.Errorf("snapshot: table %q row has empty primary key %q", table, spec.PKCol)
			}
			tableRows[recordID] = row
		}

		rowsErr := rows.Err()
		closeErr := rows.Close()
		if rowsErr != nil {
			return nil, fmt.Errorf("snapshot: iterate table %q: %w", table, rowsErr)
		}
		if closeErr != nil {
			return nil, fmt.Errorf("snapshot: close rows of table %q: %w", table, closeErr)
		}
	}

	return snap, nil
}

// ToTablesMap converts s into the bootstrap `tables` shape: logical table name -> []map[string]any.
// It always contains exactly the 10 mirror table keys from TableNames, with non-nil slices
// (empty slice -> JSON `[]`, never `null`). Rows within each table slice are sorted by `recordID`
// string ascending (lexical byte order) for 100% deterministic output; RowData is converted to
// map[string]any directly (identical underlying map type, no copy).
func (s Snapshot) ToTablesMap() map[string][]map[string]any {
	out := make(map[string][]map[string]any, len(TableNames))
	for _, table := range TableNames {
		tableRows := s[table]
		ids := make([]string, 0, len(tableRows))
		for recordID, row := range tableRows {
			if row == nil {
				continue
			}
			ids = append(ids, recordID)
		}
		sort.Strings(ids) // lexical recordID ascending — deterministic

		list := make([]map[string]any, 0, len(ids))
		for _, id := range ids {
			list = append(list, map[string]any(tableRows[id]))
		}
		out[table] = list
	}
	return out
}

// SnapshotToTablesMap is a package-level convenience alias for snap.ToTablesMap().
func SnapshotToTablesMap(snap Snapshot) map[string][]map[string]any {
	return snap.ToTablesMap()
}

// ProbeSchema inspects the physical SQLite schema via PRAGMA table_info and reports:
//   - missingCritical: `<table>.<col>` entries for every CriticalCols column absent from the physical
//     table (or ALL CriticalCols of a table when the table itself does not exist — PRAGMA table_info
//     returns 0 rows for nonexistent tables, which must NOT be mistaken for "all present").
//   - unknownNewCols: `<table>.<col>` entries for physical columns not known to the mirror spec.
//     Known set = spec.Columns (+ EffectiveSelectCols) PLUS, for `user`, UserNonWhitelistedModelColumns
//     (and explicitly `password`/`salt`/`last_login_unix_time`) so stock server columns never cause
//     false "unknown column" warnings.
//
// Both slices are always non-nil (empty `[]string{}` when clean) and sorted with sort.Strings
// for canonical deterministic order. err is non-nil only on an actual SQL/query/scan failure.
func ProbeSchema(ctx context.Context, db *sql.DB) (missingCritical []string, unknownNewCols []string, err error) {
	missingCritical = []string{}
	unknownNewCols = []string{}

	if db == nil {
		return missingCritical, unknownNewCols, errors.New("snapshot: ProbeSchema nil db")
	}

	userNonWhitelistKnown := make(map[string]bool, len(UserNonWhitelistedModelColumns)+3)
	for _, col := range UserNonWhitelistedModelColumns {
		userNonWhitelistKnown[col] = true
	}
	for _, col := range []string{"password", "salt", "last_login_unix_time"} {
		userNonWhitelistKnown[col] = true
	}

	for _, table := range TableNames {
		spec, ok := GetTableSpec(table)
		if !ok {
			return missingCritical, unknownNewCols, fmt.Errorf("snapshot: missing TableSpec for %q", table)
		}

		// Table name comes from the fixed whitelist TableNames / TableSpec constants; PRAGMA
		// statements do not support `?` bound parameters in SQLite, so quote the identifier safely.
		pragmaSQL := "PRAGMA table_info(" + QuoteIdentifier(spec.EffectivePhysicalName()) + ")"
		rows, qErr := db.QueryContext(ctx, pragmaSQL)
		if qErr != nil {
			return missingCritical, unknownNewCols, fmt.Errorf("snapshot: PRAGMA table_info(%q): %w", table, qErr)
		}

		actualSet := make(map[string]bool)
		actualOrder := make([]string, 0)
		for rows.Next() {
			var cid int64
			var name string
			var colType sql.NullString
			var notNull int64
			var dfltValue sql.NullString
			var pk int64
			if scanErr := rows.Scan(&cid, &name, &colType, &notNull, &dfltValue, &pk); scanErr != nil {
				_ = rows.Close()
				return missingCritical, unknownNewCols, fmt.Errorf("snapshot: scan PRAGMA table_info(%q): %w", table, scanErr)
			}
			actualSet[name] = true
			actualOrder = append(actualOrder, name)
		}
		rowsErr := rows.Err()
		closeErr := rows.Close()
		if rowsErr != nil {
			return missingCritical, unknownNewCols, fmt.Errorf("snapshot: iterate PRAGMA table_info(%q): %w", table, rowsErr)
		}
		if closeErr != nil {
			return missingCritical, unknownNewCols, fmt.Errorf("snapshot: close PRAGMA table_info(%q): %w", table, closeErr)
		}

		if len(actualOrder) == 0 && isOptionalFeatureTable(table) {
			// Optional feature table absent on this instance: nothing critical missing.
			continue
		}

		// Missing critical columns (all CriticalCols when table itself is absent -> actualSet is empty).
		for _, col := range spec.CriticalCols {
			if !actualSet[col] {
				missingCritical = append(missingCritical, table+"."+col)
			}
		}
		if len(actualOrder) == 0 && len(spec.CriticalCols) == 0 {
			missingCritical = append(missingCritical, table+"."+spec.PKCol)
		}

		// Unknown new columns (known set = mirror columns + user stock non-whitelisted columns).
		known := make(map[string]bool, len(spec.Columns)+len(userNonWhitelistKnown))
		for _, c := range spec.Columns {
			known[c.Name] = true
		}
		for _, c := range spec.EffectiveSelectCols() {
			known[c] = true
		}
		if table == TableUser {
			for col := range userNonWhitelistKnown {
				known[col] = true
			}
		}
		for _, name := range actualOrder {
			if !known[name] {
				unknownNewCols = append(unknownNewCols, table+"."+name)
			}
		}
	}

	sort.Strings(missingCritical)
	sort.Strings(unknownNewCols)
	return missingCritical, unknownNewCols, nil
}

func c06CheckPKKindID(spec TableSpec) error {
	for _, c := range spec.Columns {
		if c.Name == spec.PKCol {
			if c.Kind != KindID {
				return fmt.Errorf("snapshot: table %q PK column %q kind is %q, want %q", spec.Name, spec.PKCol, c.Kind, KindID)
			}
			return nil
		}
	}
	return fmt.Errorf("snapshot: table %q PK column %q not found in Columns", spec.Name, spec.PKCol)
}

// isOptionalFeatureTable reports tables whose physical table may be absent on a
// production database when the corresponding feature is disabled or the server
// schema predates the table. Required core tables (user, account, transaction, etc.)
// remain strict and error if missing.
func isOptionalFeatureTable(table string) bool {
	return table == TableTransactionNotes || table == TableTransactionPictureInfo
}

// existingTableNames returns the set of physical base table names present in SQLite.
func existingTableNames(ctx context.Context, db *sql.DB) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, "SELECT name FROM sqlite_master WHERE type = 'table'")
	if err != nil {
		return nil, fmt.Errorf("snapshot: list sqlite_master tables: %w", err)
	}
	defer rows.Close()
	out := make(map[string]bool)
	for rows.Next() {
		var name string
		if scanErr := rows.Scan(&name); scanErr != nil {
			return nil, fmt.Errorf("snapshot: scan sqlite_master table name: %w", scanErr)
		}
		out[strings.TrimSpace(name)] = true
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("snapshot: iterate sqlite_master: %w", err)
	}
	return out, nil
}
