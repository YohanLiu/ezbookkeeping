package snapshot

import (
	"strings"
)

// Column kinds shared with src/offline/db/columns.ts (ColumnKind, task §2.2).
const (
	KindID       = "id"       // integer PK/FK IDs -> JSON decimal string, SQLite INTEGER
	KindInt      = "int"      // integer/non-ID numeric columns (and REAL geo columns) -> JSON number
	KindBool     = "bool"     // booleans -> JSON boolean, SQLite INTEGER 0/1
	KindText     = "text"     // UTF-8 text -> JSON string (or null when SQL NULL)
	KindBlobText = "blobText" // UTF-8 text stored in BLOB columns -> JSON string (or null), SQLite BLOB
)

// Logical mirror table names. These strings are used identically as:
//   - logical keys of Snapshot / bootstrap envelope `tables` map,
//   - `table` field of changes rows,
//   - local mirror SQLite table names on the phone (src/offline/db/columns.ts MIRROR_TABLE_NAMES).
//
// Source structs in pkg/models (XORM default names.SnakeMapper — no TableName() overrides
// and no SetTableMapper calls exist anywhere in pkg/):
//   - TableAccount:                pkg/models/account.go Account
//   - TableTransactionCategory:    pkg/models/transaction_category.go TransactionCategory
//   - TableTransactionTag:         pkg/models/transaction_tag.go TransactionTag -> `transaction_tag` (NOT transaction_tags!)
//   - TableTransactionTagGroup:    pkg/models/transaction_tag_group.go TransactionTagGroup
//   - TableTransactionTemplate:    pkg/models/transaction_template.go TransactionTemplate
//   - TableTransaction:            pkg/models/transaction.go Transaction
//   - TableTransactionTagIndex:    pkg/models/transaction_tag_index.go TransactionTagIndex
//   - TableTransactionNotes:       pkg/models/transaction_notes.go TransactionNotes
//   - TableTransactionPictureInfo: pkg/models/transaction_picture_info.go TransactionPictureInfo
//   - TableUser:                   pkg/models/user.go User (strict 28-column non-sensitive whitelist)
const (
	TableAccount                = "account"
	TableTransactionCategory    = "transaction_category"
	TableTransactionTag         = "transaction_tag"
	TableTransactionTagGroup    = "transaction_tag_group"
	TableTransactionTemplate    = "transaction_template"
	TableTransaction            = "transaction"
	TableTransactionTagIndex    = "transaction_tag_index"
	TableTransactionNotes       = "transaction_notes"
	TableTransactionPictureInfo = "transaction_picture_info"
	TableUser                   = "user"
)

// Physical table names in production ezbookkeeping.db.
//
// Verified from code in pkg/ (never by opening docker-data/):
//   - pkg/datastore/datastore_container.go and database.go create xorm.NewEngineGroup and run Sync2(beans...)
//     without SetTableMapper — XORM's default names.NewSnakeMapper() converts CamelCase struct names to
//     snake_case WITHOUT pluralizing.
//   - None of the 10 model structs defines a TableName() string method (grep `TableName(` across pkg/ is empty),
//     and all queries pass model structs (e.g. &models.Transaction{}) to sessions.
//   - Therefore physical table names in production SQLite are the snake_case struct names below, which happen
//     to be IDENTICAL to the 10 logical mirror names (in particular physical `transaction_tag` is singular,
//     and `transaction` / `user` are plain un-pluralized names requiring double-quoting in SQL).
const (
	PhysicalTableAccount                = "account"
	PhysicalTableTransactionCategory    = "transaction_category"
	PhysicalTableTransactionTag         = "transaction_tag"
	PhysicalTableTransactionTagGroup    = "transaction_tag_group"
	PhysicalTableTransactionTemplate    = "transaction_template"
	PhysicalTableTransaction            = "transaction"
	PhysicalTableTransactionTagIndex    = "transaction_tag_index"
	PhysicalTableTransactionNotes       = "transaction_notes"
	PhysicalTableTransactionPictureInfo = "transaction_picture_info"
	PhysicalTableUser                   = "user"
)

// TableNames is the ordered list of the 10 logical mirror table keys, in the exact order of
// src/offline/db/columns.ts MIRROR_TABLE_NAMES.
var TableNames = []string{
	TableAccount,
	TableTransactionCategory,
	TableTransactionTag,
	TableTransactionTagGroup,
	TableTransactionTemplate,
	TableTransaction,
	TableTransactionTagIndex,
	TableTransactionNotes,
	TableTransactionPictureInfo,
	TableUser,
}

