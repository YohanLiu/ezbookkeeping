package snapshot

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"math"
	"reflect"
	"strconv"
	"strings"
	"testing"

	_ "github.com/mattn/go-sqlite3"
)

// Golden fixture copied verbatim from src/offline/protocol/__tests__/codec.test.ts (A01).
const p04GoldenCanonicalJSON = `{"<html>":"a<b && c>d","alpha":{"a":"中文测试 🚀🎉 <tag> & \"quotes\"","m":-42,"z":[3,2,1,null,true,false]},"flags":[true,false],"list":["b","a",{"k1":1,"k2":2}],"negative":-123456789,"nothing":null,"zero":0,"zeta":"last"}`
const p04GoldenCanonicalSHA256 = "1c8730c8b50ed3473934ac0270ae19650919d25b8a106f822d7cfc82472b389b"

func p04OpenSQLite(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	t.Cleanup(func() {
		_ = db.Close()
	})
	return db
}

func p04CreateTable(t *testing.T, db *sql.DB, spec TableSpec) {
	t.Helper()
	ddl := CreateTableDDL(spec)
	if _, err := db.Exec(ddl); err != nil {
		t.Fatalf("create table %s via %q: %v", spec.Name, ddl, err)
	}
}

func p04Placeholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?, ", n), ", ")
}

func p04InsertSQL(spec TableSpec) string {
	return "INSERT INTO " + QuoteIdentifier(spec.EffectivePhysicalName()) +
		" (" + SelectColumnsList(spec) + ") VALUES (" + p04Placeholders(len(SelectColumnSpecs(spec))) + ")"
}

func p04SelectSQL(spec TableSpec) string {
	return "SELECT " + SelectColumnsList(spec) + " FROM " + QuoteIdentifier(spec.EffectivePhysicalName())
}

// p04SampleRow builds a RowData containing every column of spec in spec.Columns.
func p04SampleRow(spec TableSpec, pkVal int64) RowData {
	row := make(RowData, len(spec.Columns))
	for i, c := range spec.Columns {
		switch {
		case c.Name == spec.PKCol:
			row[c.Name] = strconv.FormatInt(pkVal, 10)
		case c.Name == "uid":
			row[c.Name] = strconv.FormatInt(pkVal, 10)
		case c.Kind == KindID:
			row[c.Name] = strconv.FormatInt(int64(1000+i), 10)
		case isRealColumnSpec(c):
			row[c.Name] = float64(10) + float64(i)/10.0
		case c.Kind == KindInt:
			row[c.Name] = int64(10000 + i)
		case c.Kind == KindBool:
			row[c.Name] = (i % 2) == 0
		case c.Kind == KindText:
			if c.Name == "currency" {
				row[c.Name] = "CNY"
			} else {
				row[c.Name] = "txt_" + c.Name + "_值"
			}
		case c.Kind == KindBlobText:
			row[c.Name] = "{\"extend\":true,\"备注\":\"中\"}"
		default:
			row[c.Name] = nil
		}
	}
	return row
}

func p04MustCanonical(t *testing.T, v any) string {
	t.Helper()
	b, err := CanonicalJSON(v)
	if err != nil {
		t.Fatalf("CanonicalJSON failed: %v", err)
	}
	return string(b)
}

