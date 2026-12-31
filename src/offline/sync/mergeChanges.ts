/**
 * Pure planning of changes-batch merge + `deferred_replay` skip / re-apply (A16, plan §8.3 & §7.3, task §A16).
 *
 * This module performs NO network and NO database I/O. Callers (A19) fetch candidate `ChangeEnvelope`s,
 * read `existingDeferred` from `deferred_replay` (keyed by `rowIdentityKey(table, recordId)`), build an
 * `isPending` predicate (via `createIsPendingRefFromMap` + `prefetchOutboxStatuses`, or a synchronous
 * snapshot of `outbox` statuses inside the same read snapshot), and call `planChangesMerge(input)`.
 *
 * ============================================================================
 * HOW A19 EXECUTES `MergePlan` (read this contract carefully)
 * ============================================================================
 * 1. Fetch required envelopes OUTSIDE the SQLite write transaction:
 *    - A19 already has every new candidate envelope in memory (`candidate.key -> candidate.envelope`).
 *    - Additionally GET every `batchKey` in `plan.requiredDeferredBatchKeys` (these are the OLD historical
 *      `deferred_replay.batch_key` values needed by winning `source === 'deferred'` items that are NOT
 *      already in the candidate cache). Reuse cached candidate envelopes when `batchKey` matches.
 *      Build one lookup `envelopeByKey: Map<string, ChangeEnvelope>` plus pre-indexed
 *      `rowsByKey: Map<string, Map<string, ChangeRow>>` using `indexChangeEnvelopeRows(envelope)`.
 *    - For EVERY `batchKey` appearing in `plan.toWriteRows` (both `source: 'batch'` and `'deferred'`):
 *      the envelope MUST be present in `envelopeByKey` AND
 *      `indexChangeEnvelopeRows(envelope).get(rowIdentityKey(item.table, item.recordId))` MUST exist.
 *      If any required envelope GET fails or the envelope does NOT contain that `(table, recordId)` row:
 *      ABORT the whole changes round — do NOT open the write transaction, do NOT delete any
 *      `deferred_replay` rows, and do NOT advance `last_batch_seq` / `last_changes_key` (§8.3 step 5).
 *      (`item.rowFromBatch` on `source === 'batch'` items is a convenience reference to the same winning
 *      `ChangeRow` inside `candidate.envelope`; resolving uniformly from the fetched envelope via
 *      `indexChangeEnvelopeRows` + `rowIdentityKey` also gives the authoritative `op` and `data`.)
 * 2. Open ONE short SQLite write transaction and apply ONLY `plan.toWriteRows` — NEVER iterate
 *    `plan.winners` or `plan.finalWinners` directly to write mirror tables! (`winners` is an intermediate
 *    batch-only winner map: a non-skipped candidate with `batchSeq = 2` can be in `winners` yet LOSE to an
 *    old deferred pointer with `batch_seq = 10`; only `toWriteRows` has the final deduplicated winner.)
 *    For each `item` of `plan.toWriteRows`, look up the winning `ChangeRow` `row` from the verified
 *    envelope (`indexChangeEnvelopeRows(envelopeByKey.get(item.batchKey)!)
 *      .get(rowIdentityKey(item.table, item.recordId))!`) and:
 *      - `row.op === 'upsert'` (requires `row.data`): upsert full row into mirror table `item.table`, e.g.
 *        `await tx.run(upsertRowSql(item.table), encodeRowDataToParams(item.table, row.data))`
 *        (from `src/offline/db/codec.ts`).
 *      - `row.op === 'delete'`: physically delete by PK, e.g.
 *        `await tx.run(deleteRowByPkSql(item.table), [item.recordId])` (or `deleteRowByPkQuery`).
 * 3. In the SAME transaction, upsert `deferred_replay` for `plan.toSaveDeferred` (which is guaranteed
 *    disjoint from `toWriteRows` keys):
 *      - `INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)`
 *      - `ON CONFLICT("table_name", "record_id") DO UPDATE SET "batch_key" = excluded."batch_key", "batch_seq" = excluded."batch_seq"`
 *        PLUS `"replay_ref" = excluded."replay_ref"` ONLY when `item.preserveReplayRefFromExisting === false`
 *        (condition① new row / new replayRef). When `preserveReplayRefFromExisting === true` (condition②),
 *        keep the original stored `replay_ref` unchanged and update ONLY `batch_key`/`batch_seq`.
 *      - Bind params in either case: `[item.table, item.recordId, item.replayRef, item.batchKey, item.batchSeq]`
 *        (`created_at` has a DEFAULT and `created_at` on conflict stays unchanged).
 * 4. In the SAME transaction, delete fulfilled/cleaned `deferred_replay` rows for ALL keys in
 *    `plan.keysToRemoveFromDeferred` (covers every `toWriteRows` row — both `batch` and `deferred` winners,
 *    whether applied as upsert OR delete — plus the §8.3 step 6 fallback set of directly-written rows):
 *      - For each key `k` in `keysToRemoveFromDeferred`, `parseRowIdentityKey(k)` yields `{ table, recordId }`
 *        → `DELETE FROM "deferred_replay" WHERE "table_name" = ? AND "record_id" = ?`.
 *    (Ordering note: apply `toSaveDeferred` upserts and `keysToRemoveFromDeferred` deletes safely — they
 *    are disjoint by construction so order between them cannot conflict.)
 * 5. Invalidate/recompute local Σ balance cache once, advance `last_batch_seq` to the max numeric
 *    `batchSeq` among processed valid (same-epoch) new batches and `last_changes_key` to that batch's key
 *    (cursor advances EVEN IF `toWriteRows` is empty and all rows were skipped — skipped pointers are
 *    durably stored in `toSaveDeferred`; if only deferred re-applies ran with no new batches, keep cursor).
 */

