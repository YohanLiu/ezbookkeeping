/**
 * Local transaction list / month / detail queries (A10, plan §7.1.1).
 *
 * - Request objects use the frontend camelCase field names (`maxTime`, `minTime`, `categoryIds`,
 *   `accountIds`, `tagFilter`, `amountFilter`, `mustHavePictures`, ...), never HTTP snake_case.
 * - All list queries exclude soft-deleted rows and DB `type=5` (`TRANSFER_IN` second leg) so a
 *   transfer is displayed once (via its main leg `type=4`).
 * - Cursor pagination follows upstream closed-interval `maxTime` semantics: fetch `count + 1` rows
 *   and use the extra row's `transaction_time` as `nextTimeSequenceId`, so the next page starting
 *   with `transaction_time <= maxTime` has zero overlap and zero gaps.
 */

import type { SqliteDriver, SqlValue } from '../db/driver.ts';
import { getTableSpec } from '../db/columns.ts';
import type { TransactionInfoResponse } from '@/models/transaction.ts';
import type { TransactionPictureInfoBasicResponse } from '@/models/transaction_picture_info.ts';
import type { RawTransactionRow } from './transactionVo.ts';
import { toTransactionInfoVOs } from './transactionVo.ts';
import { buildTagFilterCondition, buildKeywordCondition, combineFilterConditions } from './transactionFilter.ts';

// Native Capacitor SQLite returns INTEGER columns as JS numbers, which silently rounds
// 63-bit IDs (transaction_id, category_id, account_id, ...) beyond 2^53. Always CAST id
// columns to TEXT so IDs stay exact decimal strings across the bridge.
const TRANSACTION_T_PROJECTION_SQL = getTableSpec('transaction')
    .columns.map((col) => {
        const q = 't."' + col.name + '"';
        return col.kind === 'id' ? 'CAST(' + q + ' AS TEXT) AS "' + col.name + '"' : q + ' AS "' + col.name + '"';
    })
    .join(', ');
const SELECT_FROM_TRANSACTION_T_SQL = 'SELECT ' + TRANSACTION_T_PROJECTION_SQL + ' FROM "transaction" t';

/** camelCase request accepted by `queryTransactionsPage` (lenient on string/number numeric inputs). */
export interface QueryTransactionsPageRequest {
    maxTime?: number | string;
    minTime?: number | string;
    count?: number | string;
    page?: number | string;
    withCount?: boolean;
    type?: number | string;
    categoryIds?: string | string[];
    accountIds?: string | string[];
    tagFilter?: string;
    keyword?: string;
    amountFilter?: string;
    matchMode?: number;
    mustHavePictures?: boolean;
    withPictures?: boolean;
}

export interface QueryTransactionsByMonthRequest {
    year: number;
    month: number;
    type?: number | string;
    categoryIds?: string | string[];
    accountIds?: string | string[];
    tagFilter?: string;
    keyword?: string;
    amountFilter?: string;
    matchMode?: number;
    mustHavePictures?: boolean;
    withPictures?: boolean;
}

export interface QueryTransactionsPageResult {
    items: TransactionInfoResponse[];
    nextTimeSequenceId?: string;
    totalCount?: number;
}

export interface QueryTransactionsByMonthResult {
    items: TransactionInfoResponse[];
    totalCount: number;
}

export interface TransactionQueryOptions {
    resolvePictures?: (transactionId: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined>;
}

const DECIMAL_ID_RE = /^-?\d+$/;
const API_TYPE_TO_DB_TYPE: Record<number, number> = {
    1: 1, // MODIFY_BALANCE
    2: 2, // INCOME
    3: 3, // EXPENSE
    4: 4  // TRANSFER (main leg DB type=4)
};

function normalizeBigIntPositive(value: number | string | undefined): number {
    if (value === undefined || value === null || value === '') {
        return 0;
    }
    try {
        const big = typeof value === 'number' ? BigInt(Math.trunc(value)) : BigInt(String(value).trim());
        return big > 0n ? Number(big) : 0;
    } catch {
        return 0;
    }
}

function normalizePositiveInt(value: number | string | undefined, fallback: number): number {
    const n = typeof value === 'string' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 1) {
        return fallback;
    }
    return Math.floor(n);
}

function normalizeIdList(value: string | string[] | undefined): string[] {
    if (value === undefined || value === null) {
        return [];
    }
    const parts = Array.isArray(value) ? value : String(value).split(',');
    const out: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
        const token = String(part).trim();
        if (DECIMAL_ID_RE.test(token) && !seen.has(token)) {
            seen.add(token);
            out.push(token);
        }
    }
    return out;
}

