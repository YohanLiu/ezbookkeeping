/**
 * Offline local transaction creation with outbox enqueue (A06, task lines 438–441, plan §7.3).
 *
 * Invariants:
 * - `createLocalTransaction(driver, input)` runs static pre-validation OUTSIDE a transaction,
 *   then runs everything inside ONE `driver.withTransaction` via `createLocalTransactionInTx`.
 * - `createLocalTransactionInTx(tx, input)` uses ONLY `tx.query` / `tx.run` (NEVER `driver`), so it
 *   composes safely inside a caller's outer `withTransaction` without nested-transaction deadlock.
 * - All FK validations run on `tx` BEFORE any write. Any later failure throws and rolls back every
 *   write in the transaction (including `sync_state.max_issued_seq`).
 * - Amounts are validated by `String(value)` decimal regex + `BigInt` (`> 0` and `<= MAX_SAFE_INTEGER`),
 *   never float math. Temporary PKs (`transaction_id`, `tag_index_id`) are negative decimal strings
 *   allocated via `ids.ts` without JS `Number` precision loss.
 * - `outbox.payload` JSON is `{ ...payload, time: timeSec (Unix seconds), pictureIds: [], clientSessionId }`
 *   with non-empty `clientSessionId` (also written to `outbox.client_session_id`); `payload_hash` is
 *   `sha256HexSync(canonicalJson(payloadObj))`. `offline_pictures_json` keeps full local items
 *   (including `localPath` and `uploaded`) for local preview/upload queue use.
 * - ZERO network requests and ZERO S3 calls are made by any function in this module.
 */

import { TransactionType } from '../../core/transaction.ts';
import type { TransactionCreateRequest } from '../../models/transaction.ts';
import { encodeRowDataToParams, upsertRowSql } from '../db/codec.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../db/driver.ts';
import { canonicalJson, sha256HexSync } from '../protocol/codec.ts';
import type { OfflinePictureLocalItem, RowData } from '../protocol/types.ts';
import { computeLocalTransactionTime, nextMainAndSecondLegTime } from '../repo/localTime.ts';
import { generateUuid, nextNegativeIds } from './ids.ts';
import {
    buildLocalMainRow,
    buildLocalNotesRow,
    buildLocalTagIndexRows,
    buildLocalTransferSecondRow,
    coerceAmountDecimalString,
    hasProvidedDestinationAmount
} from './rows.ts';

export interface CreateLocalTransactionInput {
    payload: TransactionCreateRequest;
    /** Full local picture items (`localPath`, `uploaded`, etc.) stored in `outbox.offline_pictures_json`. */
    offlinePictures?: OfflinePictureLocalItem[];
    /** Unix seconds override for `created_at`/`updated_at`/`*_unix_time` (defaults to current wall clock). */
    nowSec?: number;
    /** Optional Unix seconds override for local `transaction_time` and `payload.time` (still `0 < s < 1e11`). */
    overrideLocalTimeSec?: number;
}

export interface CreateLocalTransactionResult {
    /** Main leg local temporary `transaction_id` (`X1`, negative decimal string). */
    localId: string;
    /** Transfer second leg temporary `transaction_id` (`X2`, negative decimal string), or `null`. */
    relatedLocalId: string | null;
    /** Allocated outbox `seq` (`max_issued_seq + 1` in the same transaction). */
    seq: number;
}

const MAX_UTC_OFFSET_MINUTES = 840;
const MAX_UNIX_TIME_SEC_EXCLUSIVE = 1e11;
const DECIMAL_DIGITS_RE = /^\d+$/;

const SELECT_ACCOUNT_SQL = 'SELECT "account_id" FROM "account" WHERE "account_id" = ? AND "deleted" = 0';
const SELECT_CATEGORY_SQL =
    'SELECT "category_id" FROM "transaction_category" WHERE "category_id" = ? AND "deleted" = 0';
const SELECT_TAG_SQL = 'SELECT "tag_id" FROM "transaction_tag" WHERE "tag_id" = ? AND "deleted" = 0';
const SELECT_USER_UID_SQL = 'SELECT CAST("uid" AS TEXT) AS "uid" FROM "user" LIMIT 1';
const SELECT_SYNC_STATE_SQL = 'SELECT "max_issued_seq", "epoch" FROM "sync_state" WHERE "id" = 1';
const UPDATE_SYNC_STATE_SEQ_SQL =
    'UPDATE "sync_state" SET "max_issued_seq" = ?, "updated_at" = ? WHERE "id" = 1';

