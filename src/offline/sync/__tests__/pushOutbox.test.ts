import { afterEach, describe, expect, it, vi } from 'vitest';

import { TransactionType } from '../../../core/transaction.ts';
import type { TransactionCreateRequest, TransactionModifyRequest } from '../../../models/transaction.ts';
import { encodeRowDataToParams, upsertRowSql } from '../../db/codec.ts';
import type { SqliteDriver } from '../../db/driver.ts';
import { createLocalTransaction } from '../../outbox/create.ts';
import { DRAFT_NOT_EDITABLE, deleteLocalDraft, modifyLocalDraft } from '../../outbox/draftEdit.ts';
import { createDefaultRowData } from '../../outbox/rows.ts';
import { createMemoryPlatform } from '../../platform/memory.ts';
import type { FileStore } from '../../platform/ports.ts';
import { canonicalJson, sha256HexSync } from '../../protocol/codec.ts';
import type { OfflinePictureLocalItem, OutboxEnvelope, RowData } from '../../protocol/types.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { EpochMismatchError, pushOutbox, setPushOutboxFileStore } from '../pushOutbox.ts';
import type { S3Client } from '../s3Types.ts';

const DEVICE_ID = 'dev-Phone_1';
const EPOCH = 1;
const TIME_SEC = 1700000000;
const ACCT_SOURCE = '101';
const ACCT_DEST = '102';
const CAT_EXPENSE = '201';

function must<T>(value: T | undefined | null): T {
    if (value === undefined || value === null) {
        throw new Error('Expected non-null value');
    }
    return value;
}

async function insertFixture(
    driver: SqliteDriver,
    table: string,
    overrides: RowData
): Promise<void> {
    const row: RowData = { ...createDefaultRowData(table), ...overrides };
    await driver.run(upsertRowSql(table), encodeRowDataToParams(table, row));
}

async function seedFixtures(driver: SqliteDriver): Promise<void> {
    await insertFixture(driver, 'user', {
        uid: '1001',
        username: 'alice',
        email: 'alice@example.com'
    });
    await insertFixture(driver, 'account', {
        account_id: ACCT_SOURCE,
        uid: '1001',
        name: 'Wallet',
        currency: 'USD',
        deleted: false
    });
    await insertFixture(driver, 'account', {
        account_id: ACCT_DEST,
        uid: '1001',
        name: 'Bank',
        currency: 'USD',
        deleted: false
    });
    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_EXPENSE,
        uid: '1001',
        type: 2,
        name: 'Food',
        deleted: false
    });
    await driver.run('UPDATE "sync_state" SET "device_id" = ?, "epoch" = ? WHERE "id" = 1', [
        DEVICE_ID,
        EPOCH
    ]);
}

function makeCreatePayload(overrides: Partial<TransactionCreateRequest> = {}): TransactionCreateRequest {
    return {
        type: TransactionType.Expense,
        categoryId: CAT_EXPENSE,
        time: TIME_SEC,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: 1234,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: [],
        comment: 'offline lunch',
        notes: 'note text',
        ...overrides
    } as TransactionCreateRequest;
}

function toModifyRequest(localId: string): TransactionModifyRequest {
    return {
        ...makeCreatePayload(),
        id: localId
    } as unknown as TransactionModifyRequest;
}

interface PutCall {
    key: string;
    body: Uint8Array;
    contentType: string | undefined;
}

class FakeS3 implements S3Client {
    public readonly objects = new Map<string, Uint8Array>();
    public readonly putCalls: PutCall[] = [];
    /** Optional hook run BEFORE storing a PUT; throwing rejects that PUT. */
    public onPut: ((call: PutCall, allCalls: PutCall[]) => Promise<void> | void) | undefined;

    public async putObject(
        key: string,
        body: Uint8Array | string,
        opts?: { contentType?: string; ifMatch?: string; ifNoneMatch?: string }
    ): Promise<{ status: number; etag?: string }> {
        const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
        const call: PutCall = { key, body: bytes, contentType: opts?.contentType };
        this.putCalls.push(call);
        if (this.onPut) {
            await this.onPut(call, this.putCalls);
        }
        this.objects.set(key, bytes);
        return { status: 200, etag: '"fake-etag"' };
    }

