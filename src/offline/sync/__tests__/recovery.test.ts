import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { getTableSpec } from '../../db/columns.ts';
import type { ColumnSpec } from '../../db/columns.ts';
import { encodeRowDataToParams, upsertRowSql } from '../../db/codec.ts';
import type { TransactionCreateRequest } from '../../../models/transaction.ts';
import { computeLocalBalance } from '../../repo/balance.ts';
import { ackKey, manifestKey, outboxKey } from '../../protocol/codec.ts';
import type { BootstrapEnvelope, Manifest, RowData } from '../../protocol/types.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { createLocalTransaction } from '../../outbox/create.ts';
import { pushConfirm } from '../pushConfirm.ts';
import type { S3Client } from '../s3Types.ts';
import { performEpochRebootstrap, isEpochTransitionInProgress, resolveQuarantinedTask, setEpochTransitionInProgress } from '../recovery.ts';
import {
    bindExistingServerTransaction,
    discardOrphanPushedOutbox,
    listCloudRestoredOutboxTasks,
    listOrphanPushedCandidates,
    recoverAfterFullDbRestore
} from '../recoverInstall.ts';

const DEVICE_ID = 'dev-test-1';
const ACCOUNT_ID = '1001';
const CATEGORY_ID = '101';
const TAG_ID = '201';
const NOW_SEC = Math.floor(Date.now() / 1000);

const encoder = new TextEncoder();

const openDrivers: SqliteDriver[] = [];

