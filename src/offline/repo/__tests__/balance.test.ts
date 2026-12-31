import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    computeAllLocalBalances,
    computeAllLocalBalancesMap,
    computeBalanceDrift,
    computeLocalBalance,
    computeLocalBalanceFromRows,
    computeRowDelta,
    localBalanceSql
} from '../balance.ts';
import {
    computeLocalTransactionTime,
    maxLocalTransactionTimeSql,
    nextLocalTransactionTime,
    nextMainAndSecondLegTime
} from '../localTime.ts';

interface AccountFixture {
    accountId: string;
    name?: string;
    currency?: string;
    balance?: number | string;
    deleted?: number;
}

interface TxFixture {
    txId: string;
    accountId: string;
    type: number;
    amount: number | string;
    relatedAmount?: number | string;
    relatedId?: string;
    relatedAccountId?: string;
    time?: number;
    deleted?: number;
}

async function insertAccount(db: SqliteTx, fixture: AccountFixture): Promise<void> {
    await db.run(
        'INSERT INTO "account" ("account_id", "name", "currency", "balance", "deleted") VALUES (?, ?, ?, ?, ?)',
        [
            fixture.accountId,
            fixture.name ?? `Account ${fixture.accountId}`,
            fixture.currency ?? 'USD',
            fixture.balance ?? 0,
            fixture.deleted ?? 0
        ]
    );
}

async function insertTx(db: SqliteTx, fixture: TxFixture): Promise<void> {
    await db.run(
        'INSERT INTO "transaction" ' +
        '("transaction_id", "account_id", "type", "amount", "related_account_amount", ' +
        '"related_id", "related_account_id", "transaction_time", "deleted") ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
            fixture.txId,
            fixture.accountId,
            fixture.type,
            fixture.amount,
            fixture.relatedAmount ?? 0,
            fixture.relatedId ?? '0',
            fixture.relatedAccountId ?? '0',
            fixture.time ?? 1700000000123,
            fixture.deleted ?? 0
        ]
    );
}

let driver: SqliteDriver;

beforeEach(async () => {
    driver = await createTestDriverWithSchema();
});

afterEach(async () => {
    await driver.close?.();
});

describe('computeRowDelta (§7.4 pure formula)', () => {
    it('uses related_account_amount (never amount) for type=1 MODIFY_BALANCE, including negative deltas', () => {
        expect(computeRowDelta(1, 50000, 1234)).toBe(1234n);
        expect(computeRowDelta(1, 50000, 50000)).toBe(50000n);
        expect(computeRowDelta(1, -90000, -2500)).toBe(-2500n);
        expect(computeRowDelta(1, '60000', '1234')).toBe(1234n);
    });

    it('warns and returns 0n for type=1 when related_account_amount is null', () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(computeRowDelta(1, 50000, null)).toBe(0n);
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('adds amount for type=2 (income) and type=5 (transfer second leg), never related_account_amount', () => {
        expect(computeRowDelta(2, 2500, 99999)).toBe(2500n);
        expect(computeRowDelta(5, 900, 1000)).toBe(900n);
        expect(computeRowDelta(5, '900', '1000')).toBe(900n);
    });

    it('subtracts amount for type=3 (expense) and type=4 (transfer main leg)', () => {
        expect(computeRowDelta(3, 800, 55555)).toBe(-800n);
        expect(computeRowDelta(4, 1000, 900)).toBe(-1000n);
    });

    it('warns and returns 0n for unknown types', () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        for (const unknownType of [0, 6, 7, -1, 99]) {
            expect(computeRowDelta(unknownType, 12345, 67890)).toBe(0n);
        }
        expect(warnSpy).toHaveBeenCalledTimes(5);
    });

    it('uses exact BigInt arithmetic beyond Number.MAX_SAFE_INTEGER', () => {
        const big = '9007199254740993'; // 2^53 + 1 (not representable exactly as a JS number)
        expect(computeRowDelta(2, big, null)).toBe(9007199254740993n);
        expect(computeRowDelta(3, big, null)).toBe(-9007199254740993n);
    });
});

