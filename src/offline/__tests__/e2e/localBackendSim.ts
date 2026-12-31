/**
 * Local ezbookkeeping backend simulator for offline-sync E2E tests (task Z01).
 *
 * - Uses `node:sqlite` (`DatabaseSync`) backed by a REAL file at `opts.dbPath` and the exact
 *   A02 mirror DDL (`buildCreateMirrorTableSql` for all 10 mirror tables, which covers every
 *   column `sync-daemon/internal/snapshot/tables.go` selects, including the 28-column `user` whitelist).
 * - Listens on `127.0.0.1:0` (ephemeral loopback port); refuses non-loopback hosts or port 8081.
 * - Reproduces upstream write semantics relevant to D20 / daemon replay:
 *   - Bearer token auth (`202001` on 401), `X-Timezone-Offset` integer header check (`200008` on 400).
 *   - `clientSessionId` in-memory dedup window (`clearDuplicateMemory()` == container restart).
 *   - Account / category / tag / picture validation with real upstream numeric `errorCode`s.
 *   - Same-second slot allocation (including `deleted=1` rows occupying slots, main slot <= 998,
 *     spillover to next second up to 60s), transfer second leg `type=5` at `mainTime + 1`.
 *   - If the second-leg millisecond slot is already physically occupied -> HTTP 500
 *     `errorCode: 200001` with FULL rollback (zero partial rows).
 *   - Tags (`transaction_tag_index`), notes (`transaction_notes` BLOB), picture linking
 *     (`transaction_picture_info.transaction_id` 0 -> main id), account balance updates,
 *     and `MODIFY_BALANCE` / before-balance-modification (`205028` / `205010`) checks.
 */

import { Buffer } from 'node:buffer';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';

import { buildCreateMirrorTableSql, MIRROR_TABLE_NAMES } from '../../db/columns.ts';

export const DEFAULT_SIM_TOKEN = 'test-api-token';
export const DEFAULT_SIM_UID = '10001';
export const DEFAULT_SIM_DUPLICATE_INTERVAL_SEC = 300;
export const DEFAULT_MAX_PICTURE_SIZE = 10 * 1024 * 1024;
export const DEFAULT_PICTURE_EXTENSIONS: readonly string[] = ['jpg', 'jpeg', 'png', 'gif', 'webp'];
export const PRODUCTION_PORT = 8081;

/** Upstream numeric error codes (`pkg/errs`: CATEGORY_NORMAL*100000 + SubCategory*1000 + Index). */
export const SIM_ERROR_CODES = {
    incompleteOrIncorrectSubmission: 200000,
    operationFailed: 200001,
    clientTimezoneOffsetInvalid: 200008,
    exceedMaxUploadFileSize: 200017,
    noFilesUploaded: 200015,
    unauthorizedAccess: 202001,
    accountNotFound: 204001,
    sourceAccountNotFound: 204011,
    destinationAccountNotFound: 204012,
    transactionNotFound: 205001,
    transactionTypeInvalid: 205002,
    sourceAndDestinationEqual: 205003,
    destinationAccountCannotBeSet: 205005,
    tooMuchTransactionInOneSecond: 205007,
    balanceModificationCannotSetCategory: 205008,
    balanceModificationCannotAddWhenNotEmpty: 205010,
    accountHidden: 205011,
    tooManyTags: 205023,
    tooManyPictures: 205024,
    beforeBalanceModification: 205028,
    amountInvalid: 205045,
    categoryNotFound: 206001,
    categoryTypeInvalid: 206002,
    primaryCategoryForTransaction: 206005,
    tagNotFound: 207001,
    pictureIdInvalid: 211000,
    pictureNotFound: 211001,
    exceedMaxPictureSize: 211006,
    imageTypeNotSupported: 100006
} as const;

export interface LocalBackendSimOptions {
    /** SQLite database file path (created if missing; parent directory is created). */
    dbPath: string;
    /** API token accepted via `Authorization: Bearer <token>` (default `'test-api-token'`). */
    token?: string;
    /** Alias of `token`. */
    apiToken?: string;
    /** Loopback bind host (default `'127.0.0.1'`); non-loopback values are rejected. */
    host?: string;
    /** Fixed port (default `0` ephemeral); `8081` is always rejected. */
    port?: number;
    /** Test user uid (default `'10001'`). */
    uid?: string;
    /** Test username (default `'test'`). */
    username?: string;
    /** Duplicate-submission window in seconds (`0` disables dedup; default `300`). */
    duplicateIntervalSec?: number;
    /** Max picture upload size in bytes (default 10 MiB). */
    maxPictureSize?: number;
    /** Allowed picture extensions without dots, lowercase (default jpg/jpeg/png/gif/webp). */
    allowedPictureExtensions?: readonly string[];
    /** Directory for stored picture files (default `<dirname(dbPath)>/storage`). */
    storageDir?: string;
}

export interface SimRequestLogEntry {
    method: string;
    /** URL pathname (e.g. `/api/v1/transactions/add.json`). */
    path: string;
    /** Raw request URL (pathname + query). */
    url: string;
    /** Parsed JSON body object when request is JSON, else `null`. */
    body: Record<string, unknown> | null;
    /** Raw body text (UTF-8) for JSON requests; `''` for binary/multipart. */
    bodyText: string;
    bodyLength: number;
    timezoneOffset: string | null;
    /** Alias of `timezoneOffset`. */
    xTimezoneOffset: string | null;
    /** Arrival time `Date.now()` (ms). */
    arrivedAt: number;
    /** Alias of `arrivedAt`. */
    timestamp: number;
    clientSessionId: string | null;
    /** HTTP status code sent back to client (populated when response finishes). */
    statusCode?: number;
}

export interface SimSeedIds {
    uid: string;
    cnyAccountId: string;
    usdAccountId: string;
    incomeCategoryId: string;
    expenseCategoryId: string;
    transportExpenseCategoryId: string;
    transferCategoryId: string;
    tagIds: string[];
}

