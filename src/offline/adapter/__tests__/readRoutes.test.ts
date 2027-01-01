import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AccountInfoResponse } from '@/models/account.ts';
import type { TransactionCategoryInfoResponse } from '@/models/transaction_category.ts';
import type { TransactionTagInfoResponse } from '@/models/transaction_tag.ts';
import type { TransactionTagGroupInfoResponse } from '@/models/transaction_tag_group.ts';
import type {
    ScheduledTransactionOccurrenceResponse,
    TransactionTemplateInfoResponse
} from '@/models/transaction_template.ts';
import type {
    TransactionAmountsRequestParams,
    TransactionAmountsResponse,
    TransactionDailyAmountsResponseItem,
    TransactionInfoPageWrapperResponse,
    TransactionStatisticResponse,
    TransactionStatisticTrendsResponseItem,
    TransactionInfoPageWrapperResponse2,
    TransactionInfoResponse,
    TransactionUnreconciledCountResponse
} from '@/models/transaction.ts';
import type { UserProfileResponse } from '@/models/user.ts';
import type { UserCustomIconListResponse } from '@/models/user_custom_icon.ts';
import type { TransactionPictureInfoBasicResponse } from '@/models/transaction_picture_info.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { getDbReady, resetLocalDatabaseForTests, setLocalDatabaseDriver } from '../../db/database.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { LOCAL_READ_METHODS } from '../routeTable.ts';
import { createReadRoutes } from '../readRoutes.ts';

/* -------------------------------------------------------------------------- */
/* ① Compile-time type alignment with src/lib/services.ts ApiResponse<T> `T`   */
/* (type-only module query -> no runtime import of axios services module)      */
/* services.ts line refs: getProfile :456, getAllAccounts :541, getAccount :544, */
/* getTransactions :568, getAllTransactionsByMonth :574, getTransaction :691,   */
/* getTransactionAmounts :652, getUnreconciledTransactionCounts :586,          */
/* getTransactionDailyAmounts :670, getAllTransactionCategories :822,          */
/* getAllTransactionTags :864, getAllTransactionTagGroups :846,                */
/* getAllTransactionTemplates :888, getScheduledTransactionsInMonth :891,      */
/* getTransactionTemplate :894, getAllUserCustomIcons :954.                    */
/* -------------------------------------------------------------------------- */

type ServicesShape = (typeof import('@/lib/services.ts'))['default'];
type ServiceResult<K extends keyof ServicesShape> = ReturnType<ServicesShape[K]> extends Promise<infer P>
    ? P extends { data: { result: infer R } }
        ? R
        : never
    : never;
type Expect<A, B extends A> = B;
export type ExpectEqual<A, B extends A, C extends B> = [A, B, C];

// Plain array / object / map shapes match `T` directly (bidirectional assignability).
export type _Check01 = ExpectEqual<ServiceResult<'getAllAccounts'>, AccountInfoResponse[], AccountInfoResponse[]>;
export type _Check02 = ExpectEqual<ServiceResult<'getAccount'>, AccountInfoResponse, AccountInfoResponse>;
export type _Check03 = ExpectEqual<
    ServiceResult<'getAllTransactionCategories'>,
    Record<number, TransactionCategoryInfoResponse[]>,
    Record<number, TransactionCategoryInfoResponse[]>
>;
export type _Check04 = ExpectEqual<ServiceResult<'getAllTransactionTags'>, TransactionTagInfoResponse[], TransactionTagInfoResponse[]>;
export type _Check05 = ExpectEqual<
    ServiceResult<'getAllTransactionTagGroups'>,
    TransactionTagGroupInfoResponse[],
    TransactionTagGroupInfoResponse[]
>;
export type _Check06 = ExpectEqual<
    ServiceResult<'getAllTransactionTemplates'>,
    TransactionTemplateInfoResponse[],
    TransactionTemplateInfoResponse[]
>;
export type _Check07 = ExpectEqual<
    ServiceResult<'getTransactionTemplate'>,
    TransactionTemplateInfoResponse,
    TransactionTemplateInfoResponse
>;
export type _Check08 = ExpectEqual<
    ServiceResult<'getAllTransactionsByMonth'>,
    TransactionInfoPageWrapperResponse2,
    { items: TransactionInfoResponse[]; totalCount: number }
>;
export type _Check09 = ExpectEqual<ServiceResult<'getTransaction'>, TransactionInfoResponse, TransactionInfoResponse>;
export type _Check10 = ExpectEqual<
    ServiceResult<'getTransactionAmounts'>,
    TransactionAmountsResponse,
    TransactionAmountsResponse
>;
export type _Check11 = ExpectEqual<
    ServiceResult<'getUnreconciledTransactionCounts'>,
    TransactionUnreconciledCountResponse,
    TransactionUnreconciledCountResponse
>;
export type _Check12 = ExpectEqual<
    ServiceResult<'getTransactionDailyAmounts'>,
    TransactionDailyAmountsResponseItem[],
    TransactionDailyAmountsResponseItem[]
