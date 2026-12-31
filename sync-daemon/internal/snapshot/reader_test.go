package snapshot

import (
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

// ---------------------------------------------------------------------------
// Test helpers (all prefixed with c06 to avoid any collision with P04 helpers)
// ---------------------------------------------------------------------------

func c06OpenTempSQLite(t *testing.T) *sql.DB {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	db, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatalf("sql.Open sqlite3: %v", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func c06ExecSQL(t *testing.T, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatalf("exec %q: %v", query, err)
	}
}

// c06CreateAllTables creates all 10 mirror tables via CreateTableDDL. When withUserStockCols is
// true it also adds all 9 UserNonWhitelistedModelColumns (password, salt, last_login_unix_time,
// feature_restriction, etc.) so `user` physically mirrors the real production schema.
func c06CreateAllTables(t *testing.T, db *sql.DB, withUserStockCols bool) {
	t.Helper()
	for _, name := range TableNames {
		spec, ok := GetTableSpec(name)
		if !ok {
			t.Fatalf("GetTableSpec(%q) not found", name)
		}
		c06ExecSQL(t, db, CreateTableDDL(spec))
	}
	if withUserStockCols {
		for _, col := range UserNonWhitelistedModelColumns {
			sqlType := "INTEGER"
			switch col {
			case "password", "salt":
				sqlType = "VARCHAR(64)"
			case "feature_restriction":
				sqlType = "TEXT"
			}
			c06ExecSQL(t, db, "ALTER TABLE "+QuoteIdentifier(TableUser)+" ADD COLUMN "+QuoteIdentifier(col)+" "+sqlType)
		}
	}
}

// c06MakeSpecRow returns a complete RowData for spec (all SelectColumnsList keys) with valid
// bindable values and the given decimal-string PK.
func c06MakeSpecRow(spec TableSpec, pkVal string) RowData {
	row := make(RowData, len(spec.Columns))
	for _, c := range SelectColumnSpecs(spec) {
		switch c.Kind {
		case KindID:
			if c.Name == spec.PKCol {
				row[c.Name] = pkVal
			} else {
				row[c.Name] = "1000"
			}
		case KindBool:
			row[c.Name] = false
		case KindInt:
			if c.SQLType == "REAL" {
				row[c.Name] = float64(12.5)
			} else {
				row[c.Name] = int64(100)
			}
		case KindText:
			row[c.Name] = "val_" + c.Name
		case KindBlobText:
			row[c.Name] = "blob_" + c.Name
		default:
			row[c.Name] = nil
		}
	}
	return row
}

func c06InsertRow(t *testing.T, db *sql.DB, spec TableSpec, row RowData) {
	t.Helper()
	vals, err := BindValuesE(spec, row)
	if err != nil {
		t.Fatalf("BindValuesE(%s): %v", spec.Name, err)
	}
	placeholders := make([]string, len(vals))
	for i := range placeholders {
		placeholders[i] = "?"
	}
	query := "INSERT INTO " + QuoteIdentifier(spec.EffectivePhysicalName()) +
		" (" + SelectColumnsList(spec) + ") VALUES (" + strings.Join(placeholders, ", ") + ")"
	c06ExecSQL(t, db, query, vals...)
}

func c06ContainsStr(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

// c06TxRow builds a realistic complete 21-column `transaction` RowData with string IDs,
// int64 amounts/times and bool flags (matching ReadSnapshotTables encoding).
func c06TxRow(id string, txType int64, accountID string, relatedID string, relatedAccountID string, txTime int64, amount int64) RowData {
	return RowData{
		"transaction_id":         id,
		"uid":                    "10001",
		"deleted":                false,
		"type":                   txType,
		"category_id":            "501",
		"account_id":             accountID,
		"transaction_time":       txTime,
		"timezone_utc_offset":    int64(480),
		"amount":                 amount,
		"related_id":             relatedID,
		"related_account_id":     relatedAccountID,
		"related_account_amount": amount,
		"hide_amount":            false,
		"comment":                "备注 comment of " + id,
		"geo_longitude":          nil,
		"geo_latitude":           nil,
		"created_ip":             "127.0.0.1",
		"scheduled_created":      false,
		"created_unix_time":      int64(1735689600),
		"updated_unix_time":      int64(1735689600),
		"deleted_unix_time":      nil,
	}
}

func c06TagIndexRow(tagIndexID, tagID, txID string, deleted bool) RowData {
	return RowData{
		"tag_index_id":      tagIndexID,
		"uid":               "10001",
		"deleted":           deleted,
		"transaction_time":  int64(1735689600000),
		"tag_id":            tagID,
		"transaction_id":    txID,
		"created_unix_time": int64(1735689600),
		"updated_unix_time": int64(1735689600),
		"deleted_unix_time": nil,
	}
}

func c06NotesRow(txID, content string, deleted bool) RowData {
	return RowData{
		"uid":               "10001",
		"deleted":           deleted,
		"transaction_id":    txID,
		"content":           content,
		"created_unix_time": int64(1735689600),
		"updated_unix_time": int64(1735689600),
		"deleted_unix_time": nil,
	}
}

func c06PictureRow(pictureID, txID string, deleted bool) RowData {
	return RowData{
		"uid":               "10001",
		"deleted":           deleted,
		"transaction_id":    txID,
		"picture_id":        pictureID,
		"picture_extension": "jpg",
		"created_ip":        "127.0.0.1",
		"created_unix_time": int64(1735689600),
		"updated_unix_time": int64(1735689600),
		"deleted_unix_time": nil,
	}
}

// c06EmptySnapshot returns a Snapshot with all 10 non-nil empty table maps.
func c06EmptySnapshot() Snapshot {
	snap := make(Snapshot, len(TableNames))
	for _, t := range TableNames {
		snap[t] = make(map[string]RowData)
	}
	return snap
}

// ---------------------------------------------------------------------------
// 1. ReadSnapshotTables + ToTablesMap
// ---------------------------------------------------------------------------

func TestReaderReadSnapshotTables(t *testing.T) {
	t.Run("full_tables_whitelist_large_ids_and_types", func(t *testing.T) {
		db := c06OpenTempSQLite(t)
		c06CreateAllTables(t, db, true)
		specUser, _ := GetTableSpec(TableUser)
		specTx, _ := GetTableSpec(TableTransaction)
		specNotes, _ := GetTableSpec(TableTransactionNotes)

		// user with > 2^53 uid and sensitive server columns populated in DB.
		const bigUID = "9007199254740993" // 2^53 + 1, cannot be represented exactly as float64
		userRow := c06MakeSpecRow(specUser, bigUID)
		userRow["username"] = "tester"
		userRow["nickname"] = "昵称不含敏感词"
		userRow["default_currency"] = "CNY"
		c06InsertRow(t, db, specUser, userRow)
		c06ExecSQL(t, db, `UPDATE "user" SET "password"='secret', "salt"='s', "last_login_unix_time"=123, "feature_restriction"='top-secret-feature' WHERE "uid"=?`, int64(9007199254740993))

		// transactions with unsorted PKs so ToTablesMap deterministic ordering is observable.
		txBig := c06TxRow(bigUID, 3, "11", "0", "0", 1735689600123, 1234567890123)
		txBig["comment"] = "午餐 🍜 <tag>"
		c06InsertRow(t, db, specTx, txBig)
		c06InsertRow(t, db, specTx, c06TxRow("2", 2, "11", "0", "0", 1735689600002, 200))
		c06InsertRow(t, db, specTx, c06TxRow("10", 3, "11", "0", "0", 1735689600010, 1000))

		// notes with Chinese + emoji + newline + NUL byte in BLOB content.
		wantNotesContent := "备注：中文 + emoji 🚀🎉\n第二行\x00NUL"
		c06InsertRow(t, db, specNotes, c06NotesRow(bigUID, wantNotesContent, false))

		// one realistic row in every remaining table so all 10 tables are non-empty and scanned.
		for _, name := range TableNames {
			if name == TableUser || name == TableTransaction || name == TableTransactionNotes {
				continue
			}
			spec, _ := GetTableSpec(name)
			c06InsertRow(t, db, spec, c06MakeSpecRow(spec, "7001"))
		}

		snap, err := ReadSnapshotTables(context.Background(), db)
		if err != nil {
			t.Fatalf("ReadSnapshotTables: %v", err)
		}
		if len(snap) != 10 {
			t.Fatalf("len(snap) = %d, want 10", len(snap))
		}
		for _, name := range TableNames {
			if snap[name] == nil {
				t.Fatalf("snap[%q] is nil, want non-nil map", name)
			}
		}

		// user whitelist: never contains password / salt / last_login_unix_time or secret values.
		uRow, ok := snap[TableUser][bigUID]
		if !ok || uRow == nil {
			t.Fatalf("user row %s missing in snap", bigUID)
		}
		if len(uRow) != 28 {
			t.Errorf("user RowData column count = %d, want 28", len(uRow))
		}
		if uRow["uid"] != bigUID {
			t.Errorf("user uid = %#v (%T), want exact string %q", uRow["uid"], uRow["uid"], bigUID)
		}
		for _, forbiddenKey := range []string{"password", "salt", "last_login_unix_time", "feature_restriction"} {
			if _, exists := uRow[forbiddenKey]; exists {
				t.Errorf("user RowData contains forbidden key %q", forbiddenKey)
			}
		}
		stdJSON, err := json.Marshal(uRow)
		if err != nil {
			t.Fatalf("json.Marshal user row: %v", err)
		}
		canonJSON, err := CanonicalJSON(uRow)
		if err != nil {
			t.Fatalf("CanonicalJSON user row: %v", err)
		}
		bootstrapJSON, err := json.Marshal(snap.ToTablesMap()[TableUser])
		if err != nil {
			t.Fatalf("json.Marshal user tables map: %v", err)
		}
		for _, forbiddenStr := range []string{"password", "salt", "last_login_unix_time", "feature_restriction", "secret"} {
			for label, b := range map[string][]byte{"json.Marshal": stdJSON, "CanonicalJSON": canonJSON, "ToTablesMap": bootstrapJSON} {
				if strings.Contains(string(b), forbiddenStr) {
					t.Errorf("%s user JSON contains forbidden string %q: %s", label, forbiddenStr, string(b))
				}
			}
		}

		// transaction map keys are decimal strings and values typed int64 / bool / string.
		gotTx, ok := snap[TableTransaction][bigUID]
		if !ok || gotTx == nil {
			t.Fatalf("transaction key %q missing (map keys must be decimal strings)", bigUID)
		}
		if v, ok := gotTx["transaction_id"].(string); !ok || v != bigUID {
			t.Errorf("transaction_id = %#v, want string %q", gotTx["transaction_id"], bigUID)
		}
		if v, ok := gotTx["amount"].(int64); !ok || v != int64(1234567890123) {
			t.Errorf("amount = %#v (%T), want int64 1234567890123", gotTx["amount"], gotTx["amount"])
		}
		if v, ok := gotTx["transaction_time"].(int64); !ok || v != int64(1735689600123) {
			t.Errorf("transaction_time = %#v (%T), want int64 1735689600123", gotTx["transaction_time"], gotTx["transaction_time"])
		}
		if v, ok := gotTx["type"].(int64); !ok || v != int64(3) {
			t.Errorf("type = %#v (%T), want int64(3)", gotTx["type"], gotTx["type"])
		}
		if v, ok := gotTx["related_id"].(string); !ok || v != "0" {
			t.Errorf("related_id = %#v (%T), want string \"0\"", gotTx["related_id"], gotTx["related_id"])
		}
		if v, ok := gotTx["deleted"].(bool); !ok || v {
			t.Errorf("deleted = %#v (%T), want bool false", gotTx["deleted"], gotTx["deleted"])
		}
		if gotTx["comment"] != "午餐 🍜 <tag>" {
			t.Errorf("comment = %#v", gotTx["comment"])
		}

		// notes BLOB byte-exact roundtrip.
		if got := snap[TableTransactionNotes][bigUID]["content"]; got != wantNotesContent {
			t.Errorf("notes content = %#v, want %q", got, wantNotesContent)
		}

		// ToTablesMap: 10 slices of map[string]any sorted lexically by recordID ascending.
		tm := snap.ToTablesMap()
		tmAlias := SnapshotToTablesMap(snap)
		if len(tm) != 10 || len(tmAlias) != 10 {
			t.Fatalf("ToTablesMap lengths = %d / %d, want 10 / 10", len(tm), len(tmAlias))
		}
		for _, name := range TableNames {
			spec, _ := GetTableSpec(name)
			rows := tm[name]
			if rows == nil {
				t.Fatalf("ToTablesMap()[%q] is nil slice", name)
			}
			if len(rows) != len(snap[name]) {
				t.Fatalf("ToTablesMap()[%q] len = %d, want %d", name, len(rows), len(snap[name]))
			}
			gotIDs := make([]string, 0, len(rows))
			for i, r := range rows {
				var generic map[string]any = r // RowData converted directly to map[string]any
				idStr, ok := generic[spec.PKCol].(string)
				if !ok {
					t.Fatalf("ToTablesMap()[%q][%d][%q] not string: %#v", name, i, spec.PKCol, generic[spec.PKCol])
				}
				gotIDs = append(gotIDs, idStr)
			}
			if !sort.StringsAreSorted(gotIDs) {
				t.Errorf("ToTablesMap()[%q] not sorted by recordID ascending: %v", name, gotIDs)
			}
		}
		var txSliceIDs []string
		for _, m := range tm[TableTransaction] {
			txSliceIDs = append(txSliceIDs, m["transaction_id"].(string))
		}
		if !reflect.DeepEqual(txSliceIDs, []string{"10", "2", bigUID}) {
			t.Errorf("ToTablesMap transaction lexical recordID order = %v, want [10 2 %s]", txSliceIDs, bigUID)
		}
		if _, ok := tm[TableTransaction][0]["amount"].(int64); !ok {
			t.Errorf("ToTablesMap amount type = %T, want int64", tm[TableTransaction][0]["amount"])
		}
	})

	t.Run("empty_tables_have_non_nil_maps_and_slices", func(t *testing.T) {
		db := c06OpenTempSQLite(t)
		c06CreateAllTables(t, db, false)
		snap, err := ReadSnapshotTables(context.Background(), db)
		if err != nil {
			t.Fatalf("ReadSnapshotTables: %v", err)
		}
		if len(snap) != 10 {
			t.Fatalf("len(snap) = %d, want 10", len(snap))
		}
		for _, name := range TableNames {
			if snap[name] == nil || len(snap[name]) != 0 {
				t.Errorf("snap[%q] = %#v, want non-nil empty map", name, snap[name])
			}
		}
		tm := snap.ToTablesMap()
		if len(tm) != 10 {
			t.Fatalf("len(ToTablesMap) = %d, want 10", len(tm))
		}
		for _, name := range TableNames {
			if tm[name] == nil || len(tm[name]) != 0 {
				t.Errorf("ToTablesMap[%q] nil or non-empty: %#v", name, tm[name])
			}
		}
		b, err := json.Marshal(tm)
		if err != nil {
			t.Fatalf("marshal tables map: %v", err)
		}
		if strings.Contains(string(b), "null") {
			t.Errorf("empty tables map JSON must not contain null: %s", string(b))
		}
	})

	t.Run("missing_table_query_error_propagates", func(t *testing.T) {
		db := c06OpenTempSQLite(t)
		c06CreateAllTables(t, db, false)
		c06ExecSQL(t, db, `DROP TABLE "transaction"`)
		snap, err := ReadSnapshotTables(context.Background(), db)
		if err == nil || snap != nil {
			t.Fatalf("expected error for missing transaction table, got snap=%v err=%v", snap, err)
		}
	})

	t.Run("nil_db_returns_error", func(t *testing.T) {
		snap, err := ReadSnapshotTables(context.Background(), nil)
		if err == nil || snap != nil {
			t.Fatalf("expected error for nil db, got snap=%v err=%v", snap, err)
		}
	})
}

// ---------------------------------------------------------------------------
// 2. ProbeSchema
// ---------------------------------------------------------------------------

func TestProbeSchemaCriticalAndUnknownColumns(t *testing.T) {
	ctx := context.Background()

	t.Run("clean_full_stock_schema_no_false_unknowns", func(t *testing.T) {
		db := c06OpenTempSQLite(t)
		c06CreateAllTables(t, db, true) // includes password/salt/last_login_unix_time + all 9 stock cols
		// Also explicitly add a row with password/salt/last_login_unix_time values present.
		specUser, _ := GetTableSpec(TableUser)
		c06InsertRow(t, db, specUser, c06MakeSpecRow(specUser, "1001"))
		c06ExecSQL(t, db, `UPDATE "user" SET "password"='secret', "salt"='s', "last_login_unix_time"=123`)

		missing, unknown, err := ProbeSchema(ctx, db)
		if err != nil {
			t.Fatalf("ProbeSchema: %v", err)
		}
		if missing == nil || unknown == nil {
			t.Fatalf("missingCritical / unknownNewCols must be non-nil, got %v / %v", missing, unknown)
		}
		if len(missing) != 0 {
			t.Errorf("missingCritical = %v, want empty on full stock schema", missing)
		}
		if len(unknown) != 0 {
			t.Errorf("unknownNewCols = %v, want empty on full stock schema (whitelist subtraction)", unknown)
		}
	})

	t.Run("missing_entire_table_reports_all_its_critical_cols", func(t *testing.T) {
		// Use non-optional core table transaction_tag: absent optional feature tables
		// (transaction_notes / transaction_picture_info) are intentionally tolerated.
		db := c06OpenTempSQLite(t)
		const omitTable = TableTransactionTag
		for _, name := range TableNames {
			if name == omitTable {
				continue
			}
			spec, _ := GetTableSpec(name)
			c06ExecSQL(t, db, CreateTableDDL(spec))
		}

		missing, unknown, err := ProbeSchema(ctx, db)
		if err != nil {
			t.Fatalf("ProbeSchema: %v", err)
		}
		specNotes, _ := GetTableSpec(omitTable)
		if len(missing) != len(specNotes.CriticalCols) {
			t.Fatalf("missing = %v, want %d entries for all CriticalCols of %s", missing, len(specNotes.CriticalCols), omitTable)
		}
		for _, col := range specNotes.CriticalCols {
			want := omitTable + "." + col
			if !c06ContainsStr(missing, want) {
				t.Errorf("missing = %v, want entry %q", missing, want)
			}
		}
		if !sort.StringsAreSorted(missing) {
			t.Errorf("missing not sorted: %v", missing)
		}
		if unknown == nil || len(unknown) != 0 {
			t.Errorf("unknown = %#v, want non-nil empty slice", unknown)
		}
	})

	t.Run("missing_single_critical_column", func(t *testing.T) {
		db := c06OpenTempSQLite(t)
		c06CreateAllTables(t, db, false)
		// `account` CriticalCols include `balance` (non-PK), SQLite >= 3.35 supports DROP COLUMN.
		c06ExecSQL(t, db, `ALTER TABLE "account" DROP COLUMN "balance"`)

		missing, unknown, err := ProbeSchema(ctx, db)
		if err != nil {
			t.Fatalf("ProbeSchema: %v", err)
		}
		if !reflect.DeepEqual(missing, []string{"account.balance"}) {
			t.Errorf("missing = %v, want [account.balance]", missing)
		}
		if unknown == nil || len(unknown) != 0 {
			t.Errorf("unknown = %#v, want non-nil empty slice", unknown)
		}
	})

	t.Run("future_col_reported_unknown_without_missing_critical", func(t *testing.T) {
		db := c06OpenTempSQLite(t)
		c06CreateAllTables(t, db, true)
		c06ExecSQL(t, db, `ALTER TABLE "account" ADD COLUMN "future_col" TEXT DEFAULT 'x'`)
		c06ExecSQL(t, db, `ALTER TABLE "user" ADD COLUMN "future_col" INTEGER DEFAULT NULL`)

		missing, unknown, err := ProbeSchema(ctx, db)
		if err != nil {
			t.Fatalf("ProbeSchema: %v", err)
		}
		if missing == nil || len(missing) != 0 {
			t.Errorf("missing = %#v, want non-nil empty slice", missing)
		}
		if !reflect.DeepEqual(unknown, []string{"account.future_col", "user.future_col"}) {
			t.Errorf("unknown = %v, want [account.future_col user.future_col]", unknown)
		}
	})

	t.Run("nil_db_error_keeps_slices_non_nil", func(t *testing.T) {
		missing, unknown, err := ProbeSchema(ctx, nil)
		if err == nil {
			t.Fatalf("expected error on nil db")
		}
		if missing == nil || unknown == nil {
			t.Errorf("missing/unknown must be non-nil even on error: %v / %v", missing, unknown)
		}
	})
}

// ---------------------------------------------------------------------------
// 3. BuildAckFields / NewReadbackIndex (D14 readback)
// ---------------------------------------------------------------------------

func c06BuildRichFixture() Snapshot {
	snap := c06EmptySnapshot()

	// Transfer main leg Y1 (type=4) -> second leg Y2 (type=5), related_id cross-linked.
	snap[TableTransaction]["Y1"] = c06TxRow("Y1", 4, "11", "Y2", "22", 1735689600000, 88800)
	snap[TableTransaction]["Y2"] = c06TxRow("Y2", 5, "22", "Y1", "11", 1735689600001, 88800)
	// Non-transfer expense Y9 (type=3, related_id="0") plus unrelated rows.
	snap[TableTransaction]["Y9"] = c06TxRow("Y9", 3, "11", "0", "0", 1735689700000, 1234)
	// Non-transfer with non-zero related_id (must NEVER false-link because type != 4).
	snap[TableTransaction]["YNZ"] = c06TxRow("YNZ", 2, "11", "Y1", "0", 1735689800000, 555)

	// Tags: 2 active on Y1 (stored out of order), 1 soft-deleted on Y1, 1 on second leg Y2 (not merged).
	snap[TableTransactionTagIndex]["ti3"] = c06TagIndexRow("5002", "702", "Y1", false)
	snap[TableTransactionTagIndex]["ti1"] = c06TagIndexRow("5001", "701", "Y1", false)
	snap[TableTransactionTagIndex]["tiDel"] = c06TagIndexRow("5003", "703", "Y1", true)
	snap[TableTransactionTagIndex]["tiY2"] = c06TagIndexRow("5999", "799", "Y2", false)

	// Notes: 1 active on Y1, 1 soft-deleted on Y9.
	snap[TableTransactionNotes]["Y1"] = c06NotesRow("Y1", "详细备注 📝 转账说明", false)
	snap[TableTransactionNotes]["Y9"] = c06NotesRow("Y9", "已删除备注", true)

	// Pictures: 2 active on Y1 with IDs "900" and "10000" (numeric order != lexical order!),
	// plus 1 soft-deleted picture on Y1.
	snap[TableTransactionPictureInfo]["pA"] = c06PictureRow("10000", "Y1", false)
	snap[TableTransactionPictureInfo]["pB"] = c06PictureRow("900", "Y1", false)
	snap[TableTransactionPictureInfo]["pDel"] = c06PictureRow("8003", "Y1", true)

	return snap
}

func TestReadbackBuildAckFields(t *testing.T) {
	t.Run("transfer_full_fields_and_rowIDs", func(t *testing.T) {
		idx := NewReadbackIndex(c06BuildRichFixture())
		rb, rowIDs, err := BuildAckFields("Y1", idx)
		if err != nil {
			t.Fatalf("BuildAckFields: %v", err)
		}
		if rb == nil || rowIDs == nil {
			t.Fatalf("rb / rowIDs must be non-nil")
		}

		if rb.ServerID != "Y1" {
			t.Errorf("ServerID = %q, want Y1", rb.ServerID)
		}
		if rb.RelatedServerID == nil || *rb.RelatedServerID != "Y2" {
			t.Errorf("RelatedServerID = %v, want ptr to Y2", rb.RelatedServerID)
		}
		if rb.ServerTransactionTime != int64(1735689600000) {
			t.Errorf("ServerTransactionTime = %d, want 1735689600000", rb.ServerTransactionTime)
		}
		if rb.RelatedServerTransactionTime == nil || *rb.RelatedServerTransactionTime != int64(1735689600001) {
			t.Errorf("RelatedServerTransactionTime = %v, want ptr to 1735689600001", rb.RelatedServerTransactionTime)
		}

		if rb.ServerTransaction == nil || len(rb.ServerTransaction) != 21 {
			t.Fatalf("ServerTransaction incomplete: len=%d", len(rb.ServerTransaction))
		}
		if rb.ServerTransaction["transaction_id"] != "Y1" || rb.ServerTransaction["type"] != int64(4) || rb.ServerTransaction["amount"] != int64(88800) {
			t.Errorf("ServerTransaction values wrong: %#v", rb.ServerTransaction)
		}
		if rb.RelatedServerTransaction == nil || len(rb.RelatedServerTransaction) != 21 {
			t.Fatalf("RelatedServerTransaction incomplete: len=%d", len(rb.RelatedServerTransaction))
		}
		if rb.RelatedServerTransaction["transaction_id"] != "Y2" || rb.RelatedServerTransaction["type"] != int64(5) || rb.RelatedServerTransaction["related_id"] != "Y1" {
			t.Errorf("RelatedServerTransaction values wrong: %#v", rb.RelatedServerTransaction)
		}

		// Tags: main leg only, non-deleted only, sorted by tag_index_id (5001 before 5002).
		if rb.ServerTagIndexes == nil || len(rb.ServerTagIndexes) != 2 {
			t.Fatalf("ServerTagIndexes = %#v, want non-nil len 2", rb.ServerTagIndexes)
		}
		if !reflect.DeepEqual(rb.ServerTagIndexIDs, []string{"5001", "5002"}) {
			t.Errorf("ServerTagIndexIDs = %v, want [5001 5002]", rb.ServerTagIndexIDs)
		}
		if rb.ServerTagIndexes[0]["tag_index_id"] != "5001" || rb.ServerTagIndexes[1]["tag_index_id"] != "5002" {
			t.Errorf("ServerTagIndexes order = %#v, %#v", rb.ServerTagIndexes[0], rb.ServerTagIndexes[1])
		}

		// Notes non-nil and full row.
		if rb.ServerNotes == nil || rb.ServerNotes["content"] != "详细备注 📝 转账说明" || rb.ServerNotes["transaction_id"] != "Y1" {
			t.Errorf("ServerNotes = %#v", rb.ServerNotes)
		}

		// Pictures non-deleted only, sorted by numeric BigInt picture_id ("900" before "10000").
		if rb.ServerPictureInfos == nil || len(rb.ServerPictureInfos) != 2 {
			t.Fatalf("ServerPictureInfos = %#v, want non-nil len 2", rb.ServerPictureInfos)
		}
		if rb.ServerPictureInfos[0]["picture_id"] != "900" || rb.ServerPictureInfos[1]["picture_id"] != "10000" {
			t.Errorf("ServerPictureInfos order = %#v, want [900 10000] numeric ascending", rb.ServerPictureInfos)
		}

		// rowIDs: exactly the 4 table-name constant keys.
		if len(rowIDs) != 4 {
			t.Fatalf("len(rowIDs) = %d, want 4: %#v", len(rowIDs), rowIDs)
		}
		if !reflect.DeepEqual(rowIDs[TableTransaction], []string{"Y1", "Y2"}) {
			t.Errorf("rowIDs[transaction] = %v, want [Y1 Y2]", rowIDs[TableTransaction])
		}
		if !reflect.DeepEqual(rowIDs[TableTransactionTagIndex], []string{"5001", "5002"}) {
			t.Errorf("rowIDs[transaction_tag_index] = %v, want [5001 5002]", rowIDs[TableTransactionTagIndex])
		}
		if !reflect.DeepEqual(rowIDs[TableTransactionNotes], []string{"Y1"}) {
			t.Errorf("rowIDs[transaction_notes] = %v, want [Y1]", rowIDs[TableTransactionNotes])
		}
		if !reflect.DeepEqual(rowIDs[TableTransactionPictureInfo], []string{"900", "10000"}) {
			t.Errorf("rowIDs[transaction_picture_info] = %v, want [900 10000]", rowIDs[TableTransactionPictureInfo])
		}
		if rb.RowIDs == nil || !reflect.DeepEqual(rb.RowIDs, rowIDs) {
			t.Errorf("rb.RowIDs = %#v, want match returned rowIDs %#v", rb.RowIDs, rowIDs)
		}
	})

	t.Run("non_transfer_nil_second_leg_and_non_null_empty_arrays", func(t *testing.T) {
		idx := NewReadbackIndex(c06BuildRichFixture())
		rb, rowIDs, err := BuildAckFields("Y9", idx)
		if err != nil {
			t.Fatalf("BuildAckFields: %v", err)
		}
		if rb.RelatedServerID != nil || rb.RelatedServerTransaction != nil || rb.RelatedServerTransactionTime != nil {
			t.Errorf("non-transfer Related* fields must be nil: %v / %v / %v", rb.RelatedServerID, rb.RelatedServerTransaction, rb.RelatedServerTransactionTime)
		}
		if rb.ServerTransaction == nil || rb.ServerTransaction["transaction_id"] != "Y9" {
			t.Errorf("ServerTransaction wrong: %#v", rb.ServerTransaction)
		}
		if rb.ServerNotes != nil { // soft-deleted notes row must be filtered out
			t.Errorf("soft-deleted ServerNotes should be nil, got %#v", rb.ServerNotes)
		}

		mustMarshalTo := func(name string, v any, want string) {
			t.Helper()
			b, err := json.Marshal(v)
			if err != nil {
				t.Fatalf("marshal %s: %v", name, err)
			}
			if string(b) != want {
				t.Errorf("marshal %s = %s, want %s", name, string(b), want)
			}
		}
		mustMarshalTo("RelatedServerID", rb.RelatedServerID, "null")
		mustMarshalTo("RelatedServerTransaction", rb.RelatedServerTransaction, "null")
		mustMarshalTo("RelatedServerTransactionTime", rb.RelatedServerTransactionTime, "null")
		mustMarshalTo("ServerNotes", rb.ServerNotes, "null")

		if rb.ServerTagIndexIDs == nil || rb.ServerTagIndexes == nil || rb.ServerPictureInfos == nil {
			t.Fatalf("slices must be non-nil: %#v / %#v / %#v", rb.ServerTagIndexIDs, rb.ServerTagIndexes, rb.ServerPictureInfos)
		}
		mustMarshalTo("ServerTagIndexIDs", rb.ServerTagIndexIDs, "[]")
		mustMarshalTo("ServerTagIndexes", rb.ServerTagIndexes, "[]")
		mustMarshalTo("ServerPictureInfos", rb.ServerPictureInfos, "[]")

		if len(rowIDs[TableTransaction]) != 1 || rowIDs[TableTransaction][0] != "Y9" {
			t.Errorf("rowIDs[transaction] = %v, want [Y9] (length 1)", rowIDs[TableTransaction])
		}
		for _, key := range []string{TableTransactionTagIndex, TableTransactionNotes, TableTransactionPictureInfo} {
			if rowIDs[key] == nil || len(rowIDs[key]) != 0 {
				t.Errorf("rowIDs[%s] = %#v, want non-nil empty slice", key, rowIDs[key])
			}
			mustMarshalTo("rowIDs["+key+"]", rowIDs[key], "[]")
		}
	})

	t.Run("non_transfer_nonzero_related_id_and_type5_never_false_link", func(t *testing.T) {
		idx := NewReadbackIndex(c06BuildRichFixture())

		rbNZ, idsNZ, err := BuildAckFields("YNZ", idx)
		if err != nil {
			t.Fatalf("BuildAckFields(YNZ): %v", err)
		}
		if rbNZ.RelatedServerID != nil || rbNZ.RelatedServerTransaction != nil || rbNZ.RelatedServerTransactionTime != nil {
			t.Errorf("type=3 with non-zero related_id must not link second leg")
		}
		if len(idsNZ[TableTransaction]) != 1 {
			t.Errorf("rowIDs[transaction] for YNZ = %v, want length 1", idsNZ[TableTransaction])
		}

		rb5, ids5, err := BuildAckFields("Y2", idx)
		if err != nil {
			t.Fatalf("BuildAckFields(Y2): %v", err)
		}
		if rb5.RelatedServerID != nil || rb5.RelatedServerTransaction != nil || len(ids5[TableTransaction]) != 1 {
			t.Errorf("calling BuildAckFields directly on type=5 leg must not link its related main")
		}
	})

	t.Run("errors_return_nil_no_panic", func(t *testing.T) {
		snap := c06BuildRichFixture()
		snap[TableTransaction]["TX_BROKEN"] = c06TxRow("TX_BROKEN", 4, "11", "MISSING_Y2", "22", 1735689600000, 100)
		snap[TableTransaction]["TX_ZERO_REL"] = c06TxRow("TX_ZERO_REL", 4, "11", "0", "22", 1735689600000, 100)
		idx := NewReadbackIndex(snap)

		cases := []struct {
			name string
			id   string
			idx  *ReadbackIndex
		}{
			{"missing mainServerID", "NO_SUCH_ID", idx},
			{"empty mainServerID", "", idx},
			{"blank mainServerID", "   ", idx},
			{"nil index", "Y1", nil},
			{"transfer missing second leg in snapshot", "TX_BROKEN", idx},
			{"transfer zero related_id", "TX_ZERO_REL", idx},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				rb, rowIDs, err := BuildAckFields(tc.id, tc.idx)
				if err == nil {
					t.Fatalf("expected error for %s", tc.name)
				}
				if rb != nil || rowIDs != nil {
					t.Fatalf("expected nil rb and rowIDs on error, got rb=%#v rowIDs=%#v", rb, rowIDs)
				}
			})
		}
	})

	t.Run("json_roundtripped_and_mixed_types_rowdata", func(t *testing.T) {
		orig := c06BuildRichFixture()
		// Remove "deleted" key on one active tag to verify key-absent means not deleted.
		delete(orig[TableTransactionTagIndex]["ti1"], "deleted")
		// Set deleted to int64(1) on the soft-deleted tag to verify int64 bool handling.
		orig[TableTransactionTagIndex]["tiDel"]["deleted"] = int64(1)

		raw, err := json.Marshal(orig)
		if err != nil {
			t.Fatalf("marshal snapshot: %v", err)
		}
		var decoded Snapshot
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("unmarshal snapshot: %v", err)
		}
		// After JSON roundtrip type / transaction_time are float64 — helpers must handle them.
		idx := NewReadbackIndex(decoded)
		rb, _, err := BuildAckFields("Y1", idx)
		if err != nil {
			t.Fatalf("BuildAckFields on JSON-roundtripped snapshot: %v", err)
		}
		if rb.ServerTransactionTime != int64(1735689600000) {
			t.Errorf("ServerTransactionTime = %d", rb.ServerTransactionTime)
		}
		if !reflect.DeepEqual(rb.ServerTagIndexIDs, []string{"5001", "5002"}) {
			t.Errorf("ServerTagIndexIDs after roundtrip = %v, want [5001 5002]", rb.ServerTagIndexIDs)
		}
		if rb.RelatedServerTransactionTime == nil || *rb.RelatedServerTransactionTime != int64(1735689600001) {
			t.Errorf("RelatedServerTransactionTime after roundtrip wrong: %v", rb.RelatedServerTransactionTime)
		}
	})

	t.Run("shared_index_isolation_against_caller_mutation", func(t *testing.T) {
		idx := NewReadbackIndex(c06BuildRichFixture())
		rb1, ids1, err := BuildAckFields("Y1", idx)
		if err != nil {
			t.Fatalf("first BuildAckFields: %v", err)
		}

		// Mutate everything reachable from the first result.
		rb1.ServerTransaction["comment"] = "MUTATED_COMMENT"
		rb1.ServerTransaction["amount"] = int64(-1)
		*rb1.RelatedServerID = "MUTATED_REL_ID"
		*rb1.RelatedServerTransactionTime = -999
		rb1.RelatedServerTransaction["comment"] = "MUTATED_REL_COMMENT"
		rb1.ServerNotes["content"] = "MUTATED_NOTES"
		rb1.ServerTagIndexes[0]["tag_id"] = "MUTATED_TAG"
		rb1.ServerPictureInfos[0]["picture_extension"] = "MUTATED_EXT"
		rb1.ServerTagIndexIDs[0] = "MUTATED_ID"
		ids1[TableTransaction][0] = "MUTATED_ROWID"

		rb2, ids2, err := BuildAckFields("Y1", idx)
		if err != nil {
			t.Fatalf("second BuildAckFields: %v", err)
		}
		if rb2.ServerID != "Y1" || *rb2.RelatedServerID != "Y2" || *rb2.RelatedServerTransactionTime != 1735689600001 {
			t.Errorf("second call pointer/ID fields corrupted: %#v", rb2)
		}
		if rb2.ServerTransaction["comment"] != "备注 comment of Y1" || rb2.ServerTransaction["amount"] != int64(88800) {
			t.Errorf("second call ServerTransaction mutated: %#v", rb2.ServerTransaction)
		}
		if rb2.RelatedServerTransaction["comment"] != "备注 comment of Y2" {
			t.Errorf("second call RelatedServerTransaction mutated: %#v", rb2.RelatedServerTransaction)
		}
		if rb2.ServerNotes["content"] != "详细备注 📝 转账说明" {
			t.Errorf("second call ServerNotes mutated: %#v", rb2.ServerNotes)
		}
		if rb2.ServerTagIndexes[0]["tag_id"] != "701" || rb2.ServerTagIndexIDs[0] != "5001" {
			t.Errorf("second call tags mutated: %#v / %v", rb2.ServerTagIndexes[0], rb2.ServerTagIndexIDs)
		}
		if rb2.ServerPictureInfos[0]["picture_extension"] != "jpg" {
			t.Errorf("second call pictures mutated: %#v", rb2.ServerPictureInfos[0])
		}
		if !reflect.DeepEqual(ids2[TableTransaction], []string{"Y1", "Y2"}) {
			t.Errorf("second call rowIDs mutated: %v", ids2[TableTransaction])
		}
	})
}

