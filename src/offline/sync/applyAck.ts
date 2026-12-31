/**
 * Apply a single daemon ack envelope to the local offline SQLite database (task A18, §7.3 / D13 / D24).
 *
 * Invariants:
 * - Entry validation is read-only: wrong `deviceId` / `epoch`, missing `outbox` row, or malformed ack
 *   returns `'ignored'` with zero DB writes and never sends a confirm (`console.warn` left for diagnostics).
 * - Terminal `outbox.status` values are never regressed:
 *   - `'abandoned'` -> `'ignored'` (untouched forever).
 *   - `'acked'` -> `'skipped'` (`pending_confirm` left exactly as-is: never forced back to 1 or reset to 0).
 *   - `'failed'` + success ack -> allowed to upgrade via re-key to `'acked'`.
 * - Failure acks only mark `outbox` as `'failed'` (`pending_confirm = 1`, structured `last_error` JSON);
 *   local temporary rows (`X1`/`X2`) and their child rows are NEVER modified or deleted.
 * - Success acks re-key inside ONE `withTransaction` block (all IDs handled as decimal strings):
 *   Branch A (local temp `X1` exists) deletes ONLY temp `X1`/`X2` rows + their child rows (never blindly
 *   deletes `Y1`), then inserts/upserts ack server rows — except when `Y1` already existed locally at the
 *   SAME `transaction_time` (changes arrived first with potentially newer tags/notes), in which case local
 *   `Y1` and existing child rows are preserved and only missing rows are filled via `INSERT OR IGNORE`.
 *   Branch B (no local `X1`, rebuild/bootstrap path) never overwrites existing `Y1`/`Y2`/child rows and only
 *   fills missing rows via `INSERT OR IGNORE`.
 * - Common finishing steps (same tx): `id_map` upsert (using final local `Y1`/`Y2` `transaction_time` read back
 *   from SQLite), `outbox` -> `'acked'` (`pending_confirm = 1`, `last_error = NULL`), `offline_picture_cache`
 *   upsert pairing `offline_pictures_json` items by index with `serverPictureInfos` (`localPath` stored in
 *   `local_file_uri`). `deferred_replay` rows are NEVER deleted here (cleaned by A19 after deferred replay).
 * - `outbox.created_at` / `outbox.updated_at` and `id_map.acked_at` / `offline_picture_cache.created_at` use
 *   Unix SECONDS (`Math.floor(Date.now() / 1000)`), matching `DEFAULT (strftime('%s', 'now'))` in `migrate.ts`.
 */

import type { SqliteDriver, SqliteTx, SqlValue } from '../db/driver.ts';
import { getTableSpec } from '../db/columns.ts';
import {
    decodeRawRowToRowData,
    encodeRowDataToParams,
    quoteIdentifier,
    rowDataFromAckRow,
    selectRowByIdSql,
    upsertRowSql
} from '../db/codec.ts';
import type { AckEnvelope, RowData } from '../protocol/types.ts';

export type ApplySingleAckResult = 'rekeyed' | 'skipped' | 'failedMarked' | 'ignored';

export interface ApplySingleAckOptions {
    /** Optional file store handle (accepted for interface compatibility; core re-key does not touch files). */
    fileStore?: unknown;
    /** Invoked safely after a `'rekeyed'` transaction has committed. */
    onBalanceChanged?: () => void;
    /** Optional nested deps bag (`opts.deps.onBalanceChanged`) also supported. */
    deps?: {
        onBalanceChanged?: () => void;
    };
}

interface SyncStateRow {
    device_id: string | null;
    epoch: number | string;
}

interface OutboxRow {
    status: string;
    local_id: string;
    offline_pictures_json: string | null;
}

const SYNC_STATE_SQL = 'SELECT "device_id", "epoch" FROM "sync_state" WHERE "id" = 1';
const OUTBOX_SELECT_SQL = 'SELECT "status", "local_id", "offline_pictures_json" FROM "outbox" WHERE "seq" = ?';

const OUTBOX_MARK_FAILED_SQL =
    'UPDATE "outbox" SET "status" = \'failed\', "last_error" = ?, "pending_confirm" = 1, "updated_at" = ? WHERE "seq" = ?';

const OUTBOX_MARK_ACKED_SQL =
    'UPDATE "outbox" SET "status" = \'acked\', "server_id" = ?, "related_server_id" = ?, "pending_confirm" = 1, ' +
    '"last_error" = NULL, "updated_at" = ? WHERE "seq" = ?';

