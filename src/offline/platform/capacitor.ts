/**
 * Native Capacitor bridge implementing `Platform` and `SqliteDriver` (A04).
 *
 * Bundle isolation (§1.5):
 * - This is the ONLY module in `src/offline/` that imports native plugin packages.
 * - It must ONLY be loaded via `await import('./platform/capacitor')` inside the `isOfflineMode()`
 *   branch of `runtime.ts` (never statically imported by ports/memory/business modules or tests).
 * - Type declarations come from the sibling `capacitor-types.d.ts` (root `package.json` has no
 *   native plugin dependencies; Vite aliases package names to `android-app/node_modules` in offline builds).
 *
 * `FileStore` root mapping:
 * - `relPath` maps directly to `<Directory.Data>/<relPath>` (no extra prefix). Callers such as
 *   `pictures/localStore.ts` already pass `offline_pictures/<file>`, and `offline_picture_cache.local_file_uri`
 *   stores the same relative `localPath`.
 * - `toWebviewUri(relPath)` is synchronous: `createCapacitorPlatform()` pre-resolves the absolute native
 *   URI of `Directory.Data` via `Filesystem.getUri` at factory init, joins `relPath`, and applies
 *   `Capacitor.convertFileSrc(...)`.
 *
 * SQLite serialization & transaction rules:
 * - One shared `Mutex` serializes every top-level operation (`withTransaction`, standalone `query`/`run`/`exec`,
 *   `close`) so standalone queries never interleave with an open transaction on the single native connection.
 * - `TransactionGuard` tracks active-transaction state for fail-fast reentrancy checks (never waits on its
 *   private queue while outer `Mutex` is held).
 * - Inside `withTransaction(async (tx) => ...)`, `tx.query`/`tx.run` call `connection.query`/`connection.run`
 *   directly WITHOUT touching `Mutex` or `TransactionGuard` (so they run on the open native transaction and
 *   never deadlock). Calling `driver.query`/`driver.run`/`driver.exec`/`driver.withTransaction` while a
 *   transaction is active fails fast with `NestedTransactionError` — callers inside a transaction MUST use `tx`.
 *
 * BLOB handling assumptions (to be verified by B04 real-device probe):
 * - Bind params: `Uint8Array` values are passed through to `connection.run`/`query` unchanged (IDs remain
 *   decimal strings, booleans defensively mapped to `1`/`0`). B04 must verify `blobText` roundtrip
 *   (`notes.content`, `account.extend`) on Android native SQLite.
 * - Result cells: `Uint8Array` views, `ArrayBuffer`, and integer byte arrays (`0..255` number arrays) are
 *   converted to fresh `Uint8Array` copies. Strings are left unchanged because `query()` has no column-kind
 *   metadata and cannot distinguish a base64-encoded BLOB string from a TEXT column. If the native plugin
 *   returns base64 strings for BLOB columns, B04 must add column-aware decoding here (or select hex/CAST in SQL).
 */

import { Capacitor } from '@capacitor/core';
import { CapacitorSQLite, SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import { Preferences } from '@capacitor/preferences';
import { Network } from '@capacitor/network';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { SecureStorage } from '@capacitor-community/secure-storage';

import { Mutex, NestedTransactionError, TransactionGuard } from '../db/driver.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../db/driver.ts';
import type {
    FileStore,
    HttpTransport,
    KeyValueStore,
    NetworkMonitor,
    Platform,
    SecureStore
} from './ports.ts';

/** Default native SQLite database file name (without extension, per sqlite plugin convention). */
export const DEFAULT_OFFLINE_DB_NAME = 'ebk_offline';

const BASE64_CHUNK_SIZE = 0x8000;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/** Encodes bytes to base64 in 32KiB chunks so large files never overflow the JS call stack. */
function uint8ArrayToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
        const end = Math.min(offset + BASE64_CHUNK_SIZE, bytes.length);
        let chunkString = '';
        for (let i = offset; i < end; i += 1) {
            chunkString += String.fromCharCode(bytes[i] ?? 0);
        }
        binary += chunkString;
    }
    return btoa(binary);
}