>;
export type _Check13 = ExpectEqual<ServiceResult<'getProfile'>, UserProfileResponse, UserProfileResponse>;
export type _Check14 = ExpectEqual<
    ServiceResult<'getAllUserCustomIcons'>,
    UserCustomIconListResponse,
    UserCustomIconListResponse
>;
export type _Check15 = ExpectEqual<
    ServiceResult<'getScheduledTransactionsInMonth'>,
    ScheduledTransactionOccurrenceResponse[],
    ScheduledTransactionOccurrenceResponse[]
>;

// `services.ts:568` / `models/transaction.ts:809` declares `nextTimeSequenceId?: number`, whereas
// upstream Go `json:",string"` and plan §7.1.1 specify decimal string at runtime. Local result
// therefore matches `{ items, totalCount?: number }` plus string cursor (cast to annotated number).
export type _Check16PageBase = Expect<
    Omit<ServiceResult<'getTransactions'>, 'nextTimeSequenceId'>,
    { items: TransactionInfoResponse[]; totalCount?: number }
>;
export type _Check16PageType = Expect<
    TransactionInfoPageWrapperResponse,
    { items: TransactionInfoResponse[]; nextTimeSequenceId?: number; totalCount?: number }
>;
export type _Check16RuntimeShape = Expect<
    { items: TransactionInfoResponse[]; nextTimeSequenceId?: string; totalCount?: number },
    Omit<TransactionInfoPageWrapperResponse, 'nextTimeSequenceId'> & { nextTimeSequenceId?: string }
>;

/* -------------------------------------------------------------------------- */
/* Seed helpers (real node:sqlite schema via createTestDriverWithSchema)       */
/* -------------------------------------------------------------------------- */

const T_JUN_10_NOON_UTC = Date.UTC(2026, 5, 10, 12, 0, 0); // 1781092800000 ms
const TX_TIME_OFFSET = 1_700_000_000_000;

async function insertAccount(
    db: SqliteTx,
    opts: {
        id: string;
        parentId?: string;
        name?: string;
        currency?: string;
        balance?: string | number;
        hidden?: number;
        deleted?: number;
        displayOrder?: number;
        extend?: string | null;
    }
): Promise<void> {
    await db.run(
        `INSERT INTO "account"
         ("account_id", "parent_account_id", "category", "type", "name", "icon", "icon_type", "color",
          "currency", "balance", "comment", "display_order", "hidden", "deleted", "extend")
         VALUES (?, ?, 2, 1, ?, 'icon', 0, '#112233', ?, ?, '', ?, ?, ?, ?)`,
        [
            opts.id,
            opts.parentId ?? '0',
            opts.name ?? `Account ${opts.id}`,
            opts.currency ?? 'CNY',
            opts.balance ?? 999999,
            opts.displayOrder ?? 10,
            opts.hidden ?? 0,
            opts.deleted ?? 0,
            opts.extend ?? null
        ]
    );
}

async function insertTx(
    db: SqliteTx,
    opts: {
        id: string;
        accountId?: string;
        type?: number;
        categoryId?: string;
        amount?: number;
        relatedId?: string;
        relatedAccountId?: string;
        relatedAmount?: number;
        time?: number;
        utcOffset?: number;
        comment?: string;
        deleted?: number;
    }
): Promise<void> {
    await db.run(
        `INSERT INTO "transaction"
         ("transaction_id", "uid", "deleted", "type", "category_id", "account_id",
          "transaction_time", "timezone_utc_offset", "amount", "related_id",
          "related_account_id", "related_account_amount", "hide_amount", "comment",
          "created_unix_time", "updated_unix_time", "deleted_unix_time")
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1700000000, 1700000000, 0)`,
        [
            opts.id,
            opts.deleted ?? 0,
            opts.type ?? 3,
            opts.categoryId ?? '3001',
            opts.accountId ?? '101',
            opts.time ?? TX_TIME_OFFSET,
            opts.utcOffset ?? 0,
            opts.amount ?? 1000,
            opts.relatedId ?? '0',
            opts.relatedAccountId ?? '0',
            opts.relatedAmount ?? 0,
            opts.comment ?? ''
        ]
    );
}

async function insertTemplate(
    db: SqliteTx,
    opts: { id: string; templateType?: number; name: string; type?: number; displayOrder?: number; tagIds?: string }
): Promise<void> {
    await db.run(
        `INSERT INTO "transaction_template" (
            "template_id", "uid", "deleted", "template_type", "name", "type", "category_id", "account_id",
            "scheduled_frequency_type", "scheduled_frequency", "scheduled_at", "scheduled_timezone_name",
            "scheduled_timezone_utc_offset", "tag_ids", "amount", "related_account_id", "related_account_amount",
            "hide_amount", "comment", "display_order", "hidden", "created_unix_time", "updated_unix_time"
        ) VALUES (?, 1, 0, ?, ?, ?, '3001', '101', 0, '', 0, '', 0, ?, 1500, '0', 0, 0, '', ?, 0, 1700000000, 1700000000)`,
        [
            opts.id,
            opts.templateType ?? 1,
            opts.name,
            opts.type ?? 3,
            opts.tagIds ?? '',
            opts.displayOrder ?? 10
        ]
    );
}

