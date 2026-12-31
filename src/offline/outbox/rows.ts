/**
 * Pure builders for local offline mirror `RowData` rows (A06, task lines 434–437, plan §7.3).
 *
 * Every builder returns a COMPLETE `RowData` containing every key of `getTableSpec(table).columns`
 * (never `undefined`), pre-filled with column-kind defaults and then overridden:
 * - `id` -> decimal string (`'0'` default)
 * - `int` -> JS safe-integer `number` (`0` default; `REAL` columns also finite numbers)
 * - `bool` -> boolean (`false` default)
 * - `text` -> `string` (`''` when NOT NULL, `null` when nullable by default)
 * - `blobText` -> `string` or `null` (encoded to UTF-8 BLOB bytes by `encodeRowDataToParams`)
 *
 * Verified upstream conventions (`pkg/models/transaction.go`, `pkg/api/transactions.go`,
 * `pkg/services/transactions.go`):
 * - API `TransactionType` (`src/core/transaction.ts`): `ModifyBalance=1, Income=2, Expense=3, Transfer=4`.
 *   DB `type` (`TransactionDbType`): `1=MODIFY_BALANCE, 2=INCOME, 3=EXPENSE, 4=TRANSFER_OUT, 5=TRANSFER_IN`.
 *   So main leg DB `type` = API `type` (`2`/`3`/`4`); transfer second leg DB `type = 5`.
 * - Main leg (`createNewTransactionModel`, `api/transactions.go:3500-3537`):
 *   `account_id = sourceAccountId`, `amount = sourceAmount`, `category_id = categoryId`,
 *   `timezone_utc_offset = utcOffset` (column is `timezone_utc_offset`, NOT `utc_offset`),
 *   `hide_amount = hideAmount`, `comment = comment`.
 *   Non-transfer: `related_account_id = '0'`, `related_id = '0'`, `related_account_amount = sourceAmount`
 *   (spec line 435 explicitly chooses `sourceAmount` for local non-transfer `related_account_amount`).
 *   Transfer main leg: `related_account_id = destinationAccountId`,
 *   `related_account_amount = destinationAmount` (fallback `sourceAmount` when destination amount
 *   is omitted/0), `related_id = relatedLocalId` (second leg `transaction_id`, `X2`).
 * - Transfer second leg (`GetRelatedTransferTransaction`, `services/transactions.go:2215-2252` and
 *   `CreateTransaction`, `:599-603`):
 *   `transaction_id = X2`, `type = 5`, `category_id` = SAME `category_id` as main leg (`:2234`),
 *   `account_id = destinationAccountId`, `amount = destinationAmount` (fallback `sourceAmount`),
 *   `related_id` = MAIN leg `transaction_id` (`X1`) (`:2239` — legs point at each other's PK!),
 *   `related_account_id = sourceAccountId` (`:2240`), `related_account_amount = sourceAmount` (`:2241`),
 *   `timezone_utc_offset` and `comment` and geo coordinates copied from main leg, and `hide_amount`
 *   left `false` (Go struct literal omits `HideAmount`, so Go zero value `false` — upstream parity).
 * - `transaction_tag_index` rows attach ONLY to the main leg `transaction_id` (`X1`), with
 *   `transaction_time` = main leg local `transaction_time` (`services/transactions.go:2855`, `:618`).
 * - `transaction_notes` uses `payload.notes` (`TransactionCreateRequest.notes: string`, distinct from
 *   `comment`), PK `transaction_id = X1`, `content` (`blobText` string). Upstream `CreateTransaction`
 *   (`:631`) only creates a notes row when `len(notes) > 0`.
 */

import { getTableSpec } from '../db/columns.ts';
import type { ColumnSpec } from '../db/columns.ts';
import type { RowData } from '../protocol/types.ts';
import type { TransactionCreateRequest } from '../../models/transaction.ts';

/** DB `TransactionDbType` for transfer second leg (`TRANSACTION_DB_TYPE_TRANSFER_IN`). */
export const DB_TYPE_TRANSFER_IN = 5;

/** `Number.MAX_SAFE_INTEGER` as bigint (maximum exact amount accepted). */
export const MAX_SAFE_AMOUNT_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const DECIMAL_DIGITS_RE = /^\d+$/;