export interface LocalBackendSim {
    /** Origin URL `http://127.0.0.1:<port>` (no trailing slash, no `/api`). */
    url: string;
    host: string;
    port: number;
    dbPath: string;
    storageDir: string;
    token: string;
    /** Default test token (alias of `token`). */
    apiToken: string;
    /** `add.json` request log (array reference is stable; `clearRequestsLog()` empties in place). */
    requestsLog: SimRequestLogEntry[];
    /** Log of ALL `/api/` requests (upload, remove_unused, get, etc.). */
    allRequestsLog: SimRequestLogEntry[];
    /** Seeded default IDs for convenient test payloads. */
    ids: SimSeedIds;
    /** Raw `DatabaseSync` handle for direct test fixture seeding/assertions (closed by `sim.close()`). */
    db: DatabaseSync;
    clearRequestsLog(): void;
    clearDuplicateMemory(): void;
    duplicateMemorySize(): number;
    /** Write a consistent standalone SQLite snapshot copy (defaults to `<dbPath>.snapshot-<ts>.db`). */
    createSnapshot(destPath?: string): string;
    close(): Promise<void>;
}

interface DbRow {
    [key: string]: unknown;
}

interface SimResponse {
    status: number;
    payload: unknown;
    contentType?: string;
}

class SimHttpError extends Error {
    public readonly status: number;
    public readonly errorCode: number;

    public constructor(status: number, errorCode: number, message: string) {
        super(message);
        this.status = status;
        this.errorCode = errorCode;
    }
}

function assertLoopbackHost(host: string): void {
    const clean = host.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
    if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1' || clean.startsWith('127.')) {
        return;
    }
    throw new Error(`localBackendSim: refusing non-loopback host "${host}"`);
}

function queryAll(db: DatabaseSync, sql: string, ...params: Array<string | number | bigint | Uint8Array | null>): DbRow[] {
    return db.prepare(sql).all(...params) as unknown as DbRow[];
}

function queryOne(db: DatabaseSync, sql: string, ...params: Array<string | number | bigint | Uint8Array | null>): DbRow | undefined {
    return db.prepare(sql).get(...params) as unknown as DbRow | undefined;
}

function toText(value: unknown): string {
    if (value === null || value === undefined) {
        return '';
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
        return String(value);
    }
    return String(value);
}

function toNum(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on('data', (chunk: Buffer | string) => {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += b.length;
            if (total > 64 * 1024 * 1024) {
                reject(new SimHttpError(413, SIM_ERROR_CODES.exceedMaxUploadFileSize, 'request body too large'));
                req.destroy();
                return;
            }
            chunks.push(b);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

interface MultipartPart {
    name: string;
    filename: string | null;
    data: Buffer;
}

function parseMultipart(raw: Buffer, contentType: string): MultipartPart[] {
    const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    const boundary = match ? (match[1] ?? match[2] ?? '').trim() : '';
    if (!boundary) {
        throw new SimHttpError(400, SIM_ERROR_CODES.incompleteOrIncorrectSubmission, 'multipart boundary missing');
    }
    const delimiter = Buffer.from(`--${boundary}`, 'utf8');
    const parts: MultipartPart[] = [];
    let cursor = raw.indexOf(delimiter);
    while (cursor !== -1) {
        const next = raw.indexOf(delimiter, cursor + delimiter.length);
        if (next === -1) {
            break;
        }
        let segment = raw.subarray(cursor + delimiter.length, next);
        if (segment.subarray(0, 2).toString('latin1') === '\r\n') {
            segment = segment.subarray(2);
        }
        if (segment.subarray(Math.max(0, segment.length - 2)).toString('latin1') === '\r\n') {
            segment = segment.subarray(0, segment.length - 2);
        }
        const headerEnd = segment.indexOf('\r\n\r\n');
        if (headerEnd !== -1) {
            const headerText = segment.subarray(0, headerEnd).toString('utf8');
            const data = segment.subarray(headerEnd + 4);
            const dispLine = headerText.split('\r\n').find(line => /^content-disposition:/i.test(line)) ?? '';
            const nameMatch = /(?:^|;)\s*name="([^"]*)"/i.exec(dispLine);
            const fileMatch = /(?:^|;)\s*filename="([^"]*)"/i.exec(dispLine);
            parts.push({
                name: nameMatch?.[1] ?? '',
                filename: fileMatch ? fileMatch[1] ?? '' : null,
                data
            });
        }
        cursor = next;
    }
    return parts;
}

function idString(value: unknown): string {
    const s = toText(value).trim();
    return s;
}

function asStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const out: string[] = [];
    for (const item of value) {
        const s = idString(item);
        if (s !== '') {
            out.push(s);
        }
    }
    return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendJson(res: ServerResponse, status: number, payload: unknown, contentType = 'application/json'): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
        'Content-Type': contentType,
        'Content-Length': String(body.length)
    });
    res.end(body);
}

function errorPayload(errorCode: number, errorMessage: string): Record<string, unknown> {
    return { success: false, errorCode, errorMessage };
}

