/**
 * D23 `failed` outbox retry (new `seq`, same `local_id`) and abandon (A09, plan D23 / §7.3 point 7).
 *
 * Hard invariants:
 * - `retryFailedOutboxItem` only accepts `outbox.status === 'failed'` AND `outbox.epoch === sync_state.epoch`.
 * - `abandonFailedOutboxItem` only accepts `outbox.status === 'failed'` (`unknown`/in-flight rows stay `pushed`
 *   and can never be retried or abandoned here, eliminating the abandon-in-flight race).
 * - Both run ALL reads/writes inside ONE `driver.withTransaction(async (tx) => ...)` using ONLY `tx.query` /
 *   `tx.run` (never `driver` directly, no nested `withTransaction`). Zero network I/O.
 * - Retry marks the OLD row `status = 'abandoned'`, `pending_confirm = 1`, `updated_at = now` (kept in `outbox`
 *   so `confirm.ignoredSeqs` cleans residual bucket objects and unassociated staging pictures), allocates
 *   `newSeq = max_issued_seq + 1` in `sync_state`, and INSERTs a NEW `outbox` row:
 *   same `local_id` / `related_local_id`, fresh `client_session_id` (and `payload.clientSessionId`),
 *   `payload.pictureIds = []`, `status = 'pending'`, `pushed_once = 0`, `retry_count = old + 1`,
 *   `last_error = NULL`, `req_time_sec = payload.time`, recomputed `payload_hash`, and picture `uploaded`
 *   flags reset to `false` (default assumes local staging files still exist; daemon reuses already-uploaded
 *   pictures by `key` via `uploaded_picture_map`). Local temporary `X1` (and `X2`) transaction rows are kept.
 * - Abandon physically deletes the temporary `transaction` rows (`X1`/`X2`), their `transaction_tag_index`,
 *   `transaction_notes`, `transaction_picture_info` and `id_map` rows, while KEEPING the old `outbox` row as
 *   `status = 'abandoned'`, `pending_confirm = 1` (`ignoredSeqs`). Local balance Σ drops immediately after commit.
 */

import { TransactionType } from '../../core/transaction.ts';
import { upsertRowQuery } from '../db/codec.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../db/driver.ts';
import { canonicalJson, sha256HexSync } from '../protocol/codec.ts';
import type { OfflinePictureLocalItem, RowData } from '../protocol/types.ts';
import { computeLocalTransactionTime, nextMainAndSecondLegTime } from '../repo/localTime.ts';
import { generateUuid } from './ids.ts';
import { buildLocalNotesRow } from './rows.ts';

/** Error `.code` thrown when retry is attempted on a non-`failed` or cross-epoch row. */
export const OUTBOX_NOT_RETRYABLE = 'OUTBOX_NOT_RETRYABLE';
/** Error `.code` thrown when abandon is attempted on a non-`failed` row. */
export const OUTBOX_NOT_ABANDONABLE = 'OUTBOX_NOT_ABANDONABLE';

export interface RetryFailedOutboxOverrides {
    /** Unix time in seconds (`0 < time < 1e11`), NOT milliseconds. */
    time?: number;
    utcOffset?: number;
    categoryId?: string;
    destinationAccountId?: string;
    comment?: string;
    notes?: string;
}

export interface RetryFailedOutboxOptions {
    /**
     * Optional custom mapper for parsed `offline_pictures_json` items.
     * Default resets every item's `uploaded` to `false` (re-PUT to same staging `key` is idempotent and
     * assumes local staging files still exist on disk; pass a mapper to preserve `uploaded = true` for items
     * whose local file was already verified missing by the caller).
     */
    resetPicturesUploaded?: (items: OfflinePictureLocalItem[]) => OfflinePictureLocalItem[];
    /** Unix seconds override for `updated_at`/`created_at` (defaults to current wall clock). */
    nowSec?: number;
}

const MAX_UNIX_TIME_SEC_EXCLUSIVE = 1e11;
const MAX_UTC_OFFSET_MINUTES = 840;