// TestTablesMetadataMatchesModelsAndA02 verifies table names, PKs, column kinds/order, PhysicalName,
// SelectCols (user 28-column whitelist) and CriticalCols against A02 columns.ts & pkg/models expectations.
func TestTablesMetadataMatchesModelsAndA02(t *testing.T) {
	expectedTables := []string{
		"account", "transaction_category", "transaction_tag", "transaction_tag_group",
		"transaction_template", "transaction", "transaction_tag_index", "transaction_notes",
		"transaction_picture_info", "user",
	}
	if !reflect.DeepEqual(TableNames, expectedTables) {
		t.Fatalf("TableNames mismatch:\n got %v\nwant %v", TableNames, expectedTables)
	}
	if len(TableSpecs) != 10 || len(AllTableSpecs()) != 10 {
		t.Fatalf("expected 10 TableSpecs, got map=%d all=%d", len(TableSpecs), len(AllTableSpecs()))
	}

	expectedPK := map[string]string{
		"account":                  "account_id",
		"transaction_category":     "category_id",
		"transaction_tag":          "tag_id",
		"transaction_tag_group":    "tag_group_id",
		"transaction_template":     "template_id",
		"transaction":              "transaction_id",
		"transaction_tag_index":    "tag_index_id",
		"transaction_notes":        "transaction_id",
		"transaction_picture_info": "picture_id",
		"user":                     "uid",
	}

	// Expected column "name:kind" lists (order must match A02 columns.ts and pkg/models struct order).
	expectedCols := map[string][]string{
		"account": {
			"account_id:id", "uid:id", "deleted:bool", "category:int", "type:int",
			"parent_account_id:id", "name:text", "display_order:int", "icon:int", "icon_type:int",
			"color:text", "currency:text", "balance:int", "comment:text", "extend:blobText",
			"hidden:bool", "created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction_category": {
			"category_id:id", "uid:id", "deleted:bool", "type:int", "parent_category_id:id",
			"name:text", "display_order:int", "icon:int", "icon_type:int", "color:text",
			"hidden:bool", "comment:text", "created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction_tag": {
			"tag_id:id", "uid:id", "deleted:bool", "tag_group_id:id", "name:text",
			"display_order:int", "hidden:bool", "created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction_tag_group": {
			"tag_group_id:id", "uid:id", "deleted:bool", "name:text", "display_order:int",
			"created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction_template": {
			"template_id:id", "uid:id", "deleted:bool", "template_type:int", "name:text", "type:int",
			"category_id:id", "account_id:id", "scheduled_frequency_type:int", "scheduled_frequency:text",
			"scheduled_start_time:int", "scheduled_end_time:int", "scheduled_at:int",
			"scheduled_timezone_name:text", "scheduled_timezone_utc_offset:int", "tag_ids:text",
			"amount:int", "related_account_id:id", "related_account_amount:int", "hide_amount:bool",
			"comment:text", "display_order:int", "hidden:bool", "created_unix_time:int",
			"updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction": {
			"transaction_id:id", "uid:id", "deleted:bool", "type:int", "category_id:id",
			"account_id:id", "transaction_time:int", "timezone_utc_offset:int", "amount:int",
			"related_id:id", "related_account_id:id", "related_account_amount:int", "hide_amount:bool",
			"comment:text", "geo_longitude:int", "geo_latitude:int", "created_ip:text",
			"scheduled_created:bool", "created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction_tag_index": {
			"tag_index_id:id", "uid:id", "deleted:bool", "transaction_time:int", "tag_id:id",
			"transaction_id:id", "created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction_notes": {
			"uid:id", "deleted:bool", "transaction_id:id", "content:blobText",
			"created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"transaction_picture_info": {
			"uid:id", "deleted:bool", "transaction_id:id", "picture_id:id", "picture_extension:text",
			"created_ip:text", "created_unix_time:int", "updated_unix_time:int", "deleted_unix_time:int",
		},
		"user": {
			"uid:id", "username:text", "email:text", "nickname:text", "custom_avatar_type:text",
			"default_account_id:id", "use_last_reconciled_time:bool", "transaction_edit_scope:int",
			"language:text", "default_currency:text", "first_day_of_week:int", "fiscal_year_start:int",
			"calendar_display_type:int", "date_display_type:int", "long_date_format:int",
			"short_date_format:int", "long_time_format:int", "short_time_format:int",
			"fiscal_year_format:int", "currency_display_type:int", "numeral_system:int",
			"decimal_separator:int", "digit_grouping_symbol:int", "digit_grouping:int",
			"coordinate_display_type:int", "expense_amount_color:int", "income_amount_color:int",
			"email_verified:bool",
		},
	}

	allSpecs := AllTableSpecs()
	for idx, name := range expectedTables {
		spec, ok := GetTableSpec(name)
		if !ok {
			t.Fatalf("GetTableSpec(%q) returned false", name)
		}
		if spec.Name != name || allSpecs[idx].Name != name {
			t.Fatalf("AllTableSpecs order mismatch at %d: got %q want %q", idx, allSpecs[idx].Name, name)
		}
		if TableByName(name).Name != name {
			t.Fatalf("TableByName(%q) mismatch", name)
		}
		if spec.PhysicalName == "" {
			t.Fatalf("table %s PhysicalName must be populated", name)
		}
		// Production physical names from pkg/models snake_case (no pluralization, no TableName override).
		if spec.PhysicalName != expectedTables[idx] {
			t.Fatalf("table %s PhysicalName = %q, want %q", name, spec.PhysicalName, expectedTables[idx])
		}
		if spec.PKCol != expectedPK[name] {
			t.Errorf("table %s PKCol = %q, want %q", name, spec.PKCol, expectedPK[name])
		}

		gotCols := make([]string, len(spec.Columns))
		colNames := make(map[string]bool, len(spec.Columns))
		pkCount := 0
		for i, c := range spec.Columns {
			gotCols[i] = c.Name + ":" + c.Kind
			colNames[c.Name] = true
			if c.Name == spec.PKCol {
				pkCount++
				if c.Kind != KindID {
					t.Errorf("table %s PKCol kind = %s, want id", name, c.Kind)
				}
			}
		}
		if pkCount != 1 {
			t.Errorf("table %s PKCol %q must appear exactly once in Columns (count=%d)", name, spec.PKCol, pkCount)
		}
		if !reflect.DeepEqual(gotCols, expectedCols[name]) {
			t.Errorf("table %s columns mismatch:\n got %v\nwant %v", name, gotCols, expectedCols[name])
		}

		// SelectCols: all Columns names for non-user tables, exact 28 whitelist for user.
		gotSelect := make([]string, len(spec.Columns))
		for i, c := range spec.Columns {
			gotSelect[i] = c.Name
		}
		if !reflect.DeepEqual(spec.SelectCols, gotSelect) {
			t.Errorf("table %s SelectCols must match ordered Columns names", name)
		}

		if len(spec.CriticalCols) == 0 {
			t.Errorf("table %s CriticalCols must be non-empty", name)
		}
		for _, cc := range spec.CriticalCols {
			if !colNames[cc] {
				t.Errorf("table %s CriticalCol %q not found in Columns", name, cc)
			}
		}
	}

	// Geo REAL columns check.
	txCols := TableByName(TableTransaction).Columns
	for _, c := range txCols {
		if c.Name == "geo_longitude" || c.Name == "geo_latitude" {
			if c.Kind != KindInt || !strings.EqualFold(c.SQLType, "REAL") {
				t.Errorf("column %s must have kind=int SQLType=REAL, got kind=%s SQLType=%s", c.Name, c.Kind, c.SQLType)
			}
		}
	}

	// User whitelist strictness.
	if len(UserWhitelistColumns) != 28 {
		t.Fatalf("UserWhitelistColumns must have 28 entries, got %d", len(UserWhitelistColumns))
	}
	userSpec := TableByName(TableUser)
	if len(userSpec.Columns) != 28 || !reflect.DeepEqual(userSpec.SelectCols, UserWhitelistColumns) {
		t.Fatalf("user spec Columns/SelectCols must be the 28 whitelist columns")
	}
	if len(UserNonWhitelistedModelColumns) != 9 {
		t.Fatalf("UserNonWhitelistedModelColumns expected 9 model columns, got %d", len(UserNonWhitelistedModelColumns))
	}
	for _, sensitive := range []string{"password", "salt", "last_login_unix_time"} {
		for _, sel := range userSpec.SelectCols {
			if sel == sensitive {
				t.Fatalf("sensitive column %s in user SelectCols", sensitive)
			}
		}
		for _, c := range userSpec.Columns {
			if c.Name == sensitive {
				t.Fatalf("sensitive column %s in user Columns", sensitive)
			}
		}
	}

	// Unknown lookup behavior + defensive copies.
	if _, ok := GetTableSpec("not_a_table"); ok {
		t.Fatal("GetTableSpec unknown should return false")
	}
	if TableByName("not_a_table").Name != "" {
		t.Fatal("TableByName unknown should return zero TableSpec")
	}
	mut := TableByName(TableUser)
	mut.SelectCols[0] = "hacked"
	mut.Columns[0].Name = "hacked"
	if TableByName(TableUser).SelectCols[0] != "uid" || TableByName(TableUser).Columns[0].Name != "uid" {
		t.Fatal("GetTableSpec/TableByName must return defensive copies of slices")
	}

	// RowKey contract (table + "\x00" + recordID).
	if got := RowKey("account", "9007199254740993"); got != "account\x009007199254740993" {
		t.Fatalf("RowKey mismatch: %q", got)
	}
	if strings.Count(RowKey(TableTransactionTag, "1"), "\x00") != 1 {
		t.Fatal("RowKey must contain exactly one NUL separator")
	}
}

// TestTablesCreateDDLPragmaTableInfo verifies PK and column metadata against PRAGMA table_info of
// temp SQLite tables created with CreateTableDDL, and ensures transaction has no UNIQUE(uid, transaction_time).
func TestTablesCreateDDLPragmaTableInfo(t *testing.T) {
	db := p04OpenSQLite(t)

	type pragmaCol struct {
		cid     int
		name    string
		typ     string
		notNull int
		dflt    sql.NullString
		pk      int
	}

	for _, spec := range AllTableSpecs() {
		// Idempotent: execute twice.
		p04CreateTable(t, db, spec)
		if _, err := db.Exec(CreateTableDDL(spec)); err != nil {
			t.Fatalf("idempotent CreateTableDDL failed for %s: %v", spec.Name, err)
		}

		rows, err := db.Query("PRAGMA table_info(" + QuoteIdentifier(spec.EffectivePhysicalName()) + ")")
		if err != nil {
			t.Fatalf("PRAGMA table_info(%s): %v", spec.Name, err)
		}
		var cols []pragmaCol
		for rows.Next() {
			var pc pragmaCol
			if err := rows.Scan(&pc.cid, &pc.name, &pc.typ, &pc.notNull, &pc.dflt, &pc.pk); err != nil {
				_ = rows.Close()
				t.Fatalf("scan table_info %s: %v", spec.Name, err)
			}
			cols = append(cols, pc)
		}
		if err := rows.Close(); err != nil {
			t.Fatalf("close table_info rows: %v", err)
		}

		if len(cols) != len(spec.Columns) {
			t.Fatalf("%s: PRAGMA column count %d != spec.Columns %d", spec.Name, len(cols), len(spec.Columns))
		}
		pkCols := 0
		for i, pc := range cols {
			sc := spec.Columns[i]
			if pc.cid != i || pc.name != sc.Name {
				t.Fatalf("%s: column %d mismatch got (cid=%d, name=%s) want (%d, %s)", spec.Name, i, pc.cid, pc.name, i, sc.Name)
			}
			wantType := "INTEGER"
			switch sc.Kind {
			case KindText:
				wantType = "TEXT"
			case KindBlobText:
				wantType = "BLOB"
			}
			if sc.SQLType != "" {
				wantType = sc.SQLType
			}
			if strings.ToUpper(pc.typ) != strings.ToUpper(wantType) {
				t.Errorf("%s.%s type = %s, want %s", spec.Name, sc.Name, pc.typ, wantType)
			}
			isPK := pc.pk > 0
			if pc.name == spec.PKCol {
				pkCols++
				if !isPK {
					t.Errorf("%s PK column %s not marked PRIMARY KEY in PRAGMA", spec.Name, pc.name)
				}
			} else {
				if isPK {
					t.Errorf("%s non-PK column %s marked as pk=%d", spec.Name, pc.name, pc.pk)
				}
				// Non-PK NOT NULL constraint must match spec.NotNull (PK notnull flag is SQLite-version
				// dependent for INTEGER PRIMARY KEY rowid alias, verified via pk flag above).
				wantNotNull := 0
				if sc.NotNull {
					wantNotNull = 1
				}
				if pc.notNull != wantNotNull {
					t.Errorf("%s.%s PRAGMA notnull = %d, want %d (spec.NotNull=%v)", spec.Name, sc.Name, pc.notNull, wantNotNull, sc.NotNull)
				}
			}
		}
		if pkCols != 1 {
			t.Fatalf("%s must have exactly 1 PK column in PRAGMA, got %d", spec.Name, pkCols)
		}

		// Verify no UNIQUE index on (uid, transaction_time) or other UNIQUE indexes on mirror tables.
		idxRows, err := db.Query("PRAGMA index_list(" + QuoteIdentifier(spec.EffectivePhysicalName()) + ")")
		if err != nil {
			t.Fatalf("PRAGMA index_list %s: %v", spec.Name, err)
		}
		type idxInfo struct {
			name   string
			unique int
		}
		var idxList []idxInfo
		for idxRows.Next() {
			var seq, partial int
			var name, origin string
			var unique int
			if err := idxRows.Scan(&seq, &name, &unique, &origin, &partial); err != nil {
				_ = idxRows.Close()
				t.Fatalf("scan index_list: %v", err)
			}
			idxList = append(idxList, idxInfo{name: name, unique: unique})
		}
		_ = idxRows.Close()
		for _, ix := range idxList {
			if ix.unique == 0 {
				continue
			}
			ir, err := db.Query("PRAGMA index_info(" + QuoteIdentifier(ix.name) + ")")
			if err != nil {
				t.Fatalf("PRAGMA index_info: %v", err)
			}
			var icols []string
			for ir.Next() {
				var seqno, cid int
				var cname string
				if err := ir.Scan(&seqno, &cid, &cname); err != nil {
					_ = ir.Close()
					t.Fatalf("scan index_info: %v", err)
				}
				icols = append(icols, cname)
			}
			_ = ir.Close()
			if spec.Name == TableTransaction {
				t.Errorf("transaction table must not create UNIQUE index %s on %v (PK is transaction_id only)", ix.name, icols)
			}
		}
	}

	// Explicit check that reserved table name "transaction" is double-quoted in DDL and projections.
	txSpec := TableByName(TableTransaction)
	if !strings.Contains(CreateTableDDL(txSpec), `"transaction"`) {
		t.Fatalf("CreateTableDDL for transaction must double-quote table name: %s", CreateTableDDL(txSpec))
	}
	if got := SelectColumnsList(TableSpec{Columns: []ColumnSpec{{Name: "transaction_id"}, {Name: "uid"}}, SelectCols: []string{"transaction_id", "uid"}}); got != `"transaction_id", "uid"` {
		t.Fatalf("SelectColumnsList quoting mismatch: %s", got)
	}
}

// TestEncodeLargeIDAbove2Power53 verifies exact 63-bit IDs (>2^53) become decimal strings with no float64 rounding.
func TestEncodeLargeIDAbove2Power53(t *testing.T) {
	db := p04OpenSQLite(t)
	spec := TableByName(TableAccount)
	p04CreateTable(t, db, spec)

	bigUID := int64(9007199254740993) // 2^53 + 1
	cases := []struct{ pk, uid int64 }{
		{bigUID, bigUID},
		{math.MaxInt64, 9223372036854775806},
		{-9007199254740993, -1},
	}
	for _, tc := range cases {
		row := p04SampleRow(spec, tc.pk)
		row["uid"] = strconv.FormatInt(tc.uid, 10)
		binds := BindValues(spec, row)
		if len(binds) != len(SelectColumnSpecs(spec)) {
			t.Fatalf("BindValues length mismatch: %d", len(binds))
		}
		if _, err := db.Exec(p04InsertSQL(spec), binds...); err != nil {
			t.Fatalf("insert account: %v", err)
		}
	}

	rows, err := db.Query(p04SelectSQL(spec) + " ORDER BY " + QuoteIdentifier("account_id") + " DESC")
	if err != nil {
		t.Fatalf("select accounts: %v", err)
	}
	defer func() { _ = rows.Close() }()

	seen := map[string]RowData{}
	for rows.Next() {
		// Exercise ScanRow directly on *sql.Rows (satisfies RowScanner / Scan(...any) error).
		rd, err := ScanRow(spec, rows)
		if err != nil {
			t.Fatalf("ScanRow: %v", err)
		}
		idStr, ok := rd["account_id"].(string)
		if !ok {
			t.Fatalf("account_id type = %T (%v), want string", rd["account_id"], rd["account_id"])
		}
		wantID := ""
		switch idStr {
		case strconv.FormatInt(bigUID, 10):
			wantID = strconv.FormatInt(bigUID, 10)
			if rd["uid"] != wantID {
				t.Errorf("uid must be exact string %q, got %#v", wantID, rd["uid"])
			}
		case "9223372036854775807":
			wantID = "9223372036854775807"
		case "-9007199254740993":
			wantID = "-9007199254740993"
		default:
			t.Fatalf("unexpected account_id %q", idStr)
		}
		if RecordID(spec, rd) != wantID {
			t.Errorf("RecordID = %q, want %q", RecordID(spec, rd), wantID)
		}
		if _, ok := rd["balance"].(int64); !ok {
			t.Errorf("balance type = %T, want int64", rd["balance"])
		}
		if _, ok := rd["deleted"].(bool); !ok {
			t.Errorf("deleted type = %T, want bool", rd["deleted"])
		}
		if _, ok := rd["uid"].(string); !ok {
			t.Errorf("uid type = %T, want string", rd["uid"])
		}
		seen[idStr] = rd
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows.Err: %v", err)
	}
	_ = rows.Close()

	if len(seen) != 3 {
		t.Fatalf("expected 3 distinct rows scanned (no float64 collision!), got %d", len(seen))
	}

	// Also scan into []sql.RawBytes / []any and convert via ValuesToRowData & RowDataFromValues.
	rawRows, err := db.Query("SELECT "+SelectColumnsList(spec)+" FROM "+QuoteIdentifier(spec.PhysicalName)+" WHERE account_id = ?", bigUID)
	if err != nil {
		t.Fatalf("query raw rows: %v", err)
	}
	defer func() { _ = rawRows.Close() }()
	cols := SelectColumnSpecs(spec)
	foundRaw := false
	for rawRows.Next() {
		raws := make([]sql.RawBytes, len(cols))
		ptrs := make([]any, len(cols))
		for i := range raws {
			ptrs[i] = &raws[i]
		}
		if err := rawRows.Scan(ptrs...); err != nil {
			t.Fatalf("raw scan: %v", err)
		}
		vals := make([]any, len(raws))
		for i := range raws {
			vals[i] = raws[i]
		}
		rdFromRaw, err := RowDataFromValues(spec, vals)
		if err != nil {
			t.Fatalf("RowDataFromValues: %v", err)
		}
		if rdFromRaw["account_id"] != "9007199254740993" || rdFromRaw["uid"] != "9007199254740993" {
			t.Fatalf("RowDataFromValues lost precision: %#v", rdFromRaw)
		}
		// Must deep-equal ScanRow output (since ValuesToRowData never retains RawBytes backing arrays).
		if !reflect.DeepEqual(rdFromRaw, seen["9007199254740993"]) {
			t.Fatalf("RowDataFromValues and ScanRow differ:\n%#v\n%#v", rdFromRaw, seen["9007199254740993"])
		}
		rdAlias, err := ValuesToRowData(spec, vals)
		if err != nil || !reflect.DeepEqual(rdAlias, rdFromRaw) {
			t.Fatalf("ValuesToRowData must match RowDataFromValues: %v", err)
		}
		foundRaw = true
	}
	_ = rawRows.Close()
	if !foundRaw {
		t.Fatal("expected big row from raw query")
	}
}

// TestEncodeNotesBlobRoundtripAndNulls verifies BLOB UTF-8 byte-identical roundtrip and NULL handling.
func TestEncodeNotesBlobRoundtripAndNulls(t *testing.T) {
	db := p04OpenSQLite(t)
	spec := TableByName(TableTransactionNotes)
	p04CreateTable(t, db, spec)

	content := "第一行：午餐 🍜 & 咖啡 🚀\n第二行\r\n\t\"引号\" <tag>\\反斜杠\x00中间NUL后继续\u2028段落分隔\u2029结尾"
	base := p04SampleRow(spec, 1)
	base["transaction_id"] = "9007199254740993"
	base["content"] = content
	base["deleted_unix_time"] = nil

	if _, err := db.Exec(p04InsertSQL(spec), BindValues(spec, base)...); err != nil {
		t.Fatalf("insert notes row 1: %v", err)
	}

	// Row 2: empty BLOB (not NULL); Row 3: NULL content.
	emptyRow := p04SampleRow(spec, 2)
	emptyRow["transaction_id"] = "2"
	emptyRow["content"] = ""
	if _, err := db.Exec(p04InsertSQL(spec), BindValues(spec, emptyRow)...); err != nil {
		t.Fatalf("insert notes row 2: %v", err)
	}
	nullRow := p04SampleRow(spec, 3)
	nullRow["transaction_id"] = "3"
	nullRow["content"] = nil
	if _, err := db.Exec(p04InsertSQL(spec), BindValues(spec, nullRow)...); err != nil {
		t.Fatalf("insert notes row 3: %v", err)
	}

	// Verify SQLite stored BLOB storage class (typeof(content) == 'blob', not 'text').
	var storageType string
	if err := db.QueryRow("SELECT typeof(content) FROM transaction_notes WHERE transaction_id = 9007199254740993").Scan(&storageType); err != nil {
		t.Fatalf("typeof(content): %v", err)
	}
	if storageType != "blob" {
		t.Fatalf("content storage class = %s, want blob", storageType)
	}

	rows, err := db.Query(p04SelectSQL(spec) + " ORDER BY transaction_id")
	if err != nil {
		t.Fatalf("select notes: %v", err)
	}
	got := map[string]RowData{}
	for rows.Next() {
		rd, err := ScanRow(spec, rows)
		if err != nil {
			_ = rows.Close()
			t.Fatalf("ScanRow notes: %v", err)
		}
		got[RecordID(spec, rd)] = rd
	}
	_ = rows.Close()

	r1 := got["9007199254740993"]
	gotContent, ok := r1["content"].(string)
	if !ok {
		t.Fatalf("content must decode to string, got %T", r1["content"])
	}
	if gotContent != content || !bytes.Equal([]byte(gotContent), []byte(content)) {
		t.Fatalf("content not byte-identical roundtrip:\n got %q\nwant %q", gotContent, content)
	}
	if r1["deleted_unix_time"] != nil {
		t.Fatalf("SQL NULL int column must map to nil, got %#v", r1["deleted_unix_time"])
	}
	r1Canon := p04MustCanonical(t, r1)
	if !strings.Contains(r1Canon, `"deleted_unix_time":null`) {
		t.Fatalf("NULL column key must be present as null in canonical JSON: %s", r1Canon)
	}

	// Empty BLOB must decode as "" (not nil), NULL content as nil.
	r2 := got["2"]
	if r2["content"] != "" {
		t.Fatalf("empty BLOB must be empty string, got %#v", r2["content"])
	}
	r3 := got["3"]
	if r3["content"] != nil {
		t.Fatalf("NULL blobText must be nil, got %#v", r3["content"])
	}
	if !strings.Contains(p04MustCanonical(t, r3), `"content":null`) {
		t.Fatal("NULL content must serialize as JSON null")
	}

	// Reverse bind of nil -> SQL NULL verified on fresh full row insert.
	fullNull := p04SampleRow(spec, 4)
	fullNull["transaction_id"] = "4"
	fullNull["content"] = nil
	if _, err := db.Exec(p04InsertSQL(spec), BindValues(spec, fullNull)...); err != nil {
		t.Fatalf("insert row 4 with nil content: %v", err)
	}
	var isNull int
	if err := db.QueryRow("SELECT content IS NULL FROM transaction_notes WHERE transaction_id = 4").Scan(&isNull); err != nil {
		t.Fatalf("check content IS NULL: %v", err)
	}
	if isNull != 1 {
		t.Fatal("nil blobText content must be written back as SQL NULL")
	}
}

// TestEncodeAccountExtendBlobRoundtrip tests account.extend BLOB (nullable) roundtrip via BindValues/ScanRow.
func TestEncodeAccountExtendBlobRoundtrip(t *testing.T) {
	db := p04OpenSQLite(t)
	spec := TableByName(TableAccount)
	p04CreateTable(t, db, spec)

	extendJSON := `{"lastReconciledTime":1700000000,"备注":"信用卡 🎉 <>&"}`
	row := p04SampleRow(spec, 77)
	row["extend"] = extendJSON
	if _, err := db.Exec(p04InsertSQL(spec), BindValues(spec, row)...); err != nil {
		t.Fatalf("insert account: %v", err)
	}
	row2 := p04SampleRow(spec, 78)
	row2["extend"] = nil
	if _, err := db.Exec(p04InsertSQL(spec), BindValues(spec, row2)...); err != nil {
		t.Fatalf("insert account null extend: %v", err)
	}

	// Roundtrip via INSERT from freshly read RowData into a second physical table and compare RowHash.
	outRows, err := db.Query(p04SelectSQL(spec) + " ORDER BY account_id")
	if err != nil {
		t.Fatalf("select accounts: %v", err)
	}
	var scanned []RowData
	for outRows.Next() {
		rd, err := ScanRow(spec, outRows)
		if err != nil {
			_ = outRows.Close()
			t.Fatalf("ScanRow account: %v", err)
		}
		scanned = append(scanned, rd)
	}
	_ = outRows.Close()

	if len(scanned) != 2 {
		t.Fatalf("expected 2 rows, got %d", len(scanned))
	}
	if scanned[0]["extend"] != extendJSON {
		t.Fatalf("extend roundtrip mismatch: %#v", scanned[0]["extend"])
	}
	if scanned[1]["extend"] != nil {
		t.Fatalf("nil extend must roundtrip as nil, got %#v", scanned[1]["extend"])
	}

	specCopy := spec
	specCopy.Name = "account_copy"
	specCopy.PhysicalName = "account_copy"
	p04CreateTable(t, db, specCopy)
	for _, rd := range scanned {
		if _, err := db.Exec(p04InsertSQL(specCopy), BindValues(specCopy, rd)...); err != nil {
			t.Fatalf("re-insert scanned account: %v", err)
		}
	}
	checkRows, err := db.Query("SELECT " + SelectColumnsList(specCopy) + " FROM account_copy ORDER BY account_id")
	if err != nil {
		t.Fatalf("select account_copy: %v", err)
	}
	var round2 []RowData
	for checkRows.Next() {
		rd, err := ScanRow(specCopy, checkRows)
		if err != nil {
			_ = checkRows.Close()
			t.Fatalf("ScanRow account_copy: %v", err)
		}
		round2 = append(round2, rd)
	}
	_ = checkRows.Close()
	if len(round2) != len(scanned) {
		t.Fatalf("round2 row count %d != %d", len(round2), len(scanned))
	}
	for i := range scanned {
		if RowHash(scanned[i]) != RowHash(round2[i]) {
			t.Fatalf("RowHash changed across BLOB roundtrip at row %d: %s vs %s", i, RowHash(scanned[i]), RowHash(round2[i]))
		}
	}
}

// Compile-time checks: *sql.Rows and *sql.Row satisfy RowScanner (Scan(...any) error).
var _ RowScanner = (*sql.Rows)(nil)
var _ RowScanner = (*sql.Row)(nil)

// TestEncodeUserWhitelistExcludesSensitive tests a real user table with password/salt/last_login_unix_time.
func TestEncodeUserWhitelistExcludesSensitive(t *testing.T) {
	db := p04OpenSQLite(t)
	spec := TableByName(TableUser)
	p04CreateTable(t, db, spec)

	for _, alter := range []string{
		`ALTER TABLE "user" ADD COLUMN "password" VARCHAR(64) NOT NULL DEFAULT ''`,
		`ALTER TABLE "user" ADD COLUMN "salt" VARCHAR(10) NOT NULL DEFAULT ''`,
		`ALTER TABLE "user" ADD COLUMN "last_login_unix_time" INTEGER DEFAULT 0`,
	} {
		if _, err := db.Exec(alter); err != nil {
			t.Fatalf("alter user add sensitive column: %v", err)
		}
	}

	// Confirm physical table really has the sensitive columns.
	pr, err := db.Query(`PRAGMA table_info("user")`)
	if err != nil {
		t.Fatalf("PRAGMA table_info(user): %v", err)
	}
	physHas := map[string]bool{}
	for pr.Next() {
		var cid, notnull, pk int
		var name, typ string
		var dflt sql.NullString
		if err := pr.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err != nil {
			_ = pr.Close()
			t.Fatalf("scan user pragma: %v", err)
		}
		physHas[name] = true
	}
	_ = pr.Close()
	for _, k := range []string{"password", "salt", "last_login_unix_time"} {
		if !physHas[k] {
			t.Fatalf("test setup: physical user table missing %s", k)
		}
	}

	row := p04SampleRow(spec, 9007199254740993)
	row["username"] = "alice"
	selSQL := p04SelectSQL(spec)
	if strings.Contains(selSQL, "password") || strings.Contains(selSQL, "salt") || strings.Contains(selSQL, "last_login_unix_time") {
		t.Fatalf("SELECT projection leaked sensitive column names: %s", selSQL)
	}
	if !strings.HasPrefix(selSQL, `SELECT "uid", "username"`) {
		t.Fatalf("SelectColumnsList should start with quoted uid/username: %s", selSQL)
	}

	insSQL := "INSERT INTO " + QuoteIdentifier(spec.EffectivePhysicalName()) +
		" (" + SelectColumnsList(spec) + `, "password", "salt", "last_login_unix_time") VALUES (` +
		p04Placeholders(len(spec.SelectCols)+3) + ")"
	args := append(BindValues(spec, row), "super-secret-pw", "NaCl", int64(1700000123))
	if _, err := db.Exec(insSQL, args...); err != nil {
		t.Fatalf("insert user with sensitive cols: %v", err)
	}

	rows, err := db.Query(selSQL)
	if err != nil {
		t.Fatalf("query user: %v", err)
	}
	var got RowData
	for rows.Next() {
		g, err := ScanRow(spec, rows)
		if err != nil {
			_ = rows.Close()
			t.Fatalf("ScanRow user: %v", err)
		}
		got = g
	}
	_ = rows.Close()
	if got == nil {
		t.Fatal("expected user row")
	}
	if len(got) != 28 {
		t.Fatalf("user RowData must have exactly 28 keys, got %d", len(got))
	}
	for _, k := range []string{"password", "salt", "last_login_unix_time"} {
		if _, exists := got[k]; exists {
			t.Fatalf("user RowData must not contain key %q", k)
		}
	}
	canon := p04MustCanonical(t, got)
	for _, forbidden := range []string{`"password"`, `"salt"`, `"last_login_unix_time"`, "super-secret-pw"} {
		if strings.Contains(canon, forbidden) {
			t.Fatalf("user canonical JSON leaked %s: %s", forbidden, canon)
		}
	}
	if RecordID(spec, got) != "9007199254740993" {
		t.Fatalf("user RecordID must be uid string, got %q", RecordID(spec, got))
	}
	if BindValues(spec, got) == nil || len(BindValues(spec, got)) != 28 {
		t.Fatal("BindValues(user) must return 28 bind values matching SelectColumnsList")
	}

	// Changing password/salt in DB must NOT change RowHash (whitelist-only hashing invariant).
	prevHashes := map[string]string{RowKey(TableUser, RecordID(spec, got)): RowHash(got)}
	if _, err := db.Exec(`UPDATE "user" SET "password"='changed-pw', "salt"='new-salt', "last_login_unix_time"=999999 WHERE uid=9007199254740993`); err != nil {
		t.Fatalf("update password: %v", err)
	}
	rows2, err := db.Query(selSQL)
	if err != nil {
		t.Fatalf("re-query user: %v", err)
	}
	var gotAfter RowData
	for rows2.Next() {
		g, err := ScanRow(spec, rows2)
		if err != nil {
			_ = rows2.Close()
			t.Fatalf("ScanRow after password update: %v", err)
		}
		gotAfter = g
	}
	_ = rows2.Close()
	snapAfter := Snapshot{TableUser: {RecordID(spec, gotAfter): gotAfter}}
	if d := Diff(prevHashes, snapAfter); len(d) != 0 {
		t.Fatalf("password/salt changes must not produce snapshot diff, got %+v", d)
	}
}

// TestEncodeGeoFloatRoundtrip verifies REAL float columns keep float64 and print JS-style numbers.
func TestEncodeGeoFloatRoundtrip(t *testing.T) {
	db := p04OpenSQLite(t)
	spec := TableByName(TableTransaction)
	p04CreateTable(t, db, spec)

	r1 := p04SampleRow(spec, 101)
	r1["geo_longitude"] = 116.3912345
	r1["geo_latitude"] = 39.9075
	r2 := p04SampleRow(spec, 102)
	r2["geo_longitude"] = float64(116)
	r2["geo_latitude"] = int64(39)

	for _, r := range []RowData{r1, r2} {
		if _, err := db.Exec(p04InsertSQL(spec), BindValues(spec, r)...); err != nil {
			t.Fatalf("insert tx: %v", err)
		}
	}

	rows, err := db.Query(p04SelectSQL(spec) + " ORDER BY transaction_id")
	if err != nil {
		t.Fatalf("select tx: %v", err)
	}
	var scanned []RowData
	for rows.Next() {
		rd, err := ScanRow(spec, rows)
		if err != nil {
			_ = rows.Close()
			t.Fatalf("ScanRow tx: %v", err)
		}
		scanned = append(scanned, rd)
	}
	_ = rows.Close()
	if len(scanned) != 2 {
		t.Fatalf("expected 2 tx rows, got %d", len(scanned))
	}

	lon, ok := scanned[0]["geo_longitude"].(float64)
	if !ok || math.Abs(lon-116.3912345) > 1e-12 {
		t.Fatalf("geo_longitude must be float64(116.3912345), got %T %#v", scanned[0]["geo_longitude"], scanned[0]["geo_longitude"])
	}
	if c := p04MustCanonical(t, RowData{"geo_longitude": 12.34}); c != `{"geo_longitude":12.34}` {
		t.Fatalf("12.34 must canonicalize to 12.34 (no trailing zeros), got %s", c)
	}
	// Integral float64(116) and int64(116) must produce identical canonical JSON numbers (JS Number equality).
	rFloatInt := RowData{"geo_longitude": float64(116), "amount": int64(100)}
	rIntOnly := RowData{"geo_longitude": int64(116), "amount": int64(100)}
	if p04MustCanonical(t, rFloatInt) != p04MustCanonical(t, rIntOnly) || RowHash(rFloatInt) != RowHash(rIntOnly) {
		t.Fatalf("integral float64 must canonicalize identically to int64: %s vs %s", p04MustCanonical(t, rFloatInt), p04MustCanonical(t, rIntOnly))
	}
	// Row 2 in DB was stored in REAL affinity -> scanned float64(116) -> canonical "geo_longitude":116.
	if !strings.Contains(p04MustCanonical(t, scanned[1]), `"geo_longitude":116`) {
		t.Fatalf("REAL 116.0 must canonicalize as integer 116: %s", p04MustCanonical(t, scanned[1]))
	}
	if _, ok := scanned[0]["amount"].(int64); !ok {
		t.Fatalf("amount must be int64, got %T", scanned[0]["amount"])
	}
	if _, ok := scanned[0]["transaction_time"].(int64); !ok {
		t.Fatalf("transaction_time must be int64, got %T", scanned[0]["transaction_time"])
	}
}

// p04MockRawScanner simulates a scanner yielding sql.RawBytes / string / nil values.
type p04MockRawScanner struct {
	vals []any
}

func (m p04MockRawScanner) Scan(dest ...any) error {
	if len(dest) != len(m.vals) {
		return &strconv.NumError{Func: "mockScan", Num: strconv.Itoa(len(dest)), Err: strconv.ErrRange}
	}
	for i, v := range m.vals {
		switch p := dest[i].(type) {
		case *any:
			*p = v
		default:
			return &strconv.NumError{Func: "mockScan", Num: "dest", Err: strconv.ErrSyntax}
		}
	}
	return nil
}

// TestEncodeScanRowWithRawBytesScanner tests ScanRow against a custom scanner providing sql.RawBytes.
func TestEncodeScanRowWithRawBytesScanner(t *testing.T) {
	spec := TableByName(TableTransactionTag)
	vals := make([]any, len(spec.SelectCols))
	for i, name := range spec.SelectCols {
		switch name {
		case "tag_id", "uid", "tag_group_id":
			vals[i] = sql.RawBytes("9007199254740993")
		case "deleted", "hidden":
			vals[i] = sql.RawBytes("1")
		case "display_order":
			vals[i] = sql.RawBytes("7")
		case "name":
			vals[i] = sql.RawBytes("标签 🏷")
		default:
			vals[i] = nil // nullable *_unix_time
		}
	}
	rd, err := ScanRow(spec, p04MockRawScanner{vals: vals})
	if err != nil {
		t.Fatalf("ScanRow mock RawBytes: %v", err)
	}
	if rd["tag_id"] != "9007199254740993" || rd["uid"] != "9007199254740993" {
		t.Fatalf("id from RawBytes wrong: %#v", rd["tag_id"])
	}
	if rd["deleted"] != true || rd["hidden"] != true {
		t.Fatalf("bool from RawBytes '1' must be true: %#v", rd["deleted"])
	}
	if rd["display_order"] != int64(7) {
		t.Fatalf("display_order must be int64(7), got %#v", rd["display_order"])
	}
	if rd["name"] != "标签 🏷" || rd["created_unix_time"] != nil {
		t.Fatalf("text/null decoding wrong: %#v", rd)
	}

	// Value count mismatch returns error instead of panicking.
	if _, err := ValuesToRowData(spec, []any{int64(1)}); err == nil {
		t.Fatal("expected error on value count mismatch")
	}
	// Unsupported value type returns error instead of panicking.
	badVals := make([]any, len(spec.SelectCols))
	for i := range badVals {
		badVals[i] = nil
	}
	badVals[0] = struct{ X int }{1} // tag_id KindID from struct -> error
	if _, err := ValuesToRowData(spec, badVals); err == nil {
		t.Fatal("expected error for unsupported id source type")
	}
}

// TestEncodeBindValuesReverseHelpers tests BindValue / BindValuesE rules and edge cases.
func TestEncodeBindValuesReverseHelpers(t *testing.T) {
	idCol := ColumnSpec{Name: "transaction_id", Kind: KindID}
	bv, err := BindValue(idCol, "9007199254740993")
	if err != nil || bv != int64(9007199254740993) {
		t.Fatalf("BindValue id string -> int64 exact: %#v err=%v", bv, err)
	}
	if _, err := BindValue(idCol, "not-a-number"); err == nil {
		t.Fatal("BindValue invalid id string must error")
	}
	if bv, err := BindValue(idCol, nil); err != nil || bv != nil {
		t.Fatalf("BindValue nil must return nil, nil: %#v %v", bv, err)
	}

	boolCol := ColumnSpec{Name: "deleted", Kind: KindBool}
	if bv, _ := BindValue(boolCol, true); bv != int64(1) {
		t.Fatalf("bool true -> int64(1), got %#v", bv)
	}
	if bv, _ := BindValue(boolCol, false); bv != int64(0) {
		t.Fatalf("bool false -> int64(0), got %#v", bv)
	}
	if bv, _ := BindValue(boolCol, int64(2)); bv != int64(1) {
		t.Fatalf("int64(2) bool -> int64(1), got %#v", bv)
	}

	blobCol := ColumnSpec{Name: "content", Kind: KindBlobText}
	blobB, err := BindValue(blobCol, "中文🚀\x00end")
	if err != nil {
		t.Fatalf("BindValue blobText err: %v", err)
	}
	blobSlice, ok := blobB.([]byte)
	if !ok || !bytes.Equal(blobSlice, []byte("中文🚀\x00end")) {
		t.Fatalf("BindValue blobText must return []byte UTF-8 bytes, got %T %#v", blobB, blobB)
	}
	if emptyB, err := BindValue(blobCol, ""); err != nil {
		t.Fatal(err)
	} else if ebSlice, ok := emptyB.([]byte); !ok || ebSlice == nil || len(ebSlice) != 0 {
		t.Fatalf("empty blobText must bind non-nil empty []byte, got %#v", emptyB)
	}

	txtCol := ColumnSpec{Name: "comment", Kind: KindText}
	if bv, _ := BindValue(txtCol, "你好"); bv != "你好" {
		t.Fatalf("text bind: %#v", bv)
	}

	realCol := ColumnSpec{Name: "geo_longitude", Kind: KindInt, SQLType: "REAL"}
	if bv, _ := BindValue(realCol, "116.25"); bv != float64(116.25) {
		t.Fatalf("REAL bind from string must produce float64, got %#v", bv)
	}
	intCol := ColumnSpec{Name: "amount", Kind: KindInt}
	if bv, _ := BindValue(intCol, "1234567890123"); bv != int64(1234567890123) {
		t.Fatalf("int bind from string must produce int64, got %#v", bv)
	}
	if _, err := BindValue(intCol, 12.5); err == nil {
		t.Fatal("non-integer float64 on integer column must error in BindValue")
	}

	// BindValues returns nil on invalid row; BindValuesE returns error.
	spec := TableByName(TableAccount)
	badRow := RowData{"account_id": "bad"}
	if bv := BindValues(spec, badRow); bv != nil {
		t.Fatalf("BindValues on invalid row must return nil, got %#v", bv)
	}
	if _, err := BindValuesE(spec, badRow); err == nil {
		t.Fatal("BindValuesE on invalid row must return error")
	}
}

// TestCanonicalGoldenMatchesA01 verifies byte-identical output and SHA-256 against TS A01 golden.
func TestCanonicalGoldenMatchesA01(t *testing.T) {
	// 1) Construct GOLDEN_INPUT directly as Go map (same fields as A01 GOLDEN_INPUT).
	goldenInput := map[string]any{
		"zeta": "last",
		"alpha": map[string]any{
			"z": []any{3, 2, 1, nil, true, false},
			"a": "中文测试 🚀🎉 <tag> & \"quotes\"",
			"m": -42,
		},
		"list":     []any{"b", "a", map[string]any{"k2": 2, "k1": 1}},
		"negative": -123456789,
		"zero":     0,
		"flags":    []any{true, false},
		"<html>":   "a<b && c>d",
		"nothing":  nil,
	}

	out, err := CanonicalJSON(goldenInput)
	if err != nil {
		t.Fatalf("CanonicalJSON golden: %v", err)
	}
	if string(out) != p04GoldenCanonicalJSON {
		t.Fatalf("canonical JSON mismatch:\n got %s\nwant %s", string(out), p04GoldenCanonicalJSON)
	}
	internalOut, err := canonicalJSON(goldenInput)
	if err != nil || !bytes.Equal(internalOut, out) {
		t.Fatalf("unexported canonicalJSON must match CanonicalJSON: %v", err)
	}
	if got := SHA256HexBytes(out); got != p04GoldenCanonicalSHA256 {
		t.Fatalf("SHA256HexBytes mismatch: got %s want %s", got, p04GoldenCanonicalSHA256)
	}
	if got := SHA256HexString(string(out)); got != p04GoldenCanonicalSHA256 {
		t.Fatalf("SHA256HexString mismatch: got %s want %s", got, p04GoldenCanonicalSHA256)
	}
	if got := SHA256HexString(p04GoldenCanonicalJSON); got != p04GoldenCanonicalSHA256 {
		t.Fatalf("golden constant SHA256 mismatch: got %s want %s", got, p04GoldenCanonicalSHA256)
	}
	if strings.Contains(string(out), ": ") || strings.Contains(string(out), ", ") {
		t.Fatalf("canonical JSON must not contain structural ': ' or ', ': %s", string(out))
	}
	if !strings.Contains(string(out), "中文测试 🚀🎉") || !strings.Contains(string(out), "a<b && c>d") {
		t.Fatalf("canonical JSON must not escape Chinese/emoji or <>&: %s", string(out))
	}

	// 2) Parse GOLDEN_CANONICAL_JSON via encoding/json (float64 numbers) and re-canonicalize.
	var parsedAny any
	if err := json.Unmarshal([]byte(p04GoldenCanonicalJSON), &parsedAny); err != nil {
		t.Fatalf("unmarshal golden: %v", err)
	}
	if got := p04MustCanonical(t, parsedAny); got != p04GoldenCanonicalJSON {
		t.Fatalf("re-canonicalizing parsed golden differs:\n got %s\nwant %s", got, p04GoldenCanonicalJSON)
	}

	// 3) Parse raw JSON with deliberately unsorted keys at every depth.
	rawUnsorted := `{
	  "zeta": "last",
	  "<html>": "a<b && c>d",
	  "list": ["b", "a", {"k2": 2, "k1": 1}],
	  "alpha": {"z": [3, 2, 1, null, true, false], "m": -42, "a": "中文测试 🚀🎉 <tag> & \"quotes\""},
	  "negative": -123456789,
	  "flags": [true, false],
	  "zero": 0,
	  "nothing": null
	}`
	var rawParsed any
	dec := json.NewDecoder(strings.NewReader(rawUnsorted))
	dec.UseNumber() // also exercise json.Number path
	if err := dec.Decode(&rawParsed); err != nil {
		t.Fatalf("decode unsorted raw JSON: %v", err)
	}
	if got := p04MustCanonical(t, rawParsed); got != p04GoldenCanonicalJSON {
		t.Fatalf("canonicalizing unsorted raw JSON differs:\n got %s\nwant %s", got, p04GoldenCanonicalJSON)
	}

	// Also RowHash on RowData with nil and string keys.
	row := RowData{"transaction_id": "9007199254740993", "deleted": false, "comment": nil}
	rowBytes, err := CanonicalJSON(row)
	if err != nil {
		t.Fatal(err)
	}
	if RowHash(row) != SHA256HexBytes(rowBytes) || RowHash(row) != SHA256HexString(string(rowBytes)) {
		t.Fatal("RowHash must equal sha256 hex of CanonicalJSON(row)")
	}
}

// TestCanonicalEscapingNumbersAndErrors covers JS string escaping, float formatting, rejection & cycles.
func TestCanonicalEscapingNumbersAndErrors(t *testing.T) {
	cases := []struct {
		in   any
		want string
	}{
		{"\b\f\n\r\t\x00\x01\x0b\x1f", `"\b\f\n\r\t\u0000\u0001\u000b\u001f"`},
		{"\"\\/", `"\"\\/"`},
		{float64(100), `100`},
		{float64(12.5), `12.5`},
		{float64(-12.5), `-12.5`},
		{float64(12.34), `12.34`},
		{math.Copysign(0, -1), `0`},
		{float64(9007199254740991), `9007199254740991`},
		{int64(9007199254740993), `9007199254740993`},
		{int64(-9007199254740993), `-9007199254740993`},
		{uint64(18446744073709551615), `18446744073709551615`},
		{1e21, `1e+21`},
		{1e-7, `1e-7`},
		{1e-6, `0.000001`},
		{1e20, `100000000000000000000`},
		{true, `true`},
		{false, `false`},
		{nil, `null`},
		{map[string]any{}, `{}`},
		{[]any{}, `[]`},
		{map[string]any{"b": nil, "a": int64(1)}, `{"a":1,"b":null}`},
		{map[string]any{"2": "b", "10": "a", "1": "c"}, `{"1":"c","10":"a","2":"b"}`},
		{map[string]any{"z": 1, "a": map[string]any{"z": int64(2), "y": []any{map[string]any{"b": 2, "a": 1}}}}, `{"a":{"y":[{"a":1,"b":2}],"z":2},"z":1}`},
		{map[string]any{"raw": json.RawMessage(`{"z":2,"a":1}`)}, `{"raw":{"a":1,"z":2}}`},
		{"中文😀<>&", `"中文😀<>&"`},
		{"<>&\u2028\u2029中文🚀", "\"<>&\u2028\u2029中文🚀\""}, // expected has LITERAL U+2028 and U+2029 runes
	}
	for i, tc := range cases {
		got := p04MustCanonical(t, tc.in)
		if got != tc.want {
			t.Errorf("case %d (%#v):\n got %s\nwant %s", i, tc.in, got, tc.want)
		}
	}

	// Explicit U+2028/U+2029 / <>& non-escaping guard.
	sOut := p04MustCanonical(t, "<>&\u2028\u2029")
	for _, bad := range []string{`\u2028`, `\u2029`, `\u003c`, `\u003e`, `\u0026`, `\u202`} {
		if strings.Contains(sOut, bad) {
			t.Errorf("CanonicalJSON must not emit escape %s: %q", bad, sOut)
		}
	}

	// Error cases (must return error, never panic, never output NaN/Infinity).
	badValues := []any{
		math.NaN(),
		math.Inf(1),
		math.Inf(-1),
		map[string]any{"nested": math.NaN()},
		[]any{math.Inf(-1)},
		make(chan int),
		func() {},
		complex(1, 2),
		json.RawMessage(`{"broken":`),
		json.RawMessage(`{"a":1} {"b":2}`),
	}
	for _, bad := range badValues {
		out, err := CanonicalJSON(bad)
		if err == nil {
			t.Errorf("CanonicalJSON(%T) expected error, got %s", bad, string(out))
		}
	}

	// Circular map reference (map[string]any and typed map alias).
	cyc := map[string]any{"a": 1}
	cyc["self"] = cyc
	if _, err := CanonicalJSON(cyc); err == nil {
		t.Error("circular map must return error")
	}
	type aliasMap map[string]any
	am := aliasMap{"x": 1}
	am["self"] = am
	if _, err := CanonicalJSON(am); err == nil {
		t.Error("circular typed map must return error")
	}
	// Cross-type self-reference through alias of the SAME map must also be caught immediately.
	m2 := map[string]any{}
	m2["self"] = aliasMap(m2)
	if _, err := CanonicalJSON(m2); err == nil {
		t.Error("cross-type alias cycle must return error")
	}

	// Circular slice reference.
	s := make([]any, 1)
	s[0] = s
	if _, err := CanonicalJSON(s); err == nil {
		t.Error("circular slice must return error")
	}

	// Shared (non-circular) reference used twice is allowed and deterministic.
	shared := map[string]any{"k": 1}
	if got := p04MustCanonical(t, map[string]any{"x": shared, "y": shared}); got != `{"x":{"k":1},"y":{"k":1}}` {
		t.Errorf("shared non-circular map reference should serialize twice: %s", got)
	}
}

func TestDiffSoftDeleteHardDeleteOrderingAndHashDelta(t *testing.T) {
	txRow := func(id, amount int64, deleted bool) RowData {
		return RowData{
			"transaction_id":    strconv.FormatInt(id, 10),
			"uid":               "42",
			"deleted":           deleted,
			"amount":            amount,
			"updated_unix_time": int64(1700000000),
		}
	}
	acctRow := func(id int64, bal int64) RowData {
		return RowData{"account_id": strconv.FormatInt(id, 10), "balance": bal, "deleted": false}
	}
	userRow := RowData{"uid": "7", "username": "bob"}

	snapPrev := Snapshot{
		TableTransaction: {
			"2":  txRow(2, 200, false),
			"10": txRow(10, 1000, false),
			"1":  txRow(1, 100, false),
		},
		TableAccount: {
			"5": acctRow(5, 5000),
			"3": acctRow(3, 3000),
		},
		TableUser: {
			"7": userRow,
		},
	}
	prevHashes := HashesFromSnapshot(snapPrev)
	if len(prevHashes) != 6 {
		t.Fatalf("HashesFromSnapshot expected 6 keys, got %d", len(prevHashes))
	}
	if _, ok := prevHashes["transaction\x001"]; !ok {
		t.Fatal("HashesFromSnapshot keys must use RowKey (table + NUL + recordID)")
	}
	prevHashesCopy := make(map[string]string, len(prevHashes))
	for k, v := range prevHashes {
		prevHashesCopy[k] = v
	}

	snapNow := Snapshot{
		TableTransaction: {
			// Row "1": ONLY deleted flipped false -> true, updated_unix_time unchanged.
			"1": txRow(1, 100, true),
			// Row "2": unchanged.
			"2": txRow(2, 200, false),
			// Row "10": amount changed.
			"10": txRow(10, 2500, false),
			// Note: snapPrev had no other transaction rows.
		},
		TableAccount: {
			// Account "5" unchanged; "3" vanished -> delete; "4" new -> upsert.
			"5": acctRow(5, 5000),
			"4": acctRow(4, 4000),
		},
		TableUser: {
			"7": userRow, // unchanged
		},
	}

	diffs := Diff(prevHashes, snapNow)

	// Expected 4 diffs, sorted lexically by (Table, RecordID):
	// account "3" (delete), account "4" (upsert), transaction "1" (upsert), transaction "10" (upsert).
	// ("2" tx unchanged, "5" acct unchanged, "7" user unchanged.)
	wantOrder := [][2]string{
		{TableAccount, "3"},
		{TableAccount, "4"},
		{TableTransaction, "1"},
		{TableTransaction, "10"},
	}
	if len(diffs) != len(wantOrder) {
		t.Fatalf("Diff returned %d rows, want %d: %+v", len(diffs), len(wantOrder), diffs)
	}
	for i, w := range wantOrder {
		if diffs[i].Table != w[0] || diffs[i].RecordID != w[1] {
			t.Fatalf("diff order mismatch at %d: got (%s,%s) want (%s,%s)", i, diffs[i].Table, diffs[i].RecordID, w[0], w[1])
		}
	}

	// Detailed assertions per row.
	byKey := map[string]DiffRow{}
	for _, d := range diffs {
		byKey[RowKey(d.Table, d.RecordID)] = d
	}

	if OpUpsert != "upsert" || OpDelete != "delete" {
		t.Fatalf("Op constants must be 'upsert'/'delete', got %q/%q", OpUpsert, OpDelete)
	}

	softDel := byKey[RowKey(TableTransaction, "1")]
	if softDel.Op != OpUpsert {
		t.Fatalf("soft-deleted flip must be upsert, got %q", softDel.Op)
	}
	if softDel.Data == nil || softDel.Data["deleted"] != true {
		t.Fatalf("soft-delete upsert must carry data.deleted == true, got %#v", softDel.Data)
	}
	if softDel.Data["updated_unix_time"] != int64(1700000000) {
		t.Fatalf("updated_unix_time must be unchanged, got %#v", softDel.Data["updated_unix_time"])
	}
	if softDel.Hash == "" || softDel.Hash != RowHash(softDel.Data) || softDel.Hash == prevHashes[RowKey(TableTransaction, "1")] {
		t.Fatalf("soft-delete upsert hash wrong: %q", softDel.Hash)
	}

	hardDel := byKey[RowKey(TableAccount, "3")]
	if hardDel.Op != OpDelete {
		t.Fatalf("vanished row must be delete, got %q", hardDel.Op)
	}
	if hardDel.Data != nil || hardDel.Hash != "" {
		t.Fatalf("delete DiffRow must have Data=nil and Hash=\"\", got Data=%#v Hash=%q", hardDel.Data, hardDel.Hash)
	}

	if d := byKey[RowKey(TableAccount, "4")]; d.Op != OpUpsert || d.Data == nil || d.Hash != RowHash(d.Data) {
		t.Fatalf("new account row must be upsert with hash, got %+v", d)
	}
	if _, exists := byKey[RowKey(TableTransaction, "2")]; exists {
		t.Fatal("unchanged transaction row 2 must not appear in Diff")
	}
	if _, exists := byKey[RowKey(TableUser, "7")]; exists {
		t.Fatal("unchanged user row must not appear in Diff")
	}

	// Deterministic across repeated calls and different map insertion orders.
	for i := 0; i < 10; i++ {
		shuffledPrev := make(map[string]string, len(prevHashes))
		keys := make([]string, 0, len(prevHashes))
		for k := range prevHashes {
			keys = append(keys, k)
		}
		// Reverse insertion order.
		for j := len(keys) - 1; j >= 0; j-- {
			shuffledPrev[keys[j]] = prevHashes[keys[j]]
		}
		again := Diff(shuffledPrev, snapNow)
		if !reflect.DeepEqual(again, diffs) {
			t.Fatalf("Diff is not deterministic on run %d:\n%v\nvs\n%v", i, again, diffs)
		}
	}

	// Purity: inputs unmodified.
	if !reflect.DeepEqual(prevHashes, prevHashesCopy) {
		t.Fatal("Diff mutated prevHashes")
	}
	if snapPrev[TableTransaction]["1"]["deleted"] != false {
		t.Fatal("Diff mutated snapPrev row")
	}

	// Empty diffs cases.
	if empty := Diff(prevHashes, snapPrev); empty == nil || len(empty) != 0 {
		t.Fatalf("identical snapshot must yield non-nil empty slice, got %#v", empty)
	}
	if empty := Diff(nil, nil); empty == nil || len(empty) != 0 {
		t.Fatalf("Diff(nil,nil) must yield non-nil empty slice, got %#v", empty)
	}
	// snapNow total rows = 6 (3 tx + 2 account + 1 user).
	if allUpsert := Diff(nil, snapNow); len(allUpsert) != 6 {
		t.Fatalf("Diff(nil, snapNow) expected 6 upserts, got %d", len(allUpsert))
	} else {
		for _, r := range allUpsert {
			if r.Op != OpUpsert || r.Hash == "" || r.Data == nil {
				t.Fatalf("Diff(nil, snapNow) row must be non-empty upsert: %+v", r)
			}
		}
	}

	// HashDelta extraction checks.
	deltas := HashDeltasFromDiff(diffs)
	if deltas == nil || len(deltas) != len(diffs) {
		t.Fatalf("HashDeltasFromDiff length mismatch: %d vs %d", len(deltas), len(diffs))
	}
	for i, d := range diffs {
		hd := d.HashDelta()
		if hd != deltas[i] {
			t.Fatalf("d.HashDelta() differs from HashDeltasFromDiff at %d", i)
		}
		if hd.Table != d.Table || hd.RecordID != d.RecordID {
			t.Fatalf("HashDelta identity mismatch: %+v vs %+v", hd, d)
		}
		if d.Op == OpUpsert && (hd.Hash == "" || hd.Hash != d.Hash) {
			t.Fatalf("upsert HashDelta must carry row hash: %+v", hd)
		}
		if d.Op == OpDelete && hd.Hash != "" {
			t.Fatalf("delete HashDelta must have Hash == \"\": %+v", hd)
		}
	}

	// DiffHashes(prevHashes, diffs) on Diff output equals HashDeltasFromDiff(diffs).
	if viaPrev := DiffHashes(prevHashes, diffs); !reflect.DeepEqual(viaPrev, deltas) {
		t.Fatalf("DiffHashes(prev, diffs) must equal HashDeltasFromDiff(diffs) on Diff output:\n%+v\nvs\n%+v", viaPrev, deltas)
	}
	// Applying deltas (Hash == "" -> delete key, else set) to prevHashes yields HashesFromSnapshot(snapNow).
	applied := make(map[string]string, len(prevHashes))
	for k, v := range prevHashes {
		applied[k] = v
	}
	for _, hd := range deltas {
		k := RowKey(hd.Table, hd.RecordID)
		if hd.Hash == "" {
			delete(applied, k)
		} else {
			applied[k] = hd.Hash
		}
	}
	if !reflect.DeepEqual(applied, HashesFromSnapshot(snapNow)) {
		t.Fatalf("applying hash deltas to prevHashes must equal HashesFromSnapshot(snapNow):\n got %v\nwant %v", applied, HashesFromSnapshot(snapNow))
	}

	// DiffRow{Op: upsert, Data: row} with empty Hash still computes hash via HashDelta().
	dFallback := DiffRow{Table: TableUser, RecordID: "9", Op: OpUpsert, Data: RowData{"uid": "9"}}.HashDelta()
	if dFallback.Hash != RowHash(RowData{"uid": "9"}) {
		t.Fatalf("HashDelta fallback compute from Data failed: %+v", dFallback)
	}
}
