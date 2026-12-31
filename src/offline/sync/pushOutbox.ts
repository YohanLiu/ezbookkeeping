/**
 * PUSH outbox envelopes to object storage (A17, D18 / D26 / D27, plan §8.2 and task contract §2.1–2.2).
 *
 * Hard invariants:
 * - Transaction 1 (committed BEFORE any S3 network I/O):
 *   1. Validates `sync_state.epoch === opts.epoch`; mismatch throws `EpochMismatchError` with zero S3 PUTs.
 *   2. Locks ALL `status='pending'` rows with `pushed_once = 0` by setting `pushed_once = 1` and commits.
 *      After this commit even an immediate crash / network failure cannot make those drafts editable
 *      again (A08 `modifyLocalDraft` / `deleteLocalDraft` require `pushed_once = 0`).
 *   3. Reads ALL `status='pending'` rows (both newly locked and previously locked leftovers from earlier
 *      rounds) and processes them in numeric `seq` ascending order.
 * - Per row, staging pictures are uploaded via A07 `ensureOutboxPicturesUploaded` BEFORE the envelope PUT.
 *   If pictures are not ready or upload throws, the row stays `pending` (`pushed_once` stays 1), is added to
 *   `deferredByPictures`, its envelope is NOT PUT, and processing continues with subsequent rows (the daemon
 *   replays outbox objects sorted by the set visible in the bucket, so skipping one seq never corrupts order).
 * - Envelope serialization is byte-stable across retries: `createdAt` = `outbox.created_at`, `payloadHash` =
 *   `outbox.payload_hash`, `payload` = persisted `outbox.payload` (with `pictureIds: []` and matching
 *   `clientSessionId` enforced), serialized via `canonicalJson`. `offlinePictures` (only present when
 *   non-empty) maps via `toRemoteOfflinePictureRefs` to EXACTLY `{key, sha256, ext, clientSessionId}`.
 * - Keys are RELATIVE keys (`relOutboxKey(deviceId, seq)` -> `outbox/<deviceId>/<seq:12>.json`, no rootPrefix).
 * - Envelope PUT failure (network error, thrown `S3Error`, or non-2xx status) leaves `status='pending'`
 *   (`pushed_once=1`), records `seq` in `failedPut`, and ABORTS the remaining envelope PUTs of this batch
 *   (avoids firing a burst of doomed timeouts while offline; next round retries same key + same bytes).
 */

import type { SqliteDriver } from '../db/driver.ts';
import type { FileStore, Platform } from '../platform/ports.ts';
import {
    ensureOutboxPicturesUploaded,
    parseLocalPictureItems,
    toRemoteOfflinePictureRefs
} from '../pictures/uploadQueue.ts';
import { canonicalJson, relOutboxKey } from '../protocol/codec.ts';
import type { OfflinePictureRef, OutboxEnvelope } from '../protocol/types.ts';
import type { S3Client } from './s3Types.ts';

/** Error thrown when `opts.epoch` does not equal current `sync_state.epoch` (engine triggers re-bootstrap). */
export class EpochMismatchError extends Error {
    /** Epoch expected by the caller (`opts.epoch`). */
    expectedEpoch: number;
    /** Epoch currently stored in local `sync_state` (null when singleton row missing). */
    actualEpoch: number | null;

