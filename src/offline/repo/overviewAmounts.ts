/**
 * Local homepage amount aggregations (A14, plan §6.5 / §7.4 overview rows).
 *
 * Aligns with `services.getTransactionAmounts` (4 positional arguments) and
 * `services.getTransactionDailyAmounts` (`TransactionDailyAmountsRequest`), returning the
 * exact `TransactionAmountsResponse` / `TransactionDailyAmountsResponseItem[]` shapes consumed
 * by `src/stores/overview.ts` (`loadTransactionOverview`, `loadTransactionDailyAmounts`).
 *
 * Upstream口径 (verified against Go sources):
 * - `pkg/services/transactions.go:2983-2998` (`getAllTransactionsInSpecifiedDateRange`):
 *   SQL filters `deleted = 0` AND `(type = INCOME(2) OR type = EXPENSE(3))` ONLY — `MODIFY_BALANCE`
 *   (1), `TRANSFER_OUT` (4) and `TRANSFER_IN` (5) are NEVER summed into income/expense amounts.
 *   Also `account_id NOT IN excludeAccountIds` and `category_id NOT IN excludeCategoryIds`.
 * - `pkg/services/transactions.go:3056` + `:3227-3274` (`appendFilterTagIdsConditionToQuery` with
 *   `noTags=false`): `tagFilter` supports types `0` (HAS_ANY), `1` (HAS_ALL), `2` (NOT_HAS_ANY),
 *   `3` (NOT_HAS_ALL) separated by `;` (`"0:1,2;1:3"`). Upstream `ParseTransactionTagFilter`
 *   (`pkg/models/transaction.go:585-588`) maps BOTH `""` and `"none"` to an empty filter list and
 *   `noTags` is `false`, so neither restricts tags here (kept identical for REST parity).
 * - SQL coarse time window (`transactions.go:2984-2988`, `utils/datetimes.go:197-204`):
 *   client-local date-time of `startTime`/`endTime` widened by `[-840, +720]` minute offsets, i.e.
 *   `startCoarseSec = startSec + startClientOffsetMin - 840`,
 *   `endCoarseSec = endSec + endClientOffsetMin + 720`, bound as `startCoarseSec*1000` and
 *   `(endCoarseSec+1)*1000 - 1` ms against `transaction_time` (ms-scale `unixSec*1000 + seq`).
 * - Exact row window & day bucket (`transactions.go:2268-2292` and `:2323-2354`):
 *   `startLocalDateTime`/`endLocalDateTime` are numeric `YYYYMMDDhhmmss` in the client timezone.
 *   For each row, `txSec = floor(transaction_time / 1000)` is formatted in either the row's
 *   `timezone_utc_offset` (minutes east of UTC, when `useTransactionTimezone = true`) or the
 *   client timezone at `txSec` (when `false`). Rows outside inclusive `[startLocal, endLocal]`
 *   are skipped; daily `date` is `YYYY-MM-DD` in that same zone (`api/transactions.go:1111` +
 *   `utils/datetimes.go:188-194`).
 * - Currency grouping (`api/transactions.go:898-958`, `:1047-1113`): `account.currency` of the
 *   row's non-deleted account (`GetAllAccountsByUid` filters `account.deleted = 0`,
 *   `pkg/services/accounts.go:53`; rows whose account is missing/deleted are skipped). Amounts
 *   are accumulated with `BigInt` from `amount` (`incomeAmount` for type 2, `expenseAmount` for
 *   type 3) and returned as decimal strings; each `amounts` array is sorted by `currency`
 *   ascending (`models/transaction.go:846-848`), and daily items are sorted by date ascending.
 */

import { ALL_TRANSACTION_AMOUNTS_REQUEST_TYPE } from '@/models/transaction.ts';
import type {
    TransactionAmountsRequestParams,
    TransactionAmountsRequestType,
    TransactionAmountsResponse,
    TransactionAmountsResponseItemAmountInfo,
    TransactionDailyAmountsRequest,
    TransactionDailyAmountsResponseItem
} from '@/models/transaction.ts';
import { quoteIdentifier } from '../db/codec.ts';
import type { SqlValue } from '../db/driver.ts';
import type { QueryRunner } from './balance.ts';

const DB_TYPE_INCOME = 2;
const DB_TYPE_EXPENSE = 3;

// `utils/datetimes.go:20-21` (easternmost UTC+14:00 = 840 min, westernmost UTC-12:00 = -720 min).
const EASTERNMOST_UTC_OFFSET_MIN = 840;
const WESTERNMOST_UTC_OFFSET_MIN = -720;

const Q_TRANSACTION = quoteIdentifier('transaction');
const Q_ACCOUNT = quoteIdentifier('account');
const Q_T_ID = 't."transaction_id"';
const Q_T_RELATED_ID = 't."related_id"';