import { parseRowIdentityKey, rowIdentityKey } from '../protocol/codec.ts';
import type { ChangeEnvelope, ChangeRow } from '../protocol/types.ts';

/** Existing `deferred_replay` pointer row (keyed in `existingDeferred` by `rowIdentityKey(table, recordId)`). */
export interface DeferredReplayPointer {
    replay_ref: string;
    batch_key: string;
    batch_seq: number;
}

/** A candidate changes batch (`key` is its relative S3 object key, `batchSeq` numeric batch sequence). */
export interface ChangesBatchCandidate {
    key: string;
    batchSeq: number;
    envelope: ChangeEnvelope;
}

export interface PlanChangesMergeInput {
    candidates: Array<{ key: string; batchSeq: number; envelope: ChangeEnvelope }>;
    existingDeferred: Map<string, { replay_ref: string; batch_key: string; batch_seq: number }>;
    isPending: (ref: string) => boolean;
}

/** Condition① skip record (`skipUpserts` map value, keyed by identity key). */
export interface SkipUpsertEntry {
    table: string;
    recordId: string;
    replayRef: string;
    batchKey: string;
    batchSeq: number;
}

/** Condition② skip record (`deferredUpdates` map value, keyed by identity key). */
export interface DeferredUpdateEntry {
    table: string;
    recordId: string;
    batchKey: string;
    batchSeq: number;
}

/** Intermediate batch-only winner from non-skipped candidate rows (`winners` map value). */
export interface BatchWinner {
    table: string;
    recordId: string;
    op: 'upsert' | 'delete';
    row?: ChangeRow;
    batchSeq: number;
}

/** Final merged winner per identity key after resolving batch winners vs deferred re-applies. */
export interface FinalWinner {
    source: 'batch' | 'deferred';
    batchSeq: number;
    table: string;
    recordId: string;
    row?: ChangeRow;
    deferredBatchKey?: string;
}

/**
 * One row to write (upsert or delete) into its mirror table in A19's single write transaction.
 *
 * `batchKey` is ALWAYS the bucket object key of the envelope that contains the winning row version:
 * - `source === 'batch'`: `candidate.key` of the winning new batch (`rowFromBatch` is that `ChangeRow`).
 * - `source === 'deferred'`: `existingDeferred.get(k).batch_key` of the old batch (`rowFromBatch` omitted).
 *
 * A19 MUST iterate `toWriteRows` (never `winners`) and resolve `ChangeRow` from the fetched `batchKey`
 * envelope via `indexChangeEnvelopeRows(envelope).get(rowIdentityKey(item.table, item.recordId))`.
 */
