import { afterEach, describe, expect, it } from 'vitest';

import type { TransactionAmountsRequestParams } from '@/models/transaction.ts';
import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    aggregateTransactionAmounts,
    aggregateTransactionDailyAmounts
} from '../overviewAmounts.ts';
import { aggregateUnreconciledCounts } from '../overviewUnreconciled.ts';

interface AccountFixture {
    accountId: string;
    currency?: string;
    hidden?: number;
    deleted?: number;
    type?: number;
    extend?: string | Uint8Array | null;
}

interface TxFixture {
    txId: string;
    accountId: string;
    categoryId?: string;
    type: number;
    amount: number | string;
    relatedAmount?: number | string;
    txTime: number;
    offsetMin?: number;
    relatedId?: string;
    deleted?: number;
}

const openDrivers: SqliteDriver[] = [];

async function newDriver(): Promise<SqliteDriver> {
    const driver = await createTestDriverWithSchema();
    openDrivers.push(driver);
    return driver;
}

afterEach(async () => {
    while (openDrivers.length > 0) {
        const driver = openDrivers.pop();
        await driver?.close?.();
    }
});

async function insertAccount(db: SqliteDriver, fixture: AccountFixture): Promise<void> {
    await db.run(
        'INSERT INTO "account" ' +
        '("account_id", "parent_account_id", "category", "type", "name", "currency", "balance", "hidden", "deleted", "extend") ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
            fixture.accountId,
            '0',
            2,
            fixture.type ?? 1,
            `Account ${fixture.accountId}`,
            fixture.currency ?? 'CNY',
            0,
            fixture.hidden ?? 0,
            fixture.deleted ?? 0,
            fixture.extend ?? null
        ]
    );
}

async function insertTx(db: SqliteDriver, fixture: TxFixture): Promise<void> {
    await db.run(
        'INSERT INTO "transaction" ' +
        '("transaction_id", "uid", "account_id", "category_id", "type", "amount", "related_account_amount", ' +
        '"related_id", "transaction_time", "timezone_utc_offset", "deleted") ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
            fixture.txId,
            1,
            fixture.accountId,
            fixture.categoryId ?? '9001',
            fixture.type,
            fixture.amount,
            fixture.relatedAmount ?? 0,
            fixture.relatedId ?? '0',
            fixture.txTime,
            fixture.offsetMin ?? 480,
            fixture.deleted ?? 0
        ]
    );
}

async function insertTagIndex(db: SqliteDriver, tagIndexId: string, txId: string, tagId: string, deleted = 0): Promise<void> {
    await db.run(
        'INSERT INTO "transaction_tag_index" ' +
        '("tag_index_id", "uid", "transaction_id", "tag_id", "deleted", "transaction_time") ' +
        'VALUES (?, 1, ?, ?, ?, 0)',
        [tagIndexId, txId, tagId, deleted]
    );
}

async function insertUser(db: SqliteDriver, useLastReconciledTime: number): Promise<void> {
    await db.run(
        'INSERT INTO "user" ("uid", "username", "use_last_reconciled_time") VALUES (1, ?, ?)',
        ['tester', useLastReconciledTime]
    );
}

/** Computes YYYYMMDDhhmmss numeric in a fixed east-of-UTC minute offset (test oracle helper). */
function numericLocalDateTime(unixSec: number, offsetMin: number): number {
    const d = new Date((unixSec + offsetMin * 60) * 1000);
    return ((((d.getUTCFullYear() * 100 + (d.getUTCMonth() + 1)) * 100 + d.getUTCDate()) * 100 +
        d.getUTCHours()) * 100 + d.getUTCMinutes()) * 100 + d.getUTCSeconds();
}

const DEC_10_NOON_UTC = Math.floor(Date.UTC(2026, 11, 10, 12, 0, 0) / 1000);
const DEC_11_NOON_UTC = Math.floor(Date.UTC(2026, 11, 11, 12, 0, 0) / 1000);

