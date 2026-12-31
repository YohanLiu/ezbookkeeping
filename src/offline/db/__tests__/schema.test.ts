import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

import {
    Mutex,
    NestedTransactionError,
    TransactionGuard
} from '../driver.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../driver.ts';
import {
    buildCreateMirrorTableSql,
    buildMirrorIndexSqls,
    getTableSpec,
    isMirrorTable,
    MIRROR_TABLE_MAP,
    MIRROR_TABLE_NAMES,
    MIRROR_TABLES,
    selectProjectionListSql,
    selectProjectionSql,
    USER_WHITELIST_COLUMNS
} from '../columns.ts';
import type { MirrorTableName } from '../columns.ts';
import {
    CURRENT_SCHEMA_VERSION,
    CURRENT_USER_VERSION,
    LOCAL_ADDED_TABLE_NAMES,
    MIGRATIONS,
    openAndMigrate
} from '../migrate.ts';

interface TableListRow {
    name: string;
    type: string;
}

interface TableInfoRow {
    cid: number;
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
}

interface IndexListRow {
    seq: number;
    name: string;
    unique: number;
    origin: string;
    partial: number;
}

interface IndexInfoRow {
    seqno: number;
    cid: number;
    name: string;
}

function createInlineNodeDriver(): SqliteDriver {
    const db = new DatabaseSync(':memory:');
    const guard = new TransactionGuard();

    const query = async <T>(sql: string, params?: SqlValue[]): Promise<T[]> => {
        const rows = db.prepare(sql).all(...(params ?? []));
        return rows as unknown as T[];
    };

    const run = async (sql: string, params?: SqlValue[]): Promise<void> => {
        db.prepare(sql).run(...(params ?? []));
    };

    const tx: SqliteTx = { query, run };

    return {
        query,
        run,
        exec: async (sql: string): Promise<void> => {
            db.exec(sql);
        },
        withTransaction: async <T>(fn: (txArg: SqliteTx) => Promise<T>): Promise<T> => {
            return guard.runExclusive(async () => {
                db.exec('BEGIN IMMEDIATE');
                try {
                    const result = await fn(tx);
                    db.exec('COMMIT');
                    return result;
                } catch (err) {
                    db.exec('ROLLBACK');
                    throw err;
                }
            });
        },
        close: async (): Promise<void> => {
            db.close();
        }
    };
}

async function getTableInfo(driver: SqliteDriver, table: string): Promise<TableInfoRow[]> {
    return driver.query<TableInfoRow>(`PRAGMA table_info("${table}")`);
}

