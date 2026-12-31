/**
 * Minimal local TypeScript declarations for native bridge packages (A04).
 *
 * `@capacitor/*` packages are dependencies of `android-app/package.json`, NOT the root
 * `package.json`. Vite maps these bare module names to `<repo>/android-app/node_modules/...`
 * only for offline (`EBK_OFFLINE=1`) builds, while root `npx vue-tsc --noEmit` resolves them
 * from these ambient module declarations. Signatures use `unknown` / concrete types (no `any`).
 *
 * This file intentionally has no top-level `import` or `export` so every `declare module` below
 * is an ambient module declaration rather than a module augmentation.
 */

declare module '@capacitor/core' {
    export interface PluginListenerHandle {
        remove(): Promise<void>;
    }

    export interface CapacitorInstance {
        convertFileSrc(path: string): string;
        isNativePlatform(): boolean;
        getPlatform(): string;
        isPluginAvailable?(name: string): boolean;
    }

    export const Capacitor: CapacitorInstance;

    export function registerPlugin<T extends object>(
        name: string,
        options?: Record<string, unknown>
    ): T;
}

declare module '@capacitor-community/sqlite' {
    export interface CreateConnectionOptions {
        database: string;
        version?: number;
        encrypted?: boolean;
        mode?: string;
        readonly?: boolean;
    }

    export interface RetrieveConnectionOptions {
        database: string;
        readonly: boolean;
    }

    export interface CloseConnectionOptions {
        database: string;
        readonly: boolean;
    }

    export interface IsConnectionOptions {
        database: string;
        readonly: boolean;
    }

    export interface SQLiteQueryResult {
        values?: Record<string, unknown>[];
    }

    export interface SQLiteRunChanges {
        changes?: number;
        lastId?: number;
    }

    export interface SQLiteRunResult {
        changes?: SQLiteRunChanges;
    }

    // Matches official SQLiteDBConnection wrapper class (constructible via exported class).
    export class SQLiteDBConnection {
        constructor(dbName: string, readonly: boolean, sqlite: unknown);
        open(): Promise<void>;
        close(): Promise<void>;
        query(sql: string, params?: unknown[]): Promise<SQLiteQueryResult>;
        run(sql: string, params?: unknown[], transaction?: boolean): Promise<SQLiteRunResult>;
        execute(sql: string, transaction?: boolean): Promise<SQLiteRunResult>;
        beginTransaction(): Promise<unknown>;
        commitTransaction(): Promise<unknown>;
        rollbackTransaction(): Promise<unknown>;
        isDBOpen(): Promise<{ result?: boolean }>;
        getTables(tableNames?: string[]): Promise<{ values?: unknown[] }>;
    }

    // Official SQLiteConnection manager class. Manages its own JS-side connection dict
    // and returns real SQLiteDBConnection wrapper instances.
    export class SQLiteConnection {
        constructor(sqlite: unknown);
        createConnection(database: string, encrypted: boolean, mode: string, version: number, readonly: boolean): Promise<SQLiteDBConnection>;
        closeConnection(database: string, readonly: boolean): Promise<void>;
        isConnection(database: string, readonly: boolean): Promise<{ result: boolean }>;
        retrieveConnection(database: string, readonly: boolean): Promise<SQLiteDBConnection>;
    }

    // Raw native plugin proxy: createConnection resolves void on native bridge.
    export interface CapacitorSQLitePlugin {
        createConnection(options: CreateConnectionOptions): Promise<void>;
        retrieveConnection(options: RetrieveConnectionOptions): Promise<void>;
        closeConnection(options: CloseConnectionOptions): Promise<void>;
        isConnection(options: IsConnectionOptions): Promise<{ result: boolean }>;
    }

    export const CapacitorSQLite: CapacitorSQLitePlugin;
}

declare module '@capacitor/preferences' {
    export interface PreferencesKeyOptions {
        key: string;
    }

    export interface PreferencesSetOptions {
        key: string;
        value: string;
    }