async function expandAccountIdsWithSubAccounts(driver: SqliteDriver, accountIds: string[]): Promise<string[]> {
    if (accountIds.length === 0) {
        return [];
    }
    const result = new Set<string>(accountIds);
    // Iteratively include sub-accounts in case nested sub-accounts exist (bounded to avoid cycles).
    let frontier = [...accountIds];
    for (let depth = 0; depth < 10 && frontier.length > 0; depth++) {
        const placeholders = frontier.map(() => '?').join(', ');
        const rows = await driver.query<{ account_id: string | number }>(
            `SELECT CAST("account_id" AS TEXT) AS "account_id" FROM "account"
             WHERE "deleted" = 0 AND "parent_account_id" IS NOT NULL
               AND CAST("parent_account_id" AS TEXT) IN (${placeholders})`,
            [...frontier]
        );
        const next: string[] = [];
        for (const row of rows) {
            const id = String(row.account_id);
            if (!result.has(id)) {
                result.add(id);
                next.push(id);
            }
        }
        frontier = next;
    }
    return Array.from(result);
}

function escapeLikePattern(raw: string): string {
    return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function buildAmountFilterCondition(amountFilter: string | undefined, params: SqlValue[]): string | null {
    if (!amountFilter || !amountFilter.trim()) {
        return null;
    }
    const parts = amountFilter.trim().split(':');
    const parseIntStrict = (s: string | undefined): number | null => {
        if (s === undefined || !/^-?\d+$/.test(s.trim())) {
            return null;
        }
        return Number(s.trim());
    };
    if (parts.length === 2 && (parts[0] === 'gt' || parts[0] === 'lt' || parts[0] === 'eq' || parts[0] === 'ne')) {
        const val = parseIntStrict(parts[1]);
        if (val === null || !Number.isSafeInteger(val)) {
            return null;
        }
        const op = parts[0] === 'gt' ? '>' : parts[0] === 'lt' ? '<' : parts[0] === 'eq' ? '=' : '<>';
        params.push(val);
        return `t."amount" ${op} ?`;
    }
    if (parts.length === 3 && (parts[0] === 'bt' || parts[0] === 'nb')) {
        const v1 = parseIntStrict(parts[1]);
        const v2 = parseIntStrict(parts[2]);
        if (v1 === null || v2 === null || !Number.isSafeInteger(v1) || !Number.isSafeInteger(v2)) {
            return null;
        }
        params.push(v1, v2);
        return parts[0] === 'bt'
            ? 't."amount" >= ? AND t."amount" <= ?'
            : '(t."amount" < ? OR t."amount" > ?)';
    }
    console.debug('[offline/transactionQuery] ignoring unrecognized amountFilter:', amountFilter);
    return null;
}

async function buildBaseWhere(
    driver: SqliteDriver,
    req: Omit<QueryTransactionsByMonthRequest, 'year' | 'month'> & { maxTime?: number | string; minTime?: number | string }
): Promise<{ where: string; params: SqlValue[] }> {
    const clauses: string[] = ['t."deleted" = 0', 't."type" IN (1, 2, 3, 4)'];
    const params: SqlValue[] = [];

    const maxTime = normalizeBigIntPositive(req.maxTime);
    if (maxTime > 0) {
        clauses.push('t."transaction_time" <= ?');
        params.push(maxTime);
    }
    const minTime = normalizeBigIntPositive(req.minTime);
    if (minTime > 0) {
        clauses.push('t."transaction_time" >= ?');
        params.push(minTime);
    }

    const typeNum = typeof req.type === 'string' ? Number(req.type) : req.type;
    if (typeof typeNum === 'number' && Number.isFinite(typeNum) && typeNum > 0) {
        const dbType = API_TYPE_TO_DB_TYPE[Math.floor(typeNum)];
        if (dbType !== undefined) {
            clauses.push('t."type" = ?');
            params.push(dbType);
        }
    }

    const categoryIds = normalizeIdList(req.categoryIds);
    if (categoryIds.length > 0) {
        const placeholders = categoryIds.map(() => '?').join(', ');
        clauses.push(`t."category_id" IN (${placeholders})`);
        params.push(...categoryIds);
    }

    const rawAccountIds = normalizeIdList(req.accountIds);
    if (rawAccountIds.length > 0) {
        const accountIds = await expandAccountIdsWithSubAccounts(driver, rawAccountIds);
        const placeholders = accountIds.map(() => '?').join(', ');
        clauses.push(`t."account_id" IN (${placeholders})`);
        params.push(...accountIds);
    }

    const tagFilter = typeof req.tagFilter === 'string' ? req.tagFilter.trim() : '';
    if (tagFilter && tagFilter !== 'none') {
        try {
            const includeTagIds = new Set<string>();
            for (const item of tagFilter.split(';')) {
                if (!item.trim()) {
                    continue;
                }
                const sub = item.split(':');
                if (sub.length !== 2 || sub[0]?.trim() !== '1') {
                    console.debug('[offline/transactionQuery] skipping unsupported tagFilter item:', item);
                    continue;
                }
                for (const id of normalizeIdList(sub[1])) {
                    includeTagIds.add(id);
                }
            }
            if (includeTagIds.size > 0) {
                const ids = Array.from(includeTagIds);
                const placeholders = ids.map(() => '?').join(', ');
                clauses.push(
                    `t."transaction_id" IN (SELECT "transaction_id" FROM "transaction_tag_index" WHERE "deleted" = 0 AND "tag_id" IN (${placeholders}))`
                );
                params.push(...ids);
            }
        } catch (err) {
            console.debug('[offline/transactionQuery] failed to parse tagFilter, ignoring:', tagFilter, err);
        }
    } else if (tagFilter === 'none') {
        clauses.push('NOT EXISTS (SELECT 1 FROM "transaction_tag_index" ti WHERE ti."transaction_id" = t."transaction_id" AND ti."deleted" = 0)');
    }

    const amountCond = buildAmountFilterCondition(req.amountFilter, params);
    if (amountCond) {
        clauses.push(`(${amountCond})`);
    }

    const keyword = typeof req.keyword === 'string' ? req.keyword : '';
    if (keyword.trim()) {
        const like = `%${escapeLikePattern(keyword.trim())}%`;
        clauses.push(
            `(t."comment" LIKE ? ESCAPE '\\' OR EXISTS (
                SELECT 1 FROM "transaction_notes" n
                WHERE n."transaction_id" = t."transaction_id" AND n."deleted" = 0
                  AND CAST(n."content" AS TEXT) LIKE ? ESCAPE '\\'
            ))`
        );
        params.push(like, like);
    }

    if (req.mustHavePictures === true) {
        clauses.push(`(
            EXISTS (SELECT 1 FROM "transaction_picture_info" p WHERE p."transaction_id" = t."transaction_id" AND p."deleted" = 0)
            OR EXISTS (
                SELECT 1 FROM "outbox" o
                WHERE o."local_id" = CAST(t."transaction_id" AS TEXT)
                  AND o."offline_pictures_json" IS NOT NULL
                  AND TRIM(o."offline_pictures_json") NOT IN ('', '[]')
            )
        )`);
    }

    return { where: clauses.join(' AND '), params };
}

/**
 * Queries a page of main-leg / normal transactions ordered by `transaction_time DESC, transaction_id DESC`.
 */
export async function queryTransactionsPage(
    driver: SqliteDriver,
    req: QueryTransactionsPageRequest = {},
    options?: TransactionQueryOptions
): Promise<QueryTransactionsPageResult> {
    const count = normalizePositiveInt(req.count, 20);
    const page = normalizePositiveInt(req.page, 1);
    const maxTime = normalizeBigIntPositive(req.maxTime);
    const { where, params } = await buildBaseWhere(driver, req);

    const useOffset = page > 1 && maxTime <= 0;
    const offset = useOffset ? (page - 1) * count : 0;

    const rows = await driver.query<RawTransactionRow>(
        `${SELECT_FROM_TRANSACTION_T_SQL}
         WHERE ${where}
         ORDER BY t."transaction_time" DESC, t."transaction_id" DESC
         LIMIT ? OFFSET ?`,
        [...params, count + 1, offset]
    );

    const pageRows = rows.slice(0, count);
    const items = await toTransactionInfoVOs(pageRows, { db: driver, resolvePictures: options?.resolvePictures });

    const result: QueryTransactionsPageResult = { items };
    if (rows.length > count) {
        const extraRow = rows[count] as RawTransactionRow;
        result.nextTimeSequenceId = String(extraRow.transaction_time);
    }

    if (req.withCount === true) {
        const countRows = await driver.query<{ c: number | string }>(
            `SELECT COUNT(*) AS "c" FROM "transaction" t WHERE ${where}`,
            [...params]
        );
        result.totalCount = Number(countRows[0]?.c ?? 0);
    }

    return result;
}

/**
 * Queries all non-deleted main-leg / normal transactions belonging to `(year, month)` in each
 * row's own `timezone_utc_offset` (minutes). Returns `{ items, totalCount }` without cursor.
 */
export async function queryTransactionsByMonth(
    driver: SqliteDriver,
    req: QueryTransactionsByMonthRequest,
    options?: TransactionQueryOptions
): Promise<QueryTransactionsByMonthResult> {
    const year = Number(req.year);
    const month = Number(req.month);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        throw new RangeError(`Invalid year/month for queryTransactionsByMonth: ${req.year}/${req.month}`);
    }

    const { where, params } = await buildBaseWhere(driver, req);
    const localExpr = '(t."transaction_time" / 1000 + COALESCE(t."timezone_utc_offset", 0) * 60)';
    const monthWhere = `${where}
        AND CAST(strftime('%Y', ${localExpr}, 'unixepoch') AS INTEGER) = ?
        AND CAST(strftime('%m', ${localExpr}, 'unixepoch') AS INTEGER) = ?`;

    const rows = await driver.query<RawTransactionRow>(
        `${SELECT_FROM_TRANSACTION_T_SQL}
         WHERE ${monthWhere}
         ORDER BY t."transaction_time" DESC, t."transaction_id" DESC`,
        [...params, year, month]
    );

    const items = await toTransactionInfoVOs(rows, { db: driver, resolvePictures: options?.resolvePictures });
    return { items, totalCount: items.length };
}

