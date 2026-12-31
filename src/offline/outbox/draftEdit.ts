/**
 * Offline local draft modification and deletion before first push (A08, task lines 466–486, plan §7.3).
 *
 * Hard invariants:
 * - Only un-pushed, current-epoch drafts are editable/deletable: `outbox` row must have
 *   `status = 'pending'`, `pushed_once = 0`, `local_id` matching `/^-\d+$/`, and `epoch` equal to
 *   `sync_state.epoch` (`id = 1`). Otherwise throws an error with `code === 'DRAFT_NOT_EDITABLE'`.
 * - All writes run inside ONE `driver.withTransaction(async (tx) => ...)` and use ONLY `tx.query` /
 *   `tx.run` (NEVER `driver.query` / `driver.run` / nested `withTransaction`). Zero network I/O.
 * - Modification updates the SAME `outbox` row (`seq`, `local_id`, `client_session_id`, `pushed_once = 0`,
 *   `status = 'pending'`, `created_at` never change). `payload` is the create-payload shape (no `id`,
 *   `pictureIds: []`, `time` in Unix seconds, `clientSessionId` = outbox `client_session_id`) and
 *   `payload_hash = sha256HexSync(canonicalJson(payloadObj))` — exact formula from `create.ts`.
 * - `deleteLocalDraft` physically DELETEs the `outbox` row itself (never `abandoned`, never `pending_confirm`),
 *   plus both transaction legs and their tag/notes/picture_info/id_map local traces in the same tx.
 */

import { TransactionType } from '../../core/transaction.ts';
import type { TransactionCreateRequest, TransactionModifyRequest } from '../../models/transaction.ts';
import {
    decodeRawRowToRowData,
    selectAllRowsSql,
    selectRowByIdSql,
    upsertRowQuery
} from '../db/codec.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../db/driver.ts';
import { parseLocalPictureItems } from '../pictures/uploadQueue.ts';
import { canonicalJson, sha256HexSync } from '../protocol/codec.ts';
import type { OfflinePictureLocalItem, RowData } from '../protocol/types.ts';
import { computeLocalTransactionTime, nextMainAndSecondLegTime } from '../repo/localTime.ts';
import { validateLocalCreateInput } from './create.ts';
import { nextNegativeId, nextNegativeIds } from './ids.ts';
import {
    buildLocalMainRow,
    buildLocalNotesRow,
    buildLocalTagIndexRows,
    buildLocalTransferSecondRow,
    createDefaultRowData
} from './rows.ts';

/** Error `.code` thrown when a draft is not an editable current-epoch un-pushed local draft. */
export const DRAFT_NOT_EDITABLE = 'DRAFT_NOT_EDITABLE';

const NEGATIVE_LOCAL_ID_RE = /^-\d+$/;

const SELECT_EDITABLE_OUTBOX_SQL =
    'SELECT "seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", ' +
    '"status", "pushed_once", "payload", "payload_hash", "offline_pictures_json", ' +
    '"req_time_sec", "server_id", "related_server_id", "last_error", "retry_count", ' +
    '"pending_confirm", "created_at", "updated_at" ' +
    'FROM "outbox" WHERE "local_id" = ? AND "status" = \'pending\' AND "pushed_once" = 0 ' +
    'ORDER BY "seq" ASC';

const SELECT_SYNC_EPOCH_SQL = 'SELECT "epoch" FROM "sync_state" WHERE "id" = 1';

const SELECT_ACCOUNT_SQL = 'SELECT "account_id" FROM "account" WHERE "account_id" = ? AND "deleted" = 0';
const SELECT_CATEGORY_SQL =
    'SELECT "category_id" FROM "transaction_category" WHERE "category_id" = ? AND "deleted" = 0';

const SELECT_ACTIVE_MAIN_TX_SQL =
    `${selectAllRowsSql('transaction')} WHERE "transaction_id" = ? AND "deleted" = 0`;

const UPDATE_DRAFT_OUTBOX_SQL =
    'UPDATE "outbox" SET "op" = ?, "related_local_id" = ?, "payload" = ?, "payload_hash" = ?, ' +
    '"offline_pictures_json" = ?, "req_time_sec" = ?, "updated_at" = ? ' +
    'WHERE "seq" = ? AND "local_id" = ?';