const ID_MAP_UPSERT_SQL =
    'INSERT INTO "id_map" ("local_id", "server_id", "related_local_id", "related_server_id", ' +
    '"server_transaction_time", "related_server_transaction_time", "acked_at") VALUES (?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT ("local_id") DO UPDATE SET "server_id" = excluded."server_id", ' +
    '"related_local_id" = excluded."related_local_id", "related_server_id" = excluded."related_server_id", ' +
    '"server_transaction_time" = excluded."server_transaction_time", ' +
    '"related_server_transaction_time" = excluded."related_server_transaction_time", ' +
    '"acked_at" = excluded."acked_at"';

const PICTURE_CACHE_UPSERT_SQL =
    'INSERT INTO "offline_picture_cache" ("picture_id", "local_file_uri", "created_at") VALUES (?, ?, ?) ' +
    'ON CONFLICT ("picture_id") DO UPDATE SET "local_file_uri" = excluded."local_file_uri"';

const INSERT_OR_IGNORE_SQL_CACHE = new Map<string, string>();

class LocalIdMismatchError extends Error {
    public constructor(outboxLocalId: string, ackLocalId: string) {
        super(`ack.localId (${ackLocalId}) does not match outbox.local_id (${outboxLocalId})`);
        this.name = 'LocalIdMismatchError';
    }
}

function nowUnixSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

function isNonNullObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes an embedded ack `RowData` into a complete canonical `RowData` for `table`:
 * - Projects onto `spec.columns` and validates/normalizes via `rowDataFromAckRow` (`id` -> decimal string,
 *   `bool` -> boolean, `int` -> number, `blobText` -> UTF-8 string).
 * - Any column key missing/`undefined` on a partial ack row is filled before validation so
 *   `encodeRowDataToParams` (which requires every `spec.columns` key present) never crashes on omissions:
 *   nullable columns (`!col.notNull`) -> `null`; non-null `bool` -> `false`; non-null `int` -> `0`;
 *   non-null `id` -> `'0'`; non-null `text`/`blobText` -> `''`. Primary keys are never invented (must be in ack).
 */
function normalizeFullRow(table: string, row: RowData): RowData {
    const spec = getTableSpec(table);
    const filled: RowData = isNonNullObject(row) ? { ...row } : {};

    for (const col of spec.columns) {
        if (filled[col.name] !== undefined) {
            continue;
        }
        if (col.pk) {
            continue;
        }
        if (!col.notNull) {
            filled[col.name] = null;
            continue;
        }
        switch (col.kind) {
            case 'bool':
                filled[col.name] = false;
                break;
            case 'int':
                filled[col.name] = 0;
                break;
            case 'id':
                filled[col.name] = '0';
                break;
            case 'text':
            case 'blobText':
                filled[col.name] = '';
                break;
        }
    }

    return rowDataFromAckRow(table, filled);
}

function insertOrIgnoreRowSql(table: string): string {
    const cached = INSERT_OR_IGNORE_SQL_CACHE.get(table);
    if (cached) {
        return cached;
    }
    const spec = getTableSpec(table);
    const colList = spec.columns.map(c => quoteIdentifier(c.name)).join(', ');
    const placeholders = spec.columns.map(() => '?').join(', ');
    const sql = `INSERT OR IGNORE INTO ${quoteIdentifier(spec.name)} (${colList}) VALUES (${placeholders})`;
    INSERT_OR_IGNORE_SQL_CACHE.set(table, sql);
    return sql;
}

function deleteByTransactionIdsSql(table: string, idCount: number): string {
    const placeholders = Array.from({ length: idCount }, () => '?').join(', ');
    return `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier('transaction_id')} IN (${placeholders})`;
}

async function readMirrorRowByPk(tx: SqliteTx, table: string, pk: string): Promise<RowData | null> {
    const rows = await tx.query<Record<string, unknown>>(selectRowByIdSql(table), [pk]);
    const first = rows[0];
    return first ? decodeRawRowToRowData(table, first) : null;
}

async function readTransactionTime(tx: SqliteTx, id: string): Promise<number | null> {
    const row = await readMirrorRowByPk(tx, 'transaction', id);
    if (!row || row['transaction_time'] === null || row['transaction_time'] === undefined) {
        return null;
    }
    return Number(row['transaction_time']);
}

async function upsertMirrorRow(tx: SqliteTx, table: string, cleanRow: RowData): Promise<void> {
    await tx.run(upsertRowSql(table), encodeRowDataToParams(table, cleanRow));
}

