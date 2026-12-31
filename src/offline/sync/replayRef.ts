/**
 * Unified `isPendingRef` predicate (A16, plan §8.3 D11 / task §A16).
 *
 * Single predicate shared by three places in PULL changes:
 * 1. Skip condition ① (`row.origin` in `'replay'|'hold'` and `isPendingRef(row.replayRef)`).
 * 2. Skip condition ② (row already in `deferred_replay` and `isPendingRef(d.replay_ref)`).
 * 3. Deferred re-apply filter (only `!isPendingRef(d.replay_ref)` deferred rows are re-applied).
 *
 * Rules:
 * - Non-string or unparseable `ref` (`parseReplayRef(ref) === null`): `console.warn` + `false`.
 * - `parsed.dev !== deviceId` (other device's ref, e.g. after re-login on a different device): `false`,
 *   never queries/uses local `outbox` rows of another device.
 * - No local `outbox` row with `seq = parsed.seq`: `false`.
 * - `hold:` prefix (`parsed.hold === true`): `row.status === 'pending' || row.status === 'pushed'`.
 *   Once the hold check concludes (`acked` after binding, or `failed` after being returned as failed)
 *   the row is released immediately so real independent candidate transactions can land.
 * - Normal `<deviceId>:<seq>` prefix: `row.status !== 'acked' && row.status !== 'abandoned'`.
 *   Anti-deadlock refinement over literal `status !== 'acked'`: local `abandoned` is a TERMINAL
 *   abandonment state (D23 user retry with a new `seq` / abandon of a failed draft, or epoch
 *   quarantine) and will never produce a matching ack/re-key for this old `seq`. Treating `abandoned`
 *   as pending would block a deferred row forever; new retries carry a new `seq` and new `replayRef`.
 */

import type { SqliteDriver, SqliteTx } from '../db/driver.ts';
import { parseReplayRef } from '../protocol/codec.ts';

/**
 * Creates a synchronous in-memory `isPendingRef(ref)` closure over a pre-fetched
 * `seq -> { status }` map (e.g. from `prefetchOutboxStatuses`).
 *
 * Safe to call inside a SQLite write transaction (zero async / zero I/O, consistent snapshot).
 */
export function createIsPendingRefFromMap(
    outboxBySeq: Map<number, { status: string }>,
    deviceId: string
): (ref: string) => boolean {
    return (ref: string): boolean => {
        if (typeof ref !== 'string') {
            console.warn('[offline/sync] isPendingRef: non-string replayRef, treating as not pending:', ref);
            return false;
        }
        const parsed = parseReplayRef(ref);
        if (!parsed) {
            console.warn('[offline/sync] isPendingRef: invalid replayRef format, treating as not pending:', ref);
            return false;
        }
        if (parsed.dev !== deviceId) {
            return false;
        }
        const row = outboxBySeq.get(parsed.seq);
        if (!row) {
            return false;
        }
        if (parsed.hold) {
            return row.status === 'pending' || row.status === 'pushed';
        }
        // `abandoned` is terminal abandonment (D23 retry/abandon or epoch quarantine) and must NOT
        // block deferred merge forever; `pending` / `pushed` / `failed` are still awaiting handling.
        return row.status !== 'acked' && row.status !== 'abandoned';
    };
}

interface OutboxSeqStatusRecord {
    seq: number | string;
    status: string;
}

/**
 * Batch-prefetches `outbox` statuses in ONE `WHERE "seq" IN (?, ...)` query to avoid N+1 queries
 * before running a merge (then pass the returned Map to `createIsPendingRefFromMap`).
 *
 * - Deduplicates and filters `seqs` to safe integers; returns an empty Map WITHOUT querying when
 *   the resulting set is empty (never emits `IN ()`).
 * - Keys of the returned Map are always JS `number`s (`Number(r.seq)`), matching `parseReplayRef(ref).seq`
 *   even if a driver returns SQLite INTEGER cells as strings.
 */
export async function prefetchOutboxStatuses(
    driver: SqliteDriver | SqliteTx,
    seqs: number[]
): Promise<Map<number, { status: string }>> {
    const uniqueSeqs = Array.from(
        new Set(seqs.filter((s) => typeof s === 'number' && Number.isSafeInteger(s)))
    );

    const outboxBySeq = new Map<number, { status: string }>();
    if (uniqueSeqs.length === 0) {
        return outboxBySeq;
    }

    const placeholders = uniqueSeqs.map(() => '?').join(', ');
    const rows = await driver.query<OutboxSeqStatusRecord>(
        `SELECT "seq", "status" FROM "outbox" WHERE "seq" IN (${placeholders})`,
        uniqueSeqs
    );
    for (const r of rows) {
        outboxBySeq.set(Number(r.seq), { status: String(r.status) });
    }
    return outboxBySeq;
}

/**
 * Async single-ref wrapper around `isPendingRef`.
 *
 * Validates `ref` format and `dev === deviceId` BEFORE touching SQLite (returns `false` immediately
 * without any query for malformed or other-device refs). Works with either a `SqliteDriver` or a
 * `SqliteTx` handle. Batch callers should prefer `prefetchOutboxStatuses` + `createIsPendingRefFromMap`.
 */
export async function isPendingRef(
    driver: SqliteDriver | SqliteTx,
    ref: string,
    deviceId: string
): Promise<boolean> {
    if (typeof ref !== 'string') {
        console.warn('[offline/sync] isPendingRef: non-string replayRef, treating as not pending:', ref);
        return false;
    }
    const parsed = parseReplayRef(ref);
    if (!parsed) {
        console.warn('[offline/sync] isPendingRef: invalid replayRef format, treating as not pending:', ref);
        return false;
    }
    if (parsed.dev !== deviceId) {
        return false;
    }

    const rows = await driver.query<{ status: string }>(
        'SELECT "status" FROM "outbox" WHERE "seq" = ?',
        [parsed.seq]
    );
    const outboxBySeq = new Map<number, { status: string }>();
    const first = rows[0];
    if (first) {
        outboxBySeq.set(parsed.seq, { status: String(first.status) });
    }
    return createIsPendingRefFromMap(outboxBySeq, deviceId)(ref);
}
