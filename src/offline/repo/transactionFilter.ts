/**
 * Shared statistics/all-transactions tag & keyword SQL fragment builders (pure TS).
 *
 * Intentional differences from other implementations (do NOT "fix" them back casually):
 * 1. Coexists with `overviewAmounts.ts`'s `buildTagFilterCondition`, which intentionally
 *    omits the tag subquery time window (legacy zero-timestamp rows) and treats `none` as
 *    no filter (for `getTransactionAmounts` with `noTags=false`). Statistics upstream uses
 *    window + `none` -> `NOT IN` (`noTags=true`), so both stay separate and unit-tested.
 * 2. Malformed `tagFilter` items (not two parts / type not 0-3 / non-integer tagIds): upstream
 *    `ParseTransactionTagFilter` returns HTTP 400; local silently skips (`console.debug`)
 *    so route empty-parameter iteration and pages never crash (shows unfiltered results).
 * 3. Upstream keyword does NOT trim (`"%"+keyword+"%"` directly); local trims first to avoid
 *    a whitespace-only query matching everything (intentional minor difference).
 */

import type { SqlValue } from '../db/driver.ts';

export interface TransactionFilterWindow {
    minTimeMs?: number;
    maxTimeMs?: number;
}

interface FilterFragment {
    sql: string | null;
    params: SqlValue[];
}

function buildTagSubquery(window?: TransactionFilterWindow): { sql: string; params: SqlValue[] } {
    const parts: string[] = [
        '"deleted" = 0',
        '"transaction_id" IS NOT NULL'
    ];
    const params: SqlValue[] = [];
    if (typeof window?.minTimeMs === 'number' && Number.isFinite(window.minTimeMs) && window.minTimeMs > 0) {
        parts.push('"transaction_time" >= ?');
        params.push(window.minTimeMs);
    }
    if (typeof window?.maxTimeMs === 'number' && Number.isFinite(window.maxTimeMs) && window.maxTimeMs > 0) {
        parts.push('"transaction_time" <= ?');
        params.push(window.maxTimeMs);
    }
    return {
        sql: `SELECT "transaction_id" FROM "transaction_tag_index" WHERE ${parts.join(' AND ')}`,
        params
    };
}

export function buildTagFilterCondition(
    tagFilter: string | undefined,
    window?: TransactionFilterWindow,
    alias?: string
): FilterFragment {
    const t = tagFilter?.trim() ?? '';
    if (!t) {
        return { sql: null, params: [] };
    }
    const a = alias && alias.trim() ? alias.trim() : 't';
    const colTx = `${a}."transaction_id"`;
    const colRel = `COALESCE(${a}."related_id", 0)`;

    if (t === 'none') {
        const sub = buildTagSubquery(window);
        return {
            sql: `(${colTx} NOT IN (${sub.sql}) AND ${colRel} NOT IN (${sub.sql}))`,
            params: [...sub.params, ...sub.params]
        };
    }

    const fragments: FilterFragment[] = [];
    for (const rawItem of t.split(';')) {
        const item = rawItem.trim();
        if (!item) {
            continue;
        }
        const pieces = item.split(':');
        if (pieces.length !== 2 || !/^[0-3]$/.test(pieces[0]!.trim())) {
            console.debug('[offline/transactionFilter] skipping malformed tagFilter item:', item);
            continue;
        }
        const type = Number(pieces[0]!.trim());
        const tagIds: string[] = [];
        for (const rawId of pieces[1]!.split(',')) {
            const id = rawId.trim();
            if (/^\d+$/.test(id)) {
                tagIds.push(id);
            }
        }
        if (tagIds.length === 0) {
            console.debug('[offline/transactionFilter] skipping tagFilter item with empty tagIds:', item);
            continue;
        }

        const sub = buildTagSubquery(window);
        const placeholders = tagIds.map(() => '?').join(', ');
        const isAll = type === 1 || type === 3;
        const baseSub = `${sub.sql} AND "tag_id" IN (${placeholders})`;
        const subQuerySql = isAll ? `${baseSub} GROUP BY "transaction_id" HAVING COUNT(DISTINCT "tag_id") >= ?` : baseSub;

        const subParams: SqlValue[] = isAll ? [...sub.params, ...tagIds, tagIds.length] : [...sub.params, ...tagIds];
        const positive = type === 0 || type === 1;
        const sql = positive
            ? `(${colTx} IN (${subQuerySql}) OR ${colRel} IN (${subQuerySql}))`
            : `(${colTx} NOT IN (${subQuerySql}) AND ${colRel} NOT IN (${subQuerySql}))`;
        fragments.push({
            sql,
            params: [...subParams, ...subParams]
        });
    }

    if (fragments.length === 0) {
        return { sql: null, params: [] };
    }
    return {
        sql: fragments.map((f) => f.sql as string).join(' AND '),
        params: fragments.flatMap((f) => f.params)
    };
}

export function buildKeywordCondition(
    keyword: string | undefined,
    matchMode: number | undefined,
    alias?: string
): FilterFragment {
    const kw = (keyword ?? '').trim();
    if (!kw) {
        return { sql: null, params: [] };
    }
    const a = alias && alias.trim() ? alias.trim() : 't';
    const like = `%${kw}%`;
    const sql = Number(matchMode) === 1
        ? `LOWER(${a}."comment") LIKE LOWER(?)`
        : `${a}."comment" LIKE ?`;
    return { sql, params: [like] };
}

export function combineFilterConditions(
    ...conds: Array<{ sql: string | null; params: SqlValue[] }>
): { sql: string; params: SqlValue[] } {
    const nonNull = conds.filter((c) => c && typeof c.sql === 'string' && c.sql.trim() !== '');
    return {
        sql: nonNull.map((c) => `(${c.sql as string})`).join(' AND '),
        params: nonNull.flatMap((c) => c.params)
    };
}
