/**
 * Local unreconciled transaction counts (A14, plan §6.5, spec A14).
 *
 * Returns `TransactionUnreconciledCountResponse` (`{ items: [{ accountId, count }] }`) matching
 * `src/stores/overview.ts:433-456` (`data.result.items` -> `transactionUnreconciledCounts`).
 *
 * Upstream口径 (verified):
 * - `pkg/api/transactions.go:563-604` (`TransactionUnreconciledCountsHandler`):
 *   - When `user.use_last_reconciled_time` is false, upstream returns error code
 *     `ErrLastReconciledTimeIsNotEnabled`, which `overview.ts:460-464` catches and turns into
 *     `transactionUnreconciledCounts = []`. Locally we NEVER throw and directly resolve
 *     `{ items: [] }` (also `{ items: [] }` when no `user` row exists yet) — plan §6.5 allows
 *     returning 0/empty without error cards.
 *   - Candidate accounts: `account.deleted = 0`, skipping `hidden = 1` and `type = 2`
 *     (`ACCOUNT_TYPE_MULTI_SUB_ACCOUNTS`). When `req.accountIds` is non-empty, only those
 *     account IDs are counted; when empty, all eligible accounts are included.
 *   - Per-account `lastReconciledTime` comes from `account.extend` BLOB JSON field
 *     `lastReconciledTime` (`pkg/models/account.go:100`, decoded as in `repo/accountVo.ts`).
 *     If `> 0` its value is used; otherwise `0` (matching `transactions.go:594-598`).
 * - `pkg/services/transactions.go:2495-2524` (`GetUnreconciledTransactionCounts`):
 *   `WHERE uid=? AND deleted=0 AND (account_id=? AND transaction_time > maxTxTime(lastRec)) ...`
 *   `GROUP BY account_id HAVING SUM(1) > 0 ORDER BY account_id ASC`, where
 *   `GetMaxTransactionTimeFromUnixTime(s) = s*1000 + 999` (`utils/datetimes.go:524-526`).
 *   No `type` filter is applied by upstream — each row is counted once under its own
 *   `account_id` (for a transfer pair each leg belongs to a different account). Accounts
 *   with 0 matching rows are omitted from `items`, and `items` is sorted by `account_id` ASC.
 *   `accountId` is a decimal string (`json:"accountId,string"`) and `count` is a JS number.
 */

import type {
    TransactionUnreconciledCountItem,
    TransactionUnreconciledCountRequest,
    TransactionUnreconciledCountResponse
} from '@/models/transaction.ts';
import type { SqlValue } from '../db/driver.ts';
import type { QueryRunner } from './balance.ts';

const ACCOUNT_TYPE_MULTI_SUB_ACCOUNTS = 2;

interface RawAccountRow {
    account_id: string | number | bigint;
    extend: string | Uint8Array | null;
}

interface RawCountRow {
    account_id: string | number | bigint;
    count: number | string | bigint;
}

function extendToText(raw: string | Uint8Array | null): string {
    if (raw === null || raw === undefined) {
        return '';
    }
    if (typeof raw === 'string') {
        return raw;
    }
    return new TextDecoder().decode(raw);
}

/** Reads positive `lastReconciledTime` (unix seconds) from account `extend` JSON, else `0`. */
function readLastReconciledTime(rawExtend: string | Uint8Array | null): number {
    const text = extendToText(rawExtend).trim();
    if (!text) {
        return 0;
    }
    try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const value = (parsed as { lastReconciledTime?: unknown }).lastReconciledTime;
            if (value !== undefined && value !== null) {
                const n = Number(value);
                if (Number.isFinite(n) && n > 0) {
                    return n;
                }
            }
        }
    } catch {
        // Ignore malformed extend JSON -> treat as never reconciled (lastReconciledTime = 0).
    }
    return 0;
}

/**
 * Computes unreconciled transaction counts per account. NEVER throws
 * `UserLastReconciledTimeNotEnabled` or any other error for missing/unenabled reconciliation
 * settings — returns `{ items: [] }` instead.
 */
export async function aggregateUnreconciledCounts(
    driver: QueryRunner,
    req: TransactionUnreconciledCountRequest
): Promise<TransactionUnreconciledCountResponse> {
    const enabledRows = await driver.query<{ use_last_reconciled_time: number | string }>(
        `SELECT "use_last_reconciled_time" FROM "user" WHERE "use_last_reconciled_time" = 1 LIMIT 1`
    );
    if (enabledRows.length === 0) {
        return { items: [] };
    }

    const accountRows = await driver.query<RawAccountRow>(
        `SELECT CAST("account_id" AS TEXT) AS "account_id", "extend" FROM "account" ` +
        `WHERE "deleted" = 0 AND "hidden" = 0 AND "type" <> ${ACCOUNT_TYPE_MULTI_SUB_ACCOUNTS} ` +
        `ORDER BY "account_id" ASC`
    );

    const selectedIds = new Set(
        (Array.isArray(req?.accountIds) ? req.accountIds : []).map((id) => String(id).trim()).filter(Boolean)
    );

    const conditions: string[] = [];
    const params: SqlValue[] = [];

    for (const acc of accountRows) {
        const accountId = String(acc.account_id);
        if (selectedIds.size > 0 && !selectedIds.has(accountId)) {
            continue;
        }
        const lastReconciledSec = readLastReconciledTime(acc.extend);
        const maxReconciledTxTime = lastReconciledSec > 0
            ? Math.floor(lastReconciledSec) * 1000 + 999
            : 999; // GetMaxTransactionTimeFromUnixTime(0) === 999
        conditions.push(`("account_id" = ? AND "transaction_time" > ?)`);
        params.push(accountId, maxReconciledTxTime);
    }

    if (conditions.length === 0) {
        return { items: [] };
    }

    const countRows = await driver.query<RawCountRow>(
        `SELECT CAST("account_id" AS TEXT) AS "account_id", COUNT(*) AS "count" ` +
        `FROM "transaction" ` +
        `WHERE "deleted" = 0 AND (${conditions.join(' OR ')}) ` +
        `GROUP BY "account_id" HAVING COUNT(*) > 0 ORDER BY "account_id" ASC`,
        params
    );

    const items: TransactionUnreconciledCountItem[] = countRows.map((row) => ({
        accountId: String(row.account_id),
        count: Number(row.count)
    }));

    return { items };
}