/**
 * Typed view of the `outbox` row returned by `assertDraftEditableInTx` so callers can reuse it
 * without re-querying inside the same transaction.
 */
export interface LocalDraftOutboxRow {
    seq: number;
    epoch: number;
    op: string;
    local_id: string;
    related_local_id: string | null;
    client_session_id: string;
    status: string;
    pushed_once: number;
    /** Raw JSON string of `outbox.payload`. */
    payload: string;
    payload_hash: string;
    offline_pictures_json: string | null;
    req_time_sec: number;
    server_id: string | null;
    related_server_id: string | null;
    last_error: string | null;
    retry_count: number;
    pending_confirm: number;
    created_at: number;
    updated_at: number;
}

/** Error class carrying `code === DRAFT_NOT_EDITABLE`. */
export interface DraftNotEditableError extends Error {
    code: typeof DRAFT_NOT_EDITABLE;
}

function createDraftNotEditableError(message: string): DraftNotEditableError {
    return Object.assign(new Error(message), { code: DRAFT_NOT_EDITABLE as typeof DRAFT_NOT_EDITABLE });
}

function nullableString(value: unknown): string | null {
    return value === null || value === undefined ? null : String(value);
}

/**
 * Validates that `localId` is an editable local draft main-leg ID on `tx` ONLY:
 * - matches `/^-\d+$/`
 * - exists in `outbox` with `status = 'pending'` and `pushed_once = 0`
 * - its `epoch` equals current `sync_state.epoch` (`id = 1`)
 *
 * Throws an error with `.code === DRAFT_NOT_EDITABLE` on any mismatch. Returns the typed `outbox` row.
 * NEVER falls back to network/server calls and NEVER queries through `driver`.
 */
export async function assertDraftEditableInTx(
    tx: SqliteTx,
    localId: string
): Promise<LocalDraftOutboxRow> {
    if (typeof localId !== 'string' || !NEGATIVE_LOCAL_ID_RE.test(localId)) {
        throw createDraftNotEditableError(
            `Draft ${JSON.stringify(localId)} is not a negative local temporary transaction ID`
        );
    }

    const outboxRows = await tx.query<Record<string, unknown>>(SELECT_EDITABLE_OUTBOX_SQL, [localId]);
    const raw = outboxRows[0];
    if (!raw) {
        throw createDraftNotEditableError(
            `Draft ${localId} has no pending outbox row with pushed_once = 0`
        );
    }

    const syncRows = await tx.query<Record<string, unknown>>(SELECT_SYNC_EPOCH_SQL);
    const syncEpochRaw = syncRows[0]?.['epoch'];
    const syncEpoch = syncEpochRaw === null || syncEpochRaw === undefined ? Number.NaN : Number(syncEpochRaw);
    const rowEpoch = Number(raw['epoch']);
    if (!Number.isSafeInteger(syncEpoch) || rowEpoch !== syncEpoch) {
        throw createDraftNotEditableError(
            `Draft ${localId} outbox epoch (${String(raw['epoch'])}) does not match current sync_state.epoch (${String(syncEpochRaw)})`
        );
    }

    return {
        seq: Number(raw['seq']),
        epoch: rowEpoch,
        op: String(raw['op'] ?? ''),
        local_id: String(raw['local_id']),
        related_local_id: nullableString(raw['related_local_id']),
        client_session_id: String(raw['client_session_id'] ?? ''),
        status: String(raw['status'] ?? ''),
        pushed_once: Number(raw['pushed_once'] ?? 0),
        payload: String(raw['payload'] ?? ''),
        payload_hash: String(raw['payload_hash'] ?? ''),
        offline_pictures_json: nullableString(raw['offline_pictures_json']),
        req_time_sec: Number(raw['req_time_sec'] ?? 0),
        server_id: nullableString(raw['server_id']),
        related_server_id: nullableString(raw['related_server_id']),
        last_error: nullableString(raw['last_error']),
        retry_count: Number(raw['retry_count'] ?? 0),
        pending_confirm: Number(raw['pending_confirm'] ?? 0),
        created_at: Number(raw['created_at'] ?? 0),
        updated_at: Number(raw['updated_at'] ?? 0)
    };
}