/** Decodes base64 (optionally a `data:` URI prefix) to bytes in chunks. */
function base64ToUint8Array(input: string): Uint8Array {
    const base64 = input.startsWith('data:') && input.includes(',')
        ? input.slice(input.indexOf(',') + 1)
        : input;
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/** Normalizes a non-empty relative path (same rules as the in-memory `FileStore`). */
function normalizeRelPath(relPath: string): string {
    const rawParts = relPath.replace(/\\/g, '/').split('/');
    const segments: string[] = [];
    for (const part of rawParts) {
        if (part === '' || part === '.') {
            continue;
        }
        if (part === '..') {
            if (segments.length > 0) {
                segments.pop();
            }
            continue;
        }
        segments.push(part);
    }
    const normalized = segments.join('/');
    if (normalized === '') {
        throw new Error(`Invalid empty relative file path: "${relPath}"`);
    }
    return normalized;
}

function normalizeDataDirUri(uri: string): string {
    return uri.trim().replace(/\/+$/, '').replace(/\/\.$/, '').replace(/\/+$/, '');
}

function isMissingFileError(err: unknown): boolean {
    const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
    return (
        message.includes('not found') ||
        message.includes('notfound') ||
        message.includes('not exist') ||
        message.includes('no such file') ||
        message.includes('could not find') ||
        message.includes('cannot find') ||
        message.includes('enoent')
    );
}

function isByteNumberArray(value: unknown): value is number[] {
    return Array.isArray(value) && value.every((item: unknown) => (
        typeof item === 'number' && Number.isInteger(item) && item >= 0 && item <= 255
    ));
}

function toPluginParams(params?: SqlValue[]): unknown[] {
    if (!params || params.length === 0) {
        return [];
    }
    return params.map((param) => {
        if (typeof (param as unknown) === 'boolean') {
            return (param as unknown as boolean) ? 1 : 0;
        }
        if (ArrayBuffer.isView(param)) {
            // Capacitor JSON bridge turns Uint8Array into {"0":...} which native rejects
            // with "No value for type". Native UtilsSQLite expects Buffer JSON shape.
            const bytes = new Uint8Array(param.buffer, param.byteOffset, param.byteLength);
            return { type: 'Buffer', data: Array.from(bytes) };
        }
        const raw = param as unknown;
        if (raw instanceof ArrayBuffer) {
            return { type: 'Buffer', data: Array.from(new Uint8Array(raw)) };
        }
        return param;
    });
}

function normalizeQueryCell(value: unknown): unknown {
    if (typeof value === 'bigint') {
        if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
            return value.toString();
        }
        return Number(value);
    }
    if (value instanceof Uint8Array) {
        return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    }
    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value.slice(0));
    }
    if (isByteNumberArray(value)) {
        return Uint8Array.from(value);
    }
    return value;
}

function normalizeQueryRow(row: Record<string, unknown>): Record<string, unknown> {
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
        normalized[key] = normalizeQueryCell(value);
    }
    return normalized;
}

/**
 * Opens (or retrieves an already-registered) native SQLite connection and ensures it is open.
 * Resilient to repeated `createCapacitorSqliteDriver` calls for the same `dbName`.
 */
// Single shared official SQLiteConnection manager for this WebView lifetime so its
// internal _connectionDict is reused across driver creations.
const sqliteManager = new SQLiteConnection(CapacitorSQLite);

function stripDbSuffix(name: string): string {
    return name.endsWith('.db') ? name.slice(0, -3) : name;
}

async function ensureNativeConnectionOpen(connection: SQLiteDBConnection): Promise<void> {
    try {
        await connection.open();
    } catch (openErr) {
        // A retrieved/wrapped handle may already be open; only fail if a real query cannot run.
        try {
            await connection.query('SELECT 1 AS ok', []);
        } catch {
            throw openErr;
        }
    }
}

async function openNativeConnection(dbName: string): Promise<SQLiteDBConnection> {
    const cleanName = stripDbSuffix(dbName);

    // 1) Reuse handle already registered in the shared manager's JS dictionary.
    try {
        const existing = await sqliteManager.isConnection(cleanName, false);
        if (existing.result) {
            const connection = await sqliteManager.retrieveConnection(cleanName, false);
            if (connection) {
                await ensureNativeConnectionOpen(connection);
                return connection;
            }
        }
    } catch {
        // Fall through to create / native-pool fallback.
    }

    // 2) Create via official manager (registers SQLiteDBConnection in _connectionDict).
    try {
        const connection = await sqliteManager.createConnection(cleanName, false, 'no-encryption', 1, false);
        await ensureNativeConnectionOpen(connection);
        return connection;
    } catch (createErr) {
        // 3) Native pool already holds this connection (e.g. page reload reset JS _connectionDict
        // while native pool survived): construct an official wrapper directly and open/reuse it.
        try {
            const fallback = new SQLiteDBConnection(cleanName, false, CapacitorSQLite);
            await ensureNativeConnectionOpen(fallback);
            return fallback;
        } catch {
            throw createErr;
        }
    }
}