interface IncomeExpenseRow {
    account_id: string | number | bigint;
    currency: string;
    amount: string | number | bigint;
    type: number;
    transaction_time: number | string | bigint;
    timezone_utc_offset: number | string | null;
}

interface LocalDateTimeParts {
    numeric: number;
    date: string;
}

interface RangeWindow {
    key: string;
    startTime: number;
    endTime: number;
    startLocalNum: number;
    endLocalNum: number;
    startCoarseMs: number;
    endCoarseMs: number;
}

interface CurrencyBucket {
    income: bigint;
    expense: bigint;
}

/** Client local UTC offset (minutes east of UTC) at the given epoch milliseconds (DST-aware). */
function clientOffsetMinutesAt(epochMs: number): number {
    return -new Date(epochMs).getTimezoneOffset();
}

/** Numeric `YYYYMMDDhhmmss` and `YYYY-MM-DD` for `unixSec` shifted by fixed `offsetMinutes`. */
function localDateTimeParts(unixSec: number, offsetMinutes: number): LocalDateTimeParts {
    const d = new Date((unixSec + offsetMinutes * 60) * 1000);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    const second = d.getUTCSeconds();

    const numeric = ((((year * 100 + month) * 100 + day) * 100 + hour) * 100 + minute) * 100 + second;
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return { numeric, date: `${String(year)}-${mm}-${dd}` };
}

function normalizeIdList(ids: readonly string[] | undefined): string[] {
    if (!Array.isArray(ids)) {
        return [];
    }
    const out: string[] = [];
    for (const raw of ids) {
        const trimmed = String(raw ?? '').trim();
        if (trimmed) {
            out.push(trimmed);
        }
    }
    return out;
}

/**
 * Builds upstream tag filter SQL conditions (`transactions.go:3244-3274`).
 * Malformed filter items are skipped with `console.debug` rather than throwing so the local
 * homepage never fails to render. Returns SQL fragment (no leading `AND`) and bound params.
 */
function buildTagFilterCondition(tagFilter: string): { sql: string | null; params: SqlValue[] } {
    const trimmed = typeof tagFilter === 'string' ? tagFilter.trim() : '';
    // Upstream `ParseTransactionTagFilter` maps `""` and `"none"` to [] and `noTags=false`.
    if (!trimmed || trimmed === 'none') {
        return { sql: null, params: [] };
    }

    const clauses: string[] = [];
    const params: SqlValue[] = [];

    for (const item of trimmed.split(';')) {
        if (!item.trim()) {
            continue;
        }
        const parts = item.split(':');
        const filterType = parts.length === 2 ? Number(parts[0]?.trim()) : Number.NaN;
        if (parts.length !== 2 || !Number.isInteger(filterType) || filterType < 0 || filterType > 3) {
            console.debug('[offline/overviewAmounts] skipping unsupported tagFilter item:', item);
            continue;
        }

        const tagIds = normalizeIdList(parts[1]?.split(',') ?? []);
        if (tagIds.length === 0) {
            console.debug('[offline/overviewAmounts] skipping tagFilter item without tag ids:', item);
            continue;
        }

        const placeholders = tagIds.map(() => '?').join(', ');
        // Subquery intentionally filters by `tag_id` + `deleted` only: outer SQL already bounds
        // `transaction_time`, and avoiding `transaction_tag_index.transaction_time` here avoids
        // dropping rows if a legacy tag index row carries a zero timestamp.
        const isAll = filterType === 1 || filterType === 3;
        const having = isAll ? ` GROUP BY "transaction_id" HAVING COUNT(DISTINCT "tag_id") >= ?` : '';
        const subQuery = `SELECT "transaction_id" FROM "transaction_tag_index" ` +
            `WHERE "deleted" = 0 AND "tag_id" IN (${placeholders})${having}`;
        const oneSubParams: SqlValue[] = isAll ? [...tagIds, tagIds.length] : [...tagIds];

        const isPositive = filterType === 0 || filterType === 1;
        // Each subquery appears twice (once for transaction_id, once for related_id).
        const subParams: SqlValue[] = [...oneSubParams, ...oneSubParams];
        const cond = isPositive
            ? `(${Q_T_ID} IN (${subQuery}) OR ${Q_T_RELATED_ID} IN (${subQuery}))`
            : `(${Q_T_ID} NOT IN (${subQuery}) AND ${Q_T_RELATED_ID} NOT IN (${subQuery}))`;

        clauses.push(cond);
        params.push(...subParams);
    }

    if (clauses.length === 0) {
        return { sql: null, params: [] };
    }
    return { sql: clauses.map((c) => `(${c})`).join(' AND '), params };
}