function nonEmptyNullableId(value: string | null): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
}

/** Builds the `TransactionCreateRequest` shape from a modify request (omits `id`, forces `pictureIds: []`). */
function toCreatePayloadShape(
    req: TransactionModifyRequest,
    clientSessionId: string,
    notesText: string
): TransactionCreateRequest {
    const withoutId: Record<string, unknown> = { ...(req as unknown as Record<string, unknown>) };
    delete withoutId['id'];
    withoutId['time'] = Number(req.time);
    withoutId['tagIds'] = Array.isArray(req.tagIds) ? req.tagIds : [];
    withoutId['pictureIds'] = [];
    withoutId['notes'] = notesText;
    withoutId['clientSessionId'] = clientSessionId;
    return withoutId as unknown as TransactionCreateRequest;
}

async function assertForeignKeysInTx(tx: SqliteTx, payload: TransactionCreateRequest): Promise<void> {
    const sourceAccountId = String(payload.sourceAccountId);
    const sourceRows = await tx.query<Record<string, unknown>>(SELECT_ACCOUNT_SQL, [sourceAccountId]);
    if (sourceRows.length === 0) {
        throw new Error(`sourceAccountId "${sourceAccountId}" does not exist in local mirror or is deleted`);
    }

    if (Number(payload.type) === TransactionType.Transfer) {
        const destinationAccountId = String(payload.destinationAccountId);
        const destRows = await tx.query<Record<string, unknown>>(SELECT_ACCOUNT_SQL, [destinationAccountId]);
        if (destRows.length === 0) {
            throw new Error(`destinationAccountId "${destinationAccountId}" does not exist in local mirror or is deleted`);
        }
    }

    const categoryId = String(payload.categoryId);
    if (categoryId === '' || categoryId === '0') {
        throw new Error(`Invalid categoryId for local draft edit: expected non-zero decimal string, got ${categoryId}`);
    }
    const catRows = await tx.query<Record<string, unknown>>(SELECT_CATEGORY_SQL, [categoryId]);
    if (catRows.length === 0) {
        throw new Error(`categoryId "${categoryId}" does not exist in local mirror or is deleted`);
    }
}

async function readActiveMainRowInTx(tx: SqliteTx, localId: string): Promise<RowData | null> {
    const rows = await tx.query<Record<string, unknown>>(SELECT_ACTIVE_MAIN_TX_SQL, [localId]);
    const raw = rows[0];
    if (!raw) {
        return null;
    }
    return { ...createDefaultRowData('transaction'), ...decodeRawRowToRowData('transaction', raw) };
}

async function readTxRowByIdInTx(tx: SqliteTx, transactionId: string): Promise<RowData | null> {
    const rows = await tx.query<Record<string, unknown>>(selectRowByIdSql('transaction'), [transactionId]);
    const raw = rows[0];
    if (!raw) {
        return null;
    }
    return { ...createDefaultRowData('transaction'), ...decodeRawRowToRowData('transaction', raw) };
}

/**
 * Applies `req.notes` to `transaction_notes` on main leg `localId`.
 *
 * Notes semantics (`TransactionModifyRequest.notes` vs `toModifyRequest` in `src/models/transaction.ts`):
 * - `req.notes === undefined` → caller omitted notes: **preserve existing `transaction_notes` row untouched**
 *   (return its current text so the outbox create payload also keeps the preserved notes).
 * - `req.notes === ''` → explicit clear: **DELETE `transaction_notes` row** for `transaction_id = X1`.
 * - non-empty string → **upsert full `transaction_notes` row** via `createDefaultRowData` + `buildLocalNotesRow`
 *   (`content` written through `encodeRowDataToParams`/`upsertRowQuery` as UTF-8 BLOB, `deleted = false`).
 */
