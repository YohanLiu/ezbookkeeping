/**
 * Epoch re-bootstrap (情形 C) and quarantine manual-resolution actions (A22, plan §8.4.2 lines 912–919).
 *
 * Invariants:
 * - Network fetches (`fetchManifest`, `fetchAndDecodeBootstrap`) run BEFORE any local DB write and
 *   before `epochTransitionInProgress` is set to `true`. Network / decode / epoch mismatch failures
 *   leave local tables and `sync_state` untouched and keep the freeze flag `false`.
 * - `epochTransitionInProgress` is cleared in `finally` so callers (engine A23) always observe a
 *   consistent gate flag after exit.
 * - A21 helpers (`importBootstrapEnvelope`, `recoverMaxIssuedSeq`) open their own `withTransaction`
 *   blocks; they are therefore NEVER called inside one of our `withTransaction` callbacks.
 * - Quarantined rows keep `status = 'abandoned'`, their original `payload` and `local_id`, and carry
 *   `last_error = 'epoch_reset_quarantine'` with `pending_confirm = 0` (never re-pushed or confirmed).
 */

import type { TransactionCreateRequest } from '../../models/transaction.ts';
import type { SqliteDriver } from '../db/driver.ts';
import { createLocalTransactionInTx } from '../outbox/create.ts';
import { parseLocalPictureItems } from '../pictures/uploadQueue.ts';
import type { OfflinePictureLocalItem } from '../protocol/types.ts';
import { fetchAndDecodeBootstrap, fetchManifest, importBootstrapEnvelope } from './bootstrap.ts';
import { recoverMaxIssuedSeq } from './seqRecovery.ts';
import type { BucketListGetS3 } from './seqRecovery.ts';

let epochTransitionInProgress = false;

/** Sets the module-level epoch transition gate flag used by the sync engine to pause outbox PUSH. */
export function setEpochTransitionInProgress(flag: boolean): void {
    epochTransitionInProgress = Boolean(flag);
}

/** Returns whether an epoch transition (re-bootstrap) is currently in progress in this process. */
export function isEpochTransitionInProgress(): boolean {
    return epochTransitionInProgress;
}