async function insertUser(db: SqliteTx, useLastReconciledTime = 0): Promise<void> {
    await db.run(
        `INSERT INTO "user" ("uid", "username", "email", "nickname", "default_currency", "use_last_reconciled_time")
         VALUES ('88001', 'offline_tester', 'tester@example.com', 'Tester', 'CNY', ?)`,
        [useLastReconciledTime]
    );
}

async function seedAll(driver: SqliteDriver): Promise<void> {
    await insertAccount(driver, { id: '101', name: 'Checking', currency: 'CNY', balance: 999999 });
    await insertAccount(driver, { id: '102', name: 'Savings', currency: 'USD', balance: 55555 });
    await insertAccount(driver, { id: '1011', parentId: '101', name: 'SubWallet', currency: 'CNY' });
    await insertAccount(driver, { id: '103', name: 'HiddenAcc', hidden: 1 });
    await insertAccount(driver, { id: '105', name: 'AggAcc', currency: 'CNY' });
    await insertAccount(driver, { id: '106', name: 'OtherAcc', currency: 'CNY' });

    // Category map: 1 Income, 2 Expense (with sub-category), 3 Transfer.
    await driver.run(
        `INSERT INTO "transaction_category"
         ("category_id", "type", "parent_category_id", "name", "icon", "icon_type", "color", "hidden", "comment", "display_order", "deleted")
         VALUES ('3001', 1, '0', 'Salary', 'i1', 0, '#00ff00', 0, '', 1, 0),
                ('3002', 2, '0', 'Food', 'i2', 0, '#ff0000', 0, '', 1, 0),
                ('30021', 2, '3002', 'Lunch', 'i3', 0, '#ff0000', 0, '', 2, 0),
                ('3003', 3, '0', 'Transfer', 'i4', 0, '#0000ff', 0, '', 1, 0)`
    );

    await driver.run(
        `INSERT INTO "transaction_tag_group" ("tag_group_id", "name", "display_order", "deleted") VALUES ('8001', 'Scene', 1, 0)`
    );
    await driver.run(
        `INSERT INTO "transaction_tag" ("tag_id", "tag_group_id", "name", "display_order", "hidden", "deleted")
         VALUES ('7001', '8001', 'Work', 1, 0, 0)`
    );

    // Balance Σ on account 101: +10000 - 2500 + 500 (MODIFY_BALANCE delta) - 1000 (transfer out) - 300 (draft) = 6700.
    await insertTx(driver, { id: '2001', accountId: '101', type: 2, categoryId: '3001', amount: 10000, time: T_JUN_10_NOON_UTC, comment: 'paycheck' });
    await insertTx(driver, { id: '2002', accountId: '101', type: 3, categoryId: '3002', amount: 2500, time: T_JUN_10_NOON_UTC - 10_000 });
    await insertTx(driver, { id: '2003', accountId: '101', type: 1, categoryId: '3001', amount: 0, relatedAmount: 500, time: T_JUN_10_NOON_UTC - 20_000 });
    await insertTx(driver, { id: '2010', accountId: '101', type: 4, categoryId: '3003', amount: 1000, relatedAccountId: '102', relatedAmount: 990, relatedId: '2011', time: T_JUN_10_NOON_UTC - 30_000 });
    await insertTx(driver, { id: '2011', accountId: '102', type: 5, categoryId: '3003', amount: 990, relatedAccountId: '101', relatedAmount: 1000, relatedId: '2010', time: T_JUN_10_NOON_UTC - 29_999 });
    // Local negative draft row (pending, not yet pushed) -> included in Σ and `editable: true`.
    await insertTx(driver, { id: '-1', accountId: '101', type: 3, categoryId: '3002', amount: 300, time: T_JUN_10_NOON_UTC + 5_000, comment: 'local draft' });
    await driver.run(
        `INSERT INTO "outbox" ("seq", "epoch", "op", "local_id", "client_session_id", "status", "pushed_once", "payload")
         VALUES (1, 1, 'add_transaction', '-1', 'sess-1', 'pending', 0, '{}')`
    );
    // Soft-deleted row must NOT affect balance or queries.
    await insertTx(driver, { id: '2099', accountId: '101', type: 2, amount: 888888, deleted: 1, time: T_JUN_10_NOON_UTC + 99_000 });

    await driver.run(
        `INSERT INTO "transaction_tag_index"
         ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time")
         VALUES ('90001', 1, 0, ?, '7001', '2001', 1700000000)`,
        [T_JUN_10_NOON_UTC]
    );
    await driver.run(
        `INSERT INTO "transaction_notes" ("transaction_id", "uid", "deleted", "content", "created_unix_time")
         VALUES ('2001', 1, 0, ?, 1700000000)`,
        [new TextEncoder().encode('bonus notes')]
    );

    await insertTemplate(driver, { id: '501', templateType: 1, name: 'Coffee', displayOrder: 2, tagIds: '7001,7002' });
    await insertTemplate(driver, { id: '502', templateType: 1, name: 'Lunch', displayOrder: 1 });
    await insertTemplate(driver, { id: '503', templateType: 2, name: 'Rent' });

    await insertUser(driver, 0);
}