async function insertOrIgnoreMirrorRow(tx: SqliteTx, table: string, cleanRow: RowData): Promise<void> {
    await tx.run(insertOrIgnoreRowSql(table), encodeRowDataToParams(table, cleanRow));
}

function safeInvokeBalanceCallback(fn: (() => void) | undefined): void {
    if (!fn) {
        return;
    }
    try {
        fn();
    } catch (err) {
        console.warn('[applySingleAck] onBalanceChanged callback threw (already committed):', err);
    }
}

function fireBalanceChanged(opts?: ApplySingleAckOptions): void {
    safeInvokeBalanceCallback(opts?.onBalanceChanged);
    safeInvokeBalanceCallback(opts?.deps?.onBalanceChanged);
}

/**
 * Parses `outbox.offline_pictures_json` into positional `localPath` entries (`null` for missing entries so
 * positional alignment with `serverPictureInfos` is preserved).
 */
function parseOfflinePictureLocalPaths(jsonText: string | null): (string | null)[] {
    if (typeof jsonText !== 'string' || jsonText.trim() === '') {
        return [];
    }
    try {
        const parsed: unknown = JSON.parse(jsonText);
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed.map((item): string | null => {
            if (!isNonNullObject(item)) {
                return null;
            }
            const lp = item['localPath'];
            return typeof lp === 'string' && lp !== '' ? lp : null;
        });
    } catch (err) {
        console.warn('[applySingleAck] Failed to parse outbox.offline_pictures_json:', err);
        return [];
    }
}

async function applyFailureAck(
    driver: SqliteDriver,
    ack: AckEnvelope,
    seq: number
): Promise<ApplySingleAckResult> {
    const lastError = JSON.stringify({
        code: ack.error?.code ?? 'server_rejected',
        errorCode: ack.error?.errorCode ?? 0,
        message: ack.error?.message ?? ''
    });
    const updatedAt = nowUnixSeconds();

    return driver.withTransaction(async (tx): Promise<ApplySingleAckResult> => {
        const rows = await tx.query<OutboxRow>(OUTBOX_SELECT_SQL, [seq]);
        const current = rows[0];
        if (!current || current.status === 'abandoned') {
            return 'ignored';
        }
        if (current.status === 'acked') {
            return 'skipped';
        }

        await tx.run(OUTBOX_MARK_FAILED_SQL, [lastError, updatedAt, seq]);
        return 'failedMarked';
    });
}

interface NormalizedSuccessRows {
    cleanMain: RowData;
    cleanRelated: RowData | null;
    cleanTags: RowData[];
    cleanNotes: RowData | null;
    cleanPics: RowData[];
}

