/**
 * Local `transaction_time` generation within a Unix-second window (A05, task line 418, plan §7.5).
 *
 * Background:
 * - DB `transaction_time` is `unixSeconds * 1000 + sequence` (ms-scale integer, `< 2^53`).
 * - `outbox.payload.time` MUST stay the original Unix **seconds** (`Math.floor(t / 1000) === timeSec`).
 *   Therefore every timestamp returned here is guaranteed to lie inside `[s*1000, s*1000 + 999]`
 *   and NEVER spills into the next second.
 *
 * Exact deterministic slot rule:
 * - Query `maxExisting = COALESCE(MAX(transaction_time), 0)` over non-deleted rows in
 *   `[s*1000, (s+1)*1000)`.
 * - Preferred single-leg base is `max(s*1000, maxExisting + 1)` restricted to sequence `0..998`
 *   (so `base ∈ [s*1000, s*1000 + 998]`).
 * - If `maxExisting >= s*1000 + 998` (i.e. `maxExisting + 1 > s*1000 + 998`, slots `+998`/`+999`
 *   already reached), base falls back to `s*1000`. Because local PK is `transaction_id` (no
 *   `UNIQUE` constraint on `transaction_time`), same-slot reuse in that extreme case is allowed;
 *   UI ordering breaks ties with `transaction_id`.
 * - For `computeLocalTransactionTime`, `isTransferSecondLegOffset` (default `0`, must be an
 *   integer if supplied) is added to `base` and the final result is clamped into
 *   `[s*1000, s*1000 + 999]`. With default offset `0`, the result equals `base` (priority:
 *   strictly increasing over existing max whenever below `s*1000 + 998`).
 */

import { quoteIdentifier } from '../db/codec.ts';
import type { SqliteTx } from '../db/driver.ts';
import type { QueryRunner } from './balance.ts';

export type { QueryRunner } from './balance.ts';

const Q_TRANSACTION = quoteIdentifier('transaction');
const Q_TX_TIME = quoteIdentifier('transaction_time');
const Q_DELETED = quoteIdentifier('deleted');

/** SQL querying max existing `transaction_time` inside `[startMs, endMs)` for `deleted = 0` rows. */
export const maxLocalTransactionTimeSql: string =
    `SELECT COALESCE(MAX(${Q_TX_TIME}), 0) AS max_t FROM ${Q_TRANSACTION} ` +
    `WHERE ${Q_DELETED} = 0 AND ${Q_TX_TIME} >= ? AND ${Q_TX_TIME} < ?`;

interface MaxTimeRow {
    max_t: number | string | bigint | null;
}

interface SecondWindowMax {
    startMs: number;
    maxExisting: number;
}

function assertValidTimeSec(timeSec: number): void {
    if (!Number.isInteger(timeSec) || timeSec <= 0 || timeSec >= 1e11) {
        throw new RangeError(
            `timeSec must be an integer Unix time in seconds with 0 < timeSec < 1e11 (milliseconds are rejected); got ${String(timeSec)}`
        );
    }
}

async function querySecondWindowMax(q: SqliteTx | QueryRunner, timeSec: number): Promise<SecondWindowMax> {
    assertValidTimeSec(timeSec);
    const startMsBig = BigInt(timeSec) * 1000n;
    const endMsBig = (BigInt(timeSec) + 1n) * 1000n;
    // timeSec < 1e11 => bounds < 1e14 << Number.MAX_SAFE_INTEGER (~9.007e15), so Number() is exact.
    const rows = await q.query<MaxTimeRow>(maxLocalTransactionTimeSql, [Number(startMsBig), Number(endMsBig)]);
    const first = rows[0];
    const maxExisting = first && first.max_t !== null && first.max_t !== undefined ? Number(first.max_t) : 0;
    return { startMs: Number(startMsBig), maxExisting };
}

/** Returns base single-leg ms within `[startMs, startMs + 998]` (see module doc). */
function pickSingleLegBase(startMs: number, maxExisting: number): number {
    if (maxExisting + 1 > startMs + 998) {
        return startMs;
    }
    return Math.max(startMs, maxExisting + 1);
}

/**
 * Computes a local `transaction_time` (milliseconds) inside `[timeSec*1000, timeSec*1000 + 999]`.
 *
 * - Validates `timeSec` is an integer `0 < timeSec < 1e11`; throws `RangeError` otherwise
 *   (including millisecond values like `1700000000000`, `0`, negatives, and non-integers).
 * - Preferred value is `max(s*1000, maxExisting + 1)` when `maxExisting + 1 <= s*1000 + 998`,
 *   otherwise falls back to `s*1000`.
 * - Applies `isTransferSecondLegOffset` (default `0`; throws `RangeError` if non-integer) and
 *   clamps the result to `[s*1000, s*1000 + 999]`.
 * - Accepts `SqliteDriver`, `SqliteTx`, or any `QueryRunner`. Read-only (caller inserts the row).
 */
export async function computeLocalTransactionTime(
    tx: SqliteTx | QueryRunner,
    timeSec: number,
    isTransferSecondLegOffset?: number
): Promise<number> {
    const offset = isTransferSecondLegOffset ?? 0;
    if (!Number.isInteger(offset)) {
        throw new RangeError(`isTransferSecondLegOffset must be an integer; got ${String(offset)}`);
    }
    const { startMs, maxExisting } = await querySecondWindowMax(tx, timeSec);
    const endMs = startMs + 999;
    const base = pickSingleLegBase(startMs, maxExisting);
    return Math.min(Math.max(base + offset, startMs), endMs);
}

/** Alias of `computeLocalTransactionTime` (identical signature and behavior). */
export const nextLocalTransactionTime = computeLocalTransactionTime;

/**
 * Computes `(mainTime, secondLegTime)` for a transfer pair inside ONE Unix second `timeSec`.
 *
 * - Queries max existing `transaction_time` once (`deleted = 0`, `[s*1000, (s+1)*1000)`).
 * - `mainTime` = preferred single-leg base in `[s*1000, s*1000 + 998]` (`max(s*1000, maxExisting + 1)`
 *   if `maxExisting < s*1000 + 998`, else fallback `s*1000`).
 * - `secondLegTime = Math.min(mainTime + 1, s*1000 + 999)`. Because `mainTime <= s*1000 + 998`,
 *   `secondLegTime` always equals `mainTime + 1` (diff `1`) and stays in the SAME second
 *   (`Math.floor(secondLegTime / 1000) === timeSec`, never crossing into `s + 1`).
 * - Consecutive calls that insert both returned timestamps before the next call produce
 *   non-overlapping, strictly increasing pairs (each new main > previous second leg) whenever
 *   the window still has slots below `s*1000 + 998`.
 * - Throws `RangeError` if `timeSec` is not a valid Unix-seconds integer (e.g. milliseconds).
 */
export async function nextMainAndSecondLegTime(
    tx: SqliteTx | QueryRunner,
    timeSec: number
): Promise<{ mainTime: number; secondLegTime: number }> {
    const { startMs, maxExisting } = await querySecondWindowMax(tx, timeSec);
    const mainTime = pickSingleLegBase(startMs, maxExisting);
    const secondLegTime = Math.min(mainTime + 1, startMs + 999);
    return { mainTime, secondLegTime };
}