async function applyNotesInTx(
    tx: SqliteTx,
    localId: string,
    rawNotes: unknown,
    uid: string,
    nowSec: number
): Promise<string> {
    const oldNotesRaw = await tx.query<Record<string, unknown>>(
        selectRowByIdSql('transaction_notes'),
        [localId]
    );
    const oldNotesRow = oldNotesRaw[0]
        ? { ...createDefaultRowData('transaction_notes'), ...decodeRawRowToRowData('transaction_notes', oldNotesRaw[0]) }
        : null;
    const oldContent = oldNotesRow && oldNotesRow['deleted'] !== true && typeof oldNotesRow['content'] === 'string'
        ? oldNotesRow['content']
        : '';

    if (rawNotes === undefined) {
        return oldContent;
    }
    if (rawNotes === '') {
        await tx.run('DELETE FROM "transaction_notes" WHERE "transaction_id" = ?', [localId]);
        return '';
    }
    if (typeof rawNotes !== 'string') {
        throw new Error(`Invalid notes value: expected string or undefined, got ${typeof rawNotes}`);
    }

    const notesRow = buildLocalNotesRow({
        transactionId: localId,
        content: rawNotes,
        uid,
        nowSec
    });
    if (oldNotesRow) {
        notesRow['created_unix_time'] = oldNotesRow['created_unix_time'] ?? nowSec;
        notesRow['uid'] = oldNotesRow['uid'] ?? uid;
    }
    const stmt = upsertRowQuery('transaction_notes', notesRow);
    await tx.run(stmt.sql, stmt.params);
    return rawNotes;
}

/**
 * Modifies an existing un-pushed local draft atomically in ONE `withTransaction`.
 * Does NOT create a new `outbox` row or allocate a new `seq`/`client_session_id`; never touches network.
 */