type RouteMap = ReturnType<typeof createReadRoutes>;

async function call<T = unknown>(routes: RouteMap, name: string, ...args: unknown[]): Promise<T> {
    const fn = routes[name];
    if (!fn) {
        throw new Error(`Route not found: ${name}`);
    }
    return (await fn(...args)) as T;
}

function makeDeps(driver: SqliteDriver, resolvePictures?: (id: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined>) {
    return {
        getDriver: vi.fn(async () => driver),
        resolvePictures:
            resolvePictures ??
            vi.fn(async () => undefined)
    };
}

describe('A25 readRoutes', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
        await seedAll(driver);
    });

    afterEach(async () => {
        resetLocalDatabaseForTests(driver);
        await driver.close?.();
    });

    it('provides exactly the 19 LOCAL_READ_METHODS keys and calls getDriver on first line of every method', async () => {
        const deps = makeDeps(driver);
        const routes = createReadRoutes(deps);
        expect(Object.keys(routes).sort()).toEqual([...LOCAL_READ_METHODS].sort());

        await Promise.all([
            call(routes, 'getAllAccounts', {}),
            call(routes, 'getAccount', { id: '101' }),
            call(routes, 'getAllTransactionCategories'),
            call(routes, 'getAllTransactionTags'),
            call(routes, 'getAllTransactionTagGroups'),
            call(routes, 'getAllTransactionTemplates', { templateType: 1 }),
            call(routes, 'getTransactionTemplate', { id: '501' }),
            call(routes, 'getTransactions', { count: 5 }),
            call(routes, 'getAllTransactionsByMonth', { year: 2026, month: 6 }),
            call(routes, 'getAllTransactions', { startTime: 0, endTime: 0 }),
            call(routes, 'getTransactionStatistics', {}),
            call(routes, 'getTransactionStatisticsTrends', { startYearMonth: '2026-06', endYearMonth: '2026-06' }),
            call(routes, 'getTransaction', { id: '2001' }),
            call(routes, 'getTransactionAmounts', { useTransactionTimezone: false }, [], [], ''),
            call(routes, 'getUnreconciledTransactionCounts', { accountIds: [] }),
            call(routes, 'getTransactionDailyAmounts', { startTime: 1, endTime: 2, useTransactionTimezone: false, excludeAccountIds: [], excludeCategoryIds: [], tagFilter: '' }),
            call(routes, 'getProfile'),
            call(routes, 'getAllUserCustomIcons'),
            call(routes, 'getScheduledTransactionsInMonth', { year: 2026, month: 6 })
        ]);
        expect(deps.getDriver).toHaveBeenCalledTimes(19);
    });

    it('getAllAccounts returns array with local Σ balance (incl. subAccounts, visibleOnly) and getAccount throws on missing/deleted', async () => {
        const routes = createReadRoutes(makeDeps(driver));
        const accounts = await call<AccountInfoResponse[]>(routes, 'getAllAccounts', { visibleOnly: true });
        expect(Array.isArray(accounts)).toBe(true);
        const root101 = accounts.find((a) => a.id === '101');
        expect(root101).toBeDefined();
        // account.balance server column is 999999; VO balance must be local Σ '6700'.
        expect(root101?.balance).toBe('6700');
        expect(root101?.subAccounts?.map((s) => s.id)).toEqual(['1011']);
        expect(accounts.some((a) => a.id === '103')).toBe(false); // visibleOnly excludes hidden

        const allWithHidden = await call<AccountInfoResponse[]>(routes, 'getAllAccounts');
        expect(allWithHidden.some((a) => a.id === '103')).toBe(true);

        const single = await call<AccountInfoResponse>(routes, 'getAccount', { id: '101' });
        expect(Array.isArray(single)).toBe(false);
        expect(single.id).toBe('101');
        expect(single.balance).toBe('6700');

        await expect(call(routes, 'getAccount', { id: '999999' })).rejects.toThrow();
        await driver.run('UPDATE "account" SET "deleted" = 1 WHERE "account_id" = 101');
        await expect(call(routes, 'getAccount', { id: '101' })).rejects.toThrow();
    });

    it('getAllTransactionCategories returns grouped map, tags/tag groups return arrays', async () => {
        const routes = createReadRoutes(makeDeps(driver));
        const catMap = await call<Record<number, TransactionCategoryInfoResponse[]>>(routes, 'getAllTransactionCategories');
        expect(Array.isArray(catMap)).toBe(false);
        expect(Object.keys(catMap).sort()).toEqual(['1', '2', '3']);
        expect(catMap[1]?.[0]?.id).toBe('3001');
        expect(catMap[2]?.[0]?.subCategories?.[0]?.id).toBe('30021');
        expect(catMap[3]?.[0]?.id).toBe('3003');

        const tags = await call<TransactionTagInfoResponse[]>(routes, 'getAllTransactionTags');
        expect(Array.isArray(tags)).toBe(true);
        expect(tags[0]?.id).toBe('7001');
        expect(tags[0]?.groupId).toBe('8001');

        const groups = await call<TransactionTagGroupInfoResponse[]>(routes, 'getAllTransactionTagGroups');
        expect(Array.isArray(groups)).toBe(true);
        expect(groups[0]).toEqual({ id: '8001', name: 'Scene', displayOrder: 1 });
    });

    it('templates list by camelCase params returns array and detail rejects when not found', async () => {
        const routes = createReadRoutes(makeDeps(driver));
        const list = await call<TransactionTemplateInfoResponse[]>(routes, 'getAllTransactionTemplates', { templateType: 1 });
        expect(Array.isArray(list)).toBe(true);
        expect(list.map((t) => t.id)).toEqual(['502', '501']); // displayOrder asc
        expect(list.find((t) => t.id === '501')?.tagIds).toEqual(['7001', '7002']);

        const one = await call<TransactionTemplateInfoResponse>(routes, 'getTransactionTemplate', { id: '501' });
        expect(one.id).toBe('501');
        expect(one.name).toBe('Coffee');

        await expect(call(routes, 'getTransactionTemplate', { id: '888888' })).rejects.toThrow();
    });

    it('getTransactions maps camelCase filters, paginates with string nextTimeSequenceId and numeric totalCount', async () => {
        const routes = createReadRoutes(makeDeps(driver));
        for (let i = 1; i <= 5; i++) {
            await insertTx(driver, {
                id: String(3000 + i),
                accountId: '101',
                type: 3,
                categoryId: '3095',
                amount: i * 100,
                time: T_JUN_10_NOON_UTC + 100_000 + i * 1_000,
                comment: `lunch-${i}`
            });
        }

        const page1 = await call<{ items: TransactionInfoResponse[]; nextTimeSequenceId?: string; totalCount?: number }>(
            routes,
            'getTransactions',
            {
                maxTime: 0,
                minTime: 0,
                count: 2,
                page: 1,
                withCount: true,
                type: 3,
                categoryIds: '3095',
                accountIds: '101',
                tagFilter: '',
                amountFilter: '',
                keyword: 'lunch',
                matchMode: 0
            }
        );
        expect(page1.items.map((t) => t.id)).toEqual(['3005', '3004']);
        expect(page1.totalCount).toBe(5);
        expect(typeof page1.totalCount).toBe('number');
        expect(typeof page1.nextTimeSequenceId).toBe('string');
        // Runtime string cursor (not converted to lossy number); next page accepts string maxTime via BigInt.
        const expectedCursor = String(T_JUN_10_NOON_UTC + 103_000);
        expect(page1.nextTimeSequenceId).toBe(expectedCursor);

        const page2 = await call<{ items: TransactionInfoResponse[]; nextTimeSequenceId?: string; totalCount?: number }>(
            routes,
            'getTransactions',
            { count: 2, maxTime: page1.nextTimeSequenceId, categoryIds: '3095', withCount: false }
        );
        expect(page2.items[0]?.id).toBe('3003'); // extra row becomes first item of next page (zero overlap/gap)
        expect(page2.items.some((t) => page1.items.some((p) => p.id === t.id))).toBe(false);
        expect('totalCount' in page2).toBe(false);
        // Result carries no extra wrapper keys beyond {items, nextTimeSequenceId, totalCount?}.
        expect(Object.keys(page1).sort()).toEqual(['items', 'nextTimeSequenceId', 'totalCount']);

        const full = await call<{ items: TransactionInfoResponse[]; nextTimeSequenceId?: string }>(
            routes,
            'getTransactions',
            { count: 50, categoryIds: '3095' }
        );
        expect(full.items).toHaveLength(5);
        expect('nextTimeSequenceId' in full).toBe(false);

        // tagFilter / amountFilter camelCase filters
        const tagged = await call<{ items: TransactionInfoResponse[] }>(routes, 'getTransactions', {
            count: 20,
            categoryIds: '',
            tagFilter: '1:7001'
        });
        expect(tagged.items.some((t) => t.id === '2001')).toBe(true);
    });

    it('getAllTransactionsByMonth returns {items, totalCount} without cursor and honors local tz year/month', async () => {
        const routes = createReadRoutes(makeDeps(driver));
        // 2026-06-30 23:30 UTC with +60min offset -> local 2026-07-01 (belongs to July).
        await insertTx(driver, {
            id: '3101',
            categoryId: '3099',
            time: Date.UTC(2026, 5, 30, 23, 30, 0),
            utcOffset: 60
        });
        // 2026-05-31 23:30 UTC with +120min offset -> local 2026-06-01 (belongs to June).
        await insertTx(driver, {
            id: '3102',
            categoryId: '3099',
            time: Date.UTC(2026, 4, 31, 23, 30, 0),
            utcOffset: 120
        });

        const june = await call<TransactionInfoPageWrapperResponse2 & Record<string, unknown>>(
            routes,
            'getAllTransactionsByMonth',
            { year: 2026, month: 6, categoryIds: '3099', accountIds: '' }
        );
        expect(Array.isArray(june.items)).toBe(true);
        expect(june.items.map((i) => i.id)).toEqual(['3102']);
        expect(june.totalCount).toBe(1);
        expect('nextTimeSequenceId' in june).toBe(false);

        const july = await call<TransactionInfoPageWrapperResponse2>(
            routes,
            'getAllTransactionsByMonth',
            { year: 2026, month: 7, categoryIds: '3099' }
        );
        expect(july.items.map((i) => i.id)).toEqual(['3101']);
        expect(july.totalCount).toBe(1);
    });

    it('getTransaction resolves/omits pictures per withPictures, embeds tags/notes, and rejects when missing', async () => {
        const pic: TransactionPictureInfoBasicResponse = { pictureId: 'pic-1', originalUrl: 'file:///local/pic-1.jpg' };
        const resolvePictures = vi.fn(async (id: string) => (id === '2001' ? [pic] : undefined));
        const routes = createReadRoutes(makeDeps(driver, resolvePictures));

        const detail = await call<TransactionInfoResponse>(routes, 'getTransaction', {
            id: '2001',
            withPictures: true,
            withNotes: true
        });
        expect(detail.id).toBe('2001');
        expect(detail.tagIds).toEqual(['7001']);
        expect(detail.notes).toBe('bonus notes');
        expect(detail.pictures).toEqual([pic]);

        // Default withPictures (undefined) also resolves pictures (upstream defaults true).
        const detailDefault = await call<TransactionInfoResponse>(routes, 'getTransaction', { id: '2001' });
        expect(detailDefault.pictures).toEqual([pic]);

        // withPictures === false omits `pictures` key entirely and skips resolver.
        resolvePictures.mockClear();
        const noPics = await call<TransactionInfoResponse>(routes, 'getTransaction', { id: '2001', withPictures: false });
        expect('pictures' in noPics).toBe(false);
        expect(resolvePictures).not.toHaveBeenCalled();

        // Resolver returning undefined/[] also omits key rather than writing empty/unusable array.
        const emptyPicTx = await call<TransactionInfoResponse>(routes, 'getTransaction', { id: '2002', withPictures: true });
        expect('pictures' in emptyPicTx).toBe(false);

        await expect(call(routes, 'getTransaction', { id: '777777' })).rejects.toThrow();
        await expect(call(routes, 'getTransaction', { id: '2099' })).rejects.toThrow(); // soft-deleted
    });

    it('getTransactionAmounts receives 4 positional params, unpacks filters and normalizes undefined to []/""', async () => {
        await insertTx(driver, { id: '4001', accountId: '105', type: 2, categoryId: '40001', amount: 5000, time: T_JUN_10_NOON_UTC });
        await insertTx(driver, { id: '4002', accountId: '105', type: 3, categoryId: '40002', amount: 1200, time: T_JUN_10_NOON_UTC + 10_000 });
        await insertTx(driver, { id: '4003', accountId: '105', type: 2, categoryId: '40003', amount: 7777, time: T_JUN_10_NOON_UTC + 20_000 });
        await insertTx(driver, { id: '4004', accountId: '106', type: 3, categoryId: '40002', amount: 3333, time: T_JUN_10_NOON_UTC + 30_000 });
        await driver.run(
            `INSERT INTO "transaction_tag_index"
             ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time")
             VALUES ('90002', 1, 0, ?, '7009', '4001', 1700000000)`,
            [T_JUN_10_NOON_UTC]
        );

        const routes = createReadRoutes(makeDeps(driver));
        const startTime = Math.floor(new Date(2026, 5, 1, 0, 0, 0).getTime() / 1000);
        const endTime = Math.floor(new Date(2026, 5, 30, 23, 59, 59).getTime() / 1000);
        const params = { today: { startTime, endTime }, useTransactionTimezone: false } as TransactionAmountsRequestParams;

        // Positional: (params, excludeAccountIds, excludeCategoryIds, tagFilter) -> tag '1:7009' keeps only 4001.
        const taggedRes = await call<TransactionAmountsResponse>(
            routes,
            'getTransactionAmounts',
            params,
            ['106'],
            ['40003'],
            '1:7009'
        );
        expect(taggedRes.today?.amounts).toEqual([{ currency: 'CNY', incomeAmount: '5000', expenseAmount: '0' }]);

        // Positional excludeAccountIds ['101','102','106'] leaves only account 105; excludeCategoryIds ['40003'] excludes 4003.
        const filtered = await call<TransactionAmountsResponse>(
            routes,
            'getTransactionAmounts',
            params,
            ['101', '102', '106'],
            ['40003'],
            ''
        );
        expect(filtered.today?.amounts).toEqual([{ currency: 'CNY', incomeAmount: '5000', expenseAmount: '1200' }]);

        // undefined positional args normalized to [] / '' (no crash, no exclusion across all seeded June rows).
        const unfiltered = await call<TransactionAmountsResponse>(
            routes,
            'getTransactionAmounts',
            params,
            undefined,
            undefined,
            undefined
        );
        expect(unfiltered.today?.amounts).toEqual([{ currency: 'CNY', incomeAmount: '22777', expenseAmount: '7333' }]);
        expect('useTransactionTimezone' in unfiltered).toBe(false);
        expect('thisMonth' in unfiltered).toBe(false);
    });

    it('overview unreconciled/daily amounts, profile, custom icons and scheduled month shapes match services.ts T', async () => {
        await driver.run('UPDATE "user" SET "use_last_reconciled_time" = 1 WHERE "uid" = 88001');
        await driver.run('UPDATE "account" SET "extend" = ? WHERE "account_id" = 105', [JSON.stringify({ lastReconciledTime: 100 })]);
        await insertTx(driver, { id: '4101', accountId: '105', type: 3, amount: 600, time: T_JUN_10_NOON_UTC });
        await insertTx(driver, { id: '4102', accountId: '105', type: 2, amount: 900, time: T_JUN_10_NOON_UTC + 60_000 });

        const routes = createReadRoutes(makeDeps(driver));

        const unreconciled = await call<TransactionUnreconciledCountResponse>(
            routes,
            'getUnreconciledTransactionCounts',
            { accountIds: ['105'] }
        );
        expect(Array.isArray(unreconciled)).toBe(false);
        expect(unreconciled.items).toEqual([{ accountId: '105', count: 2 }]);

        await driver.run('UPDATE "user" SET "use_last_reconciled_time" = 0 WHERE "uid" = 88001');
        const disabled = await call<TransactionUnreconciledCountResponse>(
            routes,
            'getUnreconciledTransactionCounts',
            { accountIds: [] }
        );
        expect(disabled).toEqual({ items: [] });

        const startTime = Math.floor(Date.UTC(2026, 5, 9, 0, 0, 0) / 1000);
        const endTime = Math.floor(Date.UTC(2026, 5, 12, 23, 59, 59) / 1000);
        const dLocal = new Date(T_JUN_10_NOON_UTC);
        const expectedDate = `${dLocal.getFullYear()}-${String(dLocal.getMonth() + 1).padStart(2, '0')}-${String(dLocal.getDate()).padStart(2, '0')}`;
        const daily = await call<TransactionDailyAmountsResponseItem[]>(
            routes,
            'getTransactionDailyAmounts',
            {
                startTime,
                endTime,
                useTransactionTimezone: false,
                excludeAccountIds: ['101', '102', '1011', '103', '106'],
                excludeCategoryIds: [],
                tagFilter: ''
            }
        );
        // Other accounts excluded -> only 4101/4102 on account 105 remain.
        expect(Array.isArray(daily)).toBe(true);
        expect(daily).toEqual([
            { date: expectedDate, amounts: expect.any(Array) }
        ]);
        expect(daily[0]?.amounts[0]).toEqual({ currency: 'CNY', incomeAmount: '900', expenseAmount: '600' });

        const profile = await call<UserProfileResponse & { uid?: string }>(routes, 'getProfile');
        expect(Array.isArray(profile)).toBe(false);
        expect('items' in profile).toBe(false);
        expect(profile.username).toBe('offline_tester');
        expect(profile.defaultCurrency).toBe('CNY');

        const icons = await call<UserCustomIconListResponse>(routes, 'getAllUserCustomIcons');
        expect(Array.isArray(icons)).toBe(false);
        expect(icons.items).toEqual([]);
        expect(typeof icons.expiresAt).toBe('number');

        const scheduled = await call<ScheduledTransactionOccurrenceResponse[]>(
            routes,
            'getScheduledTransactionsInMonth',
            { year: 2026, month: 12 }
        );
        expect(Array.isArray(scheduled)).toBe(true);
        expect(scheduled).toEqual([]);
    });


    it('T04 new local handlers: getAllTransactions (incl withPictures), statistics, trends and real scheduled calculation', async () => {
        const picSpy = vi.fn(async (_id: string) => [{ id: 'pic1' }] as unknown as TransactionPictureInfoBasicResponse[]);
        const routes = createReadRoutes({
            getDriver: async () => driver,
            resolvePictures: picSpy
        });

        // Controlled rows: main legs + one type=5 second leg + one soft-deleted row
        const ins = async (id: string, type: number, deleted: number, amount: string, timeMs: number) => {
            await driver.run(
                `INSERT INTO "transaction" ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time")
                 VALUES (?, 1, ?, ?, '10', '101', ?, 0, ?, '0', '0', 0, 't04row', 1700000000, 1700000000, 0)`,
                [id, deleted, type, timeMs, amount]
            );
        };
        await ins('3862559306972921801', 3, 0, '1200', 1782835200000); // 2026-07-01
        await ins('3862559306972921802', 5, 0, '1200', 1782835201000); // type=5 second leg -> excluded
        await ins('3862559306972921803', 2, 1, '500', 1782835202000);  // deleted -> excluded

        const all = await call<TransactionInfoResponse[]>(routes, 'getAllTransactions', { withPictures: true });
        const found = all.find((x) => x.id === '3862559306972921801');
        expect(found).toBeDefined();
        expect(found?.sourceAmount).toBe(1200);
        expect(found?.pictures).toEqual([{ id: 'pic1' }]);
        expect(picSpy).toHaveBeenCalled();
        expect(all.some((x) => x.id === '3862559306972921802')).toBe(false);
        expect(all.some((x) => x.id === '3862559306972921803')).toBe(false);

        const stats = await call<TransactionStatisticResponse>(routes, 'getTransactionStatistics', {});
        expect(typeof stats.startTime).toBe('number');
        expect(Array.isArray(stats.items)).toBe(true);
        expect(stats.items.length).toBeGreaterThan(0);
        expect(typeof stats.items[0]!.amount).toBe('string');

        const statsEmpty = await call<TransactionStatisticResponse>(routes, 'getTransactionStatistics', undefined);
        expect(statsEmpty.items.length).toBeGreaterThan(0);
        const trendsEmpty = await call<TransactionStatisticTrendsResponseItem[]>(routes, 'getTransactionStatisticsTrends', {});
        expect(trendsEmpty.length).toBeGreaterThan(0);
        const trends = await call<TransactionStatisticTrendsResponseItem[]>(routes, 'getTransactionStatisticsTrends', { startYearMonth: '2026-01', endYearMonth: '2026-12' });
        for (let i = 1; i < trends.length; i++) {
            expect(trends[i]!.year * 100 + trends[i]!.month).toBeGreaterThan(trends[i - 1]!.year * 100 + trends[i - 1]!.month);
        }

        // Insert active daily future schedule template far future month (2099-06)
        await driver.run(
            `INSERT INTO "transaction_template" ("template_id", "uid", "deleted", "template_type", "name", "type", "category_id", "account_id", "scheduled_frequency_type", "scheduled_frequency", "scheduled_start_time", "scheduled_end_time", "scheduled_at", "scheduled_timezone_name", "scheduled_timezone_utc_offset", "tag_ids", "amount", "related_account_id", "related_account_amount", "hide_amount", "comment", "display_order", "created_unix_time", "updated_unix_time", "deleted_unix_time")
             VALUES ('3861054316206882899', 1, 0, 2, 'daily future', 3, '10', '101', 3, '1', NULL, NULL, 0, '', 0, '', 100, '0', 0, 0, '', 1, 1700000000, 1700000000, 0)`
        );
        const sched = await call<ScheduledTransactionOccurrenceResponse[]>(routes, 'getScheduledTransactionsInMonth', { year: 2099, month: 6 });
        expect(sched.length).toBeGreaterThan(0);
        expect(sched.some((s) => s.templateId === '3861054316206882899')).toBe(true);
        for (let i = 0; i < sched.length; i++) {
            expect(typeof sched[i]!.templateId).toBe('string');
            expect(sched[i]!.scheduledTime).toBeGreaterThan(1e9);
            expect(sched[i]!.scheduledTime).toBeLessThan(1e11);
            if (i > 0) expect(sched[i]!.scheduledTime).toBeGreaterThanOrEqual(sched[i - 1]!.scheduledTime);
        }
    });

    it('waits for getDbReady (resolved after 50ms) before querying: 10+ concurrent reads never hit missing tables', async () => {
        resetLocalDatabaseForTests(); // fresh PENDING getDbReady() promise, currentDriver = null
        const getDriver = vi.fn(() => getDbReady());
        const routes = createReadRoutes({ getDriver, resolvePictures: async () => undefined });

        let settled = false;
        const batch = Promise.all([
            call<AccountInfoResponse[]>(routes, 'getAllAccounts'),
            call<AccountInfoResponse>(routes, 'getAccount', { id: '101' }),
            call(routes, 'getAllTransactionCategories'),
            call(routes, 'getAllTransactionTags'),
            call(routes, 'getAllTransactionTagGroups'),
            call(routes, 'getAllTransactionTemplates', { templateType: 1 }),
            call(routes, 'getTransactionTemplate', { id: '501' }),
            call<{ items: TransactionInfoResponse[] }>(routes, 'getTransactions', { count: 5 }),
            call(routes, 'getAllTransactionsByMonth', { year: 2026, month: 6 }),
            call<TransactionInfoResponse>(routes, 'getTransaction', { id: '2001' }),
            call(routes, 'getAllUserCustomIcons'),
            call(routes, 'getScheduledTransactionsInMonth', { year: 2026, month: 6 })
        ]).then((res) => {
            settled = true;
            return res;
        });

        const timer = setTimeout(() => {
            // Publishes driver and resolves the in-flight `readyPromise` in place (production path).
            void setLocalDatabaseDriver(driver);
        }, 50);

        try {
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(settled).toBe(false); // none of the 12 concurrent calls completed before readiness

            const results = await batch;
            expect(Array.isArray(results[0])).toBe(true);
            const accs = results[0] as AccountInfoResponse[];
            expect(accs.find((a) => a.id === '101')?.balance).toBe('6700');
            const txDetail = results[9] as TransactionInfoResponse;
            expect(txDetail.id).toBe('2001');
            expect(getDriver).toHaveBeenCalledTimes(12);
        } finally {
            clearTimeout(timer);
            resetLocalDatabaseForTests(driver);
        }
    });
});