export interface ToWriteRowItem {
    table: string;
    recordId: string;
    batchSeq: number;
    source: 'batch' | 'deferred';
    batchKey: string;
    rowFromBatch?: ChangeRow;
}

/** One `deferred_replay` row to UPSERT (`toSaveDeferred` item); never overlaps `toWriteRows` keys. */
export interface ToSaveDeferredItem {
    table: string;
    recordId: string;
    replayRef: string;
    batchKey: string;
    batchSeq: number;
    /**
     * `false` for condition① (`replay_ref` must be written/updated to `replayRef`);
     * `true` for condition② (SQL `ON CONFLICT DO UPDATE` updates ONLY `batch_key`/`batch_seq` and
     * preserves the already-stored `replay_ref`).
     */
    preserveReplayRefFromExisting: boolean;
}

export interface MergePlan {
    /** Latest condition① skip record per skipped identity key (intermediate/debug view; write `toSaveDeferred`). */
    skipUpserts: Map<string, SkipUpsertEntry>;
    /** Latest condition②-only skip record per skipped identity key (updates `batch_key`/`batch_seq` only). */
    deferredUpdates: Map<string, DeferredUpdateEntry>;
    /**
     * Intermediate winners among NON-SKIPPED candidate rows only (keyed by identity key).
     * DO NOT write mirror tables directly from this map — use `toWriteRows` (which also merges deferred
     * re-applies and resolves `batch_seq` conflicts).
     */
    winners: Map<string, BatchWinner>;
    /**
     * Historical `batch_key` strings that A19 must additionally fetch (if not already cached) for
     * `toWriteRows` entries with `source === 'deferred'`. Derived strictly from final `toWriteRows`,
     * so deferred rows that lost to a newer batch do NOT force an extra GET.
     */
    requiredDeferredBatchKeys: Set<string>;
    /**
     * All `existingDeferred` identity keys whose own `replay_ref` is currently `!isPending(...)`
     * (§8.3 step 3 candidate re-apply set, BEFORE batch conflict resolution; sorted for determinism).
     */
    deferredToApplyKeys: string[];
    /** Per final winner identity key: whether the final winning version comes from `'batch'` or `'deferred'`. */
    winnerSource: Map<string, 'batch' | 'deferred'>;
    /** Final winner per identity key after merging non-skipped batch winners with deferred re-applies. */
    finalWinners: Map<string, FinalWinner>;
    /** Deduplicated final rows to apply to mirror tables (sorted by identity key). A19 writes ONLY these. */
    toWriteRows: ToWriteRowItem[];
    /**
     * Identity keys to DELETE from `deferred_replay` in the same transaction: all `toWriteRows` keys
     * (both `source: 'batch'` and `'deferred'`, covering applied upserts/deletes AND the §8.3 step 6
     * fallback for directly-written rows). Guaranteed disjoint from `toSaveDeferred` keys.
     */
    keysToRemoveFromDeferred: string[];
    /** Skipped rows to UPSERT into `deferred_replay` (excludes every key written in `toWriteRows`). */
    toSaveDeferred: ToSaveDeferredItem[];
}

/**
 * Indexes `envelope.rows` by `rowIdentityKey(row.table, row.recordId)`.
 * If an envelope contains duplicate rows for the same identity, the LAST row in array order wins.
 */
export function indexChangeEnvelopeRows(envelope: ChangeEnvelope): Map<string, ChangeRow> {
    const map = new Map<string, ChangeRow>();
    for (const row of envelope.rows) {
        map.set(rowIdentityKey(row.table, row.recordId), row);
    }
    return map;
}

