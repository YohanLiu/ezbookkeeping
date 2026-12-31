/**
 * Local `AccountInfoResponse` VO assembly (A11, plan §6.4 / §7.4 / D5).
 *
 * - Reads non-deleted `account` rows (`deleted = 0`); `visibleOnly` also excludes `hidden = 1`.
 * - Nests sub-accounts under `subAccounts` by `parent_account_id` and sorts every level by
 *   `display_order` ascending then `account_id` ascending (matching upstream `accounts/list.json`).
 * - Every account's VO `balance` is the local transaction Σ from `computeAllLocalBalances`
 *   (`String` decimal string), NEVER the SQLite `account.balance` server reference column,
 *   which is never modified here.
 * - Credit card `creditCardStatementDate` / `creditCardLimit` and `lastReconciledTime` come from
 *   the `extend` BLOB JSON when present, matching `pkg/models/account.go` `ToAccountInfoResponse`.
 */

import type { AccountInfoResponse } from '@/models/account.ts';
import { quoteIdentifier } from '../db/codec.ts';
import { computeAllLocalBalances } from './balance.ts';
import type { QueryRunner } from './balance.ts';

export interface ListAccountVOsOptions {
    visibleOnly?: boolean;
}

interface RawAccountRow {
    account_id: unknown;
    parent_account_id: unknown;
    name: unknown;
    category: unknown;
    type: unknown;
    icon: unknown;
    icon_type: unknown;
    color: unknown;
    currency: unknown;
    comment: unknown;
    display_order: unknown;
    hidden: unknown;
    extend: unknown;
}

interface AccountExtendData {
    lastReconciledTime?: unknown;
    creditCardStatementDate?: unknown;
    creditCardLimit?: unknown;
}

const CREDIT_CARD_CATEGORY = 3;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

// Matches `assetAccountCategory` / `liabilityAccountCategory` in `pkg/models/account.go`.
const ASSET_CATEGORIES = new Set([1, 2, 4, 6, 7, 8, 9]);
const LIABILITY_CATEGORIES = new Set([3, 5]);

const ACCOUNT_SELECT_COLUMNS = [
    'CAST("account_id" AS TEXT) AS "account_id"',
    'CAST("parent_account_id" AS TEXT) AS "parent_account_id"',
    '"name"',
    '"category"',
    '"type"',
    '"icon"',
    '"icon_type"',
    '"color"',
    '"currency"',
    '"comment"',
    '"display_order"',
    '"hidden"',
    '"extend"'
].join(', ');

function toDecimalString(value: unknown, fallback = '0'): string {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    return String(value);
}

function toText(value: unknown): string {
    if (value === null || value === undefined) {
        return '';
    }
    if (value instanceof Uint8Array) {
        return UTF8_DECODER.decode(value);
    }
    return String(value);
}

function toBool(value: unknown): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
        return Number(value) !== 0;
    }
    return value === '1' || value === 'true';
}

function toSafeNumber(value: unknown, fallback = 0): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function parseExtend(raw: unknown): AccountExtendData | undefined {
    if (raw === null || raw === undefined) {
        return undefined;
    }
    const text = toText(raw).trim();
    if (!text) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(text);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as AccountExtendData;
        }
    } catch {
        // Ignore malformed extend payloads and fall back to defaults.
    }
    return undefined;
}

function toAccountVO(row: RawAccountRow, balance: string): AccountInfoResponse {
    const parentId = toDecimalString(row.parent_account_id);
    const category = toSafeNumber(row.category);
    const extend = parseExtend(row.extend);

    const vo: AccountInfoResponse = {
        id: toDecimalString(row.account_id),
        name: toText(row.name),
        parentId,
        category,
        type: toSafeNumber(row.type),
        icon: toText(row.icon),
        iconType: toSafeNumber(row.icon_type),
        color: toText(row.color),
        currency: toText(row.currency),
        balance,
        comment: toText(row.comment),
        displayOrder: toSafeNumber(row.display_order),
        isAsset: ASSET_CATEGORIES.has(category),
        isLiability: LIABILITY_CATEGORIES.has(category),
        hidden: toBool(row.hidden)
    };

    if (extend && extend.lastReconciledTime !== undefined && extend.lastReconciledTime !== null) {
        (vo as { lastReconciledTime?: number }).lastReconciledTime = toSafeNumber(extend.lastReconciledTime);
    }

    if (parentId === '0' && category === CREDIT_CARD_CATEGORY) {
        const statementDate = extend?.creditCardStatementDate;
        (vo as { creditCardStatementDate?: number }).creditCardStatementDate =
            statementDate === undefined || statementDate === null ? 0 : toSafeNumber(statementDate);
        const limit = extend?.creditCardLimit;
        (vo as { creditCardLimit?: string }).creditCardLimit =
            limit === undefined || limit === null || limit === '' ? '0' : String(limit);
    }

    return vo;
}