describe('aggregateTransactionAmounts', () => {
    it('matches request keys, groups by currency with exact BigInt strings, excludes transfers/soft-deleted/excluded filters', async () => {
        const driver = await newDriver();
        await insertAccount(driver, { accountId: '101', currency: 'CNY' });
        await insertAccount(driver, { accountId: '102', currency: 'CNY' });
        await insertAccount(driver, { accountId: '201', currency: 'USD' });
        await insertAccount(driver, { accountId: '301', currency: 'EUR', deleted: 1 });

        // CNY income on 101: 1000 + (2^53 + 1) => proves BigInt exactness beyond MAX_SAFE_INTEGER.
        await insertTx(driver, { txId: '1001', accountId: '101', type: 2, amount: 1000, txTime: DEC_10_NOON_UTC * 1000 + 10 });
        await insertTx(driver, {
            txId: '1002',
            accountId: '101',
            type: 2,
            amount: '9007199254740993',
            txTime: DEC_10_NOON_UTC * 1000 + 20
        });
        // CNY expense on 101 (200), excluded category expense (700), excluded account income on 102 (5000).
        await insertTx(driver, { txId: '1003', accountId: '101', type: 3, amount: 200, txTime: DEC_11_NOON_UTC * 1000 });
        await insertTx(driver, {
            txId: '1004',
            accountId: '101',
            categoryId: '7777',
            type: 3,
            amount: 700,
            txTime: DEC_10_NOON_UTC * 1000
        });
        await insertTx(driver, { txId: '1005', accountId: '102', type: 2, amount: 5000, txTime: DEC_10_NOON_UTC * 1000 });
        // 102 non-excluded income of 50 (shares CNY bucket with 101 -> merged currency entry).
        await insertTx(driver, { txId: '1006', accountId: '102', type: 2, amount: 50, txTime: DEC_10_NOON_UTC * 1000 });

        // USD income 300, expense 120 on 201.
        await insertTx(driver, { txId: '2001', accountId: '201', type: 2, amount: 300, txTime: DEC_10_NOON_UTC * 1000 });
        await insertTx(driver, { txId: '2002', accountId: '201', type: 3, amount: 120, txTime: DEC_10_NOON_UTC * 1000 });

        // Excluded by type: MODIFY_BALANCE (1), TRANSFER_OUT (4), TRANSFER_IN (5).
        await insertTx(driver, { txId: '3001', accountId: '101', type: 1, amount: 999999, relatedAmount: 888888, txTime: DEC_10_NOON_UTC * 1000 });
        await insertTx(driver, { txId: '3002', accountId: '101', type: 4, amount: 777777, txTime: DEC_10_NOON_UTC * 1000 });
        await insertTx(driver, { txId: '3003', accountId: '201', type: 5, amount: 666666, txTime: DEC_10_NOON_UTC * 1000 });
        // Excluded soft-deleted income and soft-deleted account income.
        await insertTx(driver, { txId: '3004', accountId: '101', type: 2, amount: 555555, deleted: 1, txTime: DEC_10_NOON_UTC * 1000 });
        await insertTx(driver, { txId: '3005', accountId: '301', type: 2, amount: 444444, txTime: DEC_10_NOON_UTC * 1000 });
        // Outside requested window (previous month November).
        await insertTx(driver, { txId: '3006', accountId: '101', type: 2, amount: 333333, txTime: Math.floor(Date.UTC(2026, 10, 15, 12, 0, 0) / 1000) * 1000 });

        const startTime = Math.floor(Date.UTC(2026, 11, 1, 0, 0, 0) / 1000);
        const endTime = Math.floor(Date.UTC(2026, 11, 31, 23, 59, 59) / 1000);
        const params: TransactionAmountsRequestParams = {
            useTransactionTimezone: false,
            thisMonth: { startTime, endTime },
            today: { startTime: DEC_10_NOON_UTC - 43200, endTime: DEC_10_NOON_UTC - 43200 + 3600 }
        };

        const result = await aggregateTransactionAmounts(driver, params, ['102'], ['7777'], '');

        expect(Object.keys(result).sort()).toEqual(['thisMonth', 'today']);
        expect(result.thisMonth?.startTime).toBe(startTime);
        expect(result.thisMonth?.endTime).toBe(endTime);
        // CNY: 1000 + (2^53+1) + 200 -> expense 200; income 9007199254741993.
        expect(result.thisMonth?.amounts).toEqual([
            { currency: 'CNY', incomeAmount: '9007199254741993', expenseAmount: '200' },
            { currency: 'USD', incomeAmount: '300', expenseAmount: '120' }
        ]);
        for (const info of result.thisMonth?.amounts ?? []) {
            expect(typeof info.incomeAmount).toBe('string');
            expect(typeof info.expenseAmount).toBe('string');
        }
        // Empty range still present with `amounts: []` so `Object.keys` / store access never crashes.
        expect(result.today).toEqual({ startTime: params.today?.startTime, endTime: params.today?.endTime, amounts: [] });

        // Unfiltered call includes 102's income (5000+50 plus big) and category 7777 expense.
        const unfiltered = await aggregateTransactionAmounts(driver, { useTransactionTimezone: false, thisMonth: { startTime, endTime } }, [], [], '');
        expect(unfiltered.thisMonth?.amounts).toEqual([
            { currency: 'CNY', incomeAmount: '9007199254747043', expenseAmount: '900' },
            { currency: 'USD', incomeAmount: '300', expenseAmount: '120' }
        ]);

        // Empty request params -> empty object (never throws).
        expect(await aggregateTransactionAmounts(driver, { useTransactionTimezone: true }, [], [], '')).toEqual({});
    });

    it('applies tagFilter types and transaction-timezone window semantics aligned with upstream', async () => {
        const driver = await newDriver();
        await insertAccount(driver, { accountId: '101', currency: 'CNY' });

        // Two rows on 2026-12-11 morning in +08:00: first tagged with tag 11 and 22, second only tag 11.
        const row1Sec = Date.UTC(2026, 11, 10, 16, 30, 0) / 1000; // 2026-12-11 00:30 +08:00
        const row2Sec = Date.UTC(2026, 11, 11, 4, 0, 0) / 1000; // 2026-12-11 12:00 +08:00
        await insertTx(driver, { txId: '101', accountId: '101', type: 2, amount: 100, txTime: row1Sec * 1000, offsetMin: 480 });
        await insertTx(driver, { txId: '102', accountId: '101', type: 2, amount: 200, txTime: row2Sec * 1000, offsetMin: 480 });
        await insertTagIndex(driver, '1', '101', '11');
        await insertTagIndex(driver, '2', '101', '22');
        await insertTagIndex(driver, '3', '102', '11');

        // Window for local calendar day 2026-12-11 computed via JS local midnight (host-TZ independent
        // for startLocalDateTime in client timezone).
        const localMidnightMs = new Date(2026, 11, 11, 0, 0, 0).getTime();
        const startTime = Math.floor(localMidnightMs / 1000);
        const endTime = startTime + 86399;

        // HAS_ALL "1:11,22" -> only tx 101 (100); "none" -> no tag restriction (upstream behavior).
        const allTwoTags = await aggregateTransactionAmounts(
            driver,
            { useTransactionTimezone: true, today: { startTime, endTime } },
            [],
            [],
            '1:11,22'
        );
        expect(allTwoTags.today?.amounts).toEqual([
            { currency: 'CNY', incomeAmount: '100', expenseAmount: '0' }
        ]);

        const noTagToken = await aggregateTransactionAmounts(
            driver,
            { useTransactionTimezone: true, today: { startTime, endTime } },
            [],
            [],
            'none'
        );
        expect(noTagToken.today?.amounts).toEqual([
            { currency: 'CNY', incomeAmount: '300', expenseAmount: '0' }
        ]);

        // Invalid tagFilter never throws.
        const malformed = await aggregateTransactionAmounts(
            driver,
            { useTransactionTimezone: true, today: { startTime, endTime } },
            [],
            [],
            'garbage'
        );
        expect(malformed.today?.amounts[0]?.incomeAmount).toBe('300');

        // Boundary check for useTransactionTimezone=true: row local wall-clock `20261211003000`
        // must fall inside local [20261211000000, 20261211235959] window on EVERY host TZ.
        expect(numericLocalDateTime(row1Sec, 480)).toBe(20261211003000);
        expect(allTwoTags.today?.startTime).toBe(startTime);
    });
});