/**
 * Fetches a single `TransactionInfoResponse` by ID. If `id` is a DB `type=5` second leg, resolves
 * its main leg via `related_id` and returns the main leg's VO (with main leg `id`). Returns `null`
 * when the row (or resolved main leg) does not exist or is soft-deleted.
 */
export async function getTransactionVODetail(
    driver: SqliteDriver,
    id: string,
    options?: TransactionQueryOptions
): Promise<TransactionInfoResponse | null> {
    const normalizedId = String(id ?? '').trim();
    if (!DECIMAL_ID_RE.test(normalizedId)) {
        return null;
    }

    let rows = await driver.query<RawTransactionRow>(
        `${SELECT_FROM_TRANSACTION_T_SQL} WHERE t."transaction_id" = ? AND t."deleted" = 0`,
        [normalizedId]
    );
    let row = rows[0];
    if (!row) {
        return null;
    }

    if (Number(row.type) === 5) {
        const rawRelated = row.related_id;
        if (rawRelated === null || rawRelated === undefined || String(rawRelated) === '' || String(rawRelated) === '0') {
            return null;
        }
        rows = await driver.query<RawTransactionRow>(
            `${SELECT_FROM_TRANSACTION_T_SQL} WHERE t."transaction_id" = ? AND t."deleted" = 0`,
            [String(rawRelated)]
        );
        row = rows[0];
        if (!row) {
            return null;
        }
    }

    if (Number(row.type) === 5) {
        return null;
    }

    const items = await toTransactionInfoVOs([row], { db: driver, resolvePictures: options?.resolvePictures });
    return items[0] ?? null;
}