afterEach(async () => {
    setEpochTransitionInProgress(false);
    vi.useRealTimers();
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

async function gzipUtf8(text: string): Promise<Uint8Array> {
    const cs = new CompressionStream('gzip');
    const readP = new Response(cs.readable).arrayBuffer();
    void readP.catch(() => undefined);
    const writer = cs.writable.getWriter();
    try {
        await writer.write(encoder.encode(text));
        await writer.close();
        return new Uint8Array(await readP);
    } finally {
        writer.releaseLock();
    }
}

const KIND_DEFAULTS: Record<ColumnSpec['kind'], unknown> = {
    id: '0',
    int: 0,
    bool: false,
    text: '',
    blobText: ''
};

function fullRow(table: string, overrides: RowData = {}): RowData {
    const spec = getTableSpec(table);
    const row: RowData = {};
    for (const col of spec.columns) {
        row[col.name] = col.pk ? '1' : (col.notNull ? KIND_DEFAULTS[col.kind] : null);
    }
    return { ...row, ...overrides };
}

async function insertMirrorRow(driver: SqliteDriver, table: string, overrides: RowData): Promise<void> {
    await driver.run(upsertRowSql(table), encodeRowDataToParams(table, fullRow(table, overrides)));
}

class FakeS3 implements S3Client {
    public readonly objects = new Map<string, Uint8Array>();
    public readonly putCalls: string[] = [];
    public failGetKeyPrefix: string | null = null;

    public async getObject(key: string): Promise<{ body: Uint8Array } | null> {
        if (this.failGetKeyPrefix !== null && key.startsWith(this.failGetKeyPrefix)) {
            throw new Error(`Simulated network GET failure for ${key}`);
        }
        const body = this.objects.get(key);
        return body ? { body: new Uint8Array(body) } : null;
    }

    public async putObject(key: string, body: Uint8Array | string): Promise<{ status: number }> {
        this.putCalls.push(key);
        this.objects.set(key, typeof body === 'string' ? encoder.encode(body) : new Uint8Array(body));
        return { status: 200 };
    }

    public async deleteObject(key: string): Promise<void> {
        this.objects.delete(key);
    }

    public async listObjects(prefix: string): Promise<{ key: string }[]> {
        return Array.from(this.objects.keys())
            .filter(k => k.startsWith(prefix))
            .sort()
            .map(key => ({ key }));
    }
}

function makePayload(overrides: Partial<TransactionCreateRequest> = {}): TransactionCreateRequest {
    return {
        type: 3, // EXPENSE
        categoryId: CATEGORY_ID,
        time: 1700000100,
        utcOffset: 480,
        sourceAccountId: ACCOUNT_ID,
        destinationAccountId: '0',
        sourceAmount: 2500,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [TAG_ID],
        pictureIds: [],
        comment: 'old lunch',
        notes: 'old note',
        clientSessionId: 'csid-original-1',
        ...overrides
    };
}

function makeSnapshotEnvelope(overrides: Partial<BootstrapEnvelope> = {}): BootstrapEnvelope {
    return {
        v: 1,
        epoch: 2,
        batchSeq: 88,
        lastChangesKey: 'changes/000000000088-1700000500000.json',
        createdAt: NOW_SEC,
        tables: {
            'user': [fullRow('user', { 'uid': '42', 'username': 'alice', 'nickname': 'Alice' })],
            'account': [fullRow('account', { 'account_id': ACCOUNT_ID, 'uid': '42', 'name': 'Wallet', 'currency': 'CNY', 'balance': 50000 })],
            'transaction_category': [fullRow('transaction_category', { 'category_id': CATEGORY_ID, 'uid': '42', 'name': 'Food', 'type': 1 })],
            'transaction_tag': [fullRow('transaction_tag', { 'tag_id': TAG_ID, 'uid': '42', 'name': 'Trip' })],
            'transaction': [fullRow('transaction', {
                'transaction_id': '5001',
                'uid': '42',
                'account_id': ACCOUNT_ID,
                'category_id': CATEGORY_ID,
                'amount': 50000,
                'type': 2,
                'transaction_time': 1700000500000
            })]
        },
        ...overrides
    };
}

function putManifest(s3: FakeS3, manifest: Partial<Manifest> & { epoch: number; bootstrapKey: string }): void {
    const full: Manifest = {
        v: 1,
        uid: '42',
        schemaVersion: 1,
        updatedAt: NOW_SEC,
        ...manifest
    };
    s3.objects.set(manifestKey(), encoder.encode(JSON.stringify(full)));
}

async function setupLocalCatalogMirror(driver: SqliteDriver): Promise<void> {
    await insertMirrorRow(driver, 'user', { 'uid': '42', 'username': 'alice' });
    await insertMirrorRow(driver, 'account', { 'account_id': ACCOUNT_ID, 'uid': '42', 'name': 'Wallet', 'currency': 'CNY' });
    await insertMirrorRow(driver, 'transaction_category', { 'category_id': CATEGORY_ID, 'uid': '42', 'name': 'Food', 'type': 1 });
    await insertMirrorRow(driver, 'transaction_tag', { 'tag_id': TAG_ID, 'uid': '42', 'name': 'Trip' });
    await driver.run('UPDATE "sync_state" SET "device_id" = ?, "epoch" = 1, "bootstrap_done" = 1 WHERE "id" = 1', [DEVICE_ID]);
}

interface SeedOutboxInput {
    seq: number;
    status: 'pending' | 'pushed' | 'failed' | 'acked' | 'abandoned';
    localId: string;
    relatedLocalId?: string | null;
    payload?: TransactionCreateRequest;
    lastError?: string | null;
    pendingConfirm?: number;
    pushedOnce?: number;
    updatedAt?: number;
    offlinePicturesJson?: string | null;
}

async function seedOutboxRow(driver: SqliteDriver, input: SeedOutboxInput): Promise<void> {
    const payload = input.payload ?? makePayload({ clientSessionId: `csid-${input.seq}` });
    await driver.run(
        'INSERT INTO "outbox" (' +
        '"seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", "status", "pushed_once", ' +
        '"payload", "payload_hash", "offline_pictures_json", "req_time_sec", "server_id", "last_error", "retry_count", ' +
        '"pending_confirm", "created_at", "updated_at"' +
        ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
            input.seq,
            1,
            payload.type === 4 ? 'add_transfer' : 'add_transaction',
            input.localId,
            input.relatedLocalId ?? null,
            payload.clientSessionId,
            input.status,
            input.pushedOnce ?? (input.status === 'pending' ? 0 : 1),
            JSON.stringify(payload),
            `hash-${input.seq}`,
            input.offlinePicturesJson ?? null,
            payload.time,
            input.status === 'acked' ? '7000' : null,
            input.lastError ?? null,
            0,
            input.pendingConfirm ?? 0,
            NOW_SEC - 5000,
            input.updatedAt ?? (NOW_SEC - 1200)
        ]
    );
}

async function getOutboxRow(driver: SqliteDriver, seq: number): Promise<Record<string, unknown>> {
    const rows = await driver.query<Record<string, unknown>>('SELECT * FROM "outbox" WHERE "seq" = ?', [seq]);
    expect(rows).toHaveLength(1);
    return rows[0]!;
}

describe('performEpochRebootstrap — 情形 C (D25 epoch gate)', () => {
    it('① quarantines pending/pushed, rebuilds mirror & sync_state from envelope, clears deferred/id_map, sends 0 confirms, raises max_issued_seq', async () => {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 40 WHERE "id" = 1');

        // Local temporary X1 row for pending task (expense 2500 on account 1001).
        await insertMirrorRow(driver, 'transaction', {
            'transaction_id': '-11', 'uid': '42', 'account_id': ACCOUNT_ID, 'category_id': CATEGORY_ID,
            'amount': 2500, 'type': 3, 'transaction_time': 1700000100000, 'related_id': '0'
        });
        await insertMirrorRow(driver, 'transaction_tag_index', {
            'tag_index_id': '-21', 'transaction_id': '-11', 'tag_id': TAG_ID, 'uid': '42', 'transaction_time': 1700000100000
        });
        await insertMirrorRow(driver, 'transaction_notes', { 'transaction_id': '-11', 'uid': '42', 'content': 'draft' });

        const pendingPayload = makePayload({ time: 1700000100, sourceAmount: 2500, clientSessionId: 'csid-pend' });
        const pushedPayload = makePayload({ time: 1700000200, sourceAmount: 1200, clientSessionId: 'csid-push' });
        await seedOutboxRow(driver, { seq: 10, status: 'pending', localId: '-11', payload: pendingPayload, pendingConfirm: 1 });
        await seedOutboxRow(driver, { seq: 11, status: 'pushed', localId: '-12', payload: pushedPayload, pendingConfirm: 1 });
        await seedOutboxRow(driver, { seq: 12, status: 'failed', localId: '-13', lastError: 'server_rejected', pendingConfirm: 1 });
        await seedOutboxRow(driver, { seq: 13, status: 'acked', localId: '-14', pendingConfirm: 1 });

        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "batch_key", "replay_ref") VALUES (?, ?, ?, ?)',
            ['transaction', '999', 'changes/k', `${DEVICE_ID}:10`]
        );
        await driver.run('INSERT INTO "id_map" ("local_id", "server_id") VALUES (?, ?)', ['-14', '7000']);

        const s3 = new FakeS3();
        const envelope = makeSnapshotEnvelope({ epoch: 2, batchSeq: 88 });
        s3.objects.set('snapshot/bootstrap-200.json.gz', await gzipUtf8(JSON.stringify(envelope)));
        putManifest(s3, { epoch: 2, bootstrapKey: 'snapshot/bootstrap-200.json.gz' });

        const res = await performEpochRebootstrap(driver, s3, { deviceId: DEVICE_ID });
        expect(res.quarantinedCount).toBe(2);
        expect(isEpochTransitionInProgress()).toBe(false);

        const pRow = await getOutboxRow(driver, 10);
        const pushRow = await getOutboxRow(driver, 11);
        for (const [row, orig] of [[pRow, pendingPayload], [pushRow, pushedPayload]] as const) {
            expect(row['status']).toBe('abandoned');
            expect(row['last_error']).toBe('epoch_reset_quarantine');
            expect(Number(row['pending_confirm'])).toBe(0);
            expect(row['payload']).toBe(JSON.stringify(orig));
        }
        expect(String(pRow['local_id'])).toBe('-11');
        expect(String(pushRow['local_id'])).toBe('-12');

        const failedRow = await getOutboxRow(driver, 12);
        expect(failedRow['status']).toBe('failed');
        expect(Number(failedRow['pending_confirm'])).toBe(0);
        const ackedRow = await getOutboxRow(driver, 13);
        expect(ackedRow['status']).toBe('acked');
        expect(Number(ackedRow['pending_confirm'])).toBe(0);

        // Old temporary X1 cleared; local Σ equals ONLY the new bootstrap snapshot income (+50000).
        const tempRows = await driver.query('SELECT "transaction_id" FROM "transaction" WHERE "transaction_id" = -11');
        expect(tempRows).toHaveLength(0);
        expect(await computeLocalBalance(driver, ACCOUNT_ID)).toBe('50000');

        const state = (await driver.query<Record<string, unknown>>('SELECT * FROM "sync_state" WHERE "id" = 1'))[0]!;
        expect(Number(state['epoch'])).toBe(2);
        expect(Number(state['last_batch_seq'])).toBe(88);
        expect(state['last_changes_key']).toBe(envelope.lastChangesKey);
        expect(Number(state['bootstrap_done'])).toBe(1);
        expect(Number(state['max_issued_seq'])).toBeGreaterThan(13);

        expect(await driver.query('SELECT * FROM "deferred_replay"')).toHaveLength(0);
        expect(await driver.query('SELECT * FROM "id_map"')).toHaveLength(0);

        // pushConfirm must find zero pending_confirm rows in current epoch -> zero PUTs.
        const putSpy = vi.fn(async () => ({ status: 200 }));
        const confirmRes = await pushConfirm(driver, { putObject: putSpy }, { deviceId: DEVICE_ID });
        expect(confirmRes.sent).toBe(false);
        expect(putSpy).not.toHaveBeenCalled();
        expect(s3.putCalls).toHaveLength(0);
    });

    it('② network bootstrap failure leaves local DB & cursors untouched and flag false; also rejects equal epoch without writes', async () => {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);
        await seedOutboxRow(driver, { seq: 3, status: 'pending', localId: '-3', pendingConfirm: 1 });

        const beforeOutbox = await driver.query('SELECT * FROM "outbox" ORDER BY "seq"');
        const beforeState = await driver.query('SELECT * FROM "sync_state"');

        const s3 = new FakeS3();
        putManifest(s3, { epoch: 2, bootstrapKey: 'snapshot/missing-or-failing.json.gz' });
        s3.failGetKeyPrefix = 'snapshot/';

        await expect(performEpochRebootstrap(driver, s3, { deviceId: DEVICE_ID })).rejects.toThrow(/Simulated network GET failure/);
        expect(isEpochTransitionInProgress()).toBe(false);
        expect(await driver.query('SELECT * FROM "outbox" ORDER BY "seq"')).toEqual(beforeOutbox);
        expect(await driver.query('SELECT * FROM "sync_state"')).toEqual(beforeState);

        s3.failGetKeyPrefix = null;
        // Put a bootstrap whose GET returns corrupt gzip to exercise decode failure path too.
        s3.objects.set('snapshot/missing-or-failing.json.gz', new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff]));
        await expect(performEpochRebootstrap(driver, s3, { deviceId: DEVICE_ID })).rejects.toThrow();
        expect(isEpochTransitionInProgress()).toBe(false);
        expect(await driver.query('SELECT * FROM "outbox" ORDER BY "seq"')).toEqual(beforeOutbox);

        // Same epoch -> refused with zero changes.
        putManifest(s3, { epoch: 1, bootstrapKey: 'snapshot/missing-or-failing.json.gz' });
        await expect(performEpochRebootstrap(driver, s3, { deviceId: DEVICE_ID })).rejects.toThrow(/equals local/);
        expect(isEpochTransitionInProgress()).toBe(false);
        expect(await driver.query('SELECT * FROM "outbox" ORDER BY "seq"')).toEqual(beforeOutbox);
    });

    it('② crash after step-2 transaction commit is re-entrant on rerun (abandoned rows not reverted)', async () => {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);
        await seedOutboxRow(driver, { seq: 21, status: 'pending', localId: '-21' });
        await seedOutboxRow(driver, { seq: 22, status: 'pushed', localId: '-22' });
        const before21 = String((await getOutboxRow(driver, 21))['payload']);

        const s3 = new FakeS3();
        const envelope = makeSnapshotEnvelope({ epoch: 2, batchSeq: 88 });
        s3.objects.set('snapshot/boot.json.gz', await gzipUtf8(JSON.stringify(envelope)));
        putManifest(s3, { epoch: 2, bootstrapKey: 'snapshot/boot.json.gz' });

        // Proxy driver that lets the 1st withTransaction commit and then throws (simulated kill).
        let txCount = 0;
        const crashingDriver: SqliteDriver = {
            query: driver.query,
            run: driver.run,
            exec: driver.exec,
            close: driver.close,
            withTransaction: async <T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T> => {
                const result = await driver.withTransaction(fn);
                txCount++;
                if (txCount === 1) {
                    throw new Error('Simulated process kill after quarantine commit');
                }
                return result;
            }
        };

        await expect(performEpochRebootstrap(crashingDriver, s3, { deviceId: DEVICE_ID }))
            .rejects.toThrow(/Simulated process kill/);
        expect(isEpochTransitionInProgress()).toBe(false);
        expect(String((await getOutboxRow(driver, 21))['status'])).toBe('abandoned');
        expect(String((await getOutboxRow(driver, 21))['last_error'])).toBe('epoch_reset_quarantine');
        expect(Number((await driver.query<{ epoch: number }>('SELECT "epoch" FROM "sync_state"'))[0]!.epoch)).toBe(1);

        // Restart: rerun with normal driver -> converges cleanly and stays abandoned.
        const res = await performEpochRebootstrap(driver, s3, { deviceId: DEVICE_ID });
        expect(res.quarantinedCount).toBe(2);
        expect(String((await getOutboxRow(driver, 21))['status'])).toBe('abandoned');
        expect(String((await getOutboxRow(driver, 21))['last_error'])).toBe('epoch_reset_quarantine');
        expect(String((await getOutboxRow(driver, 21))['payload'])).toBe(before21);
        expect(Number((await driver.query<{ epoch: number }>('SELECT "epoch" FROM "sync_state"'))[0]!.epoch)).toBe(2);
    });
});

