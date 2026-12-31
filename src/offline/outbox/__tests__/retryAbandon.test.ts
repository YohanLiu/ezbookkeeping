import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TransactionType } from '../../../core/transaction.ts';
import type { TransactionCreateRequest } from '../../../models/transaction.ts';
import { decodeRawRowToRowData, encodeRowDataToParams, selectAllRowsSql, upsertRowSql } from '../../db/codec.ts';
import { getTableSpec } from '../../db/columns.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { canonicalJson } from '../../protocol/codec.ts';
import type { OfflinePictureLocalItem, RowData } from '../../protocol/types.ts';
import { computeLocalBalance } from '../../repo/balance.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { createLocalTransaction } from '../create.ts';
import {
    abandonFailedOutboxItem,
    OUTBOX_NOT_ABANDONABLE,
    OUTBOX_NOT_RETRYABLE,
    retryFailedOutboxItem
} from '../retryAbandon.ts';

const UID = '1001';
const ACCT_SOURCE = '101';
const ACCT_DEST = '102';
const CAT_NORMAL = '201';
const CAT_SECOND = '202';
const TAG_1 = '301';
const TAG_2 = '302';
const TIME_SEC = 1700000000;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fullRow(table: string, overrides: RowData = {}): RowData {
    const spec = getTableSpec(table);
    const row: RowData = {};
    for (const col of spec.columns) {
        switch (col.kind) {
            case 'id':
                row[col.name] = '0';
                break;
            case 'int':
                row[col.name] = 0;
                break;
            case 'bool':
                row[col.name] = false;
                break;
            case 'text':
                row[col.name] = col.notNull || col.pk ? '' : null;
                break;
            case 'blobText':
                row[col.name] = col.notNull || col.pk ? '' : null;
                break;
        }
    }
    return { ...row, ...overrides };
}

async function insertFixture(qr: SqliteTx | SqliteDriver, table: string, overrides: RowData): Promise<void> {
    await qr.run(upsertRowSql(table), encodeRowDataToParams(table, fullRow(table, overrides)));
}

async function seedFixtures(driver: SqliteDriver): Promise<void> {
    await insertFixture(driver, 'user', { uid: UID, username: 'alice', email: 'alice@example.com' });
    await insertFixture(driver, 'account', {
        account_id: ACCT_SOURCE,
        uid: UID,
        name: 'Wallet USD',
        currency: 'USD',
        deleted: false
    });
    await insertFixture(driver, 'account', {
        account_id: ACCT_DEST,
        uid: UID,
        name: 'Bank EUR',
        currency: 'EUR',
        deleted: false
    });
    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_NORMAL,
        uid: UID,
        name: 'Food',
        type: 3,
        deleted: false
    });
    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_SECOND,
        uid: UID,
        name: 'Transfer category',
        type: 4,
        deleted: false
    });
    for (const tagId of [TAG_1, TAG_2]) {
        await insertFixture(driver, 'transaction_tag', {
            tag_id: tagId,
            uid: UID,
            name: `Tag ${tagId}`,
            deleted: false
        });
    }
}

function makePayload(overrides: Record<string, unknown> = {}): TransactionCreateRequest {
    return {
        type: TransactionType.Expense,
        categoryId: CAT_NORMAL,
        time: TIME_SEC,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: '12345',
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [TAG_1, TAG_2],
        pictureIds: ['777', '778'],
        comment: 'original comment',
        notes: 'original notes',
        clientSessionId: 'old-session-id-1',
        ...overrides
    } as unknown as TransactionCreateRequest;
}

function makePicture(uploaded: boolean): OfflinePictureLocalItem {
    return {
        key: 'staging_pictures/dev-test-1/example-bucket/item1.jpg',
        sha256: 'a'.repeat(64),
        ext: 'jpg',
        clientSessionId: 'pic-session-1',
        localPath: '/private/staging/item1.jpg',
        uploaded
    };
}

function must<T>(value: T | undefined): T {
    if (value === undefined) {
        throw new Error('Expected defined value');
    }
    return value;
}

async function queryOutboxBySeq(driver: SqliteDriver, seq: number): Promise<Record<string, unknown>> {
    const rows = await driver.query<Record<string, unknown>>('SELECT * FROM "outbox" WHERE "seq" = ?', [seq]);
    return must(rows[0]);
}

