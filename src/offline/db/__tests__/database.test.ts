import { Buffer } from 'node:buffer';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import {
    decodeRawRowToRowData,
    decodeRowForBind,
    deleteRowByPkQuery,
    deleteRowByPkSql,
    encodePartialRowDataToParams,
    encodeRowDataToParams,
    encodeRowParams,
    quoteIdentifier,
    rowDataFromAckRow,
    rowDataFromRawRow,
    selectAllRowsSql,
    selectRowByIdQuery,
    selectRowByIdSql,
    selectRowByPkQuery,
    upsertRowQuery,
    upsertRowSql
} from '../codec.ts';
import type { RowData, SqlStatement } from '../codec.ts';
import {
    dbReady,
    getCurrentDriver,
    getDbReady,
    resetLocalDatabaseForTests,
    setLocalDatabaseDriver
} from '../database.ts';
import { getTableSpec, MIRROR_TABLE_NAMES } from '../columns.ts';
import { NestedTransactionError } from '../driver.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../driver.ts';
import { CURRENT_USER_VERSION, LOCAL_ADDED_TABLE_NAMES } from '../migrate.ts';
import {
    createMigratedTestDriver,
    createNodeSqliteDriver,
    createTestDriverWithSchema
} from '../../__tests__/helpers/node-sqlite.ts';

const driversToClose: SqliteDriver[] = [];
const tempFilePaths: string[] = [];

function track<T extends SqliteDriver>(driver: T): T {
    driversToClose.push(driver);
    return driver;
}

function tempDbPath(): string {
    const path = join(tmpdir(), `ebk-a03-${randomUUID()}.sqlite`);
    tempFilePaths.push(path, `${path}-journal`, `${path}-wal`, `${path}-shm`);
    return path;
}

function first<T>(rows: T[]): T {
    const row = rows[0];
    if (row === undefined) {
        throw new Error('Expected at least one row, got 0');
    }
    return row;
}

function tick(ms = 0): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function buildRow(table: string, overrides: RowData = {}): RowData {
    const spec = getTableSpec(table);
    const base: RowData = {};
    for (const col of spec.columns) {
        switch (col.kind) {
            case 'id':
                base[col.name] = col.pk ? '1' : '0';
                break;
            case 'bool':
                base[col.name] = false;
                break;
            case 'int':
                base[col.name] = 0;
                break;
            case 'text':
                base[col.name] = '';
                break;
            case 'blobText':
                base[col.name] = null;
                break;
        }
    }
    return { ...base, ...overrides };
}

function buildTransactionRow(overrides: RowData = {}): RowData {
    return buildRow('transaction', {
        transaction_id: '1001',
        uid: '42',
        deleted: false,
        type: 2,
        category_id: '7',
        account_id: '88',
        transaction_time: 1735689600123,
        timezone_utc_offset: 28800,
        amount: 12345,
        related_id: '0',
        related_account_id: '0',
        related_account_amount: 0,
        hide_amount: false,
        comment: '默认备注',
        geo_longitude: 121.473701,
        geo_latitude: 31.230416,
        created_unix_time: 1735689600,
        updated_unix_time: 1735689601,
        ...overrides
    });
}

function buildNotesRow(transactionId: string, content: string | null, overrides: RowData = {}): RowData {
    return buildRow('transaction_notes', {
        uid: '42',
        deleted: false,
        transaction_id: transactionId,
        content,
        created_unix_time: 1735689600,
        updated_unix_time: 1735689600,
        ...overrides
    });
}

function decodeList(table: string, rawRows: Record<string, unknown>[]): RowData[] {
    return rawRows.map(r => decodeRawRowToRowData(table, r));
}

afterEach(async () => {
    resetLocalDatabaseForTests();
    while (driversToClose.length > 0) {
        const d = driversToClose.pop();
        if (d?.close) {
            await d.close();
        }
    }
    for (const path of tempFilePaths.splice(0)) {
        if (existsSync(path)) {
            unlinkSync(path);
        }
    }
});

