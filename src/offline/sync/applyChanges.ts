/**
 * PULL `changes/` + `deferred_replay` merge & re-apply executor (A19, plan §8.3 steps 1–6, task §A19).
 *
 * Architecture contract:
 * - ALL S3 LIST / GET calls happen OUTSIDE any SQLite write transaction. Never call `s3.getObject`
 *   (or `driver.withTransaction` recursively) inside `driver.withTransaction`.
 * - Only rows selected by A16 `planChangesMerge` `toWriteRows` are applied to the 10 mirror tables
 *   (NEVER `winners` directly — a deferred pointer with a larger numeric `batch_seq` wins over a
 *   smaller candidate `batchSeq` so A→B→A never regresses to an older version).
 * - `deferred_replay` stores pointers ONLY `(table_name, record_id, replay_ref, batch_key, batch_seq)`
 *   (PK `(table_name, record_id)`, aligned with A02 `migrate.ts`); re-applying a deferred row re-GETs
 *   its historical `batch_key` envelope outside the transaction to fetch full `RowData` / `op`.
 * - If any candidate batch fetch fails (`fetch_failed`) or any required historical envelope is
 *   missing / unparseable / lacks the pointed row (`incomplete_batch`), abort BEFORE opening the
 *   write transaction: mirror tables, `deferred_replay`, and `sync_state` cursor stay 100% unchanged.
 */

import type { SqliteDriver } from '../db/driver.ts';
import { isMirrorTable } from '../db/columns.ts';
import { deleteRowByPkSql, encodeRowDataToParams, upsertRowSql } from '../db/codec.ts';
import { parseChangesKey, parseReplayRef, parseRowIdentityKey, rowIdentityKey } from '../protocol/codec.ts';
import type { ChangeEnvelope, ChangeRow } from '../protocol/types.ts';
import { indexChangeEnvelopeRows, planChangesMerge } from './mergeChanges.ts';
import type { ChangesBatchCandidate, ToWriteRowItem } from './mergeChanges.ts';
import { createIsPendingRefFromMap, prefetchOutboxStatuses } from './replayRef.ts';

/**
 * Minimal structural S3 interface used by this module (no import of `s3Client.ts`).
 * Satisfied by A15 `S3Client`: relative keys, `getObject` returns `null` on 404 and throws on network/5xx.
 */
export interface ChangesS3 {
    listObjects(prefix: string, opts?: { startAfter?: string }): Promise<{ key: string }[]>;
    getObject(key: string): Promise<{ body: Uint8Array } | null>;
}

export interface PullAndApplyChangesOptions {
    /** Invoked AFTER the write transaction commits (e.g. invalidate local Σ balance cache / notify UI). */
    onCommitted?: () => void;
}

export interface PullAndApplyChangesResult {
    applied: boolean;
    /** Resulting `sync_state.last_batch_seq` (advanced to max numeric valid new batchSeq, else previous value). */
    batchSeq: number;
    /** Number of mirror rows upserted in this transaction (including soft-deleted `data.deleted=true` rows). */
    upserted: number;
    /** Number of rows skipped this round and saved/updated in `deferred_replay` (`plan.toSaveDeferred`). */
    skipped: number;
    /** Number of `toWriteRows` applied whose winning source was a re-applied historical `deferred` pointer. */
    deferredApplied: number;
    reason?: 'not_bootstrapped' | 'fetch_failed' | 'incomplete_batch';
}

const CHANGES_PREFIX = 'changes/';
const MAX_FETCH_CONCURRENCY = 4;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

const UPSERT_DEFERRED_UPDATE_REF_SQL =
    'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") ' +
    'VALUES (?, ?, ?, ?, ?) ON CONFLICT("table_name", "record_id") DO UPDATE SET ' +
    '"replay_ref" = excluded."replay_ref", "batch_key" = excluded."batch_key", "batch_seq" = excluded."batch_seq"';

const UPSERT_DEFERRED_PRESERVE_REF_SQL =
    'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") ' +
    'VALUES (?, ?, ?, ?, ?) ON CONFLICT("table_name", "record_id") DO UPDATE SET ' +
    '"batch_key" = excluded."batch_key", "batch_seq" = excluded."batch_seq"';

const DELETE_DEFERRED_SQL =
    'DELETE FROM "deferred_replay" WHERE "table_name" = ? AND "record_id" = ?';