    public async getObject(
        key: string
    ): Promise<{ body: Uint8Array; etag?: string; notModified?: boolean } | null> {
        const body = this.objects.get(key);
        return body ? { body: new Uint8Array(body) } : null;
    }

    public async deleteObject(key: string): Promise<void> {
        this.objects.delete(key);
    }

    public async listObjects(prefix: string): Promise<{ key: string }[]> {
        return [...this.objects.keys()]
            .filter((k) => k.startsWith(prefix))
            .sort()
            .map((key) => ({ key }));
    }

    public outboxPutCalls(): PutCall[] {
        return this.putCalls.filter((c) => c.key.startsWith('outbox/'));
    }

    public stagingPutCalls(): PutCall[] {
        return this.putCalls.filter((c) => c.key.startsWith('staging_pictures/'));
    }
}

interface OutboxDbRow {
    seq: number;
    status: string;
    pushed_once: number;
    payload_hash: string;
    created_at: number;
    updated_at: number;
    offline_pictures_json: string | null;
    client_session_id: string;
    local_id: string;
}

async function getOutboxRow(driver: SqliteDriver, seq: number): Promise<OutboxDbRow> {
    const rows = await driver.query<OutboxDbRow>('SELECT * FROM "outbox" WHERE "seq" = ?', [seq]);
    return must(rows[0]);
}

function decodeEnvelope(body: Uint8Array): OutboxEnvelope {
    return JSON.parse(new TextDecoder().decode(body)) as OutboxEnvelope;
}

function makeLocalPicture(
    uuid: string,
    localPath: string,
    clientSessionId: string,
    uploaded = false
): OfflinePictureLocalItem {
    return {
        key: `staging_pictures/${DEVICE_ID}/${uuid}.jpg`,
        sha256: `sha-${uuid}`,
        ext: 'jpg',
        clientSessionId,
        localPath,
        uploaded
    };
}

const openDrivers: SqliteDriver[] = [];

async function newSeededDriver(): Promise<SqliteDriver> {
    const driver = await createTestDriverWithSchema();
    await seedFixtures(driver);
    openDrivers.push(driver);
    return driver;
}

afterEach(async () => {
    vi.restoreAllMocks();
    setPushOutboxFileStore(null);
    while (openDrivers.length > 0) {
        const driver = openDrivers.pop();
        if (driver) {
            await driver.close?.();
        }
    }
});