const OUTBOX_INSERT_SQL =
    'INSERT INTO "outbox" (' +
    '"seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", ' +
    '"status", "pushed_once", "payload", "payload_hash", "offline_pictures_json", ' +
    '"req_time_sec", "server_id", "related_server_id", "last_error", "retry_count", ' +
    '"pending_confirm", "created_at", "updated_at"' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeNonNegativeDecimalId(value: unknown): string | null {
    if (typeof value === 'string') {
        return DECIMAL_DIGITS_RE.test(value) ? value : null;
    }
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return String(value);
    }
    return null;
}

function normalizeCategoryId(value: unknown): string {
    const s = typeof value === 'string'
        ? value
        : (typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '');
    if (s === '' || s === '0' || !DECIMAL_DIGITS_RE.test(s)) {
        throw new Error(`Invalid categoryId for local create: expected non-empty decimal string !== '0', got ${String(value)}`);
    }
    return s;
}

function normalizeTagIds(value: unknown): string[] {
    if (value === undefined || value === null) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new Error('Invalid tagIds: expected an array of decimal tag ID strings');
    }
    const out: string[] = [];
    for (const item of value) {
        const tagId = normalizeNonNegativeDecimalId(item);
        if (tagId === null || tagId === '') {
            throw new Error(`Invalid tagId in tagIds: expected non-empty decimal string, got ${String(item)}`);
        }
        out.push(tagId);
    }
    return out;
}

function assertUnixTimeSec(value: unknown, label: string): number {
    const n = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
        ? Number(value)
        : Number.NaN;
    if (!Number.isInteger(n) || n <= 0 || n >= MAX_UNIX_TIME_SEC_EXCLUSIVE) {
        throw new Error(`${label} must be an integer Unix time in seconds with 0 < time < 1e11 (milliseconds rejected), got ${String(value)}`);
    }
    return n;
}

/**
 * Static (non-DB) validation for local create input. Throws `Error` on invalid input, returns nothing
 * on success. Called at the start of BOTH `createLocalTransaction` (outside tx) and
 * `createLocalTransactionInTx` (inside tx before any DB write). FK existence checks are done on `tx`
 * separately in `createLocalTransactionInTx`.
 */
export function validateLocalCreateInput(input: CreateLocalTransactionInput): void {
    if (!isRecord(input) || !isRecord(input.payload)) {
        throw new Error('Invalid local create input: input.payload must be an object');
    }
    const payload = input.payload;

    const type = Number(payload.type);
    if (type !== TransactionType.Income && type !== TransactionType.Expense && type !== TransactionType.Transfer) {
        throw new Error(`Invalid transaction type ${String(payload.type)}: only 2 (income), 3 (expense), 4 (transfer) allowed (MODIFY_BALANCE=1 rejected)`);
    }

    if (input.nowSec !== undefined && (!Number.isInteger(input.nowSec) || input.nowSec < 0)) {
        throw new Error(`Invalid nowSec: expected non-negative integer Unix seconds, got ${String(input.nowSec)}`);
    }

    assertUnixTimeSec(payload.time, 'payload.time');
    if (input.overrideLocalTimeSec !== undefined) {
        assertUnixTimeSec(input.overrideLocalTimeSec, 'overrideLocalTimeSec');
    }

    const rawOffset: unknown = payload.utcOffset;
    const utcOffset = rawOffset !== null && rawOffset !== '' && rawOffset !== undefined
        ? Number(rawOffset)
        : Number.NaN;
    if (!Number.isInteger(utcOffset) || Math.abs(utcOffset) > MAX_UTC_OFFSET_MINUTES) {
        throw new Error(`Invalid utcOffset: expected integer minutes in [-840, 840], got ${String(payload.utcOffset)}`);
    }

    const sourceAccountId = normalizeNonNegativeDecimalId(payload.sourceAccountId);
    if (sourceAccountId === null || sourceAccountId === '') {
        throw new Error(`Invalid sourceAccountId: expected non-empty decimal string, got ${String(payload.sourceAccountId)}`);
    }

    normalizeCategoryId(payload.categoryId);
    coerceAmountDecimalString(payload.sourceAmount, 'sourceAmount');

    if (type === TransactionType.Transfer) {
        const destinationAccountId = normalizeNonNegativeDecimalId(payload.destinationAccountId);
        if (destinationAccountId === null || destinationAccountId === '') {
            throw new Error(`Invalid destinationAccountId for transfer: expected non-empty decimal string, got ${String(payload.destinationAccountId)}`);
        }
        if (destinationAccountId === sourceAccountId || BigInt(destinationAccountId) === BigInt(sourceAccountId)) {
            throw new Error(`Transfer sourceAccountId and destinationAccountId must differ, both got ${sourceAccountId}`);
        }
        if (hasProvidedDestinationAmount(payload)) {
            coerceAmountDecimalString(payload.destinationAmount, 'destinationAmount');
        }
    }

    normalizeTagIds(payload.tagIds);
}

