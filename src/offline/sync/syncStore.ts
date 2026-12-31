/**
 * Pure TypeScript observable sync-status store (task A23).
 *
 * Framework-agnostic (no Pinia / Vue dependency): callers in Vue read `getStatusSnapshot()` and
 * subscribe via `subscribeStatus(listener)`. Snapshots returned to callers/listeners are shallow
 * copies (with a fresh `counts` object) so external mutation cannot corrupt internal state.
 */

import type { SqliteDriver } from '../db/driver.ts';

export interface SyncStatusCounts {
    /** `status='pending' AND pushed_once=0 AND epoch=当前epoch` — locally editable drafts. */
    draftEditable: number;
    /** `status='pending'`. */
    pendingOutbox: number;
    /** `status='pushed'`. */
    pushedUnacked: number;
    /** `status='failed' AND epoch=当前epoch`. */
    failed: number;
    /** `last_error='epoch_reset_quarantine'`. */
    quarantine: number;
    /** Outbox tasks without a local mirror transaction leg (restored from bucket, 情形 B). */
    cloudRestoredPending: number;
    /** `pending_confirm = 1` rows still to be reported in a confirm envelope. */
    pendingConfirm: number;
    /** Number of `deferred_replay` pointers awaiting replay refs. */
    deferredCount: number;
}

export interface SyncStatusSnapshot {
    syncing: boolean;
    /** Unix milliseconds of the last fully successful round, or `null` if none yet. */
    lastSyncAt: number | null;
    lastError: string | null;
    epoch: number;
    macReachable: boolean;
    counts: SyncStatusCounts;
}

export type SyncStatusPatch =
    Partial<Omit<SyncStatusSnapshot, 'counts'>> & { counts?: Partial<SyncStatusCounts> };

export type SyncStatusListener = (snapshot: SyncStatusSnapshot) => void;

const INITIAL_COUNTS: SyncStatusCounts = {
    draftEditable: 0,
    pendingOutbox: 0,
    pushedUnacked: 0,
    failed: 0,
    quarantine: 0,
    cloudRestoredPending: 0,
    pendingConfirm: 0,
    deferredCount: 0
};

let state: SyncStatusSnapshot = {
    syncing: false,
    lastSyncAt: null,
    lastError: null,
    epoch: 1,
    macReachable: false,
    counts: { ...INITIAL_COUNTS }
};

const listeners = new Set<SyncStatusListener>();

function cloneSnapshot(source: SyncStatusSnapshot): SyncStatusSnapshot {
    return { ...source, counts: { ...source.counts } };
}

function notifyListeners(): void {
    const snapshot = cloneSnapshot(state);
    for (const listener of Array.from(listeners)) {
        try {
            listener(cloneSnapshot(snapshot));
        } catch (err) {
            // One broken UI subscriber must never prevent other subscribers from being notified.
            console.warn('[syncStore] status listener threw:', err);
        }
    }
}

export function getStatusSnapshot(): SyncStatusSnapshot {
    return cloneSnapshot(state);
}

export function updateStatusSnapshot(partial: SyncStatusPatch): SyncStatusSnapshot {
    const nextCounts: SyncStatusCounts = partial.counts
        ? { ...state.counts, ...partial.counts }
        : { ...state.counts };

    state = {
        syncing: partial.syncing ?? state.syncing,
        lastSyncAt: partial.lastSyncAt !== undefined ? partial.lastSyncAt : state.lastSyncAt,
        lastError: partial.lastError !== undefined ? partial.lastError : state.lastError,
        epoch: partial.epoch ?? state.epoch,
        macReachable: partial.macReachable ?? state.macReachable,
        counts: nextCounts
    };
    notifyListeners();
    return getStatusSnapshot();
}

interface CountRow {
    draft_editable: number | string;
    pending_outbox: number | string;
    pushed_unacked: number | string;
    failed: number | string;
    quarantine: number | string;
    cloud_restored_pending: number | string;
    pending_confirm: number | string;
    deferred_count: number | string;
}

interface SyncEpochRow {
    epoch: number | string;
}

/**
 * Recomputes all `counts` (and refreshes `epoch` from `sync_state`) from SQLite and notifies listeners.
 * Returns the fresh snapshot.
 */
export async function refreshStatusCountsFromDb(driver: SqliteDriver): Promise<SyncStatusSnapshot> {
    const epochRows = await driver.query<SyncEpochRow>(
        'SELECT "epoch" FROM "sync_state" WHERE "id" = 1'
    );
    const epoch = Number(epochRows[0]?.epoch ?? state.epoch);

    const rows = await driver.query<CountRow>(
        'SELECT ' +
        '(SELECT COUNT(*) FROM "outbox" WHERE "status" = \'pending\' AND "pushed_once" = 0 AND "epoch" = ?) AS draft_editable, ' +
        '(SELECT COUNT(*) FROM "outbox" WHERE "status" = \'pending\') AS pending_outbox, ' +
        '(SELECT COUNT(*) FROM "outbox" WHERE "status" = \'pushed\') AS pushed_unacked, ' +
        '(SELECT COUNT(*) FROM "outbox" WHERE "status" = \'failed\' AND "epoch" = ?) AS failed, ' +
        '(SELECT COUNT(*) FROM "outbox" WHERE "last_error" = \'epoch_reset_quarantine\') AS quarantine, ' +
        '(SELECT COUNT(*) FROM "outbox" o LEFT JOIN "transaction" t ' +
        'ON CAST(t."transaction_id" AS TEXT) = o."local_id" ' +
        'WHERE o."status" IN (\'pending\', \'pushed\', \'failed\') AND t."transaction_id" IS NULL) AS cloud_restored_pending, ' +
        '(SELECT COUNT(*) FROM "outbox" WHERE "pending_confirm" = 1) AS pending_confirm, ' +
        '(SELECT COUNT(*) FROM "deferred_replay") AS deferred_count',
        [epoch, epoch]
    );
    const row = rows[0];
    const num = (v: number | string | undefined): number => Number(v ?? 0);

    return updateStatusSnapshot({
        epoch,
        counts: {
            draftEditable: num(row?.draft_editable),
            pendingOutbox: num(row?.pending_outbox),
            pushedUnacked: num(row?.pushed_unacked),
            failed: num(row?.failed),
            quarantine: num(row?.quarantine),
            cloudRestoredPending: num(row?.cloud_restored_pending),
            pendingConfirm: num(row?.pending_confirm),
            deferredCount: num(row?.deferred_count)
        }
    });
}

export function subscribeStatus(listener: SyncStatusListener): () => void {
    listeners.add(listener);
    return (): void => {
        listeners.delete(listener);
    };
}
