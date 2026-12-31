import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { getTableSpec, MIRROR_TABLE_NAMES, USER_WHITELIST_COLUMNS } from '../../db/columns.ts';
import type { ColumnSpec } from '../../db/columns.ts';
import { decodeRawRowToRowData, encodeRowDataToParams, selectAllRowsSql, selectRowByIdSql, upsertRowSql } from '../../db/codec.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { manifestKey, outboxKey } from '../../protocol/codec.ts';
import type { BootstrapEnvelope, Manifest, OutboxEnvelope, RowData } from '../../protocol/types.ts';
import {
    decodeBootstrapEnvelope,
    fetchAndDecodeBootstrap,
    fetchAndImportBootstrap,
    fetchManifest,
    importBootstrapEnvelope
} from '../bootstrap.ts';
import { rebuildOutboxFromBucket, recoverMaxIssuedSeq } from '../seqRecovery.ts';
import type { BucketListGetS3 } from '../seqRecovery.ts';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

const openDrivers: SqliteDriver[] = [];

afterEach(async () => {
    while (openDrivers.length > 0) {
        const driver = openDrivers.pop();
        if (driver) {
            await driver.close?.();
        }
    }
});

async function newDriver(): Promise<SqliteDriver> {
    const driver = await createTestDriverWithSchema();
    openDrivers.push(driver);
    return driver;
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
    return encoder.encode(text);
}

/** Compress text with Node 22's native `CompressionStream('gzip')` (starts reading before writing). */
async function gzipUtf8(text: string): Promise<Uint8Array> {
    const cs = new CompressionStream('gzip');
    const readP = new Response(cs.readable).arrayBuffer();
    void readP.catch(() => undefined);
    const writer = cs.writable.getWriter();
    try {
        await writer.write(utf8(text));
        await writer.close();
        const ab = await readP;
        return new Uint8Array(ab);
    } finally {
        writer.releaseLock();
    }
}

class MemoryS3 implements BucketListGetS3 {
    public readonly objects = new Map<string, Uint8Array>();
    public readonly getCalls: string[] = [];
    public readonly listCalls: string[] = [];
    public extraListResults: { key: string }[] | null = null;

    public async getObject(key: string): Promise<{ body: Uint8Array } | null> {
        this.getCalls.push(key);
        const body = this.objects.get(key);
        return body ? { body } : null;
    }