interface SyncStateRow {
    last_changes_key: string | null;
    last_batch_seq: number | string;
    epoch: number | string;
    bootstrap_done: number | string;
    device_id: string;
}

interface DeferredDbRow {
    table_name: string;
    record_id: string;
    replay_ref: string;
    batch_key: string;
    batch_seq: number | string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nowUnixSec(): number {
    return Math.floor(Date.now() / 1000);
}

/** Validates `v === 1`, `epoch` integer, `Array.isArray(rows)` and basic `ChangeRow` shapes. */
function parseChangeEnvelope(body: Uint8Array): ChangeEnvelope | null {
    if (!(body instanceof Uint8Array) || body.byteLength === 0) {
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(UTF8_DECODER.decode(body)) as unknown;
    } catch {
        return null;
    }
    if (!isRecord(parsed)) {
        return null;
    }
    if (parsed['v'] !== 1 || !Array.isArray(parsed['rows'])) {
        return null;
    }
    if (typeof parsed['epoch'] !== 'number' || !Number.isInteger(parsed['epoch'])) {
        return null;
    }
    if (typeof parsed['batchSeq'] !== 'number' || !Number.isInteger(parsed['batchSeq'])) {
        return null;
    }
    for (const row of parsed['rows'] as unknown[]) {
        if (!isRecord(row) || typeof row['table'] !== 'string' || typeof row['recordId'] !== 'string') {
            return null;
        }
        if (row['op'] !== 'upsert' && row['op'] !== 'delete') {
            return null;
        }
        if (row['op'] === 'upsert' && !isRecord(row['data'])) {
            return null;
        }
    }
    return parsed as unknown as ChangeEnvelope;
}

type CandidateFetchOutcome =
    | { key: string; batchSeq: number; kind: 'ok'; envelope: ChangeEnvelope }
    | { key: string; batchSeq: number; kind: 'fetch_failed' }
    | { key: string; batchSeq: number; kind: 'invalid' };

/** Bounded-concurrency mapper (default pool of 4); `fn` never rejects here so all workers settle cleanly. */
async function fetchCandidatesWithConcurrency(
    items: readonly { key: string; batchSeq: number }[],
    s3: ChangesS3
): Promise<CandidateFetchOutcome[]> {
    const outcomes = new Array<CandidateFetchOutcome>(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(MAX_FETCH_CONCURRENCY, items.length);

    const runWorker = async (): Promise<void> => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            const item = items[index]!;
            try {
                const res = await s3.getObject(item.key);
                if (!res || !res.body) {
                    // Missing candidate between LIST and GET: never advance cursor past it.
                    outcomes[index] = { ...item, kind: 'fetch_failed' };
                    continue;
                }
                const envelope = parseChangeEnvelope(res.body);
                if (!envelope) {
                    outcomes[index] = { ...item, kind: 'invalid' };
                    continue;
                }
                outcomes[index] = { ...item, kind: 'ok', envelope };
            } catch (err) {
                console.warn('[offline/sync] pullAndApplyChanges: candidate GET failed for', item.key, err);
                outcomes[index] = { ...item, kind: 'fetch_failed' };
            }
        }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return outcomes;
}

/**
 * Pulls new `changes/` batches after `sync_state.last_changes_key` and re-applies released
 * `deferred_replay` pointers in ONE short SQLite write transaction.
 */
export async function pullAndApplyChanges(
    driver: SqliteDriver,
    s3: ChangesS3,
    opts?: PullAndApplyChangesOptions
): Promise<PullAndApplyChangesResult> {
    const stateRows = await driver.query<SyncStateRow>(
        'SELECT "last_changes_key", "last_batch_seq", "epoch", "bootstrap_done", "device_id" ' +
        'FROM "sync_state" WHERE "id" = 1'
    );
    const state = stateRows[0];
    const lastBatchSeq = state ? Number(state.last_batch_seq) : 0;
    const lastChangesKey = state?.last_changes_key ?? '';
    const epoch = state ? Number(state.epoch) : 0;
    const deviceId = state?.device_id ?? '';
    const bootstrapDone = state ? Number(state.bootstrap_done) : 0;

    if (bootstrapDone !== 1) {
        return { applied: false, batchSeq: lastBatchSeq, upserted: 0, skipped: 0, deferredApplied: 0, reason: 'not_bootstrapped' };
    }

    // Step 1: LIST (already fully paginated by S3Client) and filter strict 12-digit batchSeq > last_batch_seq.
    const listed = await s3.listObjects(
        CHANGES_PREFIX,
        lastChangesKey ? { startAfter: lastChangesKey } : undefined
    );
    const parsedKeys: { key: string; batchSeq: number }[] = [];
    for (const item of listed) {
        const relKey = item?.key;
        if (typeof relKey !== 'string') {
            continue;
        }
        const parsed = parseChangesKey(relKey);
        if (!parsed || parsed.batchSeq <= lastBatchSeq) {
            continue;
        }
        parsedKeys.push({ key: relKey, batchSeq: parsed.batchSeq });
    }
    parsedKeys.sort((a, b) => (a.batchSeq !== b.batchSeq ? a.batchSeq - b.batchSeq : (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));

    // Step 2: GET candidate envelopes OUTSIDE the write transaction (pool of 4).
    const fetchOutcomes = await fetchCandidatesWithConcurrency(parsedKeys, s3);
    const validCandidates: ChangesBatchCandidate[] = [];
    const envelopeByKey = new Map<string, ChangeEnvelope>();
    const indexByKey = new Map<string, Map<string, ChangeRow>>();

    for (const outcome of fetchOutcomes) {
        if (outcome.kind === 'fetch_failed') {
            return { applied: false, batchSeq: lastBatchSeq, upserted: 0, skipped: 0, deferredApplied: 0, reason: 'fetch_failed' };
        }
        if (outcome.kind === 'invalid') {
            console.warn('[offline/sync] pullAndApplyChanges: ignoring invalid changes envelope at', outcome.key);
            continue;
        }
        if (outcome.envelope.epoch !== epoch) {
            // Old epoch batch: ignore its rows AND never use its key/seq as cursor.
            continue;
        }
        validCandidates.push({ key: outcome.key, batchSeq: outcome.batchSeq, envelope: outcome.envelope });
        envelopeByKey.set(outcome.key, outcome.envelope);
        indexByKey.set(outcome.key, indexChangeEnvelopeRows(outcome.envelope));
    }

    // Step 3: prefetch local deferred pointers + outbox statuses (both candidate replayRefs and deferred refs).
    const deferredDbRows = await driver.query<DeferredDbRow>(
        'SELECT "table_name", "record_id", "replay_ref", "batch_key", "batch_seq" FROM "deferred_replay"'
    );
    const existingDeferred = new Map<string, { replay_ref: string; batch_key: string; batch_seq: number }>();
    for (const d of deferredDbRows) {
        existingDeferred.set(rowIdentityKey(d.table_name, String(d.record_id)), {
            replay_ref: String(d.replay_ref),
            batch_key: String(d.batch_key),
            batch_seq: Number(d.batch_seq)
        });
    }

    const seqSet = new Set<number>();
    const collectSeqFromRef = (ref: unknown): void => {
        if (typeof ref !== 'string' || ref === '') {
            return;
        }
        const parsed = parseReplayRef(ref);
        if (parsed) {
            seqSet.add(parsed.seq);
        }
    };
    for (const candidate of validCandidates) {
        for (const row of candidate.envelope.rows) {
            collectSeqFromRef(row.replayRef);
        }
    }
    for (const d of existingDeferred.values()) {
        collectSeqFromRef(d.replay_ref);
    }
    const outboxBySeq = await prefetchOutboxStatuses(driver, Array.from(seqSet));
    const isPending = createIsPendingRefFromMap(outboxBySeq, deviceId);

    const hasReleasedDeferred = Array.from(existingDeferred.values()).some(d => !isPending(d.replay_ref));
    if (validCandidates.length === 0 && !hasReleasedDeferred) {
        // Nothing new and nothing releasable to re-apply: do NOT open an empty write transaction.
        return { applied: true, batchSeq: lastBatchSeq, upserted: 0, skipped: 0, deferredApplied: 0 };
    }

    const plan = planChangesMerge({ candidates: validCandidates, existingDeferred, isPending });

    // Step 4: fetch historical batch_key envelopes for winning deferred rows OUTSIDE the write tx.
    for (const batchKey of plan.requiredDeferredBatchKeys) {
        if (envelopeByKey.has(batchKey)) {
            continue; // Reuse already-cached new candidate envelope with the same key.
        }
        let histEnvelope: ChangeEnvelope | null = null;
        try {
            const res = await s3.getObject(batchKey);
            if (res && res.body) {
                histEnvelope = parseChangeEnvelope(res.body);
            }
        } catch (err) {
            console.warn('[offline/sync] pullAndApplyChanges: historical deferred GET failed for', batchKey, err);
            histEnvelope = null;
        }
        if (!histEnvelope) {
            return { applied: false, batchSeq: lastBatchSeq, upserted: 0, skipped: 0, deferredApplied: 0, reason: 'incomplete_batch' };
        }
        envelopeByKey.set(batchKey, histEnvelope);
        indexByKey.set(batchKey, indexChangeEnvelopeRows(histEnvelope));
    }

    // Resolve and verify EVERY final winner row from its authoritative `batchKey` envelope BEFORE tx.
    const resolvedRows: { item: ToWriteRowItem; row: ChangeRow }[] = [];
    for (const item of plan.toWriteRows) {
        const row = indexByKey.get(item.batchKey)?.get(rowIdentityKey(item.table, item.recordId));
        if (!row || !isMirrorTable(item.table) || (row.op === 'upsert' && !isRecord(row.data))) {
            console.warn('[offline/sync] pullAndApplyChanges: missing row or invalid table in batch', item.batchKey, item.table, item.recordId);
            return { applied: false, batchSeq: lastBatchSeq, upserted: 0, skipped: 0, deferredApplied: 0, reason: 'incomplete_batch' };
        }
        resolvedRows.push({ item, row });
    }

    let upsertedCount = 0;
    for (const { row } of resolvedRows) {
        if (row.op === 'upsert') {
            upsertedCount++;
        }
    }
    const deferredAppliedCount = resolvedRows.filter(r => r.item.source === 'deferred').length;
    const skippedCount = plan.toSaveDeferred.length;

    // Explicit numeric max batchSeq object (never rely on string max) for cursor advance.
    let maxBatch: { batchSeq: number; key: string } | null = null;
    for (const c of validCandidates) {
        if (!maxBatch || c.batchSeq > maxBatch.batchSeq) {
            maxBatch = { batchSeq: c.batchSeq, key: c.key };
        }
    }

    // Step 5: ONE short SQLite write transaction — pure local SQL, ZERO `await s3` / network calls.
    await driver.withTransaction(async (tx) => {
        for (const { item, row } of resolvedRows) {
            if (row.op === 'upsert') {
                await tx.run(upsertRowSql(item.table), encodeRowDataToParams(item.table, row.data!));
            } else {
                await tx.run(deleteRowByPkSql(item.table), [item.recordId]);
            }
        }

        for (const d of plan.toSaveDeferred) {
            const sql = d.preserveReplayRefFromExisting ? UPSERT_DEFERRED_PRESERVE_REF_SQL : UPSERT_DEFERRED_UPDATE_REF_SQL;
            await tx.run(sql, [d.table, d.recordId, d.replayRef, d.batchKey, d.batchSeq]);
        }

        for (const key of plan.keysToRemoveFromDeferred) {
            const identity = parseRowIdentityKey(key);
            if (identity) {
                await tx.run(DELETE_DEFERRED_SQL, [identity.table, identity.recordId]);
            }
        }

        if (maxBatch) {
            const nowSec = nowUnixSec();
            await tx.run(
                'UPDATE "sync_state" SET "last_batch_seq" = ?, "last_changes_key" = ?, "last_pull_at" = ?, "updated_at" = ? WHERE "id" = 1',
                [maxBatch.batchSeq, maxBatch.key, nowSec, nowSec]
            );
        }
    });

    // Step 6: committed successfully — notify listener outside tx, then return stats.
    if (opts?.onCommitted) {
        try {
            opts.onCommitted();
        } catch (err) {
            console.warn('[offline/sync] pullAndApplyChanges: onCommitted callback threw (already committed):', err);
        }
    }

    return {
        applied: true,
        batchSeq: maxBatch ? maxBatch.batchSeq : lastBatchSeq,
        upserted: upsertedCount,
        skipped: skippedCount,
        deferredApplied: deferredAppliedCount
    };
}
