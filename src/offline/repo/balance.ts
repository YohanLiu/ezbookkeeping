/**
 * Local account balance Σ (A05, plan §7.4 / D5) and read-only server balance drift check.
 *
 * Exact formula (isomorphic to `pkg/services/transactions.go:145-155,240-250`):
 * - Each row contributes ONLY to its own `account_id` (never double-counted via `related_account_id`).
 * - DB `type = 1` (`MODIFY_BALANCE`): `+ related_account_amount` (delta column, NEVER `amount`).
 * - DB `type = 2` (`INCOME`) or `type = 5` (`TRANSFER_IN`, transfer second leg): `+ amount`
 *   (on a second leg, `amount` is already in the destination account's currency).
 * - DB `type = 3` (`EXPENSE`) or `type = 4` (`TRANSFER_OUT`, transfer main leg): `- amount`.
 * - Unknown `type`: `console.warn` and contribute `0n` (`MODIFY_BALANCE` with NULL
 *   `related_account_amount` also warns and contributes `0n`).
 * - Only `deleted = 0` rows are summed; soft-deleted rows are excluded, while local unsynced
 *   temporary rows (negative `transaction_id`, `deleted = 0`) ARE included.
 * - All arithmetic uses `BigInt` and returns canonical decimal strings (e.g. `"-1000"`).
 *
 * `account.balance` holds the server-synced reference balance and is NEVER written here;
 * `computeBalanceDrift` only reads it for read-only comparison.
 */

import { quoteIdentifier } from '../db/codec.ts';
import type { SqlValue } from '../db/driver.ts';