func TestReadbackFromSQLiteEndToEnd(t *testing.T) {
	db := c06OpenTempSQLite(t)
	c06CreateAllTables(t, db, true)

	specTx, _ := GetTableSpec(TableTransaction)
	specTI, _ := GetTableSpec(TableTransactionTagIndex)
	specNotes, _ := GetTableSpec(TableTransactionNotes)
	specPic, _ := GetTableSpec(TableTransactionPictureInfo)

	mkTx := func(id int64, typ int64, relID int64, tm int64) RowData {
		row := c06MakeSpecRow(specTx, strconv.FormatInt(id, 10))
		row["type"] = typ
		row["related_id"] = strconv.FormatInt(relID, 10)
		row["related_account_id"] = "22"
		row["transaction_time"] = tm
		row["amount"] = int64(54321)
		return row
	}
	c06InsertRow(t, db, specTx, mkTx(900001, 4, 900002, 1735689600000))
	c06InsertRow(t, db, specTx, mkTx(900002, 5, 900001, 1735689600001))

	mkTI := func(tid, tagID int64) RowData {
		r := c06MakeSpecRow(specTI, strconv.FormatInt(tid, 10))
		r["transaction_id"] = "900001"
		r["tag_id"] = strconv.FormatInt(tagID, 10)
		return r
	}
	c06InsertRow(t, db, specTI, mkTI(700002, 301))
	c06InsertRow(t, db, specTI, mkTI(700001, 302))

	notes := c06MakeSpecRow(specNotes, "900001")
	notes["transaction_id"] = "900001"
	notes["content"] = "来自 SQLite 的备注 🎉"
	c06InsertRow(t, db, specNotes, notes)

	mkPic := func(pid int64) RowData {
		r := c06MakeSpecRow(specPic, strconv.FormatInt(pid, 10))
		r["transaction_id"] = "900001"
		return r
	}
	c06InsertRow(t, db, specPic, mkPic(800002))
	c06InsertRow(t, db, specPic, mkPic(800001))

	snap, err := ReadSnapshotTables(context.Background(), db)
	if err != nil {
		t.Fatalf("ReadSnapshotTables: %v", err)
	}
	idx := NewReadbackIndex(snap)
	rb, rowIDs, err := BuildAckFields("900001", idx)
	if err != nil {
		t.Fatalf("BuildAckFields: %v", err)
	}
	if rb.ServerID != "900001" || rb.RelatedServerID == nil || *rb.RelatedServerID != "900002" {
		t.Fatalf("unexpected IDs: %#v / %v", rb.ServerID, rb.RelatedServerID)
	}
	if rb.ServerTransactionTime != 1735689600000 || rb.RelatedServerTransactionTime == nil || *rb.RelatedServerTransactionTime != 1735689600001 {
		t.Errorf("unexpected transaction times: %d / %v", rb.ServerTransactionTime, rb.RelatedServerTransactionTime)
	}
	if !reflect.DeepEqual(rb.ServerTagIndexIDs, []string{"700001", "700002"}) {
		t.Errorf("ServerTagIndexIDs = %v, want [700001 700002]", rb.ServerTagIndexIDs)
	}
	if rb.ServerNotes == nil || rb.ServerNotes["content"] != "来自 SQLite 的备注 🎉" {
		t.Errorf("ServerNotes = %#v", rb.ServerNotes)
	}
	if len(rb.ServerPictureInfos) != 2 || rb.ServerPictureInfos[0]["picture_id"] != "800001" || rb.ServerPictureInfos[1]["picture_id"] != "800002" {
		t.Errorf("ServerPictureInfos = %#v", rb.ServerPictureInfos)
	}
	if !reflect.DeepEqual(rowIDs[TableTransaction], []string{"900001", "900002"}) {
		t.Errorf("rowIDs[transaction] = %v", rowIDs[TableTransaction])
	}

	// Pure package check: SnapshotToTablesMap also returns 10 tables for bootstrap use.
	if len(SnapshotToTablesMap(snap)) != 10 {
		t.Errorf("SnapshotToTablesMap must have 10 keys")
	}
}

