/**
 * 情形 A (full SQLite file restore) alignment and manual orphan-ack reconciliation helpers (A22).
 *
 * Plan references: §8.4.2 lines 900–910. All bucket keys are RELATIVE keys. Manual actions are
 * strictly user-triggered and atomic; listing functions are read-only and never auto-bind or delete.
 */

import type { SqliteDriver, SqliteTx, SqlValue } from '../db/driver.ts';
import { ackKey, outboxKey } from '../protocol/codec.ts';
import { isS3StatusError } from './s3Types.ts';
import { fetchManifest } from './bootstrap.ts';
import { recoverMaxIssuedSeq } from './seqRecovery.ts';
import type { BucketListGetS3, S3Getter } from './seqRecovery.ts';

export interface RecoverAfterFullDbRestoreResult {
    epochMismatch: boolean;
    maxIssuedSeq: number;
}

export interface OrphanPushedCandidate {
    seq: number;
    localId: string;
    payload: Record<string, unknown>;
}

export interface CloudRestoredOutboxTask {
    seq: number;
    status: string;
    localId: string;
    payload: Record<string, unknown>;
    last_error: string | null;
}

function nowUnixSec(): number {
    return Math.floor(Date.now() / 1000);
}

async function readLocalSyncState(driver: SqliteDriver): Promise<{ epoch: number; maxIssuedSeq: number; deviceId: string }> {
    const rows = await driver.query<Record<string, unknown>>(
        'SELECT "epoch", "max_issued_seq", "device_id" FROM "sync_state" WHERE "id" = 1'
    );
    return {
        epoch: Number(rows[0]?.['epoch'] ?? 1),
        maxIssuedSeq: Number(rows[0]?.['max_issued_seq'] ?? 0),
        deviceId: String(rows[0]?.['device_id'] ?? '')
    };
}

/**
 * 情形 A full-database restore alignment:
 * - When `manifest.epoch !== sync_state.epoch`, returns `{ epochMismatch: true, maxIssuedSeq }` without
 *   touching deferred / temp transaction rows / outbox (caller should run `performEpochRebootstrap`).
 * - Otherwise raises `max_issued_seq` via A21 `recoverMaxIssuedSeq` and returns `{ epochMismatch: false, maxIssuedSeq }`,
 *   leaving `deferred_replay`, local temporary rows and `outbox` untouched.
 */
export async function recoverAfterFullDbRestore(
    driver: SqliteDriver,
    s3: BucketListGetS3,
    opts: { deviceId: string }
): Promise<RecoverAfterFullDbRestoreResult> {
    const local = await readLocalSyncState(driver);
    const manifest = await fetchManifest(s3);
    if (manifest.epoch !== local.epoch) {
        return { epochMismatch: true, maxIssuedSeq: local.maxIssuedSeq };
    }

    const maxIssuedSeq = await recoverMaxIssuedSeq(driver, s3, { deviceId: opts.deviceId });
    return { epochMismatch: false, maxIssuedSeq };
}

async function objectAbsentFromBucket(s3: S3Getter, key: string): Promise<boolean> {
    try {
        const res = await s3.getObject(key);
        return !res || !res.body || res.body.byteLength === 0;
    } catch (err) {
        if (isS3StatusError(err, 404)) {
            return true;
        }
        throw err;
    }
}

/**
 * Finds `status = 'pushed'` outbox rows whose `updated_at` is older than `now - (olderThanSec ?? 600)`
 * AND whose `outbox/<dev>/<seq>.json` AND `acks/<dev>/<seq>.json` objects BOTH do not exist in the bucket.
 * Read-only check: NEVER guesses bindings or modifies local rows.
 */
