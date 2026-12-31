/**
 * Negative temporary ID allocation and UUID generation for offline writes (A06, task line 433, plan §7.3).
 *
 * Rules:
 * - `table` MUST be one of the 10 mirror tables (`isMirrorTable`) and `pkCol` MUST equal
 *   `getTableSpec(table).pkCol`. Anything else throws BEFORE running SQL, so untrusted
 *   identifiers are never interpolated into SQL.
 * - IDs are computed by SQLite 64-bit arithmetic (`COALESCE(MIN(pk), 0) - 1` over negative rows)
 *   and returned via `CAST(... AS TEXT)`. They NEVER pass through JS `Number`, so values beyond
 *   ±2^53 keep exact decimal string precision.
 * - `nextNegativeId` reflects currently inserted rows: deleting a middle row and re-querying
 *   still yields `currentMin - 1` (never collides with an existing PK).
 * - When allocating N IDs for rows NOT yet inserted (e.g. N tag_index rows in one transaction),
 *   use `nextNegativeIds` (queries `MIN - 1` once, then decrements via `BigInt`) so every row
 *   gets a distinct negative ID without N round-trips.
 */

import { getTableSpec, isMirrorTable } from '../db/columns.ts';
import type { SqliteTx } from '../db/driver.ts';

const NEGATIVE_INTEGER_RE = /^-\d+$/;
const DECIMAL_INTEGER_RE = /^-?\d+$/;

function assertWhitelistedMirrorPk(table: string, pkCol: string): void {
    if (typeof table !== 'string' || !isMirrorTable(table)) {
        throw new Error(`nextNegativeId: table ${JSON.stringify(table)} is not a whitelisted mirror table`);
    }
    const spec = getTableSpec(table);
    if (typeof pkCol !== 'string' || pkCol !== spec.pkCol) {
        throw new Error(
            `nextNegativeId: pkCol ${JSON.stringify(pkCol)} does not match primary key "${spec.pkCol}" of mirror table "${table}"`
        );
    }
}

/**
 * Allocates the next negative temporary PK for `table` inside `tx`:
 * `SELECT CAST(COALESCE(MIN(pkCol), 0) - 1 AS TEXT) AS next_id FROM table WHERE pkCol < 0`.
 *
 * Returns a decimal string like `"-1"`, `"-2"`, ... Pure string arithmetic only (never `Number`).
 * Throws if `table`/`pkCol` are not the whitelisted mirror table + its exact PK column.
 */
export async function nextNegativeId(tx: SqliteTx, table: string, pkCol: string): Promise<string> {
    assertWhitelistedMirrorPk(table, pkCol);
    const qTable = `"${table}"`;
    const qPk = `"${pkCol}"`;
    const sql =
        `SELECT CAST(COALESCE(MIN(${qPk}), 0) - 1 AS TEXT) AS "next_id" ` +
        `FROM ${qTable} WHERE ${qPk} < 0`;
    const rows = await tx.query<Record<string, unknown>>(sql);
    const raw = rows[0]?.['next_id'];
    const nextId = raw === null || raw === undefined ? '-1' : String(raw);
    if (!NEGATIVE_INTEGER_RE.test(nextId) || BigInt(nextId) >= 0n) {
        throw new Error(`nextNegativeId: unexpected SQLite MIN-1 result ${JSON.stringify(nextId)} for ${table}.${pkCol}`);
    }
    return nextId;
}

/**
 * Pure `BigInt` decrement helper from an integer decimal string base:
 * `nextNegativeIdsFromBase('-1', 3)` -> `['-1', '-2', '-3']`.
 *
 * `count` must be a non-negative integer; `base` must match `/^-?\d+$/`.
 */
export function nextNegativeIdsFromBase(base: string, count: number): string[] {
    if (typeof base !== 'string' || !DECIMAL_INTEGER_RE.test(base)) {
        throw new Error(`nextNegativeIdsFromBase: base must be a decimal integer string, got ${String(base)}`);
    }
    if (!Number.isInteger(count) || count < 0) {
        throw new Error(`nextNegativeIdsFromBase: count must be a non-negative integer, got ${String(count)}`);
    }
    const baseBig = BigInt(base);
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
        out.push((baseBig - BigInt(i)).toString());
    }
    return out;
}

/**
 * Batch allocator: queries `nextNegativeId` ONCE on `tx` (current `MIN - 1`, or `'-1'` when no
 * negative rows exist) and returns `count` consecutive IDs via exact `BigInt` decrement:
 * base `"-1"` with `count = 3` -> `['-1', '-2', '-3']`.
 *
 * Use this instead of calling `nextNegativeId` repeatedly BEFORE inserting, which would return
 * the same `MIN - 1` every time. `count = 0` returns `[]` (table/pk whitelist still validated).
 */
export async function nextNegativeIds(
    tx: SqliteTx,
    table: string,
    pkCol: string,
    count: number
): Promise<string[]> {
    assertWhitelistedMirrorPk(table, pkCol);
    if (!Number.isInteger(count) || count < 0) {
        throw new Error(`nextNegativeIds: count must be a non-negative integer, got ${String(count)}`);
    }
    if (count === 0) {
        return [];
    }
    const base = await nextNegativeId(tx, table, pkCol);
    return nextNegativeIdsFromBase(base, count);
}

/**
 * Generates an RFC 4122 version 4 UUID string.
 *
 * Prefers `globalThis.crypto.randomUUID()`. Falls back to 16 random bytes from
 * `crypto.getRandomValues` (or `Math.random()` as a last resort when neither exists) with
 * version-4 (`0x4_`) and variant (`10xx`) bits forced, formatted as `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.
 */
export function generateUuid(): string {
    const cryptoObj: Crypto | undefined = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
        return cryptoObj.randomUUID();
    }

    const bytes = new Uint8Array(16);
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
        cryptoObj.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }

    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0'));
    return (
        hex.slice(0, 4).join('') +
        '-' +
        hex.slice(4, 6).join('') +
        '-' +
        hex.slice(6, 8).join('') +
        '-' +
        hex.slice(8, 10).join('') +
        '-' +
        hex.slice(10, 16).join('')
    );
}