async function assertExistsInTx(
    tx: SqliteTx,
    sql: string,
    id: string,
    label: string
): Promise<void> {
    const rows = await tx.query<Record<string, unknown>>(sql, [id]);
    if (rows.length === 0) {
        throw new Error(`${label} "${id}" does not exist in local mirror or is deleted (deleted=1)`);
    }
}

async function validateLocalCreateForeignKeysInTx(
    tx: SqliteTx,
    payload: TransactionCreateRequest
): Promise<void> {
    const sourceAccountId = normalizeNonNegativeDecimalId(payload.sourceAccountId);
    if (sourceAccountId === null) {
        throw new Error(`Invalid sourceAccountId: ${String(payload.sourceAccountId)}`);
    }
    await assertExistsInTx(tx, SELECT_ACCOUNT_SQL, sourceAccountId, 'sourceAccountId');

    if (Number(payload.type) === TransactionType.Transfer) {
        const destinationAccountId = normalizeNonNegativeDecimalId(payload.destinationAccountId);
        if (destinationAccountId === null) {
            throw new Error(`Invalid destinationAccountId: ${String(payload.destinationAccountId)}`);
        }
        await assertExistsInTx(tx, SELECT_ACCOUNT_SQL, destinationAccountId, 'destinationAccountId');
    }

    const categoryId = normalizeCategoryId(payload.categoryId);
    await assertExistsInTx(tx, SELECT_CATEGORY_SQL, categoryId, 'categoryId');

    const uniqueTagIds = Array.from(new Set(normalizeTagIds(payload.tagIds)));
    for (const tagId of uniqueTagIds) {
        await assertExistsInTx(tx, SELECT_TAG_SQL, tagId, 'tagId');
    }
}

async function readLocalUserUidInTx(tx: SqliteTx): Promise<string> {
    const rows = await tx.query<Record<string, unknown>>(SELECT_USER_UID_SQL);
    const raw = rows[0]?.['uid'];
    const uid = raw === null || raw === undefined ? '' : String(raw);
    if (uid === '') {
        console.warn('[offline/create] local "user" table has no row; falling back uid to "0" for local temporary rows');
        return '0';
    }
    return uid;
}

function upsertMirrorRowSql(table: 'transaction' | 'transaction_tag_index' | 'transaction_notes'): string {
    return upsertRowSql(table);
}

/**
 * Creates a local transaction (+ transfer second leg, tag indexes, notes) AND its `outbox` row
 * inside an ALREADY-OPEN transaction `tx`. NEVER calls `driver` and NEVER performs network I/O.
 *
 * Returns `{ localId: X1, relatedLocalId: X2 | null, seq: newSeq }`.
 */