async function applySuccessAck(
    driver: SqliteDriver,
    ack: AckEnvelope,
    seq: number,
    normalized: NormalizedSuccessRows,
    opts?: ApplySingleAckOptions
): Promise<ApplySingleAckResult> {
    const { cleanMain, cleanRelated, cleanTags, cleanNotes, cleanPics } = normalized;
    const x1 = String(ack.localId);
    const x2 = ack.relatedLocalId != null ? String(ack.relatedLocalId) : null;
    const y1 = String(ack.serverId);
    const y2 = ack.relatedServerId != null ? String(ack.relatedServerId) : null;
    const tempIds: string[] = x2 !== null ? [x1, x2] : [x1];
    const tempParams: SqlValue[] = tempIds;

    let result: ApplySingleAckResult = 'rekeyed';
    try {
        await driver.withTransaction(async (tx) => {
            const outboxRows = await tx.query<OutboxRow>(OUTBOX_SELECT_SQL, [seq]);
            const outboxRow = outboxRows[0];
            if (!outboxRow || outboxRow.status === 'abandoned') {
                result = 'ignored';
                return;
            }
            if (outboxRow.status === 'acked') {
                result = 'skipped';
                return;
            }
            if (String(outboxRow.local_id) !== String(ack.localId)) {
                // Throw to guarantee full transaction rollback; caught outside -> `'ignored'` with 0 changes.
                throw new LocalIdMismatchError(String(outboxRow.local_id), String(ack.localId));
            }

            const x1Before = await readMirrorRowByPk(tx, 'transaction', x1);
            const y1Before = await readMirrorRowByPk(tx, 'transaction', y1);

            if (x1Before !== null) {
                // Branch A: local temp row X1 exists — strict delete-then-insert order (temp IDs ONLY).
                for (const childTable of [
                    'transaction_tag_index',
                    'transaction_notes',
                    'transaction_picture_info'
                ]) {
                    await tx.run(deleteByTransactionIdsSql(childTable, tempIds.length), tempParams);
                }
                await tx.run(deleteByTransactionIdsSql('transaction', tempIds.length), tempParams);

                if (y1Before === null) {
                    // Fresh server Y1: insert full ack server rows (UPSERT guards residual child PKs).
                    await upsertMirrorRow(tx, 'transaction', cleanMain);
                    if (cleanRelated !== null) {
                        await upsertMirrorRow(tx, 'transaction', cleanRelated);
                    }
                    for (const tag of cleanTags) {
                        await upsertMirrorRow(tx, 'transaction_tag_index', tag);
                    }
                    if (cleanNotes !== null) {
                        await upsertMirrorRow(tx, 'transaction_notes', cleanNotes);
                    }
                    for (const pic of cleanPics) {
                        await upsertMirrorRow(tx, 'transaction_picture_info', pic);
                    }
                } else if (Number(y1Before['transaction_time']) === Number(cleanMain['transaction_time'])) {
                    // Same-version protection: Y1 already landed locally from changes at the same version.
                    // Preserve local Y1 row & existing child rows (possibly newer tags/notes); only fill gaps.
                    await insertOrIgnoreMirrorRow(tx, 'transaction', cleanMain);
                    if (cleanRelated !== null) {
                        await insertOrIgnoreMirrorRow(tx, 'transaction', cleanRelated);
                    }
                    for (const tag of cleanTags) {
                        await insertOrIgnoreMirrorRow(tx, 'transaction_tag_index', tag);
                    }
                    if (cleanNotes !== null) {
                        await insertOrIgnoreMirrorRow(tx, 'transaction_notes', cleanNotes);
                    }
                    for (const pic of cleanPics) {
                        await insertOrIgnoreMirrorRow(tx, 'transaction_picture_info', pic);
                    }
                } else {
                    // Local Y1 exists but has a different (older) transaction_time -> overwrite with ack row.
                    await upsertMirrorRow(tx, 'transaction', cleanMain);
                    if (cleanRelated !== null) {
                        await upsertMirrorRow(tx, 'transaction', cleanRelated);
                    }
                    for (const tag of cleanTags) {
                        await upsertMirrorRow(tx, 'transaction_tag_index', tag);
                    }
                    if (cleanNotes !== null) {
                        await upsertMirrorRow(tx, 'transaction_notes', cleanNotes);
                    }
                    for (const pic of cleanPics) {
                        await upsertMirrorRow(tx, 'transaction_picture_info', pic);
                    }
                }
            } else {
                // Branch B: no local temp X1 (fresh install / rebuild path) — never overwrite local rows,
                // only INSERT OR IGNORE missing rows (Y2 included when missing, child rows by PK).
                await insertOrIgnoreMirrorRow(tx, 'transaction', cleanMain);
                if (cleanRelated !== null) {
                    await insertOrIgnoreMirrorRow(tx, 'transaction', cleanRelated);
                }
                for (const tag of cleanTags) {
                    await insertOrIgnoreMirrorRow(tx, 'transaction_tag_index', tag);
                }
                if (cleanNotes !== null) {
                    await insertOrIgnoreMirrorRow(tx, 'transaction_notes', cleanNotes);
                }
                for (const pic of cleanPics) {
                    await insertOrIgnoreMirrorRow(tx, 'transaction_picture_info', pic);
                }
            }

            // Common finishing steps (same transaction).
            const nowSec = nowUnixSeconds();
            const fallbackMainTime = cleanMain['transaction_time'] != null ? Number(cleanMain['transaction_time']) : null;
            const finalY1Time = (await readTransactionTime(tx, y1)) ?? fallbackMainTime;
            const finalY2Time = y2 !== null ? await readTransactionTime(tx, y2) : null;

            await tx.run(ID_MAP_UPSERT_SQL, [
                x1, y1, x2, y2, finalY1Time, finalY2Time, nowSec
            ]);
            if (x2 !== null && y2 !== null) {
                await tx.run(ID_MAP_UPSERT_SQL, [
                    x2, y2, x1, y1, finalY2Time, finalY1Time, nowSec
                ]);
            }

            await tx.run(OUTBOX_MARK_ACKED_SQL, [y1, y2, nowSec, seq]);

            const localPaths = parseOfflinePictureLocalPaths(outboxRow.offline_pictures_json);
            if (localPaths.length > 0 && cleanPics.length > 0) {
                const pairCount = Math.min(localPaths.length, cleanPics.length);
                for (let i = 0; i < pairCount; i++) {
                    const localPath = localPaths[i] ?? null;
                    const pic = cleanPics[i];
                    const picIdRaw = pic ? pic['picture_id'] : null;
                    if (localPath === null || picIdRaw === null || picIdRaw === undefined) {
                        continue;
                    }
                    await tx.run(PICTURE_CACHE_UPSERT_SQL, [String(picIdRaw), localPath, nowSec]);
                }
            }

            // NEVER delete anything from `deferred_replay` here (A19 handles deferred replay & cleanup).
        });
    } catch (err) {
        if (err instanceof LocalIdMismatchError) {
            console.warn(`[applySingleAck] seq=${seq} ignored (rolled back, 0 changes):`, err.message);
            return 'ignored';
        }
        throw err;
    }

    if (result === 'rekeyed') {
        fireBalanceChanged(opts);
    }
    return result;
}