async function setOutboxState(
    driver: SqliteDriver,
    seq: number,
    status: string,
    extra: { lastError?: string | null; retryCount?: number } = {}
): Promise<void> {
    await driver.run(
        'UPDATE "outbox" SET "status" = ?, "last_error" = ?, "retry_count" = ? WHERE "seq" = ?',
        [status, extra.lastError ?? null, extra.retryCount ?? 0, seq]
    );
}

async function readMaxIssuedSeq(driver: SqliteDriver): Promise<number> {
    const rows = await driver.query<Record<string, unknown>>('SELECT "max_issued_seq" FROM "sync_state" WHERE "id" = 1');
    return Number(must(rows[0])['max_issued_seq']);
}

async function selectMirrorByTxId(driver: SqliteDriver, table: string, txId: string): Promise<RowData[]> {
    const raw = await driver.query<Record<string, unknown>>(
        `SELECT * FROM "${table}" WHERE "transaction_id" = ?`,
        [txId]
    );
    return raw.map(r => decodeRawRowToRowData(table, r));
}

let driver: SqliteDriver;

beforeEach(async () => {
    driver = await createTestDriverWithSchema();
    await seedFixtures(driver);
});

afterEach(async () => {
    await driver.close?.();
});

describe('retryFailedOutboxItem', () => {
    it('abandons old failed row (pending_confirm=1) and inserts new seq reusing local_id with reset picture flags and updated time', async () => {
        // Seed 2 prior negative-ID holders so target gets local_id='-3'.
        for (let i = 0; i < 2; i++) {
            await createLocalTransaction(driver, { payload: makePayload({ tagIds: [] }), nowSec: TIME_SEC });
        }

        const created = await createLocalTransaction(driver, {
            payload: makePayload({ sourceAmount: '5000' }),
            offlinePictures: [{ ...makePicture(true) }],
            nowSec: TIME_SEC + 10
        });
        const localId = created.localId;
        expect(localId).toBe('-3');
        const oldClientSessionId = String((await queryOutboxBySeq(driver, created.seq))['client_session_id']);

        // Force the exact acceptance fixture coordinates: seq=5 (and verify local_id reuse on the actual localId).
        await driver.run('UPDATE "outbox" SET "seq" = 5 WHERE "seq" = ?', [created.seq]);
        await driver.run('UPDATE "sync_state" SET "max_issued_seq" = 5 WHERE "id" = 1');
        await setOutboxState(driver, 5, 'failed', { lastError: 'HTTP 400 insufficient balance', retryCount: 2 });

        const newTime = TIME_SEC + 3600;
        const balanceBeforeRetry = await computeLocalBalance(driver, ACCT_SOURCE);
        const result = await retryFailedOutboxItem(driver, 5, {
            time: newTime,
            categoryId: CAT_SECOND,
            comment: 'retry comment',
            notes: 'retry notes'
        });

        expect(result.newSeq).toBeGreaterThan(5);
        expect(await readMaxIssuedSeq(driver)).toBe(result.newSeq);

        const oldRow = await queryOutboxBySeq(driver, 5);
        expect(oldRow['status']).toBe('abandoned');
        expect(Number(oldRow['pending_confirm'])).toBe(1);
        expect(String(oldRow['client_session_id'])).toBe(oldClientSessionId);

        const newRow = await queryOutboxBySeq(driver, result.newSeq);
        expect(Number(newRow['seq'])).toBe(result.newSeq);
        expect(String(newRow['local_id'])).toBe(localId);
        expect(newRow['related_local_id']).toBeNull();
        expect(String(newRow['client_session_id'])).toMatch(UUID_V4_RE);
        expect(String(newRow['client_session_id'])).not.toBe(oldClientSessionId);
        expect(newRow['status']).toBe('pending');
        expect(Number(newRow['pushed_once'])).toBe(0);
        expect(Number(newRow['retry_count'])).toBe(3);
        expect(newRow['last_error']).toBeNull();
        expect(Number(newRow['pending_confirm'])).toBe(0);
        expect(Number(newRow['epoch'])).toBe(Number(oldRow['epoch']));

        const payload = JSON.parse(String(newRow['payload'])) as Record<string, unknown>;
        expect(payload['pictureIds']).toEqual([]);
        expect(payload['clientSessionId']).toBe(String(newRow['client_session_id']));
        expect(payload['time']).toBe(newTime);
        expect(payload['categoryId']).toBe(CAT_SECOND);
        expect(payload['comment']).toBe('retry comment');
        expect(payload['notes']).toBe('retry notes');
        expect(payload['sourceAmount']).toBe('5000');
        expect(Number(newRow['req_time_sec'])).toBe(newTime);
        expect(Number(newRow['req_time_sec'])).toBe(Number(payload['time']));

        const expectedHash = createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
        expect(String(newRow['payload_hash'])).toBe(expectedHash);
        expect(String(newRow['payload_hash'])).not.toBe(String(oldRow['payload_hash']));

        const offlinePics = JSON.parse(String(newRow['offline_pictures_json'])) as OfflinePictureLocalItem[];
        expect(offlinePics).toHaveLength(1);
        expect(Boolean(must(offlinePics[0]).uploaded)).toBe(false);
        expect(Number(Boolean(must(offlinePics[0]).uploaded))).toBe(0);
        expect(must(offlinePics[0]).key).toBe(makePicture(true).key);
        expect(must(offlinePics[0]).localPath).toBe('/private/staging/item1.jpg');

        // Local X1 row '-3' is preserved (not recreated with a new negative ID); only 3 tx rows exist in total.
        const allTx = await driver.query<Record<string, unknown>>('SELECT "transaction_id" FROM "transaction" ORDER BY "transaction_id"');
        expect(allTx.map(r => String(r['transaction_id'])).sort((a, b) => Number(a) - Number(b))).toEqual(['-3', '-2', '-1']);
        const mainRows = await selectMirrorByTxId(driver, 'transaction', localId);
        expect(mainRows).toHaveLength(1);
        const mainRow = must(mainRows[0]);
        expect(Math.floor(Number(mainRow['transaction_time']) / 1000)).toBe(newTime);
        expect(mainRow['category_id']).toBe(CAT_SECOND);
        expect(mainRow['comment']).toBe('retry comment');
        expect(Number(mainRow['updated_unix_time'])).toBeGreaterThanOrEqual(TIME_SEC);
        // Amounts unchanged -> retry leaves total balance identical.
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe(balanceBeforeRetry);
        const notes = await selectMirrorByTxId(driver, 'transaction_notes', localId);
        expect(notes).toHaveLength(1);
        expect(notes[0]?.['content']).toBe('retry notes');
    });

    it('keeps un-overridden fields untouched and updates transfer second leg time into the same second', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                sourceAmount: '8000',
                destinationAmount: '7800',
                destinationAccountId: ACCT_DEST,
                categoryId: CAT_SECOND
            }),
            nowSec: TIME_SEC
        });
        await setOutboxState(driver, created.seq, 'failed', { lastError: 'network', retryCount: 0 });

        const newTime = TIME_SEC + 100;
        const { newSeq } = await retryFailedOutboxItem(driver, created.seq, { time: newTime });

        const newRow = await queryOutboxBySeq(driver, newSeq);
        expect(newRow['related_local_id']).toBe(created.relatedLocalId);
        expect(newRow['op']).toBe('add_transfer');
        const payload = JSON.parse(String(newRow['payload'])) as Record<string, unknown>;
        expect(payload['comment']).toBe('original comment');
        expect(payload['notes']).toBe('original notes');
        expect(payload['utcOffset']).toBe(480);

        const x1 = must((await selectMirrorByTxId(driver, 'transaction', created.localId))[0]);
        const x2 = must((await selectMirrorByTxId(driver, 'transaction', String(created.relatedLocalId)))[0]);
        expect(Math.floor(Number(x1['transaction_time']) / 1000)).toBe(newTime);
        expect(Math.floor(Number(x2['transaction_time']) / 1000)).toBe(newTime);
        expect(x1['category_id']).toBe(CAT_SECOND);
        // Balances unchanged by retry: source -8000, dest +7800.
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-8000');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('7800');
    });

    it('supports resetPicturesUploaded hook and rejects invalid time (ms / non-positive / non-integer)', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload(),
            offlinePictures: [makePicture(true)],
            nowSec: TIME_SEC
        });
        await setOutboxState(driver, created.seq, 'failed');

        for (const badTime of [newTimeMs(), 0, -5, 1700000000.5, 1e11]) {
            await expect(retryFailedOutboxItem(driver, created.seq, { time: badTime })).rejects.toThrow();
        }
        // All failed attempts rolled back cleanly: old row still failed and seq high-water unchanged.
        expect((await queryOutboxBySeq(driver, created.seq))['status']).toBe('failed');
        expect(await readMaxIssuedSeq(driver)).toBe(created.seq);

        await retryFailedOutboxItem(driver, created.seq, undefined, {
            resetPicturesUploaded: items => items.map(it => ({ ...it, uploaded: true }))
        });
        const rows = await driver.query<Record<string, unknown>>(
            'SELECT "offline_pictures_json" FROM "outbox" WHERE "local_id" = ? AND "status" = \'pending\'',
            [created.localId]
        );
        const items = JSON.parse(String(must(rows[0])['offline_pictures_json'])) as OfflinePictureLocalItem[];
        expect(must(items[0]).uploaded).toBe(true);
    });

    function newTimeMs(): number {
        return (TIME_SEC + 60) * 1000;
    }

    it('rejects epoch mismatch and rolls back without changing max_issued_seq or old row', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload(), nowSec: TIME_SEC });
        await setOutboxState(driver, created.seq, 'failed');
        await driver.run('UPDATE "outbox" SET "epoch" = 2 WHERE "seq" = ?', [created.seq]);

        await expect(retryFailedOutboxItem(driver, created.seq)).rejects.toMatchObject({
            code: OUTBOX_NOT_RETRYABLE
        });
        expect((await queryOutboxBySeq(driver, created.seq))['status']).toBe('failed');
        expect(await readMaxIssuedSeq(driver)).toBe(created.seq);
    });

    it('rejects retry on missing row or non-failed statuses (pending/pushed/abandoned/acked)', async () => {
        await expect(retryFailedOutboxItem(driver, 999)).rejects.toThrow();
        for (const status of ['pending', 'pushed', 'abandoned', 'acked']) {
            const created = await createLocalTransaction(driver, { payload: makePayload(), nowSec: TIME_SEC });
            await setOutboxState(driver, created.seq, status);
            await expect(retryFailedOutboxItem(driver, created.seq)).rejects.toMatchObject({
                code: OUTBOX_NOT_RETRYABLE
            });
            expect((await queryOutboxBySeq(driver, created.seq))['status']).toBe(status);
        }
    });

    it('rolls back the whole retry transaction if inserting the new outbox row fails', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload(), nowSec: TIME_SEC });
        await setOutboxState(driver, created.seq, 'failed');
        const newSeq = created.seq + 1;
        await driver.exec(
            `CREATE TRIGGER fail_retry_insert BEFORE INSERT ON "outbox" WHEN NEW."seq" = ${newSeq} ` +
            `BEGIN SELECT RAISE(ABORT, 'forced retry insert failure'); END`
        );

        await expect(retryFailedOutboxItem(driver, created.seq)).rejects.toThrow();

        const oldRow = await queryOutboxBySeq(driver, created.seq);
        expect(oldRow['status']).toBe('failed');
        expect(Number(oldRow['pending_confirm'])).toBe(0);
        expect(await readMaxIssuedSeq(driver)).toBe(created.seq);
        const allOutbox = await driver.query<Record<string, unknown>>('SELECT * FROM "outbox"');
        expect(allOutbox).toHaveLength(1);
    });
});

