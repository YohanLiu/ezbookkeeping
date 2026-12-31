/**
 * Shared `node:sqlite` (`DatabaseSync`) implementation of `SqliteDriver` for Vitest (A03).
 *
 * Global test helper — later offline/sync tasks should import from here instead of re-writing
 * inline `node:sqlite` drivers:
 * ```ts
 * import { createNodeSqliteDriver, createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
 *
 * // One line: fresh in-memory DB with all migrations applied (does NOT touch global database.ts state):
 * const driver = await createTestDriverWithSchema();
 *
 * // Explicitly install into db/database.ts registry when testing code that calls getDbReady():
 * await setLocalDatabaseDriver(driver); // runs openAndMigrate again (idempotent) — fine
 * // Or, since createTestDriverWithSchema already migrated it:
 * resetLocalDatabaseForTests(driver);
 * ```
 *
 * Notes:
 * - `StatementSync.setReadBigInts(true)` is enabled per prepared statement so large 64-bit INTEGER
 *   values never throw `ERR_OUT_OF_RANGE`; `query` converts `bigint` cells back to safe JS numbers
 *   or decimal strings (outside ±MAX_SAFE_INTEGER) and BLOB cells to plain `Uint8Array` objects.
 * - `withTransaction` uses `TransactionGuard` (FIFO serialization of concurrent callers, rejects
 *   nested/reentrant calls with `NestedTransactionError`), `BEGIN IMMEDIATE` ... `COMMIT`, and
 *   `ROLLBACK` on error (original error is always rethrown).
 */

import { DatabaseSync } from 'node:sqlite';

import { TransactionGuard } from '../../db/driver.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../../db/driver.ts';
import { openAndMigrate } from '../../db/migrate.ts';

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function toBindParams(params?: SqlValue[]): SqlValue[] {
    if (!params || params.length === 0) {
        return [];
    }
    return params.map((p) => {
        // Defensive conversion in case callers pass raw JS booleans (outside `SqlValue` type).
        if (typeof (p as unknown) === 'boolean') {
            return (p as unknown as boolean) ? 1 : 0;
        }
        return p;
    });
}

function normalizeCell(value: unknown): unknown {
    if (typeof value === 'bigint') {
        if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
            return value.toString();
        }
        return Number(value);
    }
    if (value instanceof Uint8Array) {
        // Copy into a fresh plain Uint8Array (normalizes Buffer / subclass prototypes).
        return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    }
    return value;
}

/** Creates a `SqliteDriver` backed by `node:sqlite` `DatabaseSync` (default in-memory `':memory:'`). */
export function createNodeSqliteDriver(path: string = ':memory:'): SqliteDriver {
    const db = new DatabaseSync(path);
    const guard = new TransactionGuard();
    let closed = false;

    const assertOpen = (): void => {
        if (closed) {
            throw new Error('SqliteDriver is closed');
        }
    };

    const query = async <T>(sql: string, params?: SqlValue[]): Promise<T[]> => {
        assertOpen();
        const stmt = db.prepare(sql);
        stmt.setReadBigInts(true);
        const bound = toBindParams(params);
        const rawRows = stmt.all(...bound);
        const out: Record<string, unknown>[] = [];
        for (const row of rawRows) {
            const plain: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(row)) {
                plain[key] = normalizeCell(value);
            }
            out.push(plain);
        }
        return out as unknown as T[];
    };

    const run = async (sql: string, params?: SqlValue[]): Promise<void> => {
        assertOpen();
        const stmt = db.prepare(sql);
        const bound = toBindParams(params);
        stmt.run(...bound);
    };

    const txFacade: SqliteTx = { query, run };

    return {
        query,
        run,
        exec: async (sql: string): Promise<void> => {
            assertOpen();
            db.exec(sql);
        },
        withTransaction: async <T>(fn: (txArg: SqliteTx) => Promise<T>): Promise<T> => {
            assertOpen();
            return guard.runExclusive(async () => {
                db.exec('BEGIN IMMEDIATE');
                try {
                    const result = await fn(txFacade);
                    db.exec('COMMIT');
                    return result;
                } catch (err) {
                    try {
                        db.exec('ROLLBACK');
                    } catch {
                        // Preserve the original error even if ROLLBACK itself fails.
                    }
                    throw err;
                }
            });
        },
        close: async (): Promise<void> => {
            if (!closed) {
                closed = true;
                db.close();
            }
        }
    };
}

/**
 * Creates a `node:sqlite` driver and runs `openAndMigrate(driver)` before returning it.
 * Does NOT mutate global `db/database.ts` state (`setLocalDatabaseDriver` / `resetLocalDatabaseForTests`
 * remain explicit choices for the caller).
 */
export async function createTestDriverWithSchema(path?: string): Promise<SqliteDriver> {
    const driver = createNodeSqliteDriver(path);
    try {
        await openAndMigrate(driver);
        return driver;
    } catch (err) {
        await driver.close?.();
        throw err;
    }
}

/** Alias of `createTestDriverWithSchema`. */
export const createMigratedTestDriver = createTestDriverWithSchema;