/**
 * Pure amount coercion/validation shared with `create.ts`:
 * accepts decimal digit strings or safe integer numbers (`String(value)` coerced), requires
 * `/^\d+$/`, `BigInt > 0n` and `<= 9007199254740991n` (`Number.MAX_SAFE_INTEGER`).
 * Rejects negatives (`"-100"`), zero (`0`/`"0"`), fractions (`"10.5"`, `10.5`), empty strings,
 * exponent notation, and out-of-safe-range integers. Returns canonical decimal digits string.
 */
export function coerceAmountDecimalString(value: unknown, fieldName: string): string {
    let text: string;
    if (typeof value === 'string') {
        text = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
        text = String(value);
    } else {
        text = '';
    }
    if (!DECIMAL_DIGITS_RE.test(text)) {
        throw new Error(`${fieldName} must be a positive decimal integer (digits only), got ${String(value)}`);
    }
    const big = BigInt(text);
    if (big <= 0n || big > MAX_SAFE_AMOUNT_BIGINT) {
        throw new Error(
            `${fieldName} must be > 0 and <= ${MAX_SAFE_AMOUNT_BIGINT.toString()} (safe integer), got ${text}`
        );
    }
    return text;
}

/** Returns `coerceAmountDecimalString` converted to an exact safe JS `number` (`kind === 'int'`). */
export function amountToSafeNumber(value: unknown, fieldName: string): number {
    return Number(coerceAmountDecimalString(value, fieldName));
}

/**
 * Whether `payload.destinationAmount` was meaningfully supplied for a transfer.
 * Treats `undefined`, `null`, `''`, `0`, `'0'` as not supplied (fallback to `sourceAmount`).
 */
export function hasProvidedDestinationAmount(payload: TransactionCreateRequest): boolean {
    const raw: unknown = payload.destinationAmount;
    return raw !== undefined && raw !== null && raw !== '' && raw !== 0 && raw !== '0';
}

function destinationAmountSafeNumber(payload: TransactionCreateRequest): number {
    if (hasProvidedDestinationAmount(payload)) {
        return amountToSafeNumber(payload.destinationAmount, 'destinationAmount');
    }
    return amountToSafeNumber(payload.sourceAmount, 'sourceAmount');
}

function defaultValueForColumn(col: ColumnSpec): unknown {
    switch (col.kind) {
        case 'id':
            return '0';
        case 'int':
            return 0;
        case 'bool':
            return false;
        case 'text':
            return col.notNull || col.pk ? '' : null;
        case 'blobText':
            return col.notNull || col.pk ? '' : null;
    }
}

/**
 * Returns a complete `RowData` for `table` with every `spec.columns` key set to a non-`undefined`
 * kind-appropriate default. Callers override fields on top before passing to `encodeRowDataToParams`.
 */
export function createDefaultRowData(table: string): RowData {
    const spec = getTableSpec(table);
    const row: RowData = {};
    for (const col of spec.columns) {
        row[col.name] = defaultValueForColumn(col);
    }
    return row;
}

