import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Transaction } from '@/models/transaction.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { toTransactionInfoVOs } from '../transactionVo.ts';
import {
    getTransactionVODetail,
    queryAllTransactionsLocal,
    queryTransactionsByMonth,
    queryTransactionsPage
} from '../transactionQuery.ts';

interface TxFixture {
    txId: string;
    accountId?: string;
    type?: number;
    categoryId?: string;
    amount?: number;
    relatedAmount?: number;
    relatedId?: string;
    relatedAccountId?: string;
    time?: number; // ms transaction_time
    utcOffset?: number;
    hideAmount?: number;
    comment?: string | null;
    deleted?: number;
}

async function insertTx(db: SqliteTx, f: TxFixture): Promise<void> {
    await db.run(
        `INSERT INTO "transaction"
         ("transaction_id", "uid", "deleted", "type", "category_id", "account_id",
          "transaction_time", "timezone_utc_offset", "amount", "related_id",
          "related_account_id", "related_account_amount", "hide_amount", "comment",
          "created_unix_time", "updated_unix_time", "deleted_unix_time")
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1700000000, 1700000000, 0)`,
        [
            f.txId,
            f.deleted ?? 0,
            f.type ?? 3,
            f.categoryId ?? '10',
            f.accountId ?? '1',
            f.time ?? 1700000000000,
            f.utcOffset ?? 0,
            f.amount ?? 1000,
            f.relatedId ?? '0',
            f.relatedAccountId ?? '0',
            f.relatedAmount ?? 0,
            f.hideAmount ?? 0,
            f.comment === undefined || f.comment === null ? '' : f.comment
        ]
    );
}

async function insertAccount(db: SqliteTx, accountId: string, parentAccountId = '0', name = `A${accountId}`): Promise<void> {
    await db.run(
        `INSERT INTO "account" ("account_id", "uid", "deleted", "category", "type", "parent_account_id", "name", "currency", "balance")
         VALUES (?, 1, 0, 1, 1, ?, ?, 'CNY', 0)`,
        [accountId, parentAccountId, name]
    );
}

async function insertTagIndex(db: SqliteTx, tagIndexId: string, tagId: string, txId: string, time = 1700000000000, deleted = 0): Promise<void> {
    await db.run(
        `INSERT INTO "transaction_tag_index"
         ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time")
         VALUES (?, 1, ?, ?, ?, ?, 1700000000)`,
        [tagIndexId, deleted, time, tagId, txId]
    );
}

async function insertNotes(db: SqliteTx, txId: string, content: string, deleted = 0): Promise<void> {
    await db.run(
        `INSERT INTO "transaction_notes"
         ("transaction_id", "uid", "deleted", "content", "created_unix_time")
         VALUES (?, 1, ?, ?, 1700000000)`,
        [txId, deleted, new TextEncoder().encode(content)]
    );
}

async function insertOutbox(db: SqliteTx, seq: number, localId: string, opts: { status?: string; pushedOnce?: number; picturesJson?: string | null } = {}): Promise<void> {
    await db.run(
        `INSERT INTO "outbox" ("seq", "epoch", "op", "local_id", "client_session_id", "status", "pushed_once", "payload", "offline_pictures_json")
         VALUES (?, 1, 'add_transaction', ?, ?, ?, ?, '{}', ?)`,
        [seq, localId, `sess-${seq}`, opts.status ?? 'pending', opts.pushedOnce ?? 0, opts.picturesJson ?? null]
    );
}

