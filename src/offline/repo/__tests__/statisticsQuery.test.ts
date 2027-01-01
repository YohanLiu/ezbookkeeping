import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    clientOffsetMinutesAt,
    localDateTimeParts,
    computeCoarseRangeWindow,
    computeYearMonthCoarseWindow,
    rowYearMonth,
    queryTransactionStatisticsLocal,
    queryTransactionStatisticsTrendsLocal
} from '../statisticsQuery.ts';

async function insertTx(
    driver: SqliteDriver,
    f: { id: string; type: number; categoryId: string; accountId: string; amount: string; timeMs: number; offsetMin?: number; relatedId?: string; deleted?: number }
): Promise<void> {
    await driver.run(
        `INSERT INTO "transaction"
         ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "related_account_id", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time")
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 1700000000, 1700000000, 0)`,
        [f.id, f.deleted ?? 0, f.type, f.categoryId, f.accountId, f.timeMs, f.offsetMin ?? 0, f.amount, f.relatedId ?? '0', f.type === 4 || f.type === 5 ? f.accountId === '' ? '0' : f.relatedId ?? '0' : '0']
    );
}

async function insertTransfer(
    driver: SqliteDriver,
    mainId: string,
    secondId: string,
    srcAcc: string,
    dstAcc: string,
    amount: string,
    timeMs: number
): Promise<void> {
    await driver.run(
        `INSERT INTO "transaction" ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time")
         VALUES (?, 1, 0, 4, '99', ?, ?, 0, ?, ?, ?, ?, '', 1700000000, 1700000000, 0)`,
        [mainId, srcAcc, timeMs, amount, secondId, dstAcc, amount]
    );
    await driver.run(
        `INSERT INTO "transaction" ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time")
         VALUES (?, 1, 0, 5, '99', ?, ?, 0, ?, ?, ?, ?, '', 1700000000, 1700000000, 0)`,
        [secondId, dstAcc, timeMs + 1, amount, mainId, srcAcc, amount]
    );
}