describe('pushOutbox (A17)', () => {
    it('① pushes 3 picture-less pending rows with 12-digit relative keys, canonical body, pictureIds=[] and no offlinePictures key', async () => {
        const driver = await newSeededDriver();
        const created = [];
        for (let i = 0; i < 3; i++) {
            created.push(
                await createLocalTransaction(driver, {
                    payload: makeCreatePayload({ sourceAmount: 1000 + i }),
                    nowSec: 1700000100 + i
                })
            );
        }

        const before = await Promise.all(created.map((c) => getOutboxRow(driver, c.seq)));
        const s3 = new FakeS3();
        const onBatchPushed = vi.fn();

        const res = await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH, onBatchPushed });

        expect(res).toEqual({ pushed: [1, 2, 3], failedPut: [], deferredByPictures: [] });
        expect(onBatchPushed).toHaveBeenCalledTimes(1);
        expect(s3.putCalls).toHaveLength(3);

        for (let i = 0; i < 3; i++) {
            const seq = must(created[i]).seq;
            const expectedKey = `outbox/${DEVICE_ID}/${String(seq).padStart(12, '0')}.json`;
            const call = must(s3.putCalls[i]);
            expect(call.key).toBe(expectedKey);
            expect(call.key).toMatch(new RegExp(`^outbox/${DEVICE_ID}/\\d{12}\\.json$`));
            expect(call.contentType).toBe('application/json');
            expect(s3.objects.get(expectedKey)).toBeDefined();

            const rowBefore = must(before[i]);
            const env = decodeEnvelope(call.body);
            expect(typeof env.seq).toBe('number');
            expect(env.seq).toBe(seq);
            expect(env.v).toBe(1);
            expect(env.epoch).toBe(EPOCH);
            expect(env.deviceId).toBe(DEVICE_ID);
            expect(env.localId).toBe(must(created[i]).localId);
            expect(env.relatedLocalId).toBeNull();
            expect(env.payloadHash).toBe(rowBefore.payload_hash);
            expect(sha256HexSync(canonicalJson(env.payload))).toBe(env.payloadHash);
            expect('offlinePictures' in env).toBe(false);
            expect(env.payload['pictureIds']).toEqual([]);
            expect(env.payload['time']).toBe(TIME_SEC);
            expect(env.payload['clientSessionId']).toBe(env.clientSessionId);
            expect(env.clientSessionId.length).toBeGreaterThan(0);
            expect(env.createdAt).toBe(rowBefore.created_at);

            const after = await getOutboxRow(driver, seq);
            expect(after.status).toBe('pushed');
            expect(after.pushed_once).toBe(1);
        }
    });

    it('locks pushed_once=1 in first committed tx BEFORE any S3 PUT, and processes previously-locked pending rows in numeric seq order', async () => {
        const driver = await newSeededDriver();
        // Create 4 drafts (seq 1..4) then mark seq 2 as leftover pending already locked pushed_once=1.
        for (let i = 0; i < 4; i++) {
            await createLocalTransaction(driver, { payload: makeCreatePayload(), nowSec: 1700000200 });
        }
        await driver.run('UPDATE "outbox" SET "pushed_once" = 1 WHERE "seq" = 2', []);

        const s3 = new FakeS3();
        let lockCheckedInFirstPut = false;
        s3.onPut = async (call) => {
            expect(call.key.startsWith('outbox/')).toBe(true);
            if (!lockCheckedInFirstPut) {
                lockCheckedInFirstPut = true;
                // Query DB from inside the S3 mock hook: proves tx 1 already COMMITTED (no tx lock held)
                // and every pending row already has pushed_once = 1 before the first envelope PUT.
                const pending = await driver.query<{ seq: number; pushed_once: number }>(
                    'SELECT "seq", "pushed_once" FROM "outbox" WHERE "status" = \'pending\''
                );
                expect(pending.length).toBeGreaterThan(0);
                for (const row of pending) {
                    expect(row.pushed_once).toBe(1);
                }
            }
        };

        const res = await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        expect(lockCheckedInFirstPut).toBe(true);
        expect(res.pushed).toEqual([1, 2, 3, 4]);
        // Numeric order ascending even though seq 2 was already locked from an earlier round.
        expect(s3.outboxPutCalls().map((c) => decodeEnvelope(c.body).seq)).toEqual([1, 2, 3, 4]);

        // Rows locked in a prior round are NOT double-pushed once they became `pushed`.
        const s3Round2 = new FakeS3();
        const res2 = await pushOutbox(driver, s3Round2, { deviceId: DEVICE_ID, epoch: EPOCH });
        expect(res2).toEqual({ pushed: [], failedPut: [], deferredByPictures: [] });
        expect(s3Round2.putCalls).toHaveLength(0);
    });

    it('sorts pending rows numerically by seq even when insertion order differs (e.g. seq 10 before seq 9)', async () => {
        const driver = await newSeededDriver();
        const c1 = await createLocalTransaction(driver, { payload: makeCreatePayload(), nowSec: 1700000300 });
        const c2 = await createLocalTransaction(driver, { payload: makeCreatePayload(), nowSec: 1700000301 });
        const c3 = await createLocalTransaction(driver, { payload: makeCreatePayload(), nowSec: 1700000302 });
        // Rewrite seqs to 9, 10, 100 and insert pending rows in non-sorted physical order via rowid shuffle.
        await driver.run('UPDATE "outbox" SET "seq" = 9 WHERE "seq" = ?', [c1.seq]);
        await driver.run('UPDATE "outbox" SET "seq" = 10 WHERE "seq" = ?', [c2.seq]);
        await driver.run('UPDATE "outbox" SET "seq" = 100 WHERE "seq" = ?', [c3.seq]);

        const s3 = new FakeS3();
        await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        expect(s3.outboxPutCalls().map((c) => c.key)).toEqual([
            `outbox/${DEVICE_ID}/000000000009.json`,
            `outbox/${DEVICE_ID}/000000000010.json`,
            `outbox/${DEVICE_ID}/000000000100.json`
        ]);
    });

    it('uploads staging pictures before envelope, persists uploaded=true per picture, and emits only the 4 remote ref fields', async () => {
        const driver = await newSeededDriver();
        const platform = createMemoryPlatform();
        const pic1 = makeLocalPicture('pic-aaa', 'offline_pictures/pic-aaa.jpg', 'cs-pic-1');
        const pic2 = makeLocalPicture('pic-bbb', 'offline_pictures/pic-bbb.jpg', 'cs-pic-2');
        await platform.fileStore.writeBinary(must(pic1.localPath), new Uint8Array([1, 2, 3]));
        await platform.fileStore.writeBinary(must(pic2.localPath), new Uint8Array([4, 5, 6]));

        const { seq } = await createLocalTransaction(driver, {
            payload: makeCreatePayload({ clientSessionId: 'cs-outer-1' }),
            offlinePictures: [pic1, pic2],
            nowSec: 1700000400
        });

        const s3 = new FakeS3();
        const res = await pushOutbox(driver, s3, {
            deviceId: DEVICE_ID,
            epoch: EPOCH,
            platform
        });

        expect(res).toEqual({ pushed: [seq], failedPut: [], deferredByPictures: [] });
        const keysInOrder = s3.putCalls.map((c) => c.key);
        expect(keysInOrder).toEqual([
            pic1.key,
            pic2.key,
            `outbox/${DEVICE_ID}/${String(seq).padStart(12, '0')}.json`
        ]);

        const row = await getOutboxRow(driver, seq);
        const storedLocal = JSON.parse(must(row.offline_pictures_json)) as OfflinePictureLocalItem[];
        expect(storedLocal.map((p) => p.uploaded)).toEqual([true, true]);

        const env = decodeEnvelope(must(s3.outboxPutCalls()[0]).body);
        expect(env.clientSessionId).toBe('cs-outer-1');
        expect(env.payload['clientSessionId']).toBe('cs-outer-1');
        expect(env.offlinePictures).toEqual([
            {
                key: pic1.key,
                sha256: pic1.sha256,
                ext: 'jpg',
                clientSessionId: pic1.clientSessionId
            },
            {
                key: pic2.key,
                sha256: pic2.sha256,
                ext: 'jpg',
                clientSessionId: pic2.clientSessionId
            }
        ]);
        for (const ref of must(env.offlinePictures)) {
            expect(Object.keys(ref).sort()).toEqual(
                ['clientSessionId', 'ext', 'key', 'sha256'].sort()
            );
            expect('localPath' in ref).toBe(false);
            expect('uploaded' in ref).toBe(false);
        }
        expect(env.payload['pictureIds']).toEqual([]);
    });

    it('② defers row when picture upload fails (0 outbox envelope PUTs, row stays pending with pushed_once=1) and skips missing-file rows but continues later rows', async () => {
        const driver = await newSeededDriver();
        const platform = createMemoryPlatform();
        // Row A (seq 1): missing local file -> fileStore.readBinary rejects.
        const picMissing = makeLocalPicture('pic-miss', 'offline_pictures/missing.jpg', 'cs-m1');
        // Row B (seq 2): 2 pictures; 1st uploads OK then 2nd PUT fails -> partial uploaded flag persisted.
        const picOk = makeLocalPicture('pic-ok', 'offline_pictures/ok.jpg', 'cs-m2');
        const picFail = makeLocalPicture('pic-fail', 'offline_pictures/fail.jpg', 'cs-m2');
        await platform.fileStore.writeBinary(must(picOk.localPath), new Uint8Array([9, 9]));
        await platform.fileStore.writeBinary(must(picFail.localPath), new Uint8Array([8, 8]));

        const a = await createLocalTransaction(driver, {
            payload: makeCreatePayload(),
            offlinePictures: [picMissing]
        });
        const b = await createLocalTransaction(driver, {
            payload: makeCreatePayload(),
            offlinePictures: [picOk, picFail]
        });
        const c = await createLocalTransaction(driver, { payload: makeCreatePayload() });

        const s3 = new FakeS3();
        s3.onPut = (call) => {
            if (call.key === picFail.key) {
                throw new Error('simulated staging network failure');
            }
        };

        const res = await pushOutbox(driver, s3, {
            deviceId: DEVICE_ID,
            epoch: EPOCH,
            fileStore: platform.fileStore
        });

        expect(res.pushed).toEqual([c.seq]);
        expect(res.deferredByPictures).toEqual([a.seq, b.seq]);
        expect(res.failedPut).toEqual([]);
        // Zero envelope PUTs for deferred picture rows; only seq c's envelope PUT exists.
        expect(s3.outboxPutCalls().map((call) => call.key)).toEqual([
            `outbox/${DEVICE_ID}/${String(c.seq).padStart(12, '0')}.json`
        ]);
        // Every staging PUT key starts with staging_pictures/.
        expect(s3.stagingPutCalls().length).toBeGreaterThan(0);
        for (const call of s3.putCalls) {
            if (call.key !== `outbox/${DEVICE_ID}/${String(c.seq).padStart(12, '0')}.json`) {
                expect(call.key.startsWith('staging_pictures/')).toBe(true);
            }
        }

        const rowA = await getOutboxRow(driver, a.seq);
        expect(rowA.status).toBe('pending');
        expect(rowA.pushed_once).toBe(1);

        const rowB = await getOutboxRow(driver, b.seq);
        expect(rowB.status).toBe('pending');
        expect(rowB.pushed_once).toBe(1);
        const localB = JSON.parse(must(rowB.offline_pictures_json)) as OfflinePictureLocalItem[];
        expect(localB[0]?.uploaded).toBe(true);
        expect(localB[1]?.uploaded).toBe(false);

        // Retry with picture 2 upload restored + file for row A written: only un-uploaded picture re-uploaded.
        await platform.fileStore.writeBinary(must(picMissing.localPath), new Uint8Array([7]));
        s3.onPut = undefined;
        s3.putCalls.length = 0;

        const res2 = await pushOutbox(driver, s3, {
            deviceId: DEVICE_ID,
            epoch: EPOCH,
            platform
        });
        expect(res2.pushed).toEqual([a.seq, b.seq]);
        expect(res2.deferredByPictures).toEqual([]);
        // picOk was already uploaded=true and is never re-uploaded.
        expect(s3.stagingPutCalls().map((call) => call.key)).toEqual([picMissing.key, picFail.key]);
        // Both envelopes now carry 4-field offlinePictures and 0 outbox rows remain pending.
        expect(s3.outboxPutCalls()).toHaveLength(2);
        expect((await getOutboxRow(driver, a.seq)).status).toBe('pushed');
        expect((await getOutboxRow(driver, b.seq)).status).toBe('pushed');
    });

    it('case: ALL picture uploads fail -> 0 outbox/ PUT keys at all and all rows stay pending with pushed_once=1', async () => {
        const driver = await newSeededDriver();
        const platform = createMemoryPlatform();
        const pic = makeLocalPicture('pic-allfail', 'offline_pictures/allfail.jpg', 'cs-all');
        await platform.fileStore.writeBinary(must(pic.localPath), new Uint8Array([5]));
        await createLocalTransaction(driver, {
            payload: makeCreatePayload(),
            offlinePictures: [pic]
        });

        const s3 = new FakeS3();
        s3.onPut = (call) => {
            if (call.key.startsWith('staging_pictures/')) {
                throw new Error('offline bucket unreachable');
            }
        };

        const res = await pushOutbox(driver, s3, {
            deviceId: DEVICE_ID,
            epoch: EPOCH,
            platform: { fileStore: platform.fileStore }
        });
        expect(res.pushed).toEqual([]);
        expect(res.deferredByPictures).toEqual([1]);
        expect(s3.outboxPutCalls()).toHaveLength(0);
        for (const call of s3.putCalls) {
            expect(call.key.startsWith('staging_pictures/')).toBe(true);
        }
        const row = await getOutboxRow(driver, 1);
        expect(row.status).toBe('pending');
        expect(row.pushed_once).toBe(1);
    });

    it('③ first-round envelope network failure leaves pushed_once=1 (A08 modify/delete rejected), and 2nd round re-PUTs identical bytes', async () => {
        const driver = await newSeededDriver();
        const d1 = await createLocalTransaction(driver, {
            payload: makeCreatePayload({ sourceAmount: 4321 }),
            nowSec: 1700000500
        });
        const d2 = await createLocalTransaction(driver, {
            payload: makeCreatePayload({ sourceAmount: 6543 }),
            nowSec: 1700000501
        });

        const s3 = new FakeS3();
        s3.onPut = (call) => {
            if (call.key.startsWith('outbox/')) {
                throw new Error('TypeError: Failed to fetch (network offline)');
            }
        };
        const onBatchPushed = vi.fn();

        // Advance wall clock before 2nd attempt to prove createdAt/envelope bytes do NOT drift.
        const firstRes = await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH, onBatchPushed });
        expect(firstRes.pushed).toEqual([]);
        // Aborts remaining envelope PUTs after the FIRST failed envelope PUT (only 1 outbox PUT attempted).
        expect(firstRes.failedPut).toEqual([d1.seq]);
        expect(firstRes.deferredByPictures).toEqual([]);
        expect(s3.outboxPutCalls()).toHaveLength(1);
        expect(onBatchPushed).not.toHaveBeenCalled();

        const afterFail1 = await getOutboxRow(driver, d1.seq);
        const afterFail2 = await getOutboxRow(driver, d2.seq);
        expect(afterFail1.status).toBe('pending');
        expect(afterFail1.pushed_once).toBe(1);
        expect(afterFail2.status).toBe('pending');
        expect(afterFail2.pushed_once).toBe(1); // locked in tx 1 even though its PUT was not attempted

        // A08 local modify & delete MUST now be rejected because pushed_once is already 1.
        await expect(modifyLocalDraft(driver, toModifyRequest(d1.localId))).rejects.toMatchObject({
            code: DRAFT_NOT_EDITABLE
        });
        await expect(deleteLocalDraft(driver, d1.localId)).rejects.toMatchObject({
            code: DRAFT_NOT_EDITABLE
        });
        expect((await getOutboxRow(driver, d1.seq)).status).toBe('pending');

        // Round 2: clock advances by 1 hour; mock recovers -> same keys and byte-identical bodies.
        const firstAttempts = s3.outboxPutCalls().map((c) => ({
            key: c.key,
            text: new TextDecoder().decode(c.body)
        }));
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
        s3.putCalls.length = 0;
        s3.onPut = undefined;

        const secondRes = await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        expect(secondRes.pushed).toEqual([d1.seq, d2.seq]);
        expect(secondRes.failedPut).toEqual([]);
        const secondPuts = s3.outboxPutCalls();
        expect(secondPuts[0]?.key).toBe(firstAttempts[0]?.key);
        expect(new TextDecoder().decode(must(secondPuts[0]).body)).toBe(firstAttempts[0]?.text);
        // seq 2 was never PUT in round 1, pushed cleanly in round 2; seq 1 row is now `pushed` and not re-PUT in round 3.
        expect((await getOutboxRow(driver, d1.seq)).status).toBe('pushed');
        expect((await getOutboxRow(driver, d2.seq)).status).toBe('pushed');
        expect((await getOutboxRow(driver, d1.seq)).pushed_once).toBe(1);
        expect((await getOutboxRow(driver, d1.seq)).created_at).toBe(afterFail1.created_at);

        s3.putCalls.length = 0;
        const thirdRes = await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        expect(thirdRes.pushed).toEqual([]);
        expect(s3.putCalls).toHaveLength(0);
    });

    it('partial envelope PUT failure: earlier rows pushed, failing row failedPut, later rows unattempted pending locked; non-2xx status treated as failure', async () => {
        const driver = await newSeededDriver();
        for (let i = 0; i < 3; i++) {
            await createLocalTransaction(driver, { payload: makeCreatePayload() });
        }

        const s3 = new FakeS3();
        // Simulate non-2xx response object (HTTP 403 permission error) returned without throwing on 2nd envelope.
        const origPut = s3.putObject.bind(s3);
        let outboxAttempts = 0;
        s3.putObject = async (key, body, opts) => {
            if (key.startsWith('outbox/')) {
                outboxAttempts++;
                if (outboxAttempts === 2) {
                    s3.putCalls.push({
                        key,
                        body: typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body),
                        contentType: opts?.contentType
                    });
                    return { status: 403 };
                }
            }
            return origPut(key, body, opts);
        };

        const res = await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        expect(res.pushed).toEqual([1]);
        expect(res.failedPut).toEqual([2]);
        expect(res.deferredByPictures).toEqual([]);
        expect(outboxAttempts).toBe(2); // seq 3 NOT attempted (aborted remaining batch PUTs)

        expect((await getOutboxRow(driver, 1)).status).toBe('pushed');
        expect((await getOutboxRow(driver, 2)).status).toBe('pending');
        expect((await getOutboxRow(driver, 2)).pushed_once).toBe(1);
        expect((await getOutboxRow(driver, 3)).status).toBe('pending');
        expect((await getOutboxRow(driver, 3)).pushed_once).toBe(1);
    });

    it('④ rejects with EpochMismatchError and performs 0 S3 PUTs and 0 pushed_once writes when opts.epoch != sync_state.epoch', async () => {
        const driver = await newSeededDriver();
        await createLocalTransaction(driver, { payload: makeCreatePayload() });
        await driver.run('UPDATE "sync_state" SET "epoch" = 2 WHERE "id" = 1', []);

        const s3 = new FakeS3();
        let caught: unknown;
        try {
            await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(EpochMismatchError);
        expect((caught as Error).name).toBe('EpochMismatchError');
        expect(s3.putCalls).toHaveLength(0);

        const row = await getOutboxRow(driver, 1);
        expect(row.status).toBe('pending');
        expect(row.pushed_once).toBe(0); // lock UPDATE never committed on mismatched epoch
    });

    it('⑤ never re-PUTs already `pushed` rows (only status=pending processed)', async () => {
        const driver = await newSeededDriver();
        await createLocalTransaction(driver, { payload: makeCreatePayload() });
        await createLocalTransaction(driver, { payload: makeCreatePayload() });
        // Pre-mark row 1 as pushed from an earlier round.
        await driver.run('UPDATE "outbox" SET "status" = \'pushed\', "pushed_once" = 1 WHERE "seq" = 1', []);

        const s3 = new FakeS3();
        const res = await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        expect(res.pushed).toEqual([2]);
        expect(s3.outboxPutCalls().map((c) => c.key)).toEqual([
            `outbox/${DEVICE_ID}/000000000002.json`
        ]);
        expect((await getOutboxRow(driver, 1)).status).toBe('pushed');
    });

    it('enforces payload.pictureIds=[] and outer/payload clientSessionId consistency even if local JSON drifted', async () => {
        const driver = await newSeededDriver();
        const c = await createLocalTransaction(driver, {
            payload: makeCreatePayload({ clientSessionId: 'cs-real-9' })
        });
        // Simulate a legacy/corrupt local payload carrying stale pictureIds & mismatched clientSessionId.
        await driver.run('UPDATE "outbox" SET "payload" = ? WHERE "seq" = ?', [
            JSON.stringify({
                ...JSON.parse(JSON.stringify(makeCreatePayload())),
                pictureIds: ['999'],
                clientSessionId: 'wrong-csid'
            }),
            c.seq
        ]);

        const s3 = new FakeS3();
        await pushOutbox(driver, s3, { deviceId: DEVICE_ID, epoch: EPOCH });
        const env = decodeEnvelope(must(s3.outboxPutCalls()[0]).body);
        expect(env.payload['pictureIds']).toEqual([]);
        expect(env.clientSessionId).toBe('cs-real-9');
        expect(env.payload['clientSessionId']).toBe(env.clientSessionId);
    });

    it('uses module-default FileStore registered via setPushOutboxFileStore and swallows throwing onBatchPushed errors', async () => {
        const driver = await newSeededDriver();
        const fsPlatform = createMemoryPlatform();
        const fileStore: FileStore = fsPlatform.fileStore;
        const pic = makeLocalPicture('pic-defstore', 'offline_pictures/defstore.jpg', 'cs-def');
        await fileStore.writeBinary(must(pic.localPath), new Uint8Array([42]));
        setPushOutboxFileStore(fileStore);

        await createLocalTransaction(driver, {
            payload: makeCreatePayload(),
            offlinePictures: [pic]
        });

        const s3 = new FakeS3();
        const res = await pushOutbox(driver, s3, {
            deviceId: DEVICE_ID,
            epoch: EPOCH,
            onBatchPushed: () => {
                throw new Error('UI listener boom');
            }
        });
        expect(res.pushed).toEqual([1]);
        expect(s3.stagingPutCalls()).toHaveLength(1);
    });
});