function geoNumber(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function textOrEmpty(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function normalizeMainApiType(type: unknown): number {
    const n = Number(type);
    if (n !== 2 && n !== 3 && n !== 4) {
        throw new Error(`buildLocalMainRow: payload.type must be 2 (income), 3 (expense) or 4 (transfer); got ${String(type)}`);
    }
    return n;
}

export interface BuildLocalMainRowInput {
    /** Main leg local `transaction_id` (`X1`, negative decimal string). */
    localId: string;
    /** Second leg local `transaction_id` (`X2`) for transfers; `null` for non-transfers. */
    relatedLocalId: string | null;
    payload: TransactionCreateRequest;
    /** Main leg `transaction_time` in Unix milliseconds (`Math.floor(localTime/1000) === timeSec`). */
    localTime: number;
    /** Unix seconds for `created_unix_time` / `updated_unix_time`. */
    nowSec: number;
    /** Current user `uid` decimal string (queried by `create.ts`; defaults to `'0'`). */
    uid?: string;
}

/**
 * Builds the main (or single-leg) `transaction` mirror `RowData`.
 * `transaction_id = localId`; transfer `related_id = relatedLocalId`, non-transfer `related_id = '0'`.
 */
export function buildLocalMainRow(input: BuildLocalMainRowInput): RowData {
    const payload = input.payload;
    const apiType = normalizeMainApiType(payload.type);
    const isTransfer = apiType === 4;
    const sourceAmount = amountToSafeNumber(payload.sourceAmount, 'sourceAmount');

    const row = createDefaultRowData('transaction');
    row['transaction_id'] = input.localId;
    row['uid'] = input.uid ?? '0';
    row['deleted'] = false;
    row['type'] = apiType; // API 2/3/4 -> DB 2/3/4 (verified TransactionDbType)
    row['category_id'] = textOrEmpty(payload.categoryId) || '0';
    row['account_id'] = String(payload.sourceAccountId);
    row['transaction_time'] = input.localTime;
    row['timezone_utc_offset'] = Number(payload.utcOffset);
    row['amount'] = sourceAmount;
    row['related_id'] = isTransfer ? (input.relatedLocalId ?? '0') : '0';
    row['related_account_id'] = isTransfer ? String(payload.destinationAccountId) : '0';
    row['related_account_amount'] = isTransfer ? destinationAmountSafeNumber(payload) : sourceAmount;
    row['hide_amount'] = Boolean(payload.hideAmount);
    row['comment'] = textOrEmpty(payload.comment);
    row['geo_longitude'] = geoNumber(payload.geoLocation?.longitude);
    row['geo_latitude'] = geoNumber(payload.geoLocation?.latitude);
    row['created_ip'] = '';
    row['scheduled_created'] = false;
    row['created_unix_time'] = input.nowSec;
    row['updated_unix_time'] = input.nowSec;
    row['deleted_unix_time'] = 0;
    return row;
}

export interface BuildLocalTransferSecondRowInput {
    /** Second leg's OWN temporary `transaction_id` (`X2`, negative decimal string). */
    localId: string;
    /** Main leg `transaction_id` (`X1`). When omitted, `relatedLocalId` is used as the main leg ID. */
    mainLocalId?: string;
    /**
     * Main leg `transaction_id` (`X1`) alias — note direction: on the SECOND leg builder,
     * `relatedLocalId` refers to the main leg (opposite of `buildLocalMainRow`). Used only when
     * `mainLocalId` is omitted. Second leg's `related_id` is set to this main leg ID.
     */
    relatedLocalId?: string | null;
    payload: TransactionCreateRequest;
    /** Second leg `transaction_time` in ms (same Unix second as main leg, typically `mainTime + 1`). */
    localTime: number;
    nowSec: number;
    uid?: string;
}

/**
 * Builds the transfer second leg (`DB type = 5`) `transaction` mirror `RowData`.
 *
 * - `transaction_id = input.localId` (`X2`), `related_id` = main leg ID (`mainLocalId` or `relatedLocalId`, `X1`).
 * - `account_id = destinationAccountId`, `amount = destinationAmount` (fallback `sourceAmount`).
 * - `related_account_id = sourceAccountId`, `related_account_amount = sourceAmount`.
 * - `category_id` = main leg `categoryId` (upstream `GetRelatedTransferTransaction` line 2234).
 */
export function buildLocalTransferSecondRow(input: BuildLocalTransferSecondRowInput): RowData {
    const mainLegId = input.mainLocalId ?? input.relatedLocalId;
    if (typeof mainLegId !== 'string' || mainLegId === '') {
        throw new Error('buildLocalTransferSecondRow: mainLocalId (or relatedLocalId) must be the non-empty main leg localId');
    }

    const payload = input.payload;
    const sourceAmount = amountToSafeNumber(payload.sourceAmount, 'sourceAmount');

    const row = createDefaultRowData('transaction');
    row['transaction_id'] = input.localId;
    row['uid'] = input.uid ?? '0';
    row['deleted'] = false;
    row['type'] = DB_TYPE_TRANSFER_IN; // 5 = TRANSFER_IN
    row['category_id'] = textOrEmpty(payload.categoryId) || '0'; // upstream :2234 copies main CategoryId
    row['account_id'] = String(payload.destinationAccountId);
    row['transaction_time'] = input.localTime;
    row['timezone_utc_offset'] = Number(payload.utcOffset);
    row['amount'] = destinationAmountSafeNumber(payload);
    row['related_id'] = mainLegId; // upstream :2239 RelatedId = originalTransaction.TransactionId
    row['related_account_id'] = String(payload.sourceAccountId);
    row['related_account_amount'] = sourceAmount;
    // Upstream GetRelatedTransferTransaction omits HideAmount in the struct literal -> false.
    row['hide_amount'] = false;
    row['comment'] = textOrEmpty(payload.comment);
    row['geo_longitude'] = geoNumber(payload.geoLocation?.longitude);
    row['geo_latitude'] = geoNumber(payload.geoLocation?.latitude);
    row['created_ip'] = '';
    row['scheduled_created'] = false;
    row['created_unix_time'] = input.nowSec;
    row['updated_unix_time'] = input.nowSec;
    row['deleted_unix_time'] = 0;
    return row;
}

export interface BuildLocalTagIndexRowInput {
    /** Negative temporary `tag_index_id` decimal string (allocated via `nextNegativeId(s)`). */
    tagIndexId: string;
    /** Tag `tag_id` decimal string. */
    tagId: string;
    /** Main leg temporary `transaction_id` (`X1`). */
    transactionId: string;
    /** Main leg local `transaction_time` (ms). Alias `localTime` used when omitted. */
    transactionTime?: number;
    localTime?: number;
    uid?: string;
    nowSec: number;
}

function resolveTagIndexTime(input: { transactionTime?: number; localTime?: number }): number {
    const t = input.transactionTime ?? input.localTime;
    if (typeof t !== 'number' || !Number.isSafeInteger(t)) {
        throw new Error('buildLocalTagIndexRow: transactionTime (or localTime) must be a safe integer (ms)');
    }
    return t;
}

/**
 * Builds one temporary `transaction_tag_index` `RowData` row (attached to main leg `transactionId`).
 */
export function buildLocalTagIndexRow(input: BuildLocalTagIndexRowInput): RowData {
    const row = createDefaultRowData('transaction_tag_index');
    row['tag_index_id'] = input.tagIndexId;
    row['uid'] = input.uid ?? '0';
    row['deleted'] = false;
    row['transaction_time'] = resolveTagIndexTime(input);
    row['tag_id'] = input.tagId;
    row['transaction_id'] = input.transactionId;
    row['created_unix_time'] = input.nowSec;
    row['updated_unix_time'] = input.nowSec;
    row['deleted_unix_time'] = 0;
    return row;
}

export interface BuildLocalTagIndexRowsInput {
    /** Distinct negative `tag_index_id` strings, parallel to `tagIds` (same length). */
    tagIndexIds: readonly string[];
    tagIds: readonly string[];
    /** Main leg temporary `transaction_id` (`X1`). */
    transactionId: string;
    transactionTime?: number;
    localTime?: number;
    uid?: string;
    nowSec: number;
}

/** Builds parallel `transaction_tag_index` rows (`tagIndexIds[i]` paired with `tagIds[i]`). */
export function buildLocalTagIndexRows(input: BuildLocalTagIndexRowsInput): RowData[] {
    if (input.tagIndexIds.length !== input.tagIds.length) {
        throw new Error(
            `buildLocalTagIndexRows: tagIndexIds length (${input.tagIndexIds.length}) !== tagIds length (${input.tagIds.length})`
        );
    }
    const txTime = resolveTagIndexTime(input);
    const out: RowData[] = [];
    for (let i = 0; i < input.tagIds.length; i++) {
        const tagIndexId = input.tagIndexIds[i];
        const tagId = input.tagIds[i];
        if (tagIndexId === undefined || tagId === undefined) {
            throw new Error(`buildLocalTagIndexRows: missing parallel entry at index ${i}`);
        }
        const rowInput: BuildLocalTagIndexRowInput = {
            tagIndexId,
            tagId,
            transactionId: input.transactionId,
            transactionTime: txTime,
            nowSec: input.nowSec
        };
        if (input.uid !== undefined) {
            rowInput.uid = input.uid;
        }
        out.push(buildLocalTagIndexRow(rowInput));
    }
    return out;
}

export interface BuildLocalNotesRowInput {
    /** Main leg `transaction_id` (`X1`). */
    transactionId: string;
    /** Notes text (`payload.notes`), stored into `content` (`blobText` -> UTF-8 BLOB). */
    content: string;
    uid?: string;
    nowSec: number;
}

/**
 * Builds a `transaction_notes` `RowData` row (`transaction_id` PK, `content` string, `deleted = false`).
 * Callers decide whether to insert (`create.ts` inserts when `payload.notes` is non-empty, matching upstream).
 */
export function buildLocalNotesRow(input: BuildLocalNotesRowInput): RowData {
    const row = createDefaultRowData('transaction_notes');
    row['uid'] = input.uid ?? '0';
    row['deleted'] = false;
    row['transaction_id'] = input.transactionId;
    row['content'] = input.content;
    row['created_unix_time'] = input.nowSec;
    row['updated_unix_time'] = input.nowSec;
    row['deleted_unix_time'] = 0;
    return row;
}

/** Alias of `buildLocalNotesRow` (singular `Note` spelling for D26/D23 callers). */
export const buildLocalNoteRow = buildLocalNotesRow;
