/**
 * Local `TransactionTemplateInfoResponse` VO assembly and queries (A12, plan §7.1.1, §6.4).
 *
 * Key contracts (verified against upstream):
 * - Table `transaction_template` columns mirror `pkg/models/transaction_template.go:42-69`
 *   (`src/offline/db/columns.ts`). `type` stores the **API `TransactionType` (1-4)** directly
 *   (`transaction_template.go:48`), NEVER the DB `type=5` transfer second-leg encoding used by
 *   the `transaction` table, so `type` is passed through untouched.
 * - Tags live in the row's `tag_ids` comma-separated VARCHAR column (`:58`), NOT `transaction_tag_index`.
 * - `time` is `0`: the model has no `time` column; Go `toTransactionInfoResponse` hardcodes `Time: 0`
 *   (`transaction_template.go:431`) and `src/models/transaction_template.ts:21` passes `0` to `super`.
 * - `timeSequenceId` is `String(created_unix_time * 1000)` per Go `GetMinTransactionTimeFromUnixTime`
 *   (`utils/datetimes.go:520-522`) serialized with `json:"timeSequenceId,string"`.
 * - `utcOffset`: schedule templates (`template_type = 2`, `TRANSACTION_TEMPLATE_TYPE_SCHEDULE`) use
 *   `scheduled_timezone_utc_offset`; normal templates (`template_type = 1`) use the device's current
 *   minute offset `-new Date().getTimezoneOffset()` (plan §7.1.1, Go `serverUtcOffset` argument).
 * - Normal templates omit all `scheduled*` keys and `geoLocation` (`transaction_template.go:382`).
 */

import { ScheduledTransactionStatus } from '@/core/template.ts';
import type { TextualYearMonthDay } from '@/core/datetime.ts';
import type { ScheduledTransactionOccurrenceResponse, TransactionTemplateInfoResponse } from '@/models/transaction_template.ts';
import { decodeRawRowToRowData, selectAllRowsSql } from '../db/codec.ts';
import type { RowData } from '../db/codec.ts';
import type { SqliteTx, SqlValue } from '../db/driver.ts';

/** Template table type: `TRANSACTION_TEMPLATE_TYPE_SCHEDULE` (`transaction_template.go:16`). */
const TEMPLATE_TYPE_SCHEDULE = 2;
/** `TRANSACTION_TYPE_TRANSFER` in `pkg/models/transaction.go`. */
const TRANSACTION_TYPE_TRANSFER = 4;

/** `TRANSACTION_SCHEDULE_FREQUENCY_TYPE_DISABLED` (`transaction_template.go:24`). */
const SCHEDULE_FREQUENCY_DISABLED = 0;

/** Minimal query interface satisfied by both `SqliteDriver` and `SqliteTx`. */
export type TemplateQueryRunner = Pick<SqliteTx, 'query'>;

export interface ListTemplateVOsParams {
    templateType?: number | string;
    scheduledStatus?: number | string;
}

function toNumber(value: unknown, fallback = 0): number {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function toStr(value: unknown, fallback = ''): string {
    if (value === null || value === undefined) {
        return fallback;
    }
    return String(value);
}

function toIdStr(value: unknown): string {
    if (value === null || value === undefined || value === '') {
        return '0';
    }
    return String(value);
}

function toBool(value: unknown): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    return value !== null && value !== undefined && Number(value) !== 0;
}

/** Splits `tag_ids` (`transaction_template.go:58,416-418`); `''` / `'0'` -> `[]`. */
function parseTagIds(raw: unknown): string[] {
    const text = toStr(raw).trim();
    if (text === '' || text === '0') {
        return [];
    }
    return text
        .split(',')
        .map(part => part.trim())
        .filter(part => part !== '' && part !== '0');
}

/**
 * Mirrors `TransactionTemplate.GetScheduledStatus(now)` (`transaction_template.go:195-203`):
 * `0` (DISABLED freq) -> 2 (DISABLED), `scheduled_end_time < now` -> 3 (EXPIRED), else 1 (ACTIVE).
 */