describe('resolveQuarantinedTask — 两个按钮 (方案 917–918)', () => {
    async function seedQuarantinedEnv() {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);
        const s3 = new FakeS3();
        const envelope = makeSnapshotEnvelope({ epoch: 2, batchSeq: 88 });
        s3.objects.set('snapshot/boot.json.gz', await gzipUtf8(JSON.stringify(envelope)));
        putManifest(s3, { epoch: 2, bootstrapKey: 'snapshot/boot.json.gz' });

        await seedOutboxRow(driver, { seq: 1, status: 'pending', localId: '-101' });
        await seedOutboxRow(driver, { seq: 2, status: 'pushed', localId: '-102' });
        await seedOutboxRow(driver, { seq: 3, status: 'pending', localId: '-103' });
        await seedOutboxRow(driver, { seq: 99, status: 'failed', localId: '-199', lastError: 'boom' });
        await performEpochRebootstrap(driver, s3, { deviceId: DEVICE_ID });
        return driver;
    }

    it('③ already_on_web resolves marker without new outbox rows; non-quarantine rows throw', async () => {
        const driver = await seedQuarantinedEnv();
        const beforeCount = (await driver.query('SELECT "seq" FROM "outbox"')).length;
        const beforePayload = String((await getOutboxRow(driver, 1))['payload']);

        const res = await resolveQuarantinedTask(driver, 1, 'already_on_web');
        expect(res).toEqual({});
        const row = await getOutboxRow(driver, 1);
        expect(row['last_error']).toBe('epoch_reset_resolved');
        expect(row['status']).toBe('abandoned');
        expect(String(row['payload'])).toBe(beforePayload);
        expect((await driver.query('SELECT "seq" FROM "outbox"')).length).toBe(beforeCount);

        await expect(resolveQuarantinedTask(driver, 1, 'already_on_web')).rejects.toThrow(/epoch-reset quarantine/);
        await expect(resolveQuarantinedTask(driver, 99, 'recreate_as_new')).rejects.toThrow(/epoch-reset quarantine/);
    });

    it('③ recreate_as_new creates fresh temp ID, fresh seq/clientSessionId, correct time & pictures, and exact Σ', async () => {
        const driver = await seedQuarantinedEnv();
        const pics = [
            { key: 'staging_pictures/dev-test-1/p1.jpg', sha256: 'a'.repeat(64), ext: 'jpg', clientSessionId: 'old-csid', localPath: 'file:///p1.jpg', uploaded: true },
            { key: 'staging_pictures/dev-test-1/p2.jpg', sha256: 'b'.repeat(64), ext: 'jpg', clientSessionId: 'old-csid', localPath: '', uploaded: true }
        ];
        // Add a quarantined row with pictures & custom original time.
        await seedOutboxRow(driver, {
            seq: 4, status: 'pushed', localId: '-104', payload: makePayload({ time: 1699990000, sourceAmount: 3000, clientSessionId: 'orig-c4' }),
            offlinePicturesJson: JSON.stringify(pics)
        });
        await driver.run('UPDATE "outbox" SET "last_error" = \'epoch_reset_quarantine\' WHERE "seq" = 4');

        // Row 2: keepOriginalTime = true.
        const r2 = await resolveQuarantinedTask(driver, 2, 'recreate_as_new', { keepOriginalTime: true });
        const newSeq2 = r2.newSeq!;
        expect(newSeq2).toBeGreaterThan(4);

        const n2 = await getOutboxRow(driver, newSeq2);
        expect(n2['status']).toBe('pending');
        expect(Number(n2['pushed_once'])).toBe(0);
        expect(Number(n2['epoch'])).toBe(2);
        const newLocalId2 = String(n2['local_id']);
        expect(newLocalId2.startsWith('-')).toBe(true);
        expect(newLocalId2).not.toBe('-102');
        expect(String(n2['client_session_id'])).not.toBe('csid-2');
        const p2 = JSON.parse(String(n2['payload'])) as Record<string, unknown>;
        expect(p2['clientSessionId']).toBe(n2['client_session_id']);
        expect(p2['time']).toBe(1700000100);
        expect(p2['pictureIds']).toEqual([]);
        const localRow2 = (await driver.query<Record<string, unknown>>('SELECT "transaction_time", "amount" FROM "transaction" WHERE "transaction_id" = ?', [newLocalId2]))[0]!;
        expect(Math.floor(Number(localRow2['transaction_time']) / 1000)).toBe(1700000100);
        expect((await getOutboxRow(driver, 2))['last_error']).toBe('epoch_reset_resolved');

        // Row 4: keepOriginalTime = false + picture mapping check (before = NOW_SEC - small skew).
        const tBefore = Math.floor(Date.now() / 1000);
        const r4 = await resolveQuarantinedTask(driver, 4, 'recreate_as_new', { keepOriginalTime: false });
        const tAfter = Math.floor(Date.now() / 1000);
        const n4 = await getOutboxRow(driver, r4.newSeq!);
        const p4 = JSON.parse(String(n4['payload'])) as Record<string, unknown>;
        expect(Number(p4['time'])).toBeGreaterThanOrEqual(tBefore);
        expect(Number(p4['time'])).toBeLessThanOrEqual(tAfter);
        expect(p4['time']).not.toBe(1699990000);
        expect(String(n4['local_id'])).not.toBe('-104');
        expect(String(n4['client_session_id'])).not.toBe(String(n2['client_session_id']));

        const savedPics = JSON.parse(String(n4['offline_pictures_json'])) as Array<{ uploaded: boolean; localPath: string }>;
        expect(savedPics).toHaveLength(1);
        expect(savedPics[0]!.uploaded).toBe(false);
        expect(savedPics[0]!.localPath).toBe('file:///p1.jpg');
        const localRow4 = (await driver.query<Record<string, unknown>>('SELECT "transaction_time" FROM "transaction" WHERE "transaction_id" = ?', [String(n4['local_id'])]))[0]!;
        expect(Math.floor(Number(localRow4['transaction_time']) / 1000)).toBe(Number(p4['time']));

        // Σ = new bootstrap income (50000) - expense row 2 (2500) - expense row 4 (3000); old quarantined rows not double counted.
        expect(await computeLocalBalance(driver, ACCOUNT_ID)).toBe('44500');
    });
});

