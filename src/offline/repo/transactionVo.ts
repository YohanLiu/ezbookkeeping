/**
 * Local `TransactionInfoResponse` VO assembly (A10, plan §7.1.1).
 *
 * - Assembles flat VOs without embedded `category` / `sourceAccount` / `destinationAccount` / `tags`
 *   (matching the upstream `trim_account=true&trim_category=true&trim_tag=true` contract).
 * - DB `type=5` (`TRANSFER_IN` second leg) rows are NEVER returned directly; callers must resolve
 *   the main leg first (`getTransactionVODetail` does this; `toTransactionInfoVOs` also skips type=5
 *   defensively).
 * - Field types match `src/models/transaction.ts` `TransactionInfoResponse`: `sourceAmount` and
 *   `destinationAmount` are JS `number`, IDs are decimal strings, `timeSequenceId` is string.
 */

import type { SqlValue } from '../db/driver.ts';
import type { TransactionInfoResponse } from '@/models/transaction.ts';
import type { TransactionPictureInfoBasicResponse } from '@/models/transaction_picture_info.ts';

/** Minimal structural query interface satisfied by both `SqliteDriver` and `SqliteTx`. */
export interface VoQueryRunner {
    query<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

/** Raw snake_case transaction row as returned by `SqliteDriver.query`. */
export interface RawTransactionRow {
    transaction_id: unknown;
    type: unknown;
    category_id: unknown;
    account_id: unknown;
    transaction_time: unknown;
    timezone_utc_offset?: unknown;
    amount: unknown;
    related_id?: unknown;
    related_account_id?: unknown;
    related_account_amount?: unknown;
    hide_amount?: unknown;
    comment?: unknown;
}

export interface ToTransactionInfoVOsContext {
    db: VoQueryRunner;
    resolvePictures?: (transactionId: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined>;
}

const NEGATIVE_ID_RE = /^-\d+$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

function toDecimalString(value: unknown, fallback = '0'): string {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) ? value.toString() : Math.trunc(value).toString();
    }
    return String(value);
}

function toText(value: unknown): string {
    if (value === null || value === undefined) {
        return '';
    }
    if (value instanceof Uint8Array) {
        return UTF8_DECODER.decode(value);
    }
    return String(value);
}

function toBool(value: unknown): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
        return Number(value) !== 0;
    }
    return value === '1' || value === 'true';
}

function toSafeNumber(value: unknown): number {
    if (typeof value === 'number') {
        return value;
    }
    if (value === null || value === undefined) {
        return 0;
    }
    return Number(value);
}

/**
 * Builds `TransactionInfoResponse` VOs for the given main-leg / normal rows.
 * Input rows with DB `type=5` are filtered out so second legs never leak into list results.
 */
export async function toTransactionInfoVOs(
    rows: readonly RawTransactionRow[],
    ctx: ToTransactionInfoVOsContext
): Promise<TransactionInfoResponse[]> {
    const mainRows = rows.filter((row) => Number(row.type) !== 5);
    if (mainRows.length === 0) {
        return [];
    }

    const ids = mainRows.map((row) => toDecimalString(row.transaction_id));
    const uniqueIds = Array.from(new Set(ids));
    const placeholders = uniqueIds.map(() => '?').join(', ');

    const tagRows = await ctx.db.query<{ transaction_id: string | number; tag_id: string | number }>(
        `SELECT CAST("transaction_id" AS TEXT) AS "transaction_id", CAST("tag_id" AS TEXT) AS "tag_id"
         FROM "transaction_tag_index"
         WHERE "deleted" = 0 AND "transaction_id" IN (${placeholders})
         ORDER BY "tag_index_id" ASC`,
        [...uniqueIds]
    );
    const tagsByTxId = new Map<string, string[]>();
    for (const tr of tagRows) {
        const key = String(tr.transaction_id);
        let list = tagsByTxId.get(key);
        if (!list) {
            list = [];
            tagsByTxId.set(key, list);
        }
        list.push(String(tr.tag_id));
    }

    const noteRows = await ctx.db.query<{ transaction_id: string | number; content: unknown }>(
        `SELECT CAST("transaction_id" AS TEXT) AS "transaction_id", CAST("content" AS TEXT) AS "content"
         FROM "transaction_notes"
         WHERE "deleted" = 0 AND "transaction_id" IN (${placeholders})`,
        [...uniqueIds]
    );
    const notesByTxId = new Map<string, string>();
    for (const nr of noteRows) {
        notesByTxId.set(String(nr.transaction_id), toText(nr.content));
    }

    const outboxRows = await ctx.db.query<{ local_id: string }>(
        `SELECT "local_id" FROM "outbox"
         WHERE "status" = 'pending' AND "pushed_once" = 0 AND "local_id" IN (${placeholders})`,
        [...uniqueIds]
    );
    const editableLocalIds = new Set(outboxRows.map((row) => String(row.local_id)));

    const result: TransactionInfoResponse[] = [];
    for (let i = 0; i < mainRows.length; i++) {
        const row = mainRows[i] as RawTransactionRow;
        const id = ids[i] as string;
        const transactionTime = toDecimalString(row.transaction_time);
        const timeSec = Number(BigInt(transactionTime) / 1000n);
        const type = Number(row.type);
        const isTransfer = type === 4;
        const vo: TransactionInfoResponse = {
            id,
            timeSequenceId: transactionTime,
            type,
            categoryId: toDecimalString(row.category_id),
            time: timeSec,
            utcOffset: toSafeNumber(row.timezone_utc_offset),
            sourceAccountId: toDecimalString(row.account_id),
            sourceAmount: toSafeNumber(row.amount),
            destinationAccountId: isTransfer ? toDecimalString(row.related_account_id) : '0',
            destinationAmount: isTransfer ? toSafeNumber(row.related_account_amount) : 0,
            hideAmount: toBool(row.hide_amount),
            tagIds: tagsByTxId.get(id) ?? [],
            comment: toText(row.comment),
            notes: notesByTxId.get(id) ?? '',
            editable: NEGATIVE_ID_RE.test(id) && editableLocalIds.has(id)
        };

        if (ctx.resolvePictures) {
            const pics = await ctx.resolvePictures(id);
            if (pics !== undefined && pics !== null && pics.length > 0) {
                (vo as { pictures?: TransactionPictureInfoBasicResponse[] }).pictures = pics;
            }
        }

        result.push(vo);
    }

    return result;
}
