/**
 * Platform-independent SQLite driver contract for the offline local database.
 *
 * Exported symbols:
 * - `SqlValue` (`string | number | Uint8Array | null`)
 * - `SqliteTx` (`query` / `run` bound to an open transaction connection)
 * - `SqliteDriver` (extends `SqliteTx`, adds `exec`, `withTransaction`, optional `close`)
 * - `Mutex` (Promise-chain FIFO serial executor with `runExclusive`)
 * - `NestedTransactionError` (error thrown for nested `withTransaction` / guard calls)
 * - `TransactionGuard` (reusable mutex + in-transaction flag helper for drivers)
 *
 * Column binding rules (§2.2):
 * - `kind === 'id'` columns are bound as decimal strings (`string`) into INTEGER columns;
 *   never convert IDs to JS `Number` (>2^53 precision loss).
 * - `kind === 'bool'` columns are bound as `1` / `0`.
 * - `kind === 'blobText'` columns are bound as UTF-8 `Uint8Array` bytes.
 */

export type SqlValue = string | number | Uint8Array | null;

export interface SqliteTx {
    query<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
    run(sql: string, params?: SqlValue[]): Promise<void>;
}

export interface SqliteDriver extends SqliteTx {
    exec(sql: string): Promise<void>;
    withTransaction<T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T>;
    close?(): Promise<void>;
}

/**
 * Generic Promise-chain serial executor (FIFO).
 *
 * A rejected callback never poisons the chain: subsequent callbacks still run,
 * while each caller receives its own original result or rejection.
 */
export class Mutex {
    private tail: Promise<void> = Promise.resolve();

    public runExclusive<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.tail.then(() => fn());
        this.tail = next.then(() => undefined, () => undefined);
        return next;
    }
}

export class NestedTransactionError extends Error {
    public constructor(message = 'Nested withTransaction is not allowed: a transaction is already active on this connection') {
        super(message);
        this.name = 'NestedTransactionError';
    }
}

/**
 * Reusable helper for `SqliteDriver.withTransaction` implementations.
 *
 * Usage in a driver:
 * ```ts
 * private readonly txGuard = new TransactionGuard();
 *
 * public withTransaction<T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T> {
 *     return this.txGuard.runExclusive(async () => {
 *         await this.run('BEGIN IMMEDIATE');
 *         try {
 *             const result = await fn(this.txFacade);
 *             await this.run('COMMIT');
 *             return result;
 *         } catch (err) {
 *             await this.run('ROLLBACK');
 *             throw err;
 *         }
 *     });
 * }
 * ```
 *
 * Semantics:
 * - Callers entering while no transaction body is executing (e.g. 20 concurrent
 *   `withTransaction(...)` calls issued synchronously in a loop) pass the flag check
 *   and are queued FIFO on the internal `Mutex` (serialized, never rejected).
 * - Reentrant calls made from inside an already-running transaction body see the
 *   in-transaction flag set and immediately receive a rejected `NestedTransactionError`
 *   before touching the mutex queue (so nested calls never deadlock on the mutex).
 */
export class TransactionGuard {
    private readonly mutex = new Mutex();
    private active = false;

    public isInTransaction(): boolean {
        return this.active;
    }

    public runExclusive<T>(fn: () => Promise<T>): Promise<T> {
        if (this.active) {
            return Promise.reject(new NestedTransactionError());
        }

        return this.mutex.runExclusive(async () => {
            this.active = true;
            try {
                return await fn();
            } finally {
                this.active = false;
            }
        });
    }
}