export async function createLocalTransactionInTx(
    tx: SqliteTx,
    input: CreateLocalTransactionInput
): Promise<CreateLocalTransactionResult> {
    // 1. Static validation + all FK checks BEFORE any write on `tx`.
    validateLocalCreateInput(input);
    await validateLocalCreateForeignKeysInTx(tx, input.payload);

    const payload = input.payload;
    const isTransfer = Number(payload.type) === TransactionType.Transfer;
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const timeSec = input.overrideLocalTimeSec ?? Number(payload.time);

    // 2. Read current user uid once from "user" (double-quoted table name).
    const uid = await readLocalUserUidInTx(tx);

    // 3. Allocate negative temporary IDs. Use nextNegativeIds for the batch so X1 !== X2 even
    //    before either row is inserted (nextNegativeId called twice before insert would repeat MIN-1).
    const txPkCount = isTransfer ? 2 : 1;
    const txIds = await nextNegativeIds(tx, 'transaction', 'transaction_id', txPkCount);
    const x1 = txIds[0];
    if (x1 === undefined) {
        throw new Error('Failed to allocate main leg negative transaction_id');
    }
    let x2: string | null = null;
    if (isTransfer) {
        x2 = txIds[1] ?? (BigInt(x1) - 1n).toString();
    }

    // 4. Compute local transaction_time values within `[timeSec*1000, timeSec*1000+999]`.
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
        throw new Error('Internal error: computed local transaction_time escaped timeSec second window');
    }

    // 5. Insert local `transaction` main (+ second leg for transfer) rows.
    const mainRow: RowData = buildLocalMainRow({
        localId: x1,
        relatedLocalId: x2,
        payload,
        localTime: mainTime,
        nowSec,
        uid
    });
    const txUpsertSql = upsertMirrorRowSql('transaction');
    await tx.run(txUpsertSql, encodeRowDataToParams('transaction', mainRow));

    if (x2 !== null && secondLegTime !== null) {
        const secondRow = buildLocalTransferSecondRow({
            localId: x2,
            mainLocalId: x1,
            relatedLocalId: x1,
            payload,
            localTime: secondLegTime,
            nowSec,
            uid
        });
        await tx.run(txUpsertSql, encodeRowDataToParams('transaction', secondRow));
    }

    // 6. Insert temporary `transaction_tag_index` rows on MAIN leg X1 with distinct negative IDs.
    const uniqueTagIds = Array.from(new Set(normalizeTagIds(payload.tagIds)));
    if (uniqueTagIds.length > 0) {
        const tagIndexIds = await nextNegativeIds(
            tx,
            'transaction_tag_index',
            'tag_index_id',
            uniqueTagIds.length
        );
        const tagRows = buildLocalTagIndexRows({
            tagIndexIds,
            tagIds: uniqueTagIds,
            transactionId: x1,
            transactionTime: mainTime,
            uid,
            nowSec
        });
        const tagUpsertSql = upsertMirrorRowSql('transaction_tag_index');
        for (const tagRow of tagRows) {
            await tx.run(tagUpsertSql, encodeRowDataToParams('transaction_tag_index', tagRow));
        }
    }

    // 7. Insert `transaction_notes` on MAIN leg X1 when `notes` is non-empty (upstream behavior).
    const notesText = typeof payload.notes === 'string' ? payload.notes : '';
    if (notesText.length > 0) {
        const notesRow = buildLocalNotesRow({
            transactionId: x1,
            content: notesText,
            uid,
            nowSec
        });
        await tx.run(upsertMirrorRowSql('transaction_notes'), encodeRowDataToParams('transaction_notes', notesRow));
    }

    // 8. Allocate outbox `seq` from `sync_state.max_issued_seq` and persist high-water in same tx.
    const syncRows = await tx.query<Record<string, unknown>>(SELECT_SYNC_STATE_SQL);
    const syncRow = syncRows[0];
    if (!syncRow) {
        throw new Error('sync_state singleton row (id = 1) is missing; run openAndMigrate first');
    }
    const currentMaxSeq = Number(syncRow['max_issued_seq']);
    if (!Number.isSafeInteger(currentMaxSeq) || currentMaxSeq < 0) {
        throw new Error(`Invalid sync_state.max_issued_seq value: ${String(syncRow['max_issued_seq'])}`);
    }
    const newSeq = currentMaxSeq + 1;
    const rawEpoch = Number(syncRow['epoch']);
    const epoch = Number.isSafeInteger(rawEpoch) && rawEpoch > 0 ? rawEpoch : 1;
    await tx.run(UPDATE_SYNC_STATE_SEQ_SQL, [newSeq, nowSec]);

    // 9. Build canonical outbox payload, hash, and insert `outbox` row.
    const rawSessionId: unknown = payload.clientSessionId;
    const clientSessionId = typeof rawSessionId === 'string' && rawSessionId !== ''
        ? rawSessionId
        : generateUuid();

    const payloadObj: Record<string, unknown> = {
        ...(payload as unknown as Record<string, unknown>),
        time: timeSec,
        pictureIds: [],
        clientSessionId
    };
    const payloadJson = JSON.stringify(payloadObj);
    const payloadHash = sha256HexSync(canonicalJson(payloadObj));
    const offlinePicturesJson = JSON.stringify(input.offlinePictures ?? []);

    const op = isTransfer ? 'add_transfer' : 'add_transaction';
    const outboxParams: SqlValue[] = [
        newSeq,
        epoch,
        op,
        x1,
        x2,
        clientSessionId,
        'pending',
        0,
        payloadJson,
        payloadHash,
        offlinePicturesJson,
        timeSec,
        null, // server_id
        null, // related_server_id
        null, // last_error
        0, // retry_count
        0, // pending_confirm
        nowSec, // created_at
        nowSec // updated_at
    ];
    await tx.run(OUTBOX_INSERT_SQL, outboxParams);

    return { localId: x1, relatedLocalId: x2, seq: newSeq };
}

/**
 * Creates a local transaction inside its own `driver.withTransaction` (atomic commit/rollback).
 * Runs `validateLocalCreateInput` synchronously before opening the transaction, then delegates
 * to `createLocalTransactionInTx`. Performs NO network requests.
 */
export async function createLocalTransaction(
    driver: SqliteDriver,
    input: CreateLocalTransactionInput
): Promise<CreateLocalTransactionResult> {
    validateLocalCreateInput(input);
    return driver.withTransaction(async (tx) => createLocalTransactionInTx(tx, input));
}