// UserWhitelistColumns is the exact 28-column non-sensitive `user` whitelist from
// src/offline/db/columns.ts USER_WHITELIST_COLUMNS (same names and same order).
// `password`, `salt` and `last_login_unix_time` are NEVER part of this list.
var UserWhitelistColumns = []string{
	"uid",
	"username",
	"email",
	"nickname",
	"custom_avatar_type",
	"default_account_id",
	"use_last_reconciled_time",
	"transaction_edit_scope",
	"language",
	"default_currency",
	"first_day_of_week",
	"fiscal_year_start",
	"calendar_display_type",
	"date_display_type",
	"long_date_format",
	"short_date_format",
	"long_time_format",
	"short_time_format",
	"fiscal_year_format",
	"currency_display_type",
	"numeral_system",
	"decimal_separator",
	"digit_grouping_symbol",
	"digit_grouping",
	"coordinate_display_type",
	"expense_amount_color",
	"income_amount_color",
	"email_verified",
}

// UserNonWhitelistedModelColumns lists the remaining pkg/models/user.go User struct columns that exist
// in the physical production `user` table but are deliberately EXCLUDED from the mirror/whitelist.
// Exposed ONLY for schema-probe bookkeeping (e.g. C06 ProbeSchema can subtract these when computing
// unknownNewCols so known non-whitelisted columns do not produce false "unknown column" warnings).
// NEVER include these in SELECT projections, snapshots, hashes or RowData.
var UserNonWhitelistedModelColumns = []string{
	"password",
	"salt",
	"feature_restriction",
	"disabled",
	"deleted",
	"created_unix_time",
	"updated_unix_time",
	"deleted_unix_time",
	"last_login_unix_time",
}

// ColumnSpec describes one mirrored column.
type ColumnSpec struct {
	Name    string // snake_case column name matching pkg/models xorm column name
	Kind    string // KindID | KindInt | KindBool | KindText | KindBlobText
	NotNull bool   // matches A02 columns.ts notNull (note: nullable integer PK columns still hold PK via PKCol)
	SQLType string // optional SQLite type override for DDL/typing, e.g. "REAL" for geo_longitude/geo_latitude
}

// TableSpec describes one mirror table.
//
//   - Name: logical mirror key (bootstrap tables map key, changes `table`, local SQLite table name).
//   - PhysicalName: physical table name in production ezbookkeeping.db (equals Name for all 10 tables;
//     kept explicit so C06 reader.go / ProbeSchema can always query the correct physical table).
//   - PKCol: primary key column name (kind is always KindID).
//   - Columns: ordered mirror column metadata — identical to A02 MIRROR_TABLE_MAP[name].columns
//     (for `user` this is the 28 whitelist columns so TS local mirror and Go snapshot tables match exactly).
//   - SelectCols: columns to SELECT from production SQLite (whitelist only for `user`; all Columns names
//     in order for the other 9 tables). RowData produced by ScanRow/ValuesToRowData contains exactly these keys.
//   - CriticalCols: §12 critical columns that must exist in the physical table or sync halts (subset of Columns).
type TableSpec struct {
	Name         string
	PhysicalName string
	PKCol        string
	Columns      []ColumnSpec
	SelectCols   []string
	CriticalCols []string
}

// EffectivePhysicalName returns PhysicalName, or Name when PhysicalName is empty (for hand-built specs in tests).
func (s TableSpec) EffectivePhysicalName() string {
	if s.PhysicalName != "" {
		return s.PhysicalName
	}
	return s.Name
}

// EffectiveSelectCols returns SelectCols, or all Columns names when SelectCols is empty.
func (s TableSpec) EffectiveSelectCols() []string {
	if len(s.SelectCols) > 0 {
		return s.SelectCols
	}
	out := make([]string, len(s.Columns))
	for i, c := range s.Columns {
		out[i] = c.Name
	}
	return out
}

func specPKCol(name string) ColumnSpec {
	return ColumnSpec{Name: name, Kind: KindID, NotNull: true}
}

func specCol(name, kind string, notNull bool) ColumnSpec {
	return ColumnSpec{Name: name, Kind: kind, NotNull: notNull}
}

func specRealCol(name string) ColumnSpec {
	// A02 columns.ts: geo_longitude / geo_latitude are kind='int' with sqlType='REAL' (float64 in RowData).
	return ColumnSpec{Name: name, Kind: KindInt, NotNull: false, SQLType: "REAL"}
}