describe('recoverAfterFullDbRestore & listOrphanPushedCandidates & bind/discard', () => {
    it('recoverAfterFullDbRestore: epoch match raises seq without touching deferred/temp/outbox; mismatch returns epochMismatch:true', async () => {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 5 WHERE "id" = 1');
        await insertMirrorRow(driver, 'transaction', {
            'transaction_id': '-5', 'uid': '42', 'account_id': ACCOUNT_ID, 'category_id': CATEGORY_ID,
            'amount': 777, 'type': 3, 'transaction_time': 1700000100000
        });
        await seedOutboxRow(driver, { seq: 5, status: 'pushed', localId: '-5' });
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "batch_key", "replay_ref") VALUES (\'transaction\', \'8\', \'b\', \'r\')'
        );

        const s3 = new FakeS3();
        s3.objects.set('device_state/dev-test-1.json', encoder.encode(JSON.stringify({ deviceId: DEVICE_ID, maxReplayedSeq: 42 })));
        putManifest(s3, { epoch: 1, bootstrapKey: 'snapshot/boot.json.gz' });

        const ok = await recoverAfterFullDbRestore(driver, s3, { deviceId: DEVICE_ID });
        expect(ok.epochMismatch).toBe(false);
        expect(ok.maxIssuedSeq).toBe(142);
        expect((await driver.query('SELECT * FROM "deferred_replay"')).length).toBe(1);
        expect((await driver.query('SELECT * FROM "transaction" WHERE "transaction_id" = -5')).length).toBe(1);
        expect((await getOutboxRow(driver, 5))['status']).toBe('pushed');

        putManifest(s3, { epoch: 2, bootstrapKey: 'snapshot/boot.json.gz' });
        const mismatch = await recoverAfterFullDbRestore(driver, s3, { deviceId: DEVICE_ID });
        expect(mismatch.epochMismatch).toBe(true);
        expect(Number((await driver.query<Record<string, unknown>>('SELECT "max_issued_seq" FROM "sync_state"'))[0]!['max_issued_seq'])).toBe(142);
        expect((await driver.query('SELECT * FROM "deferred_replay"')).length).toBe(1);
    });

    it('⑤ listOrphanPushedCandidates returns only old pushed rows where BOTH bucket outbox and ack are missing (read-only)', async () => {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);
        const s3 = new FakeS3();

        await seedOutboxRow(driver, { seq: 1, status: 'pushed', localId: '-1', updatedAt: NOW_SEC - 1000 });
        await seedOutboxRow(driver, { seq: 2, status: 'pushed', localId: '-2', updatedAt: NOW_SEC - 1000 });
        await seedOutboxRow(driver, { seq: 3, status: 'pushed', localId: '-3', updatedAt: NOW_SEC - 1000 });
        await seedOutboxRow(driver, { seq: 4, status: 'pushed', localId: '-4', updatedAt: NOW_SEC - 10 }); // too fresh
        await seedOutboxRow(driver, { seq: 5, status: 'pending', localId: '-5', updatedAt: NOW_SEC - 1000 }); // not pushed

        // seq 2 has outbox object in bucket; seq 3 has ack object in bucket.
        s3.objects.set(outboxKey(DEVICE_ID, 2), encoder.encode('{}'));
        s3.objects.set(ackKey(DEVICE_ID, 3), encoder.encode('{}'));

        const candidates = await listOrphanPushedCandidates(driver, s3);
        expect(candidates.map(c => c.seq)).toEqual([1]);
        expect(candidates[0]!.localId).toBe('-1');
        expect(candidates[0]!.payload['sourceAmount']).toBe(2500);

        // Read-only verification.
        expect((await driver.query('SELECT * FROM "outbox"')).length).toBe(5);
        // Custom threshold 0 (everything older than current second) still only seq 1 among eligible pushed+missing.
        const custom = await listOrphanPushedCandidates(driver, s3, { olderThanSec: 0 });
        expect(custom.map(c => c.seq)).toContain(1);
        expect(custom.map(c => c.seq)).not.toContain(2);
        expect(custom.map(c => c.seq)).not.toContain(3);
    });

    it('④ bindExistingServerTransaction removes temp X1 + children, keeps Y1, writes id_map & acked outbox (Σ once, idempotent), and discard cleans temp rows', async () => {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);

        // Server Y1 income +12300 (or expense? use EXPENSE 4000 for both so duplicate would be -8000).
        await insertMirrorRow(driver, 'transaction', {
            'transaction_id': '7001', 'uid': '42', 'account_id': ACCOUNT_ID, 'category_id': CATEGORY_ID,
            'amount': 4000, 'type': 3, 'transaction_time': 1700000100050
        });
        await insertMirrorRow(driver, 'transaction_notes', { 'transaction_id': '7001', 'uid': '42', 'content': 'server note' });

        // Duplicate temp X1 (-501) with tag_index & notes, plus child tag on X2 not present.
        await insertMirrorRow(driver, 'transaction', {
            'transaction_id': '-501', 'uid': '42', 'account_id': ACCOUNT_ID, 'category_id': CATEGORY_ID,
            'amount': 4000, 'type': 3, 'transaction_time': 1700000100000
        });
        await insertMirrorRow(driver, 'transaction_tag_index', {
            'tag_index_id': '-601', 'transaction_id': '-501', 'tag_id': TAG_ID, 'uid': '42'
        });
        await insertMirrorRow(driver, 'transaction_notes', { 'transaction_id': '-501', 'uid': '42', 'content': 'dup temp note' });

        expect(await computeLocalBalance(driver, ACCOUNT_ID)).toBe('-8000');

        await seedOutboxRow(driver, { seq: 30, status: 'pushed', localId: '-501' });
        await expect(bindExistingServerTransaction(driver, 30, '999999')).rejects.toThrow(/pull changes/);
        expect((await getOutboxRow(driver, 30))['status']).toBe('pushed'); // rolled back / unchanged

        await bindExistingServerTransaction(driver, 30, '7001');
        // Idempotent re-invocation.
        await bindExistingServerTransaction(driver, 30, '7001');

        expect((await driver.query('SELECT * FROM "transaction" WHERE "transaction_id" = -501')).length).toBe(0);
        expect((await driver.query('SELECT * FROM "transaction_tag_index" WHERE "transaction_id" = -501')).length).toBe(0);
        expect((await driver.query('SELECT * FROM "transaction_notes" WHERE "transaction_id" = -501')).length).toBe(0);
        expect((await driver.query('SELECT * FROM "transaction" WHERE "transaction_id" = 7001')).length).toBe(1);
        expect(await computeLocalBalance(driver, ACCOUNT_ID)).toBe('-4000');

        const idMap = await driver.query<Record<string, unknown>>('SELECT * FROM "id_map" WHERE "local_id" = ?', ['-501']);
        expect(idMap).toHaveLength(1);
        expect(String(idMap[0]!['server_id'])).toBe('7001');

        const o30 = await getOutboxRow(driver, 30);
        expect(o30['status']).toBe('acked');
        expect(String(o30['server_id'])).toBe('7001');
        expect(Number(o30['pending_confirm'])).toBe(0);
        expect(o30['last_error']).toBeNull();

        // Discard flow for a separate orphan pushed row (-502).
        await insertMirrorRow(driver, 'transaction', {
            'transaction_id': '-502', 'uid': '42', 'account_id': ACCOUNT_ID, 'category_id': CATEGORY_ID,
            'amount': 900, 'type': 3, 'transaction_time': 1700000200000
        });
        await seedOutboxRow(driver, { seq: 31, status: 'pushed', localId: '-502' });
        await driver.run('INSERT INTO "id_map" ("local_id", "server_id") VALUES (?, ?)', ['-502', '0']);
        await discardOrphanPushedOutbox(driver, 31);
        expect((await driver.query('SELECT * FROM "transaction" WHERE "transaction_id" = -502')).length).toBe(0);
        expect(await driver.query('SELECT * FROM "id_map" WHERE "local_id" = ?', ['-502'])).toHaveLength(0);
        const o31 = await getOutboxRow(driver, 31);
        expect(o31['status']).toBe('abandoned');
        expect(Number(o31['pending_confirm'])).toBe(0);
        expect(o31['last_error']).toBe('manual_discarded');
        expect(await computeLocalBalance(driver, ACCOUNT_ID)).toBe('-4000');
    });
});