const SELECT_OUTBOX_BY_SEQ_SQL =
    'SELECT "seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", ' +
    '"status", "pushed_once", "payload", "payload_hash", "offline_pictures_json", ' +
    '"req_time_sec", "server_id", "related_server_id", "last_error", "retry_count", ' +
    '"pending_confirm", "created_at", "updated_at" ' +
    'FROM "outbox" WHERE "seq" = ?';

const SELECT_SYNC_STATE_SQL = 'SELECT "max_issued_seq", "epoch" FROM "sync_state" WHERE "id" = 1';

const UPDATE_SYNC_STATE_SEQ_SQL =
    'UPDATE "sync_state" SET "max_issued_seq" = ?, "updated_at" = ? WHERE "id" = 1';

const MARK_OUTBOX_ABANDONED_SQL =
    'UPDATE "outbox" SET "status" = \'abandoned\', "pending_confirm" = 1, "updated_at" = ? WHERE "seq" = ?';

const OUTBOX_INSERT_SQL =
    'INSERT INTO "outbox" (' +
    '"seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", ' +
    '"status", "pushed_once", "payload", "payload_hash", "offline_pictures_json", ' +
    '"req_time_sec", "server_id", "related_server_id", "last_error", "retry_count", ' +
    '"pending_confirm", "created_at", "updated_at"' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

const SELECT_TX_ROW_SQL = 'SELECT "transaction_id", "uid" FROM "transaction" WHERE "transaction_id" = ?';

function codedError(message: string, code: string): Error {
    return Object.assign(new Error(message), { code });
}

function assertSeq(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq <= 0) {
        throw new Error(`seq must be a positive integer, got ${String(seq)}`);
    }
}

function assertUnixTimeSec(value: unknown): number {
    const n = typeof value === 'number' ? value : Number.NaN;
    if (!Number.isInteger(n) || n <= 0 || n >= MAX_UNIX_TIME_SEC_EXCLUSIVE) {
        throw new Error(
            `Retry payload.time must be an integer Unix time in seconds with 0 < time < 1e11 (milliseconds rejected), got ${String(value)}`
        );
    }
    return n;
}

function nonEmptyStringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
}

function parseOfflinePictures(raw: string | null): OfflinePictureLocalItem[] {
    if (raw === null || raw.trim() === '') {
        return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
        throw new Error('outbox.offline_pictures_json must be a JSON array or null');
    }
    return parsed.map((item) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error('outbox.offline_pictures_json contains a non-object picture item');
        }
        const rec = item as Record<string, unknown>;
        return {
            key: String(rec['key'] ?? ''),
            sha256: String(rec['sha256'] ?? ''),
            ext: String(rec['ext'] ?? ''),
            clientSessionId: String(rec['clientSessionId'] ?? ''),
            localPath: String(rec['localPath'] ?? ''),
            uploaded: Boolean(rec['uploaded'])
        };
    });
}

function applyOverridesToPayload(
    base: Record<string, unknown>,
    overrides: RetryFailedOutboxOverrides | undefined,
    newClientSessionId: string
): Record<string, unknown> {
    const next: Record<string, unknown> = { ...base };
    if (overrides !== undefined) {
        const keys: readonly (keyof RetryFailedOutboxOverrides)[] = [
            'time',
            'utcOffset',
            'categoryId',
            'destinationAccountId',
            'comment',
            'notes'
        ];
        for (const key of keys) {
            const val = overrides[key];
            if (val !== undefined) {
                next[key] = val;
            }
        }
    }
    next['time'] = assertUnixTimeSec(next['time']);
    if (next['utcOffset'] !== undefined) {
        const off = Number(next['utcOffset']);
        if (!Number.isInteger(off) || Math.abs(off) > MAX_UTC_OFFSET_MINUTES) {
            throw new Error(`Invalid utcOffset on retry: expected integer minutes in [-840, 840], got ${String(next['utcOffset'])}`);
        }
    }
    next['pictureIds'] = [];
    next['clientSessionId'] = newClientSessionId;
    return next;
}

interface SyncStateRow {
    maxIssuedSeq: number;
    epoch: number;
}