/** Minimal structural query interface satisfied by both `SqliteDriver` and `SqliteTx`. */
export interface QueryRunner {
    query<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

/** Transaction row columns required for the local Σ formula. */
export interface LocalBalanceRow {
    amount: string | number | bigint;
    related_account_amount: string | number | bigint | null;
    type: number;
}

/** One non-deleted account whose local Σ differs from server `account.balance`. */
export interface BalanceDriftItem {
    accountId: string;
    localSum: string;
    serverBalance: string;
    diff: string;
}

const DB_TYPE_MODIFY_BALANCE = 1;
const DB_TYPE_INCOME = 2;
const DB_TYPE_EXPENSE = 3;
const DB_TYPE_TRANSFER_OUT = 4;
const DB_TYPE_TRANSFER_IN = 5;

const Q_TRANSACTION = quoteIdentifier('transaction');
const Q_ACCOUNT = quoteIdentifier('account');
const Q_ACCOUNT_ID = quoteIdentifier('account_id');
const Q_AMOUNT = quoteIdentifier('amount');
const Q_RELATED_AMOUNT = quoteIdentifier('related_account_amount');
const Q_TYPE = quoteIdentifier('type');
const Q_DELETED = quoteIdentifier('deleted');
const Q_BALANCE = quoteIdentifier('balance');

/** Single-account Σ SQL (`?` binds `accountId` as string). */
export const localBalanceSql: string =
    `SELECT ${Q_AMOUNT}, ${Q_RELATED_AMOUNT}, ${Q_TYPE} ` +
    `FROM ${Q_TRANSACTION} ` +
    `WHERE ${Q_ACCOUNT_ID} = ? AND ${Q_DELETED} = 0`;

/** Non-deleted account IDs as decimal strings (`CAST` avoids JS Number precision loss on IDs). */
const nonDeletedAccountIdsSql: string =
    `SELECT CAST(${Q_ACCOUNT_ID} AS TEXT) AS "account_id" FROM ${Q_ACCOUNT} ` +
    `WHERE ${Q_DELETED} = 0 ORDER BY ${Q_ACCOUNT_ID} ASC`;

/** One-shot multi-account Σ SQL (no N+1 queries); group by `account_id` in JS. */
const allLocalBalancesSql: string =
    `SELECT CAST(${Q_ACCOUNT_ID} AS TEXT) AS "account_id", ${Q_AMOUNT}, ${Q_RELATED_AMOUNT}, ${Q_TYPE} ` +
    `FROM ${Q_TRANSACTION} ` +
    `WHERE ${Q_DELETED} = 0 AND ${Q_ACCOUNT_ID} IN (SELECT ${Q_ACCOUNT_ID} FROM ${Q_ACCOUNT} WHERE ${Q_DELETED} = 0)`;

/** Non-deleted accounts with their server-synced `balance` read as exact text. */
const accountServerBalancesSql: string =
    `SELECT CAST(${Q_ACCOUNT_ID} AS TEXT) AS "account_id", ` +
    `COALESCE(CAST(${Q_BALANCE} AS TEXT), '0') AS "balance" ` +
    `FROM ${Q_ACCOUNT} WHERE ${Q_DELETED} = 0 ORDER BY ${Q_ACCOUNT_ID} ASC`;

function toBigIntAmount(value: string | number | bigint): bigint {
    if (typeof value === 'bigint') {
        return value;
    }
    return BigInt(String(value).trim());
}

/**
 * Pure signed contribution of ONE transaction row to its own account's local Σ (§7.4).
 *
 * - `type = 1` (`MODIFY_BALANCE`): `+relatedAmount` (never `amount`; `null` warns and yields `0n`).
 * - `type = 2` / `type = 5`: `+amount`.
 * - `type = 3` / `type = 4`: `-amount`.
 * - Any other `type`: warns via `console.warn` and returns `0n`.
 */
export function computeRowDelta(
    type: number,
    amount: string | number | bigint,
    relatedAmount: string | number | bigint | null
): bigint {
    switch (type) {
        case DB_TYPE_MODIFY_BALANCE:
            if (relatedAmount === null) {
                console.warn('[offline/balance] MODIFY_BALANCE (type=1) row has null related_account_amount; treating contribution as 0');
                return 0n;
            }
            return toBigIntAmount(relatedAmount);
        case DB_TYPE_INCOME:
        case DB_TYPE_TRANSFER_IN:
            return toBigIntAmount(amount);
        case DB_TYPE_EXPENSE:
        case DB_TYPE_TRANSFER_OUT:
            return -toBigIntAmount(amount);
        default:
            console.warn(`[offline/balance] Unknown transaction type ${String(type)}; ignoring row in local balance sum`);
            return 0n;
    }
}

/**
 * Pure local Σ over pre-filtered rows of ONE account (`deleted = 0` and `account_id` already
 * filtered by caller/SQL). Returns a canonical decimal string via `bigint.toString()`.
 */
export function computeLocalBalanceFromRows(rows: Iterable<LocalBalanceRow>): string {
    let sum = 0n;
    for (const row of rows) {
        sum += computeRowDelta(Number(row.type), row.amount, row.related_account_amount ?? null);
    }
    return sum.toString();
}

/**
 * Computes one account's local Σ from its `deleted = 0` transactions (`account_id` bound as string).
 * Accepts `SqliteDriver`, `SqliteTx`, or any `QueryRunner` (safe to call inside transactions).
 * Never reads or writes `account.balance`.
 */
export async function computeLocalBalance(driver: QueryRunner, accountId: string): Promise<string> {
    const rows = await driver.query<LocalBalanceRow>(localBalanceSql, [accountId]);
    return computeLocalBalanceFromRows(rows);
}

/**
 * Computes local Σ for every non-deleted account (`account.deleted = 0`) in two queries total
 * (no N+1). Accounts with zero matching transactions are present with value `"0"`.
 * Uses `computeLocalBalanceFromRows` per account so single and bulk paths never diverge.
 */
export async function computeAllLocalBalances(driver: QueryRunner): Promise<Map<string, string>> {
    const accountRows = await driver.query<{ account_id: string | number | bigint }>(nonDeletedAccountIdsSql);
    const txRows = await driver.query<LocalBalanceRow & { account_id: string | number | bigint }>(allLocalBalancesSql);

    const grouped = new Map<string, LocalBalanceRow[]>();
    for (const row of txRows) {
        const key = String(row.account_id);
        let bucket = grouped.get(key);
        if (!bucket) {
            bucket = [];
            grouped.set(key, bucket);
        }
        bucket.push(row);
    }

    const result = new Map<string, string>();
    for (const account of accountRows) {
        const accountId = String(account.account_id);
        result.set(accountId, computeLocalBalanceFromRows(grouped.get(accountId) ?? []));
    }
    return result;
}

/** Plain-object (`Record<string, string>`) version of `computeAllLocalBalances`. */
export async function computeAllLocalBalancesMap(driver: QueryRunner): Promise<Record<string, string>> {
    const map = await computeAllLocalBalances(driver);
    const out: Record<string, string> = {};
    for (const [accountId, balance] of map) {
        out[accountId] = balance;
    }
    return out;
}

/**
 * Read-only comparison of local Σ against server-synced `account.balance` for non-deleted
 * accounts (`account.deleted = 0`). Never writes `account.balance`.
 *
 * Comparison uses `BigInt` so representation differences (e.g. `"099"` vs `"99"`, `"-0"` vs `"0"`)
 * never produce false positives. Returns ONLY items with non-zero `diff`
 * (`diff = (BigInt(localSum) - BigInt(serverBalance)).toString()`), sorted by numeric `account_id`.
 */
export async function computeBalanceDrift(
    driver: QueryRunner
): Promise<{ accountId: string; localSum: string; serverBalance: string; diff: string }[]> {
    const localBalances = await computeAllLocalBalances(driver);
    const accountRows = await driver.query<{ account_id: string | number | bigint; balance: string | number | bigint | null }>(
        accountServerBalancesSql
    );

    const drifts: { accountId: string; localSum: string; serverBalance: string; diff: string }[] = [];
    for (const row of accountRows) {
        const accountId = String(row.account_id);
        const localSum = localBalances.get(accountId) ?? '0';
        const serverBig = toBigIntAmount(row.balance ?? 0);
        const diffBig = BigInt(localSum) - serverBig;
        if (diffBig !== 0n) {
            drifts.push({
                accountId,
                localSum,
                serverBalance: serverBig.toString(),
                diff: diffBig.toString()
            });
        }
    }
    return drifts;
}
