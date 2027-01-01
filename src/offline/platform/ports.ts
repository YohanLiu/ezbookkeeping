/**
 * Platform capability ports for offline mode (A04).
 *
 * Business code (`db/`, `repo/`, `outbox/`, `sync/`, `pictures/`, `adapter/`) depends ONLY on these
 * interfaces plus `db/driver.ts`. Native bridge implementations live exclusively in `capacitor.ts`,
 * which is loaded dynamically by `runtime.ts` only when offline mode is enabled.
 *
 * This module intentionally has ZERO runtime imports (only a type-only `SqliteDriver` import).
 */

import type { SqliteDriver } from '../db/driver.ts';

/** Non-sensitive string key/value storage (device config metadata, flags, sync cursors). */
export interface KeyValueStore {
    getItem(key: string): Promise<string | null>;
    setItem(key: string, value: string): Promise<void>;
    removeItem(key: string): Promise<void>;
}

/**
 * Secret storage for bucket AK/SK and Mac session tokens.
 * Backed by hardware-backed secure storage on native platforms (separate from `KeyValueStore`).
 */
export interface SecureStore {
    getSecret(key: string): Promise<string | null>;
    setSecret(key: string, value: string): Promise<void>;
    removeSecret(key: string): Promise<void>;
}

/**
 * Binary file storage rooted at the app's private files directory.
 *
 * - `relPath` is a relative path (e.g. `offline_pictures/<uuid>.jpg`). Parent directories are
 *   created automatically by `writeBinary`.
 * - `readBinary` REJECTS when the file does not exist.
 * - `deleteFile` is idempotent: deleting a missing file resolves without throwing.
 * - `toWebviewUri` is synchronous and returns a URI directly usable by `<img>` or CSS in the WebView.
 */
export interface FileStore {
    writeBinary(relPath: string, data: Uint8Array): Promise<void>;
    readBinary(relPath: string): Promise<Uint8Array>;
    deleteFile(relPath: string): Promise<void>;
    exists(relPath: string): Promise<boolean>;
    toWebviewUri(relPath: string): string;
}

/**
 * Network connectivity hint source.
 *
 * `isOnlineHint()` is a hint only (reachability to S3/daemon is still verified by real requests).
 * `onChange(cb)` registers a listener and returns an unsubscribe function (idempotent to call).
 */
export interface NetworkMonitor {
    isOnlineHint(): Promise<boolean>;
    onChange(cb: (online: boolean) => void): () => void;
}

/** HTTP transport signature compatible with global `fetch` (used by S3/daemon clients). */
export type HttpTransport = (url: string, init?: RequestInit) => Promise<Response>;

/** Aggregated platform ports consumed by offline runtime and business modules. */
export interface Platform {
    keyValueStore: KeyValueStore;
    secureStore: SecureStore;
    fileStore: FileStore;
    networkMonitor: NetworkMonitor;
    httpTransport: HttpTransport;
    createSqliteDriver(dbName: string): Promise<SqliteDriver>;
    /** Writes a UTF-8 text file to public Documents directory (Android 13+ baseline; optional port for tests). */
    writePublicDocumentText?(fileName: string, content: string): Promise<{ uri: string }>;
}