export async function modifyLocalDraft(
    driver: SqliteDriver,
    req: TransactionModifyRequest,
    offlinePictures?: OfflinePictureLocalItem[]
): Promise<void> {
    if (req === null || typeof req !== 'object') {
        throw new Error('Invalid TransactionModifyRequest: expected object');
    }
    const rawNotes: unknown = req.notes;
    if (rawNotes !== undefined && typeof rawNotes !== 'string') {
        throw new Error(`Invalid notes value: expected string or undefined, got ${typeof rawNotes}`);
    }

    // Static (non-DB) validation identical to A06 create, BEFORE opening any transaction.
    const staticPayload = toCreatePayloadShape(req, 'draft-edit-static-validation', typeof rawNotes === 'string' ? rawNotes : '');
    validateLocalCreateInput({ payload: staticPayload });

    const localId = String(req.id);

    await driver.withTransaction(async (tx) => {
        // 1. Re-check editability on `tx` (pending, pushed_once=0, epoch match) and old main row existence.
        const outboxRow = await assertDraftEditableInTx(tx, localId);
        const oldMainRow = await readActiveMainRowInTx(tx, localId);
        if (!oldMainRow) {
            throw new Error(`Local draft main transaction row ${localId} does not exist or is deleted (deleted=1)`);
        }

        // 2. FK checks on `tx` BEFORE any write (source account, destination account for type 4, category).
        const draftClientSessionId = outboxRow.client_session_id;
        const createPayloadForRows = toCreatePayloadShape(req, draftClientSessionId, typeof rawNotes === 'string' ? rawNotes : '');
        await assertForeignKeysInTx(tx, createPayloadForRows);

        const oldRelatedLocalId = nonEmptyNullableId(outboxRow.related_local_id);
        const oldSecondRow = oldRelatedLocalId !== null
            ? await readTxRowByIdInTx(tx, oldRelatedLocalId)
            : null;

        const isTransfer = Number(req.type) === TransactionType.Transfer;
        const timeSec = Number(req.time);
        const nowSec = Math.floor(Date.now() / 1000);
        const uid = String(oldMainRow['uid'] ?? '0');

        // Compute fresh same-second slots on `tx` BEFORE upserting updated transaction rows:
        // `localTime.ts` queries MAX(transaction_time) over non-deleted rows in [timeSec*1000, (timeSec+1)*1000)
        // (including this draft's own old slot) and picks maxExisting + 1 (clamped to <= s*1000+999), so the new
        // mainTime (and secondLegTime = mainTime + 1 for transfers) never collides with this row's own old slot
        // and always satisfies Math.floor(transaction_time / 1000) === req.time.
        let mainTime: number;
        let secondLegTime: number | null = null;
        if (isTransfer) {
            const pair = await nextMainAndSecondLegTime(tx, timeSec);
            mainTime = pair.mainTime;
            secondLegTime = pair.secondLegTime;
        } else {
            mainTime = await computeLocalTransactionTime(tx, timeSec);
        }
        if (Math.floor(mainTime / 1000) !== timeSec ||
            (secondLegTime !== null && Math.floor(secondLegTime / 1000) !== timeSec)) {
            throw new Error('Internal error: recomputed local transaction_time escaped req.time second window');
        }

        // 3. Handle type transitions & write main / second leg rows.
        let newRelatedLocalId: string | null = null;
        if (isTransfer) {
            if (oldRelatedLocalId === null) {
                // Non-transfer -> transfer: X1 already exists in `transaction`, so nextNegativeId (MIN-1) is fresh.
                newRelatedLocalId = await nextNegativeId(tx, 'transaction', 'transaction_id');
            } else {
                // Transfer -> transfer: keep same X2 ID.
                newRelatedLocalId = oldRelatedLocalId;
            }
        } else if (oldRelatedLocalId !== null) {
            // Transfer -> non-transfer: physically delete old second leg X2.
            await tx.run('DELETE FROM "transaction" WHERE "transaction_id" = ?', [oldRelatedLocalId]);
        }

        const builtMain = buildLocalMainRow({
            localId,
            relatedLocalId: newRelatedLocalId,
            payload: createPayloadForRows,
            localTime: mainTime,
            nowSec,
            uid
        });
        const mainRow: RowData = { ...createDefaultRowData('transaction'), ...builtMain };
        // Preserve identity/creation metadata from old row; `buildLocalMainRow` already set A06 conventions for
        // type/account_id/related_account_id/amount/related_account_amount/category_id/comment/hide_amount/
        // timezone_utc_offset/related_id ('0' for non-transfer, X2 for transfer). No `utc_offset` column exists.
        mainRow['transaction_id'] = localId;
        mainRow['uid'] = oldMainRow['uid'] ?? uid;
        mainRow['created_unix_time'] = oldMainRow['created_unix_time'] ?? nowSec;
        mainRow['created_ip'] = oldMainRow['created_ip'] ?? '';
        mainRow['deleted'] = false;
        mainRow['updated_unix_time'] = nowSec;

        const mainStmt = upsertRowQuery('transaction', mainRow);
        await tx.run(mainStmt.sql, mainStmt.params);

        if (isTransfer && newRelatedLocalId !== null && secondLegTime !== null) {
            const builtSecond = buildLocalTransferSecondRow({
                localId: newRelatedLocalId,
                mainLocalId: localId,
                payload: createPayloadForRows,
                localTime: secondLegTime,
                nowSec,
                uid
            });
            const secondRow: RowData = { ...createDefaultRowData('transaction'), ...builtSecond };
            secondRow['transaction_id'] = newRelatedLocalId;
            if (oldSecondRow) {
                secondRow['uid'] = oldSecondRow['uid'] ?? uid;
                secondRow['created_unix_time'] = oldSecondRow['created_unix_time'] ?? nowSec;
                secondRow['created_ip'] = oldSecondRow['created_ip'] ?? '';
            }
            secondRow['deleted'] = false;
            secondRow['updated_unix_time'] = nowSec;

            const secondStmt = upsertRowQuery('transaction', secondRow);
            await tx.run(secondStmt.sql, secondStmt.params);
        }

        // 4. Rewrite tags on main leg X1 with fresh negative tag_index_ids.
        // Allocate before deleting old rows so MIN(tag_index_id)-1 never reuses deleted IDs.
        const rawTagIds: string[] = Array.isArray(req.tagIds) ? req.tagIds : [];
        const tagIds = Array.from(new Set(rawTagIds));
        const tagIndexIds = tagIds.length > 0
            ? await nextNegativeIds(
                tx,
                'transaction_tag_index',
                'tag_index_id',
                tagIds.length
            )
            : [];
        await tx.run('DELETE FROM "transaction_tag_index" WHERE "transaction_id" = ?', [localId]);
        if (tagIds.length > 0) {
            const tagRows = buildLocalTagIndexRows({
                tagIndexIds,
                tagIds,
                transactionId: localId,
                transactionTime: mainTime,
                uid,
                nowSec
            });
            for (const tagRow of tagRows) {
                const stmt = upsertRowQuery('transaction_tag_index', tagRow);
                await tx.run(stmt.sql, stmt.params);
            }
        }

        // 5. Notes (`undefined` preserve / `''` delete / non-empty upsert).
        const effectiveNotesText = await applyNotesInTx(tx, localId, rawNotes, uid, nowSec);

        // 6. Offline pictures JSON: explicit arg replaces, omitted keeps old unchanged.
        const offlinePicturesJson = offlinePictures !== undefined
            ? JSON.stringify(offlinePictures)
            : outboxRow.offline_pictures_json;

        // 7. Update the SAME outbox row (never touch seq/local_id/client_session_id/pushed_once/created_at/status).
        const reqWithoutId: Record<string, unknown> = { ...(req as unknown as Record<string, unknown>) };
        delete reqWithoutId['id'];
        const payloadObj: Record<string, unknown> = {
            ...reqWithoutId,
            time: timeSec,
            utcOffset: req.utcOffset,
            tagIds,
            notes: effectiveNotesText,
            pictureIds: [],
            clientSessionId: draftClientSessionId
        };
        const payloadJson = JSON.stringify(payloadObj);
        const payloadHash = sha256HexSync(canonicalJson(payloadObj));
        const op = isTransfer ? 'add_transfer' : 'add_transaction';

        const outboxParams: SqlValue[] = [
            op,
            newRelatedLocalId,
            payloadJson,
            payloadHash,
            offlinePicturesJson,
            payloadObj['time'] as number,
            nowSec,
            outboxRow.seq,
            localId
        ];
        await tx.run(UPDATE_DRAFT_OUTBOX_SQL, outboxParams);
    });
}