describe('computeLocalBalanceFromRows (pure rows Σ helper)', () => {
    it('sums mixed rows into a canonical decimal string and handles empty input / negatives', () => {
        expect(computeLocalBalanceFromRows([])).toBe('0');
        expect(computeLocalBalanceFromRows([
            { type: 4, amount: 1000, related_account_amount: 900 },
            { type: 3, amount: 250, related_account_amount: null }
        ])).toBe('-1250');
        expect(computeLocalBalanceFromRows([
            { type: 1, amount: 50000, related_account_amount: 1234 },
            { type: 1, amount: 10, related_account_amount: -200 }
        ])).toBe('1034');
    });

    it('sums BigInt-safe values without precision loss', () => {
        const result = computeLocalBalanceFromRows([
            { type: 2, amount: '9007199254740993', related_account_amount: null },
            { type: 3, amount: '2', related_account_amount: null }
        ]);
        expect(result).toBe('9007199254740991');
    });
});

describe('computeLocalBalance & localBalanceSql', () => {
    it('exports double-quoted SQL on "transaction" with ? placeholder and executable statement', async () => {
        expect(localBalanceSql).toBe(
            'SELECT "amount", "related_account_amount", "type" FROM "transaction" WHERE "account_id" = ? AND "deleted" = 0'
        );
        expect(localBalanceSql).not.toContain('FROM transaction');
        await expect(driver.query(localBalanceSql, ['1'])).resolves.toEqual([]);
    });

    it('cross-currency USD A / EUR B transfer legs each count only their own account & amount (no double counting)', async () => {
        await insertAccount(driver, { accountId: '101', currency: 'USD' });
        await insertAccount(driver, { accountId: '102', currency: 'EUR' });

        // Main leg (type=4, TRANSFER_OUT): account A, amount 1000 (USD), related_account_amount 900 (EUR).
        await insertTx(driver, {
            txId: '9001',
            accountId: '101',
            type: 4,
            amount: 1000,
            relatedAmount: 900,
            relatedId: '9002',
            relatedAccountId: '102'
        });
        // Second leg (type=5, TRANSFER_IN): account B, amount 900 (EUR), related_account_amount 1000 (USD).
        await insertTx(driver, {
            txId: '9002',
            accountId: '102',
            type: 5,
            amount: 900,
            relatedAmount: 1000,
            relatedId: '9001',
            relatedAccountId: '101'
        });

        expect(await computeLocalBalance(driver, '101')).toBe('-1000');
        expect(await computeLocalBalance(driver, '102')).toBe('900');
        // Balance relative to empty baseline changes A by -1000 and B by +900 only.
        await driver.run('DELETE FROM "transaction" WHERE "transaction_id" = ?', ['9002']);
        expect(await computeLocalBalance(driver, '101')).toBe('-1000');
        expect(await computeLocalBalance(driver, '102')).toBe('0');
        // Orphan main leg referencing account B via related_account_id does NOT credit/debit B.
        expect(await computeLocalBalance(driver, '102')).toBe('0');
    });

    it('non-initial MODIFY_BALANCE (type=1, amount=50000, related=1234) contributes only 1234', async () => {
        await insertAccount(driver, { accountId: '103', currency: 'USD' });
        await insertTx(driver, { txId: '10', accountId: '103', type: 1, amount: 50000, relatedAmount: 1234 });
        expect(await computeLocalBalance(driver, '103')).toBe('1234');

        await insertTx(driver, { txId: '11', accountId: '103', type: 1, amount: -80000, relatedAmount: -300 });
        expect(await computeLocalBalance(driver, '103')).toBe('934');

        // NULL related_account_amount branch (column is NOT NULL in SQLite schema) via pure rows helper:
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(computeLocalBalanceFromRows([
            { type: 1, amount: 50000, related_account_amount: 1234 },
            { type: 1, amount: 77777, related_account_amount: null }
        ])).toBe('1234');
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('excludes soft-deleted rows, includes local unsynced negative transaction_id rows, isolates other accounts', async () => {
        await insertAccount(driver, { accountId: '104' });
        await insertAccount(driver, { accountId: '999' });

        await insertTx(driver, { txId: '1', accountId: '104', type: 2, amount: 5000 });
        await insertTx(driver, { txId: '2', accountId: '104', type: 3, amount: 1200 });
        // Soft-deleted rows must be excluded.
        await insertTx(driver, { txId: '3', accountId: '104', type: 3, amount: 99999, deleted: 1 });
        await insertTx(driver, { txId: '4', accountId: '104', type: 2, amount: 88888, deleted: 1 });
        await insertTx(driver, { txId: '5', accountId: '104', type: 1, amount: 123456, relatedAmount: 777777, deleted: 1 });
        // Local unsynced temporary rows (negative transaction_id, deleted=0) must be included.
        await insertTx(driver, { txId: '-5', accountId: '104', type: 3, amount: 300, relatedAmount: 300 });
        await insertTx(driver, { txId: '-6', accountId: '104', type: 5, amount: 700, relatedAmount: 1000 });
        // Rows on another account (and with related_account_id pointing to '104') never affect '104'.
        await insertTx(driver, {
            txId: '20',
            accountId: '999',
            type: 2,
            amount: 77777,
            relatedAccountId: '104',
            relatedAmount: 55555
        });

        // 5000 - 1200 - 300 + 700 = 4200
        expect(await computeLocalBalance(driver, '104')).toBe('4200');
        expect(await computeLocalBalance(driver, 'nonexistent-account')).toBe('0');
    });

    it('preserves full BigInt precision for integer amounts larger than 2^53', async () => {
        await insertAccount(driver, { accountId: '105' });
        await insertTx(driver, { txId: '30', accountId: '105', type: 2, amount: '9007199254740993' });
        expect(await computeLocalBalance(driver, '105')).toBe('9007199254740993');
    });

    it('warns and ignores unknown DB types while still summing known rows', async () => {
        await insertAccount(driver, { accountId: '106' });
        await insertTx(driver, { txId: '40', accountId: '106', type: 99, amount: 5000 });
        await insertTx(driver, { txId: '41', accountId: '106', type: 2, amount: 200 });
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(await computeLocalBalance(driver, '106')).toBe('200');
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('works with SqliteTx inside withTransaction and reflects uncommitted tx state / rollback', async () => {
        await insertAccount(driver, { accountId: '107' });
        await insertTx(driver, { txId: '50', accountId: '107', type: 2, amount: 1000 });
        expect(await computeLocalBalance(driver, '107')).toBe('1000');

        const inside = await driver.withTransaction(async (tx) => {
            await insertTx(tx, { txId: '-9', accountId: '107', type: 3, amount: 250 });
            const inTx = await computeLocalBalance(tx, '107');
            const outsideViaDriver = await computeLocalBalance(driver, '107');
            return { inTx, outsideViaDriver };
        });
        // Driver queries inside transaction also observe the open connection's uncommitted rows.
        expect(inside.inTx).toBe('750');
        expect(inside.outsideViaDriver).toBe('750');
        expect(await computeLocalBalance(driver, '107')).toBe('750');

        await expect(driver.withTransaction(async (tx) => {
            await insertTx(tx, { txId: '-10', accountId: '107', type: 3, amount: 500 });
            expect(await computeLocalBalance(tx, '107')).toBe('250');
            throw new Error('force rollback');
        })).rejects.toThrow('force rollback');
        expect(await computeLocalBalance(driver, '107')).toBe('750');
    });
});

describe('computeAllLocalBalances & computeAllLocalBalancesMap', () => {
    it('matches per-account computeLocalBalance, includes 0-transaction accounts as "0", skips deleted accounts/rows', async () => {
        await insertAccount(driver, { accountId: '301', currency: 'USD', balance: 888888 });
        await insertAccount(driver, { accountId: '302', currency: 'EUR', balance: -1 });
        await insertAccount(driver, { accountId: '303', currency: 'USD' }); // zero transactions
        await insertAccount(driver, { accountId: '304', currency: 'USD', deleted: 1 }); // deleted account

        await insertTx(driver, { txId: '101', accountId: '301', type: 4, amount: 1000, relatedAmount: 900, relatedId: '102' });
        await insertTx(driver, { txId: '102', accountId: '302', type: 5, amount: 900, relatedAmount: 1000, relatedId: '101' });
        await insertTx(driver, { txId: '103', accountId: '301', type: 2, amount: 500 });
        await insertTx(driver, { txId: '104', accountId: '301', type: 3, amount: 200, deleted: 1 });
        await insertTx(driver, { txId: '-301', accountId: '301', type: 3, amount: 50 }); // temp row: -1000 + 500 - 50 = -550
        await insertTx(driver, { txId: '105', accountId: '304', type: 2, amount: 7777 }); // belongs to deleted account

        const map = await computeAllLocalBalances(driver);
        expect(map).toBeInstanceOf(Map);
        expect(map.size).toBe(3);
        expect(map.get('301')).toBe('-550');
        expect(map.get('302')).toBe('900');
        expect(map.get('303')).toBe('0');
        expect(map.has('304')).toBe(false);

        for (const [id, sum] of map) {
            expect(typeof id).toBe('string');
            expect(await computeLocalBalance(driver, id)).toBe(sum);
        }

        const plain = await computeAllLocalBalancesMap(driver);
        expect(plain).toEqual({ '301': '-550', '302': '900', '303': '0' });
        expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
        expect(plain).toEqual(Object.fromEntries(map));

        // Empty DB (no accounts) returns empty map / empty object.
        await driver.run('DELETE FROM "transaction"');
        await driver.run('DELETE FROM "account"');
        expect((await computeAllLocalBalances(driver)).size).toBe(0);
        expect(await computeAllLocalBalancesMap(driver)).toEqual({});
    });
});

describe('account.balance immutability & computeBalanceDrift', () => {
    it('never uses or rewrites account.balance, and drift only reports non-zero BigInt diff on non-deleted accounts', async () => {
        // A: local Σ -1000 (transfer main leg), server balance 999999 -> drift -1000999
        await insertAccount(driver, { accountId: '201', currency: 'USD', balance: 999999 });
        // B: local Σ 900 (transfer second leg), server balance 900 -> NO drift despite A mismatching
        await insertAccount(driver, { accountId: '202', currency: 'EUR', balance: 900 });
        // C: MODIFY_BALANCE local Σ 1234, server balance 1000 -> drift +234
        await insertAccount(driver, { accountId: '203', currency: 'USD', balance: 1000 });
        // D: 0 tx, server balance 0 -> NO drift
        await insertAccount(driver, { accountId: '204', currency: 'USD', balance: 0 });
        // E: 0 tx, server balance 500 -> drift -500
        await insertAccount(driver, { accountId: '205', currency: 'USD', balance: 500 });
        // F: deleted account with mismatching balance -> excluded (account.deleted = 0 filter)
        await insertAccount(driver, { accountId: '206', currency: 'USD', balance: 7777, deleted: 1 });

        await insertTx(driver, { txId: '2011', accountId: '201', type: 4, amount: 1000, relatedAmount: 900, relatedAccountId: '202' });
        await insertTx(driver, { txId: '2012', accountId: '202', type: 5, amount: 900, relatedAmount: 1000, relatedAccountId: '201' });
        await insertTx(driver, { txId: '2031', accountId: '203', type: 1, amount: 50000, relatedAmount: 1234 });
        await insertTx(driver, { txId: '2061', accountId: '206', type: 2, amount: 10 });

        // computeLocalBalance ignores account.balance = 999999 and uses flow Σ (-1000).
        expect(await computeLocalBalance(driver, '201')).toBe('-1000');
        expect(await computeLocalBalance(driver, '202')).toBe('900');
        expect(await computeLocalBalance(driver, '203')).toBe('1234');
        expect(await computeLocalBalance(driver, '205')).toBe('0');

        const allMap = await computeAllLocalBalances(driver);
        const allObj = await computeAllLocalBalancesMap(driver);
        expect(allMap.get('201')).toBe('-1000');
        expect(allObj['201']).toBe('-1000');
        expect(allObj['205']).toBe('0');

        const drift = await computeBalanceDrift(driver);
        expect(drift).toEqual([
            { accountId: '201', localSum: '-1000', serverBalance: '999999', diff: '-1000999' },
            { accountId: '203', localSum: '1234', serverBalance: '1000', diff: '234' },
            { accountId: '205', localSum: '0', serverBalance: '500', diff: '-500' }
        ]);
        for (const item of drift) {
            expect(BigInt(item.diff)).toBe(BigInt(item.localSum) - BigInt(item.serverBalance));
        }

        // Re-check server balance column in SQLite after all calls: never overwritten by local Σ.
        const stored = await driver.query<{ id: string; balance: string }>(
            'SELECT CAST("account_id" AS TEXT) AS id, CAST("balance" AS TEXT) AS balance FROM "account" ORDER BY "account_id" ASC'
        );
        expect(stored).toEqual([
            { id: '201', balance: '999999' },
            { id: '202', balance: '900' },
            { id: '203', balance: '1000' },
            { id: '204', balance: '0' },
            { id: '205', balance: '500' },
            { id: '206', balance: '7777' }
        ]);
    });

    it('handles negative local Σ, zero diff, and 64-bit server balances beyond 2^53 without false positives', async () => {
        await insertAccount(driver, { accountId: '401', balance: '9007199254740993' }); // > 2^53
        await insertTx(driver, { txId: '4011', accountId: '401', type: 3, amount: '9007199254740993' }); // local Σ = -9007199254740993
        await insertAccount(driver, { accountId: '402', balance: 42 });
        await insertTx(driver, { txId: '4021', accountId: '402', type: 2, amount: 42 });

        expect(await computeBalanceDrift(driver)).toEqual([
            {
                accountId: '401',
                localSum: '-9007199254740993',
                serverBalance: '9007199254740993',
                diff: '-18014398509481986'
            }
        ]);

        // Align server balance exactly -> drift disappears.
        await driver.run('UPDATE "account" SET "balance" = ? WHERE "account_id" = ?', ['-9007199254740993', '401']);
        expect(await computeBalanceDrift(driver)).toEqual([]);
        expect(await computeLocalBalance(driver, '401')).toBe('-9007199254740993');
    });

    it('computeBalanceDrift works with SqliteTx inside a transaction', async () => {
        await insertAccount(driver, { accountId: '410', balance: 100 });
        await insertTx(driver, { txId: '4101', accountId: '410', type: 2, amount: 150 });
        const drift = await driver.withTransaction(async (tx) => computeBalanceDrift(tx));
        expect(drift).toEqual([{ accountId: '410', localSum: '150', serverBalance: '100', diff: '50' }]);
    });
});

describe('localTime.ts — computeLocalTransactionTime & nextLocalTransactionTime', () => {
    it('exports maxLocalTransactionTimeSql with double-quoted identifiers and expected params shape', async () => {
        expect(maxLocalTransactionTimeSql).toContain('COALESCE(MAX("transaction_time"), 0) AS max_t');
        expect(maxLocalTransactionTimeSql).toContain('FROM "transaction"');
        expect(maxLocalTransactionTimeSql).toContain('"deleted" = 0');
        const rows = await driver.query<{ max_t: number }>(maxLocalTransactionTimeSql, [1700000000000, 1700000001000]);
        expect(rows).toEqual([{ max_t: 0 }]);
    });

    it('rejects millisecond timestamps (1700000000000) and other invalid timeSec with RangeError', async () => {
        for (const bad of [1700000000000, 0, -1700000000, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e11, 1e12]) {
            await expect(computeLocalTransactionTime(driver, bad)).rejects.toThrow(RangeError);
            await expect(nextLocalTransactionTime(driver, bad)).rejects.toThrow(RangeError);
            await expect(nextMainAndSecondLegTime(driver, bad)).rejects.toThrow(RangeError);
        }
        await expect(computeLocalTransactionTime(driver, 1700000000, 0.5)).rejects.toThrow(RangeError);
    });

    it('returns values in [s*1000, s*1000+999] at both valid bounds of timeSec', async () => {
        for (const s of [1, 1700000000, 99999999999]) {
            const t = await computeLocalTransactionTime(driver, s);
            expect(t).toBe(s * 1000);
            expect(t).toBeGreaterThanOrEqual(s * 1000);
            expect(t).toBeLessThanOrEqual(s * 1000 + 999);
            expect(Math.floor(t / 1000)).toBe(s);
        }
    });

    it('consecutive same-second calls strictly increase (maxExisting + 1) when rows are inserted', async () => {
        const s = 1700000000;
        await insertTx(driver, { txId: '1000', accountId: '1', type: 2, amount: 10, time: s * 1000 + 100 });

        let prev = s * 1000 + 100;
        for (let i = 0; i < 20; i++) {
            const t = await computeLocalTransactionTime(driver, s);
            expect(t).toBe(prev + 1);
            expect(t).toBeGreaterThan(prev);
            expect(Math.floor(t / 1000)).toBe(s);
            await insertTx(driver, { txId: String(2000 + i), accountId: '1', type: 2, amount: 10, time: t });
            prev = t;
        }
    });

    it('consecutive calls inside a transaction are strictly increasing and never cross the second', async () => {
        const s = 1700000123;
        await driver.withTransaction(async (tx) => {
            const times: number[] = [];
            for (let i = 0; i < 5; i++) {
                const t = await computeLocalTransactionTime(tx, s);
                times.push(t);
                await tx.run(
                    'INSERT INTO "transaction" ("transaction_id", "transaction_time") VALUES (?, ?)',
                    [String(-100 - i), t]
                );
            }
            expect(times).toEqual([s * 1000, s * 1000 + 1, s * 1000 + 2, s * 1000 + 3, s * 1000 + 4]);
        });
    });

    it('ignores rows in adjacent seconds and (per SQL deleted=0 filter) soft-deleted rows in window', async () => {
        const s = 1700000005;
        await insertTx(driver, { txId: '3001', accountId: '1', type: 2, amount: 1, time: s * 1000 - 1 }); // prev second +999
        await insertTx(driver, { txId: '3002', accountId: '1', type: 2, amount: 1, time: (s + 1) * 1000 }); // next second +0
        await insertTx(driver, { txId: '3003', accountId: '1', type: 2, amount: 1, time: s * 1000 + 500, deleted: 1 }); // soft-deleted
        await insertTx(driver, { txId: '3004', accountId: '1', type: 2, amount: 1, time: s * 1000 + 7 });

        expect(await computeLocalTransactionTime(driver, s)).toBe(s * 1000 + 8);
    });

    it('caps single-leg sequence at 998 and deterministically falls back to s*1000 when window full', async () => {
        const s = 1700000009;
        await insertTx(driver, { txId: '4001', accountId: '1', type: 2, amount: 1, time: s * 1000 + 997 });
        // maxExisting = +997 -> candidate +998 (last allowed single-leg slot)
        expect(await computeLocalTransactionTime(driver, s)).toBe(s * 1000 + 998);

        await insertTx(driver, { txId: '4002', accountId: '1', type: 2, amount: 1, time: s * 1000 + 998 });
        // maxExisting = +998 -> fallback s*1000
        const fallback = await computeLocalTransactionTime(driver, s);
        expect(fallback).toBe(s * 1000);
        expect(fallback).toBeGreaterThanOrEqual(s * 1000);
        expect(fallback).toBeLessThanOrEqual(s * 1000 + 999);

        await insertTx(driver, { txId: '4003', accountId: '1', type: 2, amount: 1, time: s * 1000 + 999 });
        // maxExisting = +999 -> still fallback s*1000 (never crosses into next second)
        const stillInWindow = await computeLocalTransactionTime(driver, s);
        expect(stillInWindow).toBe(s * 1000);
        expect(Math.floor(stillInWindow / 1000)).toBe(s);
    });

    it('applies isTransferSecondLegOffset bounded to the second window', async () => {
        const s = 1700000015;
        expect(await computeLocalTransactionTime(driver, s, 1)).toBe(s * 1000 + 1);
        expect(await computeLocalTransactionTime(driver, s, 50)).toBe(s * 1000 + 50);

        await insertTx(driver, { txId: '5001', accountId: '1', type: 2, amount: 1, time: s * 1000 + 990 });
        expect(await computeLocalTransactionTime(driver, s, 2)).toBe(s * 1000 + 993);
        const clampedHigh = await computeLocalTransactionTime(driver, s, 50);
        expect(clampedHigh).toBe(s * 1000 + 999);
        expect(clampedHigh).toBeLessThanOrEqual(s * 1000 + 999);

        const clampedLow = await computeLocalTransactionTime(driver, s, -2000);
        expect(clampedLow).toBe(s * 1000);
    });

    it('nextLocalTransactionTime is an alias with identical results', async () => {
        expect(nextLocalTransactionTime).toBe(computeLocalTransactionTime);
        const s = 1700000020;
        await insertTx(driver, { txId: '6001', accountId: '1', type: 2, amount: 1, time: s * 1000 + 42 });
        expect(await nextLocalTransactionTime(driver, s)).toBe(await computeLocalTransactionTime(driver, s));
        expect(await nextLocalTransactionTime(driver, s, 3)).toBe(s * 1000 + 46);
    });
});

describe('localTime.ts — nextMainAndSecondLegTime', () => {
    it('returns main/second leg diff == 1, both inside [s*1000, s*1000+999], on empty and populated seconds', async () => {
        const s = 1700000030;
        const first = await nextMainAndSecondLegTime(driver, s);
        expect(first).toEqual({ mainTime: s * 1000, secondLegTime: s * 1000 + 1 });

        // Repeated transfer creation in same second (inserting both legs each round).
        let prevSecond = -1;
        for (let i = 0; i < 8; i++) {
            const pair = await nextMainAndSecondLegTime(driver, s);
            expect(pair.secondLegTime - pair.mainTime).toBe(1);
            expect(pair.mainTime).toBeGreaterThanOrEqual(s * 1000);
            expect(pair.secondLegTime).toBeLessThanOrEqual(s * 1000 + 999);
            expect(Math.floor(pair.mainTime / 1000)).toBe(s);
            expect(Math.floor(pair.secondLegTime / 1000)).toBe(s);
            expect(pair.mainTime).toBeGreaterThan(prevSecond); // strictly increasing non-overlapping pairs

            await insertTx(driver, {
                txId: String(-7000 - i * 2),
                accountId: '1',
                type: 4,
                amount: 100,
                time: pair.mainTime
            });
            await insertTx(driver, {
                txId: String(-7001 - i * 2),
                accountId: '2',
                type: 5,
                amount: 100,
                time: pair.secondLegTime
            });
            prevSecond = pair.secondLegTime;
        }
    });

    it('handles top boundary k=998 -> second leg +999 in same second, and fallback when +998 occupied', async () => {
        const s = 1700000040;
        await insertTx(driver, { txId: '8001', accountId: '1', type: 2, amount: 1, time: s * 1000 + 997 });

        const nearTop = await nextMainAndSecondLegTime(driver, s);
        expect(nearTop).toEqual({ mainTime: s * 1000 + 998, secondLegTime: s * 1000 + 999 });
        expect(nearTop.secondLegTime - nearTop.mainTime).toBe(1);
        expect(Math.floor(nearTop.secondLegTime / 1000)).toBe(s);

        await insertTx(driver, { txId: '8002', accountId: '1', type: 2, amount: 1, time: s * 1000 + 998 });
        const fallback = await nextMainAndSecondLegTime(driver, s);
        expect(fallback).toEqual({ mainTime: s * 1000, secondLegTime: s * 1000 + 1 });
        expect(fallback.secondLegTime - fallback.mainTime).toBe(1);
        expect(Math.floor(fallback.mainTime / 1000)).toBe(s);
        expect(Math.floor(fallback.secondLegTime / 1000)).toBe(s);
    });
});

describe('module hygiene guards', () => {
    it('repo modules never import @capacitor and balance.ts never writes account.balance', () => {
        const balancePath = fileURLToPath(new URL('../balance.ts', import.meta.url));
        const localTimePath = fileURLToPath(new URL('../localTime.ts', import.meta.url));
        const balanceSrc = readFileSync(balancePath, 'utf8');
        const localTimeSrc = readFileSync(localTimePath, 'utf8');

        for (const src of [balanceSrc, localTimeSrc]) {
            expect(src).not.toContain("from '@capacitor");
            expect(src).not.toContain('from "@capacitor');
            expect(src).not.toContain("import('@capacitor");
        }

        // Only SELECT queries exist in balance.ts (no INSERT/UPDATE/DELETE/REPLACE statements at all).
        expect(/\b(UPDATE|INSERT|DELETE|REPLACE)\b/.test(balanceSrc)).toBe(false);
    });
});