// c06BuildLargeReadbackSnapshot builds n non-transfer (type=3) transactions, each with
// 2 tag_index rows + 1 notes row + 2 picture_info rows, for scale/benchmark tests.
func c06BuildLargeReadbackSnapshot(n int) Snapshot {
	snap := c06EmptySnapshot()
	baseTime := int64(1735689600000)
	for i := 0; i < n; i++ {
		txID := strconv.FormatInt(int64(1000000+i), 10)
		txTime := baseTime + int64(i)*10
		txRow := c06TxRow(txID, 3, "11", "0", "0", txTime, int64(1000+i))
		snap[TableTransaction][txID] = txRow

		for k := 0; k < 2; k++ {
			tiID := strconv.FormatInt(int64(90000000+i*2+k), 10)
			tiRow := c06TagIndexRow(tiID, strconv.Itoa(500+k), txID, false)
			tiRow["transaction_time"] = txTime
			snap[TableTransactionTagIndex][tiID] = tiRow
		}

		snap[TableTransactionNotes][txID] = c06NotesRow(txID, "benchmark notes", false)

		for k := 0; k < 2; k++ {
			pid := strconv.FormatInt(int64(700000000+i*2+k), 10)
			picRow := c06PictureRow(pid, txID, false)
			picRow["created_unix_time"] = int64(1735689600 + i)
			snap[TableTransactionPictureInfo][pid] = picRow
		}
	}
	return snap
}

