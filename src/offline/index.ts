/**
 * Offline module public barrel (U01).
 *
 * Intentionally re-exports ONLY pure web-safe entry points and types. It never statically imports or
 * re-exports the native Capacitor bridge module, so non-offline web bundles stay free of native plugins.
 */

export { isOfflineMode } from './env.ts';

export {
    initOfflineRuntime,
    getOfflinePlatform,
    getOfflineSyncEngine,
    getOfflineS3Client,
    isOfflineBootstrapped,
    importDeviceConfigAndBootstrap,
    getOfflinePictureResolver,
    startOfflineSync,
    stopOfflineSync,
    resetOfflineRuntimeForTests,
    loadOfflineDeviceConfig,
    saveOfflineDeviceConfig,
    clearOfflineDeviceConfig
} from './runtime.ts';

export type {
    InitOfflineRuntimeOptions,
    OfflineDeviceConfig,
    OfflineDeviceConfigWithSecrets
} from './runtime.ts';

export {
    parseOfflineConfigJSON,
    buildConfigQrPayloadJSON,
    validateOfflineDeviceConfig,
    generateOfflineDeviceId,
    OFFLINE_DEVICE_CONFIG_KEY,
    OFFLINE_S3_ACCESS_KEY_SECRET,
    OFFLINE_S3_SECRET_KEY_SECRET
} from './sync/configStore.ts';

export { setOfflineRoutePlatform } from './adapter/route.ts';
export { subscribeStatus, getStatusSnapshot } from './sync/syncStore.ts';
export type { SyncStatusSnapshot, SyncStatusListener } from './sync/syncStore.ts';
export type { Platform } from './platform/ports.ts';
export type { SqliteDriver } from './db/driver.ts';
export type { S3Client } from './sync/s3Types.ts';
