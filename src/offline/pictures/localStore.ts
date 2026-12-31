/**
 * Local draft picture persistence and outbox picture metadata helpers (A07, D27).
 *
 * - Stores raw bytes under the app-private `offline_pictures/<uuid>.<ext>` relative path via `FileStore`.
 * - Builds the S3 staging relative key `staging_pictures/<deviceId>/<uuid>.<ext>` (bare extension, no leading dot).
 * - Local display ID is derived from content hash (`draftpic:<sha256[0:24]>`) so identical local bytes map to a
 *   stable preview identifier while `key` keeps a unique UUID per saved draft file.
 */

import type { SqliteDriver } from '../db/driver.ts';
import { sha256Hex, stagingPictureKey, validateDeviceId } from '../protocol/codec.ts';
import type { OfflinePictureLocalItem } from '../protocol/types.ts';
import type { Platform } from '../platform/ports.ts';

/**
 * Allowed picture extensions (bare, lowercase), verified against backend whitelist
 * `pkg/utils/io.go:10-16` (`imageFileExtensionContentTypeMap`: `jpg`, `jpeg`, `png`, `gif`, `webp`).
 */
export const ALLOWED_PICTURE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp'] as const;

/**
 * Default maximum picture size in bytes (10 MiB = 10485760), matching
 * `conf/ezbookkeeping.ini:638` (`max_transaction_picture_size = 10485760`).
 */
export const DEFAULT_MAX_PICTURE_BYTES = 10 * 1024 * 1024;

/** Prefix of local-only draft picture IDs (never sent to backend `pictureIds`). */
export const DRAFT_PICTURE_ID_PREFIX = 'draftpic:';

const ALLOWED_EXT_SET: ReadonlySet<string> = new Set<string>(ALLOWED_PICTURE_EXTS);

/** Input accepted by `saveLocalPictureDraft` (optional `maxBytes` override supported inline). */
export interface SaveLocalPictureDraftInput {
    data: Uint8Array;
    ext: string;
    clientSessionId: string;
    deviceId: string;
    maxBytes?: number;
}

/** Optional overrides for `saveLocalPictureDraft`. */
export interface SaveLocalPictureDraftOptions {
    maxBytes?: number;
}

/**
 * Normalizes and validates a picture extension.
 * Accepts `png`, `.png`, `PNG`, etc. Throws on extensions outside `ALLOWED_PICTURE_EXTS` (e.g. `exe`, `svg`, `heic`).
 */
export function normalizePictureExt(ext: string): string {
    const normalized = typeof ext === 'string'
        ? ext.trim().toLowerCase().replace(/^\./, '').trim()
        : '';

    if (!ALLOWED_EXT_SET.has(normalized)) {
        throw new Error(
            `Unsupported picture extension "${String(ext)}"; allowed extensions: ${ALLOWED_PICTURE_EXTS.join(', ')}`
        );
    }

    return normalized;
}

/**
 * Persists a local draft picture into private app storage and returns its `OfflinePictureLocalItem`.
 *
 * - `maxBytes` resolution order: `opts.maxBytes` > `input.maxBytes` > `DEFAULT_MAX_PICTURE_BYTES` (10 MiB).
 * - `clientSessionId`: when empty/blank, a fresh `crypto.randomUUID()` fallback is generated so callers
 *   that do not pre-generate a session ID still produce a valid non-empty `clientSessionId`.
 * - `deviceId` must be non-empty and match `[A-Za-z0-9_-]+` (validated by `validateDeviceId`).
 */
export async function saveLocalPictureDraft(
    platform: Pick<Platform, 'fileStore'>,
    input: SaveLocalPictureDraftInput,
    opts?: SaveLocalPictureDraftOptions
): Promise<OfflinePictureLocalItem> {
    const maxBytes = opts?.maxBytes ?? input.maxBytes ?? DEFAULT_MAX_PICTURE_BYTES;
    if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
        throw new Error(`maxBytes must be a positive finite number, got ${String(maxBytes)}`);
    }

    if (!(input.data instanceof Uint8Array) || input.data.byteLength === 0) {
        throw new Error('Picture draft data must be a non-empty Uint8Array');
    }

    if (input.data.byteLength > maxBytes) {
        throw new Error(
            `Picture size ${input.data.byteLength} bytes exceeds maximum allowed size ${maxBytes} bytes`
        );
    }

    if (typeof input.deviceId !== 'string' || !validateDeviceId(input.deviceId)) {
        throw new Error(`Invalid deviceId for local picture draft: ${String(input.deviceId)}`);
    }

    const extNorm = normalizePictureExt(input.ext);
    const clientSessionId = typeof input.clientSessionId === 'string' && input.clientSessionId.trim() !== ''
        ? input.clientSessionId
        : globalThis.crypto.randomUUID();

    const sha256 = await sha256Hex(input.data);
    const uuid = globalThis.crypto.randomUUID();
    const key = stagingPictureKey(input.deviceId, uuid, extNorm);
    const localPath = `offline_pictures/${uuid}.${extNorm}`;

    await platform.fileStore.writeBinary(localPath, input.data);

    return {
        key,
        ext: extNorm,
        sha256,
        clientSessionId,
        localPath,
        uploaded: false
    };
}