describe('listCloudRestoredOutboxTasks — 情形 B 云端恢复任务展示', () => {
    it('⑤ returns ONLY pending/pushed/failed outbox rows lacking a local transaction row for local_id', async () => {
        const driver = await newDriver();
        await setupLocalCatalogMirror(driver);

        // Has local temp X1 -> excluded.
        await createLocalTransaction(driver, { payload: makePayload({ clientSessionId: 'has-local' }) });
        await insertMirrorRow(driver, 'transaction', {
            'transaction_id': '-888', 'uid': '42', 'account_id': ACCOUNT_ID, 'category_id': CATEGORY_ID,
            'amount': 100, 'type': 3, 'transaction_time': 1700000100000
        });

        await seedOutboxRow(driver, { seq: 101, status: 'pushed', localId: '-7001' }); // no temp -> include
        await seedOutboxRow(driver, { seq: 102, status: 'pending', localId: '-888' }); // has temp -> exclude
        await seedOutboxRow(driver, { seq: 103, status: 'failed', localId: '-7003', lastError: '{"code":"x"}' }); // include
        await seedOutboxRow(driver, { seq: 104, status: 'acked', localId: '-7004' }); // acked -> exclude
        await seedOutboxRow(driver, { seq: 105, status: 'abandoned', localId: '-7005' }); // abandoned -> exclude

        const list = await listCloudRestoredOutboxTasks(driver);
        expect(list.map(item => item.seq)).toEqual([101, 103]);
        expect(list[0]).toMatchObject({ seq: 101, status: 'pushed', last_error: null });
        expect(list[0]!.payload['sourceAmount']).toBe(2500);
        expect(list[1]!.last_error).toBe('{"code":"x"}');
    });
});
