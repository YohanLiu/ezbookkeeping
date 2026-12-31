import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransactionType } from '../../../core/transaction.ts';
import type {
    TransactionCreateRequest,
    TransactionModifyRequest
} from '../../../models/transaction.ts';
import { encodeRowDataToParams, upsertRowSql } from '../../db/codec.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { createLocalTransaction } from '../../outbox/create.ts';
import { DRAFT_NOT_EDITABLE } from '../../outbox/draftEdit.ts';
import { createDefaultRowData } from '../../outbox/rows.ts';
import { createMemoryPlatform } from '../../platform/memory.ts';
import type { MemoryPlatform } from '../../platform/memory.ts';
import { parseLocalPictureItems } from '../../pictures/uploadQueue.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import type { OfflinePictureLocalItem, RowData } from '../../protocol/types.ts';
import { runLocalCall } from '../response.ts';
import {
    DRAFT_PICTURE_POOL_STORAGE_KEY,
    createDraftPicturePool
} from '../draftPicturePool.ts';
import type { DraftPicturePool } from '../draftPicturePool.ts';
import { createPictureWriteRoutes } from '../pictureWriteRoutes.ts';
import { createWriteRoutes } from '../writeRoutes.ts';
import type { WriteRoutes } from '../writeRoutes.ts';

const UID = '1001';
const ACCT_SOURCE = '101';
const CAT_EXPENSE = '201';
const TIME_SEC = 1700000000;

function fullRow(table: string, overrides: RowData = {}): RowData {
    return { ...createDefaultRowData(table), ...overrides };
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
    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_EXPENSE,
        uid: UID,
        type: 2,
        name: 'Food',
        deleted: false
    });
    await driver.run('UPDATE "sync_state" SET "device_id" = ? WHERE "id" = 1', ['dev-test-1']);
}

function makeCreateReq(overrides: Partial<TransactionCreateRequest> = {}): TransactionCreateRequest {
    return {
        type: TransactionType.Expense,
        categoryId: CAT_EXPENSE,
        time: TIME_SEC,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: 10000,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: [],
        comment: 'comment',
        notes: 'notes',
        clientSessionId: '',
        ...overrides
    };
}

function makeModifyReq(id: string, overrides: Partial<TransactionModifyRequest> = {}): TransactionModifyRequest {
    return {
        id,
        type: TransactionType.Expense,
        categoryId: CAT_EXPENSE,
        time: TIME_SEC + 60,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: 2500,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: [],
        comment: 'modified comment',
        notes: 'modified notes',
        ...overrides
    };
}

interface OutboxRowView {
    seq: number;
    status: string;
    pushed_once: number;
    client_session_id: string;
    payload: string;
    offline_pictures_json: string | null;
}

async function readOutboxRows(driver: SqliteDriver): Promise<OutboxRowView[]> {
    return driver.query<OutboxRowView>(
        'SELECT "seq", "status", "pushed_once", "client_session_id", "payload", "offline_pictures_json" FROM "outbox" ORDER BY "seq" ASC'
    );
}