async function readSyncStateInTx(tx: SqliteTx): Promise<SyncStateRow> {
    const rows = await tx.query<Record<string, unknown>>(SELECT_SYNC_STATE_SQL);
    const row = rows[0];
    if (!row) {
        throw new Error('sync_state singleton row (id = 1) is missing; run openAndMigrate first');
    }
    const maxIssuedSeq = Number(row['max_issued_seq']);
    const epoch = Number(row['epoch']);
    if (!Number.isSafeInteger(maxIssuedSeq) || maxIssuedSeq < 0 || !Number.isSafeInteger(epoch) || epoch <= 0) {
        throw new Error(`Invalid sync_state values: max_issued_seq=${String(row['max_issued_seq'])}, epoch=${String(row['epoch'])}`);
    }
    return { maxIssuedSeq, epoch };
}

async function updateLocalTempRowsForRetryInTx(
    tx: SqliteTx,
    localId: string,
    relatedLocalId: string | null,
    payloadObj: Record<string, unknown>,
    timeSec: number,
    overrides: RetryFailedOutboxOverrides | undefined,
    nowSec: number
): Promise<void> {
    const mainRows = await tx.query<Record<string, unknown>>(SELECT_TX_ROW_SQL, [localId]);
    const mainRow = mainRows[0];
    if (!mainRow) {
        // Rebuild / ack race or manually cleaned temp row: nothing local to refresh (outbox payload still updated).
        return;
    }

    const uid = String(mainRow['uid'] ?? '0');
    const x2Id = nonEmptyStringOrNull(relatedLocalId);
    const secondRows = x2Id !== null
        ? await tx.query<Record<string, unknown>>(SELECT_TX_ROW_SQL, [x2Id])
        : [];
    const hasSecondRow = secondRows[0] !== undefined;

    let mainTime: number;
    let secondLegTime: number | null = null;
    if (hasSecondRow && Number(payloadObj['type']) === TransactionType.Transfer) {
        const pair = await nextMainAndSecondLegTime(tx, timeSec);
        mainTime = pair.mainTime;
        secondLegTime = pair.secondLegTime;
    } else {
        mainTime = await computeLocalTransactionTime(tx, timeSec);
    }
    if (Math.floor(mainTime / 1000) !== timeSec ||
        (secondLegTime !== null && Math.floor(secondLegTime / 1000) !== timeSec)) {
        throw new Error('Internal error: recomputed retry local transaction_time escaped timeSec window');
    }

    const mainSet: string[] = ['"transaction_time" = ?', '"updated_unix_time" = ?'];
    const mainParams: SqlValue[] = [mainTime, nowSec];
    if (overrides?.categoryId !== undefined) {
        mainSet.push('"category_id" = ?');
        mainParams.push(String(payloadObj['categoryId']));
    }
    if (overrides?.utcOffset !== undefined) {
        mainSet.push('"timezone_utc_offset" = ?');
        mainParams.push(Number(payloadObj['utcOffset']));
    }
    if (overrides?.comment !== undefined) {
        mainSet.push('"comment" = ?');
        mainParams.push(String(payloadObj['comment'] ?? ''));
    }
    if (overrides?.destinationAccountId !== undefined && Number(payloadObj['type']) === TransactionType.Transfer) {
        mainSet.push('"related_account_id" = ?');
        mainParams.push(String(payloadObj['destinationAccountId']));
    }
    mainParams.push(localId);
    await tx.run(`UPDATE "transaction" SET ${mainSet.join(', ')} WHERE "transaction_id" = ?`, mainParams);

    if (x2Id !== null && hasSecondRow && secondLegTime !== null) {
        const secondSet: string[] = ['"transaction_time" = ?', '"updated_unix_time" = ?'];
        const secondParams: SqlValue[] = [secondLegTime, nowSec];
        if (overrides?.categoryId !== undefined) {
            secondSet.push('"category_id" = ?');
            secondParams.push(String(payloadObj['categoryId']));
        }
        if (overrides?.utcOffset !== undefined) {
            secondSet.push('"timezone_utc_offset" = ?');
            secondParams.push(Number(payloadObj['utcOffset']));
        }
        if (overrides?.comment !== undefined) {
            secondSet.push('"comment" = ?');
            secondParams.push(String(payloadObj['comment'] ?? ''));
        }
        secondParams.push(x2Id);
        await tx.run(`UPDATE "transaction" SET ${secondSet.join(', ')} WHERE "transaction_id" = ?`, secondParams);
    }

    await tx.run(
        'UPDATE "transaction_tag_index" SET "transaction_time" = ?, "updated_unix_time" = ? WHERE "transaction_id" = ?',
        [mainTime, nowSec, localId]
    );

    if (overrides?.notes !== undefined) {
        const notesText = String(overrides.notes);
        if (notesText.length === 0) {
            await tx.run('DELETE FROM "transaction_notes" WHERE "transaction_id" = ?', [localId]);
        } else {
            const notesRow: RowData = buildLocalNotesRow({
                transactionId: localId,
                content: notesText,
                uid,
                nowSec
            });
            const stmt = upsertRowQuery('transaction_notes', notesRow);
            await tx.run(stmt.sql, stmt.params);
        }
    }
}