/**
 * Applies one `AckEnvelope` idempotently.
 *
 * Returns:
 * - `'rekeyed'`: success ack applied and committed (Branch A or Branch B); `onBalanceChanged` fired post-commit.
 * - `'skipped'`: `outbox.status` was already `'acked'` (or raced to `'acked'` inside tx); `pending_confirm` untouched.
 * - `'failedMarked'`: failure ack marked `outbox.status = 'failed'`, `pending_confirm = 1`, structured `last_error`.
 * - `'ignored'`: malformed ack, `deviceId`/`epoch` mismatch, unknown `outbox.seq`, `'abandoned'` row, or
 *   `localId` mismatch (rolled back inside tx, 0 DB changes).
 */
export async function applySingleAck(
    driver: SqliteDriver,
    ack: AckEnvelope,
    opts?: ApplySingleAckOptions
): Promise<ApplySingleAckResult> {
    if (!isNonNullObject(ack) || typeof ack.seq !== 'number' || !Number.isFinite(ack.seq)) {
        return 'ignored';
    }

    const syncRows = await driver.query<SyncStateRow>(SYNC_STATE_SQL);
    const syncRow = syncRows[0];
    if (!syncRow || ack.deviceId !== String(syncRow.device_id) || Number(ack.epoch) !== Number(syncRow.epoch)) {
        console.warn(
            `[applySingleAck] Ignoring ack seq=${ack.seq}: device/epoch mismatch ` +
            `(ack deviceId=${String(ack.deviceId)} epoch=${String(ack.epoch)}, ` +
            `local deviceId=${syncRow ? String(syncRow.device_id) : 'none'} epoch=${syncRow ? String(syncRow.epoch) : 'none'})`
        );
        return 'ignored';
    }

    const outboxRows = await driver.query<OutboxRow>(OUTBOX_SELECT_SQL, [ack.seq]);
    const outboxRow = outboxRows[0];
    if (!outboxRow) {
        console.warn(`[applySingleAck] Ignoring ack seq=${ack.seq}: no local outbox row found`);
        return 'ignored';
    }

    if (outboxRow.status === 'abandoned') {
        return 'ignored';
    }
    if (outboxRow.status === 'acked') {
        return 'skipped';
    }

    if (ack.status !== 'success' || !ack.serverId) {
        return applyFailureAck(driver, ack, ack.seq);
    }

    // Normalize pure row payloads outside the write transaction to keep the SQLite write lock hold short.
    const normalized: NormalizedSuccessRows = {
        cleanMain: normalizeFullRow('transaction', ack.serverTransaction),
        cleanRelated: ack.relatedServerTransaction != null
            ? normalizeFullRow('transaction', ack.relatedServerTransaction)
            : null,
        cleanTags: Array.isArray(ack.serverTagIndexes)
            ? ack.serverTagIndexes.map(r => normalizeFullRow('transaction_tag_index', r))
            : [],
        cleanNotes: ack.serverNotes != null
            ? normalizeFullRow('transaction_notes', ack.serverNotes)
            : null,
        cleanPics: Array.isArray(ack.serverPictureInfos)
            ? ack.serverPictureInfos.map(r => normalizeFullRow('transaction_picture_info', r))
            : []
    };

    return applySuccessAck(driver, ack, ack.seq, normalized, opts);
}