func TestReadbackBatchBudgetUnder200ms(t *testing.T) {
	const totalTx = 5000
	snap := c06BuildLargeReadbackSnapshot(totalTx)

	startIdx := time.Now()
	idx := NewReadbackIndex(snap)
	idxDur := time.Since(startIdx)
	t.Logf("NewReadbackIndex over %d txs built in %s", totalTx, idxDur)

	ids := make([]string, 1000)
	for i := 0; i < 1000; i++ {
		ids[i] = strconv.FormatInt(int64(1000000+(i*7)%totalTx), 10)
	}

	start := time.Now()
	for i := 0; i < 1000; i++ {
		rb, rowIDs, err := BuildAckFields(ids[i], idx)
		if err != nil {
			t.Fatalf("BuildAckFields(%s): %v", ids[i], err)
		}
		if rb == nil || len(rowIDs) != 4 || len(rb.ServerTagIndexes) != 2 || len(rb.ServerPictureInfos) != 2 {
			t.Fatalf("unexpected readback result at %d: %#v", i, rb)
		}
	}
	elapsed := time.Since(start)
	t.Logf("1000 BuildAckFields readbacks took %s (%.3f ms; budget 200ms)", elapsed, float64(elapsed.Nanoseconds())/1e6)
	if elapsed >= 200*time.Millisecond {
		t.Fatalf("1000 ack readbacks took %s, exceeding 200ms budget", elapsed)
	}
}