    public async listObjects(prefix: string): Promise<{ key: string }[]> {
        this.listCalls.push(prefix);
        if (this.extraListResults) {
            return this.extraListResults.filter(item => item.key.startsWith(prefix));
        }
        const out: { key: string }[] = [];
        for (const key of this.objects.keys()) {
            if (key.startsWith(prefix)) {
                out.push({ key });
            }
        }
        return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
}

function onlyRow<T>(rows: T[]): T {
    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (first === undefined) {
        throw new Error('Expected exactly 1 row, got none');
    }
    return first;
}

const KIND_DEFAULTS: Record<ColumnSpec['kind'], unknown> = {
    id: '0',
    int: 0,
    bool: false,
    text: '',
    blobText: ''
};

function defaultForColumn(col: ColumnSpec): unknown {
    if (col.pk) {
        return '1';
    }
    if (!col.notNull) {
        return null;
    }
    return KIND_DEFAULTS[col.kind];
}

function fullRow(table: string, overrides: RowData = {}): RowData {
    const spec = getTableSpec(table);
    const row: RowData = {};
    for (const col of spec.columns) {
        row[col.name] = defaultForColumn(col);
    }
    for (const [key, value] of Object.entries(overrides)) {
        row[key] = value;
    }
    return row;
}

async function insertMirrorRowDirect(driver: SqliteDriver, table: string, overrides: RowData): Promise<void> {
    await driver.run(upsertRowSql(table), encodeRowDataToParams(table, fullRow(table, overrides)));
}

function buildFixtureEnvelope(): BootstrapEnvelope {
    const tables: Record<string, RowData[]> = {
        'account': [
            fullRow('account', {
                'account_id': '9007199254740993',
                'uid': '42',
                'name': '现金账户 🏦',
                'currency': 'CNY',
                'balance': 123456,
                'extend': '扩展{"a":1}\n\u0000end',
                'unexpected_future_col': 'must-be-dropped'
            })
        ],
        'transaction_category': [fullRow('transaction_category', { 'category_id': '101', 'uid': '42', 'name': '餐饮', 'type': 1 })],
        'transaction_tag': [fullRow('transaction_tag', { 'tag_id': '201', 'uid': '42', 'name': '出差' })],
        'transaction_tag_group': [fullRow('transaction_tag_group', { 'tag_group_id': '301', 'uid': '42', 'name': '默认分组' })],
        'transaction_template': [fullRow('transaction_template', { 'template_id': '401', 'uid': '42', 'name': '模板A', 'tag_ids': '201' })],
        'transaction': [
            fullRow('transaction', {
                'transaction_id': '9007199254740993',
                'uid': '42',
                'account_id': '9007199254740993',
                'category_id': '101',
                'amount': 8800,
                'type': 2,
                'transaction_time': 1700000000123
            })
        ],
        'transaction_tag_index': [
            fullRow('transaction_tag_index', { 'tag_index_id': '601', 'uid': '42', 'tag_id': '201', 'transaction_id': '9007199254740993' })
        ],
        'transaction_notes': [
            fullRow('transaction_notes', {
                'transaction_id': '9007199254740993',
                'uid': '42',
                'content': '中文备注 🚀\n\u0000end'
            })
        ],
        'transaction_picture_info': [
            fullRow('transaction_picture_info', { 'picture_id': '701', 'transaction_id': '9007199254740993', 'uid': '42', 'picture_extension': 'jpg' })
        ],
        'user': [
            {
                ...fullRow('user', {
                    'uid': '42',
                    'username': 'alice',
                    'email': 'alice@example.com',
                    'nickname': 'Alice',
                    'default_currency': 'CNY'
                }),
                // Sensitive fields a corrupt/malicious envelope might try to sneak in:
                'password': 'top-secret-hash',
                'salt': 'top-secret-salt',
                'last_login_unix_time': 1700000000
            }
        ]
    };

    return {
        v: 1,
        epoch: 2,
        batchSeq: 50,
        lastChangesKey: 'changes/000000000050-1700000000000.json',
        createdAt: 1700000000,
        tables
    };
}

interface SyncStateRow {
    id: number;
    device_id: string;
    epoch: number;
    bootstrap_done: number;
    last_changes_key: string | null;
    last_batch_seq: number;
    max_issued_seq: number;
    last_pull_at: number | null;
    last_push_at: number | null;
    updated_at: number | null;
}

async function readSyncState(driver: SqliteDriver): Promise<SyncStateRow> {
    return onlyRow(await driver.query<SyncStateRow>('SELECT * FROM "sync_state" WHERE "id" = 1'));
}

async function readDecodedMirrorRows(driver: SqliteDriver, table: string): Promise<RowData[]> {
    const raw = await driver.query<Record<string, unknown>>(selectAllRowsSql(table));
    return raw.map(r => decodeRawRowToRowData(table, r));
}

async function snapshotAllMirrorTables(driver: SqliteDriver): Promise<Record<string, RowData[]>> {
    const snap: Record<string, RowData[]> = {};
    for (const table of MIRROR_TABLE_NAMES) {
        snap[table] = await readDecodedMirrorRows(driver, table);
    }
    return snap;
}

function makeOutboxEnvelope(overrides: Partial<OutboxEnvelope> & { seq: number }): OutboxEnvelope {
    const seq = overrides.seq;
    return {
        v: 1,
        epoch: 1,
        deviceId: 'dev-1',
        localId: `-${seq}`,
        relatedLocalId: null,
        clientSessionId: `csid-${seq}`,
        createdAt: 1700000000 + seq,
        payloadHash: `hash-${seq}`,
        ...overrides,
        payload: {
            type: 2,
            time: 1700000000 + seq,
            sourceAmount: '1000',
            clientSessionId: `csid-${seq}`,
            'pictureIds': [],
            ...(overrides.payload ?? {})
        }
    };
}

// ---------------------------------------------------------------------------
// fetchManifest / fetchAndDecodeBootstrap / decodeBootstrapEnvelope
// ---------------------------------------------------------------------------

describe('fetchManifest and bootstrap decoding', () => {
    it('GETs relative manifest.json, validates v/schemaVersion, and normalizes uid to string', async () => {
        const s3 = new MemoryS3();
        const manifest = {
            v: 1,
            uid: 123456789,
            epoch: 2,
            schemaVersion: 1,
            bootstrapKey: 'snapshot/bootstrap-1700000000000.json.gz',
            updatedAt: 1700000001
        };
        s3.objects.set(manifestKey(), utf8(JSON.stringify(manifest)));

        const result = await fetchManifest(s3);
        expect(result).toEqual({
            v: 1,
            uid: '123456789',
            epoch: 2,
            schemaVersion: 1,
            bootstrapKey: 'snapshot/bootstrap-1700000000000.json.gz',
            updatedAt: 1700000001
        });
        expect(s3.getCalls).toEqual(['manifest.json']);
    });

    it('throws a clear manifest + sync-daemon on Mac message when manifest is absent (404/null)', async () => {
        const s3 = new MemoryS3();
        try {
            await fetchManifest(s3);
            expect.unreachable('fetchManifest should reject when manifest is missing');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            expect(msg).toContain('manifest');
            expect(msg).toContain('Mac');
            expect(msg).toContain('sync-daemon');
        }
    });

    it('rejects unsupported v, unsupported schemaVersion, missing/empty bootstrapKey, bad epoch, and invalid JSON', async () => {
        const s3 = new MemoryS3();
        const valid = {
            v: 1,
            uid: '42',
            epoch: 1,
            schemaVersion: 1,
            bootstrapKey: 'snapshot/bootstrap-1700000000000.json.gz',
            updatedAt: 1700000001
        };

        const badVersions: Record<string, unknown>[] = [
            { ...valid, v: 2 },
            { ...valid, schemaVersion: 2 },
            { ...valid, schemaVersion: undefined },
            { ...valid, bootstrapKey: '' },
            { ...valid, bootstrapKey: 123 },
            { ...valid, epoch: 0 },
            { ...valid, epoch: 1.5 },
            { ...valid, epoch: '1' }
        ];
        for (const item of badVersions) {
            s3.objects.set(manifestKey(), utf8(JSON.stringify(item)));
            await expect(fetchManifest(s3)).rejects.toThrowError(/manifest/i);
        }

        // Unsupported v / schemaVersion messages explicitly mention client upgrade.
        s3.objects.set(manifestKey(), utf8(JSON.stringify({ ...valid, schemaVersion: 2 })));
        await expect(fetchManifest(s3)).rejects.toThrowError(/升级|upgrade|schema/i);

        s3.objects.set(manifestKey(), utf8('{not json'));
        await expect(fetchManifest(s3)).rejects.toThrowError(/manifest\.json/i);
    });

    it('decodes real gzip via DecompressionStream and accepts plain-JSON fallback via manifest or string key', async () => {
        const s3 = new MemoryS3();
        const env = buildFixtureEnvelope();
        const envJson = JSON.stringify(env);
        const gzKey = 'snapshot/bootstrap-1700000000000.json.gz';
        const plainKey = 'snapshot/bootstrap-plain.json';
        s3.objects.set(gzKey, await gzipUtf8(envJson));
        s3.objects.set(plainKey, utf8(envJson));

        const manifest: Manifest = {
            v: 1,
            uid: '42',
            epoch: 2,
            schemaVersion: 1,
            bootstrapKey: gzKey,
            updatedAt: 1700000001
        };

        const fromManifest = await fetchAndDecodeBootstrap(s3, manifest);
        expect(fromManifest.epoch).toBe(2);
        expect(fromManifest.batchSeq).toBe(50);
        expect(fromManifest.lastChangesKey).toBe(env.lastChangesKey);

        const fromStringKey = await fetchAndDecodeBootstrap(s3, plainKey);
        expect(fromStringKey).toEqual(fromManifest);
        expect(s3.getCalls).toEqual([gzKey, plainKey]);

        // Missing bootstrap object (GET null) rejects clearly.
        await expect(fetchAndDecodeBootstrap(s3, 'snapshot/missing.json.gz')).rejects.toThrowError(/not found/i);
        await expect(fetchAndDecodeBootstrap(s3, '')).rejects.toThrowError(/key/i);
    });

    it('rejects corrupt gzip and non-JSON gzip without hanging or leaking unhandled rejections', async () => {
        const corruptGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0xff, 0x00, 0x01, 0x02, 0x03]);
        await expect(decodeBootstrapEnvelope(corruptGzip)).rejects.toThrowError(/gunzip|bootstrap/i);

        const nonJsonGz = await gzipUtf8('this is not JSON {');
        await expect(decodeBootstrapEnvelope(nonJsonGz)).rejects.toThrowError(/JSON/i);
        await expect(decodeBootstrapEnvelope(new Uint8Array(0))).rejects.toThrowError();
    });