async function getPkColumns(driver: SqliteDriver, table: string): Promise<string[]> {
    const info = await getTableInfo(driver, table);
    return info
        .filter(col => Number(col.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map(col => col.name);
}

async function getIndexColumnNames(driver: SqliteDriver, indexName: string): Promise<string[]> {
    const info = await driver.query<IndexInfoRow>(`PRAGMA index_info("${indexName}")`);
    return info
        .slice()
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map(row => row.name);
}

async function tableNamesInDb(driver: SqliteDriver): Promise<string[]> {
    const rows = await driver.query<TableListRow>('PRAGMA table_list');
    return rows
        .filter(row => row.type === 'table' && !row.name.startsWith('sqlite_'))
        .map(row => row.name)
        .sort();
}

// Full expected column lists (snake_case) verified directly against the xorm struct fields of
// each model in `pkg/models/` (XORM default SnakeMapper; no `TableName()` overrides).
const EXPECTED_MODEL_COLUMNS: Record<MirrorTableName, string[]> = {
    account: [
        'account_id', 'uid', 'deleted', 'category', 'type', 'parent_account_id', 'name',
        'display_order', 'icon', 'icon_type', 'color', 'currency', 'balance', 'comment',
        'extend', 'hidden', 'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction_category: [
        'category_id', 'uid', 'deleted', 'type', 'parent_category_id', 'name', 'display_order',
        'icon', 'icon_type', 'color', 'hidden', 'comment', 'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction_tag: [
        'tag_id', 'uid', 'deleted', 'tag_group_id', 'name', 'display_order', 'hidden',
        'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction_tag_group: [
        'tag_group_id', 'uid', 'deleted', 'name', 'display_order',
        'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction_template: [
        'template_id', 'uid', 'deleted', 'template_type', 'name', 'type', 'category_id', 'account_id',
        'scheduled_frequency_type', 'scheduled_frequency', 'scheduled_start_time', 'scheduled_end_time',
        'scheduled_at', 'scheduled_timezone_name', 'scheduled_timezone_utc_offset', 'tag_ids', 'amount',
        'related_account_id', 'related_account_amount', 'hide_amount', 'comment', 'display_order', 'hidden',
        'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction: [
        'transaction_id', 'uid', 'deleted', 'type', 'category_id', 'account_id', 'transaction_time',
        'timezone_utc_offset', 'amount', 'related_id', 'related_account_id', 'related_account_amount',
        'hide_amount', 'comment', 'geo_longitude', 'geo_latitude', 'created_ip', 'scheduled_created',
        'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction_tag_index: [
        'tag_index_id', 'uid', 'deleted', 'transaction_time', 'tag_id', 'transaction_id',
        'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction_notes: [
        'uid', 'deleted', 'transaction_id', 'content', 'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    transaction_picture_info: [
        'uid', 'deleted', 'transaction_id', 'picture_id', 'picture_extension', 'created_ip',
        'created_unix_time', 'updated_unix_time', 'deleted_unix_time'
    ],
    user: [
        'uid', 'username', 'email', 'nickname', 'custom_avatar_type', 'default_account_id',
        'use_last_reconciled_time', 'transaction_edit_scope', 'language', 'default_currency',
        'first_day_of_week', 'fiscal_year_start', 'calendar_display_type', 'date_display_type',
        'long_date_format', 'short_date_format', 'long_time_format', 'short_time_format', 'fiscal_year_format',
        'currency_display_type', 'numeral_system', 'decimal_separator', 'digit_grouping_symbol', 'digit_grouping',
        'coordinate_display_type', 'expense_amount_color', 'income_amount_color', 'email_verified'
    ]
};

const EXPECTED_MODEL_PK: Record<MirrorTableName, string> = {
    account: 'account_id',
    transaction_category: 'category_id',
    transaction_tag: 'tag_id',
    transaction_tag_group: 'tag_group_id',
    transaction_template: 'template_id',
    transaction: 'transaction_id',
    transaction_tag_index: 'tag_index_id',
    transaction_notes: 'transaction_id',
    transaction_picture_info: 'picture_id',
    user: 'uid'
};

const EXPECTED_ALL_TABLES = [
    'account',
    'transaction_category',
    'transaction_tag',
    'transaction_tag_group',
    'transaction_template',
    'transaction',
    'transaction_tag_index',
    'transaction_notes',
    'transaction_picture_info',
    'user',
    'sync_state',
    'outbox',
    'id_map',
    'deferred_replay',
    'offline_picture_cache',
    'conflict_copy'
].sort();

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

describe('offline db driver primitives (driver.ts)', () => {
    it('Mutex.runExclusive serializes concurrent tasks FIFO without interleaving and survives rejections', async () => {
        const mutex = new Mutex();
        const order: number[] = [];
        let active = 0;
        let maxActive = 0;

        const tasks = Array.from({ length: 12 }, (_, index) => mutex.runExclusive(async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await delay(2);
            order.push(index);
            active -= 1;
            return index * 2;
        }));

        const results = await Promise.all(tasks);
        expect(results).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]);
        expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        expect(maxActive).toBe(1);

        await expect(mutex.runExclusive(async () => {
            throw new Error('boom inside mutex');
        })).rejects.toThrow('boom inside mutex');

        // Subsequent work must still run after a rejection.
        await expect(mutex.runExclusive(async () => 'after-error')).resolves.toBe('after-error');
    });

    it('TransactionGuard serializes concurrent callers and rejects nested reentrant calls without deadlocking', async () => {
        const guard = new TransactionGuard();

        // Concurrent callers started synchronously from outside must all be queued and succeed.
        const counters = { count: 0 };
        const concurrent = Array.from({ length: 20 }, () => guard.runExclusive(async () => {
            const before = counters.count;
            await delay(1);
            counters.count = before + 1;
            return counters.count;
        }));
        await Promise.all(concurrent);
        expect(counters.count).toBe(20);
        expect(guard.isInTransaction()).toBe(false);

        // Nested call from inside the running transaction body is rejected promptly.
        await expect(guard.runExclusive(async () => {
            expect(guard.isInTransaction()).toBe(true);
            return guard.runExclusive(async () => 'should not run');
        })).rejects.toBeInstanceOf(NestedTransactionError);
        expect(guard.isInTransaction()).toBe(false);
    });

    it('inline SqliteDriver withTransaction serializes concurrent transactions, rejects nested tx, and rolls back on error', async () => {
        const driver = createInlineNodeDriver();
        await openAndMigrate(driver);

        let activeBodies = 0;
        let maxActiveBodies = 0;
        const results = await Promise.all(Array.from({ length: 20 }, (_, i) => driver.withTransaction(async tx => {
            activeBodies += 1;
            maxActiveBodies = Math.max(maxActiveBodies, activeBodies);
            const rows = await tx.query<{ c: number }>('SELECT COUNT(*) AS c FROM "outbox"');
            const current = Number(rows[0]?.c ?? 0);
            await tx.run('INSERT INTO "outbox" ("seq", "local_id", "client_session_id", "payload") VALUES (?, ?, ?, ?)', [
                i + 1,
                String(-(i + 1)),
                `uuid-${i}`,
                '{}'
            ]);
            await delay(1);
            activeBodies -= 1;
            return current + 1;
        })));
        expect(results).toHaveLength(20);
        expect(maxActiveBodies).toBe(1);
        const countRows = await driver.query<{ c: number }>('SELECT COUNT(*) AS c FROM "outbox"');
        expect(Number(countRows[0]?.c)).toBe(20);

        // Nested withTransaction rejects with a clear error; propagating error rolls back outer tx.
        await expect(driver.withTransaction(async tx => {
            await tx.run('INSERT INTO "outbox" ("seq", "local_id", "client_session_id", "payload") VALUES (999, \'-999\', \'u\', \'{}\')');
            await driver.withTransaction(async innerTx => {
                await innerTx.run('SELECT 1');
            });
            return 'unreachable';
        })).rejects.toThrow(/nested/i);

        const afterRollback = await driver.query<{ c: number }>('SELECT COUNT(*) AS c FROM "outbox" WHERE "seq" = 999');
        expect(Number(afterRollback[0]?.c)).toBe(0);
        expect(await driver.query<{ c: number }>('SELECT COUNT(*) AS c FROM "outbox"')).toHaveLength(1);
    });
});

