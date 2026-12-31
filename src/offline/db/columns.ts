/**
 * Single source of truth for the 10 local mirror table schemas and column kinds.
 *
 * Column lists and primary keys are cross-checked field-by-field against the `xorm`
 * struct fields (snake_case default XORM `SnakeMapper` column names, no custom
 * `TableName()` overrides) in:
 * - `pkg/models/account.go` (`Account` -> table `account`)
 * - `pkg/models/transaction.go` (`Transaction` -> table `transaction`)
 * - `pkg/models/transaction_category.go` (`TransactionCategory` -> `transaction_category`)
 * - `pkg/models/transaction_tag.go` (`TransactionTag` -> `transaction_tag`)
 * - `pkg/models/transaction_tag_group.go` (`TransactionTagGroup` -> `transaction_tag_group`)
 * - `pkg/models/transaction_template.go` (`TransactionTemplate` -> `transaction_template`)
 * - `pkg/models/transaction_tag_index.go` (`TransactionTagIndex` -> `transaction_tag_index`)
 * - `pkg/models/transaction_notes.go` (`TransactionNotes` -> `transaction_notes`)
 * - `pkg/models/transaction_picture_info.go` (`TransactionPictureInfo` -> `transaction_picture_info`)
 * - `pkg/models/user.go` (`User` -> `user`, strict non-sensitive whitelist only)
 *
 * `ColumnSpec.kind` values (§2.2):
 * - `'id'`: integer PK/FK ID columns -> JSON decimal string, SQLite INTEGER, read via `CAST(col AS TEXT)`.
 * - `'int'`: integer/numeric non-ID columns (amounts, timestamps, enums; also `geo_longitude`/`geo_latitude`
 *   stored as REAL) -> JSON number.
 * - `'bool'`: boolean columns -> JSON boolean, SQLite INTEGER 1/0.
 * - `'text'`: ordinary text columns (including UUID `client_session_id` if ever present; templates `tag_ids`).
 * - `'blobText'`: UTF-8 text stored in BLOB columns (`account.extend`, `transaction_notes.content`).
 */

export type ColumnKind = 'id' | 'int' | 'bool' | 'text' | 'blobText';

export interface ColumnSpec {
    name: string;
    kind: ColumnKind;
    pk?: boolean;
    notNull?: boolean;
    defaultSql?: string;
    sqlType?: string;
}

export interface TableSpec {
    /** Logical mirror table key and local SQLite table name (identical on both sides). */
    name: MirrorTableName;
    /** Primary key column name (canonical camelCase field). */
    pkCol: string;
    /** Alias of `pkCol`. */
    pk: string;
    /** Column kind of the primary key column (`'id'` for all 10 mirror tables). */
    pkType: ColumnKind;
    /** Ordered column metadata list. */
    columns: ColumnSpec[];
    /** PascalCase alias of `pkCol` (task §A02 naming). */
    PKCol: string;
    /** PascalCase alias of `pkType` (task §A02 naming). */
    PKType: ColumnKind;
    /** PascalCase alias of `columns` (task §A02 naming). */
    Columns: ColumnSpec[];
}

export const MIRROR_TABLE_NAMES = [
    'account',
    'transaction_category',
    'transaction_tag',
    'transaction_tag_group',
    'transaction_template',
    'transaction',
    'transaction_tag_index',
    'transaction_notes',
    'transaction_picture_info',
    'user'
] as const;

export type MirrorTableName = (typeof MIRROR_TABLE_NAMES)[number];

type ColumnExtra = Omit<ColumnSpec, 'name' | 'kind'>;

function col(name: string, kind: ColumnKind, extra: ColumnExtra = {}): ColumnSpec {
    return { name, kind, ...extra };
}

function pkColSpec(name: string): ColumnSpec {
    return { name, kind: 'id', pk: true, notNull: true };
}

function idFk(name: string, notNull = true): ColumnSpec {
    const spec: ColumnSpec = { name, kind: 'id', defaultSql: '0' };
    if (notNull) {
        spec.notNull = true;
    }
    return spec;
}

