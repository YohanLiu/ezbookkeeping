/**
 * Draft picture pool for the upstream "upload picture first, then save transaction" flow (A26, §1.4 item 5).
 *
 * - Maps local-only tokens `draftpic:<sha256[0:24]>` to `OfflinePictureLocalItem` in
 *   `platform.keyValueStore` under key `'ebk_offline_draft_pic_pool_v1'`.
 * - NEVER calls the backend upload API: bytes are saved into private app storage via A07
 *   `saveLocalPictureDraft` and previewed via `platform.fileStore.toWebviewUri(localPath)`.
 * - `addTransaction` consumes pool mappings (`removeTokenKeepFile`) once items are persisted in
 *   `outbox.offline_pictures_json`; tokens are NEVER written into `payload.pictureIds`.
 */

import { sha256Hex, validateDeviceId } from '../protocol/codec.ts';
import type { OfflinePictureLocalItem } from '../protocol/types.ts';
import type { SqliteDriver } from '../db/driver.ts';
import type { Platform } from '../platform/ports.ts';
import {
    DRAFT_PICTURE_ID_PREFIX,
    draftPictureId,
    saveLocalPictureDraft
} from '../pictures/localStore.ts';
import { parseLocalPictureItems } from '../pictures/uploadQueue.ts';

export const DRAFT_PICTURE_POOL_STORAGE_KEY = 'ebk_offline_draft_pic_pool_v1';

const DEFAULT_FALLBACK_DEVICE_ID = 'local_draft';

export type PoolGetDriver = () => SqliteDriver | Promise<SqliteDriver>;

export interface DraftPicturePoolOptions {
    getDriver: PoolGetDriver;
    /** Optional explicit deviceId override (must match `[A-Za-z0-9_-]+`). */
    deviceId?: string;
    /** Optional async deviceId provider; falls back to `sync_state.device_id` then `'local_draft'`. */
    getDeviceId?: () => string | Promise<string>;
}

export type DraftPictureFileInput = Blob | File | Uint8Array;

export interface AddDraftPictureInput {
    pictureFile: DraftPictureFileInput;
    clientSessionId?: string;
}

export interface AddDraftPictureResult {
    pictureId: string;
    originalUrl: string;
}

export interface DraftPicturePool {
    addDraftPicture(input: AddDraftPictureInput): Promise<AddDraftPictureResult>;
    resolveTokensToItems(driver: SqliteDriver, tokens: string[]): Promise<OfflinePictureLocalItem[]>;
    removeTokenKeepFile(token: string): Promise<void>;
    removeUnusedDraftPicture(driver: SqliteDriver, token: string): Promise<boolean>;
    cleanupUnusedPoolItems(driver: SqliteDriver): Promise<number>;
    getPoolItem(token: string): Promise<OfflinePictureLocalItem | undefined>;
}

function extractExtLower(pictureFile: unknown): string {
    if (pictureFile !== null && typeof pictureFile === 'object') {
        const name = (pictureFile as { name?: unknown }).name;
        if (typeof name === 'string' && name.trim() !== '') {
            const base = name.trim().split(/[\\/]/).pop() ?? '';
            const dot = base.lastIndexOf('.');
            if (dot >= 0 && dot < base.length - 1) {
                return base.slice(dot + 1).toLowerCase();
            }
        }
    }
    return 'jpg';
}

function isValidPoolItem(value: unknown): value is OfflinePictureLocalItem {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const rec = value as Record<string, unknown>;
    return (
        typeof rec['key'] === 'string' &&
        typeof rec['sha256'] === 'string' &&
        typeof rec['ext'] === 'string' &&
        typeof rec['clientSessionId'] === 'string' &&
        typeof rec['localPath'] === 'string' &&
        typeof rec['uploaded'] === 'boolean'
    );
}

async function readActiveOutboxPictureItems(
    driver: SqliteDriver,
    includeAcked: boolean
): Promise<OfflinePictureLocalItem[]> {
    const sql = includeAcked
        ? 'SELECT "offline_pictures_json" FROM "outbox" WHERE "offline_pictures_json" IS NOT NULL'
        : "SELECT \"offline_pictures_json\" FROM \"outbox\" WHERE \"status\" != 'acked' AND \"offline_pictures_json\" IS NOT NULL";
    const rows = await driver.query<{ offline_pictures_json: string | null }>(sql);
    const items: OfflinePictureLocalItem[] = [];
    for (const row of rows) {
        items.push(...parseLocalPictureItems(row.offline_pictures_json));
    }
    return items;
}

/**
 * Creates the persistent draft picture pool bound to `platform` and driver lookup `options.getDriver`.
 */