export async function listOrphanPushedCandidates(
    driver: SqliteDriver,
    s3: S3Getter,
    opts?: { olderThanSec?: number }
): Promise<OrphanPushedCandidate[]> {
    const olderThanSec = opts?.olderThanSec ?? 600;
    const cutoffSec = Math.floor(Date.now() / 1000) - olderThanSec;
    const state = await readLocalSyncState(driver);

    const rows = await driver.query<Record<string, unknown>>(
        'SELECT "seq", "local_id", "payload" FROM "outbox" ' +
        'WHERE "status" = \'pushed\' AND "updated_at" < ? ORDER BY "seq" ASC',
        [cutoffSec]
    );

    const candidates: OrphanPushedCandidate[] = [];
    for (const row of rows) {
        const seq = Number(row['seq']);
        const outboxMissing = await objectAbsentFromBucket(s3, outboxKey(state.deviceId, seq));
        if (!outboxMissing) {
            continue;
        }
        const ackMissing = await objectAbsentFromBucket(s3, ackKey(state.deviceId, seq));
        if (!ackMissing) {
            continue;
        }

        const parsedPayload: unknown = JSON.parse(String(row['payload']));
        candidates.push({
            seq,
            localId: String(row['local_id']),
            payload: parsedPayload !== null && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)
                ? (parsedPayload as Record<string, unknown>)
                : {}
        });
    }
    return candidates;
}

function collectNegativeTempIds(localId: string, relatedLocalId: string | null): string[] {
    const ids: string[] = [];
    for (const id of [localId, relatedLocalId]) {
        if (id === null || id === undefined || String(id) === '') {
            continue;
        }
        const s = String(id);
        if (!/^-\d+$/.test(s) || BigInt(s) >= 0n) {
            throw new Error(`Refusing to delete non-temporary non-negative transaction id "${s}"`);
        }
        if (!ids.includes(s)) {
            ids.push(s);
        }
    }
    return ids;
}

async function deleteTempTransactionsAndChildren(tx: SqliteTx, tempIds: string[]): Promise<void> {
    if (tempIds.length === 0) {
        return;
    }
    const placeholders = tempIds.map(() => '?').join(', ');
    const params: SqlValue[] = [...tempIds];
    for (const table of ['transaction_tag_index', 'transaction_notes', 'transaction_picture_info', 'transaction']) {
        await tx.run(`DELETE FROM "${table}" WHERE "transaction_id" IN (${placeholders})`, params);
    }
}

/**
 * Manually binds a local outbox task to an already-existing positive server transaction `chosenServerId`.
 * In ONE transaction:
 * - Verifies outbox row exists and is NOT `abandoned`, and local `transaction` contains `chosenServerId`
 *   (throws with "pull changes first" hint otherwise).
 * - Deletes ONLY the negative temporary `X1`/`X2` transaction rows and their child rows (never touches `Y1`/`Y2`).
 * - Upserts `id_map` mapping temp main `local_id` -> `chosenServerId`.
 * - Marks outbox `status='acked'`, `server_id=chosenServerId`, `pending_confirm=0`, `last_error=NULL`.
 * Idempotent on re-invocation with the same `chosenServerId`.
 */
export async function bindExistingServerTransaction(
    driver: SqliteDriver,
    outboxSeq: number,
    chosenServerId: string
): Promise<void> {
    const serverId = String(chosenServerId ?? '').trim();
    if (!/^\d+$/.test(serverId) || BigInt(serverId) <= 0n) {
        throw new Error(`chosenServerId must be a positive server transaction ID string, got "${String(chosenServerId)}"`);
    }

    await driver.withTransaction(async (tx) => {
        const outboxRows = await tx.query<Record<string, unknown>>(
            'SELECT "status", "local_id", "related_local_id" FROM "outbox" WHERE "seq" = ?',
            [outboxSeq]
        );
        const outboxRow = outboxRows[0];
        if (!outboxRow) {
            throw new Error(`Outbox row seq=${outboxSeq} does not exist`);
        }
        if (outboxRow['status'] === 'abandoned') {
            throw new Error(`Outbox row seq=${outboxSeq} is abandoned and cannot be bound`);
        }

        const serverRows = await tx.query<Record<string, unknown>>(
            'SELECT CAST("transaction_id" AS TEXT) AS "transaction_id", "transaction_time" FROM "transaction" WHERE "transaction_id" = ?',
            [serverId]
        );
        const serverRow = serverRows[0];
        if (!serverRow) {
            throw new Error(
                `Server transaction "${serverId}" does not exist locally; please pull changes (先拉取 changes) before binding`
            );
        }

        const localId = String(outboxRow['local_id']);
        const relatedRaw = outboxRow['related_local_id'];
        const relatedLocalId = relatedRaw === null || relatedRaw === undefined || String(relatedRaw) === ''
            ? null
            : String(relatedRaw);
        const tempIds = collectNegativeTempIds(localId, relatedLocalId);
        await deleteTempTransactionsAndChildren(tx, tempIds);

        const nowSec = nowUnixSec();
        const y1Time = Number(serverRow['transaction_time']);
        await tx.run(
            'INSERT INTO "id_map" ("local_id", "server_id", "related_local_id", "related_server_id", ' +
            '"server_transaction_time", "related_server_transaction_time", "acked_at") VALUES (?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT ("local_id") DO UPDATE SET "server_id" = excluded."server_id", ' +
            '"related_local_id" = excluded."related_local_id", "server_transaction_time" = excluded."server_transaction_time", ' +
            '"acked_at" = excluded."acked_at"',
            [localId, serverId, relatedLocalId, null, Number.isFinite(y1Time) ? y1Time : null, null, nowSec]
        );

        await tx.run(
            'UPDATE "outbox" SET "status" = \'acked\', "server_id" = ?, "pending_confirm" = 0, "last_error" = NULL, "updated_at" = ? WHERE "seq" = ?',
            [serverId, nowSec, outboxSeq]
        );
    });
}