describe('offline adapter writeRoutes & draftPicturePool (A26)', () => {
    let driver: SqliteDriver;
    let platform: MemoryPlatform;
    let pool: DraftPicturePool;
    let routes: WriteRoutes;
    let fetchSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
        fetchSpy = vi.spyOn(globalThis, 'fetch');
        driver = await createTestDriverWithSchema();
        await seedFixtures(driver);
        platform = createMemoryPlatform();
        pool = createDraftPicturePool(platform, { getDriver: async () => driver });
        routes = createWriteRoutes({
            getDriver: async () => driver,
            pool,
            platform
        });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await driver.close?.();
    });

    it('① full upstream picture flow: upload draft pics -> addTransaction VO, outbox JSON & pool/file state', async () => {
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
        const up1 = await routes.uploadTransactionPicture({
            pictureFile: new Blob([pngBytes], { type: 'image/png' })
        });
        const up2 = await routes.uploadTransactionPicture({
            pictureFile: new File([new Uint8Array([9, 8, 7, 6, 5])], 'photo.PNG', { type: 'image/png' }),
            clientSessionId: 'pic-session-2'
        });

        expect(up1.pictureId).toMatch(/^draftpic:/);
        expect(up1.pictureId).toMatch(/^draftpic:[0-9a-f]{24}$/);
        expect(up1.originalUrl).toContain('memory://files/');
        expect(up2.pictureId).toMatch(/^draftpic:/);
        expect(up2.pictureId).not.toBe(up1.pictureId);
        expect(fetchSpy).toHaveBeenCalledTimes(0);

        const vo = await routes.addTransaction(
            makeCreateReq({ pictureIds: [up1.pictureId, up2.pictureId] })
        );

        expect(Number(vo.id)).toBeLessThan(0);
        expect(vo.editable).toBe(true);
        expect(vo.pictures).toHaveLength(2);
        expect(vo.pictures?.map((p) => p.pictureId)).toEqual([up1.pictureId, up2.pictureId]);
        for (const p of vo.pictures ?? []) {
            expect(p.originalUrl.startsWith('memory://files/')).toBe(true);
        }

        const outbox = await readOutboxRows(driver);
        expect(outbox).toHaveLength(1);
        const row = outbox[0];
        expect(row).toBeDefined();
        if (!row) {
            return;
        }
        const payload = JSON.parse(row.payload) as Record<string, unknown>;
        expect(payload['pictureIds']).toEqual([]);
        expect(payload['clientSessionId']).toBe(row.client_session_id);
        expect(typeof payload['clientSessionId']).toBe('string');
        expect(String(payload['clientSessionId']).length).toBeGreaterThan(0);

        const items = parseLocalPictureItems(row.offline_pictures_json);
        expect(items).toHaveLength(2);
        expect(items.map((it) => it.sha256.slice(0, 24))).toEqual([
            up1.pictureId.slice('draftpic:'.length),
            up2.pictureId.slice('draftpic:'.length)
        ]);
        for (const item of items) {
            expect(typeof item.key).toBe('string');
            expect(item.key.startsWith('staging_pictures/dev-test-1/')).toBe(true);
            expect(typeof item.sha256).toBe('string');
            expect(typeof item.ext).toBe('string');
            expect(typeof item.clientSessionId).toBe('string');
            expect(typeof item.localPath).toBe('string');
            expect(item.uploaded).toBe(false);
        }
        expect(items[1]?.ext).toBe('png');

        // Pool mappings consumed, local files still present.
        expect(await pool.getPoolItem(up1.pictureId)).toBeUndefined();
        expect(await pool.getPoolItem(up2.pictureId)).toBeUndefined();
        const persistedRaw = await platform.keyValueStore.getItem(DRAFT_PICTURE_POOL_STORAGE_KEY);
        expect(persistedRaw ? JSON.parse(persistedRaw) : {}).toEqual({});
        for (const item of items) {
            expect(await platform.fileStore.exists(item.localPath)).toBe(true);
        }
        expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it('draft pool: dedups identical content, persists in KV, resolves in order with dedup and outbox fallback', async () => {
        const bytes = new Uint8Array([42, 43, 44]);
        const a1 = await pool.addDraftPicture({ pictureFile: bytes });
        const a2 = await pool.addDraftPicture({
            pictureFile: new Blob([bytes])
        });
        const b1 = await pool.addDraftPicture({
            pictureFile: new Uint8Array([99, 100, 101])
        });
        expect(a1.pictureId).toBe(a2.pictureId);
        expect(a1.originalUrl).toBe(a2.originalUrl);

        const kvRaw = await platform.keyValueStore.getItem(DRAFT_PICTURE_POOL_STORAGE_KEY);
        expect(kvRaw).not.toBeNull();
        expect(Object.keys(JSON.parse(kvRaw ?? '{}') as Record<string, unknown>)).toHaveLength(2);

        // A fresh pool instance reads the same persisted KV map.
        const pool2 = createDraftPicturePool(platform, { getDriver: async () => driver });
        const resolved = await pool2.resolveTokensToItems(driver, [b1.pictureId, a1.pictureId, b1.pictureId]);
        expect(resolved).toHaveLength(2);
        expect(resolved.map((it) => it.sha256)).toEqual([
            expect.stringMatching(/^[0-9a-f]{64}$/),
            expect.stringMatching(/^[0-9a-f]{64}$/)
        ]);
        expect('draftpic:' + resolved[0]?.sha256.slice(0, 24)).toBe(b1.pictureId);
        expect('draftpic:' + resolved[1]?.sha256.slice(0, 24)).toBe(a1.pictureId);

        // Consumed token removed from pool can still be resolved via non-acked outbox fallback.
        await createLocalTransaction(driver, {
            payload: makeCreateReq(),
            offlinePictures: [resolved[0] as OfflinePictureLocalItem]
        });
        await pool2.removeTokenKeepFile(b1.pictureId);
        const fallbackResolved = await pool2.resolveTokensToItems(driver, [b1.pictureId]);
        expect(fallbackResolved).toHaveLength(1);
        expect(fallbackResolved[0]?.key).toBe(resolved[0]?.key);

        await expect(pool2.resolveTokensToItems(driver, ['draftpic:missing12345678901234'])).rejects.toThrow(/Cannot resolve/i);
    });

    it('② modifyTransaction preserves or replaces offline pictures, cleans unreferenced files, keeps seq/session', async () => {
        const u1 = await routes.uploadTransactionPicture({
            pictureFile: new File([new Uint8Array([1, 1, 1])], 'one.png')
        });
        const u2 = await routes.uploadTransactionPicture({
            pictureFile: new File([new Uint8Array([2, 2, 2])], 'two.jpg')
        });
        const created = await routes.addTransaction(
            makeCreateReq({ pictureIds: [u1.pictureId, u2.pictureId] })
        );
        const beforeRows = await readOutboxRows(driver);
        const beforeRow = beforeRows[0];
        expect(beforeRow).toBeDefined();
        if (!beforeRow) {
            return;
        }
        const beforeItems = parseLocalPictureItems(beforeRow.offline_pictures_json);
        const firstPath = beforeItems[0]?.localPath ?? '';
        const secondPath = beforeItems[1]?.localPath ?? '';

        // 1) Pass previous VO's pictureIds back (resolved via outbox fallback since pool entries consumed).
        const voPictureIds = (created.pictures ?? []).map((p) => p.pictureId);
        expect(voPictureIds).toEqual([u1.pictureId, u2.pictureId]);
        const updatedSame = await routes.modifyTransaction(
            makeModifyReq(created.id, { pictureIds: voPictureIds, notes: '' })
        );
        expect(updatedSame.sourceAmount).toBe(2500);
        expect(updatedSame.notes).toBe('');
        expect(updatedSame.pictures).toHaveLength(2);
        const afterSameRow = (await readOutboxRows(driver))[0];
        expect(afterSameRow?.seq).toBe(beforeRow.seq);
        expect(afterSameRow?.client_session_id).toBe(beforeRow.client_session_id);
        expect(JSON.parse(afterSameRow?.payload ?? '{}')['pictureIds']).toEqual([]);
        expect(parseLocalPictureItems(afterSameRow?.offline_pictures_json).map((it) => it.localPath)).toEqual([
            firstPath,
            secondPath
        ]);

        // 2) Omit pictureIds (undefined) -> preserve offline_pictures_json unchanged.
        const omittedReq = { ...makeModifyReq(created.id, { sourceAmount: 3000 }), pictureIds: undefined } as unknown as TransactionModifyRequest;
        await routes.modifyTransaction(omittedReq);
        const afterOmittedRow = (await readOutboxRows(driver))[0];
        expect(parseLocalPictureItems(afterOmittedRow?.offline_pictures_json)).toHaveLength(2);

        // 3) Drop one token -> 1 item remains, removed local file cleaned up.
        const updatedDrop = await routes.modifyTransaction(
            makeModifyReq(created.id, { pictureIds: [u2.pictureId] })
        );
        expect(updatedDrop.pictures).toHaveLength(1);
        expect(updatedDrop.pictures?.[0]?.pictureId).toBe(u2.pictureId);
        const afterDropItems = parseLocalPictureItems((await readOutboxRows(driver))[0]?.offline_pictures_json);
        expect(afterDropItems).toHaveLength(1);
        expect(afterDropItems[0]?.localPath).toBe(secondPath);
        expect(await platform.fileStore.exists(firstPath)).toBe(false);
        expect(await platform.fileStore.exists(secondPath)).toBe(true);
        expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it('③ deleteTransaction returns === true and removes local rows, outbox row and unreferenced files', async () => {
        const up = await routes.uploadTransactionPicture({
            pictureFile: new Uint8Array([7, 7, 7, 7])
        });
        const created = await routes.addTransaction(makeCreateReq({ pictureIds: [up.pictureId] }));
        const items = parseLocalPictureItems((await readOutboxRows(driver))[0]?.offline_pictures_json);
        expect(items).toHaveLength(1);
        const localPath = items[0]?.localPath ?? '';

        const result = await routes.deleteTransaction({ id: created.id });
        expect(result).toBe(true);
        const txRows = await driver.query<{ count: number }>(
            'SELECT COUNT(*) AS "count" FROM "transaction"'
        );
        expect(Number(txRows[0]?.count)).toBe(0);
        expect(await readOutboxRows(driver)).toHaveLength(0);
        expect(await platform.fileStore.exists(localPath)).toBe(false);
        expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it('④ modify/delete reject with DRAFT_NOT_EDITABLE after pushed_once=1 or non-pending/server IDs, DB unchanged', async () => {
        const created = await routes.addTransaction(makeCreateReq());
        const modify = makeModifyReq(created.id, { pictureIds: [] });

        // Wrap through A24 runLocalCall to verify A27 interop shape as well.
        const wrappedModify = await runLocalCall(() => routes.modifyTransaction(modify));
        expect(wrappedModify.data.success).toBe(true);

        await driver.run('UPDATE "outbox" SET "pushed_once" = 1 WHERE "local_id" = ?', [created.id]);
        const outboxBefore = await readOutboxRows(driver);
        const txBefore = await driver.query<{ sourceAmount?: unknown; amount: unknown }>(
            'SELECT "amount" FROM "transaction" WHERE "transaction_id" = ?',
            [created.id]
        );

        await expect(routes.modifyTransaction(modify)).rejects.toMatchObject({ code: DRAFT_NOT_EDITABLE });
        await expect(routes.deleteTransaction({ id: created.id })).rejects.toMatchObject({ code: DRAFT_NOT_EDITABLE });
        // Picture resolution errors never bypass draft gating either.
        await expect(
            routes.modifyTransaction({ ...modify, pictureIds: [outboxBefore[0]?.client_session_id ?? 'x'] })
        ).rejects.toBeDefined();

        const wrappedReject = await runLocalCall(() => routes.deleteTransaction({ id: created.id })).then(
            (): { message: string; processed: boolean; response?: { data?: { success?: boolean } } } => ({
                message: 'unexpected-resolve',
                processed: true
            }),
            (err: unknown) => err as {
                message: string;
                processed: boolean;
                response?: { data?: { success?: boolean } };
            }
        );
        expect(wrappedReject.processed).toBe(false);
        expect(wrappedReject.message).toBeTruthy();
        expect(wrappedReject.response?.data?.success).toBe(false);

        expect(await readOutboxRows(driver)).toEqual(outboxBefore);
        const txAfter = await driver.query<{ amount: unknown }>(
            'SELECT "amount" FROM "transaction" WHERE "transaction_id" = ?',
            [created.id]
        );
        expect(txAfter).toEqual(txBefore);

        // Positive / server IDs are always rejected locally with zero network calls.
        await expect(routes.modifyTransaction(makeModifyReq('12345'))).rejects.toMatchObject({
            code: DRAFT_NOT_EDITABLE
        });
        await expect(routes.deleteTransaction({ id: '12345' })).rejects.toMatchObject({
            code: DRAFT_NOT_EDITABLE
        });
        await expect(
            runLocalCall(() => routes.modifyTransaction(makeModifyReq('12345')))
        ).rejects.toMatchObject({ processed: false });
        expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it('⑤ unknown/server pictureIds reject addTransaction with 0 new rows and preserve pool on failure; removeUnused rules', async () => {
        const valid = await routes.uploadTransactionPicture({
            pictureFile: new Uint8Array([5, 5, 5])
        });

        await expect(
            routes.addTransaction(makeCreateReq({ pictureIds: ['12345'] }))
        ).rejects.toThrow(/Cannot resolve/i);
        await expect(
            routes.addTransaction(makeCreateReq({ pictureIds: ['draftpic:deadbeefdeadbeefdeadbeef'] }))
        ).rejects.toThrow(/Cannot resolve/i);
        expect(await readOutboxRows(driver)).toHaveLength(0);

        // Valid token + failing create (invalid category FK): pool mapping & local file are kept.
        const beforeItem = await pool.getPoolItem(valid.pictureId);
        await expect(
            routes.addTransaction(
                makeCreateReq({ categoryId: '999999', pictureIds: [valid.pictureId] })
            )
        ).rejects.toThrow();
        expect(await pool.getPoolItem(valid.pictureId)).toEqual(beforeItem);
        expect(beforeItem && (await platform.fileStore.exists(beforeItem.localPath))).toBe(true);

        // removeUnusedTransactionPicture on server ID -> reject with specified message, 0 network.
        await expect(routes.removeUnusedTransactionPicture({ id: '12345' })).rejects.toThrow(
            /服务端已上传图片的删除请到网页版操作/
        );
        expect(fetchSpy).toHaveBeenCalledTimes(0);

        // removeUnusedTransactionPicture on unused draftpic token -> true + file removed + pool entry gone.
        expect(await routes.removeUnusedTransactionPicture({ id: valid.pictureId })).toBe(true);
        expect(await pool.getPoolItem(valid.pictureId)).toBeUndefined();
        expect(beforeItem && (await platform.fileStore.exists(beforeItem.localPath))).toBe(false);

        // removeUnusedTransactionPicture on referenced item -> pool entry removed but file kept.
        const kept = await pool.addDraftPicture({ pictureFile: new Uint8Array([8, 8, 8]) });
        const keptItem = await pool.getPoolItem(kept.pictureId);
        expect(keptItem).toBeDefined();
        if (!keptItem) {
            return;
        }
        await createLocalTransaction(driver, {
            payload: makeCreateReq(),
            offlinePictures: [keptItem]
        });
        const picOnlyRoutes = createPictureWriteRoutes({ getDriver: async () => driver, pool });
        expect(await picOnlyRoutes.removeUnusedTransactionPicture({ id: kept.pictureId })).toBe(true);
        expect(await pool.getPoolItem(kept.pictureId)).toBeUndefined();
        expect(await platform.fileStore.exists(keptItem.localPath)).toBe(true);
        expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it('uses injected custom resolvePictures dep when provided and supports optional cleanup helper', async () => {
        const customPics = [{ pictureId: 'custom-1', originalUrl: 'memory://custom/1.png' }];
        const customRoutes = createWriteRoutes({
            getDriver: async () => driver,
            pool,
            platform,
            resolvePictures: async () => customPics
        });
        const vo = await customRoutes.addTransaction(makeCreateReq());
        expect(vo.pictures).toEqual(customPics);
        expect(await pool.cleanupUnusedPoolItems(driver)).toBe(0);
        expect(await createWriteRoutes({
            getDriver: () => driver,
            pool,
            platform
        }).uploadTransactionPicture({ pictureFile: new Uint8Array([1, 2, 3]) })).toMatchObject({
            pictureId: expect.stringMatching(/^draftpic:/)
        });
    });
});