export function createDraftPicturePool(
    platform: Platform,
    options: DraftPicturePoolOptions
): DraftPicturePool {
    let cachedMap: Record<string, OfflinePictureLocalItem> | null = null;
    let mutationQueue: Promise<unknown> = Promise.resolve();

    async function loadMap(): Promise<Record<string, OfflinePictureLocalItem>> {
        if (cachedMap) {
            return cachedMap;
        }
        const raw = await platform.keyValueStore.getItem(DRAFT_PICTURE_POOL_STORAGE_KEY);
        const out: Record<string, OfflinePictureLocalItem> = {};
        if (raw) {
            try {
                const parsed: unknown = JSON.parse(raw);
                if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
                        if (isValidPoolItem(v)) {
                            out[k] = v;
                        }
                    }
                }
            } catch {
                // Ignore corrupt pool JSON and start from an empty pool map.
            }
        }
        cachedMap = out;
        return out;
    }

    async function persistMap(map: Record<string, OfflinePictureLocalItem>): Promise<void> {
        cachedMap = map;
        await platform.keyValueStore.setItem(DRAFT_PICTURE_POOL_STORAGE_KEY, JSON.stringify(map));
    }

    function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
        const next = mutationQueue.then(fn, fn);
        mutationQueue = next.then(() => undefined, () => undefined);
        return next;
    }

    async function resolveDeviceId(): Promise<string> {
        if (options.deviceId && validateDeviceId(options.deviceId)) {
            return options.deviceId;
        }
        if (options.getDeviceId) {
            const fromFn = await options.getDeviceId();
            if (typeof fromFn === 'string' && validateDeviceId(fromFn)) {
                return fromFn;
            }
        }
        try {
            const driver = await options.getDriver();
            const rows = await driver.query<{ device_id: string | null }>(
                'SELECT "device_id" FROM "sync_state" WHERE "id" = 1'
            );
            const fromDb = rows[0]?.device_id;
            if (typeof fromDb === 'string' && validateDeviceId(fromDb)) {
                return fromDb;
            }
        } catch {
            // Fall through to local fallback device id.
        }
        return DEFAULT_FALLBACK_DEVICE_ID;
    }

    return {
        async addDraftPicture(input: AddDraftPictureInput): Promise<AddDraftPictureResult> {
            if (!input || !input.pictureFile) {
                throw new Error('uploadTransactionPicture requires a non-empty pictureFile');
            }
            const file = input.pictureFile;
            const data = file instanceof Uint8Array
                ? file
                : new Uint8Array(await (file as Blob).arrayBuffer());
            const ext = extractExtLower(file);
            const sha256 = await sha256Hex(data);
            const token = draftPictureId(sha256);

            return runExclusive(async () => {
                const map = await loadMap();
                const existing = map[token];
                if (existing && (await platform.fileStore.exists(existing.localPath))) {
                    return {
                        pictureId: token,
                        originalUrl: platform.fileStore.toWebviewUri(existing.localPath)
                    };
                }

                const item = await saveLocalPictureDraft(platform, {
                    data,
                    ext,
                    clientSessionId: input.clientSessionId ?? '',
                    deviceId: await resolveDeviceId()
                });
                const itemToken = draftPictureId(item.sha256);
                map[itemToken] = item;
                await persistMap(map);
                return {
                    pictureId: itemToken,
                    originalUrl: platform.fileStore.toWebviewUri(item.localPath)
                };
            });
        },

        async resolveTokensToItems(
            driver: SqliteDriver,
            tokens: string[]
        ): Promise<OfflinePictureLocalItem[]> {
            if (!Array.isArray(tokens)) {
                throw new Error('pictureIds must be an array of draft picture tokens');
            }
            if (tokens.length === 0) {
                return [];
            }
            const map = await loadMap();
            let fallbackItems: OfflinePictureLocalItem[] | null = null;
            const result: OfflinePictureLocalItem[] = [];
            const seen = new Set<string>();

            for (const token of tokens) {
                if (typeof token !== 'string' || token === '') {
                    throw new Error(`Invalid draft picture token: ${String(token)}`);
                }
                if (seen.has(token)) {
                    continue;
                }
                let item = map[token];
                if (!item) {
                    if (fallbackItems === null) {
                        fallbackItems = await readActiveOutboxPictureItems(driver, false);
                    }
                    item = fallbackItems.find(
                        (it) => draftPictureId(it.sha256) === token
                    );
                }
                if (!item) {
                    throw new Error(
                        `Cannot resolve draft picture ID "${token}" (${DRAFT_PICTURE_ID_PREFIX} expected in pool or active outbox)`
                    );
                }
                seen.add(token);
                result.push(item);
            }
            return result;
        },

        async removeTokenKeepFile(token: string): Promise<void> {
            return runExclusive(async () => {
                const map = await loadMap();
                if (Object.prototype.hasOwnProperty.call(map, token)) {
                    delete map[token];
                    await persistMap(map);
                }
            });
        },

        async removeUnusedDraftPicture(driver: SqliteDriver, token: string): Promise<boolean> {
            const map = await loadMap();
            const item = map[token];
            if (item) {
                const referencedItems = await readActiveOutboxPictureItems(driver, true);
                const stillReferenced = referencedItems.some(
                    (it) => it.localPath === item.localPath
                );
                if (!stillReferenced) {
                    try {
                        await platform.fileStore.deleteFile(item.localPath);
                    } catch {
                        // File deletion is best-effort; pool mapping is still removed below.
                    }
                }
            }
            await runExclusive(async () => {
                const latest = await loadMap();
                if (Object.prototype.hasOwnProperty.call(latest, token)) {
                    delete latest[token];
                    await persistMap(latest);
                }
            });
            return true;
        },

        async cleanupUnusedPoolItems(driver: SqliteDriver): Promise<number> {
            const referenced = await readActiveOutboxPictureItems(driver, false);
            const referencedPaths = new Set(referenced.map((it) => it.localPath));
            return runExclusive(async () => {
                const map = await loadMap();
                let removed = 0;
                for (const [token, item] of Object.entries(map)) {
                    if (!referencedPaths.has(item.localPath)) {
                        delete map[token];
                        removed++;
                        try {
                            await platform.fileStore.deleteFile(item.localPath);
                        } catch {
                            // Best-effort orphan file cleanup.
                        }
                    }
                }
                if (removed > 0) {
                    await persistMap(map);
                }
                return removed;
            });
        },

        async getPoolItem(token: string): Promise<OfflinePictureLocalItem | undefined> {
            const map = await loadMap();
            return map[token];
        }
    };
}