describe('columns.ts mirror metadata & SQL builders', () => {
    it('exposes exact 10 mirror table keys, consistent TableSpec aliases, and safe lookup helpers', () => {
        expect([...MIRROR_TABLE_NAMES]).toEqual([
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
        ]);
        expect(MIRROR_TABLES).toHaveLength(10);
        expect(Object.keys(MIRROR_TABLE_MAP).sort()).toEqual([...MIRROR_TABLE_NAMES].sort());

        for (const name of MIRROR_TABLE_NAMES) {
            const spec = getTableSpec(name);
            expect(MIRROR_TABLE_MAP[name]).toBe(spec);
            expect(MIRROR_TABLES.find(s => s.name === name)).toBe(spec);
            expect(spec.name).toBe(name);
            expect(spec.pkCol).toBe(EXPECTED_MODEL_PK[name]);
            expect(spec.PKCol).toBe(spec.pkCol);
            expect(spec.pk).toBe(spec.pkCol);
            expect(spec.pkType).toBe('id');
            expect(spec.PKType).toBe('id');
            expect(spec.Columns).toBe(spec.columns);

            const pkSpecs = spec.columns.filter(c => c.pk === true);
            expect(pkSpecs).toHaveLength(1);
            expect(pkSpecs[0]?.name).toBe(spec.pkCol);
            expect(pkSpecs[0]?.kind).toBe('id');

            expect(spec.columns.map(c => c.name).slice().sort()).toEqual(EXPECTED_MODEL_COLUMNS[name].slice().sort());
            expect(new Set(spec.columns.map(c => c.name)).size).toBe(spec.columns.length);
            expect(isMirrorTable(name)).toBe(true);
        }

        expect(isMirrorTable('outbox')).toBe(false);
        expect(isMirrorTable('transaction_tags')).toBe(false);
        expect(() => getTableSpec('not_a_table')).toThrow(/Unknown mirror table/i);
        expect(() => buildCreateMirrorTableSql('not_a_table')).toThrow(/Unknown mirror table/i);
        expect(() => buildMirrorIndexSqls('not_a_table')).toThrow(/Unknown mirror table/i);
        expect(() => selectProjectionSql('not_a_table')).toThrow(/Unknown mirror table/i);
    });

    it('declares column kinds according to §2.2 (id/bool/int/text/blobText) and exact xorm column names', () => {
        const idColumnsByTable: Record<MirrorTableName, string[]> = {
            account: ['account_id', 'uid', 'parent_account_id'],
            transaction_category: ['category_id', 'uid', 'parent_category_id'],
            transaction_tag: ['tag_id', 'uid', 'tag_group_id'],
            transaction_tag_group: ['tag_group_id', 'uid'],
            transaction_template: ['template_id', 'uid', 'category_id', 'account_id', 'related_account_id'],
            transaction: ['transaction_id', 'uid', 'category_id', 'account_id', 'related_id', 'related_account_id'],
            transaction_tag_index: ['tag_index_id', 'uid', 'tag_id', 'transaction_id'],
            transaction_notes: ['uid', 'transaction_id'],
            transaction_picture_info: ['uid', 'transaction_id', 'picture_id'],
            user: ['uid', 'default_account_id']
        };

        for (const spec of MIRROR_TABLES) {
            for (const colSpec of spec.columns) {
                const expectedKind = idColumnsByTable[spec.name].includes(colSpec.name)
                    ? 'id'
                    : colSpec.name === 'deleted' || colSpec.name === 'hidden' || colSpec.name === 'hide_amount' ||
                        colSpec.name === 'scheduled_created' || colSpec.name === 'use_last_reconciled_time' ||
                        colSpec.name === 'email_verified'
                        ? 'bool'
                        : colSpec.name === 'content' || colSpec.name === 'extend'
                            ? 'blobText'
                            : 'intOrText';
                if (expectedKind !== 'intOrText') {
                    expect(colSpec.kind, `${spec.name}.${colSpec.name}`).toBe(expectedKind);
                } else if (colSpec.name !== 'tag_ids') {
                    // Remaining non-special columns are scalar ints or text; assert they are not id/blobText.
                    expect(['int', 'text'], `${spec.name}.${colSpec.name}`).toContain(colSpec.kind);
                }
            }
        }

        const kindOf = (table: MirrorTableName, name: string) =>
            getTableSpec(table).columns.find(c => c.name === name)?.kind;

        expect(kindOf('account', 'extend')).toBe('blobText');
        expect(kindOf('transaction_notes', 'content')).toBe('blobText');
        expect(kindOf('transaction_template', 'tag_ids')).toBe('text');
        expect(kindOf('transaction', 'amount')).toBe('int');
        expect(kindOf('transaction', 'transaction_time')).toBe('int');
        expect(kindOf('transaction', 'related_account_amount')).toBe('int');
        expect(kindOf('transaction', 'created_unix_time')).toBe('int');
        expect(kindOf('transaction', 'type')).toBe('int');
        expect(kindOf('transaction', 'display_order') ?? 'not-on-transaction').toBe('not-on-transaction');
        expect(kindOf('transaction_tag', 'display_order')).toBe('int');

        // No table has a `group_id` column (transaction_tag uses `tag_group_id`).
        for (const spec of MIRROR_TABLES) {
            expect(spec.columns.some(c => c.name === 'group_id')).toBe(false);
        }
    });

    it('buildCreateMirrorTableSql / buildMirrorIndexSqls / selectProjectionSql produce valid, non-unique-index SQL', async () => {
        const driver = createInlineNodeDriver();
        await driver.withTransaction(async tx => {
            for (const name of MIRROR_TABLE_NAMES) {
                await tx.run(buildCreateMirrorTableSql(name));
                for (const idxSql of buildMirrorIndexSqls(name)) {
                    expect(idxSql.toUpperCase()).not.toContain(' UNIQUE ');
                    expect(idxSql.toUpperCase().startsWith('CREATE INDEX ')).toBe(true);
                    await tx.run(idxSql);
                }
            }
        });

        const txSpec = getTableSpec('transaction');
        expect(txSpec.pkCol).toBe('transaction_id');
        expect(buildCreateMirrorTableSql('transaction')).not.toContain('UNIQUE');
        expect(buildMirrorIndexSqls('transaction').some(s => s.includes('transaction_time'))).toBe(true);

        for (const name of MIRROR_TABLE_NAMES) {
            const spec = getTableSpec(name);
            const projection = selectProjectionListSql(name);
            const fullSql = selectProjectionSql(name);
            for (const colSpec of spec.columns) {
                if (colSpec.kind === 'id') {
                    expect(projection).toContain(`CAST(${colSpec.name} AS TEXT) AS ${colSpec.name}`);
                    expect(fullSql).toContain(`CAST(${colSpec.name} AS TEXT) AS ${colSpec.name}`);
                }
            }
        }

        // Executing selectProjectionSql returns exact decimal strings for >2^53 int64 IDs.
        await driver.run(
            'INSERT INTO "transaction" ("transaction_id", "uid", "account_id", "category_id", "related_id", "transaction_time", "amount") VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['9007199254740993', '9007199254740995', '123456789012345', '77', '0', 1700000000123, 500]
        );
        const projected = await driver.query<Record<string, unknown>>(selectProjectionSql('transaction'));
        expect(projected).toHaveLength(1);
        const first = projected[0];
        expect(first?.['transaction_id']).toBe('9007199254740993');
        expect(first?.['uid']).toBe('9007199254740995');
        expect(first?.['account_id']).toBe('123456789012345');
        expect(first?.['amount']).toBe(500);
    });
});

