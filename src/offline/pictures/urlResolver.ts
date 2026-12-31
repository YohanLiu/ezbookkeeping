/**
 * Three-layer picture URL resolver for offline mode (A07, D27, plan §6.5).
 *
 * Priority:
 * 1. Local un-acked `outbox` draft pictures (`offline_pictures_json` non-empty) -> local private file URIs,
 *    zero network calls and server `picture_info` is ignored.
 * 2. Local `transaction_picture_info` (`deleted = 0`) rows whose `picture_id` is present in
 *    `offline_picture_cache` (plus still-fresh entries in the short-lived in-memory online URL cache).
 * 3. Remaining uncached server pictures: ONLY when `isMacPictureFetchAvailable()` returns true, call
 *    `fetchServerPictureUrls(mainTxLocalId)` and use the server-provided `originalUrl` strings VERBATIM
 *    (never append credentials or build picture URLs by hand). Otherwise omit uncached entries.
 * Empty result arrays normalize to `undefined` so upstream `transaction.ts` skips overwriting `pictures`.
 */

import type { TransactionPictureInfoBasicResponse } from '../../models/transaction_picture_info.ts';
import type { SqliteDriver } from '../db/driver.ts';
import type { FileStore } from '../platform/ports.ts';
import { draftPictureId } from './localStore.ts';
import { parseLocalPictureItems } from './uploadQueue.ts';

type MinimalFileStore = Pick<FileStore, 'toWebviewUri'>;

/** Dependencies injected into the picture resolver (all IO boundaries mockable). */
export interface PictureResolverDeps {
    /** `SqliteDriver` instance OR factory returning one (sync or async). */
    driver: SqliteDriver | (() => SqliteDriver | Promise<SqliteDriver>);
    /**
     * Either `{ fileStore }` (`Pick<Platform, 'fileStore'>`) or a bare `FileStore`-like object exposing
     * `toWebviewUri` — both shapes are normalized internally.
     */
    platform: { fileStore: MinimalFileStore } | MinimalFileStore;
    /** True only when Mac backend is reachable AND a usable local Mac session token exists. */
    isMacPictureFetchAvailable: () => Promise<boolean> | boolean;
    /** Fetches server-built `originalUrl` strings keyed by `pictureId` (used verbatim). */
    fetchServerPictureUrls: (
        mainServerId: string
    ) => Promise<Record<string, string> | null | undefined> | Record<string, string> | null | undefined;
    /** TTL for the per-`picture_id` in-memory cache of online URLs; defaults to 60_000 ms (60s). */
    ttlMs?: number;
}

export interface PictureResolver {
    resolvePicturesForMain(mainTxLocalId: string): Promise<TransactionPictureInfoBasicResponse[] | undefined>;
}

const DEFAULT_ONLINE_URL_TTL_MS = 60_000;

function resolveFileStore(platform: PictureResolverDeps['platform']): MinimalFileStore {
    const wrapped = platform as { fileStore?: MinimalFileStore };
    if (wrapped.fileStore && typeof wrapped.fileStore.toWebviewUri === 'function') {
        return wrapped.fileStore;
    }
    return platform as MinimalFileStore;
}

async function resolveDriver(driverOrFactory: PictureResolverDeps['driver']): Promise<SqliteDriver> {
    return typeof driverOrFactory === 'function' ? await driverOrFactory() : driverOrFactory;
}

function buildOrderedResult(
    pictureIds: readonly string[],
    resolvedById: ReadonlyMap<string, string>
): TransactionPictureInfoBasicResponse[] | undefined {
    const result: TransactionPictureInfoBasicResponse[] = [];
    for (const pid of pictureIds) {
        const originalUrl = resolvedById.get(pid);
        if (originalUrl !== undefined) {
            result.push({ pictureId: pid, originalUrl });
        }
    }
    return result.length > 0 ? result : undefined;
}

/**
 * Creates a picture resolver holding a per-instance in-memory 60s TTL cache of online picture URLs.
 *
 * Returns `{ resolvePicturesForMain }` where
 * `resolvePicturesForMain(mainTxLocalId: string): Promise<TransactionPictureInfoBasicResponse[] | undefined>`.
 */