describe('aggregateTransactionDailyAmounts', () => {
    it('returns YYYY-MM-DD dates sorted ascending, merges same-day same-currency BigInt sums and respects filters/timezones', async () => {
        const driver = await newDriver();
        await insertAccount(driver, { accountId: '101', currency: 'CNY' });
        await insertAccount(driver, { accountId: '102', currency: 'CNY' });
        await insertAccount(driver, { accountId: '201', currency: 'USD' });

        // Day 2026-12-09 in +08:00: 2026-12-09T15:30:00Z (two CNY rows on different CNY accounts -> merged).
        const d9a = Date.UTC(2026, 11, 9, 15, 30, 0) / 1000;
        await insertTx(driver, { txId: '1', accountId: '101', type: 2, amount: 100, txTime: d9a * 1000, offsetMin: 480 });
        await insertTx(driver, { txId: '2', accountId: '102', type: 2, amount: 250, txTime: d9a * 1000 + 500, offsetMin: 480 });

        // Day 2026-12-11 in +08:00: row A at 00:30 +08:00 and row B at 12:00 +08:00 (different UTC dates!
        // row A is 2026-12-10 in UTC, both merge into 2026-12-11 when useTransactionTimezone=true).
        const d11a = Date.UTC(2026, 11, 10, 16, 30, 0) / 1000;
        const d11b = Date.UTC(2026, 11, 11, 4, 0, 0) / 1000;
        await insertTx(driver, { txId: '3', accountId: '101', type: 2, amount: 300, txTime: d11a * 1000, offsetMin: 480 });
        await insertTx(driver, { txId: '4', accountId: '101', type: 3, amount: 40, txTime: d11b * 1000 + 999, offsetMin: 480 });
        // USD expense on 2026-12-11 +08:00 -> separate currency item in same date entry.
        await insertTx(driver, { txId: '5', accountId: '201', type: 3, amount: 15, txTime: d11b * 1000, offsetMin: 480 });
        // Excluded by type / soft-deleted / excluded account / excluded category.
        await insertTx(driver, { txId: '6', accountId: '101', type: 4, amount: 999, txTime: d11b * 1000, offsetMin: 480 });
        await insertTx(driver, { txId: '7', accountId: '101', type: 2, amount: 888, deleted: 1, txTime: d11b * 1000, offsetMin: 480 });
        await insertTx(driver, { txId: '8', accountId: '201', categoryId: '8888', type: 2, amount: 777, txTime: d11b * 1000, offsetMin: 480 });
        await insertTx(driver, { txId: '9', accountId: '101', categoryId: '8888', type: 2, amount: 666, txTime: d11b * 1000, offsetMin: 480 });

        const startTime = d9a - 86400; // comfortably before 2026-12-09 23:30 local
        const endTime = d11b + 86400;

        const result = await aggregateTransactionDailyAmounts(driver, {
            startTime,
            endTime,
            useTransactionTimezone: true,
            excludeAccountIds: [],
            excludeCategoryIds: ['8888'],
            tagFilter: ''
        });

        expect(result.map((r) => r.date)).toEqual(['2026-12-09', '2026-12-11']);
        for (const item of result) {
            expect(item.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }
        expect(result[0]).toEqual({
            date: '2026-12-09',
            amounts: [{ currency: 'CNY', incomeAmount: '350', expenseAmount: '0' }]
        });
        expect(result[1]).toEqual({
            date: '2026-12-11',
            amounts: [
                { currency: 'CNY', incomeAmount: '300', expenseAmount: '40' },
                { currency: 'USD', incomeAmount: '0', expenseAmount: '15' }
            ]
        });

        // Excluding account 101 removes CNY income/expense but keeps CNY 102 income and USD 201 expense.
        const filtered = await aggregateTransactionDailyAmounts(driver, {
            startTime,
            endTime,
            useTransactionTimezone: true,
            excludeAccountIds: ['101'],
            excludeCategoryIds: ['8888'],
            tagFilter: ''
        });
        expect(filtered).toEqual([
            {
                date: '2026-12-09',
                amounts: [{ currency: 'CNY', incomeAmount: '250', expenseAmount: '0' }]
            },
            {
                date: '2026-12-11',
                amounts: [{ currency: 'USD', incomeAmount: '0', expenseAmount: '15' }]
            }
        ]);

        // Client timezone (`useTransactionTimezone: false`): verify date of row d9a computed in local zone.
        const localOnly = await aggregateTransactionDailyAmounts(driver, {
            startTime: d9a - 7200,
            endTime: d9a + 7200,
            useTransactionTimezone: false,
            excludeAccountIds: [],
            excludeCategoryIds: [],
            tagFilter: ''
        });
        const localD = new Date(d9a * 1000);
        const expectedLocalDate =
            `${String(localD.getFullYear())}-${String(localD.getMonth() + 1).padStart(2, '0')}-${String(localD.getDate()).padStart(2, '0')}`;
        expect(localOnly).toHaveLength(1);
        expect(localOnly[0]?.date).toBe(expectedLocalDate);

        // Inverted range never throws and returns [].
        expect(await aggregateTransactionDailyAmounts(driver, {
            startTime: endTime,
            endTime: startTime,
            useTransactionTimezone: true,
            excludeAccountIds: [],
            excludeCategoryIds: [],
            tagFilter: ''
        })).toEqual([]);
    });
});

describe('aggregateUnreconciledCounts', () => {
    it('returns { items: [] } without throwing when user reconciliation is disabled or user row is missing', async () => {
        const driver = await newDriver();
        await insertAccount(driver, { accountId: '101', currency: 'CNY' });
        await insertTx(driver, { txId: '1', accountId: '101', type: 2, amount: 10, txTime: DEC_10_NOON_UTC * 1000 });

        expect(await aggregateUnreconciledCounts(driver, { accountIds: ['101'] })).toEqual({ items: [] });

        await insertUser(driver, 0);
        const disabled = await aggregateUnreconciledCounts(driver, { accountIds: ['101'] });
        expect(disabled).toEqual({ items: [] });
        expect(Array.isArray(disabled.items)).toBe(true);
    });

    it('counts non-deleted rows after last_reconciled_time per account, honoring accountIds filter and skipping hidden/multi-sub/deleted accounts', async () => {
        const driver = await newDriver();
        await insertUser(driver, 1);

        const lastRec = 1700000000; // unix seconds
        const afterBoundaryMs = (lastRec + 1) * 1000;
        const withinReconciledSecondMs = lastRec * 1000 + 999; // NOT > lastRec*1000+999 -> excluded
        const insideSecondMs = lastRec * 1000 + 500; // excluded

        // 101: string extend, has lastReconciledTime -> 2 unreconciled (incl. one transfer leg type 4).
        await insertAccount(driver, {
            accountId: '101',
            extend: JSON.stringify({ lastReconciledTime: lastRec })
        });
        await insertTx(driver, { txId: '1001', accountId: '101', type: 3, amount: 10, txTime: insideSecondMs });
        await insertTx(driver, { txId: '1002', accountId: '101', type: 3, amount: 10, txTime: withinReconciledSecondMs });
        await insertTx(driver, { txId: '1003', accountId: '101', type: 3, amount: 10, txTime: afterBoundaryMs });
        await insertTx(driver, { txId: '1004', accountId: '101', type: 4, amount: 20, txTime: afterBoundaryMs + 100 });
        await insertTx(driver, { txId: '1005', accountId: '101', type: 2, amount: 20, txTime: afterBoundaryMs + 200, deleted: 1 });

        // 102: Uint8Array extend with lastReconciledTime -> 1 unreconciled; fully reconciled 104 below.
        const buf = new TextEncoder().encode(JSON.stringify({ lastReconciledTime: lastRec }));
        await insertAccount(driver, { accountId: '102', extend: buf });
        await insertTx(driver, { txId: '1006', accountId: '102', type: 2, amount: 5, txTime: afterBoundaryMs });

        // 103: no lastReconciledTime (extend null) -> counts all non-deleted rows.
        await insertAccount(driver, { accountId: '103' });
        await insertTx(driver, { txId: '1007', accountId: '103', type: 2, amount: 7, txTime: 5000 * 1000 });

        // 104: fully reconciled -> omitted from items (HAVING SUM(1) > 0).
        await insertAccount(driver, { accountId: '104', extend: JSON.stringify({ lastReconciledTime: lastRec }) });
        await insertTx(driver, { txId: '1008', accountId: '104', type: 2, amount: 7, txTime: insideSecondMs });

        // Hidden / multi-sub parent / deleted accounts skipped even when explicitly requested.
        await insertAccount(driver, { accountId: '105', hidden: 1 });
        await insertTx(driver, { txId: '1009', accountId: '105', type: 2, amount: 7, txTime: afterBoundaryMs });
        await insertAccount(driver, { accountId: '106', type: 2 });
        await insertTx(driver, { txId: '1010', accountId: '106', type: 2, amount: 7, txTime: afterBoundaryMs });
        await insertAccount(driver, { accountId: '107', deleted: 1 });
        await insertTx(driver, { txId: '1011', accountId: '107', type: 2, amount: 7, txTime: afterBoundaryMs });

        const all = await aggregateUnreconciledCounts(driver, { accountIds: [] });
        expect(all.items).toEqual([
            { accountId: '101', count: 2 },
            { accountId: '102', count: 1 },
            { accountId: '103', count: 1 }
        ]);
        for (const item of all.items) {
            expect(typeof item.accountId).toBe('string');
            expect(typeof item.count).toBe('number');
        }

        const subset = await aggregateUnreconciledCounts(driver, {
            accountIds: ['102', '105', '106', '107', '999999']
        });
        expect(subset).toEqual({ items: [{ accountId: '102', count: 1 }] });
    });
});