describe('openAndMigrate & local schema DDL (migrate.ts)', () => {
    it('MIGRATIONS metadata is valid and current version constants agree', () => {
        expect(CURRENT_USER_VERSION).toBe(1);
        expect(CURRENT_SCHEMA_VERSION).toBe(CURRENT_USER_VERSION);
        expect(MIGRATIONS.length).toBeGreaterThan(0);
        const versions = MIGRATIONS.map(m => m.version);
        expect(versions).toEqual([...versions].sort((a, b) => a - b));
        expect(versions[0]).toBe(1);
        expect(versions[versions.length - 1]).toBe(CURRENT_USER_VERSION);
        expect(LOCAL_ADDED_TABLE_NAMES).toHaveLength(6);
    });

    it('runs openAndMigrate twice idempotently, preserves sync_state, and creates all 16 tables at expected user_version', async () => {
        const driver = createInlineNodeDriver();
        await openAndMigrate(driver);
        await openAndMigrate(driver);

        const uv = await driver.query<{ user_version: number }>('PRAGMA user_version');
        expect(Number(uv[0]?.user_version)).toBe(CURRENT_USER_VERSION);

        const names = await tableNamesInDb(driver);
        expect(names).toEqual(EXPECTED_ALL_TABLES);
        expect(names).toHaveLength(16);

        // Concurrent openAndMigrate calls on an already-migrated DB are also safe.
        await Promise.all([openAndMigrate(driver), openAndMigrate(driver)]);
        const uv2 = await driver.query<{ user_version: number }>('PRAGMA user_version');
        expect(Number(uv2[0]?.user_version)).toBe(CURRENT_USER_VERSION);

        // sync_state singleton row initialized to defaults and NOT clobbered by later openAndMigrate runs.
        const states = await driver.query<Record<string, unknown>>('SELECT * FROM "sync_state"');
        expect(states).toHaveLength(1);
        expect(Number(states[0]?.['id'])).toBe(1);
        expect(states[0]?.['device_id']).toBe('');
        expect(Number(states[0]?.['bootstrap_done'])).toBe(0);
        expect(Number(states[0]?.['epoch'])).toBe(1);
        expect(Number(states[0]?.['last_batch_seq'])).toBe(0);
        expect(Number(states[0]?.['max_issued_seq'])).toBe(0);

        await driver.run("UPDATE \"sync_state\" SET \"device_id\" = 'dev-persist', \"bootstrap_done\" = 1, \"epoch\" = 4, \"last_batch_seq\" = 77 WHERE \"id\" = 1");
        await openAndMigrate(driver);
        const statesAfter = await driver.query<Record<string, unknown>>('SELECT * FROM "sync_state"');
        expect(statesAfter).toHaveLength(1);
        expect(statesAfter[0]?.['device_id']).toBe('dev-persist');
        expect(Number(statesAfter[0]?.['bootstrap_done'])).toBe(1);
        expect(Number(statesAfter[0]?.['epoch'])).toBe(4);
        expect(Number(statesAfter[0]?.['last_batch_seq'])).toBe(77);

        // CHECK (id = 1) prevents inserting any other id.
        await expect(driver.run('INSERT INTO "sync_state" ("id", "device_id") VALUES (2, \'other\')')).rejects.toThrow(/CHECK/i);
    });

    it('every mirror table PK and column set in SQLite matches columns.ts exactly', async () => {
        const driver = createInlineNodeDriver();
        await openAndMigrate(driver);

        for (const name of MIRROR_TABLE_NAMES) {
            const spec = getTableSpec(name);
            const info = await getTableInfo(driver, name);
            expect(info.map(c => c.name).sort()).toEqual(spec.columns.map(c => c.name).sort());
            expect(await getPkColumns(driver, name)).toEqual([spec.pkCol]);
            expect(await getPkColumns(driver, name)).toEqual([EXPECTED_MODEL_PK[name]]);
        }
    });

    it('transaction has PK transaction_id only, no UNIQUE(uid, transaction_time) index, and allows duplicate transaction_time rows', async () => {
        const driver = createInlineNodeDriver();
        await openAndMigrate(driver);

        expect(await getPkColumns(driver, 'transaction')).toEqual(['transaction_id']);

        const indexes = await driver.query<IndexListRow>('PRAGMA index_list("transaction")');
        expect(indexes.length).toBeGreaterThan(0);
        for (const idx of indexes) {
            if (Number(idx.unique) === 1) {
                const cols = await getIndexColumnNames(driver, idx.name);
                const isUidTime = cols.length === 2 && cols[0] === 'uid' && cols[1] === 'transaction_time';
                expect(isUidTime, `Unexpected UNIQUE(uid, transaction_time) index ${idx.name}`).toBe(false);
            }
        }
        // All non-PK indexes on transaction must be non-unique.
        expect(indexes.every(idx => Number(idx.unique) === 0)).toBe(true);

        await driver.run(
            'INSERT INTO "transaction" ("transaction_id", "uid", "transaction_time", "amount") VALUES (?, ?, ?, ?)',
            ['101', '1', 1700000000000, 1000]
        );
        await driver.run(
            'INSERT INTO "transaction" ("transaction_id", "uid", "transaction_time", "amount") VALUES (?, ?, ?, ?)',
            ['102', '1', 1700000000000, 2000]
        );
        const rows = await driver.query<{ c: number }>('SELECT COUNT(*) AS c FROM "transaction" WHERE "transaction_time" = 1700000000000');
        expect(Number(rows[0]?.c)).toBe(2);

        // Same for local draft negative transaction_id rows and tag_index PK behavior.
        expect(await getPkColumns(driver, 'transaction_tag_index')).toEqual(['tag_index_id']);
        expect(await getPkColumns(driver, 'transaction_notes')).toEqual(['transaction_id']);
        expect(await getPkColumns(driver, 'transaction_picture_info')).toEqual(['picture_id']);
    });

    it('user whitelist excludes password, salt, last_login_unix_time (and other non-needed secrets)', async () => {
        const driver = createInlineNodeDriver();
        await openAndMigrate(driver);

        const info = await getTableInfo(driver, 'user');
        const names = info.map(c => c.name);
        expect(names).not.toContain('password');
        expect(names).not.toContain('salt');
        expect(names).not.toContain('last_login_unix_time');
        expect(names).not.toContain('feature_restriction');

        const spec = getTableSpec('user');
        expect(spec.columns.map(c => c.name).sort()).toEqual([...USER_WHITELIST_COLUMNS].sort());
        expect(selectProjectionSql('user')).not.toContain('password');
        expect(selectProjectionSql('user')).not.toContain('salt');
        expect(selectProjectionSql('user')).not.toContain('last_login_unix_time');

        for (const required of ['uid', 'username', 'email', 'nickname', 'default_currency', 'custom_avatar_type', 'default_account_id']) {
            expect(names).toContain(required);
        }
        expect(names.map(n => n).sort()).toEqual(EXPECTED_MODEL_COLUMNS.user.slice().sort());
    });

    it('local added tables have all required columns, PKs, defaults, and non-unique outbox client_session_id index', async () => {
        const driver = createInlineNodeDriver();
        await openAndMigrate(driver);

        // Local table PKs
        expect(await getPkColumns(driver, 'sync_state')).toEqual(['id']);
        expect(await getPkColumns(driver, 'outbox')).toEqual(['seq']);
        expect(await getPkColumns(driver, 'id_map')).toEqual(['local_id']);
        expect(await getPkColumns(driver, 'deferred_replay')).toEqual(['table_name', 'record_id']);
        expect(await getPkColumns(driver, 'offline_picture_cache')).toEqual(['picture_id']);
        expect(await getPkColumns(driver, 'conflict_copy')).toEqual(['id']);

        // sync_state columns (plan §7.2 + A19/A21 `last_pull_at`)
        const syncCols = (await getTableInfo(driver, 'sync_state')).map(c => c.name);
        for (const colName of [
            'id', 'device_id', 'epoch', 'bootstrap_done', 'last_changes_key', 'last_batch_seq',
            'max_issued_seq', 'last_pull_at', 'last_push_at'
        ]) {
            expect(syncCols).toContain(colName);
        }

        // outbox columns (plan §7.2 + task line 364)
        const outboxInfo = await getTableInfo(driver, 'outbox');
        const outboxCols = outboxInfo.map(c => c.name);
        for (const colName of [
            'seq', 'epoch', 'op', 'local_id', 'related_local_id', 'client_session_id', 'status',
            'pushed_once', 'payload', 'payload_hash', 'offline_pictures_json', 'req_time_sec',
            'server_id', 'related_server_id', 'last_error', 'retry_count', 'pending_confirm',
            'created_at', 'updated_at'
        ]) {
            expect(outboxCols).toContain(colName);
        }
        for (const flagCol of ['pushed_once', 'pending_confirm', 'retry_count']) {
            expect(outboxInfo.find(c => c.name === flagCol)?.dflt_value).toBe('0');
        }

        // outbox client_session_id has a NON-UNIQUE index
        const outboxIndexes = await driver.query<IndexListRow>('PRAGMA index_list("outbox")');
        let foundClientSessionIdx = false;
        for (const idx of outboxIndexes) {
            const cols = await getIndexColumnNames(driver, idx.name);
            if (cols.length === 1 && cols[0] === 'client_session_id') {
                expect(Number(idx.unique)).toBe(0);
                foundClientSessionIdx = true;
            }
        }
        expect(foundClientSessionIdx).toBe(true);

        // outbox defaults & insert roundtrip
        await driver.run(
            'INSERT INTO "outbox" ("seq", "local_id", "client_session_id", "payload") VALUES (?, ?, ?, ?)',
            [1, '-1', '00000000-0000-4000-8000-000000000001', '{"type":3}']
        );
        const outboxRow = await driver.query<Record<string, unknown>>('SELECT * FROM "outbox" WHERE "seq" = 1');
        expect(Number(outboxRow[0]?.['pushed_once'])).toBe(0);
        expect(Number(outboxRow[0]?.['pending_confirm'])).toBe(0);
        expect(outboxRow[0]?.['status']).toBe('pending');
        expect(outboxRow[0]?.['offline_pictures_json']).toBeNull();
        expect(Number(outboxRow[0]?.['created_at'])).toBeGreaterThan(0);

        // id_map columns
        const idMapCols = (await getTableInfo(driver, 'id_map')).map(c => c.name);
        for (const colName of ['local_id', 'server_id', 'server_transaction_time', 'related_local_id', 'related_server_id', 'acked_at']) {
            expect(idMapCols).toContain(colName);
        }

        // deferred_replay columns & A19-style INSERT omitting created_at + ON CONFLICT(table_name, record_id)
        const deferredInfo = await getTableInfo(driver, 'deferred_replay');
        const deferredCols = deferredInfo.map(c => c.name);
        for (const colName of ['table_name', 'record_id', 'replay_ref', 'batch_key', 'batch_seq', 'created_at']) {
            expect(deferredCols).toContain(colName);
        }
        expect(deferredCols).toHaveLength(6);
        await driver.run(
            'INSERT INTO deferred_replay (table_name, record_id, replay_ref, batch_key, batch_seq) VALUES (?, ?, ?, ?, ?)',
            ['transaction', '9001', 'dev-1:3', 'changes/000000000005-1700000000000.json', 5]
        );
        await driver.run(
            'INSERT INTO deferred_replay (table_name, record_id, replay_ref, batch_key, batch_seq) VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(table_name, record_id) DO UPDATE SET batch_key = excluded.batch_key, batch_seq = excluded.batch_seq',
            ['transaction', '9001', 'dev-1:99', 'changes/000000000009-1700000000000.json', 9]
        );
        const deferredRows = await driver.query<Record<string, unknown>>('SELECT * FROM "deferred_replay"');
        expect(deferredRows).toHaveLength(1);
        expect(deferredRows[0]?.['batch_seq']).toBe(9);
        expect(deferredRows[0]?.['batch_key']).toBe('changes/000000000009-1700000000000.json');
        // replay_ref preserved by A19's DO UPDATE clause; created_at populated by DEFAULT.
        expect(deferredRows[0]?.['replay_ref']).toBe('dev-1:3');
        expect(Number(deferredRows[0]?.['created_at'])).toBeGreaterThan(0);

        // offline_picture_cache columns & A18-style upsert omitting created_at
        const picCacheCols = (await getTableInfo(driver, 'offline_picture_cache')).map(c => c.name);
        for (const colName of ['picture_id', 'local_file_uri', 'created_at']) {
            expect(picCacheCols).toContain(colName);
        }
        await driver.run(
            'INSERT INTO offline_picture_cache (picture_id, local_file_uri) VALUES (?, ?) ' +
            'ON CONFLICT(picture_id) DO UPDATE SET local_file_uri = excluded.local_file_uri',
            ['8001', 'offline_pictures/pic1.png']
        );
        const picCacheRows = await driver.query<Record<string, unknown>>('SELECT * FROM "offline_picture_cache"');
        expect(picCacheRows).toHaveLength(1);
        expect(Number(picCacheRows[0]?.['created_at'])).toBeGreaterThan(0);

        // conflict_copy columns (both task line 364 and plan §7.2)
        const conflictCols = (await getTableInfo(driver, 'conflict_copy')).map(c => c.name);
        for (const colName of ['id', 'source', 'type', 'payload', 'created_at', 'note', 'loser_device', 'detected_at']) {
            expect(conflictCols).toContain(colName);
        }
    });

    it('blobText BLOB columns round-trip exact UTF-8 bytes including Chinese, emoji, newline, and NUL', async () => {
        const driver = createInlineNodeDriver();
        await openAndMigrate(driver);

        const encoder = new TextEncoder();
        const decoder = new TextDecoder('utf-8');
        const notesBytes = encoder.encode('中文备注 🎉\n第二行\u0000尾');
        const extendBytes = encoder.encode('{"lastReconciledTime":1700000000}');

        await driver.run(
            'INSERT INTO "transaction_notes" ("transaction_id", "uid", "deleted", "content") VALUES (?, ?, ?, ?)',
            ['5001', '1', 0, notesBytes]
        );
        await driver.run(
            'INSERT INTO "account" ("account_id", "uid", "deleted", "name", "currency", "extend") VALUES (?, ?, ?, ?, ?, ?)',
            ['9001', '1', 0, '信用卡', 'CNY', extendBytes]
        );

        const notesRow = await driver.query<{ content: Uint8Array }>('SELECT "content" FROM "transaction_notes" WHERE "transaction_id" = 5001');
        const readNotes = notesRow[0]?.content;
        expect(readNotes).toBeInstanceOf(Uint8Array);
        expect(readNotes && Array.from(readNotes)).toEqual(Array.from(notesBytes));
        expect(readNotes && decoder.decode(readNotes)).toBe('中文备注 🎉\n第二行\u0000尾');

        const accRow = await driver.query<{ extend: Uint8Array }>('SELECT "extend" FROM "account" WHERE "account_id" = 9001');
        const readExtend = accRow[0]?.extend;
        expect(readExtend && Array.from(readExtend)).toEqual(Array.from(extendBytes));
    });
});