describe('statisticsQuery (local statistics & trends)', () => {
    let driver: SqliteDriver;
    const oldTz = process.env['TZ'];

    beforeEach(async () => {
        process.env['TZ'] = 'UTC';
        driver = await createTestDriverWithSchema();
    });

    afterEach(async () => {
        await driver.close?.();
        process.env['TZ'] = oldTz;
    });

    it('groups non-transfer amounts with BigInt string precision and excludes soft-deleted/type=1', async () => {
        await insertTx(driver, { id: '1', type: 3, categoryId: '10', accountId: '20', amount: '9007199254740993', timeMs: 1700000000000 });
        await insertTx(driver, { id: '2', type: 3, categoryId: '10', accountId: '20', amount: '1', timeMs: 1700000001000 });
        await insertTx(driver, { id: '3', type: 2, categoryId: '11', accountId: '20', amount: '500', timeMs: 1700000002000 });
        await insertTx(driver, { id: '4', type: 1, categoryId: '12', accountId: '20', amount: '999', timeMs: 1700000003000 });
        await insertTx(driver, { id: '5', type: 3, categoryId: '10', accountId: '20', amount: '888', timeMs: 1700000004000, deleted: 1 });

        const res = await queryTransactionStatisticsLocal(driver, { useTransactionTimezone: false });
        expect(res.items).toHaveLength(2);
        const expense = res.items.find((i) => i.categoryId === '10');
        expect(expense?.amount).toBe('9007199254740994');
        expect(expense && 'relatedAccountId' in expense).toBe(false);
        expect(expense && 'relatedAccountType' in expense).toBe(false);
        expect(res.startTime).toBe(0);
        expect(res.endTime).toBe(0);
    });

    it('preserves 63-bit non-float64 IDs and maps transfer legs relatedAccountType 4->2, 5->1', async () => {
        await insertTx(driver, { id: '3862559306972921857', type: 3, categoryId: '3861054316206882833', accountId: '3861054953741090817', amount: '108800', timeMs: 1700000000000 });
        await insertTransfer(driver, '3001', '3002', '3861054953741090817', '3861055052525338624', '2000', 1700000005000);

        const res = await queryTransactionStatisticsLocal(driver, {});
        const item = res.items.find((i) => i.categoryId === '3861054316206882833');
        expect(item?.accountId).toBe('3861054953741090817');
        const tOut = res.items.find((i) => i.relatedAccountType === 2);
        const tIn = res.items.find((i) => i.relatedAccountType === 1);
        expect(tOut?.amount).toBe('2000');
        expect(tIn?.amount).toBe('2000');
        expect(tOut?.accountId).toBe('3861054953741090817');
        expect(tOut?.relatedAccountId).toBe('3861055052525338624');
        expect(tIn?.accountId).toBe('3861055052525338624');
    });

    it('time boundary branch false: tight ms interval and zero bounds skipped; tag & keyword filters apply', async () => {
        await insertTx(driver, { id: '10', type: 3, categoryId: '1', accountId: '1', amount: '10', timeMs: 2000 * 1000 });
        await insertTx(driver, { id: '11', type: 3, categoryId: '1', accountId: '1', amount: '20', timeMs: 2050 * 1000 });
        await insertTx(driver, { id: '12', type: 3, categoryId: '1', accountId: '1', amount: '40', timeMs: 2050 * 1000 + 999 });
        await insertTx(driver, { id: '13', type: 3, categoryId: '1', accountId: '1', amount: '80', timeMs: 2051 * 1000 });

        const tight = await queryTransactionStatisticsLocal(driver, { startTime: 2000, endTime: 2050, useTransactionTimezone: false });
        expect(tight.items).toHaveLength(1);
        expect(tight.items[0]?.amount).toBe('70'); // 10 + 20 + 40 = 70, excludes 80

        await driver.run(`INSERT INTO "transaction_tag_index" ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time") VALUES ('9301', 1, 0, 2000000, '5', '10', 1700000000)`);
        await driver.run(`INSERT INTO "transaction_notes" ("transaction_id", "uid", "deleted", "content", "created_unix_time") VALUES ('11', 1, 0, ?, 1700000000)`, [new TextEncoder().encode('noteOnlyKw')]);
        await driver.run(`UPDATE "transaction" SET "comment" = 'hello' WHERE "transaction_id" = '10'`);

        const tagged = await queryTransactionStatisticsLocal(driver, { tagFilter: 'none' });
        const taggedAll = tagged.items.reduce((acc, i) => acc + BigInt(i.amount), 0n);
        expect(taggedAll).toBe(140n); // non-tagged rows: 20 + 40 + 80
        const kw = await queryTransactionStatisticsLocal(driver, { keyword: 'noteOnlyKw' });
        expect(kw.items).toHaveLength(0);
        const kwMatch = await queryTransactionStatisticsLocal(driver, { keyword: 'hello' });
        expect(kwMatch.items[0]?.amount).toBe('10');
    });

    it('time boundary branch true: coarse window + per-row timezone strftime filter (not tight interval)', async () => {
        // Device TZ is UTC (process.env['TZ'] = 'UTC'). Per plan formula coarse margins are -840s/+720s.
        const start = 1700006400;
        const end = 1700092799;
        // Row A: 5 min AFTER end (outside tight range, inside coarse +720s margin); own offset -5min shifts local back to exact end -> passes per-row strftime.
        await insertTx(driver, { id: '9101', type: 3, categoryId: '5', accountId: '5', amount: '123', timeMs: (end + 300) * 1000, offsetMin: -5 });
        // Row B: 30s after start (inside tight range); own offset -1min shifts local 30s BEFORE start -> filtered out by per-row strftime.
        await insertTx(driver, { id: '9102', type: 3, categoryId: '5', accountId: '5', amount: '456', timeMs: (start + 30) * 1000, offsetMin: -1 });

        const tzMode = await queryTransactionStatisticsLocal(driver, { startTime: start, endTime: end, useTransactionTimezone: true });
        expect(tzMode.items).toHaveLength(1);
        expect(tzMode.items[0]?.amount).toBe('123');

        const devMode = await queryTransactionStatisticsLocal(driver, { startTime: start, endTime: end, useTransactionTimezone: false });
        expect(devMode.items).toHaveLength(1);
        expect(devMode.items[0]?.amount).toBe('456');
    });

    it('coarse & year-month window pure helpers formulas and TZ independence', () => {
        process.env['TZ'] = 'UTC';
        const utcClientOffset = clientOffsetMinutesAt(1700000000000);
        expect(utcClientOffset).toBe(0);
        const u = computeCoarseRangeWindow(1700006400, 1700092799);
        expect(u.startCoarseMs).toBe((1700006400 - 840) * 1000);
        expect(u.endCoarseMs).toBe((1700092799 + 720 + 1) * 1000 - 1);

        process.env['TZ'] = 'Asia/Shanghai';
        const shClientOffset = clientOffsetMinutesAt(1700006400000);
        expect(shClientOffset).toBe(480);
        const s = computeCoarseRangeWindow(1700006400, 1700092799);
        expect(s.startCoarseMs).not.toBe(u.startCoarseMs);
        expect(localDateTimeParts(0, 480).date).toBe('1970-01-01');
        expect(rowYearMonth(Date.UTC(2026, 11, 31, 20, 0), 0, true)).toBe(202612);
        expect(rowYearMonth(Date.UTC(2026, 11, 31, 20, 0), 480, true)).toBe(202701);

        const wUtc = computeYearMonthCoarseWindow(2026, 12, 2026, 12);
        process.env['TZ'] = 'America/New_York';
        const wNy = computeYearMonthCoarseWindow(2026, 12, 2026, 12);
        expect(wNy).toEqual(wUtc);
        expect(wUtc.minTimeMs).toBe((Date.UTC(2026, 11, 1) / 1000 - 840 * 60) * 1000);
        expect(wUtc.maxTimeMs).toBe((Date.UTC(2027, 0, 1) / 1000 + 720 * 60) * 1000 - 1);
    });

    it('trends: cross-timezone row beyond W_next counted under endYM with useTransactionTimezone=true', async () => {
        // endYM = 2026-12 -> W_next = Date.UTC(2027,0,1). Row UTC instant = W_next + 5h, rowOffset = -600min (UTC-10) -> local Dec 31 19:00.
        const wNextSec = Date.UTC(2027, 0, 1) / 1000;
        const txMs = (wNextSec + 5 * 3600) * 1000;
        await insertTx(driver, { id: '9103', type: 3, categoryId: '7', accountId: '7', amount: '77', timeMs: txMs, offsetMin: -600 });
        await insertTx(driver, { id: '9104', type: 3, categoryId: '7', accountId: '7', amount: '33', timeMs: Date.UTC(2026, 11, 15, 12, 0), offsetMin: -600 });

        const trends = await queryTransactionStatisticsTrendsLocal(driver, { startYearMonth: '2026-12', endYearMonth: '2026-12', useTransactionTimezone: true });
        expect(trends).toHaveLength(1);
        expect(trends[0]).toMatchObject({ year: 2026, month: 12 });
        const sum = trends[0]!.items.reduce((a, b) => a + BigInt(b.amount), 0n);
        expect(sum).toBe(110n);

        // Non-transfer trends (device TZ UTC) would not count the cross row in December.
        const devTrends = await queryTransactionStatisticsTrendsLocal(driver, { startYearMonth: '2026-12', endYearMonth: '2026-12', useTransactionTimezone: false });
        const devSum = devTrends[0]!.items.reduce((a, b) => a + BigInt(b.amount), 0n);
        expect(devSum).toBe(33n);
    });

    it('trends: empty/missing year-month unlimited, invalid -> [], one-sided bounds, non-empty months sorted, {} safe', async () => {
        await insertTx(driver, { id: '9201', type: 3, categoryId: '1', accountId: '1', amount: '10', timeMs: Date.UTC(2026, 11, 15, 12, 0) });
        await insertTx(driver, { id: '9202', type: 3, categoryId: '1', accountId: '1', amount: '20', timeMs: Date.UTC(2027, 1, 15, 12, 0) }); // Feb 2027 (Jan 2027 empty)

        const all = await queryTransactionStatisticsTrendsLocal(driver, {});
        expect(all.map((t) => [t.year, t.month])).toEqual([[2026, 12], [2027, 2]]);

        const emptyStr = await queryTransactionStatisticsTrendsLocal(driver, { startYearMonth: '', endYearMonth: '' });
        expect(emptyStr.map((t) => [t.year, t.month])).toEqual([[2026, 12], [2027, 2]]);

        expect(await queryTransactionStatisticsTrendsLocal(driver, { startYearMonth: '2026/12' })).toEqual([]);
        expect(await queryTransactionStatisticsTrendsLocal(driver, { endYearMonth: '2026-13' })).toEqual([]);

        const oneSide = await queryTransactionStatisticsTrendsLocal(driver, { startYearMonth: '2027-1' });
        expect(oneSide.map((t) => [t.year, t.month])).toEqual([[2027, 2]]);

        const crossYear = await queryTransactionStatisticsTrendsLocal(driver, { startYearMonth: '2026-12', endYearMonth: '2027-02' });
        expect(crossYear.map((t) => [t.year, t.month])).toEqual([[2026, 12], [2027, 2]]);

        await expect(queryTransactionStatisticsLocal(driver)).resolves.toBeDefined();
        await expect(queryTransactionStatisticsTrendsLocal(driver)).resolves.toBeInstanceOf(Array);
    });
});