func BenchmarkBuildAckBatch(b *testing.B) {
	const totalTx = 5000
	const batchSize = 1000

	snap := c06BuildLargeReadbackSnapshot(totalTx)
	// Build index ONCE outside timer (7000+ tx snapshots share one index across all acks).
	idx := NewReadbackIndex(snap)

	batchIDs := make([]string, batchSize)
	for i := 0; i < batchSize; i++ {
		batchIDs[i] = strconv.FormatInt(int64(1000000+(i*11)%totalTx), 10)
	}

	b.ReportAllocs()
	b.ResetTimer()
	start := time.Now()
	var sink *AckReadback
	for i := 0; i < b.N; i++ {
		for j := 0; j < batchSize; j++ {
			rb, _, err := BuildAckFields(batchIDs[j], idx)
			if err != nil {
				b.Fatal(err)
			}
			sink = rb
		}
	}
	elapsed := time.Since(start)
	b.StopTimer()
	_ = sink

	msPerBatch := float64(elapsed.Nanoseconds()) / float64(b.N) / 1e6
	b.ReportMetric(msPerBatch, "ms_per_1000_acks")
	b.Logf("avg time to build %d acks: %.4f ms (target < 200ms, %d batches, index built once over %d txs)", batchSize, msPerBatch, b.N, totalTx)
}