function compareStrings(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

/**
 * Pure merge planner for PULL changes + `deferred_replay` (§8.3 steps 2–6, D11).
 *
 * Determinism:
 * - Copies and sorts `candidates` by numeric `batchSeq` ascending, tie-breaking on `key` lexicographic
 *   ascending — caller input array order never changes the result.
 * - Iterates each `envelope.rows` in array order; for equal `batchSeq`, a later occurrence (later row in
 *   the same envelope, or later tie-broken candidate) replaces the earlier winner.
 * - All comparisons of batch recency use NUMERIC `batchSeq` / `batch_seq` (never key string comparison).
 *
 * Skip & release semantics:
 * - Condition①: `(row.origin === 'replay' || row.origin === 'hold')` and non-empty `row.replayRef` and
 *   `isPending(row.replayRef)` → skip from `winners`, record condition① deferred pointer.
 * - Condition②: `existingDeferred` already has the identity key and `isPending(existing.replay_ref)` →
 *   skip from `winners`, record condition② deferred pointer (`preserveReplayRefFromExisting: true`,
 *   `batchKey`/`batchSeq` updated to the current batch that actually contains the row).
 * - If BOTH hit on the same row occurrence, condition① takes deterministic precedence (`replayRef` of the
 *   row itself, `preserveReplayRefFromExisting: false`); across multiple batches, the latest skipped batch
 *   containing the row supplies `batchKey`/`batchSeq` (so `batch_key` always points to an actual copy of the row).
 * - Deferred re-apply candidates (`deferredToApplyKeys`) are ALL `existingDeferred` rows with
 *   `!isPending(d.replay_ref)` — independent of whether the row appears in new batches.
 * - Final winner between a batch winner and a re-applied deferred row: numeric max of `winner.batchSeq`
 *   vs `Number(d.batch_seq)`; ties (`winner.batchSeq >= Number(d.batch_seq)`) go to the new batch (`'batch'`),
 *   since equal `batchSeq` refers to the same batch content.
 * - Every key in `toWriteRows` is excluded from `toSaveDeferred` and included in `keysToRemoveFromDeferred`
 *   (fulfilled deferred pointer or direct unskipped write over a stale deferred row).
 */
export function planChangesMerge(input: PlanChangesMergeInput): MergePlan {
    const sortedCandidates = [...input.candidates].sort((a, b) => {
        if (a.batchSeq !== b.batchSeq) {
            return a.batchSeq - b.batchSeq;
        }
        return compareStrings(a.key, b.key);
    });

    const skipUpserts = new Map<string, SkipUpsertEntry>();
    const deferredUpdates = new Map<string, DeferredUpdateEntry>();
    const skippedByKey = new Map<string, ToSaveDeferredItem>();
    const winners = new Map<string, BatchWinner>();
    const winnerBatchKeys = new Map<string, string>();

    for (const candidate of sortedCandidates) {
        for (const row of candidate.envelope.rows) {
            const key = rowIdentityKey(row.table, row.recordId);
            const replayRef = typeof row.replayRef === 'string' ? row.replayRef : '';

            // Condition①: row itself carries a replay/hold tag whose local outbox work is still pending.
            if (
                (row.origin === 'replay' || row.origin === 'hold') &&
                replayRef !== '' &&
                input.isPending(replayRef)
            ) {
                skipUpserts.set(key, {
                    table: row.table,
                    recordId: row.recordId,
                    replayRef,
                    batchKey: candidate.key,
                    batchSeq: candidate.batchSeq
                });
                skippedByKey.set(key, {
                    table: row.table,
                    recordId: row.recordId,
                    replayRef,
                    batchKey: candidate.key,
                    batchSeq: candidate.batchSeq,
                    preserveReplayRefFromExisting: false
                });
                continue;
            }

            // Condition②: row already deferred and its ORIGINAL deferred replay_ref is still pending.
            const existing = input.existingDeferred.get(key);
            if (existing && input.isPending(existing.replay_ref)) {
                deferredUpdates.set(key, {
                    table: row.table,
                    recordId: row.recordId,
                    batchKey: candidate.key,
                    batchSeq: candidate.batchSeq
                });
                skippedByKey.set(key, {
                    table: row.table,
                    recordId: row.recordId,
                    replayRef: existing.replay_ref,
                    batchKey: candidate.key,
                    batchSeq: candidate.batchSeq,
                    preserveReplayRefFromExisting: true
                });
                continue;
            }

            // Not skipped: compete as a normal merge candidate by numeric batchSeq.
            const current = winners.get(key);
            if (!current || candidate.batchSeq >= current.batchSeq) {
                winners.set(key, {
                    table: row.table,
                    recordId: row.recordId,
                    op: row.op,
                    row,
                    batchSeq: candidate.batchSeq
                });
                winnerBatchKeys.set(key, candidate.key);
            }
        }
    }

    // §8.3 step 3: deferred re-apply set = all existing deferred rows whose own replay_ref is released.
    const deferredToApplyKeys: string[] = [];
    const reapplyDeferredByKey = new Map<string, DeferredReplayPointer>();
    for (const [key, d] of input.existingDeferred) {
        if (!input.isPending(d.replay_ref)) {
            deferredToApplyKeys.push(key);
            reapplyDeferredByKey.set(key, d);
        }
    }
    deferredToApplyKeys.sort(compareStrings);

    // §8.3 step 4: merge batch winners and deferred re-apply candidates by max numeric batch_seq.
    const finalWinners = new Map<string, FinalWinner>();
    const winnerSource = new Map<string, 'batch' | 'deferred'>();
    const allFinalKeys = Array.from(new Set<string>([
        ...winners.keys(),
        ...deferredToApplyKeys
    ])).sort(compareStrings);

    for (const key of allFinalKeys) {
        const w = winners.get(key);
        const d = reapplyDeferredByKey.get(key);

        let source: 'batch' | 'deferred';
        if (w && d) {
            source = w.batchSeq >= Number(d.batch_seq) ? 'batch' : 'deferred';
        } else if (w) {
            source = 'batch';
        } else if (d) {
            source = 'deferred';
        } else {
            continue;
        }

        const identity = w
            ? { table: w.table, recordId: w.recordId }
            : parseRowIdentityKey(key);
        if (!identity) {
            console.warn('[offline/sync] planChangesMerge: invalid identity key in existingDeferred, skipping:', key);
            continue;
        }

        winnerSource.set(key, source);
        if (source === 'batch' && w) {
            finalWinners.set(key, {
                source: 'batch',
                batchSeq: w.batchSeq,
                table: identity.table,
                recordId: identity.recordId,
                row: w.row
            });
        } else if (source === 'deferred' && d) {
            finalWinners.set(key, {
                source: 'deferred',
                batchSeq: Number(d.batch_seq),
                table: identity.table,
                recordId: identity.recordId,
                deferredBatchKey: d.batch_key
            });
        }
    }

    const toWriteRows: ToWriteRowItem[] = [];
    for (const key of allFinalKeys) {
        const fw = finalWinners.get(key);
        if (!fw) {
            continue;
        }
        if (fw.source === 'batch') {
            const batchKey = winnerBatchKeys.get(key);
            if (batchKey === undefined) {
                continue;
            }
            toWriteRows.push({
                table: fw.table,
                recordId: fw.recordId,
                batchSeq: fw.batchSeq,
                source: 'batch',
                batchKey,
                rowFromBatch: fw.row
            });
        } else if (fw.deferredBatchKey !== undefined) {
            toWriteRows.push({
                table: fw.table,
                recordId: fw.recordId,
                batchSeq: fw.batchSeq,
                source: 'deferred',
                batchKey: fw.deferredBatchKey
            });
        }
    }

    // Only historical batch_keys of deferred rows that ACTUALLY win and need writing (task line 630).
    const requiredDeferredBatchKeys = new Set<string>();
    const directlyWrittenKeys = new Set<string>();
    for (const item of toWriteRows) {
        const key = rowIdentityKey(item.table, item.recordId);
        directlyWrittenKeys.add(key);
        if (item.source === 'deferred') {
            requiredDeferredBatchKeys.add(item.batchKey);
        }
    }

    const keysToRemoveFromDeferred = Array.from(directlyWrittenKeys).sort(compareStrings);

    // §8.3 step 6 + fallback: NEVER upsert a deferred row for an identity that landed directly this round.
    const toSaveDeferred: ToSaveDeferredItem[] = [];
    for (const key of Array.from(skippedByKey.keys()).sort(compareStrings)) {
        if (directlyWrittenKeys.has(key)) {
            continue;
        }
        const item = skippedByKey.get(key);
        if (item) {
            toSaveDeferred.push(item);
        }
    }

    return {
        skipUpserts,
        deferredUpdates,
        winners,
        requiredDeferredBatchKeys,
        deferredToApplyKeys,
        winnerSource,
        finalWinners,
        toWriteRows,
        keysToRemoveFromDeferred,
        toSaveDeferred
    };
}