    it('handles multi-megabyte gzip payloads without backpressure deadlock', async () => {
        const env = buildFixtureEnvelope();
        const accounts = env.tables['account'];
        if (accounts && accounts[0]) {
            accounts[0]['comment'] = '长备注'.repeat(300000); // ~1.8MB UTF-8
        }
        const gz = await gzipUtf8(JSON.stringify(env));
        expect(gz[0]).toBe(0x1f);
        expect(gz[1]).toBe(0x8b);
        const decoded = await decodeBootstrapEnvelope(gz);
        expect(decoded.tables['account']?.[0]?.['comment']).toBe('长备注'.repeat(300000));
    });
});

// ---------------------------------------------------------------------------
// ① ② ③ bootstrap import semantics
// ---------------------------------------------------------------------------

describe('bootstrap import (验收 ①②③)', () => {
    it('① fetchAndImportBootstrap imports real gzip, uses envelope cursor (50, not LIST 99), exact >2^53 IDs, BLOB bytes, safe user cols', async () => {
        const driver = await newDriver();
        const s3 = new MemoryS3();
        const env = buildFixtureEnvelope();

        const manifest: Manifest = {
            v: 1,
            uid: '42',
            epoch: 2,
            schemaVersion: 1,
            bootstrapKey: 'snapshot/bootstrap-1700000000000.json.gz',
            updatedAt: 1700000001
        };
        s3.objects.set(manifestKey(), utf8(JSON.stringify(manifest)));
        s3.objects.set(manifest.bootstrapKey, await gzipUtf8(JSON.stringify(env)));

        // Bucket also contains a much newer changes batch (batchSeq=99) that must NOT be used as cursor.
        s3.objects.set('changes/000000000099-1700000099000.json', utf8(JSON.stringify({ v: 1, epoch: 2, batchSeq: 99, rows: [] })));
        s3.extraListResults = [{ key: 'changes/000000000099-1700000099000.json' }];

        const returned = await fetchAndImportBootstrap(driver, s3, { deviceId: 'dev-1' });
        expect(returned.batchSeq).toBe(50);
        expect(returned.epoch).toBe(2);

        // Cursor / epoch come strictly from envelope; no LIST was needed or performed.
        expect(s3.listCalls).toEqual([]);
        const st = await readSyncState(driver);
        expect(st.epoch).toBe(2);
        expect(st.last_batch_seq).toBe(50);
        expect(st.last_batch_seq).not.toBe(99);
        expect(st.last_changes_key).toBe('changes/000000000050-1700000000000.json');
        expect(st.bootstrap_done).toBe(1);
        expect(st.device_id).toBe('dev-1');
        expect(typeof st.last_pull_at).toBe('number');
        expect(st.last_pull_at ?? 0).toBeGreaterThan(0);

        // All 10 mirror tables imported their fixture rows.
        for (const table of MIRROR_TABLE_NAMES) {
            const rows = await readDecodedMirrorRows(driver, table);
            expect(rows, `mirror table ${table} should have 1 imported row`).toHaveLength(1);
        }

        // >2^53 ID round-trips as exact decimal string via selectRowByIdSql + decodeRawRowToRowData.
        const accRaw = await driver.query<Record<string, unknown>>(selectRowByIdSql('account'), ['9007199254740993']);
        const acc = decodeRawRowToRowData('account', onlyRow(accRaw));
        expect(acc['account_id']).toBe('9007199254740993');
        expect(acc['name']).toBe('现金账户 🏦');
        expect(acc['extend']).toBe('扩展{"a":1}\n\u0000end');
        expect(Object.prototype.hasOwnProperty.call(acc, 'unexpected_future_col')).toBe(false);

        const txRows = await driver.query<Record<string, unknown>>(selectRowByIdSql('transaction'), ['9007199254740993']);
        const txRow = decodeRawRowToRowData('transaction', onlyRow(txRows));
        expect(txRow['transaction_id']).toBe('9007199254740993');
        expect(txRow['amount']).toBe(8800);

        // notes.content BLOB string byte-for-byte identical.
        const notesRaw = onlyRow(await driver.query<Record<string, unknown>>(selectRowByIdSql('transaction_notes'), ['9007199254740993']));
        const notesDecoded = decodeRawRowToRowData('transaction_notes', notesRaw);
        expect(typeof notesDecoded['content']).toBe('string');
        expect(notesDecoded['content']).toBe('中文备注 🚀\n\u0000end');

        const blobRows = await driver.query<{ content: Uint8Array }>(
            'SELECT "content" FROM "transaction_notes" WHERE "transaction_id" = ?',
            ['9007199254740993']
        );
        const blobBytes = onlyRow(blobRows).content;
        expect(Array.from(blobBytes)).toEqual(Array.from(utf8('中文备注 🚀\n\u0000end')));

        // user table has no password/salt/last_login_unix_time columns at all (schema + whitelist + rows).
        const tableInfo = await driver.query<{ name: string }>('PRAGMA table_info("user")');
        const userColNames = tableInfo.map(c => c.name);
        for (const secret of ['password', 'salt', 'last_login_unix_time']) {
            expect(userColNames).not.toContain(secret);
            expect(USER_WHITELIST_COLUMNS).not.toContain(secret);
        }
        const rawUserRows = await driver.query<Record<string, unknown>>('SELECT * FROM "user"');
        const rawUser = onlyRow(rawUserRows);
        for (const secret of ['password', 'salt', 'last_login_unix_time']) {
            expect(Object.prototype.hasOwnProperty.call(rawUser, secret)).toBe(false);
        }
        expect(rawUser['username']).toBe('alice');
        expect(String(rawUser['uid'])).toBe('42');
        const userDecoded = decodeRawRowToRowData('user', onlyRow(await driver.query<Record<string, unknown>>(selectRowByIdSql('user'), ['42'])));
        expect(userDecoded['uid']).toBe('42');
    });

    it('fills missing non-PK columns with defaults, warns once on unknown tables, and preserves max_issued_seq', async () => {
        const driver = await newDriver();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 77 WHERE "id" = 1');

        const env = buildFixtureEnvelope();
        // Partial row: only PK and one field supplied; other columns must be defaulted.
        env.tables['account'] = [{ 'account_id': '12345', 'name': '部分行账户' }];
        env.tables['unknown_future_table'] = [{ 'whatever': 1 }];

        await importBootstrapEnvelope(driver, env, { deviceId: 'dev-1' });

        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(String(warnSpy.mock.calls[0]?.[0])).toContain('unknown_future_table');

        const acc = decodeRawRowToRowData('account', onlyRow(await driver.query<Record<string, unknown>>(selectAllRowsSql('account'))));
        expect(acc['account_id']).toBe('12345');
        expect(acc['name']).toBe('部分行账户');
        expect(acc['balance']).toBe(0);
        expect(acc['deleted']).toBe(false);
        expect(acc['comment']).toBe('');
        expect(acc['extend']).toBeNull();

        expect((await readSyncState(driver)).max_issued_seq).toBe(77);
    });

    it('② non-replace import on a DB with bootstrap_done=1 returns early and does NOT overwrite local data or cursor', async () => {
        const driver = await newDriver();
        const firstEnv = buildFixtureEnvelope();
        await importBootstrapEnvelope(driver, firstEnv, { deviceId: 'dev-1' });
        expect((await readSyncState(driver)).bootstrap_done).toBe(1);

        // Mutate local state after bootstrap to simulate real local progress / local edits.
        await driver.run('UPDATE "account" SET "name" = ? WHERE "account_id" = ?', ['本地修改后的账户', '9007199254740993']);
        await insertMirrorRowDirect(driver, 'account', { 'account_id': '8888', 'name': '本地新增账户' });
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 55 WHERE "id" = 1');
        const beforeState = await readSyncState(driver);
        const beforeTables = await snapshotAllMirrorTables(driver);

        const secondEnv = buildFixtureEnvelope();
        secondEnv.epoch = 9;
        secondEnv.batchSeq = 999;
        secondEnv.lastChangesKey = 'changes/000000000999-1700000999000.json';
        secondEnv.tables = { 'account': [fullRow('account', { 'account_id': '99999', 'name': '覆盖尝试账户' })] };

        await importBootstrapEnvelope(driver, secondEnv, { deviceId: 'dev-1' });
        // Also verify via fetchAndImportBootstrap with replaceExisting omitted.
        const s3 = new MemoryS3();
        s3.objects.set(manifestKey(), utf8(JSON.stringify({
            v: 1, uid: '42', epoch: 9, schemaVersion: 1,
            bootstrapKey: 'snapshot/bootstrap-1700000009999.json.gz', updatedAt: 1700000002
        })));
        s3.objects.set('snapshot/bootstrap-1700000009999.json.gz', await gzipUtf8(JSON.stringify(secondEnv)));
        await fetchAndImportBootstrap(driver, s3, { deviceId: 'dev-1' });

        expect(await readSyncState(driver)).toEqual(beforeState);
        expect(await snapshotAllMirrorTables(driver)).toEqual(beforeTables);
        const accs = await readDecodedMirrorRows(driver, 'account');
        expect(accs.map(a => a['account_id']).sort()).toEqual(['8888', '9007199254740993']);
    });

    it('③ replaceExisting:true wipes residual rows and replaces all mirror tables, including when bootstrap_done=1', async () => {
        const driver = await newDriver();
        await importBootstrapEnvelope(driver, buildFixtureEnvelope(), { deviceId: 'dev-1' });
        expect((await readSyncState(driver)).bootstrap_done).toBe(1);

        // Add residual local rows that are absent from the next bootstrap snapshot.
        await insertMirrorRowDirect(driver, 'account', { 'account_id': '77777', 'name': '旧库残留账户' });
        await insertMirrorRowDirect(driver, 'transaction', { 'transaction_id': '-8888', 'amount': 999 });
        await insertMirrorRowDirect(driver, 'transaction_tag', { 'tag_id': '99999', 'name': '残留标签' });
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 321 WHERE "id" = 1');

        const newEnv: BootstrapEnvelope = {
            v: 1,
            epoch: 3,
            batchSeq: 60,
            lastChangesKey: 'changes/000000000060-1700000060000.json',
            createdAt: 1700000060,
            tables: {
                'account': [fullRow('account', { 'account_id': '222333', 'name': '新纪元账户' })],
                'transaction': [], // explicitly empty -> old rows must be gone
                'user': [fullRow('user', { 'uid': '99', 'username': 'newuser' })]
                // remaining mirror tables omitted from envelope.tables -> also empty after replace
            }
        };

        await importBootstrapEnvelope(driver, newEnv, { deviceId: 'dev-1', replaceExisting: true });

        const st = await readSyncState(driver);
        expect(st.epoch).toBe(3);
        expect(st.last_batch_seq).toBe(60);
        expect(st.last_changes_key).toBe('changes/000000000060-1700000060000.json');
        expect(st.bootstrap_done).toBe(1);
        expect(st.max_issued_seq).toBe(321); // preserved across replace

        for (const table of MIRROR_TABLE_NAMES) {
            const rows = await readDecodedMirrorRows(driver, table);
            if (table === 'account') {
                expect(rows).toHaveLength(1);
                expect(rows[0]?.['account_id']).toBe('222333');
            } else if (table === 'user') {
                expect(rows).toHaveLength(1);
                expect(rows[0]?.['uid']).toBe('99');
            } else {
                expect(rows, `${table} residual rows must be wiped`).toHaveLength(0);
            }
        }
    });
});