/**
 * Creates a native SQLite `SqliteDriver` backed by the Capacitor community sqlite plugin.
 * Defaults `dbName` to `'ebk_offline'`. Exported so `runtime.ts` can register it as a factory.
 */
export async function createCapacitorSqliteDriver(dbName: string = DEFAULT_OFFLINE_DB_NAME): Promise<SqliteDriver> {
    const connection = await openNativeConnection(dbName);
    const mutex = new Mutex();
    const guard = new TransactionGuard();
    let closed = false;

    const assertOpen = (): void => {
        if (closed) {
            throw new Error('SqliteDriver is closed');
        }
    };

    const assertNoActiveTransaction = (operation: string): void => {
        if (guard.isInTransaction()) {
            throw new NestedTransactionError(
                `driver.${operation} cannot be used while a transaction is active; ` +
                'use the tx argument passed to withTransaction instead'
            );
        }
    };

    // Raw connection operations used ONLY by the `tx` facade (already running inside `mutex`).
    const rawQuery = async <T>(sql: string, params?: SqlValue[]): Promise<T[]> => {
        const result = await connection.query(sql, toPluginParams(params));
        const rows = result.values ?? [];
        return rows.map((row) => normalizeQueryRow(row)) as unknown as T[];
    };

    const rawRun = async (sql: string, params?: SqlValue[]): Promise<void> => {
        // Pass transaction=false so the plugin does NOT wrap each statement in its own
        // begin/commitTransaction (which throws "Already in transaction" inside withTransaction).
        // Single statements are atomic in SQLite; top-level calls are also serialized by mutex.
        await connection.run(sql, toPluginParams(params), false);
    };

    const rawExec = async (sql: string): Promise<void> => {
        await connection.execute(sql, false);
    };

    const txFacade: SqliteTx = {
        query: rawQuery,
        run: rawRun
    };

    return {
        query: async <T>(sql: string, params?: SqlValue[]): Promise<T[]> => {
            assertOpen();
            assertNoActiveTransaction('query');
            return mutex.runExclusive(() => rawQuery<T>(sql, params));
        },
        run: async (sql: string, params?: SqlValue[]): Promise<void> => {
            assertOpen();
            assertNoActiveTransaction('run');
            return mutex.runExclusive(() => rawRun(sql, params));
        },
        exec: async (sql: string): Promise<void> => {
            assertOpen();
            assertNoActiveTransaction('exec');
            return mutex.runExclusive(() => rawExec(sql));
        },
        withTransaction: async <T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T> => {
            assertOpen();
            // Fail fast on nested/reentrant withTransaction before touching `mutex` (never deadlocks).
            if (guard.isInTransaction()) {
                throw new NestedTransactionError();
            }
            return mutex.runExclusive(() => guard.runExclusive(async () => {
                assertOpen();
                await connection.beginTransaction();
                try {
                    const result = await fn(txFacade);
                    await connection.commitTransaction();
                    return result;
                } catch (err) {
                    try {
                        await connection.rollbackTransaction();
                    } catch {
                        // Preserve the original callback/commit error even if rollback also fails.
                    }
                    throw err;
                }
            }));
        },
        close: async (): Promise<void> => {
            if (closed) {
                return;
            }
            assertNoActiveTransaction('close');
            await mutex.runExclusive(async () => {
                if (closed) {
                    return;
                }
                closed = true;
                try {
                    // Removes the connection from both native pool and manager _connectionDict.
                    await sqliteManager.closeConnection(stripDbSuffix(dbName), false);
                } catch {
                    await connection.close();
                }
            });
        }
    };
}

