/**
 * Local SQLite driver registry and readiness promise (`dbReady`) for the offline database (A03).
 *
 * Module load NEVER initializes any native/platform SQLite driver. `runtime.ts` (or tests) must
 * explicitly call `setLocalDatabaseDriver(driver)` (which runs `openAndMigrate` before resolving)
 * or `resetLocalDatabaseForTests(driver)` (test-only shortcut for an already-migrated driver).
 *
 * Typical usage in routes / sync modules:
 * ```ts
 * import { getDbReady } from './database.ts';
 *
 * const driver = await getDbReady();
 * const rows = await driver.query<MyRow>(sql, params);
 * ```
 */

import type { SqliteDriver } from './driver.ts';
import { openAndMigrate } from './migrate.ts';

let currentDriver: SqliteDriver | null = null;
let readyResolve: (driver: SqliteDriver) => void = () => undefined;
let readySettled = false;

/** Creates a fresh pending promise and rebinds module-level `readyResolve` to resolve THAT promise. */
function newDeferred(): Promise<SqliteDriver> {
    readySettled = false;
    return new Promise<SqliteDriver>((resolve) => {
        readyResolve = (driver: SqliteDriver): void => {
            readySettled = true;
            resolve(driver);
        };
    });
}

let readyPromise: Promise<SqliteDriver> = newDeferred();

/**
 * Returns the current readiness promise:
 * - pending until `setLocalDatabaseDriver` (or `resetLocalDatabaseForTests(d)`) supplies a driver;
 * - already resolved with the current driver once set;
 * - replaced with a NEW pending promise after `resetLocalDatabaseForTests()`.
 */
export function getDbReady(): Promise<SqliteDriver> {
    return readyPromise;
}

/**
 * Returns the current driver synchronously, or `null` before it has been set/reset.
 */
export function getCurrentDriver(): SqliteDriver | null {
    return currentDriver;
}

/**
 * Migrates `d` via `openAndMigrate(d)` first; on success sets it as `currentDriver` and resolves
 * `readyPromise` with `d`. If `readyPromise` was already resolved to an older driver, future
 * `getDbReady()` calls immediately resolve to the new `d`.
 *
 * If migration fails, `setLocalDatabaseDriver` rejects with the migration error and leaves
 * `currentDriver` / `readyPromise` untouched (no broken driver is ever published).
 */
export async function setLocalDatabaseDriver(d: SqliteDriver): Promise<void> {
    await openAndMigrate(d);
    currentDriver = d;
    if (!readySettled) {
        // Resolves the existing (possibly already awaited) `readyPromise` in place.
        readyResolve(d);
    } else {
        readyPromise = Promise.resolve(d);
    }
}

/**
 * Test-only helper to switch or reset the local database registry.
 *
 * - Without arguments: clears `currentDriver` and replaces `readyPromise` with a fresh PENDING
 *   promise. Call `setLocalDatabaseDriver(d)` afterwards to migrate and resolve it.
 * - With `d`: sets `currentDriver = d` and `readyPromise` to an already-resolved promise of `d`
 *   WITHOUT calling `openAndMigrate`. Pass an already-migrated driver (e.g. from
 *   `createTestDriverWithSchema()`); otherwise use `await setLocalDatabaseDriver(d)`.
 */
export function resetLocalDatabaseForTests(d?: SqliteDriver): void {
    readyPromise = newDeferred();
    if (d) {
        currentDriver = d;
        readyResolve(d);
    } else {
        currentDriver = null;
    }
}

// Live ESM alias for callers referencing `dbReady` from §2.3 prose; prefer `getDbReady()`.
export { readyPromise as dbReady };
