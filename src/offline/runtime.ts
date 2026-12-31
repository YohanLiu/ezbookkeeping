/**
 * Offline runtime composition root (U01).
 *
 * Lazy singleton owning platform ports, local SQLite readiness (`setLocalDatabaseDriver`), route
 * platform registration, S3 client, sync engine, network-recovery triggers and the 3-tier picture
 * resolver. Deliberately has ZERO static imports of UI state or the app API layer, and loads the
 * native bridge module ONLY via dynamic import inside `if (isOfflineMode())`.
 */

import { isOfflineMode } from './env.ts';
import {
    getCurrentDriver,
    getDbReady,
    resetLocalDatabaseForTests,
    setLocalDatabaseDriver
} from './db/database.ts';
import type { SqliteDriver } from './db/driver.ts';
import type { Platform } from './platform/ports.ts';
import { createMemoryPlatform } from './platform/memory.ts';
import { setOfflineRoutePlatform } from './adapter/route.ts';
import { createPictureResolver } from './pictures/urlResolver.ts';
import type { PictureResolver } from './pictures/urlResolver.ts';
import {
    createMacPictureAvailability,
    createServerPictureUrlFetcher
} from './repo/onlinePictures.ts';
import { manifestKey } from './protocol/codec.ts';
import {
    clearOfflineDeviceConfig,
    loadOfflineDeviceConfig,
    saveOfflineDeviceConfig
} from './sync/configStore.ts';
import type {
    OfflineDeviceConfig,
    OfflineDeviceConfigWithSecrets
} from './sync/configStore.ts';
import { createS3Client as defaultCreateS3Client } from './sync/s3Client.ts';
import type { S3Client, S3ClientConfig } from './sync/s3Types.ts';
import { createOfflineSyncEngine } from './sync/engine.ts';
import type { OfflineSyncEngine } from './sync/engine.ts';
import { fetchAndImportBootstrap } from './sync/bootstrap.ts';
import { recoverMaxIssuedSeq } from './sync/seqRecovery.ts';
import { setPushOutboxFileStore } from './sync/pushOutbox.ts';
import { refreshStatusCountsFromDb, updateStatusSnapshot } from './sync/syncStore.ts';

export interface InitOfflineRuntimeOptions {
    /** Optional explicit platform override (primarily tests / browser debugging). */
    platform?: Platform;
    /** Optional pre-created SQLite driver override (migrated via `setLocalDatabaseDriver`). */
    driver?: SqliteDriver;
    /** Optional S3 client factory override (tests can inject an in-memory bucket client). */
    createS3Client?: (config: S3ClientConfig) => S3Client;
}

export { loadOfflineDeviceConfig, saveOfflineDeviceConfig, clearOfflineDeviceConfig };
export type { OfflineDeviceConfig, OfflineDeviceConfigWithSecrets };

let initPromise: Promise<void> | null = null;
let nonOfflinePromise: Promise<void> | null = null;

let currentPlatform: Platform | null = null;
let currentDriver: SqliteDriver | null = null;
let currentS3Client: S3Client | null = null;
let currentEngine: OfflineSyncEngine | null = null;
let currentConfig: OfflineDeviceConfigWithSecrets | null = null;
let networkUnsubscribe: (() => void) | null = null;

let injectedDriver: SqliteDriver | null = null;
let s3ClientFactory: (config: S3ClientConfig) => S3Client = defaultCreateS3Client;

let pictureResolverCache: {
    platform: Platform;
    macBaseUrl: string;
    resolver: PictureResolver;
} | null = null;

function isCapacitorNativeEnvironment(): boolean {
    const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    return typeof cap?.isNativePlatform === 'function' && cap.isNativePlatform() === true;
}

async function createDefaultPlatform(): Promise<Platform> {
    if (isOfflineMode()) {
        if (isCapacitorNativeEnvironment()) {
            const bridge = await import('./platform/capacitor.ts');
            return await bridge.createCapacitorPlatform();
        }
    }
    return createMemoryPlatform();
}

function stopActiveSync(): void {
    if (networkUnsubscribe) {
        const unsub = networkUnsubscribe;
        networkUnsubscribe = null;
        try {
            unsub();
        } catch (err) {
            console.warn('[offline/runtime] network unsubscribe failed:', err);
        }
    }
    if (currentEngine) {
        try {
            currentEngine.stop();
        } catch (err) {
            console.warn('[offline/runtime] engine.stop failed:', err);
        }
        currentEngine = null;
    }
}

async function refreshStatusCountsSafe(driver: SqliteDriver): Promise<void> {
    try {
        await refreshStatusCountsFromDb(driver);
    } catch (err) {
        console.warn('[offline/runtime] refresh sync counts failed:', err);
    }
}