    export interface PreferencesValue {
        value: string | null;
    }

    export interface PreferencesPlugin {
        get(options: PreferencesKeyOptions): Promise<PreferencesValue>;
        set(options: PreferencesSetOptions): Promise<void>;
        remove(options: PreferencesKeyOptions): Promise<void>;
        clear(): Promise<void>;
        keys(): Promise<{ keys: string[] }>;
    }

    export const Preferences: PreferencesPlugin;
}

declare module '@capacitor/network' {
    export interface NetworkStatus {
        connected: boolean;
        connectionType: string;
    }

    export interface NetworkListenerHandle {
        remove(): Promise<void>;
    }

    export interface NetworkPlugin {
        getStatus(): Promise<NetworkStatus>;
        addListener(
            eventName: 'networkStatusChange',
            listenerFunc: (status: NetworkStatus) => void
        ): Promise<NetworkListenerHandle>;
        removeAllListeners(): Promise<void>;
    }

    export const Network: NetworkPlugin;
}

declare module '@capacitor/app' {
    export interface AppState {
        isActive: boolean;
    }

    export interface AppListenerHandle {
        remove(): Promise<void>;
    }

    export interface AppPlugin {
        addListener(
            eventName: 'appStateChange',
            listenerFunc: (state: AppState) => void
        ): Promise<AppListenerHandle>;
        addListener(
            eventName: 'pause' | 'resume',
            listenerFunc: () => void
        ): Promise<AppListenerHandle>;
        removeAllListeners(): Promise<void>;
        exitApp(): Promise<void>;
    }

    export const App: AppPlugin;
}

declare module '@capacitor/filesystem' {
    export enum Directory {
        Documents = 'DOCUMENTS',
        Data = 'DATA',
        Library = 'LIBRARY',
        Cache = 'CACHE',
        External = 'EXTERNAL',
        ExternalStorage = 'EXTERNAL_STORAGE',
        Temporary = 'TEMPORARY'
    }

    export interface WriteFileOptions {
        path: string;
        data: string | Blob;
        directory?: Directory;
        encoding?: string;
        recursive?: boolean;
    }

    export interface WriteFileResult {
        uri: string;
    }

    export interface ReadFileOptions {
        path: string;
        directory?: Directory;
        encoding?: string;
    }

    export interface ReadFileResult {
        data: string | Blob;
    }

    export interface DeleteFileOptions {
        path: string;
        directory?: Directory;
    }

    export interface StatOptions {
        path: string;
        directory?: Directory;
    }

    export interface StatResult {
        type: string;
        size: number;
        mtime: number;
        uri: string;
        ctime?: number;
    }

    export interface GetUriOptions {
        path: string;
        directory?: Directory;
    }

    export interface GetUriResult {
        uri: string;
    }

    export interface MkdirOptions {
        path: string;
        directory?: Directory;
        recursive?: boolean;
    }

    export interface FilesystemPlugin {
        writeFile(options: WriteFileOptions): Promise<WriteFileResult>;
        readFile(options: ReadFileOptions): Promise<ReadFileResult>;
        deleteFile(options: DeleteFileOptions): Promise<void>;
        stat(options: StatOptions): Promise<StatResult>;
        getUri(options: GetUriOptions): Promise<GetUriResult>;
        mkdir(options: MkdirOptions): Promise<void>;
    }

    export const Filesystem: FilesystemPlugin;
}

declare module '@capacitor-community/secure-storage' {
    export interface SecureStorageKeyOptions {
        key: string;
    }

    export interface SecureStorageSetOptions {
        key: string;
        value: string;
    }

    export interface SecureStorageGetResult {
        value?: string | null;
    }

    export interface SecureStoragePlugin {
        get(options: SecureStorageKeyOptions): Promise<SecureStorageGetResult>;
        set(options: SecureStorageSetOptions): Promise<void>;
        remove(options: SecureStorageKeyOptions): Promise<void>;
        clear?(): Promise<void>;
    }

    export const SecureStorage: SecureStoragePlugin;
}