export function createPictureResolver(deps: PictureResolverDeps): PictureResolver {
    const onlineUrlCache = new Map<string, { url: string; expiresAt: number }>();
    const ttlMs = deps.ttlMs ?? DEFAULT_ONLINE_URL_TTL_MS;

    const resolvePicturesForMain = async (
        mainTxLocalId: string
    ): Promise<TransactionPictureInfoBasicResponse[] | undefined> => {
        const driver = await resolveDriver(deps.driver);
        const fs = resolveFileStore(deps.platform);

        // Layer 1: local un-acked outbox draft pictures take absolute precedence (offline-safe, zero network).
        const outboxRows = await driver.query<{ offline_pictures_json: string | null }>(
            'SELECT "offline_pictures_json" FROM "outbox" ' +
            "WHERE \"local_id\" = ? AND \"status\" != 'acked' ORDER BY \"seq\" DESC",
            [mainTxLocalId]
        );

        for (const row of outboxRows) {
            const raw = row.offline_pictures_json;
            if (!raw || raw.trim() === '') {
                continue;
            }
            const localItems = parseLocalPictureItems(raw);
            if (localItems.length > 0) {
                return localItems.map((item) => ({
                    pictureId: draftPictureId(item.sha256),
                    originalUrl: fs.toWebviewUri(item.localPath)
                }));
            }
        }

        // Layer 2: server picture IDs mirrored in local `transaction_picture_info` (non-deleted).
        const pictureRows = await driver.query<{ picture_id: string | number }>(
            'SELECT "picture_id" FROM "transaction_picture_info" ' +
            'WHERE "transaction_id" = ? AND "deleted" = 0 ORDER BY "picture_id" ASC',
            [mainTxLocalId]
        );

        const pictureIds: string[] = [];
        const seen = new Set<string>();
        for (const row of pictureRows) {
            const pid = String(row.picture_id);
            if (!seen.has(pid)) {
                seen.add(pid);
                pictureIds.push(pid);
            }
        }

        if (pictureIds.length === 0) {
            return undefined;
        }

        const placeholders = pictureIds.map(() => '?').join(', ');
        const cacheRows = await driver.query<{ picture_id: string | number; local_file_uri: string }>(
            `SELECT "picture_id", "local_file_uri" FROM "offline_picture_cache" WHERE "picture_id" IN (${placeholders})`,
            pictureIds
        );

        const cachedLocalUriById = new Map<string, string>();
        for (const row of cacheRows) {
            if (row.local_file_uri) {
                cachedLocalUriById.set(String(row.picture_id), row.local_file_uri);
            }
        }

        const resolvedById = new Map<string, string>();
        const now = Date.now();

        for (const pid of pictureIds) {
            const cachedRef = cachedLocalUriById.get(pid);
            if (cachedRef !== undefined && cachedRef !== '') {
                const uri = cachedRef.includes('://') ? cachedRef : fs.toWebviewUri(cachedRef);
                resolvedById.set(pid, uri);
                continue;
            }

            const onlineEntry = onlineUrlCache.get(pid);
            if (onlineEntry) {
                if (onlineEntry.expiresAt > now) {
                    resolvedById.set(pid, onlineEntry.url);
                } else {
                    onlineUrlCache.delete(pid);
                }
            }
        }

        const remaining = pictureIds.filter((pid) => !resolvedById.has(pid));
        if (remaining.length === 0) {
            return buildOrderedResult(pictureIds, resolvedById);
        }

        // Layer 3: uncached server pictures require Mac online reachability + session token availability.
        const macAvailable = await deps.isMacPictureFetchAvailable();
        if (!macAvailable) {
            return buildOrderedResult(pictureIds, resolvedById);
        }

        const urls = await deps.fetchServerPictureUrls(mainTxLocalId);
        const fetchedAt = Date.now();
        if (urls && typeof urls === 'object') {
            for (const pid of remaining) {
                if (!Object.prototype.hasOwnProperty.call(urls, pid)) {
                    continue;
                }
                const url = urls[pid];
                if (typeof url === 'string' && url !== '') {
                    // Use server-provided `originalUrl` VERBATIM (already carries derived picture credentials).
                    resolvedById.set(pid, url);
                    onlineUrlCache.set(pid, { url, expiresAt: fetchedAt + ttlMs });
                }
            }
        }

        return buildOrderedResult(pictureIds, resolvedById);
    };

    return { resolvePicturesForMain };
}

/**
 * Standalone convenience wrapper: creates a fresh resolver (fresh online URL cache) and resolves once.
 * Reuse a single `createPictureResolver(deps)` instance to benefit from the 60s online URL cache across calls.
 */
export async function resolvePicturesForMain(
    deps: PictureResolverDeps,
    mainTxLocalId: string
): Promise<TransactionPictureInfoBasicResponse[] | undefined> {
    return createPictureResolver(deps).resolvePicturesForMain(mainTxLocalId);
}