// ---------------------------------------------------------------------------
// ④ recoverMaxIssuedSeq
// ---------------------------------------------------------------------------

describe('recoverMaxIssuedSeq (验收 ④)', () => {
    it('computes max(local, device_state, bucket outbox, extraLocalSeqs) + 100 and persists it', async () => {
        const driver = await newDriver();
        const s3 = new MemoryS3();
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 110 WHERE "id" = 1');

        // 1) device_state 404 (null), bucket max outbox seq = 130, local = 110 -> H = 130 -> newMax = 230.
        s3.objects.set('outbox/dev-1/000000000130.json', utf8('{}'));
        s3.objects.set('outbox/dev-1/000000000000.json', utf8('{}')); // seq=0 invalid key -> ignored
        s3.objects.set('outbox/dev-1/not-a-seq.json', utf8('{}')); // malformed key -> ignored
        s3.objects.set('outbox/dev-2/000000000999.json', utf8('{}')); // other device -> ignored

        const res1 = await recoverMaxIssuedSeq(driver, s3, { deviceId: 'dev-1' });
        expect(res1).toBe(230);
        const st1 = await readSyncState(driver);
        expect(st1.max_issued_seq).toBe(230);
        // Next allocatable seq = max_issued_seq + 1 (A06 formula; A06 not imported here).
        expect(st1.max_issued_seq + 1).toBe(231);
        expect(st1.max_issued_seq + 1).toBeGreaterThan(130);
        expect(s3.getCalls).toContain('device_state/dev-1.json');
        expect(s3.listCalls).toEqual(['outbox/dev-1/']);

        // 2) device_state.maxReplayedSeq = 300 (bucket still 130, local now 230) -> H = 300 -> newMax = 400.
        s3.objects.set('device_state/dev-1.json', utf8(JSON.stringify({
            v: 1, epoch: 1, deviceId: 'dev-1', maxReplayedSeq: 300, updatedAt: 1700000000
        })));
        const res2 = await recoverMaxIssuedSeq(driver, s3, { deviceId: 'dev-1' });
        expect(res2).toBe(400);
        const st2 = await readSyncState(driver);
        expect(st2.max_issued_seq).toBe(400);
        expect(st2.max_issued_seq + 1).toBe(401);
        expect(st2.max_issued_seq + 1).toBeGreaterThan(400);

        // 3) extraLocalSeqs raises high-water further: extra [500] -> H = 500 -> newMax = 600.
        const res3 = await recoverMaxIssuedSeq(driver, s3, { deviceId: 'dev-1', extraLocalSeqs: [500, -1, 1.5] });
        expect(res3).toBe(600);
        expect((await readSyncState(driver)).max_issued_seq).toBe(600);
        expect((await readSyncState(driver)).max_issued_seq + 1).toBeGreaterThan(500);
    });

    it('treats corrupt or invalid device_state as 0 with a warning, and rejects invalid deviceId', async () => {
        const driver = await newDriver();
        const s3 = new MemoryS3();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        s3.objects.set('device_state/dev-1.json', utf8('{broken-json'));
        expect(await recoverMaxIssuedSeq(driver, s3, { deviceId: 'dev-1' })).toBe(100);
        expect(warnSpy).toHaveBeenCalled();

        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 10 WHERE "id" = 1');
        s3.objects.set('device_state/dev-1.json', utf8(JSON.stringify({ maxReplayedSeq: -50 })));
        expect(await recoverMaxIssuedSeq(driver, s3, { deviceId: 'dev-1', extraLocalSeqs: [40] })).toBe(140);

        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 0 WHERE "id" = 1');
        s3.objects.set('device_state/dev-1.json', utf8(JSON.stringify({ maxReplayedSeq: '25' })));
        expect(await recoverMaxIssuedSeq(driver, s3, { deviceId: 'dev-1' })).toBe(125);

        await expect(recoverMaxIssuedSeq(driver, s3, { deviceId: 'bad:dev' })).rejects.toThrowError(/deviceId/);
    });
});