describe('A10 transactionVo & transactionQuery', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('① returns only the main leg for transfers in page & month, and flips second-leg detail to main leg', async () => {
        const t = 1750000000000; // 2025-06-15T15:06:40Z
        await insertTx(driver, { txId: '1001', type: 4, accountId: '1', relatedAccountId: '2', amount: 5000, relatedAmount: 4800, relatedId: '1002', time: t });
        await insertTx(driver, { txId: '1002', type: 5, accountId: '2', relatedAccountId: '1', amount: 4800, relatedAmount: 5000, relatedId: '1001', time: t + 1 });
        await insertTx(driver, { txId: '1003', type: 3, accountId: '1', amount: 200, time: t - 1000 });
        await insertTagIndex(driver, '9001', '55', '1001', t);
        await insertNotes(driver, '1002', 'second-leg-note');

        const page = await queryTransactionsPage(driver, { count: 20 });
        expect(page.items).toHaveLength(2);
        expect(page.items.map((i) => i.id).sort()).toEqual(['1001', '1003']);
        const transferVo = page.items.find((i) => i.id === '1001');
        expect(transferVo?.type).toBe(4);
        expect(transferVo?.destinationAccountId).toBe('2');
        expect(transferVo?.destinationAmount).toBe(4800);
        expect(transferVo?.sourceAmount).toBe(5000);
        expect(transferVo?.tagIds).toEqual(['55']);
        expect(transferVo?.notes).toBe('');
        const normalVo = page.items.find((i) => i.id === '1003');
        expect(normalVo?.destinationAccountId).toBe('0');
        expect(normalVo?.destinationAmount).toBe(0);

        const d = new Date(t);
        const localMonth = d.getUTCMonth() + 1;
        const monthRes = await queryTransactionsByMonth(driver, { year: d.getUTCFullYear(), month: localMonth });
        expect(monthRes.items).toHaveLength(2);
        expect(monthRes.totalCount).toBe(2);
        expect(monthRes.items.some((i) => i.type === 5)).toBe(false);
        expect('nextTimeSequenceId' in monthRes).toBe(false);

        const detailFromSecond = await getTransactionVODetail(driver, '1002');
        expect(detailFromSecond).not.toBeNull();
        expect(detailFromSecond?.id).toBe('1001');
        expect(detailFromSecond?.type).toBe(4);
        expect(detailFromSecond?.notes).toBe(''); // notes of main leg, not second leg

        const detailMain = await getTransactionVODetail(driver, '1001');
        expect(detailMain?.id).toBe('1001');
        expect(await getTransactionVODetail(driver, '999999')).toBeNull();
        expect(await getTransactionVODetail(driver, 'not-an-id')).toBeNull();

        // Soft-deleted main leg cannot be fetched via its second leg either.
        await driver.run('UPDATE "transaction" SET "deleted" = 1 WHERE "transaction_id" = 1001');
        expect(await getTransactionVODetail(driver, '1002')).toBeNull();

        // Direct VO builder never emits DB type=5 rows.
        const rawSecond = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" WHERE "transaction_id" = 1002');
        const directVos = await toTransactionInfoVOs(rawSecond as never, { db: driver });
        expect(directVos).toEqual([]);
    });

    it('② time === floor(timeSequenceId/1000), string timeSequenceId, and pictures key omitted unless non-empty', async () => {
        await insertTx(driver, { txId: '2001', time: 1712345678456, utcOffset: -300, comment: null });
        await insertNotes(driver, '2001', '中文备注 🎉\nline2');

        const page = await queryTransactionsPage(driver, {});
        expect(page.items).toHaveLength(1);
        const vo = page.items[0]!;
        expect(typeof vo.timeSequenceId).toBe('string');
        expect(vo.timeSequenceId).toBe('1712345678456');
        expect(vo.time).toBe(Math.floor(1712345678456 / 1000));
        expect(vo.utcOffset).toBe(-300);
        expect(vo.comment).toBe('');
        expect(vo.notes).toBe('中文备注 🎉\nline2');

        // Direct VO assembly converts SQL NULL comment to '' as well.
        const rawRow = (await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" WHERE "transaction_id" = 2001'))[0]!;
        const nullCommentVos = await toTransactionInfoVOs([{ ...rawRow, comment: null } as never], { db: driver });
        expect(nullCommentVos[0]!.comment).toBe('');
        expect(Object.prototype.hasOwnProperty.call(vo, 'pictures')).toBe(false);
        for (const embedded of ['category', 'sourceAccount', 'destinationAccount', 'tags', 'geoLocation']) {
            expect(Object.prototype.hasOwnProperty.call(vo, embedded)).toBe(false);
        }

        const emptyPics = await queryTransactionsPage(driver, {}, { resolvePictures: async () => [] });
        expect(Object.prototype.hasOwnProperty.call(emptyPics.items[0]!, 'pictures')).toBe(false);
        const undefPics = await getTransactionVODetail(driver, '2001', { resolvePictures: async () => undefined });
        expect(Object.prototype.hasOwnProperty.call(undefPics!, 'pictures')).toBe(false);

        const withPics = await queryTransactionsPage(driver, { withPictures: true }, {
            resolvePictures: async (id) => [{ pictureId: `pic-${id}`, originalUrl: 'file:///local/cache/pic.jpg' }]
        });
        expect(withPics.items[0]!.pictures).toEqual([{ pictureId: 'pic-2001', originalUrl: 'file:///local/cache/pic.jpg' }]);
    });

    it('③ editable is true only for negative pending & pushed_once=0 local drafts; respects deleted tags/notes', async () => {
        await insertTx(driver, { txId: '-1', time: 1712000000001 });
        await insertOutbox(driver, 1, '-1', { status: 'pending', pushedOnce: 0 });
        await insertTx(driver, { txId: '-2', time: 1712000000002 });
        await insertOutbox(driver, 2, '-2', { status: 'pending', pushedOnce: 1 });
        await insertTx(driver, { txId: '-3', time: 1712000000003 });
        await insertOutbox(driver, 3, '-3', { status: 'pushed', pushedOnce: 0 });
        await insertTx(driver, { txId: '-4', time: 1712000000004 });
        await insertOutbox(driver, 4, '-4', { status: 'failed', pushedOnce: 0 });
        await insertTx(driver, { txId: '-5', time: 1712000000005 }); // no outbox row
        await insertTx(driver, { txId: '3001', time: 1712000000006 }); // server positive row
        await insertOutbox(driver, 5, '3001', { status: 'pending', pushedOnce: 0 });

        await insertTagIndex(driver, '90001', '71', '-1');
        await insertTagIndex(driver, '90002', '72', '-1', 1712000000001, 1); // deleted tag
        await insertNotes(driver, '-1', 'deleted-note', 1); // deleted notes

        const page = await queryTransactionsPage(driver, { count: 50 });
        const byId = new Map(page.items.map((i) => [i.id, i]));
        expect(byId.get('-1')?.editable).toBe(true);
        for (const id of ['-2', '-3', '-4', '-5', '3001']) {
            expect(byId.get(id)?.editable).toBe(false);
        }
        expect(byId.get('-1')?.tagIds).toEqual(['71']);
        expect(byId.get('-1')?.notes).toBe('');
        expect(page.items.every((i) => i.type !== 5)).toBe(true);
    });

    it('④ paginates 25 rows with count=10 in 10/10/5 pages with zero duplicate or missing ids', async () => {
        const baseTime = 1710000000000;
        const expectedIds: string[] = [];
        for (let i = 0; i < 25; i++) {
            // Descending times: newest i=0 first.
            const id = String(50000 - i);
            expectedIds.push(id);
            await insertTx(driver, { txId: id, time: baseTime + (25 - i) * 1000 });
        }

        const p1 = await queryTransactionsPage(driver, { count: 10, withCount: true });
        expect(p1.items).toHaveLength(10);
        expect(p1.totalCount).toBe(25);
        expect(typeof p1.nextTimeSequenceId).toBe('string');

        const p2 = await queryTransactionsPage(driver, { count: 10, maxTime: p1.nextTimeSequenceId });
        expect(p2.items).toHaveLength(10);
        expect(p2.totalCount).toBeUndefined();
        expect(typeof p2.nextTimeSequenceId).toBe('string');

        const p3 = await queryTransactionsPage(driver, { count: 10, maxTime: p2.nextTimeSequenceId });
        expect(p3.items).toHaveLength(5);
        expect(p3.nextTimeSequenceId).toBeUndefined();

        const merged = [...p1.items, ...p2.items, ...p3.items].map((i) => i.id);
        expect(merged).toEqual(expectedIds);
        expect(new Set(merged).size).toBe(25);

        // OFFSET mode when page > 1 and maxTime is absent.
        const offsetP2 = await queryTransactionsPage(driver, { count: 10, page: 2 });
        expect(offsetP2.items.map((i) => i.id)).toEqual(p2.items.map((i) => i.id));

        // Closed-interval string/number maxTime + minTime compatibility.
        const byRange = await queryTransactionsPage(driver, { minTime: String(baseTime + 24 * 1000), maxTime: baseTime + 25 * 1000, count: 50 });
        expect(byRange.items.map((i) => i.id)).toEqual([expectedIds[0], expectedIds[1]]);
    });

    it('⑤ groups month by each row timezone_utc_offset rather than UTC or device timezone', async () => {
        // 2026-05-31 23:30:00 UTC -> with +480 min (+8h) it is 2026-06-01 07:30:00 local.
        const utcSec = Date.UTC(2026, 4, 31, 23, 30, 0) / 1000;
        await insertTx(driver, { txId: '6001', time: utcSec * 1000, utcOffset: 480, comment: 'plus8' });
        await insertTx(driver, { txId: '6002', time: utcSec * 1000, utcOffset: 0, comment: 'utc0' });

        const june = await queryTransactionsByMonth(driver, { year: 2026, month: 6 });
        expect(june.items.map((i) => i.id)).toEqual(['6001']);
        expect(june.totalCount).toBe(1);

        const may = await queryTransactionsByMonth(driver, { year: 2026, month: 5 });
        expect(may.items.map((i) => i.id)).toEqual(['6002']);
        expect(may.totalCount).toBe(1);

        expect(() => void 0).not.toThrow();
        await expect(queryTransactionsByMonth(driver, { year: 2026, month: 13 })).rejects.toThrow(RangeError);
    });

    it('⑥ accountIds accepts comma string or array and expands sub-accounts of parent account', async () => {
        await insertAccount(driver, '10', '0', 'Parent');
        await insertAccount(driver, '11', '10', 'Sub1');
        await insertAccount(driver, '12', '11', 'SubSub');
        await insertAccount(driver, '20', '0', 'Other');
        await insertTx(driver, { txId: '7001', accountId: '10', categoryId: '101', amount: 100 });
        await insertTx(driver, { txId: '7002', accountId: '11', categoryId: '102', amount: 200 });
        await insertTx(driver, { txId: '7003', accountId: '12', categoryId: '101', amount: 300 });
        await insertTx(driver, { txId: '7004', accountId: '20', categoryId: '101', amount: 400 });

        const byParent = await queryTransactionsPage(driver, { accountIds: '10' });
        expect(byParent.items.map((i) => i.id).sort()).toEqual(['7001', '7002', '7003']);

        const byComma = await queryTransactionsPage(driver, { accountIds: '11, 20' });
        expect(byComma.items.map((i) => i.id).sort()).toEqual(['7002', '7003', '7004']);

        const byArray = await queryTransactionsPage(driver, { accountIds: ['20'] });
        expect(byArray.items.map((i) => i.id)).toEqual(['7004']);

        const byCat = await queryTransactionsPage(driver, { categoryIds: '101', accountIds: '10' });
        expect(byCat.items.map((i) => i.id).sort()).toEqual(['7001', '7003']);
    });

    it('⑦ Transaction.of(vo) maps every field cleanly, and camelCase filters behave correctly', async () => {
        const t1 = 1715000000000;
        await insertTx(driver, { txId: '-42', accountId: '1', type: 4, categoryId: '31', amount: 12345, relatedAmount: 12345, relatedId: '-43', relatedAccountId: '2', time: t1, utcOffset: 480, hideAmount: 1, comment: '100%_special 转账' });
        await insertTx(driver, { txId: '-43', accountId: '2', type: 5, categoryId: '31', amount: 12345, relatedId: '-42', relatedAccountId: '1', time: t1 + 1 });
        await insertTx(driver, { txId: '42', accountId: '1', type: 1, categoryId: '0', amount: 500, time: t1 - 5000, comment: 'init balance' });
        await insertOutbox(driver, 42, '-42', { status: 'pending', pushedOnce: 0 });
        await insertTagIndex(driver, '77', '888', '-42');
        await insertNotes(driver, '-42', '旅行备注');
        await driver.run('INSERT INTO "transaction_picture_info" ("picture_id", "uid", "deleted", "transaction_id", "picture_extension") VALUES (\'8001\', 1, 0, -42, \'jpg\')');
        await insertTx(driver, { txId: '-44', accountId: '1', type: 3, categoryId: '32', amount: 999, time: t1 - 9000 });
        await insertOutbox(driver, 43, '-44', { status: 'pending', pushedOnce: 0, picturesJson: '[{"key":"staging_pictures/dev/a.jpg"}]' });

        const page = await queryTransactionsPage(driver, { type: 4 });
        expect(page.items).toHaveLength(1);
        const vo = page.items[0]!;
        const tx = Transaction.of(vo);
        expect(tx.id).toBe('-42');
        expect(tx.timeSequenceId).toBe(String(t1));
        expect(tx.type).toBe(4);
        expect(tx.categoryId).toBe('31');
        expect(tx.time).toBe(Math.floor(t1 / 1000));
        expect(tx.utcOffset).toBe(480);
        expect(tx.sourceAccountId).toBe('1');
        expect(tx.destinationAccountId).toBe('2');
        expect(tx.sourceAmount).toBe(12345);
        expect(tx.destinationAmount).toBe(12345);
        expect(tx.hideAmount).toBe(true);
        expect(tx.tagIds).toEqual(['888']);
        expect(tx.comment).toBe('100%_special 转账');
        expect(tx.notes).toBe('旅行备注');
        expect(tx.editable).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(vo, 'pictures')).toBe(false);
        expect(tx.pictures).toEqual([]);

        expect((await queryTransactionsPage(driver, { type: 1 })).items.map((i) => i.id)).toEqual(['42']);
        expect((await queryTransactionsPage(driver, { type: 0 })).items).toHaveLength(3); // 3 main legs, type=5 excluded

        // tagFilter `1:<ids>` contains match and `none` no-tag filter.
        expect((await queryTransactionsPage(driver, { tagFilter: '1:888' })).items.map((i) => i.id)).toEqual(['-42']);
        expect((await queryTransactionsPage(driver, { tagFilter: 'none' })).items.map((i) => i.id).sort()).toEqual(['-44', '42']);

        // keyword matches notes content and escapes LIKE wildcards.
        expect((await queryTransactionsPage(driver, { keyword: '旅行' })).items.map((i) => i.id)).toEqual(['-42']);
        expect((await queryTransactionsPage(driver, { keyword: '%_' })).items.map((i) => i.id)).toEqual(['-42']);

        // amountFilter operators and malformed fallback (no throw).
        expect((await queryTransactionsPage(driver, { amountFilter: 'gt:1000' })).items.map((i) => i.id)).toEqual(['-42']);
        expect((await queryTransactionsPage(driver, { amountFilter: 'bt:400:600' })).items.map((i) => i.id)).toEqual(['42']);
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
        expect((await queryTransactionsPage(driver, { amountFilter: 'weird:filter', tagFilter: 'bad-format' })).items).toHaveLength(3);
        expect(debugSpy).toHaveBeenCalled();

        // mustHavePictures matches both server picture_info and local outbox offline pictures.
        expect((await queryTransactionsPage(driver, { mustHavePictures: true })).items.map((i) => i.id).sort()).toEqual(['-42', '-44']);

        const detail = await getTransactionVODetail(driver, '-43');
        expect(detail?.id).toBe('-42');
        expect(Transaction.of(detail!).notes).toBe('旅行备注');
    });
});