describe('db/codec.ts — pure SQL builders & identifier quoting', () => {
    it('quotes reserved table/column identifiers and applies CAST on every id column', () => {
        const selectSql = selectAllRowsSql('transaction');
        const spec = getTableSpec('transaction');
        expect(selectSql).toContain('FROM "transaction"');
        expect(selectSql.startsWith('SELECT ')).toBe(true);
        for (const col of spec.columns) {
            if (col.kind === 'id') {
                expect(selectSql).toContain(`CAST("${col.name}" AS TEXT) AS "${col.name}"`);
            }
        }

        const byId = selectRowByIdSql('transaction');
        expect(byId).toBe(`${selectSql} WHERE "transaction_id" = ?`);
        // Optional id arg is NEVER interpolated into SQL text.
        const withIgnoredArg = selectRowByIdSql('transaction', '1 OR 1=1');
        expect(withIgnoredArg).toBe(byId);
        expect(withIgnoredArg).not.toContain('OR 1=1');

        const upsert = upsertRowSql('transaction');
        expect(upsert).toContain('INSERT INTO "transaction" (');
        expect(upsert).toContain('ON CONFLICT ("transaction_id") DO UPDATE SET');
        expect(upsert.toUpperCase()).not.toContain('INSERT OR REPLACE');
        expect(upsertRowSql('transaction', buildTransactionRow())).toBe(upsert);
        expect(upsert).toContain('"comment" = excluded."comment"');
        expect(upsert).toContain('"amount" = excluded."amount"');
        const placeholders = upsert.match(/\?/g) ?? [];
        expect(placeholders).toHaveLength(spec.columns.length);

        const del = deleteRowByPkSql('transaction');
        expect(del).toBe('DELETE FROM "transaction" WHERE "transaction_id" = ?');
        expect(deleteRowByPkSql('transaction', '123')).toBe(del);

        expect(quoteIdentifier('user')).toBe('"user"');
        expect(() => quoteIdentifier('bad"name')).toThrow(/Unsafe SQL identifier/);
        expect(() => quoteIdentifier('x"; DROP TABLE user; --')).toThrow(/Unsafe SQL identifier/);
    });

    it('rejects unknown mirror tables across all SQL builders and codecs', () => {
        expect(() => selectAllRowsSql('outbox')).toThrow(/Unknown mirror table/);
        expect(() => selectRowByIdSql('missing')).toThrow(/Unknown mirror table/);
        expect(() => upsertRowSql('missing')).toThrow(/Unknown mirror table/);
        expect(() => deleteRowByPkSql('missing')).toThrow(/Unknown mirror table/);
        expect(() => encodeRowDataToParams('missing', {})).toThrow(/Unknown mirror table/);
        expect(() => decodeRawRowToRowData('missing', {})).toThrow(/Unknown mirror table/);
        expect(() => rowDataFromAckRow('missing', {})).toThrow(/Unknown mirror table/);
    });

    it('builds matching `{ sql, params }` convenience helpers', () => {
        const row = buildTransactionRow({ transaction_id: '-9007199254740993' });
        const up: SqlStatement = upsertRowQuery('transaction', row);
        expect(up.sql).toBe(upsertRowSql('transaction'));
        expect(up.params).toEqual(encodeRowDataToParams('transaction', row));

        const sel = selectRowByPkQuery('transaction', '-9007199254740993');
        expect(sel).toEqual({ sql: selectRowByIdSql('transaction'), params: ['-9007199254740993'] });
        expect(selectRowByIdQuery('transaction', '77')).toEqual({ sql: selectRowByIdSql('transaction'), params: ['77'] });

        const del = deleteRowByPkQuery('transaction', '-12');
        expect(del).toEqual({ sql: deleteRowByPkSql('transaction'), params: ['-12'] });
        expect(deleteRowByPkQuery('transaction', 99).params).toEqual(['99']);
        expect(() => selectRowByPkQuery('transaction', 'bad id')).toThrow(/Invalid id value/);
    });
});