describe('abandonFailedOutboxItem', () => {
    it('physically deletes temp legs/children/id_map, keeps outbox abandoned + pending_confirm=1, and drops balance immediately', async () => {
        const other = await createLocalTransaction(driver, {
            payload: makePayload({ sourceAmount: '1500', tagIds: [] }),
            nowSec: TIME_SEC - 5
        });
        const target = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                sourceAmount: '6000',
                destinationAmount: '5800',
                destinationAccountId: ACCT_DEST,
                categoryId: CAT_SECOND
            }),
            offlinePictures: [makePicture(true)],
            nowSec: TIME_SEC
        });
        const x1 = target.localId;
        const x2 = String(target.relatedLocalId);

        await insertFixture(driver, 'transaction_picture_info', {
            picture_id: '7001',
            uid: UID,
            transaction_id: x1,
            picture_extension: 'jpg'
        });
        await insertFixture(driver, 'transaction_picture_info', {
            picture_id: '7002',
            uid: UID,
            transaction_id: x2,
            picture_extension: 'png'
        });
        await insertFixture(driver, 'transaction_picture_info', {
            picture_id: '7003',
            uid: UID,
            transaction_id: other.localId,
            picture_extension: 'jpg'
        });
        await driver.run(
            'INSERT INTO "id_map" ("local_id", "server_id", "related_local_id", "related_server_id", "acked_at") VALUES (?, ?, ?, ?, ?)',
            [x1, '88001', x2, '88002', 1700001300]
        );
        await driver.run(
            'INSERT INTO "id_map" ("local_id", "server_id") VALUES (?, ?)',
            [other.localId, '88009']
        );
        await setOutboxState(driver, target.seq, 'failed', { lastError: '400 rejected', retryCount: 1 });

        // Before abandon: source = -1500 - 6000 = -7500; dest = +5800.
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-7500');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('5800');

        await abandonFailedOutboxItem(driver, target.seq);

        expect(await selectMirrorByTxId(driver, 'transaction', x1)).toHaveLength(0);
        expect(await selectMirrorByTxId(driver, 'transaction', x2)).toHaveLength(0);
        expect(await selectMirrorByTxId(driver, 'transaction_tag_index', x1)).toHaveLength(0);
        expect(await selectMirrorByTxId(driver, 'transaction_notes', x1)).toHaveLength(0);
        expect(await selectMirrorByTxId(driver, 'transaction_picture_info', x1)).toHaveLength(0);
        expect(await selectMirrorByTxId(driver, 'transaction_picture_info', x2)).toHaveLength(0);
        const idMaps = await driver.query<Record<string, unknown>>('SELECT "local_id" FROM "id_map" ORDER BY "local_id"');
        expect(idMaps.map(r => String(r['local_id']))).toEqual([other.localId]);

        // Other transaction and its children remain intact.
        expect(await selectMirrorByTxId(driver, 'transaction', other.localId)).toHaveLength(1);
        expect(await selectMirrorByTxId(driver, 'transaction_tag_index', other.localId)).toHaveLength(0);
        expect(await selectMirrorByTxId(driver, 'transaction_picture_info', other.localId)).toHaveLength(1);

        const oldOutbox = await queryOutboxBySeq(driver, target.seq);
        expect(oldOutbox['status']).toBe('abandoned');
        expect(Number(oldOutbox['pending_confirm'])).toBe(1);
        expect(String(oldOutbox['last_error'])).toBe('400 rejected');

        // Balance immediately drops back to the unrelated transaction only.
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-1500');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('0');

        // Abandoned row can never be retried nor abandoned again.
        await expect(retryFailedOutboxItem(driver, target.seq)).rejects.toMatchObject({
            code: OUTBOX_NOT_RETRYABLE
        });
        await expect(abandonFailedOutboxItem(driver, target.seq)).rejects.toMatchObject({
            code: OUTBOX_NOT_ABANDONABLE
        });
    });

    it('rejects abandon on missing row or non-failed statuses (pending/pushed/abandoned/acked)', async () => {
        await expect(abandonFailedOutboxItem(driver, 12345)).rejects.toThrow();
        for (const status of ['pending', 'pushed', 'abandoned', 'acked']) {
            const created = await createLocalTransaction(driver, { payload: makePayload(), nowSec: TIME_SEC });
            await setOutboxState(driver, created.seq, status);
            await expect(abandonFailedOutboxItem(driver, created.seq)).rejects.toMatchObject({
                code: OUTBOX_NOT_ABANDONABLE
            });
            expect((await queryOutboxBySeq(driver, created.seq))['status']).toBe(status);
        }
        // No temp rows were deleted by rejected abandons.
        const allTx = await selectAllRowsSql('transaction');
        const txRows = await driver.query<Record<string, unknown>>(allTx);
        expect(txRows.length).toBe(4);
    });

    it('rolls back abandon when a delete step fails (trigger abort)', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload(), nowSec: TIME_SEC });
        await setOutboxState(driver, created.seq, 'failed');
        await driver.exec(
            `CREATE TRIGGER fail_tag_delete BEFORE DELETE ON "transaction_tag_index" ` +
            `BEGIN SELECT RAISE(ABORT, 'forced tag_index delete failure'); END`
        );

        await expect(abandonFailedOutboxItem(driver, created.seq)).rejects.toThrow();
        expect(await selectMirrorByTxId(driver, 'transaction', created.localId)).toHaveLength(1);
        expect((await queryOutboxBySeq(driver, created.seq))['status']).toBe('failed');
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-12345');
    });
});