// ---------------------------------------------------------------------------
// ⑤ rebuildOutboxFromBucket (情形 B)
// ---------------------------------------------------------------------------

interface OutboxRowView {
    seq: number;
    epoch: number;
    op: string;
    local_id: string;
    related_local_id: string | null;
    client_session_id: string;
    status: string;
    pushed_once: number;
    payload: string;
    payload_hash: string;
    offline_pictures_json: string | null;
    req_time_sec: number;
    server_id: string | null;
    last_error: string | null;
    retry_count: number;
    pending_confirm: number;
    created_at: number;
    updated_at: number;
}

describe('rebuildOutboxFromBucket (情形 B, 验收 ⑤)', () => {
    it('inserts only missing seq rows with original seq/local_id and pushed/pushed_once=1, leaves existing rows and transaction Σ untouched', async () => {
        const driver = await newDriver();
        const s3 = new MemoryS3();

        // Pre-existing local outbox row at seq=120 with sentinel values that must never be overwritten.
        await driver.run(
            'INSERT INTO "outbox" (' +
            '"seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", "status", "pushed_once", ' +
            '"payload", "payload_hash", "req_time_sec", "retry_count", "pending_confirm"' +
            ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [120, 1, 'add_transaction', '-99', null, 'sentinel-csid-120', 'pending', 0, '{"sentinel":true}', 'sentinel-hash', 1700000100, 2, 1]
        );
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 100 WHERE "id" = 1');

        const env120 = makeOutboxEnvelope({
            seq: 120,
            localId: '-120',
            clientSessionId: 'csid-120',
            payload: { type: 2, time: 1700000120 }
        });
        const env121 = makeOutboxEnvelope({
            seq: 121,
            localId: '-121',
            relatedLocalId: '-122',
            clientSessionId: 'csid-121',
            createdAt: 1700000121,
            payloadHash: 'hash-121-special',
            offlinePictures: [
                { key: 'staging_pictures/dev-1/pic-uuid-1.jpg', sha256: 'deadbeef', ext: 'jpg', clientSessionId: 'csid-121' }
            ],
            payload: { type: 4, time: 1700000123, sourceAmount: '2500', pictureIds: ['should-be-cleared'] }
        });

        s3.objects.set(outboxKey('dev-1', 120), utf8(JSON.stringify(env120)));
        s3.objects.set(outboxKey('dev-1', 121), utf8(JSON.stringify(env121)));
        // Other device & malformed keys must be ignored by prefix + parseOutboxKey.
        s3.objects.set(outboxKey('dev-2', 155), utf8(JSON.stringify({ ...env121, deviceId: 'dev-2', seq: 155 })));
        s3.objects.set('outbox/dev-1/invalid-name.json', utf8('{}'));

        const inserted = await rebuildOutboxFromBucket(driver, s3, { deviceId: 'dev-1', epoch: 3 });
        expect(inserted).toBe(1);
        expect(s3.listCalls).toEqual(['outbox/dev-1/']);
        expect(s3.getCalls).toEqual([outboxKey('dev-1', 120), outboxKey('dev-1', 121)]);

        const allRows = await driver.query<OutboxRowView>('SELECT * FROM "outbox" ORDER BY "seq" ASC');
        expect(allRows.map(r => r.seq)).toEqual([120, 121]);

        // Existing seq=120 row untouched in every field.
        const row120 = onlyRow(allRows.filter(r => r.seq === 120));
        expect(row120.local_id).toBe('-99');
        expect(row120.status).toBe('pending');
        expect(row120.pushed_once).toBe(0);
        expect(row120.payload).toBe('{"sentinel":true}');
        expect(row120.client_session_id).toBe('sentinel-csid-120');
        expect(row120.payload_hash).toBe('sentinel-hash');

        // Newly inserted seq=121 row rebuilt with original seq and envelope fields.
        const row121 = onlyRow(allRows.filter(r => r.seq === 121));
        expect(row121.seq).toBe(121);
        expect(row121.epoch).toBe(3);
        expect(row121.op).toBe('add_transfer'); // payload.type === 4
        expect(row121.local_id).toBe('-121');
        expect(row121.related_local_id).toBe('-122');
        expect(row121.client_session_id).toBe('csid-121');
        expect(row121.status).toBe('pushed');
        expect(row121.pushed_once).toBe(1);
        expect(row121.pending_confirm).toBe(0);
        expect(row121.retry_count).toBe(0);
        expect(row121.last_error).toBeNull();
        expect(row121.payload_hash).toBe('hash-121-special');
        expect(row121.req_time_sec).toBe(1700000123);
        expect(row121.created_at).toBe(1700000121); // Unix seconds from envelope.createdAt
        expect(typeof row121.updated_at).toBe('number');
        expect(row121.updated_at).toBeGreaterThan(0);
        expect(row121.server_id).toBeNull();

        const parsedPayload = JSON.parse(row121.payload) as Record<string, unknown>;
        expect(parsedPayload['pictureIds']).toEqual([]);
        expect(parsedPayload['sourceAmount']).toBe('2500');
        expect(parsedPayload['time']).toBe(1700000123);

        expect(row121.offline_pictures_json).not.toBeNull();
        const localPics = JSON.parse(row121.offline_pictures_json ?? '[]') as Record<string, unknown>[];
        expect(localPics).toHaveLength(1);
        expect(localPics[0]).toEqual({
            key: 'staging_pictures/dev-1/pic-uuid-1.jpg',
            sha256: 'deadbeef',
            ext: 'jpg',
            clientSessionId: 'csid-121',
            localPath: '',
            uploaded: true
        });
        expect(localPics[0]?.['uploaded']).toBe(true);

        // NEVER fabricates local `transaction` mirror rows -> Σ unchanged (0 rows for recovered local_ids).
        const txCountAll = onlyRow(await driver.query<{ c: number }>('SELECT COUNT(*) AS c FROM "transaction"'));
        expect(Number(txCountAll.c)).toBe(0);
        const txCountForLocalIds = onlyRow(
            await driver.query<{ c: number }>('SELECT COUNT(*) AS c FROM "transaction" WHERE "transaction_id" IN (?, ?)', ['-121', '-122'])
        );
        expect(Number(txCountForLocalIds.c)).toBe(0);

        const st = await readSyncState(driver);
        expect(st.max_issued_seq).toBeGreaterThanOrEqual(121);

        // Idempotent re-run: 0 new rows, and max_issued_seq never lowered.
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 999 WHERE "id" = 1');
        expect(await rebuildOutboxFromBucket(driver, s3, { deviceId: 'dev-1', epoch: 3 })).toBe(0);
        expect((await readSyncState(driver)).max_issued_seq).toBe(999);
    });

    it('skips bad/mismatched envelopes per item with warnings and maps normal add_transaction rows', async () => {
        const driver = await newDriver();
        const s3 = new MemoryS3();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 1000 WHERE "id" = 1');

        const good = makeOutboxEnvelope({
            seq: 200,
            deviceId: 'dev-1',
            localId: '-200',
            relatedLocalId: null,
            clientSessionId: 'csid-200',
            payload: { type: 3, time: 1700000200 }
        });
        s3.objects.set(outboxKey('dev-1', 200), utf8(JSON.stringify(good)));
        // Key seq != envelope seq -> skipped.
        s3.objects.set(outboxKey('dev-1', 201), utf8(JSON.stringify({ ...good, seq: 999 })));
        // Envelope deviceId != local deviceId -> skipped.
        s3.objects.set(outboxKey('dev-1', 202), utf8(JSON.stringify({ ...good, seq: 202, deviceId: 'other-device' })));
        // Corrupt JSON -> skipped without aborting the whole rebuild.
        s3.objects.set(outboxKey('dev-1', 203), utf8('{corrupt-json'));

        const inserted = await rebuildOutboxFromBucket(driver, s3, { deviceId: 'dev-1', epoch: 2 });
        expect(inserted).toBe(1);
        expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

        const row = onlyRow(await driver.query<OutboxRowView>('SELECT * FROM "outbox"'));
        expect(row.seq).toBe(200);
        expect(row.op).toBe('add_transaction'); // payload.type !== 4
        expect(row.local_id).toBe('-200');
        expect(row.related_local_id).toBeNull();
        expect(row.req_time_sec).toBe(1700000200);
        expect(row.offline_pictures_json).toBeNull();
        expect((await readSyncState(driver)).max_issued_seq).toBe(1000); // MAX never lowers existing high-water
    });
});