    constructor(expectedEpoch: number, actualEpoch: number | null) {
        super(
            `pushOutbox epoch mismatch: opts.epoch=${expectedEpoch} != sync_state.epoch=${String(actualEpoch)}`
        );
        this.name = 'EpochMismatchError';
        this.expectedEpoch = expectedEpoch;
        this.actualEpoch = actualEpoch;
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

export interface PushOutboxOptions {
    deviceId: string;
    epoch: number;
    /** Invoked once after the round's DB commits iff at least one row was newly marked `pushed`. */
    onBatchPushed?: () => void;
    /** Optional `{ fileStore }` for staging picture reads (A07 `ensureOutboxPicturesUploaded`). */
    platform?: Pick<Platform, 'fileStore'>;
    /** Optional bare `FileStore` alternative to `platform` (or module default from `setPushOutboxFileStore`). */
    fileStore?: FileStore;
    /** Optional nested deps bag (`opts.deps.platform` / `opts.deps.fileStore`) also supported. */
    deps?: {
        platform?: Pick<Platform, 'fileStore'>;
        fileStore?: FileStore;
    };
}

export interface PushOutboxResult {
    pushed: number[];
    failedPut: number[];
    deferredByPictures: number[];
}

let defaultFileStore: FileStore | undefined;

/**
 * Registers a process-wide default `FileStore` used by `pushOutbox` when `opts.platform` / `opts.fileStore`
 * are omitted (allows `runtime.ts` / A23 engine to register once and call `pushOutbox(driver, s3, {deviceId, epoch})`).
 */
export function setPushOutboxFileStore(fileStore: FileStore | null): void {
    defaultFileStore = fileStore ?? undefined;
}

interface PendingOutboxRow {
    seq: number;
    offline_pictures_json: string | null;
}

interface FreshOutboxRow {
    seq: number;
    local_id: string;
    related_local_id: string | null;
    client_session_id: string;
    status: string;
    payload: string;
    payload_hash: string;
    offline_pictures_json: string | null;
    created_at: number;
}

const SELECT_SYNC_EPOCH_SQL = 'SELECT "epoch" FROM "sync_state" WHERE "id" = 1';
const LOCK_PENDING_OUTBOX_SQL =
    'UPDATE "outbox" SET "pushed_once" = 1, "updated_at" = ? WHERE "status" = \'pending\' AND "pushed_once" = 0';
const SELECT_PENDING_OUTBOX_SQL =
    'SELECT "seq", "offline_pictures_json" FROM "outbox" WHERE "status" = \'pending\'';
const SELECT_FRESH_OUTBOX_SQL =
    'SELECT "seq", "local_id", "related_local_id", "client_session_id", "status", "payload", "payload_hash", ' +
    '"offline_pictures_json", "created_at" FROM "outbox" WHERE "seq" = ?';
const MARK_OUTBOX_PUSHED_SQL =
    'UPDATE "outbox" SET "status" = \'pushed\', "updated_at" = ? WHERE "seq" = ? AND "status" = \'pending\'';

const MISSING_FILE_STORE: FileStore = {
    writeBinary: () => Promise.reject(new Error('pushOutbox: fileStore is not configured')),
    readBinary: (relPath: string) =>
        Promise.reject(
            new Error(
                `pushOutbox: no fileStore provided to read staging picture "${relPath}" ` +
                    '(pass opts.platform/opts.fileStore or call setPushOutboxFileStore)'
            )
        ),
    deleteFile: () => Promise.reject(new Error('pushOutbox: fileStore is not configured')),
    exists: () => Promise.reject(new Error('pushOutbox: fileStore is not configured')),
    toWebviewUri: () => ''
};

function resolvePlatformFileStore(opts: PushOutboxOptions): Pick<Platform, 'fileStore'> {
    const fileStore =
        opts.fileStore ??
        opts.platform?.fileStore ??
        opts.deps?.fileStore ??
        opts.deps?.platform?.fileStore ??
        defaultFileStore ??
        MISSING_FILE_STORE;
    return { fileStore };
}

function safeInvokeOnBatchPushed(fn: (() => void) | undefined): void {
    if (!fn) {
        return;
    }
    try {
        fn();
    } catch (err) {
        console.warn('[pushOutbox] onBatchPushed callback threw (pushes already committed):', err);
    }
}

async function buildEnvelopeBytes(
    driver: SqliteDriver,
    deviceId: string,
    epoch: number,
    seq: number
): Promise<Uint8Array | null> {
    const rows = await driver.query<FreshOutboxRow>(SELECT_FRESH_OUTBOX_SQL, [seq]);
    const row = rows[0];
    if (!row || row.status !== 'pending') {
        return null;
    }

    const parsedPayload: unknown = JSON.parse(row.payload);
    if (parsedPayload === null || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
        throw new Error(`outbox seq ${seq} payload is not a JSON object`);
    }
    const payload: Record<string, unknown> = {
        ...(parsedPayload as Record<string, unknown>),
        pictureIds: [],
        clientSessionId: row.client_session_id
    };

    const envelope: OutboxEnvelope = {
        v: 1,
        epoch,
        deviceId,
        seq: Number(row.seq),
        localId: String(row.local_id),
        relatedLocalId:
            row.related_local_id === null || row.related_local_id === undefined
                ? null
                : String(row.related_local_id),
        clientSessionId: String(row.client_session_id),
        createdAt: Number(row.created_at),
        payloadHash: String(row.payload_hash),
        payload
    };

    const localItems = parseLocalPictureItems(row.offline_pictures_json);
    if (localItems.length > 0) {
        const remoteRefs: OfflinePictureRef[] = toRemoteOfflinePictureRefs(localItems);
        envelope.offlinePictures = remoteRefs;
    }

    return new TextEncoder().encode(canonicalJson(envelope));
}

/**
 * Locks all pending outbox rows (`pushed_once = 1`) in the first committed local transaction, then pushes
 * staging pictures and `outbox/<deviceId>/<seq:012>.json` envelopes to S3 in numeric `seq` ascending order.
 */
export async function pushOutbox(
    driver: SqliteDriver,
    s3: S3Client,
    opts: PushOutboxOptions
): Promise<PushOutboxResult> {
    // 1. First local write transaction: epoch gate + lock ALL pending rows + read pending list.
    const pendingRows = await driver.withTransaction(async (tx) => {
        const syncRows = await tx.query<{ epoch: number | string }>(SELECT_SYNC_EPOCH_SQL);
        const rawEpoch = syncRows[0]?.epoch;
        const currentEpoch =
            rawEpoch === null || rawEpoch === undefined ? Number.NaN : Number(rawEpoch);
        if (!Number.isSafeInteger(currentEpoch) || currentEpoch !== opts.epoch) {
            throw new EpochMismatchError(
                opts.epoch,
                Number.isNaN(currentEpoch) ? null : currentEpoch
            );
        }

        const nowSec = Math.floor(Date.now() / 1000);
        await tx.run(LOCK_PENDING_OUTBOX_SQL, [nowSec]);
        const rows = await tx.query<PendingOutboxRow>(SELECT_PENDING_OUTBOX_SQL);
        return rows;
    });

    // Numeric seq ascending (explicit JS numeric sort on top of any SQLite ordering).
    pendingRows.sort((a, b) => Number(a.seq) - Number(b.seq));

    const result: PushOutboxResult = {
        pushed: [],
        failedPut: [],
        deferredByPictures: []
    };

    const platformForUpload = resolvePlatformFileStore(opts);

    // 2. Per-row sequential processing outside any open DB transaction (never hold SQLite tx across network).
    for (const item of pendingRows) {
        const seq = Number(item.seq);

        // 2a. Upload staging pictures first if this row carries any picture metadata.
        if (item.offline_pictures_json !== null && item.offline_pictures_json.trim() !== '') {
            let picturesReady = false;
            try {
                const uploadRes = await ensureOutboxPicturesUploaded(
                    driver,
                    platformForUpload,
                    s3,
                    seq
                );
                picturesReady = uploadRes.ready === true;
            } catch (err) {
                console.warn(
                    `[pushOutbox] staging picture upload failed for seq ${seq}; deferring envelope (daemon replays visible bucket set in seq order):`,
                    err
                );
                picturesReady = false;
            }

            if (!picturesReady) {
                result.deferredByPictures.push(seq);
                continue;
            }
        }

        // 2b. Re-read latest row AFTER picture uploads persisted `uploaded` flags, build stable envelope.
        let bytes: Uint8Array | null = null;
        try {
            bytes = await buildEnvelopeBytes(driver, opts.deviceId, opts.epoch, seq);
        } catch (err) {
            // Defensive: malformed local payload/metadata defers this row without blocking later rows.
            console.warn(`[pushOutbox] failed to assemble envelope for seq ${seq}; skipping:`, err);
            result.deferredByPictures.push(seq);
            continue;
        }
        if (bytes === null) {
            continue;
        }

        // 2c. PUT relative key; on any failure (network / 4xx / non-2xx) abort remaining envelope PUTs.
        const key = relOutboxKey(opts.deviceId, seq);
        try {
            const res: { status: number } | undefined = await s3.putObject(key, bytes, {
                contentType: 'application/json'
            });
            if (res && typeof res.status === 'number' && (res.status < 200 || res.status >= 300)) {
                throw new Error(`PUT ${key} returned non-2xx HTTP status ${res.status}`);
            }
        } catch (err) {
            result.failedPut.push(seq);
            console.warn(
                `[pushOutbox] PUT ${key} failed; keeping status='pending' (pushed_once=1) and aborting remaining PUTs of this batch:`,
                err
            );
            break;
        }

        // 2d. Mark `pushed` in its own small transaction (`pushed_once` stays 1).
        await driver.withTransaction(async (tx) => {
            await tx.run(MARK_OUTBOX_PUSHED_SQL, [Math.floor(Date.now() / 1000), seq]);
        });
        result.pushed.push(seq);
    }

    // 3. Fire batch callback after all DB commits (only when something was actually pushed).
    if (result.pushed.length > 0) {
        safeInvokeOnBatchPushed(opts.onBatchPushed);
    }

    return result;
}