function computeScheduledStatus(row: RowData, nowSec: number): ScheduledTransactionStatus {
    const freqType = toNumber(row['scheduled_frequency_type']);
    if (freqType === SCHEDULE_FREQUENCY_DISABLED) {
        return ScheduledTransactionStatus.Disabled;
    }
    const endTime = row['scheduled_end_time'];
    if (endTime !== null && endTime !== undefined && toNumber(endTime) < nowSec) {
        return ScheduledTransactionStatus.Expired;
    }
    return ScheduledTransactionStatus.Active;
}

/** Formats Unix seconds to `YYYY-MM-DD` (`FormatUnixTimeToLongDate`, `longDateFormat = "2006-01-02"`). */
function formatScheduledDate(unixSec: number, tzName: string, offsetMinutes: number): TextualYearMonthDay {
    if (tzName !== '') {
        try {
            const parts = new Intl.DateTimeFormat('en-US', {
                timeZone: tzName,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit'
            }).formatToParts(new Date(unixSec * 1000));
            const pick = (type: string): string => parts.find(p => p.type === type)?.value ?? '';
            const y = pick('year');
            const m = pick('month');
            const d = pick('day');
            if (y && m && d) {
                return `${y}-${m}-${d}` as TextualYearMonthDay;
            }
        } catch {
            // Invalid IANA timezone name -> fall back to fixed UTC offset like Go FixedZone.
        }
    }
    const shifted = new Date((unixSec + offsetMinutes * 60) * 1000);
    return shifted.toISOString().slice(0, 10) as TextualYearMonthDay;
}

/** Maps a decoded `transaction_template` `RowData` to `TransactionTemplateInfoResponse`. */
export function templateRowToVO(row: RowData, nowMs: number = Date.now()): TransactionTemplateInfoResponse {
    const templateType = toNumber(row['template_type']);
    const type = toNumber(row['type']); // API type 1-4 stored directly (never DB type=5 conversion)
    const isSchedule = templateType === TEMPLATE_TYPE_SCHEDULE;
    const nowSec = Math.floor(nowMs / 1000);
    const createdSec = toNumber(row['created_unix_time']);

    const base: TransactionTemplateInfoResponse = {
        id: toIdStr(row['template_id']),
        timeSequenceId: String(createdSec * 1000),
        type,
        categoryId: toIdStr(row['category_id']),
        time: 0,
        utcOffset: isSchedule
            ? toNumber(row['scheduled_timezone_utc_offset'])
            : -new Date(nowMs).getTimezoneOffset(),
        sourceAccountId: toIdStr(row['account_id']),
        sourceAmount: toNumber(row['amount']),
        destinationAccountId: toIdStr(row['related_account_id']),
        // TS `TransactionInfoResponse.destinationAmount` is `number` (required); non-transfer -> 0.
        destinationAmount: type === TRANSACTION_TYPE_TRANSFER ? toNumber(row['related_account_amount']) : 0,
        hideAmount: toBool(row['hide_amount']),
        tagIds: parseTagIds(row['tag_ids']),
        comment: toStr(row['comment']),
        editable: true,
        templateType,
        name: toStr(row['name']),
        displayOrder: toNumber(row['display_order']),
        hidden: toBool(row['hidden'])
    };

    if (!isSchedule) {
        // Normal templates omit `scheduled*` and `geoLocation` (`transaction_template.go:382`).
        return base;
    }

    const tzName = toStr(row['scheduled_timezone_name']);
    const offsetMinutes = toNumber(row['scheduled_timezone_utc_offset']);
    const startTime = row['scheduled_start_time'];
    const endTime = row['scheduled_end_time'];

    // `nextScheduledTime` is optional and omitted in local P1 fallback.
    return {
        ...base,
        scheduledFrequencyType: toNumber(row['scheduled_frequency_type']),
        scheduledFrequency: toStr(row['scheduled_frequency']),
        scheduledAt: toNumber(row['scheduled_at']),
        scheduledStatus: computeScheduledStatus(row, nowSec),
        timeZone: tzName,
        ...(startTime !== null && startTime !== undefined
            ? { scheduledStartDate: formatScheduledDate(toNumber(startTime), tzName, offsetMinutes) }
            : {}),
        ...(endTime !== null && endTime !== undefined
            ? { scheduledEndDate: formatScheduledDate(toNumber(endTime), tzName, offsetMinutes) }
            : {})
    };
}