// ---------------------------------------------------------------------------
// ⑥ malformed envelope rejection and mid-import rollback
// ---------------------------------------------------------------------------

describe('malformed envelopes and atomic rollback (验收 ⑥)', () => {
    it('importBootstrapEnvelope rejects invalid epoch/batchSeq/tables/v/lastChangesKey/deviceId without changing local state', async () => {
        const driver = await newDriver();
        await insertMirrorRowDirect(driver, 'account', { 'account_id': '777', 'name': '保留账户' });
        await driver.run(
            'UPDATE "sync_state" SET "epoch" = 1, "bootstrap_done" = 0, "last_batch_seq" = 12, "last_changes_key" = ?, "max_issued_seq" = 33 WHERE "id" = 1',
            ['changes/000000000012-1700000000000.json']
        );
        const beforeState = await readSyncState(driver);
        const beforeTables = await snapshotAllMirrorTables(driver);

        const base = buildFixtureEnvelope();
        const invalidPatches: Record<string, unknown>[] = [
            { 'epoch': '2' },
            { 'epoch': 1.5 },
            { 'epoch': null },
            { 'batchSeq': '50' },
            { 'batchSeq': 1.25 },
            { 'lastChangesKey': 12345 },
            { 'lastChangesKey': null },
            { 'tables': [] },
            { 'tables': null },
            { 'tables': 'nope' },
            { 'v': 2 },
            { 'v': 0 },
            { 'tables': { 'account': 'not-an-array' } }
        ];
        for (const patch of invalidPatches) {
            const merged: Record<string, unknown> = { ...base, ...patch };
            const bad = merged as unknown as BootstrapEnvelope;
            await expect(importBootstrapEnvelope(driver, bad, { deviceId: 'dev-1' })).rejects.toThrowError();
        }

        // Missing `tables` key entirely.
        const missingTables: Record<string, unknown> = { ...base };
        delete missingTables['tables'];
        await expect(
            importBootstrapEnvelope(driver, missingTables as unknown as BootstrapEnvelope, { deviceId: 'dev-1' })
        ).rejects.toThrowError();

        // Invalid deviceId (`:` / empty / `/`) must be rejected even with replaceExisting: true.
        for (const deviceId of ['dev:1', '', 'dev/1']) {
            await expect(importBootstrapEnvelope(driver, base, { deviceId, replaceExisting: true })).rejects.toThrowError(/deviceId/);
        }

        expect(await readSyncState(driver)).toEqual(beforeState);
        expect(await snapshotAllMirrorTables(driver)).toEqual(beforeTables);
    });

    it('fetchAndDecodeBootstrap and decodeBootstrapEnvelope reject decompressed envelopes with bad epoch/tables/v', async () => {
        const s3 = new MemoryS3();
        const base = buildFixtureEnvelope();
        const badCases: Record<string, unknown>[] = [
            { 'epoch': 'two' },
            { 'epoch': 3.14 },
            { 'tables': [1, 2, 3] },
            { 'tables': null },
            { 'v': 2 },
            { 'batchSeq': '50' },
            { 'lastChangesKey': 99 }
        ];

        for (let i = 0; i < badCases.length; i++) {
            const merged: Record<string, unknown> = { ...base, ...badCases[i] };
            const gz = await gzipUtf8(JSON.stringify(merged));
            await expect(decodeBootstrapEnvelope(gz)).rejects.toThrowError();

            const key = `snapshot/bad-${i}.json.gz`;
            s3.objects.set(key, gz);
            await expect(fetchAndDecodeBootstrap(s3, key)).rejects.toThrowError();
        }

        // Also plain-JSON (non-gzip magic) body with `tables` missing entirely:
        const noTables: Record<string, unknown> = { ...base };
        delete noTables['tables'];
        await expect(decodeBootstrapEnvelope(utf8(JSON.stringify(noTables)))).rejects.toThrowError(/tables/);
    });

    it('rolls back table clears, earlier-table upserts, and sync_state updates when a later table fails mid-import', async () => {
        const driver = await newDriver();

        // Pre-existing local rows and sync_state (bootstrap_done=1).
        await insertMirrorRowDirect(driver, 'account', { 'account_id': '777', 'name': '原有账户-不可丢' });
        await insertMirrorRowDirect(driver, 'transaction', { 'transaction_id': '888', 'amount': 1234 });
        await insertMirrorRowDirect(driver, 'user', { 'uid': '999', 'username': 'origuser' });
        await driver.run(
            'UPDATE "sync_state" SET "epoch" = 1, "bootstrap_done" = 1, "last_batch_seq" = 44, "last_changes_key" = ?, ' +
            '"max_issued_seq" = 66, "last_pull_at" = 111, "updated_at" = 222 WHERE "id" = 1',
            ['changes/000000000044-1700000000000.json']
        );

        const beforeState = await readSyncState(driver);
        const beforeTables = await snapshotAllMirrorTables(driver);

        // `user` is LAST in MIRROR_TABLE_NAMES, so all 9 earlier mirror tables get DELETEd and UPSERTed
        // before `user`'s invalid PK (`uid: 'not-a-number'`) makes encodeRowDataToParams throw inside tx.
        expect(MIRROR_TABLE_NAMES[MIRROR_TABLE_NAMES.length - 1]).toBe('user');
        const tables: Record<string, RowData[]> = {};
        for (let i = 0; i < MIRROR_TABLE_NAMES.length; i++) {
            const table = MIRROR_TABLE_NAMES[i];
            if (!table) {
                continue;
            }
            tables[table] = [fullRow(table, {
                [getTableSpec(table).pkCol]: String(500001 + i)
            })];
        }
        tables['user'] = [fullRow('user', { 'uid': 'not-a-number', 'username': '坏PK行' })];

        const badEnv: BootstrapEnvelope = {
            v: 1,
            epoch: 99,
            batchSeq: 999,
            lastChangesKey: 'changes/000000000999-1700000999000.json',
            createdAt: 1700000999,
            tables
        };

        await expect(
            importBootstrapEnvelope(driver, badEnv, { deviceId: 'dev-1', replaceExisting: true })
        ).rejects.toThrowError(/id value|Invalid id/i);

        // Everything — including the DELETEs from replaceExisting and sync_state — was rolled back.
        expect(await readSyncState(driver)).toEqual(beforeState);
        expect(await snapshotAllMirrorTables(driver)).toEqual(beforeTables);

        // Also verify non-replace failure on bootstrap_done=0 DB leaves bootstrap_done=0 and no new rows.
        await driver.run('UPDATE "sync_state" SET "bootstrap_done" = 0, "epoch" = 1 WHERE "id" = 1');
        await driver.run('UPDATE "account" SET "name" = ? WHERE "account_id" = ?', ['原有账户-不可丢', '777']);
        const beforeTables2 = await snapshotAllMirrorTables(driver);
        await driver.run('UPDATE "sync_state" SET "last_changes_key" = ? WHERE "id" = 1', ['changes/000000000044-1700000000000.json']);
        const beforeState2 = await readSyncState(driver);

        await expect(
            importBootstrapEnvelope(driver, badEnv, { deviceId: 'dev-1' })
        ).rejects.toThrowError();

        expect(await readSyncState(driver)).toEqual(beforeState2);
        expect(await snapshotAllMirrorTables(driver)).toEqual(beforeTables2);
    });
});