export async function startLocalBackendSim(opts: LocalBackendSimOptions): Promise<LocalBackendSim> {
    if (!opts || typeof opts.dbPath !== 'string' || opts.dbPath.trim() === '') {
        throw new Error('localBackendSim: opts.dbPath is required');
    }
    const host = opts.host ?? '127.0.0.1';
    assertLoopbackHost(host);
    const requestedPort = opts.port ?? 0;
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535 || requestedPort === PRODUCTION_PORT) {
        throw new Error(`localBackendSim: refusing port ${requestedPort} (must be 0..65535 and != ${PRODUCTION_PORT})`);
    }

    const token = opts.token ?? opts.apiToken ?? DEFAULT_SIM_TOKEN;
    const uid = opts.uid ?? DEFAULT_SIM_UID;
    const username = opts.username ?? 'test';
    const duplicateIntervalSec = opts.duplicateIntervalSec ?? DEFAULT_SIM_DUPLICATE_INTERVAL_SEC;
    const maxPictureSize = opts.maxPictureSize ?? DEFAULT_MAX_PICTURE_SIZE;
    const allowedExts = (opts.allowedPictureExtensions ?? DEFAULT_PICTURE_EXTENSIONS).map(e => e.toLowerCase().replace(/^\.+/, ''));
    const dbPath = path.resolve(opts.dbPath);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const storageDir = path.resolve(opts.storageDir ?? path.join(path.dirname(dbPath), 'storage'));
    fs.mkdirSync(storageDir, { recursive: true });

    const db = new DatabaseSync(dbPath);
    for (const table of MIRROR_TABLE_NAMES) {
        db.exec(buildCreateMirrorTableSql(table));
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const seedIds: SimSeedIds = {
        uid,
        cnyAccountId: '101',
        usdAccountId: '102',
        incomeCategoryId: '201',
        expenseCategoryId: '202',
        transportExpenseCategoryId: '203',
        transferCategoryId: '204',
        tagIds: ['301', '302', '303']
    };

    seedDatabase(db, uid, username, nowSec);

    // Allocate monotonically increasing positive integer IDs above any pre-existing rows.
    const nextTransactionId = makeCounter(db, 'SELECT COALESCE(MAX(transaction_id), 1000000) AS m FROM "transaction"', 1000000);
    const nextPictureId = makeCounter(db, 'SELECT COALESCE(MAX(picture_id), 500000) AS m FROM "transaction_picture_info"', 500000);
    const nextTagIndexId = makeCounter(db, 'SELECT COALESCE(MAX(tag_index_id), 700000) AS m FROM "transaction_tag_index"', 700000);

    const dedupMap = new Map<string, Record<string, unknown>>();
    const pictureDedupMap = new Map<string, Record<string, unknown>>();
    const requestsLog: SimRequestLogEntry[] = [];
    const allRequestsLog: SimRequestLogEntry[] = [];

    let boundUrl = '';

    function pictureVo(picRow: DbRow): Record<string, unknown> {
        const picId = toText(picRow['picture_id']);
        return {
            pictureId: picId,
            originalUrl: `${boundUrl}/pictures/${encodeURIComponent(picId)}?token=server-generated`
        };
    }

    function getPicturesForTx(txId: string): Record<string, unknown>[] {
        const rows = queryAll(
            db,
            'SELECT picture_id, picture_extension FROM "transaction_picture_info" WHERE uid = ? AND transaction_id = ? AND deleted = 0 ORDER BY picture_id ASC',
            uid,
            txId
        );
        return rows.map(pictureVo);
    }

    function buildTransactionVo(row: DbRow): Record<string, unknown> {
        const txId = toText(row['transaction_id']);
        const dbType = toNum(row['type']);
        const apiType = dbType === 5 ? 4 : dbType; // second leg type=5 represents a transfer
        const txTime = toNum(row['transaction_time']);
        const tagRows = queryAll(
            db,
            'SELECT tag_id FROM "transaction_tag_index" WHERE uid = ? AND transaction_id = ? AND deleted = 0 ORDER BY tag_index_id ASC',
            uid,
            txId
        );
        const tagIds = tagRows.map(r => toText(r['tag_id']));
        const notesRow = queryOne(
            db,
            'SELECT content FROM "transaction_notes" WHERE transaction_id = ? AND deleted = 0',
            txId
        );
        let notes: string | undefined;
        if (notesRow && notesRow['content'] !== null && notesRow['content'] !== undefined) {
            const rawContent = notesRow['content'];
            notes = typeof rawContent === 'string'
                ? rawContent
                : rawContent instanceof Uint8Array
                    ? Buffer.from(rawContent).toString('utf8')
                    : String(rawContent);
        }

        const vo: Record<string, unknown> = {
            id: txId,
            timeSequenceId: String(txTime),
            type: apiType,
            categoryId: toText(row['category_id']),
            time: Math.floor(txTime / 1000),
            utcOffset: toNum(row['timezone_utc_offset']),
            sourceAccountId: toText(row['account_id']),
            sourceAmount: toNum(row['amount']),
            hideAmount: toNum(row['hide_amount']) !== 0,
            tagIds,
            pictures: getPicturesForTx(txId),
            comment: toText(row['comment']),
            editable: true
        };
        if (dbType === 4) {
            vo['destinationAccountId'] = toText(row['related_account_id']);
            vo['destinationAmount'] = toNum(row['related_account_amount']);
            vo['relatedId'] = toText(row['related_id']);
        }
        if (notes !== undefined) {
            vo['notes'] = notes;
        }
        return vo;
    }

    function validateAccountExists(accountId: string, errorCode: number, message: string): DbRow {
        const row = queryOne(
            db,
            'SELECT * FROM "account" WHERE account_id = ? AND uid = ? AND deleted = 0',
            accountId,
            uid
        );
        if (!row) {
            throw new SimHttpError(400, errorCode, message);
        }
        if (toNum(row['hidden']) !== 0) {
            throw new SimHttpError(400, SIM_ERROR_CODES.accountHidden, 'cannot add transaction to hidden account');
        }
        return row;
    }

    function processAddTransaction(body: Record<string, unknown>): Record<string, unknown> {
        const type = toNum(body['type']);
        if (!Number.isInteger(type) || type < 1 || type > 4) {
            throw new SimHttpError(400, SIM_ERROR_CODES.transactionTypeInvalid, 'transaction type is invalid');
        }
        const timeSec = toNum(body['time']);
        if (!Number.isInteger(timeSec) || timeSec <= 0) {
            throw new SimHttpError(400, SIM_ERROR_CODES.incompleteOrIncorrectSubmission, 'time must be positive unix seconds');
        }
        const sourceAccountId = idString(body['sourceAccountId']);
        if (!/^[0-9]+$/.test(sourceAccountId) || Number(sourceAccountId) <= 0) {
            throw new SimHttpError(400, SIM_ERROR_CODES.sourceAccountNotFound, 'source account not found');
        }
        const sourceAmount = toNum(body['sourceAmount']);
        if (!Number.isFinite(sourceAmount) || !Number.isInteger(sourceAmount) || (type !== 1 && sourceAmount <= 0)) {
            throw new SimHttpError(400, SIM_ERROR_CODES.amountInvalid, 'amount invalid');
        }

        const isTransfer = type === 4;
        const destAccountId = isTransfer ? idString(body['destinationAccountId']) : '0';
        if (!isTransfer && body['destinationAccountId'] !== undefined && idString(body['destinationAccountId']) !== '0' && idString(body['destinationAccountId']) !== '') {
            throw new SimHttpError(400, SIM_ERROR_CODES.destinationAccountCannotBeSet, 'non-transfer destination account cannot be set');
        }
        if (isTransfer && (!/^[0-9]+$/.test(destAccountId) || Number(destAccountId) <= 0)) {
            throw new SimHttpError(400, SIM_ERROR_CODES.destinationAccountNotFound, 'destination account not found');
        }
        if (isTransfer && destAccountId === sourceAccountId) {
            throw new SimHttpError(400, SIM_ERROR_CODES.sourceAndDestinationEqual, 'source and destination account must differ');
        }
        const destAmount = isTransfer
            ? (body['destinationAmount'] !== undefined && body['destinationAmount'] !== null
                ? toNum(body['destinationAmount'])
                : sourceAmount)
            : 0;
        if (isTransfer && (!Number.isInteger(destAmount) || destAmount < 0)) {
            throw new SimHttpError(400, SIM_ERROR_CODES.amountInvalid, 'destination amount invalid');
        }

        const tagIds = Array.from(new Set(asStringArray(body['tagIds'])));
        if (tagIds.length > 10) {
            throw new SimHttpError(400, SIM_ERROR_CODES.tooManyTags, 'too many tags');
        }
        const pictureIds = Array.from(new Set(asStringArray(body['pictureIds'])));
        if (pictureIds.length > 10) {
            throw new SimHttpError(400, SIM_ERROR_CODES.tooManyPictures, 'too many pictures');
        }
        const comment = typeof body['comment'] === 'string' ? body['comment'] : '';
        const notesText = typeof body['notes'] === 'string' ? body['notes'] : '';
        const utcOffset = Number.isInteger(Number(body['utcOffset'])) ? Math.trunc(Number(body['utcOffset'])) : 0;
        const categoryIdRaw = idString(body['categoryId']);
        const categoryId = categoryIdRaw === '' ? '0' : categoryIdRaw;

        db.exec('BEGIN IMMEDIATE');
        try {
            const sourceAccount = validateAccountExists(sourceAccountId, SIM_ERROR_CODES.sourceAccountNotFound, 'source account not found');
            let destAccount: DbRow | undefined;
            if (isTransfer) {
                destAccount = validateAccountExists(destAccountId, SIM_ERROR_CODES.destinationAccountNotFound, 'destination account not found');
            }

            if (type === 1) {
                if (categoryId !== '0') {
                    throw new SimHttpError(400, SIM_ERROR_CODES.balanceModificationCannotSetCategory, 'balance modification transaction cannot set category');
                }
            } else {
                const category = queryOne(
                    db,
                    'SELECT * FROM "transaction_category" WHERE category_id = ? AND uid = ? AND deleted = 0',
                    categoryId,
                    uid
                );
                if (!category) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.categoryNotFound, 'transaction category not found');
                }
                const categoryDbType = toNum(category['type']);
                if (toNum(category['parent_category_id']) === 0) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.primaryCategoryForTransaction, 'cannot use primary category for transaction');
                }
                const expectedCatType = type === 2 ? 1 : type === 3 ? 2 : 3;
                if (categoryDbType !== expectedCatType) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.categoryTypeInvalid, 'transaction category type is invalid');
                }
            }

            for (const tagId of tagIds) {
                const tag = queryOne(db, 'SELECT tag_id FROM "transaction_tag" WHERE tag_id = ? AND uid = ? AND deleted = 0', tagId, uid);
                if (!tag) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.tagNotFound, 'transaction tag not found');
                }
            }

            for (const picId of pictureIds) {
                const pic = queryOne(
                    db,
                    'SELECT picture_id, transaction_id FROM "transaction_picture_info" WHERE picture_id = ? AND uid = ? AND deleted = 0',
                    picId,
                    uid
                );
                if (!pic) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.pictureNotFound, 'transaction picture not found');
                }
            }

            // Same-second slot allocation: physical rows (INCLUDING deleted=1) occupy slots.
            // Upstream main leg never exceeds offset 998 so +1 second-leg stays in the same second.
            const baseSec = Math.floor(timeSec);
            let mainTime = -1;
            let occupied = new Set<number>();
            for (let offsetSec = 0; offsetSec < 60; offsetSec++) {
                const sec = baseSec + offsetSec;
                const lo = sec * 1000;
                const hi = sec * 1000 + 999;
                const rows = queryAll(
                    db,
                    'SELECT transaction_time FROM "transaction" WHERE uid = ? AND transaction_time BETWEEN ? AND ?',
                    uid,
                    lo,
                    hi
                );
                occupied = new Set(rows.map(r => toNum(r['transaction_time'])));
                for (let off = 0; off <= 998; off++) {
                    if (!occupied.has(lo + off)) {
                        mainTime = lo + off;
                        break;
                    }
                }
                if (mainTime !== -1) {
                    break;
                }
            }
            if (mainTime === -1) {
                throw new SimHttpError(400, SIM_ERROR_CODES.tooMuchTransactionInOneSecond, 'too much transaction in one second');
            }

            if (type === 1) {
                const other = queryOne(
                    db,
                    'SELECT transaction_id FROM "transaction" WHERE uid = ? AND account_id = ? AND deleted = 0 LIMIT 1',
                    uid,
                    sourceAccountId
                );
                if (other) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.balanceModificationCannotAddWhenNotEmpty, 'balance modification account is not empty');
                }
            } else {
                const beforeModify = isTransfer
                    ? queryOne(
                        db,
                        'SELECT transaction_id FROM "transaction" WHERE uid = ? AND type = 1 AND deleted = 0 AND transaction_time >= ? AND (account_id = ? OR account_id = ?) LIMIT 1',
                        uid,
                        mainTime,
                        sourceAccountId,
                        destAccountId
                    )
                    : queryOne(
                        db,
                        'SELECT transaction_id FROM "transaction" WHERE uid = ? AND type = 1 AND deleted = 0 AND transaction_time >= ? AND account_id = ? LIMIT 1',
                        uid,
                        mainTime,
                        sourceAccountId
                    );
                if (beforeModify) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.beforeBalanceModification, 'cannot add transaction before balance modification transaction');
                }
            }

            const mainId = String(nextTransactionId.next());
            const relatedId = isTransfer ? String(nextTransactionId.next()) : '0';
            const secondTime = isTransfer ? mainTime + 1 : 0;
            if (isTransfer) {
                if (Math.floor(secondTime / 1000) !== Math.floor(mainTime / 1000)) {
                    throw new SimHttpError(400, SIM_ERROR_CODES.tooMuchTransactionInOneSecond, 'second leg crosses second boundary');
                }
                // Spec Z01: if the second-leg slot is physically occupied by ANY row -> 500 + rollback (0 rows written).
                const conflict = queryOne(
                    db,
                    'SELECT transaction_id FROM "transaction" WHERE transaction_time = ? LIMIT 1',
                    secondTime
                );
                if (conflict || occupied.has(secondTime)) {
                    throw new SimHttpError(500, SIM_ERROR_CODES.operationFailed, 'operation failed');
                }
            }

            const currentBalance = toNum(sourceAccount['balance']);
            const relatedAccountId = isTransfer ? destAccountId : (type === 1 ? sourceAccountId : '0');
            const relatedAccountAmount = isTransfer ? destAmount : (type === 1 ? sourceAmount - currentBalance : 0);
            const tsNow = Math.floor(Date.now() / 1000);
            const geo = isPlainObject(body['geoLocation']) ? body['geoLocation'] : null;
            const geoLon = geo && typeof geo['longitude'] === 'number' ? geo['longitude'] : 0;
            const geoLat = geo && typeof geo['latitude'] === 'number' ? geo['latitude'] : 0;
            const hideAmount = body['hideAmount'] ? 1 : 0;

            const insertTxSql = `INSERT INTO "transaction" (
                transaction_id, uid, deleted, type, category_id, account_id, transaction_time,
                timezone_utc_offset, amount, related_id, related_account_id, related_account_amount,
                hide_amount, comment, geo_longitude, geo_latitude, created_ip, created_unix_time, updated_unix_time
            ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '127.0.0.1', ?, ?)`;

            db.prepare(insertTxSql).run(
                mainId,
                uid,
                isTransfer ? 4 : type,
                categoryId,
                sourceAccountId,
                mainTime,
                utcOffset,
                sourceAmount,
                relatedId,
                relatedAccountId,
                relatedAccountAmount,
                hideAmount,
                comment,
                geoLon,
                geoLat,
                tsNow,
                tsNow
            );

            if (isTransfer) {
                // relatedTransaction: type=5, account_id = destination, amount = destAmount.
                db.prepare(insertTxSql).run(
                    relatedId,
                    uid,
                    5,
                    categoryId,
                    destAccountId,
                    secondTime,
                    utcOffset,
                    destAmount,
                    mainId,
                    sourceAccountId,
                    sourceAmount,
                    hideAmount,
                    comment,
                    geoLon,
                    geoLat,
                    tsNow,
                    tsNow
                );
            }

            for (const tagId of tagIds) {
                db.prepare(`INSERT INTO "transaction_tag_index" (
                    tag_index_id, uid, deleted, transaction_time, tag_id, transaction_id, created_unix_time, updated_unix_time
                ) VALUES (?, ?, 0, ?, ?, ?, ?, ?)`).run(
                    String(nextTagIndexId.next()),
                    uid,
                    mainTime,
                    tagId,
                    mainId,
                    tsNow,
                    tsNow
                );
            }

            if (notesText.length > 0) {
                db.prepare(`INSERT INTO "transaction_notes" (
                    uid, deleted, transaction_id, content, created_unix_time, updated_unix_time
                ) VALUES (?, 0, ?, ?, ?, ?)`).run(uid, mainId, Buffer.from(notesText, 'utf8'), tsNow, tsNow);
            }

            for (const picId of pictureIds) {
                db.prepare(`UPDATE "transaction_picture_info"
                    SET transaction_id = ?, updated_unix_time = ?
                    WHERE uid = ? AND deleted = 0 AND transaction_id = 0 AND picture_id = ?`).run(
                    mainId,
                    tsNow,
                    uid,
                    picId
                );
            }

            // Account balance updates (mirrors upstream doCreateTransaction).
            if (type === 1) {
                if (relatedAccountAmount !== 0) {
                    db.prepare('UPDATE "account" SET balance = balance + ?, updated_unix_time = ? WHERE account_id = ?').run(relatedAccountAmount, tsNow, sourceAccountId);
                }
            } else if (type === 2) {
                db.prepare('UPDATE "account" SET balance = balance + ?, updated_unix_time = ? WHERE account_id = ?').run(sourceAmount, tsNow, sourceAccountId);
            } else if (type === 3) {
                db.prepare('UPDATE "account" SET balance = balance + ?, updated_unix_time = ? WHERE account_id = ?').run(-sourceAmount, tsNow, sourceAccountId);
            } else if (type === 4) {
                db.prepare('UPDATE "account" SET balance = balance + ?, updated_unix_time = ? WHERE account_id = ?').run(-sourceAmount, tsNow, sourceAccountId);
                if (destAccount && destAmount !== 0) {
                    db.prepare('UPDATE "account" SET balance = balance + ?, updated_unix_time = ? WHERE account_id = ?').run(destAmount, tsNow, destAccountId);
                }
            }

            db.exec('COMMIT');
            const inserted = queryOne(db, 'SELECT * FROM "transaction" WHERE transaction_id = ?', mainId);
            const vo = inserted ? buildTransactionVo(inserted) : { id: mainId, timeSequenceId: String(mainTime), time: Math.floor(mainTime / 1000), type };
            if (notesText.length > 0) {
                vo['notes'] = notesText;
            }
            if (pictureIds.length > 0 && vo['pictures'] !== undefined) {
                // buildTransactionVo already fetched linked pictures; ensure all requested pictures present.
                vo['pictures'] = pictureIds.map(picId => ({
                    pictureId: picId,
                    originalUrl: `${boundUrl}/pictures/${encodeURIComponent(picId)}?token=server-generated`
                }));
            }
            return { success: true, result: vo };
        } catch (err) {
            try {
                db.exec('ROLLBACK');
            } catch {
                // Preserve original error.
            }
            if (err instanceof SimHttpError) {
                throw err;
            }
            throw new SimHttpError(500, SIM_ERROR_CODES.operationFailed, 'operation failed');
        }
    }

    function processUploadPicture(raw: Buffer, contentType: string): Record<string, unknown> {
        const parts = parseMultipart(raw, contentType);
        let filePart: MultipartPart | undefined;
        let clientSessionId = '';
        for (const part of parts) {
            if (part.name === 'picture' && part.filename !== null) {
                filePart = part;
            } else if (part.filename !== null && !filePart) {
                filePart = part;
            } else if (part.name === 'clientSessionId') {
                clientSessionId = part.data.toString('utf8');
            }
        }
        if (!filePart) {
            throw new SimHttpError(400, SIM_ERROR_CODES.noFilesUploaded, 'no files uploaded');
        }
        if (filePart.data.length === 0) {
            throw new SimHttpError(400, SIM_ERROR_CODES.pictureNotFound, 'uploaded picture is empty');
        }
        if (filePart.data.length > maxPictureSize) {
            throw new SimHttpError(400, SIM_ERROR_CODES.exceedMaxPictureSize, 'exceed the maximum size of transaction picture file');
        }
        const filename = filePart.filename ?? '';
        const dotIdx = filename.lastIndexOf('.');
        const ext = (dotIdx === -1 ? '' : filename.slice(dotIdx + 1)).toLowerCase();
        if (!allowedExts.includes(ext)) {
            throw new SimHttpError(400, SIM_ERROR_CODES.imageTypeNotSupported, 'transaction picture file extension invalid');
        }

        const dedupKey = `${uid}:pic:${clientSessionId}`;
        if (clientSessionId !== '' && duplicateIntervalSec > 0) {
            const cached = pictureDedupMap.get(dedupKey);
            if (cached) {
                return cached;
            }
        }

        const picId = String(nextPictureId.next());
        const tsNow = Math.floor(Date.now() / 1000);
        db.prepare(`INSERT INTO "transaction_picture_info" (
            uid, deleted, transaction_id, picture_id, picture_extension, created_ip, created_unix_time, updated_unix_time
        ) VALUES (?, 0, 0, ?, ?, '127.0.0.1', ?, ?)`).run(uid, picId, ext, tsNow, tsNow);
        fs.writeFileSync(path.join(storageDir, `${picId}.${ext}`), filePart.data);

        const result = { pictureId: picId, originalUrl: '' };
        const response = { success: true, result };
        if (clientSessionId !== '' && duplicateIntervalSec > 0) {
            pictureDedupMap.set(dedupKey, response);
        }
        return response;
    }

    function handleRequest(req: IncomingMessage, res: ServerResponse): void {
        const method = req.method ?? 'GET';
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = reqUrl.pathname;
        const arrivedAt = Date.now();

        void readBodyBuffer(req).then(raw => {
            let parsedBody: Record<string, unknown> | null = null;
            const contentType = req.headers['content-type'] ?? '';
            if (contentType.toLowerCase().includes('application/json') || pathname.endsWith('.json')) {
                const text = raw.toString('utf8').trim();
                if (text !== '') {
                    try {
                        const parsed: unknown = JSON.parse(text);
                        if (isPlainObject(parsed)) {
                            parsedBody = parsed;
                        }
                    } catch {
                        parsedBody = null;
                    }
                }
            }

            const authHeader = req.headers['authorization'];
            const authValue = Array.isArray(authHeader) ? authHeader[0] : authHeader;
            const headerTz = req.headers['x-timezone-offset'];
            const tzValue = Array.isArray(headerTz) ? headerTz[0] ?? null : headerTz ?? null;
            const bodyClientSessionId = parsedBody && typeof parsedBody['clientSessionId'] === 'string'
                ? parsedBody['clientSessionId']
                : null;

            const logEntry: SimRequestLogEntry = {
                method,
                path: pathname,
                url: req.url ?? pathname,
                body: parsedBody,
                bodyText: parsedBody ? raw.toString('utf8') : '',
                bodyLength: raw.length,
                timezoneOffset: tzValue ?? null,
                xTimezoneOffset: tzValue ?? null,
                arrivedAt,
                timestamp: arrivedAt,
                clientSessionId: bodyClientSessionId
            };
            if (pathname.startsWith('/api/')) {
                allRequestsLog.push(logEntry);
            }

            const respond = (out: SimResponse): void => {
                logEntry.statusCode = out.status;
                if (pathname.endsWith('/add.json')) {
                    requestsLog.push(logEntry);
                }
                if (res.writableEnded || res.destroyed) {
                    return;
                }
                if (out.contentType && out.contentType !== 'application/json') {
                    const b = Buffer.isBuffer(out.payload) ? out.payload : Buffer.from(String(out.payload));
                    res.writeHead(out.status, { 'Content-Type': out.contentType, 'Content-Length': String(b.length) });
                    res.end(b);
                } else {
                    sendJson(res, out.status, out.payload);
                }
            };

            try {
                // Unauthenticated health/readiness endpoints.
                if (pathname === '/health' || pathname === '/api/v1/server_settings') {
                    respond({ status: 200, payload: { success: true, result: { status: 'ok' } } });
                    return;
                }
                if (pathname.startsWith('/pictures/') && method === 'GET') {
                    const picId = decodeURIComponent(pathname.slice('/pictures/'.length));
                    const pic = queryOne(db, 'SELECT picture_extension FROM "transaction_picture_info" WHERE picture_id = ? AND uid = ? AND deleted = 0', picId, uid);
                    if (!pic) {
                        respond({ status: 404, payload: errorPayload(SIM_ERROR_CODES.pictureNotFound, 'transaction picture not found') });
                        return;
                    }
                    const ext = toText(pic['picture_extension']);
                    const filePath = path.join(storageDir, `${picId}.${ext}`);
                    if (!fs.existsSync(filePath)) {
                        respond({ status: 404, payload: errorPayload(SIM_ERROR_CODES.pictureNotFound, 'transaction picture file not found') });
                        return;
                    }
                    const mimeMap: Record<string, string> = {
                        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp'
                    };
                    const fileBuf = fs.readFileSync(filePath);
                    respond({ status: 200, payload: fileBuf, contentType: mimeMap[ext] ?? 'application/octet-stream' });
                    return;
                }

                if (authValue !== `Bearer ${token}`) {
                    respond({ status: 401, payload: errorPayload(SIM_ERROR_CODES.unauthorizedAccess, 'unauthorized access') });
                    return;
                }

                if (pathname === '/api/v1/user/profile/get.json' && method === 'GET') {
                    respond({
                        status: 200,
                        payload: {
                            success: true,
                            result: { uid, username, defaultCurrency: 'CNY', defaultAccountId: seedIds.cnyAccountId }
                        }
                    });
                    return;
                }

                if (pathname === '/api/v1/transactions/add.json' && method === 'POST') {
                    if (tzValue === null || tzValue.trim() === '' || !/^[+-]?\d+$/.test(tzValue.trim())) {
                        respond({
                            status: 400,
                            payload: { success: false, errorCode: SIM_ERROR_CODES.clientTimezoneOffsetInvalid, errorMessage: 'invalid timezone offset' }
                        });
                        return;
                    }
                    if (!parsedBody) {
                        respond({
                            status: 400,
                            payload: errorPayload(SIM_ERROR_CODES.incompleteOrIncorrectSubmission, 'incomplete or incorrect submission')
                        });
                        return;
                    }
                    const clientSessionId = typeof parsedBody['clientSessionId'] === 'string' ? parsedBody['clientSessionId'] : '';
                    const dedupKey = `${uid}:${clientSessionId}`;
                    if (clientSessionId !== '' && duplicateIntervalSec > 0) {
                        const cached = dedupMap.get(dedupKey);
                        if (cached) {
                            respond({ status: 200, payload: { success: true, result: { ...cached } } });
                            return;
                        }
                    }
                    const out = processAddTransaction(parsedBody);
                    const resultObj = isPlainObject(out['result']) ? out['result'] : {};
                    if (clientSessionId !== '' && duplicateIntervalSec > 0) {
                        dedupMap.set(dedupKey, resultObj);
                    }
                    respond({ status: 200, payload: out });
                    return;
                }

                if (pathname === '/api/v1/transaction/pictures/upload.json' && method === 'POST') {
                    const out = processUploadPicture(raw, contentType);
                    respond({ status: 200, payload: out });
                    return;
                }

                if (pathname === '/api/v1/transaction/pictures/remove_unused.json' && method === 'POST') {
                    if (!parsedBody) {
                        respond({ status: 400, payload: errorPayload(SIM_ERROR_CODES.incompleteOrIncorrectSubmission, 'incomplete or incorrect submission') });
                        return;
                    }
                    const rawIds: string[] = [];
                    if (parsedBody['id'] !== undefined) {
                        rawIds.push(idString(parsedBody['id']));
                    }
                    for (const extra of asStringArray(parsedBody['pictureIds'])) {
                        rawIds.push(extra);
                    }
                    const ids = rawIds.filter(id => id !== '');
                    if (ids.length === 0) {
                        respond({ status: 400, payload: errorPayload(SIM_ERROR_CODES.pictureIdInvalid, 'transaction picture id is invalid') });
                        return;
                    }
                    db.exec('BEGIN IMMEDIATE');
                    try {
                        const ts = Math.floor(Date.now() / 1000);
                        for (const id of ids) {
                            const info = db.prepare(
                                'UPDATE "transaction_picture_info" SET deleted = 1, deleted_unix_time = ?, updated_unix_time = ? WHERE uid = ? AND deleted = 0 AND transaction_id = 0 AND picture_id = ?'
                            ).run(ts, ts, uid, id);
                            if (Number(info.changes) === 0) {
                                throw new SimHttpError(400, SIM_ERROR_CODES.pictureNotFound, 'transaction picture not found');
                            }
                        }
                        db.exec('COMMIT');
                    } catch (err) {
                        db.exec('ROLLBACK');
                        throw err;
                    }
                    respond({ status: 200, payload: { success: true, result: true } });
                    return;
                }

                if (pathname === '/api/v1/transactions/get.json' && method === 'GET') {
                    const id = idString(reqUrl.searchParams.get('id'));
                    const row = queryOne(db, 'SELECT * FROM "transaction" WHERE transaction_id = ? AND uid = ? AND deleted = 0', id, uid);
                    if (!row) {
                        respond({ status: 400, payload: errorPayload(SIM_ERROR_CODES.transactionNotFound, 'transaction not found') });
                        return;
                    }
                    respond({ status: 200, payload: { success: true, result: buildTransactionVo(row) } });
                    return;
                }

                if (pathname === '/api/v1/transactions/list.json' && method === 'GET') {
                    const maxTimeParam = reqUrl.searchParams.get('max_time');
                    const minTimeParam = reqUrl.searchParams.get('min_time');
                    let sql = 'SELECT * FROM "transaction" WHERE uid = ? AND deleted = 0 AND type != 5';
                    const params: Array<string | number> = [uid];
                    if (maxTimeParam && Number(maxTimeParam) > 0) {
                        sql += ' AND transaction_time < ?';
                        params.push(Number(maxTimeParam));
                    }
                    if (minTimeParam && Number(minTimeParam) > 0) {
                        sql += ' AND transaction_time >= ?';
                        params.push(Number(minTimeParam));
                    }
                    sql += ' ORDER BY transaction_time DESC, transaction_id DESC';
                    const items = queryAll(db, sql, ...params).map(buildTransactionVo);
                    respond({
                        status: 200,
                        payload: {
                            success: true,
                            result: { items, nextTimeSequenceId: items.length > 0 ? items[items.length - 1]?.['timeSequenceId'] : '0' }
                        }
                    });
                    return;
                }

                if (pathname === '/api/v1/transactions/list/all.json' && method === 'GET') {
                    const rows = queryAll(db, 'SELECT * FROM "transaction" WHERE uid = ? AND deleted = 0 AND type != 5 ORDER BY transaction_time ASC', uid);
                    respond({ status: 200, payload: { success: true, result: rows.map(buildTransactionVo) } });
                    return;
                }

                respond({ status: 404, payload: errorPayload(100001, 'api not found') });
            } catch (err) {
                if (err instanceof SimHttpError) {
                    respond({ status: err.status, payload: errorPayload(err.errorCode, err.message) });
                } else {
                    respond({ status: 500, payload: errorPayload(SIM_ERROR_CODES.operationFailed, 'operation failed') });
                }
            }
        }).catch(() => {
            if (!res.writableEnded && !res.destroyed) {
                sendJson(res, 400, errorPayload(SIM_ERROR_CODES.incompleteOrIncorrectSubmission, 'incomplete or incorrect submission'));
            }
        });
    }

    const server: Server = http.createServer(handleRequest);
    await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
            reject(err);
        };
        server.once('error', onError);
        server.listen(requestedPort, host === 'localhost' ? '127.0.0.1' : host, () => {
            server.off('error', onError);
            resolve();
        });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
        throw new Error('localBackendSim: failed to bind TCP address');
    }
    if (addr.port === PRODUCTION_PORT) {
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
        throw new Error(`localBackendSim: bound forbidden production port ${PRODUCTION_PORT}`);
    }
    const boundHost = addr.family === 'IPv6' || addr.address.includes(':') ? `[${addr.address}]` : addr.address;
    boundUrl = `http://${boundHost}:${addr.port}`;
    const boundHostPlain = addr.address;

    let closed = false;
    const closeServer = async (): Promise<void> => {
        if (closed) {
            return;
        }
        closed = true;
        await new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
        try {
            db.close();
        } catch {
            // Already closed externally.
        }
    };

    return {
        url: boundUrl,
        host: boundHostPlain,
        port: addr.port,
        dbPath,
        storageDir,
        token,
        apiToken: token,
        requestsLog,
        allRequestsLog,
        ids: seedIds,
        db,
        clearRequestsLog(): void {
            requestsLog.length = 0;
            allRequestsLog.length = 0;
        },
        clearDuplicateMemory(): void {
            dedupMap.clear();
            pictureDedupMap.clear();
        },
        duplicateMemorySize(): number {
            return dedupMap.size + pictureDedupMap.size;
        },
        createSnapshot(destPath?: string): string {
            const target = destPath
                ? path.resolve(destPath)
                : path.join(path.dirname(dbPath), `snapshot-${Date.now()}-${Math.floor(Math.random() * 1e6)}.db`);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.rmSync(target, { force: true });
            const escaped = target.replace(/'/g, "''");
            db.exec(`VACUUM INTO '${escaped}'`);
            return target;
        },
        close: closeServer
    };
}