describe('db/codec.ts — encode/decode semantics', () => {
    it('encodeRowDataToParams returns spec.columns-ordered params with exact kind conversions', () => {
        const spec = getTableSpec('transaction');
        const row = buildTransactionRow({
            transaction_id: '-9007199254740993',
            uid: '9007199254740995',
            amount: 987654,
            deleted: true,
            hide_amount: false,
            scheduled_created: null,
            comment: null,
            geo_longitude: -73.985428,
            category_id: 1234 // safe number id also normalized to string
        });

        const params = encodeRowDataToParams('transaction', row);
        expect(params).toHaveLength(spec.columns.length);
        const at = (name: string): SqlValue | undefined => params[spec.columns.findIndex(c => c.name === name)];
        expect(at('transaction_id')).toBe('-9007199254740993');
        expect(at('uid')).toBe('9007199254740995');
        expect(at('category_id')).toBe('1234');
        expect(at('amount')).toBe(987654);
        expect(at('deleted')).toBe(1);
        expect(at('hide_amount')).toBe(0);
        expect(at('scheduled_created')).toBeNull();
        expect(at('comment')).toBeNull();
        expect(at('geo_longitude')).toBe(-73.985428);

        expect(encodeRowParams('transaction', row)).toEqual(params);
        expect(decodeRowForBind('transaction', row)).toEqual(params);

        // orderedCols subset support
        const sub = encodeRowDataToParams('transaction', { amount: 55, transaction_id: '9' }, ['transaction_id', 'amount']);
        expect(sub).toEqual(['9', 55]);
    });

    it('validates id / bool / int / text / blobText kinds and preserves null as NULL', () => {
        const base = buildTransactionRow();
        expect(() => encodeRowDataToParams('transaction', { ...base, transaction_id: '12.5' })).toThrow(/Invalid id value/);
        expect(() => encodeRowDataToParams('transaction', { ...base, transaction_id: ' 123' })).toThrow(/Invalid id value/);
        expect(() => encodeRowDataToParams('transaction', { ...base, transaction_id: '' })).toThrow(/Invalid id value/);
        expect(() => encodeRowDataToParams('transaction', { ...base, transaction_id: 'abc' })).toThrow(/Invalid id value/);
        expect(() => encodeRowDataToParams('transaction', { ...base, transaction_id: Number.MAX_SAFE_INTEGER + 2 })).toThrow(/safe integer/);

        expect(() => encodeRowDataToParams('transaction', { ...base, amount: Number.MAX_SAFE_INTEGER + 1 })).toThrow(/safe integer/);
        expect(() => encodeRowDataToParams('transaction', { ...base, amount: Number.NaN })).toThrow(/safe integer/);
        expect(() => encodeRowDataToParams('transaction', { ...base, amount: Infinity })).toThrow(/safe integer/);
        expect(() => encodeRowDataToParams('transaction', { ...base, amount: '' })).toThrow(/empty string/);
        expect(() => encodeRowDataToParams('transaction', { ...base, deleted: 'not-a-bool' })).toThrow(/Invalid bool value/);
        expect(() => encodeRowDataToParams('transaction', { ...base, comment: 123 })).toThrow(/Invalid text value/);

        // Nullable id / int / blobText null stays SQL null (never "null" or 0).
        const tagIdxNullFk = buildRow('transaction_tag_index', { tag_index_id: '5', tag_id: null, transaction_id: null });
        const tagParams = encodeRowDataToParams('transaction_tag_index', tagIdxNullFk);
        const tagSpec = getTableSpec('transaction_tag_index');
        expect(tagParams[tagSpec.columns.findIndex(c => c.name === 'tag_id')]).toBeNull();
        expect(tagParams[tagSpec.columns.findIndex(c => c.name === 'transaction_id')]).toBeNull();

        // Missing column in full-row encode throws descriptive error.
        const incomplete: RowData = { ...base };
        delete incomplete['amount'];
        expect(() => encodeRowDataToParams('transaction', incomplete)).toThrow(/Missing column "amount"/);
        expect(() => encodeRowDataToParams('transaction', { ...base, unknown_col: 1, amount: 10 })).not.toThrow();
        expect(() => encodeRowDataToParams('transaction', { ...base }, ['transaction_id', 'nonexistent'])).toThrow(/Unknown column/);
    });

    it('encodePartialRowDataToParams encodes only provided columns in spec order', () => {
        const partial = { comment: '片段更新', amount: 42, deleted: true };
        const { columns, params } = encodePartialRowDataToParams('transaction', partial);
        const spec = getTableSpec('transaction');
        const expectedOrder = spec.columns.map(c => c.name).filter(n => n in partial);
        expect(columns).toEqual(expectedOrder);
        expect(params).toHaveLength(3);

        const fullParams = encodeRowDataToParams('transaction', buildTransactionRow({ ...partial }));
        for (let i = 0; i < columns.length; i++) {
            const idx = spec.columns.findIndex(c => c.name === columns[i]);
            expect(params[i]).toEqual(fullParams[idx]);
        }

        expect(encodePartialRowDataToParams('transaction', {})).toEqual({ columns: [], params: [] });
        expect(() => encodePartialRowDataToParams('transaction', { amont: 1 })).toThrow(/Unknown column "amont"/);
    });

    it('decodeRawRowToRowData normalizes ids/bool/int/blobText and catches missing CAST', () => {
        const raw: Record<string, unknown> = {
            transaction_id: '9007199254740993',
            uid: 12345,
            category_id: 9876543210n,
            account_id: null,
            deleted: 1,
            hide_amount: 0,
            scheduled_created: '1',
            amount: 2500n,
            transaction_time: 1735689600000,
            comment: null,
            geo_longitude: 12.5,
            extra_non_column: 'ignored'
        };
        const decoded = decodeRawRowToRowData('transaction', raw);
        expect(decoded).toEqual({
            transaction_id: '9007199254740993',
            uid: '12345',
            category_id: '9876543210',
            account_id: null,
            deleted: true,
            hide_amount: false,
            scheduled_created: true,
            amount: 2500,
            transaction_time: 1735689600000,
            comment: null,
            geo_longitude: 12.5
        });
        expect(rowDataFromRawRow('transaction', raw)).toEqual(decoded);
        expect(decodeRawRowToRowData('transaction', {})).toEqual({});

        // Unsafe numeric id -> explicit error mentioning CAST and the column name.
        expect(() => decodeRawRowToRowData('transaction', { transaction_id: Number.MAX_SAFE_INTEGER + 1 }))
            .toThrow(/CAST/);
        expect(() => decodeRawRowToRowData('transaction', { transaction_id: -Number.MAX_SAFE_INTEGER - 2 }))
            .toThrow(/transaction_id/);

        // blobText: Buffer, Uint8Array, string, null.
        const text = '备注 🎉\n\u0000abc';
        const fromBuffer = decodeRawRowToRowData('transaction_notes', { content: Buffer.from(text, 'utf8') });
        const fromBytes = decodeRawRowToRowData('transaction_notes', { content: new TextEncoder().encode(text) });
        const fromStr = decodeRawRowToRowData('transaction_notes', { content: text });
        const fromNull = decodeRawRowToRowData('transaction_notes', { content: null });
        expect(fromBuffer['content']).toBe(text);
        expect(fromBytes['content']).toBe(text);
        expect(fromStr['content']).toBe(text);
        expect(fromNull['content']).toBeNull();
    });

    it('rowDataFromAckRow validates/normalizes complete ack RowData onto whitelist', () => {
        const full = buildTransactionRow({
            transaction_id: '9007199254740993',
            deleted: false,
            hide_amount: true,
            comment: 'ack 行'
        });
        const ackLike: RowData = { ...full, unexpected_server_field: 'drop-me' };
        const normalized = rowDataFromAckRow('transaction', ackLike);
        expect(normalized).toEqual(full);
        expect(normalized).not.toHaveProperty('unexpected_server_field');
        // Normalized ack RowData is ready for full-row upsert encoding.
        expect(() => encodeRowDataToParams('transaction', normalized)).not.toThrow();

        const missing: RowData = { ...full };
        delete missing['amount'];
        expect(() => rowDataFromAckRow('transaction', missing)).toThrow(/Missing column "amount"/);
        expect(() => rowDataFromAckRow('transaction', { ...full, transaction_id: null })).toThrow(/cannot be null/);
        expect(() => rowDataFromAckRow('transaction', { ...full, transaction_id: 'xyz' })).toThrow(/Invalid id value/);
    });
});