/**
 * Lists non-deleted templates (`deleted = 0`) from local `transaction_template`, ordered by
 * `display_order ASC` (plan §7.1.1). `result` is a **VO array**.
 *
 * `scheduledStatus` filter note: `transaction_template` has **no `scheduled_status` column**
 * (`pkg/models/transaction_template.go:42-69`); upstream computes it via `GetScheduledStatus`
 * (`:195-203`) and filters with SQL on `scheduled_frequency_type` / `scheduled_end_time` in
 * `pkg/services/transaction_templates.go:73-80`, which is replicated verbatim below.
 */
export async function listTemplateVOs(
    driver: TemplateQueryRunner,
    params?: ListTemplateVOsParams
): Promise<TransactionTemplateInfoResponse[]> {
    const where: string[] = ['"deleted" = 0'];
    const bind: SqlValue[] = [];

    if (params?.templateType !== undefined && params.templateType !== null && params.templateType !== '') {
        where.push('"template_type" = ?');
        bind.push(Number(params.templateType));
    }

    if (params?.scheduledStatus !== undefined && params.scheduledStatus !== null && params.scheduledStatus !== '') {
        const status = Number(params.scheduledStatus);
        const nowSec = Math.floor(Date.now() / 1000);
        // Source: `pkg/services/transaction_templates.go:73-80` (`GetAllScheduledTemplatesByUid`).
        if (status === ScheduledTransactionStatus.Active) {
            where.push('"scheduled_frequency_type" <> ? AND ("scheduled_end_time" IS NULL OR "scheduled_end_time" >= ?)');
            bind.push(SCHEDULE_FREQUENCY_DISABLED, nowSec);
        } else if (status === ScheduledTransactionStatus.Disabled) {
            where.push('"scheduled_frequency_type" = ?');
            bind.push(SCHEDULE_FREQUENCY_DISABLED);
        } else if (status === ScheduledTransactionStatus.Expired) {
            where.push('"scheduled_frequency_type" <> ? AND "scheduled_end_time" < ?');
            bind.push(SCHEDULE_FREQUENCY_DISABLED, nowSec);
        }
    }

    const sql = `${selectAllRowsSql('transaction_template')} WHERE ${where.join(' AND ')} ORDER BY "display_order" ASC`;
    const rawRows = await driver.query<Record<string, unknown>>(sql, bind);
    return rawRows.map(r => templateRowToVO(decodeRawRowToRowData('transaction_template', r)));
}

/**
 * Fetches a single non-deleted template by `id` (decimal string bound directly, never via `Number`)
 * mapped with the same VO mapping. Returns `null` when not found (or soft-deleted).
 */
export async function getTemplateVOById(
    driver: TemplateQueryRunner,
    id: string
): Promise<TransactionTemplateInfoResponse | null> {
    const sql = `${selectAllRowsSql('transaction_template')} WHERE "template_id" = ? AND "deleted" = 0`;
    const rawRows = await driver.query<Record<string, unknown>>(sql, [id]);
    if (rawRows.length === 0 || !rawRows[0]) {
        return null;
    }
    return templateRowToVO(decodeRawRowToRowData('transaction_template', rawRows[0]));
}

/**
 * Local fallback for `services.getScheduledTransactionsInMonth({ year, month })`.
 *
 * Pinned by return type: `src/lib/services.ts` declares
 * `getScheduledTransactionsInMonth: ({ year, month }): ApiResponsePromise<ScheduledTransactionOccurrenceResponse[]>`
 * — its `result` generic is `ScheduledTransactionOccurrenceResponse[]` (**an array**, consumed via
 * `allScheduledTransactions.push(...result)` in `src/stores/transactionTemplate.ts`), NOT `{ items: [] }`.
 * Therefore local mode resolves an empty array `[]`.
 */
export function getScheduledInMonthLocalResult(): ScheduledTransactionOccurrenceResponse[] {
    return [];
}