/**
 * Retries a `failed` outbox row by abandoning the old `seq` (`pending_confirm = 1`) and inserting a new
 * `pending` row with `seq = max_issued_seq + 1`, a fresh `client_session_id`, and the SAME `local_id` /
 * `related_local_id`. Rejects non-`failed` statuses (e.g. `pending`/`pushed`/`abandoned`/`acked`) and rows
 * whose `epoch` differs from `sync_state.epoch`.
 */
export async function retryFailedOutboxItem(
    driver: SqliteDriver,
    seq: number,
    overrides?: RetryFailedOutboxOverrides,
    options?: RetryFailedOutboxOptions
): Promise<{ newSeq: number }> {
    assertSeq(seq);
    const rawOverrides: unknown = overrides;
    if (rawOverrides !== undefined && (rawOverrides === null || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides))) {
        throw new Error('Retry overrides must be an object when provided');
    }

    return driver.withTransaction(async (tx) => {
        const rows = await tx.query<Record<string, unknown>>(SELECT_OUTBOX_BY_SEQ_SQL, [seq]);
        const row = rows[0];
        if (!row) {
            throw codedError(`Outbox row seq=${seq} does not exist and cannot be retried`, OUTBOX_NOT_RETRYABLE);
        }
        if (String(row['status']) !== 'failed') {
            throw codedError(
                `Outbox row seq=${seq} has status '${String(row['status'])}'; only 'failed' rows can be retried`,
                OUTBOX_NOT_RETRYABLE
            );
        }

        const sync = await readSyncStateInTx(tx);
        const rowEpoch = Number(row['epoch']);
        if (rowEpoch !== sync.epoch) {
            throw codedError(
                `Outbox row seq=${seq} epoch (${rowEpoch}) does not match current sync_state.epoch (${sync.epoch})`,
                OUTBOX_NOT_RETRYABLE
            );
        }

        const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
        if (!Number.isInteger(nowSec) || nowSec < 0) {
            throw new Error(`Invalid nowSec: expected non-negative integer, got ${String(nowSec)}`);
        }

        const parsedPayload: unknown = JSON.parse(String(row['payload']));
        if (parsedPayload === null || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
            throw new Error(`Outbox row seq=${seq} payload is not a JSON object`);
        }
        const newClientSessionId = generateUuid();
        const payloadObj = applyOverridesToPayload(
            parsedPayload as Record<string, unknown>,
            overrides,
            newClientSessionId
        );
        const timeSec = payloadObj['time'] as number;
        const payloadJson = JSON.stringify(payloadObj);
        const payloadHash = sha256HexSync(canonicalJson(payloadObj));

        const pictures = parseOfflinePictures(nonEmptyStringOrNull(row['offline_pictures_json']));
        const defaultReset = pictures.map((item): OfflinePictureLocalItem => ({ ...item, uploaded: false }));
        const nextPictures = options?.resetPicturesUploaded
            ? options.resetPicturesUploaded(defaultReset.map((item) => ({ ...item })))
            : defaultReset;
        const offlinePicturesJson = JSON.stringify(nextPictures);

        // 1. Abandon old row in place (kept for confirm.ignoredSeqs).
        await tx.run(MARK_OUTBOX_ABANDONED_SQL, [nowSec, seq]);

        // 2. Allocate and persist new seq high-water.
        const newSeq = sync.maxIssuedSeq + 1;
        await tx.run(UPDATE_SYNC_STATE_SEQ_SQL, [newSeq, nowSec]);

        // 3. Insert new pending outbox row reusing local_id / related_local_id / op / epoch.
        const retryCount = Number(row['retry_count'] ?? 0);
        const localId = String(row['local_id']);
        const relatedLocalId = nonEmptyStringOrNull(row['related_local_id']);
        const outboxParams: SqlValue[] = [
            newSeq,
            sync.epoch,
            String(row['op']),
            localId,
            relatedLocalId,
            newClientSessionId,
            'pending',
            0,
            payloadJson,
            payloadHash,
            offlinePicturesJson,
            timeSec,
            null,
            null,
            null,
            Number.isSafeInteger(retryCount) && retryCount >= 0 ? retryCount + 1 : 1,
            0,
            nowSec,
            nowSec
        ];
        await tx.run(OUTBOX_INSERT_SQL, outboxParams);

        // 4. Refresh existing local temporary transaction rows (never recreate with new IDs).
        await updateLocalTempRowsForRetryInTx(tx, localId, relatedLocalId, payloadObj, timeSec, overrides, nowSec);

        return { newSeq };
    });
}