function makeRangeWindow(
    key: string,
    startTime: number,
    endTime: number
): RangeWindow {
    const startOffset = clientOffsetMinutesAt(startTime * 1000);
    const endOffset = clientOffsetMinutesAt(endTime * 1000);
    const startCoarseSec = startTime + startOffset - EASTERNMOST_UTC_OFFSET_MIN;
    const endCoarseSec = endTime + endOffset - WESTERNMOST_UTC_OFFSET_MIN;

    return {
        key,
        startTime,
        endTime,
        startLocalNum: localDateTimeParts(startTime, startOffset).numeric,
        endLocalNum: localDateTimeParts(endTime, endOffset).numeric,
        startCoarseMs: startCoarseSec * 1000,
        endCoarseMs: (endCoarseSec + 1) * 1000 - 1
    };
}

/**
 * Queries candidate `deleted = 0`, `type IN (2, 3)` rows joined to non-deleted accounts (so
 * `account.currency` is available and deleted/missing accounts are excluded exactly like
 * upstream `accountMap`), filtered by exclude lists, tag filter, and the union of coarse ms
 * windows. Shared by both exported aggregations in this file.
 */
async function queryCandidateIncomeExpenseRows(
    driver: QueryRunner,
    windows: readonly RangeWindow[],
    excludeAccountIds: readonly string[] | undefined,
    excludeCategoryIds: readonly string[] | undefined,
    tagFilter: string
): Promise<IncomeExpenseRow[]> {
    if (windows.length === 0) {
        return [];
    }

    let minMs = windows[0]?.startCoarseMs ?? 0;
    let maxMs = windows[0]?.endCoarseMs ?? 0;
    for (const w of windows) {
        if (w.startCoarseMs < minMs) {
            minMs = w.startCoarseMs;
        }
        if (w.endCoarseMs > maxMs) {
            maxMs = w.endCoarseMs;
        }
    }

    const clauses: string[] = [
        `t."deleted" = 0`,
        `t."type" IN (${DB_TYPE_INCOME}, ${DB_TYPE_EXPENSE})`,
        `t."transaction_time" >= ?`,
        `t."transaction_time" <= ?`
    ];
    const params: SqlValue[] = [minMs, maxMs];

    const exAccounts = normalizeIdList(excludeAccountIds);
    if (exAccounts.length > 0) {
        clauses.push(`t."account_id" NOT IN (${exAccounts.map(() => '?').join(', ')})`);
        params.push(...exAccounts);
    }

    const exCategories = normalizeIdList(excludeCategoryIds);
    if (exCategories.length > 0) {
        clauses.push(`t."category_id" NOT IN (${exCategories.map(() => '?').join(', ')})`);
        params.push(...exCategories);
    }

    const tagCond = buildTagFilterCondition(tagFilter);
    if (tagCond.sql) {
        clauses.push(tagCond.sql);
        params.push(...tagCond.params);
    }

    const sql =
        `SELECT CAST(t."account_id" AS TEXT) AS "account_id", a."currency" AS "currency", ` +
        `t."amount" AS "amount", t."type" AS "type", t."transaction_time" AS "transaction_time", ` +
        `t."timezone_utc_offset" AS "timezone_utc_offset" ` +
        `FROM ${Q_TRANSACTION} t ` +
        `INNER JOIN ${Q_ACCOUNT} a ON a."account_id" = t."account_id" AND a."deleted" = 0 ` +
        `WHERE ${clauses.join(' AND ')}`;

    return driver.query<IncomeExpenseRow>(sql, params);
}

function toBucketForCurrency(map: Map<string, CurrencyBucket>, currency: string): CurrencyBucket {
    let bucket = map.get(currency);
    if (!bucket) {
        bucket = { income: 0n, expense: 0n };
        map.set(currency, bucket);
    }
    return bucket;
}

/** Converts buckets to `TransactionAmountsResponseItemAmountInfo[]` sorted by `currency` asc. */
function bucketsToAmounts(buckets: Map<string, CurrencyBucket>): TransactionAmountsResponseItemAmountInfo[] {
    return Array.from(buckets.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([currency, b]) => ({
            currency,
            incomeAmount: b.income.toString(),
            expenseAmount: b.expense.toString()
        }));
}

function rowLocalDateTime(
    row: IncomeExpenseRow,
    useTransactionTimezone: boolean
): LocalDateTimeParts {
    const txSec = Math.floor(Number(row.transaction_time) / 1000);
    const offsetMin = useTransactionTimezone
        ? Number(row.timezone_utc_offset ?? 0)
        : clientOffsetMinutesAt(txSec * 1000);
    return localDateTimeParts(txSec, offsetMin);
}