async function queryAccountRows(
    driver: QueryRunner,
    whereSql: string,
    params: (string | number)[] = [],
    visibleOnly = false
): Promise<RawAccountRow[]> {
    const conditions = ['"deleted" = 0'];
    if (whereSql) {
        conditions.push(whereSql);
    }
    if (visibleOnly) {
        conditions.push('"hidden" = 0');
    }
    const sql =
        `SELECT ${ACCOUNT_SELECT_COLUMNS} FROM ${quoteIdentifier('account')} ` +
        `WHERE ${conditions.join(' AND ')} ` +
        'ORDER BY "display_order" ASC, "account_id" ASC';
    return driver.query<RawAccountRow>(sql, params);
}

function buildAccountTree(
    rows: readonly RawAccountRow[],
    localBalances: ReadonlyMap<string, string>
): AccountInfoResponse[] {
    const voById = new Map<string, AccountInfoResponse>();

    for (const row of rows) {
        const id = toDecimalString(row.account_id);
        const localBalance = localBalances.get(id) ?? '0';
        voById.set(id, toAccountVO(row, String(localBalance)));
    }

    const subMap = new Map<string, AccountInfoResponse[]>();
    for (const row of rows) {
        const parentId = toDecimalString(row.parent_account_id);
        const id = toDecimalString(row.account_id);
        if (parentId !== '0' && BigInt(parentId) > 0n && parentId !== id && voById.has(parentId)) {
            let bucket = subMap.get(parentId);
            if (!bucket) {
                bucket = [];
                subMap.set(parentId, bucket);
            }
            bucket.push(voById.get(id) as AccountInfoResponse);
        }
    }

    const attachSubs = (vo: AccountInfoResponse, seen: Set<string>): AccountInfoResponse => {
        const subs = subMap.get(vo.id);
        if (subs && subs.length > 0) {
            (vo as { subAccounts?: AccountInfoResponse[] }).subAccounts = subs
                .filter((sub) => !seen.has(sub.id))
                .map((sub) => attachSubs(sub, new Set([...seen, sub.id])));
        }
        return vo;
    };

    const roots: AccountInfoResponse[] = [];
    for (const row of rows) {
        if (toDecimalString(row.parent_account_id) === '0') {
            const vo = voById.get(toDecimalString(row.account_id)) as AccountInfoResponse;
            roots.push(attachSubs(vo, new Set([vo.id])));
        }
    }
    return roots;
}

/**
 * Lists non-deleted account VOs with nested `subAccounts` and local Σ `balance`.
 * Pass `{ visibleOnly: true }` to exclude `hidden = 1` accounts (top-level and sub-accounts).
 */
export async function listAccountVOs(
    driver: QueryRunner,
    opts?: ListAccountVOsOptions
): Promise<AccountInfoResponse[]> {
    const visibleOnly = opts?.visibleOnly === true;
    const rows = await queryAccountRows(driver, '', [], visibleOnly);
    const localBalances = await computeAllLocalBalances(driver);
    return buildAccountTree(rows, localBalances);
}

/**
 * Returns a single non-deleted account VO (with its `subAccounts` and local Σ `balance`).
 * Throws an `Error` if the account does not exist or is soft-deleted.
 */
export async function getAccountVOById(driver: QueryRunner, id: string): Promise<AccountInfoResponse> {
    const rows = await queryAccountRows(
        driver,
        '("account_id" = ? OR "parent_account_id" = ?)',
        [id, id],
        false
    );
    const targetRow = rows.find((row) => toDecimalString(row.account_id) === String(id));
    if (!targetRow) {
        throw new Error(`Account not found: ${id}`);
    }

    const localBalances = await computeAllLocalBalances(driver);
    const localBalance = localBalances.get(toDecimalString(targetRow.account_id)) ?? '0';
    const vo = toAccountVO(targetRow, String(localBalance));
    const children = rows
        .filter((row) => toDecimalString(row.parent_account_id) === vo.id && toDecimalString(row.account_id) !== vo.id)
        .map((child) => {
            const childId = toDecimalString(child.account_id);
            return toAccountVO(child, String(localBalances.get(childId) ?? '0'));
        });
    if (children.length > 0) {
        (vo as { subAccounts?: AccountInfoResponse[] }).subAccounts = children;
    }
    return vo;
}