/**
 * After the user verified on the web that the transaction was NOT recorded, manually discards the
 * orphan `pushed` outbox task: deletes local negative temp rows (+ child rows and `id_map` rows) and
 * marks the outbox row `status='abandoned'`, `pending_confirm=0`, `last_error='manual_discarded'`.
 */
export async function discardOrphanPushedOutbox(
    driver: SqliteDriver,
    outboxSeq: number
): Promise<void> {
    await driver.withTransaction(async (tx) => {
        const outboxRows = await tx.query<Record<string, unknown>>(
            'SELECT "status", "local_id", "related_local_id" FROM "outbox" WHERE "seq" = ?',
            [outboxSeq]
        );
        const outboxRow = outboxRows[0];
        if (!outboxRow) {
            throw new Error(`Outbox row seq=${outboxSeq} does not exist`);
        }

        const localId = String(outboxRow['local_id']);
        const relatedRaw = outboxRow['related_local_id'];
        const relatedLocalId = relatedRaw === null || relatedRaw === undefined || String(relatedRaw) === ''
            ? null
            : String(relatedRaw);
        const tempIds = collectNegativeTempIds(localId, relatedLocalId);
        await deleteTempTransactionsAndChildren(tx, tempIds);

        if (tempIds.length > 0) {
            const placeholders = tempIds.map(() => '?').join(', ');
            await tx.run(`DELETE FROM "id_map" WHERE "local_id" IN (${placeholders})`, [...tempIds]);
        }

        await tx.run(
            'UPDATE "outbox" SET "status" = \'abandoned\', "pending_confirm" = 0, "last_error" = \'manual_discarded\', "updated_at" = ? WHERE "seq" = ?',
            [nowUnixSec(), outboxSeq]
        );
    });
}

/**
 * Lists local `outbox` rows with `status IN ('pending','pushed','failed')` whose `local_id` has NO
 * corresponding temporary row in local `transaction` — i.e. tasks restored from the bucket during
 * 情形 B rebuild (or otherwise lacking a local mirror leg). Display-only; excluded from local Σ.
 */
export async function listCloudRestoredOutboxTasks(driver: SqliteDriver): Promise<CloudRestoredOutboxTask[]> {
    const rows = await driver.query<Record<string, unknown>>(
        'SELECT o."seq", o."status", o."local_id", o."payload", o."last_error" ' +
        'FROM "outbox" o LEFT JOIN "transaction" t ON CAST(t."transaction_id" AS TEXT) = o."local_id" ' +
        'WHERE o."status" IN (\'pending\', \'pushed\', \'failed\') AND t."transaction_id" IS NULL ' +
        'ORDER BY o."seq" ASC'
    );

    return rows.map(row => {
        const parsed: unknown = JSON.parse(String(row['payload']));
        const rawErr = row['last_error'];
        return {
            seq: Number(row['seq']),
            status: String(row['status']),
            localId: String(row['local_id']),
            payload: parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : {},
            last_error: rawErr === null || rawErr === undefined ? null : String(rawErr)
        };
    });
}