function intCol(name: string, notNull = true): ColumnSpec {
    const spec: ColumnSpec = { name, kind: 'int', defaultSql: '0' };
    if (notNull) {
        spec.notNull = true;
    }
    return spec;
}

function boolCol(name: string, notNull = true): ColumnSpec {
    const spec: ColumnSpec = { name, kind: 'bool', defaultSql: '0' };
    if (notNull) {
        spec.notNull = true;
    }
    return spec;
}

function textCol(name: string, notNull = true): ColumnSpec {
    const spec: ColumnSpec = { name, kind: 'text', defaultSql: "''" };
    if (notNull) {
        spec.notNull = true;
    }
    return spec;
}

function makeTableSpec(name: MirrorTableName, pkCol: string, columns: ColumnSpec[]): TableSpec {
    const pkColumns = columns.filter(c => c.pk === true);
    if (pkColumns.length !== 1 || pkColumns[0]?.name !== pkCol) {
        throw new Error(`Invalid mirror table metadata for ${name}: pkCol=${pkCol} must match the single pk column`);
    }
    const pkSpec = pkColumns[0];
    if (!pkSpec || pkSpec.kind !== 'id') {
        throw new Error(`Invalid mirror table PK kind for ${name}: expected kind 'id'`);
    }

    return {
        name,
        pkCol,
        pk: pkCol,
        pkType: pkSpec.kind,
        columns,
        PKCol: pkCol,
        PKType: pkSpec.kind,
        Columns: columns
    };
}