/** Stable local-only draft picture ID: `'draftpic:' + sha256.slice(0, 24)`. */
export function draftPictureId(sha256: string): string {
    return DRAFT_PICTURE_ID_PREFIX + sha256.slice(0, 24);
}

/** Alias of `draftPictureId`. */
export const getDraftPictureId = draftPictureId;

/** Alias of `draftPictureId`. */
export const draftPictureLocalId = draftPictureId;

/**
 * Derives the local `picLocalId` from either a hex `sha256` string or an item carrying `sha256`.
 * Accepting both keeps callers flexible regardless of whether they hold the item or its hash.
 */
export function picLocalIdOf(source: string | { sha256: string }): string {
    return draftPictureId(typeof source === 'string' ? source : source.sha256);
}

/** Derives the local `picLocalId` from an `OfflinePictureLocalItem`-like object. */
export function picLocalIdOfItem(item: { sha256: string }): string {
    return draftPictureId(item.sha256);
}

/** Alias of `picLocalIdOf` (matches plan/task prose naming `picLocalId`). */
export const picLocalId = picLocalIdOf;

/** Returns true when `id` is a local-only draft picture token (`draftpic:...`). */
export function isDraftPictureId(id: string): boolean {
    return typeof id === 'string' && id.startsWith(DRAFT_PICTURE_ID_PREFIX);
}

/**
 * Replaces `outbox.offline_pictures_json` for an editable local draft row.
 *
 * Runs in a single `driver.withTransaction`:
 * - Requires the row to exist with `status = 'pending'` AND `pushed_once = 0`; otherwise throws and rolls back.
 * - Updates ONLY `offline_pictures_json` and `updated_at` (Unix seconds). Never touches `payload`
 *   (`payload.pictureIds` stays `[]` per §1.4 item 5), `status`, or `pushed_once`.
 */
export async function updateDraftOutboxPictures(
    driver: SqliteDriver,
    seq: number,
    items: OfflinePictureLocalItem[]
): Promise<void> {
    await driver.withTransaction(async (tx) => {
        const rows = await tx.query<{ status: string; pushed_once: number | string }>(
            'SELECT "status", "pushed_once" FROM "outbox" WHERE "seq" = ?',
            [seq]
        );
        const row = rows[0];

        if (!row || row.status !== 'pending' || Number(row.pushed_once) !== 0) {
            throw new Error(
                `draft outbox item is not editable: requires pending && pushed_once=0 (seq=${seq})`
            );
        }

        await tx.run(
            'UPDATE "outbox" SET "offline_pictures_json" = ?, "updated_at" = ? WHERE "seq" = ?',
            [JSON.stringify(items), Math.floor(Date.now() / 1000), seq]
        );
    });
}

/**
 * Checks whether any non-`acked` `outbox` row references `localPath` in `offline_pictures_json`.
 * Corrupt JSON entries in unrelated rows are skipped safely.
 */
export async function isLocalPathReferencedByOutbox(
    driver: SqliteDriver,
    localPath: string
): Promise<boolean> {
    const rows = await driver.query<{ offline_pictures_json: string | null }>(
        'SELECT "offline_pictures_json" FROM "outbox" ' +
        "WHERE \"status\" != 'acked' AND \"offline_pictures_json\" IS NOT NULL AND \"offline_pictures_json\" != ''"
    );

    for (const row of rows) {
        const raw = row.offline_pictures_json;
        if (!raw) {
            continue;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            continue;
        }

        if (!Array.isArray(parsed)) {
            continue;
        }

        for (const entry of parsed) {
            if (
                entry !== null &&
                typeof entry === 'object' &&
                (entry as Record<string, unknown>)['localPath'] === localPath
            ) {
                return true;
            }
        }
    }

    return false;
}

/**
 * Deletes a local picture file ONLY when no non-`acked` `outbox` row references it.
 * Returns `true` if deleted, `false` if still referenced (file left untouched).
 */
export async function deleteLocalFileIfUnreferenced(
    driver: SqliteDriver,
    platform: Pick<Platform, 'fileStore'>,
    localPath: string
): Promise<boolean> {
    if (await isLocalPathReferencedByOutbox(driver, localPath)) {
        return false;
    }

    await platform.fileStore.deleteFile(localPath);
    return true;
}