export interface QueryAllTransactionsLocalRequest {
    type?: number | string;
    startTime?: number | string;
    endTime?: number | string;
    tagFilter?: string;
    keyword?: string;
    matchMode?: number;
    withPictures?: boolean;
}

/**
 * Local `getAllTransactions` query: non-deleted main legs (`type IN (1,2,3,4)`), exact
 * string IDs via CAST, time bounds in seconds (`endTime*1000+999` inclusive), upstream
 * `transactionFilter` semantics for tagFilter (0-3 / none) and comment-only keyword.
 */
export async function queryAllTransactionsLocal(
    driver: SqliteDriver,
    req?: QueryAllTransactionsLocalRequest,
    options?: { resolvePictures?: (transactionId: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined> }
): Promise<TransactionInfoResponse[]> {
    const toPosSec = (v: number | string | undefined): number => {
        const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
        return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    const startSec = toPosSec(req?.startTime);
    const endSec = toPosSec(req?.endTime);
    const minTimeMs = startSec > 0 ? startSec * 1000 : 0;
    const maxTimeMs = endSec > 0 ? endSec * 1000 + 999 : 0;

    const base = await buildBaseWhere(driver, {
        maxTime: maxTimeMs,
        minTime: minTimeMs,
        type: req?.type
    });

    const tagWindow: { minTimeMs?: number; maxTimeMs?: number } = {};
    if (startSec > 0) {
        tagWindow.minTimeMs = minTimeMs;
    }
    if (endSec > 0) {
        tagWindow.maxTimeMs = maxTimeMs;
    }
    const extra = combineFilterConditions(
        buildTagFilterCondition(req?.tagFilter, tagWindow, 't'),
        buildKeywordCondition(req?.keyword, req?.matchMode, 't')
    );

    const whereSql = extra.sql ? `${base.where} AND ${extra.sql}` : base.where;
    const params: SqlValue[] = [...base.params, ...extra.params];
    const rows = await driver.query<RawTransactionRow>(
        `${SELECT_FROM_TRANSACTION_T_SQL}
         WHERE ${whereSql}
         ORDER BY t."transaction_time" DESC, t."transaction_id" DESC`,
        params
    );

    return toTransactionInfoVOs(rows, {
        db: driver,
        resolvePictures: req?.withPictures ? options?.resolvePictures : undefined
    });
}
