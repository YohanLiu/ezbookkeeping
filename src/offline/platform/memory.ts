/**
 * Pure in-memory implementation of `Platform` (A04) for unit tests and non-native local debugging.
 *
 * - `KeyValueStore` and `SecureStore` use two independent `Map`s so values never leak across ports.
 * - `FileStore` keeps a virtual file tree in a `Map` of normalized relative paths and copies
 *   `Uint8Array` bytes on BOTH write and read (external mutation can never corrupt stored data).
 * - `FileStore.toWebviewUri(relPath)` returns `'memory://files/' + normalizeRelPath(relPath)`
 *   (plain normalized relative path appended without percent-encoding).
 * - `createSqliteDriver` is injectable via `opts.createSqliteDriver` so tests can plug in the shared
 *   `node:sqlite` driver (`async () => createTestDriverWithSchema()`) without this production module
 *   importing any test helper or `node:` builtin. Without injection it rejects with an explicit error.
 */

import type { SqliteDriver } from '../db/driver.ts';
import type {
    FileStore,
    HttpTransport,
    KeyValueStore,
    NetworkMonitor,
    Platform,
    SecureStore
} from './ports.ts';

/** Options accepted by `createMemoryPlatform`. */
export interface MemoryPlatformOptions {
    /** Custom HTTP transport; defaults to a lazy call to `globalThis.fetch`. */
    httpTransport?: HttpTransport;
    /** Initial network connectivity hint; defaults to `true`. */
    isOnline?: boolean;
    /** Initial virtual files (copied defensively into the store). */
    initialFiles?: Record<string, Uint8Array>;
    /**
     * SQLite driver factory injected by tests (e.g. wrapping `createTestDriverWithSchema`).
     * Omitting it makes `createSqliteDriver` reject with a clear configuration error.
     */
    createSqliteDriver?: (dbName: string) => Promise<SqliteDriver>;
}

/** `Platform` plus test controls for simulating connectivity changes and inspecting listeners. */
export interface MemoryPlatform extends Platform {
    /**
     * Sets the network online hint. When the value changes, all currently registered
     * `networkMonitor.onChange` listeners are notified synchronously in registration order.
     */
    setOnline(online: boolean): void;
    /** Number of currently registered network listeners (useful for teardown assertions). */
    networkListenerCount(): number;
}

/**
 * Normalizes a relative path: backslashes -> forward slashes, strips leading `/` and `./`,
 * collapses duplicate slashes, resolves `.` and `..` segments (never escapes above root).
 * Throws if the resulting path is empty.
 */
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

/** Creates an isolated in-memory `Platform`. */
export function createMemoryPlatform(opts?: MemoryPlatformOptions): MemoryPlatform {
    const keyValues = new Map<string, string>();
    const secrets = new Map<string, string>();
    const files = new Map<string, Uint8Array>();

    if (opts?.initialFiles) {
        for (const [relPath, data] of Object.entries(opts.initialFiles)) {
            files.set(normalizeRelPath(relPath), new Uint8Array(data));
        }
    }

    const keyValueStore: KeyValueStore = {
        getItem: async (key: string): Promise<string | null> => keyValues.get(key) ?? null,
        setItem: async (key: string, value: string): Promise<void> => {
            keyValues.set(key, value);
        },
        removeItem: async (key: string): Promise<void> => {
            keyValues.delete(key);
        }
    };

    const secureStore: SecureStore = {
        getSecret: async (key: string): Promise<string | null> => secrets.get(key) ?? null,
        setSecret: async (key: string, value: string): Promise<void> => {
            secrets.set(key, value);
        },
        removeSecret: async (key: string): Promise<void> => {
            secrets.delete(key);
        }
    };

    const fileStore: FileStore = {
        writeBinary: async (relPath: string, data: Uint8Array): Promise<void> => {
            // new Uint8Array(view) copies exactly view.byteLength bytes into a fresh plain buffer.
            files.set(normalizeRelPath(relPath), new Uint8Array(data));
        },
        readBinary: async (relPath: string): Promise<Uint8Array> => {
            const path = normalizeRelPath(relPath);
            const stored = files.get(path);
            if (stored === undefined) {
                throw new Error(`File not found: ${path}`);
            }
            return new Uint8Array(stored);
        },
        deleteFile: async (relPath: string): Promise<void> => {
            files.delete(normalizeRelPath(relPath));
        },
        exists: async (relPath: string): Promise<boolean> => {
            try {
                return files.has(normalizeRelPath(relPath));
            } catch {
                return false;
            }
        },
        toWebviewUri: (relPath: string): string => `memory://files/${normalizeRelPath(relPath)}`
    };

    let online = opts?.isOnline ?? true;
    const listeners = new Set<(online: boolean) => void>();

    const networkMonitor: NetworkMonitor = {
        isOnlineHint: async (): Promise<boolean> => online,
        onChange: (cb: (online: boolean) => void): (() => void) => {
            listeners.add(cb);
            let subscribed = true;
            return (): void => {
                if (!subscribed) {
                    return;
                }
                subscribed = false;
                listeners.delete(cb);
            };
        }
    };

    const httpTransport: HttpTransport = opts?.httpTransport ?? (
        (url: string, init?: RequestInit): Promise<Response> => globalThis.fetch(url, init)
    );

    const createSqliteDriver = async (dbName: string): Promise<SqliteDriver> => {
        if (!opts?.createSqliteDriver) {
            throw new Error(
                'sqlite factory not configured on memory platform: pass opts.createSqliteDriver ' +
                '(e.g. async () => createTestDriverWithSchema())'
            );
        }
        return opts.createSqliteDriver(dbName);
    };

    const setOnline = (nextOnline: boolean): void => {
        if (nextOnline === online) {
            return;
        }
        online = nextOnline;
        // Snapshot so a listener unsubscribing itself during notification is safe.
        for (const listener of Array.from(listeners)) {
            listener(online);
        }
    };

    return {
        keyValueStore,
        secureStore,
        fileStore,
        networkMonitor,
        httpTransport,
        createSqliteDriver,
        setOnline,
        networkListenerCount: (): number => listeners.size
    };
}