/**
 * Local replacement for `services.getTransactionAmounts` (4 positional parameters).
 *
 * - Returns `TransactionAmountsResponse` with EXACTLY the requested range keys among
 *   `ALL_TRANSACTION_AMOUNTS_REQUEST_TYPE` present on `params` (never a key for
 *   `useTransactionTimezone` or for unrequested ranges).
 * - Each entry echoes the request `startTime`/`endTime` (seconds) verbatim and carries
 *   `amounts: [{ currency, incomeAmount: string, expenseAmount: string }]` summed with `BigInt`,
 *   grouped by account currency (sorted by currency code). Empty ranges yield `amounts: []`.
 */
export async function aggregateTransactionAmounts(
    driver: QueryRunner,
    params: TransactionAmountsRequestParams,
    excludeAccountIds: string[],
    excludeCategoryIds: string[],
    tagFilter: string
): Promise<TransactionAmountsResponse> {
    const windows: RangeWindow[] = [];
    const keys: TransactionAmountsRequestType[] = [];

    for (const type of ALL_TRANSACTION_AMOUNTS_REQUEST_TYPE) {
        const range = params[type];
        if (range && typeof range.startTime === 'number' && typeof range.endTime === 'number') {
            keys.push(type);
            windows.push(makeRangeWindow(type, range.startTime, range.endTime));
        }
    }

    const result: TransactionAmountsResponse = {};
    if (windows.length === 0) {
        return result;
    }

    const rows = await queryCandidateIncomeExpenseRows(
        driver,
        windows,
        excludeAccountIds,
        excludeCategoryIds,
        tagFilter
    );

    const perWindow = windows.map(() => new Map<string, CurrencyBucket>());
    const useTxTz = Boolean(params.useTransactionTimezone);

    for (const row of rows) {
        const local = rowLocalDateTime(row, useTxTz);
        const type = Number(row.type);
        if (type !== DB_TYPE_INCOME && type !== DB_TYPE_EXPENSE) {
            continue;
        }
        const amount = BigInt(String(row.amount).trim());
        for (let i = 0; i < windows.length; i++) {
            const win = windows[i];
            if (!win || local.numeric < win.startLocalNum || local.numeric > win.endLocalNum) {
                continue;
            }
            const buckets = perWindow[i];
            if (!buckets) {
                continue;
            }
            const bucket = toBucketForCurrency(buckets, row.currency);
            if (type === DB_TYPE_INCOME) {
                bucket.income += amount;
            } else {
                bucket.expense += amount;
            }
        }
    }

    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const win = windows[i];
        if (!key || !win) {
            continue;
        }
        result[key] = {
            startTime: win.startTime,
            endTime: win.endTime,
            amounts: bucketsToAmounts(perWindow[i] ?? new Map())
        };
    }

    return result;
}

/**
 * Local replacement for `services.getTransactionDailyAmounts`.
 *
 * Returns `TransactionDailyAmountsResponseItem[]` sorted by `date` (`YYYY-MM-DD`) ascending,
 * containing ONLY dates with at least one matching income/expense transaction (upstream
 * `allDates` union semantics). Each item's `amounts` merges same-day same-currency sums via
 * `BigInt` and is sorted by `currency` ascending. Inverted range (`endTime < startTime`) or
 * zero matches resolve to `[]` (never throws, so the home card never shows an error state).
 */
export async function aggregateTransactionDailyAmounts(
    driver: QueryRunner,
    req: TransactionDailyAmountsRequest
): Promise<TransactionDailyAmountsResponseItem[]> {
    if (req.endTime < req.startTime) {
        return [];
    }

    const win = makeRangeWindow('daily', req.startTime, req.endTime);
    const rows = await queryCandidateIncomeExpenseRows(
        driver,
        [win],
        req.excludeAccountIds,
        req.excludeCategoryIds,
        req.tagFilter
    );

    const useTxTz = Boolean(req.useTransactionTimezone);
    const byDate = new Map<string, Map<string, CurrencyBucket>>();

    for (const row of rows) {
        const local = rowLocalDateTime(row, useTxTz);
        if (local.numeric < win.startLocalNum || local.numeric > win.endLocalNum) {
            continue;
        }
        const type = Number(row.type);
        if (type !== DB_TYPE_INCOME && type !== DB_TYPE_EXPENSE) {
            continue;
        }

        let buckets = byDate.get(local.date);
        if (!buckets) {
            buckets = new Map<string, CurrencyBucket>();
            byDate.set(local.date, buckets);
        }
        const bucket = toBucketForCurrency(buckets, row.currency);
        const amount = BigInt(String(row.amount).trim());
        if (type === DB_TYPE_INCOME) {
            bucket.income += amount;
        } else {
            bucket.expense += amount;
        }
    }

    return Array.from(byDate.keys())
        .sort()
        .map((date) => ({
            date,
            amounts: bucketsToAmounts(byDate.get(date) ?? new Map())
        }));
}