/** Creates the native Capacitor `Platform` implementation. */
export async function createCapacitorPlatform(): Promise<Platform> {
    // Resolve `Directory.Data` base URI once so `toWebviewUri(relPath)` can stay synchronous.
    let dataDirBaseUri = '';
    try {
        const dirUri = await Filesystem.getUri({ path: '.', directory: Directory.Data });
        dataDirBaseUri = normalizeDataDirUri(dirUri.uri);
    } catch {
        dataDirBaseUri = '';
    }

    const keyValueStore: KeyValueStore = {
        getItem: async (key: string): Promise<string | null> => {
            const result = await Preferences.get({ key });
            return result.value ?? null;
        },
        setItem: async (key: string, value: string): Promise<void> => {
            await Preferences.set({ key, value });
        },
        removeItem: async (key: string): Promise<void> => {
            await Preferences.remove({ key });
        }
    };

    const secureStore: SecureStore = {
        getSecret: async (key: string): Promise<string | null> => {
            try {
                const result = await SecureStorage.get({ key });
                return typeof result?.value === 'string' ? result.value : null;
            } catch {
                // Secure-storage plugins commonly reject when a key does not exist; `get` maps that to null.
                // Only `get` swallows rejections — `setSecret`/`removeSecret` never swallow errors.
                return null;
            }
        },
        setSecret: async (key: string, value: string): Promise<void> => {
            await SecureStorage.set({ key, value });
        },
        removeSecret: async (key: string): Promise<void> => {
            await SecureStorage.remove({ key });
        }
    };

    const fileStore: FileStore = {
        writeBinary: async (relPath: string, data: Uint8Array): Promise<void> => {
            const path = normalizeRelPath(relPath);
            await Filesystem.writeFile({
                path,
                data: uint8ArrayToBase64(data),
                directory: Directory.Data,
                recursive: true
            });
        },
        readBinary: async (relPath: string): Promise<Uint8Array> => {
            const path = normalizeRelPath(relPath);
            // Missing file rejects natively and propagates (readBinary contract: throw when missing).
            const result = await Filesystem.readFile({ path, directory: Directory.Data });
            const rawData = result.data;
            if (typeof rawData === 'string') {
                return base64ToUint8Array(rawData);
            }
            return new Uint8Array(await rawData.arrayBuffer());
        },
        deleteFile: async (relPath: string): Promise<void> => {
            const path = normalizeRelPath(relPath);
            try {
                await Filesystem.deleteFile({ path, directory: Directory.Data });
            } catch (err) {
                // Idempotent for missing files only; permission/IO errors still surface.
                if (!isMissingFileError(err)) {
                    throw err;
                }
            }
        },
        exists: async (relPath: string): Promise<boolean> => {
            try {
                const stat = await Filesystem.stat({
                    path: normalizeRelPath(relPath),
                    directory: Directory.Data
                });
                return stat.type !== 'directory';
            } catch {
                return false;
            }
        },
        toWebviewUri: (relPath: string): string => {
            const path = normalizeRelPath(relPath);
            const nativeUri = dataDirBaseUri ? `${dataDirBaseUri}/${path}` : path;
            return Capacitor.convertFileSrc(nativeUri);
        }
    };

    const networkMonitor: NetworkMonitor = {
        isOnlineHint: async (): Promise<boolean> => {
            try {
                const status = await Network.getStatus();
                return status.connected;
            } catch {
                return typeof navigator !== 'undefined' ? navigator.onLine : true;
            }
        },
        onChange: (cb: (online: boolean) => void): (() => void) => {
            const handleOrPromise = Network.addListener('networkStatusChange', (status) => {
                cb(status.connected);
            });
            let removed = false;
            return (): void => {
                if (removed) {
                    return;
                }
                removed = true;
                // `Promise.resolve` also tolerates synchronous handle mocks; removes even if unsubscribed
                // before the plugin's Promise<PluginListenerHandle> settles.
                void Promise.resolve(handleOrPromise)
                    .then((handle) => handle.remove())
                    .catch(() => {
                        // Listener teardown is best-effort; never emit unhandled rejections.
                    });
            };
        }
    };

    const httpTransport: HttpTransport = (url: string, init?: RequestInit): Promise<Response> =>
        globalThis.fetch(url, init);

    return {
        keyValueStore,
        secureStore,
        fileStore,
        networkMonitor,
        httpTransport,
        createSqliteDriver: (dbName: string): Promise<SqliteDriver> => createCapacitorSqliteDriver(dbName),
        writePublicDocumentText: async (fileName: string, content: string): Promise<{ uri: string }> => {
            if (!fileName || typeof fileName !== 'string' || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
                throw new Error('Invalid file name');
            }
            try {
                const result = await Filesystem.writeFile({
                    path: fileName,
                    data: content,
                    directory: Directory.Documents,
                    encoding: 'utf8',
                    recursive: true
                });
                return { uri: result.uri };
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err ?? '');
                throw new Error('写入公共文档目录失败（Android 12 及以下可能缺少存储权限）：' + msg);
            }
        }
    };
}