func TestReaderOptionalFeatureTablesMissing(t *testing.T) {
	db := c06OpenTempSQLite(t)
	c06CreateAllTables(t, db, true)
	c06ExecSQL(t, db, `DROP TABLE "transaction_notes"`)
	c06ExecSQL(t, db, `DROP TABLE "transaction_picture_info"`)

	snap, err := ReadSnapshotTables(context.Background(), db)
	if err != nil {
		t.Fatalf("ReadSnapshotTables with optional tables absent should succeed, got %v", err)
	}
	if snap[TableTransactionNotes] == nil || len(snap[TableTransactionNotes]) != 0 {
		t.Fatalf("expected non-nil empty transaction_notes map, got %#v", snap[TableTransactionNotes])
	}
	if snap[TableTransactionPictureInfo] == nil || len(snap[TableTransactionPictureInfo]) != 0 {
		t.Fatalf("expected non-nil empty transaction_picture_info map, got %#v", snap[TableTransactionPictureInfo])
	}
	if snap[TableTransaction] == nil {
		t.Fatalf("expected transaction map present")
	}

	missing, _, err := ProbeSchema(context.Background(), db)
	if err != nil {
		t.Fatalf("ProbeSchema: %v", err)
	}
	for _, m := range missing {
		if strings.HasPrefix(m, TableTransactionNotes+".") || strings.HasPrefix(m, TableTransactionPictureInfo+".") {
			t.Fatalf("optional absent table reported missing critical column: %s", m)
		}
	}

	// Required core table still strict when absent.
	c06ExecSQL(t, db, `DROP TABLE "transaction_tag"`)
	if _, err := ReadSnapshotTables(context.Background(), db); err == nil {
		t.Fatalf("expected error when required core table transaction_tag is absent")
	}
}