function buildS3Config(cfg: OfflineDeviceConfigWithSecrets): S3ClientConfig {
    const platform = currentPlatform;
    const config: S3ClientConfig = {
        endpoint: cfg.s3Endpoint,
        region: cfg.s3Region,
        bucket: cfg.bucket,
        accessKey: cfg.accessKey,
        secretKey: cfg.secretKey,
        transport: platform?.httpTransport ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init))
    };
    if (cfg.rootPrefix !== undefined) {
        config.rootPrefix = cfg.rootPrefix;
    }
    return config;
}

function buildS3Client(cfg: OfflineDeviceConfigWithSecrets): S3Client {
    return s3ClientFactory(buildS3Config(cfg));
}

function startSyncWithConfig(cfg: OfflineDeviceConfigWithSecrets): void {
    const platform = currentPlatform;
    if (!platform) {
        throw new Error('离线平台尚未初始化');
    }
    stopActiveSync();
    currentConfig = cfg;
    const s3 = buildS3Client(cfg);
    currentS3Client = s3;

    const engine = createOfflineSyncEngine({
        getDriver: async () => currentDriver ?? await getDbReady(),
        s3,
        getDeviceConfig: () => ({ deviceId: currentConfig?.deviceId ?? cfg.deviceId }),
        fileStore: platform.fileStore,
        platform,
        onBalanceChanged: () => {
            if (currentDriver) {
                void refreshStatusCountsSafe(currentDriver);
            }
        },
        onChangesCommitted: () => {
            if (currentDriver) {
                void refreshStatusCountsSafe(currentDriver);
            }
        }
    });
    currentEngine = engine;
    engine.start();

    networkUnsubscribe = platform.networkMonitor.onChange((online: boolean) => {
        if (online) {
            currentEngine?.triggerSoon();
        }
    });

    if (currentDriver) {
        void refreshStatusCountsSafe(currentDriver);
    } else {
        updateStatusSnapshot({ syncing: false });
    }
}

async function doInitOfflineRuntime(options?: InitOfflineRuntimeOptions): Promise<void> {
    if (!isOfflineMode()) {
        return;
    }
    if (options?.createS3Client) {
        s3ClientFactory = options.createS3Client;
    }

    const platform = options?.platform ?? currentPlatform ?? await createDefaultPlatform();
    currentPlatform = platform;

    setOfflineRoutePlatform(platform);
    setPushOutboxFileStore(platform.fileStore);

    const explicitDriver = options?.driver ?? injectedDriver;
    if (explicitDriver) {
        await setLocalDatabaseDriver(explicitDriver);
        currentDriver = explicitDriver;
    } else {
        const driver = await platform.createSqliteDriver('ebk_offline');
        await setLocalDatabaseDriver(driver);
        currentDriver = driver;
    }

    const saved = await loadOfflineDeviceConfig(platform);
    if (saved) {
        startSyncWithConfig(saved);
    } else {
        stopActiveSync();
        currentS3Client = null;
        currentConfig = null;
        updateStatusSnapshot({ syncing: false });
    }
}

/**
 * Initializes the offline runtime lazily. Concurrent callers share ONE cached promise.
 * In non-offline builds this is a pure no-op resolving immediately without touching any ports.
 */
export function initOfflineRuntime(options?: InitOfflineRuntimeOptions): Promise<void> {
    if (!isOfflineMode()) {
        nonOfflinePromise ??= Promise.resolve();
        return nonOfflinePromise;
    }
    if (!initPromise) {
        const pending: Promise<void> = doInitOfflineRuntime(options).catch((err: unknown) => {
            if (initPromise === pending) {
                initPromise = null;
            }
            throw err;
        });
        initPromise = pending;
    }
    return initPromise;
}

/** Returns the initialized platform, throwing if `initOfflineRuntime` has not completed. */
export function getOfflinePlatform(): Platform {
    if (!currentPlatform) {
        throw new Error('离线平台尚未初始化，请先调用 initOfflineRuntime()');
    }
    return currentPlatform;
}

/** Returns the active sync engine, or `null` when no device config has been imported yet. */
export function getOfflineSyncEngine(): OfflineSyncEngine | null {
    return currentEngine;
}

/** Returns the active S3 client, or `null` when no device config has been imported yet. */
export function getOfflineS3Client(): S3Client | null {
    return currentS3Client;
}

/** Reads `sync_state.bootstrap_done === 1` from the current local database. */
export async function isOfflineBootstrapped(): Promise<boolean> {
    const driver = currentDriver ?? getCurrentDriver();
    if (!driver) {
        return false;
    }
    const rows = await driver.query<{ bootstrap_done: number | string | null }>(
        'SELECT "bootstrap_done" FROM "sync_state" WHERE "id" = 1'
    );
    const raw = rows[0]?.bootstrap_done;
    return raw !== undefined && raw !== null && Number(raw) === 1;
}

/** Starts sync polling for an already imported config (or restarts the existing engine loop). */
export function startOfflineSync(): void {
    if (currentConfig) {
        startSyncWithConfig(currentConfig);
    } else {
        currentEngine?.start();
    }
}

/** Stops sync polling and network-recovery listeners without dropping config or local DB. */
export function stopOfflineSync(): void {
    stopActiveSync();
}