describe('shared node-sqlite helper & mirror roundtrips', () => {
    it('createTestDriverWithSchema / createMigratedTestDriver run migrations without mutating global state', async () => {
        resetLocalDatabaseForTests();
        const pendingGlobal = getDbReady();
        const driver = track(await createTestDriverWithSchema());
        const driver2 = track(await createMigratedTestDriver());

        expect(getCurrentDriver()).toBeNull();
        expect(getDbReady()).toBe(pendingGlobal);

        for (const d of [driver, driver2]) {
            const uv = await d.query<{ user_version: number }>('PRAGMA user_version');
            expect(Number(first(uv).user_version)).toBe(CURRENT_USER_VERSION);
            const tables = await d.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
            const names = tables.map(t => t.name);
            for (const t of [...MIRROR_TABLE_NAMES, ...LOCAL_ADDED_TABLE_NAMES]) {
                expect(names).toContain(t);
            }
            expect(names).toHaveLength(16);
        }

        // Does not auto-resolve global getDbReady().
        let resolved = false;
        void pendingGlobal.then(() => { resolved = true; });
        await tick(10);
        expect(resolved).toBe(false);
    });

    it('query returns plain objects, converts bigint & BLOB, run spreads params, exec runs multi-SQL', async () => {
        const driver = track(createNodeSqliteDriver());
        await driver.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, big INTEGER, neg INTEGER, b BLOB); INSERT INTO sample VALUES (1, 1, 2, X\'0102\');');
        await driver.run('INSERT INTO sample (id, big, neg, b) VALUES (?, ?, ?, ?)', [2, 3, 4, null]);

        const rows = await driver.query<Record<string, unknown>>(
            'SELECT id, 9223372036854775807 AS max_i64, -9223372036854775808 AS min_i64, b FROM sample ORDER BY id'
        );
        expect(rows).toHaveLength(2);
        const r0 = first(rows);
        expect(Object.getPrototypeOf(r0)).toBe(Object.prototype);
        expect(r0['id']).toBe(1);
        expect(r0['max_i64']).toBe('9223372036854775807');
        expect(r0['min_i64']).toBe('-9223372036854775808');
        expect(r0['b']).toBeInstanceOf(Uint8Array);
        expect(Object.getPrototypeOf(r0['b'])).toBe(Uint8Array.prototype);
        expect(rows[1]?.['b']).toBeNull();
    });

    it('int64 IDs (>2^53 positive & negative) round-trip character-for-character via upsertRowSql + selectAllRowsSql', async () => {
        const driver = track(await createTestDriverWithSchema());
        const id1 = '9007199254740993';
        const id2 = '-9007199254740993';
        const row1 = buildTransactionRow({ transaction_id: id1, uid: '9007199254740995', comment: '大行 ID 正数' });
        const row2 = buildTransactionRow({ transaction_id: id2, uid: '9007199254740995', comment: '临时负大 ID', amount: 777 });

        await driver.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', row1));
        await driver.withTransaction(async (tx: SqliteTx) => {
            const q = upsertRowQuery('transaction', row2);
            await tx.run(q.sql, q.params);
        });

        const rawRows = await driver.query<Record<string, unknown>>(selectAllRowsSql('transaction'));
        expect(rawRows).toHaveLength(2);
        const decoded = decodeList('transaction', rawRows);
        const byId = new Map(decoded.map(r => [r['transaction_id'] as string, r]));
        const got1 = byId.get(id1);
        const got2 = byId.get(id2);
        expect(got1).toBeDefined();
        expect(got2).toBeDefined();
        expect(typeof got1?.['transaction_id']).toBe('string');
        expect(got1?.['transaction_id']).toBe(id1);
        expect(got2?.['transaction_id']).toBe(id2);
        expect(Array.from(String(got1?.['transaction_id']))).toEqual(Array.from(id1));
        expect(Array.from(String(got2?.['transaction_id']))).toEqual(Array.from(id2));
        expect(got1).toEqual(row1);
        expect(got2).toEqual(row2);
        expect(got1?.['uid']).toBe('9007199254740995');

        // Select by PK with bound string param & query helper.
        const foundRaw = await driver.query<Record<string, unknown>>(selectRowByIdSql('transaction'), [id2]);
        expect(foundRaw).toHaveLength(1);
        expect(decodeRawRowToRowData('transaction', first(foundRaw))).toEqual(row2);

        const q = selectRowByPkQuery('transaction', id1);
        const found2 = await driver.query<Record<string, unknown>>(q.sql, q.params);
        expect(decodeList('transaction', found2)).toEqual([row1]);

        // Also raw non-CAST select on helper driver is safe (setReadBigInts + bigint->string conversion).
        const rawNoCast = await driver.query<{ transaction_id: string }>('SELECT "transaction_id" FROM "transaction" ORDER BY "transaction_id"');
        expect(rawNoCast.map(r => r.transaction_id).sort()).toEqual([id2, id1].sort());
    });

    it('blobText content & account.extend round-trip UTF-8 bytes incl. Chinese/emoji/newline/NUL and NULL', async () => {
        const driver = track(await createTestDriverWithSchema());
        const text = '中文备注 🎉🧋 👨‍👩‍👧‍👦\n第二行\r\n\u0000NUL 尾部 · café';
        const notes = buildNotesRow('5001', text);

        const q = upsertRowQuery('transaction_notes', notes);
        await driver.run(q.sql, q.params);

        const raw = await driver.query<Record<string, unknown>>('SELECT "content", typeof("content") AS "storage_type" FROM "transaction_notes"');
        expect(raw).toHaveLength(1);
        const r0 = first(raw);
        expect(r0['storage_type']).toBe('blob'); // stored as real SQLite BLOB, not TEXT
        const bytes = r0['content'];
        expect(bytes).toBeInstanceOf(Uint8Array);
        expect(Array.from(bytes as Uint8Array)).toEqual(Array.from(new TextEncoder().encode(text)));

        const selectedRaw = await driver.query<Record<string, unknown>>(selectAllRowsSql('transaction_notes'));
        const decoded = decodeList('transaction_notes', selectedRaw);
        expect(first(decoded)).toEqual(notes);
        expect(first(decoded)['content']).toBe(text);

        // account.extend BLOB (including non-ASCII JSON string and NULL).
        const extendText = '{"note":"扩展🚀\\n","zero":"\u0000"}';
        const account1 = buildRow('account', { account_id: '7001', name: '现金', currency: 'CNY', extend: extendText });
        const account2 = buildRow('account', { account_id: '7002', name: '信用卡', currency: 'USD', extend: null });
        await driver.run(upsertRowSql('account'), encodeRowDataToParams('account', account1));
        await driver.run(upsertRowSql('account'), encodeRowDataToParams('account', account2));
        const accDecoded = decodeList('account', await driver.query<Record<string, unknown>>(selectAllRowsSql('account')));
        expect(accDecoded).toHaveLength(2);
        const accById = new Map(accDecoded.map(r => [String(r['account_id']), r]));
        expect(accById.get('7001')?.['extend']).toBe(extendText);
        expect(accById.get('7002')?.['extend']).toBeNull();
        expect(accById.get('7001')).toEqual(account1);
        expect(accById.get('7002')).toEqual(account2);

        // Nullable content stays NULL too.
        await driver.run(upsertRowSql('transaction_notes'), encodeRowDataToParams('transaction_notes', buildNotesRow('5002', null)));
        const nullNote = await driver.query<Record<string, unknown>>(...paramsOfSelectRowByPk('transaction_notes', '5002'));
        expect(decodeRawRowToRowData('transaction_notes', first(nullNote))['content']).toBeNull();
    });

    it('bool columns store 1/0 and decode to true/false booleans', async () => {
        const driver = track(await createTestDriverWithSchema());
        const rowT = buildTransactionRow({ transaction_id: '11', deleted: true, hide_amount: true, scheduled_created: true });
        const rowF = buildTransactionRow({ transaction_id: '12', deleted: false, hide_amount: false, scheduled_created: false });
        await driver.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', rowT));
        await driver.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', rowF));

        const raw = await driver.query<Record<string, unknown>>('SELECT "deleted", "hide_amount", "scheduled_created" FROM "transaction" ORDER BY "transaction_id"');
        expect(first(raw)).toEqual({ deleted: 1, hide_amount: 1, scheduled_created: 1 });
        expect(raw[1]).toEqual({ deleted: 0, hide_amount: 0, scheduled_created: 0 });

        const decoded = decodeList('transaction', await driver.query<Record<string, unknown>>(selectAllRowsSql('transaction')));
        expect(first(decoded)['deleted']).toBe(true);
        expect(typeof first(decoded)['deleted']).toBe('boolean');
        expect(first(decoded)['hide_amount']).toBe(true);
        expect(first(decoded)['scheduled_created']).toBe(true);
        const secondRow = decoded[1];
        expect(secondRow?.['deleted']).toBe(false);
        expect(secondRow?.['hide_amount']).toBe(false);
        expect(secondRow?.['scheduled_created']).toBe(false);
    });

    it('upsert twice on same PK overwrites all non-PK fields and keeps exactly 1 row', async () => {
        const driver = track(await createTestDriverWithSchema());
        const firstVersion = buildTransactionRow({ transaction_id: '777', amount: 100, comment: '初版', deleted: false });
        const secondVersion = buildTransactionRow({
            transaction_id: '777',
            amount: 9999,
            comment: '覆盖版 ✅\n第二版',
            deleted: true,
            account_id: '999',
            geo_longitude: 0.0
        });

        await driver.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', firstVersion));
        await driver.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', secondVersion));

        const allRaw = await driver.query<Record<string, unknown>>(selectAllRowsSql('transaction'));
        expect(allRaw).toHaveLength(1);
        expect(decodeList('transaction', allRaw)).toEqual([secondVersion]);

        // Physical delete by PK.
        await driver.run(deleteRowByPkSql('transaction'), ['777']);
        expect(await driver.query(selectAllRowsSql('transaction'))).toHaveLength(0);
        await driver.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', firstVersion));
        const dq = deleteRowByPkQuery('transaction', '777');
        await driver.run(dq.sql, dq.params);
        expect(await driver.query(selectAllRowsSql('transaction'))).toHaveLength(0);
    });

    it('file-backed createNodeSqliteDriver(path) persists data after close and reopen', async () => {
        const path = tempDbPath();
        const d1 = track(createNodeSqliteDriver(path));
        await openAndMigrateViaSet(d1);
        const row = buildTransactionRow({ transaction_id: '9007199254740993', comment: '磁盘持久化' });
        await d1.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', row));
        await d1.close?.();

        const d2 = track(createNodeSqliteDriver(path));
        const rows = decodeList('transaction', await d2.query<Record<string, unknown>>(selectAllRowsSql('transaction')));
        expect(rows).toEqual([row]);
    });
});

