/**
 * Local read-only statistics (`getTransactionStatistics`) and monthly trends
 * (`getTransactionStatisticsTrends`) backed by local SQLite (方案 v3 §3.3 / §4.1).
 */

import type { SqlValue, SqliteDriver } from '../db/driver.ts';
import type {
    TransactionStatisticRequest,
    TransactionStatisticResponse,
    TransactionStatisticResponseItem,
    TransactionStatisticTrendsRequest,
    TransactionStatisticTrendsResponseItem
} from '@/models/transaction.ts';
import {
    buildTagFilterCondition,
    buildKeywordCondition,
    combineFilterConditions
} from './transactionFilter.ts';

const EASTERNMOST_UTC_OFFSET_MIN = 840;
const WESTERNMOST_UTC_OFFSET_MIN_ABS = 720;
const YM_RE = /^\d{4}-(0?[1-9]|1[0-2])$/;

/** Device local UTC offset in minutes (east positive), DST-aware at the given epoch. */
export function clientOffsetMinutesAt(epochMs: number): number {
    const off = -new Date(epochMs).getTimezoneOffset();
    return off === 0 ? 0 : off;
}

/** Numeric `YYYYMMDDhhmmss` and `YYYY-MM-DD` for `unixSec` shifted by fixed `offsetMinutes`. */
export function localDateTimeParts(unixSec: number, offsetMinutes: number): { numeric: number; date: string } {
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

/**
 * Coarse statistics window (upstream `utils/datetimes.go:197-204`):
 * uses DST-aware client offset at `startTime` / `endTime` boundaries.
 */
export function computeCoarseRangeWindow(
    startTime: number,
    endTime: number
): { startCoarseMs: number; endCoarseMs: number; startLocalNum: number; endLocalNum: number } {
    const startOffset = clientOffsetMinutesAt(startTime * 1000);
    const endOffset = clientOffsetMinutesAt(endTime * 1000);
    const startCoarseSec = startTime + startOffset - EASTERNMOST_UTC_OFFSET_MIN;
    const endCoarseSec = endTime + endOffset + WESTERNMOST_UTC_OFFSET_MIN_ABS;
    return {
        startCoarseMs: startCoarseSec * 1000,
        endCoarseMs: (endCoarseSec + 1) * 1000 - 1,
        startLocalNum: localDateTimeParts(startTime, startOffset).numeric,
        endLocalNum: localDateTimeParts(endTime, endOffset).numeric
    };
}

/**
 * Coarse trend window (upstream `GetTransactionTimeRangeByYearMonth`):
 * `W` is month-start wall-clock treated as UTC, independent of device timezone.
 * Pass startYear<=0 or endYear<=0 to leave that side unbounded.
 */
export function computeYearMonthCoarseWindow(
    startYear: number,
    startMonth: number,
    endYear: number,
    endMonth: number
): { minTimeMs?: number; maxTimeMs?: number } {
    const out: { minTimeMs?: number; maxTimeMs?: number } = {};
    if (startYear > 0 && startMonth >= 1) {
        const wStartSec = Math.floor(Date.UTC(startYear, startMonth - 1, 1) / 1000);
        out.minTimeMs = (wStartSec - EASTERNMOST_UTC_OFFSET_MIN * 60) * 1000;
    }
    if (endYear > 0 && endMonth >= 1) {
        const wNextSec = Math.floor(Date.UTC(endYear, endMonth, 1) / 1000);
        out.maxTimeMs = (wNextSec + WESTERNMOST_UTC_OFFSET_MIN_ABS * 60) * 1000 - 1;
    }
    return out;
}

/** Row's owning year*100+month: own offset UTC parts when useTransactionTimezone, else device local. */
export function rowYearMonth(txMs: number, rowOffsetMinutes: number, useTransactionTimezone: boolean): number {
    if (useTransactionTimezone) {
        const d = new Date(txMs + rowOffsetMinutes * 60000);
        return d.getUTCFullYear() * 100 + (d.getUTCMonth() + 1);
    }
    const d = new Date(txMs);
    return d.getFullYear() * 100 + (d.getMonth() + 1);
}

interface GroupKeyRow {
    category_id: string | null;
    account_id: string | null;
    related_account_id?: string | null;
    type?: number | string | null;
    sum_amount?: string | number | bigint | null;
    amount?: string | number | bigint | null;
    transaction_time?: number | string | null;
    timezone_utc_offset?: number | string | null;
}

function normalizeGroupKeyValue(v: unknown): string {
    if (v === null || v === undefined) {
        return '0';
    }
    return String(v);
}

function makeItemFromGroup(typeNum: number, row: GroupKeyRow, amount: string): TransactionStatisticResponseItem {
    if (typeNum === 4 || typeNum === 5) {
        const relatedId = normalizeGroupKeyValue(row.related_account_id);
        return {
            categoryId: normalizeGroupKeyValue(row.category_id),
            accountId: normalizeGroupKeyValue(row.account_id),
            relatedAccountId: relatedId,
            relatedAccountType: typeNum === 4 ? 2 : 1,
            amount
        };
    }
    return {
        categoryId: normalizeGroupKeyValue(row.category_id),
        accountId: normalizeGroupKeyValue(row.account_id),
        amount
    };
}

interface TimeWhereResult {
    clauses: string[];
    params: SqlValue[];
    tagWindow: { minTimeMs?: number; maxTimeMs?: number };
}

function buildStatisticsTimeWhere(startTimeRaw: number | undefined, endTimeRaw: number | undefined, useTxTz: boolean): TimeWhereResult {
    const startTime = typeof startTimeRaw === 'number' && Number.isFinite(startTimeRaw) && startTimeRaw > 0 ? Math.floor(startTimeRaw) : 0;
    const endTime = typeof endTimeRaw === 'number' && Number.isFinite(endTimeRaw) && endTimeRaw > 0 ? Math.floor(endTimeRaw) : 0;
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    const tagWindow: { minTimeMs?: number; maxTimeMs?: number } = {};

    if (!useTxTz) {
        if (startTime > 0) {
            clauses.push('t."transaction_time" >= ?');
            params.push(startTime * 1000);
            tagWindow.minTimeMs = startTime * 1000;
        }
        if (endTime > 0) {
            clauses.push('t."transaction_time" < ?');
            params.push((endTime + 1) * 1000);
            tagWindow.maxTimeMs = endTime * 1000 + 999;
        }
        return { clauses, params, tagWindow };
    }

    const coarse = computeCoarseRangeWindow(startTime, endTime);
    if (startTime > 0) {
        clauses.push('t."transaction_time" >= ?');
        params.push(coarse.startCoarseMs);
        tagWindow.minTimeMs = coarse.startCoarseMs;
    }
    if (endTime > 0) {
        clauses.push('t."transaction_time" <= ?');
        params.push(coarse.endCoarseMs);
        tagWindow.maxTimeMs = coarse.endCoarseMs;
    }
    const strftimeExpr = `CAST(strftime('%Y%m%d%H%M%S', t."transaction_time" / 1000 + COALESCE(t."timezone_utc_offset", 0) * 60, 'unixepoch') AS INTEGER)`;
    if (startTime > 0 && endTime > 0) {
        clauses.push(`${strftimeExpr} BETWEEN ? AND ?`);
        params.push(coarse.startLocalNum, coarse.endLocalNum);
    } else if (startTime > 0) {
        clauses.push(`${strftimeExpr} >= ?`);
        params.push(coarse.startLocalNum);
    } else if (endTime > 0) {
        clauses.push(`${strftimeExpr} <= ?`);
        params.push(coarse.endLocalNum);
    }
    return { clauses, params, tagWindow };
}

function buildExtraFilterSql(req: { tagFilter?: string; keyword?: string; matchMode?: number } | undefined, window: { minTimeMs?: number; maxTimeMs?: number }): { sql: string; params: SqlValue[] } {
    return combineFilterConditions(
        buildTagFilterCondition(req?.tagFilter, window, 't'),
        buildKeywordCondition(req?.keyword, req?.matchMode, 't')
    );
}

function assembleWhere(baseTypeSql: string, timeWhere: TimeWhereResult, filter: { sql: string; params: SqlValue[] }): { sql: string; params: SqlValue[] } {
    const parts = [`t."deleted" = 0`, baseTypeSql, ...timeWhere.clauses];
    if (filter.sql) {
        parts.push(filter.sql);
    }
    return {
        sql: parts.map((p) => `(${p})`).join(' AND '),
        params: [...timeWhere.params, ...filter.params]
    };
}

export async function queryTransactionStatisticsLocal(
    driver: SqliteDriver,
    req?: { startTime?: number; endTime?: number } & Pick<Partial<TransactionStatisticRequest>, 'tagFilter' | 'keyword' | 'matchMode' | 'useTransactionTimezone'>
): Promise<TransactionStatisticResponse> {
    const startTimeOut = req?.startTime ?? 0;
    const endTimeOut = req?.endTime ?? 0;
    const useTxTz = req?.useTransactionTimezone === true;
    const tw = buildStatisticsTimeWhere(req?.startTime, req?.endTime, useTxTz);
    const filter = buildExtraFilterSql(req, tw.tagWindow);

    const nonTxWhere = assembleWhere('t."type" IN (2, 3)', tw, filter);
    const nonTxRows = await driver.query<GroupKeyRow>(
        `SELECT CAST(t."category_id" AS TEXT) AS "category_id", CAST(t."account_id" AS TEXT) AS "account_id", t."type", CAST(SUM(t."amount") AS TEXT) AS "sum_amount"
         FROM "transaction" t WHERE ${nonTxWhere.sql}
         GROUP BY t."category_id", t."account_id"`,
        nonTxWhere.params
    );

    const txWhere = assembleWhere('t."type" IN (4, 5)', tw, filter);
    const txRows = await driver.query<GroupKeyRow>(
        `SELECT CAST(t."category_id" AS TEXT) AS "category_id", CAST(t."account_id" AS TEXT) AS "account_id", CAST(t."related_account_id" AS TEXT) AS "related_account_id", t."type", CAST(SUM(t."amount") AS TEXT) AS "sum_amount"
         FROM "transaction" t WHERE ${txWhere.sql}
         GROUP BY t."category_id", t."account_id", t."related_account_id", t."type"`,
        txWhere.params
    );

    const items: TransactionStatisticResponseItem[] = [];
    for (const row of nonTxRows) {
        const sum = BigInt(String(row.sum_amount ?? '0')).toString();
        items.push(makeItemFromGroup(Number(row.type ?? 0), row, sum));
    }
    for (const row of txRows) {
        const sum = BigInt(String(row.sum_amount ?? '0')).toString();
        items.push(makeItemFromGroup(Number(row.type ?? 0), row, sum));
    }

    return { startTime: startTimeOut, endTime: endTimeOut, items };
}

function parseYearMonth(raw: string | undefined): { year: number; month: number; ym: number } | null | 'invalid' {
    if (raw === undefined || raw.trim() === '') {
        return null;
    }
    const s = raw.trim();
    if (!YM_RE.test(s)) {
        return 'invalid';
    }
    const [ys, ms] = s.split('-');
    const year = Number(ys);
    const month = Number(ms);
    return { year, month, ym: year * 100 + month };
}

export async function queryTransactionStatisticsTrendsLocal(
    driver: SqliteDriver,
    req?: { startYearMonth?: string; endYearMonth?: string } & Pick<Partial<TransactionStatisticTrendsRequest>, 'tagFilter' | 'keyword' | 'matchMode' | 'useTransactionTimezone'>
): Promise<TransactionStatisticTrendsResponseItem[]> {
    const startParsed = parseYearMonth(req?.startYearMonth);
    const endParsed = parseYearMonth(req?.endYearMonth);
    if (startParsed === 'invalid' || endParsed === 'invalid') {
        return [];
    }

    const startYM = startParsed ? startParsed.ym : 0;
    const endYM = endParsed ? endParsed.ym : 0;
    const coarse = computeYearMonthCoarseWindow(
        startParsed ? startParsed.year : 0,
        startParsed ? startParsed.month : 0,
        endParsed ? endParsed.year : 0,
        endParsed ? endParsed.month : 0
    );

    const clauses: string[] = [`t."deleted" = 0`, 't."type" IN (2, 3, 4, 5)'];
    const params: SqlValue[] = [];
    const tagWindow: { minTimeMs?: number; maxTimeMs?: number } = {};
    if (typeof coarse.minTimeMs === 'number') {
        clauses.push('t."transaction_time" >= ?');
        params.push(coarse.minTimeMs);
        tagWindow.minTimeMs = coarse.minTimeMs;
    }
    if (typeof coarse.maxTimeMs === 'number') {
        clauses.push('t."transaction_time" <= ?');
        params.push(coarse.maxTimeMs);
        tagWindow.maxTimeMs = coarse.maxTimeMs;
    }
    const filter = buildExtraFilterSql(req, tagWindow);
    if (filter.sql) {
        clauses.push(filter.sql);
    }

    const rows = await driver.query<GroupKeyRow>(
        `SELECT CAST(t."category_id" AS TEXT) AS "category_id", CAST(t."account_id" AS TEXT) AS "account_id", CAST(t."related_account_id" AS TEXT) AS "related_account_id", t."type", t."transaction_time", t."timezone_utc_offset", CAST(t."amount" AS TEXT) AS "amount"
         FROM "transaction" t WHERE ${clauses.map((c) => `(${c})`).join(' AND ')}`,
        params
    );

    const useTxTz = req?.useTransactionTimezone === true;
    const buckets = new Map<number, Map<string, { typeNum: number; row: GroupKeyRow; sum: bigint }>>();

    for (const row of rows) {
        const txMs = Number(row.transaction_time ?? 0);
        const rowOffset = Number(row.timezone_utc_offset ?? 0);
        const ym = rowYearMonth(txMs, rowOffset, useTxTz);
        if (startYM > 0 && ym < startYM) {
            continue;
        }
        if (endYM > 0 && ym > endYM) {
            continue;
        }

        const typeNum = Number(row.type ?? 0);
        const cat = normalizeGroupKeyValue(row.category_id);
        const acc = normalizeGroupKeyValue(row.account_id);
        const groupKey = typeNum === 4 || typeNum === 5
            ? `${cat}_${acc}_${normalizeGroupKeyValue(row.related_account_id)}_${typeNum}`
            : `${cat}_${acc}`;

        let monthMap = buckets.get(ym);
        if (!monthMap) {
            monthMap = new Map();
            buckets.set(ym, monthMap);
        }
        let entry = monthMap.get(groupKey);
        if (!entry) {
            entry = { typeNum, row, sum: 0n };
            monthMap.set(groupKey, entry);
        }
        entry.sum += BigInt(String(row.amount ?? '0'));
    }

    const sortedYms = Array.from(buckets.keys()).sort((a, b) => a - b);
    const out: TransactionStatisticTrendsResponseItem[] = [];
    for (const ym of sortedYms) {
        const monthMap = buckets.get(ym);
        if (!monthMap || monthMap.size === 0) {
            continue;
        }
        const items: TransactionStatisticResponseItem[] = [];
        for (const entry of monthMap.values()) {
            items.push(makeItemFromGroup(entry.typeNum, entry.row, entry.sum.toString()));
        }
        out.push({ year: Math.floor(ym / 100), month: ym % 100, items });
    }
    return out;
}
