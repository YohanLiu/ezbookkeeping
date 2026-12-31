/**
 * Staging picture upload queue helpers (A07, D27).
 *
 * Uploads local draft picture files (`offline_pictures/...`) to S3 staging keys
 * (`staging_pictures/<deviceId>/<uuid>.<ext>`) BEFORE the outbox envelope is pushed.
 *
 * Hard rules:
 * - NEVER uploads `outbox/<deviceId>/<seq>.json` envelopes here (owned by the sync engine / A17).
 * - NEVER modifies `outbox.status` or `outbox.pushed_once` here.
 * - Persists `uploaded: true` for each picture IMMEDIATELY after its own PUT succeeds, in its own small
 *   transaction, so already-uploaded items survive later item failures and are never re-uploaded on retry.
 */

import type { SqliteDriver } from '../db/driver.ts';
import type { OfflinePictureLocalItem, OfflinePictureRef } from '../protocol/types.ts';
import type { Platform } from '../platform/ports.ts';

/**
 * Minimal structural S3 interface needed by the staging upload queue.
 * Both the real `S3Client` and test mocks satisfy this interface without coupling to `s3Client.ts`.
 */
export interface StagingUploadS3 {
    putObject(key: string, body: Uint8Array, opts?: { contentType?: string }): Promise<unknown>;
}

/** Error `.code` raised when a local picture file referenced by `outbox` is missing on disk. */
export const LOCAL_PICTURE_FILE_MISSING = 'LOCAL_PICTURE_FILE_MISSING' as const;

/** Error type with `code === LOCAL_PICTURE_FILE_MISSING` (pauses current seq this round without marking failed). */
export interface LocalPictureFileMissingError extends Error {
    code: typeof LOCAL_PICTURE_FILE_MISSING;
    cause?: unknown;
}

/** Maps a picture extension (with or without leading dot, case-insensitive) to a MIME content type. */
export function mimeByExt(ext: string): string {
    const normalized = typeof ext === 'string'
        ? ext.trim().toLowerCase().replace(/^\./, '')
        : '';

    switch (normalized) {
        case 'jpg':
        case 'jpeg':
            return 'image/jpeg';
        case 'png':
            return 'image/png';
        case 'gif':
            return 'image/gif';
        case 'webp':
            return 'image/webp';
        default:
            return 'application/octet-stream';
    }
}

function isPictureItemShape(value: unknown): value is OfflinePictureLocalItem {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const rec = value as Record<string, unknown>;
    return (
        typeof rec['key'] === 'string' &&
        typeof rec['sha256'] === 'string' &&
        typeof rec['ext'] === 'string' &&
        typeof rec['clientSessionId'] === 'string' &&
        typeof rec['localPath'] === 'string'
    );
}

/**
 * Safe parser for display / reference-scanning paths.
 * Returns `[]` on `null`/empty input, and also returns `[]` (with a `console.warn`) on malformed JSON or
 * non-array JSON so read paths never crash on corrupt local metadata.
 */
export function parseLocalPictureItems(json: string | null | undefined): OfflinePictureLocalItem[] {
    if (json === null || json === undefined || json.trim() === '') {
        return [];
    }

    try {
        const parsed: unknown = JSON.parse(json);
        if (!Array.isArray(parsed)) {
            console.warn('parseLocalPictureItems: expected JSON array, got non-array value');
            return [];
        }
        return parsed.filter((item): item is OfflinePictureLocalItem => {
            if (isPictureItemShape(item)) {
                return true;
            }
            console.warn('parseLocalPictureItems: skipping malformed local picture item');
            return false;
        });
    } catch (err) {
        console.warn('parseLocalPictureItems: ignoring malformed JSON', err);
        return [];
    }
}

/**
 * Strict parser for the upload path: throws on malformed JSON or non-array JSON so we never silently
 * drop pictures and proceed to push an incomplete outbox envelope.
 */
function parseLocalPictureItemsStrict(json: string | null): OfflinePictureLocalItem[] {
    if (json === null || json.trim() === '') {
        return [];
    }

    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
        throw new Error('outbox.offline_pictures_json must be a JSON array');
    }

    for (const item of parsed) {
        if (!isPictureItemShape(item)) {
            throw new Error('outbox.offline_pictures_json contains a malformed local picture item');
        }
    }

    return parsed as OfflinePictureLocalItem[];
}