/**
 * Abandons a `failed` outbox row: physically deletes its temporary `transaction` legs (`local_id` and
 * `related_local_id`), `transaction_tag_index`, `transaction_notes`, `transaction_picture_info` and
 * `id_map` rows so local balance Σ drops immediately, and marks the `outbox` row itself `abandoned` with
 * `pending_confirm = 1` (kept until confirmed so `confirm.ignoredSeqs` is sent).
 */
export async function abandonFailedOutboxItem(driver: SqliteDriver, seq: number): Promise<void> {
    assertSeq(seq);

    await driver.withTransaction(async (tx) => {
        const rows = await tx.query<Record<string, unknown>>(SELECT_OUTBOX_BY_SEQ_SQL, [seq]);
        const row = rows[0];
        if (!row) {
            throw codedError(`Outbox row seq=${seq} does not exist and cannot be abandoned`, OUTBOX_NOT_ABANDONABLE);
        }
        if (String(row['status']) !== 'failed') {
            throw codedError(
                `Outbox row seq=${seq} has status '${String(row['status'])}'; only 'failed' rows can be abandoned`,
                OUTBOX_NOT_ABANDONABLE
            );
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const localId = String(row['local_id']);
        const relatedLocalId = nonEmptyStringOrNull(row['related_local_id']);
        const tempIds: string[] = [localId];
        if (relatedLocalId !== null && relatedLocalId !== localId) {
            tempIds.push(relatedLocalId);
        }
        const inPlaceholders = tempIds.map(() => '?').join(', ');
        const params: SqlValue[] = [...tempIds];

        await tx.run(`DELETE FROM "transaction" WHERE "transaction_id" IN (${inPlaceholders})`, params);
        await tx.run(`DELETE FROM "transaction_tag_index" WHERE "transaction_id" IN (${inPlaceholders})`, params);
        await tx.run(`DELETE FROM "transaction_notes" WHERE "transaction_id" IN (${inPlaceholders})`, params);
        await tx.run(`DELETE FROM "transaction_picture_info" WHERE "transaction_id" IN (${inPlaceholders})`, params);
        await tx.run(`DELETE FROM "id_map" WHERE "local_id" IN (${inPlaceholders})`, params);

        await tx.run(MARK_OUTBOX_ABANDONED_SQL, [nowSec, seq]);
    });
}