func specSelectNames(cols []ColumnSpec) []string {
	out := make([]string, len(cols))
	for i, c := range cols {
		out[i] = c.Name
	}
	return out
}

var (
	accountColumns = []ColumnSpec{
		specPKCol("account_id"),
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specCol("category", KindInt, true),
		specCol("type", KindInt, true),
		specCol("parent_account_id", KindID, true),
		specCol("name", KindText, true),
		specCol("display_order", KindInt, true),
		specCol("icon", KindInt, true),
		specCol("icon_type", KindInt, false),
		specCol("color", KindText, true),
		specCol("currency", KindText, true),
		specCol("balance", KindInt, true),
		specCol("comment", KindText, true),
		specCol("extend", KindBlobText, false), // Account.Extend *AccountExtend `xorm:"BLOB"`
		specCol("hidden", KindBool, true),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionCategoryColumns = []ColumnSpec{
		specPKCol("category_id"),
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specCol("type", KindInt, true),
		specCol("parent_category_id", KindID, true),
		specCol("name", KindText, true),
		specCol("display_order", KindInt, true),
		specCol("icon", KindInt, true),
		specCol("icon_type", KindInt, false),
		specCol("color", KindText, true),
		specCol("hidden", KindBool, true),
		specCol("comment", KindText, true),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionTagColumns = []ColumnSpec{
		specPKCol("tag_id"),
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specCol("tag_group_id", KindID, true), // FK column is tag_group_id (not group_id)
		specCol("name", KindText, true),
		specCol("display_order", KindInt, true),
		specCol("hidden", KindBool, true),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionTagGroupColumns = []ColumnSpec{
		specPKCol("tag_group_id"),
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specCol("name", KindText, true),
		specCol("display_order", KindInt, true),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionTemplateColumns = []ColumnSpec{
		specPKCol("template_id"),
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specCol("template_type", KindInt, true),
		specCol("name", KindText, true),
		specCol("type", KindInt, true),
		specCol("category_id", KindID, true),
		specCol("account_id", KindID, true),
		specCol("scheduled_frequency_type", KindInt, false),
		specCol("scheduled_frequency", KindText, false),
		specCol("scheduled_start_time", KindInt, false),
		specCol("scheduled_end_time", KindInt, false),
		specCol("scheduled_at", KindInt, false),
		specCol("scheduled_timezone_name", KindText, false),
		specCol("scheduled_timezone_utc_offset", KindInt, false),
		specCol("tag_ids", KindText, true), // comma-separated VARCHAR(255), NOT tag_index
		specCol("amount", KindInt, true),
		specCol("related_account_id", KindID, true),
		specCol("related_account_amount", KindInt, true),
		specCol("hide_amount", KindBool, true),
		specCol("comment", KindText, true),
		specCol("display_order", KindInt, true),
		specCol("hidden", KindBool, true),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionColumns = []ColumnSpec{
		specPKCol("transaction_id"), // PK is ONLY transaction_id (never UNIQUE(uid, transaction_time))
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specCol("type", KindInt, true),
		specCol("category_id", KindID, true),
		specCol("account_id", KindID, true),
		specCol("transaction_time", KindInt, true),
		specCol("timezone_utc_offset", KindInt, true),
		specCol("amount", KindInt, true),
		specCol("related_id", KindID, true),
		specCol("related_account_id", KindID, true),
		specCol("related_account_amount", KindInt, true),
		specCol("hide_amount", KindBool, true),
		specCol("comment", KindText, true),
		specRealCol("geo_longitude"), // float64 `xorm:"..."` REAL
		specRealCol("geo_latitude"),  // float64 REAL
		specCol("created_ip", KindText, false),
		specCol("scheduled_created", KindBool, false),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionTagIndexColumns = []ColumnSpec{
		specPKCol("tag_index_id"),
		specCol("uid", KindID, false),
		specCol("deleted", KindBool, true),
		specCol("transaction_time", KindInt, true),
		specCol("tag_id", KindID, false),
		specCol("transaction_id", KindID, false),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionNotesColumns = []ColumnSpec{
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specPKCol("transaction_id"),             // PK is transaction_id (3rd column in struct order)
		specCol("content", KindBlobText, false), // Content []byte `xorm:"MEDIUMBLOB"`
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	transactionPictureInfoColumns = []ColumnSpec{
		specCol("uid", KindID, true),
		specCol("deleted", KindBool, true),
		specCol("transaction_id", KindID, true),
		specPKCol("picture_id"), // PK is picture_id (NOT transaction_id)
		specCol("picture_extension", KindText, true),
		specCol("created_ip", KindText, false),
		specCol("created_unix_time", KindInt, false),
		specCol("updated_unix_time", KindInt, false),
		specCol("deleted_unix_time", KindInt, false),
	}

	userColumns = []ColumnSpec{
		specPKCol("uid"),
		specCol("username", KindText, true),
		specCol("email", KindText, true),
		specCol("nickname", KindText, true),
		specCol("custom_avatar_type", KindText, false),
		specCol("default_account_id", KindID, false),
		specCol("use_last_reconciled_time", KindBool, false),
		specCol("transaction_edit_scope", KindInt, true),
		specCol("language", KindText, false),
		specCol("default_currency", KindText, true),
		specCol("first_day_of_week", KindInt, true),
		specCol("fiscal_year_start", KindInt, false),
		specCol("calendar_display_type", KindInt, false),
		specCol("date_display_type", KindInt, false),
		specCol("long_date_format", KindInt, false),
		specCol("short_date_format", KindInt, false),
		specCol("long_time_format", KindInt, false),
		specCol("short_time_format", KindInt, false),
		specCol("fiscal_year_format", KindInt, false),
		specCol("currency_display_type", KindInt, false),
		specCol("numeral_system", KindInt, false),
		specCol("decimal_separator", KindInt, false),
		specCol("digit_grouping_symbol", KindInt, false),
		specCol("digit_grouping", KindInt, false),
		specCol("coordinate_display_type", KindInt, false),
		specCol("expense_amount_color", KindInt, false),
		specCol("income_amount_color", KindInt, false),
		specCol("email_verified", KindBool, true),
	}
)

func specMakeTable(name, physicalName, pkCol string, cols []ColumnSpec, selectCols, criticalCols []string) TableSpec {
	if len(selectCols) == 0 {
		selectCols = specSelectNames(cols)
	}
	return TableSpec{
		Name:         name,
		PhysicalName: physicalName,
		PKCol:        pkCol,
		Columns:      cols,
		SelectCols:   selectCols,
		CriticalCols: criticalCols,
	}
}

// TableSpecs maps logical mirror table name -> TableSpec (all 10 tables).
// Prefer GetTableSpec / TableByName / AllTableSpecs, which return defensive copies so callers
// cannot mutate shared metadata slices.
var TableSpecs = map[string]TableSpec{
	TableAccount: specMakeTable(
		TableAccount, PhysicalTableAccount, "account_id", accountColumns, nil,
		[]string{"account_id", "uid", "deleted", "parent_account_id", "type", "balance"},
	),
	TableTransactionCategory: specMakeTable(
		TableTransactionCategory, PhysicalTableTransactionCategory, "category_id", transactionCategoryColumns, nil,
		[]string{"category_id", "uid", "deleted", "type", "parent_category_id"},
	),
	TableTransactionTag: specMakeTable(
		TableTransactionTag, PhysicalTableTransactionTag, "tag_id", transactionTagColumns, nil,
		[]string{"tag_id", "uid", "deleted", "tag_group_id"},
	),
	TableTransactionTagGroup: specMakeTable(
		TableTransactionTagGroup, PhysicalTableTransactionTagGroup, "tag_group_id", transactionTagGroupColumns, nil,
		[]string{"tag_group_id", "uid", "deleted"},
	),
	TableTransactionTemplate: specMakeTable(
		TableTransactionTemplate, PhysicalTableTransactionTemplate, "template_id", transactionTemplateColumns, nil,
		[]string{"template_id", "uid", "deleted", "template_type", "type", "amount"},
	),
	TableTransaction: specMakeTable(
		TableTransaction, PhysicalTableTransaction, "transaction_id", transactionColumns, nil,
		[]string{"transaction_id", "uid", "deleted", "type", "account_id", "transaction_time", "amount", "related_id", "related_account_id", "related_account_amount"},
	),
	TableTransactionTagIndex: specMakeTable(
		TableTransactionTagIndex, PhysicalTableTransactionTagIndex, "tag_index_id", transactionTagIndexColumns, nil,
		[]string{"tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id"},
	),
	TableTransactionNotes: specMakeTable(
		TableTransactionNotes, PhysicalTableTransactionNotes, "transaction_id", transactionNotesColumns, nil,
		[]string{"transaction_id", "uid", "deleted", "content"},
	),
	TableTransactionPictureInfo: specMakeTable(
		TableTransactionPictureInfo, PhysicalTableTransactionPictureInfo, "picture_id", transactionPictureInfoColumns, nil,
		[]string{"picture_id", "uid", "deleted", "transaction_id"},
	),
	TableUser: specMakeTable(
		TableUser, PhysicalTableUser, "uid", userColumns, append([]string(nil), UserWhitelistColumns...),
		[]string{"uid", "username"},
	),
}

func cloneTableSpec(s TableSpec) TableSpec {
	out := s
	out.Columns = append([]ColumnSpec(nil), s.Columns...)
	out.SelectCols = append([]string(nil), s.SelectCols...)
	out.CriticalCols = append([]string(nil), s.CriticalCols...)
	return out
}

// GetTableSpec returns the TableSpec for a logical mirror table name and whether it exists.
func GetTableSpec(name string) (TableSpec, bool) {
	s, ok := TableSpecs[name]
	if !ok {
		return TableSpec{}, false
	}
	return cloneTableSpec(s), true
}

// TableByName returns the TableSpec for a logical mirror table name, or the zero TableSpec{}
// (Name == "") when name is not one of the 10 mirror tables. Use GetTableSpec when lookup failure matters.
func TableByName(name string) TableSpec {
	s, _ := GetTableSpec(name)
	return s
}

// AllTableSpecs returns all 10 TableSpecs in TableNames order (defensive copies).
func AllTableSpecs() []TableSpec {
	out := make([]TableSpec, 0, len(TableNames))
	for _, name := range TableNames {
		if s, ok := TableSpecs[name]; ok {
			out = append(out, cloneTableSpec(s))
		}
	}
	return out
}

// RowKey builds the canonical row identity key `table + "\x00" + recordID`
// (matches TS rowIdentityKey / rowKey and state.LoadAllRowHashes key format).
func RowKey(table, recordID string) string {
	return table + "\x00" + recordID
}

// QuoteIdentifier double-quotes a SQL identifier (escaping embedded `"`), safe for reserved
// names like `"transaction"` and `"user"`.
func QuoteIdentifier(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

func specColumnSQLType(c ColumnSpec) string {
	if c.SQLType != "" {
		return c.SQLType
	}
	switch c.Kind {
	case KindID, KindInt, KindBool:
		return "INTEGER"
	case KindText:
		return "TEXT"
	case KindBlobText:
		return "BLOB"
	default:
		return "TEXT"
	}
}

func specDefaultSQL(c ColumnSpec) string {
	// Defaults on non-PK NOT NULL columns keep partial test INSERTs convenient; nullable columns default to NULL.
	if c.NotNull {
		switch c.Kind {
		case KindID, KindInt, KindBool:
			return " DEFAULT 0"
		case KindText:
			return " DEFAULT ''"
		case KindBlobText:
			return " DEFAULT X''"
		}
	}
	return ""
}

// CreateTableDDL builds `CREATE TABLE IF NOT EXISTS "<PhysicalName>" (...)` for spec.Columns.
//
// The table is created under EffectivePhysicalName() (which equals spec.Name for all 10 mirror tables).
// PK is only spec.PKCol (`PRIMARY KEY`); no UNIQUE(uid, transaction_time) or any other UNIQUE constraint
// or index is created on `transaction`.
//
// For `user`, DDL creates only the 28 whitelist columns (matching A02 local mirror DDL). To test against
// a physical `user` table that also has sensitive server columns, add them in tests via e.g.
// `ALTER TABLE "user" ADD COLUMN password VARCHAR(64)` (see encode_test.go).
func CreateTableDDL(spec TableSpec) string {
	parts := make([]string, 0, len(spec.Columns))
	for _, c := range spec.Columns {
		def := QuoteIdentifier(c.Name) + " " + specColumnSQLType(c)
		if c.Name == spec.PKCol {
			def += " PRIMARY KEY"
		} else {
			if c.NotNull {
				def += " NOT NULL"
			}
			def += specDefaultSQL(c)
		}
		parts = append(parts, def)
	}
	return "CREATE TABLE IF NOT EXISTS " + QuoteIdentifier(spec.EffectivePhysicalName()) + " (" + strings.Join(parts, ", ") + ")"
}