function nowUnixSec(): number {
    return Math.floor(Date.now() / 1000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readLocalEpochAndMaxSeq(driver: SqliteDriver): Promise<{ epoch: number; maxIssuedSeq: number }> {
    const rows = await driver.query<Record<string, unknown>>(
        'SELECT "epoch", "max_issued_seq" FROM "sync_state" WHERE "id" = 1'
    );
    return {
        epoch: Number(rows[0]?.['epoch'] ?? 1),
        maxIssuedSeq: Number(rows[0]?.['max_issued_seq'] ?? 0)
    };
}

/**
 * Performs the 情形 C epoch re-bootstrap:
 * 1. Fetch `manifest.json` and verify `manifest.epoch !== sync_state.epoch`, then fetch, gunzip and
 *    validate the new bootstrap envelope entirely in memory (zero local writes on failure).
 * 2. Set transition flag -> quarantine `pending`/`pushed` outbox rows in ONE local transaction and
 *    clear `pending_confirm` on `failed` rows (plus ensure prior quarantined rows keep `pending_confirm=0`).
 * 3. Replace all 10 mirror tables via A21 `importBootstrapEnvelope(..., { replaceExisting: true })`
 *    (updates `sync_state.epoch` strictly from envelope) and clear `deferred_replay` / `id_map` and
 *    non-current-epoch `outbox.pending_confirm` in a separate local transaction.
 * 4. Raise `max_issued_seq` via A21 `recoverMaxIssuedSeq` passing quarantined seqs as `extraLocalSeqs`.
 */
export async function performEpochRebootstrap(
    driver: SqliteDriver,
    s3: BucketListGetS3,
    opts: { deviceId: string }
): Promise<{ quarantinedCount: number }> {
    const local = await readLocalEpochAndMaxSeq(driver);
    const manifest = await fetchManifest(s3);
    if (manifest.epoch === local.epoch) {
        throw new Error(
            `performEpochRebootstrap: manifest.epoch (${manifest.epoch}) equals local sync_state.epoch (${local.epoch}); ` +
            'refusing to wipe/re-bootstrap without an epoch change'
        );
    }

    // Step 1: download & decode into memory BEFORE any local write or freeze flag change.
    const envelope = await fetchAndDecodeBootstrap(s3, manifest);
    if (envelope.epoch !== manifest.epoch) {
        throw new Error(
            `performEpochRebootstrap: bootstrap envelope epoch (${envelope.epoch}) does not match manifest.epoch (${manifest.epoch})`
        );
    }

    setEpochTransitionInProgress(true);
    try {
        // Step 2: quarantine non-terminal outbox rows in a single local transaction.
        const quarantinedSeqs = await driver.withTransaction(async (tx): Promise<number[]> => {
            const nowSec = nowUnixSec();
            const activeRows = await tx.query<Record<string, unknown>>(
                'SELECT "seq" FROM "outbox" WHERE "status" IN (\'pending\', \'pushed\') ORDER BY "seq" ASC'
            );
            for (const row of activeRows) {
                await tx.run(
                    'UPDATE "outbox" SET "status" = \'abandoned\', "pending_confirm" = 0, ' +
                    '"last_error" = \'epoch_reset_quarantine\', "updated_at" = ? WHERE "seq" = ?',
                    [nowSec, Number(row['seq'])]
                );
            }
            await tx.run(
                'UPDATE "outbox" SET "pending_confirm" = 0, "updated_at" = ? WHERE "status" = \'failed\' OR "last_error" = \'epoch_reset_quarantine\'',
                [nowSec]
            );

            const quarantineRows = await tx.query<Record<string, unknown>>(
                'SELECT "seq" FROM "outbox" WHERE "last_error" = \'epoch_reset_quarantine\' ORDER BY "seq" ASC'
            );
            return quarantineRows.map(r => Number(r['seq']));
        });

        // Step 3: replace 10 mirror tables + sync_state cursor via A21 (opens its own tx).
        await importBootstrapEnvelope(driver, envelope, {
            deviceId: opts.deviceId,
            replaceExisting: true
        });

        // Clear obsolete deferred/id_map and zero pending_confirm on non-new-epoch outbox rows.
        await driver.withTransaction(async (tx) => {
            const nowSec = nowUnixSec();
            await tx.run('DELETE FROM "deferred_replay"');
            await tx.run('DELETE FROM "id_map"');
            await tx.run(
                'UPDATE "outbox" SET "pending_confirm" = 0, "updated_at" = ? WHERE "epoch" <> ? AND "pending_confirm" <> 0',
                [nowSec, envelope.epoch]
            );
        });

        // Step 4: raise seq high-water above all local/bucket/quarantined seqs (opens its own tx).
        await recoverMaxIssuedSeq(driver, s3, {
            deviceId: opts.deviceId,
            extraLocalSeqs: quarantinedSeqs
        });

        return { quarantinedCount: quarantinedSeqs.length };
    } finally {
        setEpochTransitionInProgress(false);
    }
}

function parseLegacyPayload(rawPayload: unknown): Record<string, unknown> {
    if (typeof rawPayload !== 'string') {
        throw new Error('Quarantined outbox row payload is not a string');
    }
    const parsed: unknown = JSON.parse(rawPayload);
    if (!isRecord(parsed)) {
        throw new Error('Quarantined outbox row payload is not a JSON object');
    }
    return parsed;
}

function buildReplacementPictures(rawJson: unknown): OfflinePictureLocalItem[] {
    if (typeof rawJson !== 'string') {
        return [];
    }
    return parseLocalPictureItems(rawJson)
        .filter(item => typeof item.localPath === 'string' && item.localPath.trim() !== '')
        .map(item => ({ ...item, uploaded: false }));
}

/**
 * Resolves ONE quarantined outbox row (identified by `last_error = 'epoch_reset_quarantine'`).
 * - `'already_on_web'`: marks `last_error = 'epoch_reset_resolved'`, keeps `status='abandoned'` & `payload`, returns `{}`.
 * - `'recreate_as_new'`: creates a brand-new offline transaction via A06 `createLocalTransactionInTx`
 *   inside ONE outer transaction with a fresh `clientSessionId`, new negative temp `local_id` and new
 *   `seq`, marks the old row `'epoch_reset_resolved'`, and returns `{ newSeq }`.
 */
export async function resolveQuarantinedTask(
    driver: SqliteDriver,
    outboxSeq: number,
    action: 'already_on_web' | 'recreate_as_new',
    opts?: { keepOriginalTime?: boolean }
): Promise<{ newSeq?: number }> {
    if (!Number.isSafeInteger(outboxSeq) || outboxSeq <= 0) {
        throw new Error(`Invalid outboxSeq for resolveQuarantinedTask: ${String(outboxSeq)}`);
    }
    if (action !== 'already_on_web' && action !== 'recreate_as_new') {
        throw new Error(`Unknown quarantine resolution action: ${String(action)}`);
    }

    if (action === 'already_on_web') {
        await driver.withTransaction(async (tx) => {
            const rows = await tx.query<Record<string, unknown>>(
                'SELECT "last_error" FROM "outbox" WHERE "seq" = ?',
                [outboxSeq]
            );
            const row = rows[0];
            if (!row) {
                throw new Error(`Outbox row seq=${outboxSeq} does not exist`);
            }
            if (row['last_error'] !== 'epoch_reset_quarantine') {
                throw new Error(
                    `Outbox row seq=${outboxSeq} is not an unresolved epoch-reset quarantine row (last_error=${String(row['last_error'])})`
                );
            }
            await tx.run(
                'UPDATE "outbox" SET "last_error" = \'epoch_reset_resolved\', "pending_confirm" = 0, "updated_at" = ? WHERE "seq" = ?',
                [nowUnixSec(), outboxSeq]
            );
        });
        return {};
    }

    // Prepare pure payload / picture structures BEFORE opening the write transaction.
    const rows = await driver.query<Record<string, unknown>>(
        'SELECT "last_error", "payload", "offline_pictures_json" FROM "outbox" WHERE "seq" = ?',
        [outboxSeq]
    );
    const row = rows[0];
    if (!row) {
        throw new Error(`Outbox row seq=${outboxSeq} does not exist`);
    }
    if (row['last_error'] !== 'epoch_reset_quarantine') {
        throw new Error(
            `Outbox row seq=${outboxSeq} is not an unresolved epoch-reset quarantine row (last_error=${String(row['last_error'])})`
        );
    }

    const oldPayload = parseLegacyPayload(row['payload']);
    const timeSec = opts?.keepOriginalTime
        ? Number(oldPayload['time'])
        : Math.floor(Date.now() / 1000);
    const clientSessionId = globalThis.crypto.randomUUID();
    const newPayload = {
        ...oldPayload,
        time: timeSec,
        pictureIds: [],
        clientSessionId
    } as unknown as TransactionCreateRequest;
    const offlinePictures = buildReplacementPictures(row['offline_pictures_json']);

    const newSeq = await driver.withTransaction(async (tx): Promise<number> => {
        const checkRows = await tx.query<Record<string, unknown>>(
            'SELECT "last_error" FROM "outbox" WHERE "seq" = ?',
            [outboxSeq]
        );
        if (checkRows[0]?.['last_error'] !== 'epoch_reset_quarantine') {
            throw new Error(`Outbox row seq=${outboxSeq} quarantine marker changed before recreate`);
        }

        const created = await createLocalTransactionInTx(tx, {
            payload: newPayload,
            offlinePictures,
            overrideLocalTimeSec: timeSec
        });

        await tx.run(
            'UPDATE "outbox" SET "last_error" = \'epoch_reset_resolved\', "updated_at" = ? WHERE "seq" = ?',
            [nowUnixSec(), outboxSeq]
        );
        return created.seq;
    });

    return { newSeq };
}