function makeCounter(db: DatabaseSync, maxSql: string, fallbackBase: number): { next: () => number } {
    const row = queryOne(db, maxSql);
    const maxVal = row ? toNum(row['m']) : 0;
    let counter = Math.max(maxVal, fallbackBase);
    return {
        next(): number {
            counter += 1;
            return counter;
        }
    };
}

function seedDatabase(db: DatabaseSync, uid: string, username: string, nowSec: number): void {
    const countRow = queryOne(db, 'SELECT COUNT(*) AS c FROM "user" WHERE uid = ?', uid);
    if (countRow && toNum(countRow['c']) > 0) {
        return;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
        db.prepare(`INSERT INTO "user" (
            uid, username, email, nickname, default_account_id, language, default_currency,
            transaction_edit_scope, first_day_of_week, email_verified
        ) VALUES (?, ?, ?, ?, '101', 'en', 'CNY', 1, 1, 1)`)
            .run(uid, username, `${username}@example.test`, username);

        const insertAccount = db.prepare(`INSERT INTO "account" (
            account_id, uid, deleted, category, type, parent_account_id, name, display_order, icon,
            color, currency, balance, comment, hidden, created_unix_time, updated_unix_time
        ) VALUES (?, ?, 0, 1, 1, 0, ?, ?, 1, '#5b9bd5', ?, 0, '', 0, ?, ?)`);
        insertAccount.run('101', uid, 'CNY Cash', 1, 'CNY', nowSec, nowSec);
        insertAccount.run('102', uid, 'USD Cash', 2, 'USD', nowSec, nowSec);

        const insertCategory = db.prepare(`INSERT INTO "transaction_category" (
            category_id, uid, deleted, type, parent_category_id, name, display_order, icon,
            color, hidden, comment, created_unix_time, updated_unix_time
        ) VALUES (?, ?, 0, ?, ?, ?, ?, 1, '#5b9bd5', 0, '', ?, ?)`);
        // Level-1 parents (parent_category_id = 0) and leaf categories.
        insertCategory.run('200', uid, 1, '0', 'Income', 1, nowSec, nowSec);
        insertCategory.run('210', uid, 2, '0', 'Expense', 2, nowSec, nowSec);
        insertCategory.run('220', uid, 3, '0', 'Transfer', 3, nowSec, nowSec);
        insertCategory.run('201', uid, 1, '200', 'Salary', 1, nowSec, nowSec);
        insertCategory.run('202', uid, 2, '210', 'Food', 1, nowSec, nowSec);
        insertCategory.run('203', uid, 2, '210', 'Transport', 2, nowSec, nowSec);
        insertCategory.run('204', uid, 3, '220', 'Transfer', 1, nowSec, nowSec);

        const insertTag = db.prepare(`INSERT INTO "transaction_tag" (
            tag_id, uid, deleted, tag_group_id, name, display_order, hidden, created_unix_time, updated_unix_time
        ) VALUES (?, ?, 0, 0, ?, ?, 0, ?, ?)`);
        insertTag.run('301', uid, 'tag1', 1, nowSec, nowSec);
        insertTag.run('302', uid, 'tag2', 2, nowSec, nowSec);
        insertTag.run('303', uid, 'tag3', 3, nowSec, nowSec);

        db.exec('COMMIT');
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}