// `pkg/models/account.go:76-96` (`Account`)
const ACCOUNT_COLUMNS: ColumnSpec[] = [
    pkColSpec('account_id'),
    idFk('uid'),
    boolCol('deleted'),
    intCol('category'),
    intCol('type'),
    idFk('parent_account_id'),
    textCol('name'),
    intCol('display_order'),
    intCol('icon'),
    intCol('icon_type', false),
    textCol('color'),
    textCol('currency'),
    intCol('balance'),
    textCol('comment'),
    col('extend', 'blobText'), // `Extend *AccountExtend` xorm:"BLOB" (nullable)
    boolCol('hidden'),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction.go:127-149` (`Transaction`) — PK is ONLY `transaction_id`.
const TRANSACTION_COLUMNS: ColumnSpec[] = [
    pkColSpec('transaction_id'),
    idFk('uid'),
    boolCol('deleted'),
    intCol('type'),
    idFk('category_id'),
    idFk('account_id'),
    intCol('transaction_time'),
    intCol('timezone_utc_offset'),
    intCol('amount'),
    idFk('related_id'),
    idFk('related_account_id'),
    intCol('related_account_amount'),
    boolCol('hide_amount'),
    textCol('comment'),
    { name: 'geo_longitude', kind: 'int', sqlType: 'REAL', defaultSql: '0' },
    { name: 'geo_latitude', kind: 'int', sqlType: 'REAL', defaultSql: '0' },
    textCol('created_ip', false),
    boolCol('scheduled_created', false),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction_category.go:19-35` (`TransactionCategory`)
const TRANSACTION_CATEGORY_COLUMNS: ColumnSpec[] = [
    pkColSpec('category_id'),
    idFk('uid'),
    boolCol('deleted'),
    intCol('type'),
    idFk('parent_category_id'),
    textCol('name'),
    intCol('display_order'),
    intCol('icon'),
    intCol('icon_type', false),
    textCol('color'),
    boolCol('hidden'),
    textCol('comment'),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction_tag.go:4-15` (`TransactionTag`) — FK column is `tag_group_id` (not `group_id`).
const TRANSACTION_TAG_COLUMNS: ColumnSpec[] = [
    pkColSpec('tag_id'),
    idFk('uid'),
    boolCol('deleted'),
    idFk('tag_group_id'),
    textCol('name'),
    intCol('display_order'),
    boolCol('hidden'),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction_tag_group.go:4-13` (`TransactionTagGroup`)
const TRANSACTION_TAG_GROUP_COLUMNS: ColumnSpec[] = [
    pkColSpec('tag_group_id'),
    idFk('uid'),
    boolCol('deleted'),
    textCol('name'),
    intCol('display_order'),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction_template.go:42-69` (`TransactionTemplate`)
const TRANSACTION_TEMPLATE_COLUMNS: ColumnSpec[] = [
    pkColSpec('template_id'),
    idFk('uid'),
    boolCol('deleted'),
    intCol('template_type'),
    textCol('name'),
    intCol('type'),
    idFk('category_id'),
    idFk('account_id'),
    intCol('scheduled_frequency_type', false),
    textCol('scheduled_frequency', false),
    col('scheduled_start_time', 'int'), // `*int64` nullable Unix seconds (NULL default)
    col('scheduled_end_time', 'int'), // `*int64` nullable Unix seconds (NULL default)
    intCol('scheduled_at', false),
    textCol('scheduled_timezone_name', false),
    intCol('scheduled_timezone_utc_offset', false),
    textCol('tag_ids'), // `TagIds string` xorm:"VARCHAR(255) NOT NULL" (comma-separated string, NOT tag_index)
    intCol('amount'),
    idFk('related_account_id'),
    intCol('related_account_amount'),
    boolCol('hide_amount'),
    textCol('comment'),
    intCol('display_order'),
    boolCol('hidden'),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction_tag_index.go:4-14` (`TransactionTagIndex`)
const TRANSACTION_TAG_INDEX_COLUMNS: ColumnSpec[] = [
    pkColSpec('tag_index_id'),
    idFk('uid', false),
    boolCol('deleted'),
    intCol('transaction_time'),
    idFk('tag_id', false),
    idFk('transaction_id', false),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction_notes.go:6-14` (`TransactionNotes`) — PK `transaction_id`, `content` BLOB.
const TRANSACTION_NOTES_COLUMNS: ColumnSpec[] = [
    idFk('uid'),
    boolCol('deleted'),
    pkColSpec('transaction_id'),
    col('content', 'blobText'), // `Content []byte` xorm:"MEDIUMBLOB"
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/transaction_picture_info.go:11-21` (`TransactionPictureInfo`) — PK `picture_id` (NOT `transaction_id`).
const TRANSACTION_PICTURE_INFO_COLUMNS: ColumnSpec[] = [
    idFk('uid'),
    boolCol('deleted'),
    idFk('transaction_id'),
    pkColSpec('picture_id'),
    textCol('picture_extension'),
    textCol('created_ip', false),
    intCol('created_unix_time', false),
    intCol('updated_unix_time', false),
    intCol('deleted_unix_time', false)
];

// `pkg/models/user.go:90-128` (`User`) strict non-sensitive whitelist.
// Contains ONLY `uid` (PK / recordId) plus non-sensitive source columns needed by
// `UserBasicInfo` / `UserProfileResponse` (`ToUserBasicInfo` / `GetAvatarUrl`):
// - `custom_avatar_type` supplies the extension used to build `avatar` URL (no `avatar` column exists in `User`).
// - NEVER include `password`, `salt`, `last_login_unix_time` (`lastLoginAt: 0` and `noPassword: true` are hardcoded by profileVo),
//   nor `feature_restriction` / `disabled` / token or 2FA secrets (not in `user` or not needed).
export const USER_WHITELIST_COLUMNS: readonly string[] = [
    'uid',
    'username',
    'email',
    'nickname',
    'custom_avatar_type',
    'default_account_id',
    'use_last_reconciled_time',
    'transaction_edit_scope',
    'language',
    'default_currency',
    'first_day_of_week',
    'fiscal_year_start',
    'calendar_display_type',
    'date_display_type',
    'long_date_format',
    'short_date_format',
    'long_time_format',
    'short_time_format',
    'fiscal_year_format',
    'currency_display_type',
    'numeral_system',
    'decimal_separator',
    'digit_grouping_symbol',
    'digit_grouping',
    'coordinate_display_type',
    'expense_amount_color',
    'income_amount_color',
    'email_verified'
];

const USER_COLUMNS: ColumnSpec[] = [
    pkColSpec('uid'),
    textCol('username'),
    textCol('email'),
    textCol('nickname'),
    textCol('custom_avatar_type', false),
    idFk('default_account_id', false),
    boolCol('use_last_reconciled_time', false),
    intCol('transaction_edit_scope'),
    textCol('language', false),
    textCol('default_currency'),
    intCol('first_day_of_week'),
    intCol('fiscal_year_start', false),
    intCol('calendar_display_type', false),
    intCol('date_display_type', false),
    intCol('long_date_format', false),
    intCol('short_date_format', false),
    intCol('long_time_format', false),
    intCol('short_time_format', false),
    intCol('fiscal_year_format', false),
    intCol('currency_display_type', false),
    intCol('numeral_system', false),
    intCol('decimal_separator', false),
    intCol('digit_grouping_symbol', false),
    intCol('digit_grouping', false),
    intCol('coordinate_display_type', false),
    intCol('expense_amount_color', false),
    intCol('income_amount_color', false),
    boolCol('email_verified')
];

/** Lookup map keyed by mirror table name. Prefer `getTableSpec` when input is an arbitrary string. */
export const MIRROR_TABLE_MAP: Record<MirrorTableName, TableSpec> = {
    account: makeTableSpec('account', 'account_id', ACCOUNT_COLUMNS),
    transaction_category: makeTableSpec('transaction_category', 'category_id', TRANSACTION_CATEGORY_COLUMNS),
    transaction_tag: makeTableSpec('transaction_tag', 'tag_id', TRANSACTION_TAG_COLUMNS),
    transaction_tag_group: makeTableSpec('transaction_tag_group', 'tag_group_id', TRANSACTION_TAG_GROUP_COLUMNS),
    transaction_template: makeTableSpec('transaction_template', 'template_id', TRANSACTION_TEMPLATE_COLUMNS),
    transaction: makeTableSpec('transaction', 'transaction_id', TRANSACTION_COLUMNS),
    transaction_tag_index: makeTableSpec('transaction_tag_index', 'tag_index_id', TRANSACTION_TAG_INDEX_COLUMNS),
    transaction_notes: makeTableSpec('transaction_notes', 'transaction_id', TRANSACTION_NOTES_COLUMNS),
    transaction_picture_info: makeTableSpec('transaction_picture_info', 'picture_id', TRANSACTION_PICTURE_INFO_COLUMNS),
    user: makeTableSpec('user', 'uid', USER_COLUMNS)
};

/** Ordered list of all 10 mirror `TableSpec` objects (same order as `MIRROR_TABLE_NAMES`). */
export const MIRROR_TABLES: readonly TableSpec[] = MIRROR_TABLE_NAMES.map(name => MIRROR_TABLE_MAP[name]);

/** Returns `true` iff `table` is one of the 10 mirror table keys. */
export function isMirrorTable(table: string): table is MirrorTableName {
    return Object.prototype.hasOwnProperty.call(MIRROR_TABLE_MAP, table);
}

/** Looks up a mirror `TableSpec` by table name; throws on unknown table. */
export function getTableSpec(table: string): TableSpec {
    if (!isMirrorTable(table)) {
        throw new Error(`Unknown mirror table: ${table}`);
    }
    return MIRROR_TABLE_MAP[table];
}

function sqliteTypeForColumn(colSpec: ColumnSpec): string {
    if (colSpec.sqlType) {
        return colSpec.sqlType;
    }
    switch (colSpec.kind) {
        case 'id':
        case 'int':
        case 'bool':
            return 'INTEGER';
        case 'text':
            return 'TEXT';
        case 'blobText':
            return 'BLOB';
    }
}

function defaultSqlForColumn(colSpec: ColumnSpec): string | undefined {
    if (colSpec.pk) {
        return undefined;
    }
    if (colSpec.defaultSql !== undefined) {
        return colSpec.defaultSql;
    }
    if (!colSpec.notNull) {
        return undefined;
    }
    switch (colSpec.kind) {
        case 'id':
        case 'int':
        case 'bool':
            return '0';
        case 'text':
            return "''";
        case 'blobText':
            return "X''";
    }
}

function quoteIdentifier(identifier: string): string {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
        throw new Error(`Unsafe SQL identifier: ${identifier}`);
    }
    return `"${identifier}"`;
}

function buildColumnDdl(colSpec: ColumnSpec): string {
    let sql = `${quoteIdentifier(colSpec.name)} ${sqliteTypeForColumn(colSpec)}`;
    if (colSpec.pk) {
        sql += ' PRIMARY KEY';
    } else if (colSpec.notNull) {
        sql += ' NOT NULL';
    }
    const defaultSql = defaultSqlForColumn(colSpec);
    if (defaultSql !== undefined && !colSpec.pk) {
        sql += ` DEFAULT ${defaultSql}`;
    }
    return sql;
}

/**
 * Builds `CREATE TABLE IF NOT EXISTS "<table>" (...)` DDL for a mirror table.
 * PK is only `spec.pkCol` (`transaction_id` for `transaction` — never `UNIQUE(uid, transaction_time)`).
 */
export function buildCreateMirrorTableSql(table: string): string {
    const spec = getTableSpec(table);
    const body = spec.columns.map(buildColumnDdl).join(', ');
    return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(spec.name)} (${body})`;
}

// Ordinary (NON-UNIQUE) query indexes per mirror table; `UNIQUE` is never used here.
const MIRROR_INDEX_COLUMNS: Record<MirrorTableName, readonly (readonly string[])[]> = {
    account: [
        ['uid', 'deleted', 'parent_account_id', 'display_order']
    ],
    transaction_category: [
        ['uid', 'deleted', 'type', 'parent_category_id', 'display_order']
    ],
    transaction_tag: [
        ['uid', 'deleted', 'tag_group_id', 'display_order']
    ],
    transaction_tag_group: [
        ['uid', 'deleted', 'display_order']
    ],
    transaction_template: [
        ['uid', 'deleted', 'template_type', 'display_order']
    ],
    transaction: [
        ['transaction_time'],
        ['uid', 'deleted', 'transaction_time'],
        ['account_id', 'deleted', 'transaction_time']
    ],
    transaction_tag_index: [
        ['transaction_id'],
        ['tag_id'],
        ['uid', 'deleted', 'transaction_time']
    ],
    transaction_notes: [
        ['uid', 'deleted']
    ],
    transaction_picture_info: [
        ['transaction_id'],
        ['uid', 'deleted', 'picture_id']
    ],
    user: []
};

/**
 * Builds ordinary (non-unique) `CREATE INDEX IF NOT EXISTS` statements for a mirror table.
 */
export function buildMirrorIndexSqls(table: string): string[] {
    const spec = getTableSpec(table);
    const specs: string[] = [];
    for (const cols of MIRROR_INDEX_COLUMNS[spec.name]) {
        const idxName = `idx_${spec.name}_${cols.join('_')}`;
        const colList = cols.map(quoteIdentifier).join(', ');
        specs.push(`CREATE INDEX IF NOT EXISTS ${quoteIdentifier(idxName)} ON ${quoteIdentifier(spec.name)} (${colList})`);
    }
    return specs;
}

/**
 * Builds the comma-separated SELECT projection list for a mirror table,
 * applying `CAST(col AS TEXT) AS col` to every `kind === 'id'` column so 64-bit
 * IDs are always read back as exact decimal strings.
 */
export function selectProjectionListSql(table: string): string {
    const spec = getTableSpec(table);
    const items = spec.columns.map(c => (c.kind === 'id' ? `CAST(${c.name} AS TEXT) AS ${c.name}` : c.name));
    return items.join(', ');
}

/**
 * Builds a complete runnable `SELECT <projection> FROM "<table>"` statement for
 * a mirror table with `CAST(... AS TEXT)` on every `kind === 'id'` column.
 */
export function selectProjectionSql(table: string): string {
    return `SELECT ${selectProjectionListSql(table)} FROM ${quoteIdentifier(getTableSpec(table).name)}`;
}