/**
 * Deletes an un-pushed local draft completely inside ONE `withTransaction`:
 * removes main (+ transfer second leg) `transaction` rows, tag_index, notes, picture_info, `id_map`
 * rows for those temporary local IDs, and physically DELETEs the `outbox` row itself (not `abandoned`).
 * Returns `{ removedPictures }` after commit for upper-layer local file cleanup.
 */
export async function deleteLocalDraft(
    driver: SqliteDriver,
    localId: string
): Promise<{ removedPictures: OfflinePictureLocalItem[] }> {
    return driver.withTransaction(async (tx) => {
        const outboxRow = await assertDraftEditableInTx(tx, localId);
        const removedPictures = parseLocalPictureItems(outboxRow.offline_pictures_json);

        const relatedLocalId = nonEmptyNullableId(outboxRow.related_local_id);
        const tempIds: string[] = [localId];
        if (relatedLocalId !== null && relatedLocalId !== localId) {
            tempIds.push(relatedLocalId);
        }
        const inPlaceholders = tempIds.map(() => '?').join(', ');

        await tx.run(
            `DELETE FROM "transaction" WHERE "transaction_id" IN (${inPlaceholders})`,
            [...tempIds]
        );
        await tx.run('DELETE FROM "transaction_tag_index" WHERE "transaction_id" = ?', [localId]);
        await tx.run('DELETE FROM "transaction_notes" WHERE "transaction_id" = ?', [localId]);
        await tx.run(
            `DELETE FROM "transaction_picture_info" WHERE "transaction_id" IN (${inPlaceholders})`,
            [...tempIds]
        );
        await tx.run(
            `DELETE FROM "id_map" WHERE "local_id" IN (${inPlaceholders})`,
            [...tempIds]
        );
        await tx.run('DELETE FROM "outbox" WHERE "local_id" = ? AND "seq" = ?', [localId, outboxRow.seq]);

        return { removedPictures };
    });
}