function createLocalPictureFileMissingError(
    localPath: string,
    outboxSeq: number,
    cause: unknown
): LocalPictureFileMissingError {
    const err = new Error(
        `Local picture file missing for outbox seq ${outboxSeq}: localPath="${localPath}" cannot be read from private storage`
    ) as LocalPictureFileMissingError;
    err.name = 'LocalPictureFileMissingError';
    err.code = LOCAL_PICTURE_FILE_MISSING;
    err.cause = cause;
    return err;
}

/**
 * Ensures all local pictures of one `outbox` row have been uploaded to S3 staging.
 *
 * Behavior:
 * - Missing `outbox` row (`seq`) throws an Error.
 * - Empty `offline_pictures_json` (`null` / `''` / `'[]'`) returns `{ ready: true, uploadedNow: 0 }` with zero S3 calls.
 * - Iterates items in array order; items with truthy `uploaded` (`true` or `1` via `Boolean(item.uploaded)`) are skipped.
 * - For each un-uploaded item: reads bytes from `fileStore.readBinary(localPath)`, PUTs to `item.key` with
 *   `{ contentType: mimeByExt(item.ext) }`, then immediately persists ONLY that index's `uploaded = true`
 *   into `outbox.offline_pictures_json` inside a small transaction (re-reading current JSON inside the tx so
 *   concurrent sibling changes and all other item fields are preserved; `status`/`pushed_once`/`payload` untouched).
 * - On local file read failure: throws error with `.code = LOCAL_PICTURE_FILE_MISSING` (caller A17 pauses this
 *   `seq` for the current round without marking `outbox` failed) and does not set `uploaded`.
 * - On S3 PUT failure or any other error: aborts immediately and rethrows; previously persisted `uploaded` flags stay.
 */
export async function ensureOutboxPicturesUploaded(
    driver: SqliteDriver,
    platform: Pick<Platform, 'fileStore'>,
    s3: StagingUploadS3,
    outboxSeq: number
): Promise<{ ready: boolean; uploadedNow: number }> {
    const rows = await driver.query<{ offline_pictures_json: string | null }>(
        'SELECT "offline_pictures_json" FROM "outbox" WHERE "seq" = ?',
        [outboxSeq]
    );
    const row = rows[0];

    if (!row) {
        throw new Error(`outbox row not found for seq ${outboxSeq}`);
    }

    const items = parseLocalPictureItemsStrict(row.offline_pictures_json);
    if (items.length === 0) {
        return { ready: true, uploadedNow: 0 };
    }

    let uploadedNow = 0;

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item || Boolean(item.uploaded)) {
            continue;
        }

        let bytes: Uint8Array;
        try {
            bytes = await platform.fileStore.readBinary(item.localPath);
        } catch (cause) {
            throw createLocalPictureFileMissingError(item.localPath, outboxSeq, cause);
        }

        await s3.putObject(item.key, bytes, { contentType: mimeByExt(item.ext) });

        await driver.withTransaction(async (tx) => {
            const currentRows = await tx.query<{ offline_pictures_json: string | null }>(
                'SELECT "offline_pictures_json" FROM "outbox" WHERE "seq" = ?',
                [outboxSeq]
            );
            const currentRaw = currentRows[0]?.offline_pictures_json ?? null;
            const currentItems = parseLocalPictureItemsStrict(currentRaw);
            const target = currentItems[i];
            if (target) {
                target.uploaded = true;
            }

            await tx.run(
                'UPDATE "outbox" SET "offline_pictures_json" = ?, "updated_at" = ? WHERE "seq" = ?',
                [JSON.stringify(currentItems), Math.floor(Date.now() / 1000), outboxSeq]
            );
        });

        item.uploaded = true;
        uploadedNow++;
    }

    const allUploaded = items.every((it) => Boolean(it.uploaded));
    return { ready: allUploaded, uploadedNow };
}

/**
 * Maps local picture items to remote `OfflinePictureRef` wire objects containing EXACTLY the 4 fields
 * `{ key, sha256, ext, clientSessionId }` (never `localPath` or `uploaded`).
 */
export function toRemoteOfflinePictureRefs(localItems: OfflinePictureLocalItem[]): OfflinePictureRef[] {
    return localItems.map((item) => ({
        key: item.key,
        sha256: item.sha256,
        ext: item.ext,
        clientSessionId: item.clientSessionId
    }));
}