describe('63-bit ID CAST AS TEXT precision guard (native bridge regression)', () => {
    it('returns exact IDs beyond 2^53 even when INTEGER arrives as float64 number and detail lookup succeeds', async () => {
        const db = await createTestDriverWithSchema();
        try {
            // ...1857 is NOT representable as an IEEE-754 float64 (rounds to ...1856).
            const bigTx = '3862559306972921857';
            const bigAccount = '3861054953741090817';
            const bigCategory = '3861054316206882835';
            await insertTx(db, { txId: bigTx, accountId: bigAccount, categoryId: bigCategory, amount: 1800, time: 1767198600000 });

            const page = await queryTransactionsPage(db, { count: 20 });
            expect(page.items).toHaveLength(1);
            expect(page.items[0]!.id).toBe(bigTx);
            expect(page.items[0]!.sourceAccountId).toBe(bigAccount);
            expect(page.items[0]!.categoryId).toBe(bigCategory);
            expect(page.items[0]!.sourceAmount).toBe(1800);

            const detail = await getTransactionVODetail(db, bigTx);
            expect(detail).not.toBeNull();
            expect(detail!.id).toBe(bigTx);
            expect(detail!.sourceAmount).toBe(1800);
        } finally {
            await db.close?.();
        }
    });
});


describe('queryAllTransactionsLocal (T04 full local query)', () => {
    it('filters soft-deleted/type=5, exact 63-bit IDs, second boundaries, tag 0-3/none and comment-only keyword, withPictures', async () => {
        const db = await createTestDriverWithSchema();
        try {
            const ins = async (id: string, type: number, amount: string, timeMs: number, comment: string, deleted = 0) => {
                await db.run(
                    `INSERT INTO "transaction" ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time")
                     VALUES (?, 1, ?, ?, '10', '1', ?, 0, ?, '0', '0', 0, ?, 1700000000, 1700000000, 0)`,
                    [id, deleted, type, timeMs, amount, comment]
                );
            };
            await ins('1001', 3, '10', 2000 * 1000, 'Apple pie');
            await ins('1002', 2, '20', 2000 * 1000 + 999, 'Coffee notes only here');
            await ins('1003', 4, '30', 2001 * 1000, 'Transfer main', 0); // end*1000+999 at end=2001? end=2001 includes 2001.999 -> use end=2000 to exclude
            await ins('1004', 1, '40', 2002 * 1000, 'Balance adj');
            await ins('1005', 5, '30', 2000 * 1000, 'Second leg');
            await ins('1006', 3, '50', 2000 * 1000, 'Deleted', 1);
            await ins('3862559306972921887', 3, '60', 1500 * 1000, 'Big id row');

            await db.run(`INSERT INTO "transaction_tag_index" ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time") VALUES (1, 1, 0, 2000000, '5', '1001', 1700000000)`);
            await db.run(`INSERT INTO "transaction_notes" ("transaction_id", "uid", "deleted", "content", "created_unix_time") VALUES ('1002', 1, 0, ?, 1700000000)`, [new TextEncoder().encode('SecretKeywordInNotes')]);

            const all = await queryAllTransactionsLocal(db, {});
            expect(all.some((x) => x.id === '1005' || x.id === '1006')).toBe(false);
            expect(all.some((x) => x.id === '1001' && x.sourceAmount === 10)).toBe(true);
            expect(all.some((x) => x.id === '3862559306972921887')).toBe(true);
            // Sorted DESC by transaction_time
            for (let i = 1; i < all.length; i++) {
                expect(Number(all[i - 1]!.timeSequenceId)).toBeGreaterThanOrEqual(Number(all[i]!.timeSequenceId));
            }

            const bound = await queryAllTransactionsLocal(db, { startTime: 2000, endTime: 2000 });
            expect(bound.map((x) => x.id)).toContain('1001');
            expect(bound.map((x) => x.id)).toContain('1002'); // end*1000+999 included
            expect(bound.map((x) => x.id)).not.toContain('1003'); // 2001s excluded

            expect((await queryAllTransactionsLocal(db, { tagFilter: 'none' })).some((x) => x.id === '1001')).toBe(false);
            expect((await queryAllTransactionsLocal(db, { tagFilter: '0:5' })).map((x) => x.id)).toEqual(['1001']);
            expect((await queryAllTransactionsLocal(db, { tagFilter: '2:5' })).map((x) => x.id)).not.toContain('1001');

            expect(await queryAllTransactionsLocal(db, { keyword: 'SecretKeywordInNotes' })).toEqual([]);
            expect((await queryAllTransactionsLocal(db, { keyword: 'apple', matchMode: 1 })).map((x) => x.id)).toContain('1001');

            expect(Array.isArray(await queryAllTransactionsLocal(db, undefined))).toBe(true);
            const withPics = await queryAllTransactionsLocal(db, { withPictures: true }, { resolvePictures: async () => [{ id: 'picX' } as never] });
            expect(withPics.some((x) => x.pictures?.length === 1)).toBe(true);
        } finally {
            await db.close?.();
        }
    });
});