/**
 * Imports onboarding config and runs first-time bootstrap:
 * persist config -> fetch & verify manifest.bootstrapKey -> import bootstrap -> raise seq high-water
 * -> create & start sync engine + network trigger -> run one incremental round (network failures after
 * a successful DB bootstrap are logged as warnings, never failing an already usable offline ledger).
 */
export async function importDeviceConfigAndBootstrap(
    input: OfflineDeviceConfig & { accessKey: string; secretKey: string },
    options?: { s3Client?: S3Client }
): Promise<void> {
    if (!isOfflineMode()) {
        throw new Error('当前非离线模式，不能导入离线设备配置');
    }
    if (!currentPlatform || !(currentDriver ?? getCurrentDriver())) {
        await initOfflineRuntime();
    }
    const platform = getOfflinePlatform();
    const driver = currentDriver ?? (await getDbReady());
    currentDriver = driver;

    await saveOfflineDeviceConfig(platform, input);
    const normalized = (await loadOfflineDeviceConfig(platform)) ?? input;
    currentConfig = normalized;

    const s3 = options?.s3Client ?? buildS3Client(normalized);

    const manifestRes = await s3.getObject(manifestKey());
    if (!manifestRes) {
        throw new Error('桶内不存在 manifest.json：请先在 Mac 启动一次 sync-daemon 发布初始快照');
    }
    let manifest: unknown;
    try {
        manifest = JSON.parse(new TextDecoder('utf-8').decode(manifestRes.body)) as unknown;
    } catch {
        throw new Error('manifest.json 不是合法的 JSON，请检查 Mac 同步端状态');
    }
    const bootstrapKey = manifest && typeof manifest === 'object'
        ? (manifest as Record<string, unknown>)['bootstrapKey']
        : undefined;
    if (typeof bootstrapKey !== 'string' || bootstrapKey.trim() === '') {
        throw new Error('桶内 manifest.json 缺少 bootstrapKey，请先在 Mac 运行一次 sync-daemon --export-bootstrap');
    }

    await fetchAndImportBootstrap(driver, s3, {
        deviceId: normalized.deviceId,
        replaceExisting: true
    });

    try {
        await recoverMaxIssuedSeq(driver, s3, { deviceId: normalized.deviceId });
    } catch (err) {
        console.warn('[offline/runtime] bootstrap imported, but recoverMaxIssuedSeq failed:', err);
    }

    startSyncWithConfig(normalized);
    try {
        await currentEngine?.runOnce();
    } catch (err) {
        console.warn('[offline/runtime] bootstrap imported, initial incremental sync failed:', err);
    }
    await refreshStatusCountsSafe(driver);
}

/**
 * Composed 3-tier picture resolver: local draft pictures -> offline_picture_cache -> Mac online URLs.
 * Shares `offline_pictures_json`, `offline_picture_cache` and `platform.fileStore` with A27 route.ts.
 */
export function getOfflinePictureResolver(): PictureResolver {
    const platform = getOfflinePlatform();
    const macBaseUrl = currentConfig?.macBaseUrl ?? '';
    if (pictureResolverCache && pictureResolverCache.platform === platform &&
        pictureResolverCache.macBaseUrl === macBaseUrl) {
        return pictureResolverCache.resolver;
    }
    const availability = createMacPictureAvailability(platform, platform.httpTransport, {
        ...(macBaseUrl !== '' ? { baseUrl: macBaseUrl } : {})
    });
    const fetchServerPictureUrls = createServerPictureUrlFetcher(platform, platform.httpTransport);
    const resolver = createPictureResolver({
        driver: async () => currentDriver ?? await getDbReady(),
        platform,
        isMacPictureFetchAvailable: () => availability.isMacPictureFetchAvailable(),
        fetchServerPictureUrls: (mainServerId: string) => fetchServerPictureUrls(mainServerId)
    });
    pictureResolverCache = { platform, macBaseUrl, resolver };
    return resolver;
}

/**
 * Test-only reset of singleton state and engine timers. Synchronous and idempotent so callers can
 * `await` it or call it without `await`. When `driver` is supplied it is registered directly with the
 * DB registry (without re-migrating); subsequent `initOfflineRuntime()` still ensures migration.
 */
export function resetOfflineRuntimeForTests(
    platform?: Platform,
    driver?: SqliteDriver,
    options?: InitOfflineRuntimeOptions
): void {
    stopActiveSync();
    initPromise = null;
    nonOfflinePromise = null;
    currentS3Client = null;
    currentConfig = null;
    pictureResolverCache = null;

    injectedDriver = driver ?? null;
    currentPlatform = platform ?? null;
    currentDriver = driver ?? null;
    s3ClientFactory = options?.createS3Client ?? defaultCreateS3Client;

    setOfflineRoutePlatform(platform ?? null);
    setPushOutboxFileStore(platform?.fileStore ?? null);
    resetLocalDatabaseForTests(driver);
}