function paramsOfSelectRowByPk(table: string, pk: string): [string, SqlValue[]] {
    const q = selectRowByPkQuery(table, pk);
    return [q.sql, q.params];
}

async function openAndMigrateViaSet(d: SqliteDriver): Promise<void> {
    resetLocalDatabaseForTests();
    await setLocalDatabaseDriver(d);
}

describe('driver withTransaction serialization & nesting/rollback semantics', () => {
    it('serializes 20 concurrent withTransaction callbacks even when each awaits tx.query then delays before writing', async () => {
        const driver = track(createNodeSqliteDriver());
        await openAndMigrateViaSet(driver);

        let activeBodies = 0;
        let maxActiveBodies = 0;

        const results = await Promise.all(Array.from({ length: 20 }, (_, i) => driver.withTransaction(async (tx: SqliteTx) => {
            activeBodies += 1;
            maxActiveBodies = Math.max(maxActiveBodies, activeBodies);
            try {
                const rows = await tx.query<{ v: number }>('SELECT "max_issued_seq" AS "v" FROM "sync_state" WHERE "id" = 1');
                const current = Number(first(rows).v);
                // Yield real macrotask time between read and write: without strict serialization
                // concurrent callers would read stale `current` and collide on `outbox.seq` PK.
                await tick(2);
                const next = current + 1;
                await tx.run('UPDATE "sync_state" SET "max_issued_seq" = ? WHERE "id" = 1', [next]);
                await tx.run(
                    'INSERT INTO "outbox" ("seq", "local_id", "client_session_id", "payload") VALUES (?, ?, ?, ?)',
                    [next, String(-(i + 1)), `session-${i}`, '{}']
                );
                return next;
            } finally {
                activeBodies -= 1;
            }
        })));

        expect(maxActiveBodies).toBe(1);
        expect(activeBodies).toBe(0);
        expect(results.slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

        const stateRows = await driver.query<{ v: number }>('SELECT "max_issued_seq" AS "v" FROM "sync_state" WHERE "id" = 1');
        expect(Number(first(stateRows).v)).toBe(20);
        const countRows = await driver.query<{ c: number }>('SELECT COUNT(*) AS "c" FROM "outbox"');
        expect(Number(first(countRows).c)).toBe(20);
    });

    it('rejects nested withTransaction with NestedTransactionError and rolls back outer writes cleanly', async () => {
        const driver = track(await createTestDriverWithSchema());
        const notes = buildNotesRow('8888', '外层未提交备注');
        const outerError = new Error('abort outer transaction');

        let caught: unknown;
        try {
            await driver.withTransaction(async (tx: SqliteTx) => {
                const q = upsertRowQuery('transaction_notes', notes);
                await tx.run(q.sql, q.params);
                await driver.withTransaction(async innerTx => {
                    await innerTx.run('SELECT 1');
                });
            });
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(NestedTransactionError);

        // Nested error propagated -> outer transaction rolled back its write.
        const remaining = await driver.query<Record<string, unknown>>(selectAllRowsSql('transaction_notes'));
        expect(remaining).toHaveLength(0);

        // A subsequent plain failure rolls back too and rethrows original error object.
        await driver.withTransaction(async tx => {
            const q = upsertRowQuery('transaction_notes', notes);
            await tx.run(q.sql, q.params);
        });
        expect(await driver.query(selectAllRowsSql('transaction_notes'))).toHaveLength(1);

        let plainCaught: unknown;
        try {
            await driver.withTransaction(async (tx: SqliteTx) => {
                await tx.run(deleteRowByPkSql('transaction_notes'), ['8888']);
                throw outerError;
            });
        } catch (err) {
            plainCaught = err;
        }
        expect(plainCaught).toBe(outerError);
        // DELETE was rolled back: row still exists.
        expect(await driver.query(selectAllRowsSql('transaction_notes'))).toHaveLength(1);
    });
});

describe('db/database.ts — driver registration & dbReady lifecycle', () => {
    it('resetLocalDatabaseForTests leaves a new getDbReady() promise pending until setLocalDatabaseDriver', async () => {
        resetLocalDatabaseForTests();
        const oldPromise = getDbReady();

        const dFirst = track(await createTestDriverWithSchema());
        resetLocalDatabaseForTests(dFirst);
        expect(await getDbReady()).toBe(dFirst);
        const resolvedFirstPromise = getDbReady();

        // Now reset without driver: brand-new pending promise, different identity from both previous promises.
        resetLocalDatabaseForTests();
        const pending = getDbReady();
        expect(pending).not.toBe(resolvedFirstPromise);
        expect(pending).not.toBe(oldPromise);
        expect(dbReady).toBe(pending);
        expect(getCurrentDriver()).toBeNull();

        let settledWith: SqliteDriver | null = null;
        let didReject = false;
        void pending.then(
            d => { settledWith = d; },
            () => { didReject = true; }
        );

        await Promise.resolve();
        await Promise.resolve();
        await tick(20);
        expect(settledWith).toBeNull();
        expect(didReject).toBe(false);

        // setLocalDatabaseDriver migrates a completely fresh, unmigrated driver before resolving pending promise.
        const fresh = track(createNodeSqliteDriver());
        await setLocalDatabaseDriver(fresh);
        await expect(pending).resolves.toBe(fresh);
        expect(await getDbReady()).toBe(fresh);
        expect(dbReady).toBe(getDbReady());
        expect(getCurrentDriver()).toBe(fresh);

        const uv = await fresh.query<{ user_version: number }>('PRAGMA user_version');
        expect(Number(first(uv).user_version)).toBe(CURRENT_USER_VERSION);
        const syncRows = await fresh.query<Record<string, unknown>>('SELECT * FROM "sync_state"');
        expect(syncRows).toHaveLength(1);
    });

    it('setLocalDatabaseDriver with an already-set promise updates current driver for future getDbReady calls', async () => {
        resetLocalDatabaseForTests();
        const d1 = track(await createTestDriverWithSchema());
        const d2 = track(await createTestDriverWithSchema());

        await setLocalDatabaseDriver(d1);
        expect(await getDbReady()).toBe(d1);
        expect(getCurrentDriver()).toBe(d1);

        await setLocalDatabaseDriver(d2);
        expect(getCurrentDriver()).toBe(d2);
        expect(await getDbReady()).toBe(d2);
    });

    it('resetLocalDatabaseForTests(d) resolves immediately without re-migrating d', async () => {
        resetLocalDatabaseForTests();
        const d = track(await createTestDriverWithSchema());
        resetLocalDatabaseForTests(d);
        expect(getCurrentDriver()).toBe(d);
        expect(await getDbReady()).toBe(d);
        expect(await dbReady).toBe(d);

        // A following setLocalDatabaseDriver still replaces readyPromise for future callers.
        const d2 = track(createNodeSqliteDriver());
        await setLocalDatabaseDriver(d2);
        expect(await getDbReady()).toBe(d2);
        expect(getCurrentDriver()).toBe(d2);
    });

    it('keeps readyPromise pending and currentDriver unset when migration fails', async () => {
        resetLocalDatabaseForTests();
        const real = track(createNodeSqliteDriver());
        const failing: SqliteDriver = {
            query: <T>(sql: string, params?: SqlValue[]): Promise<T[]> => real.query<T>(sql, params),
            run: (sql: string, params?: SqlValue[]): Promise<void> => real.run(sql, params),
            exec: (sql: string): Promise<void> => real.exec(sql),
            withTransaction: async <T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T> => {
                void fn;
                throw new Error('simulated migration failure');
            }
        };

        await expect(setLocalDatabaseDriver(failing)).rejects.toThrow('simulated migration failure');
        expect(getCurrentDriver()).toBeNull();

        const pending = getDbReady();
        let done = false;
        void pending.then(() => { done = true; });
        await tick(10);
        expect(done).toBe(false);

        const good = track(createNodeSqliteDriver());
        await setLocalDatabaseDriver(good);
        await expect(pending).resolves.toBe(good);
    });
});
