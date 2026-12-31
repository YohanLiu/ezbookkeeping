import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver, SqliteTx, SqlValue } from '../../db/driver.ts';
import { parseRowIdentityKey, rowIdentityKey } from '../../protocol/codec.ts';
import type { ChangeEnvelope, ChangeOrigin, ChangeRow, RowData } from '../../protocol/types.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    createIsPendingRefFromMap,
    isPendingRef,
    prefetchOutboxStatuses
} from '../replayRef.ts';
import {
    indexChangeEnvelopeRows,
    planChangesMerge
} from '../mergeChanges.ts';
import type { MergePlan, PlanChangesMergeInput } from '../mergeChanges.ts';

const DEV = 'dev1';

function makeRow(
    table: string,
    recordId: string,
    op: 'upsert' | 'delete' = 'upsert',
    opts: { origin?: ChangeOrigin; replayRef?: string; data?: RowData } = {}
): ChangeRow {
    const row: ChangeRow = { table, recordId, op };
    if (op === 'upsert') {
        row.data = opts.data ?? { id_col: recordId, marker: `v-${recordId}` };
    }
    if (opts.origin !== undefined) {
        row.origin = opts.origin;
    }
    if (opts.replayRef !== undefined) {
        row.replayRef = opts.replayRef;
    }
    return row;
}

function makeCandidate(
    key: string,
    batchSeq: number,
    rows: ChangeRow[]
): { key: string; batchSeq: number; envelope: ChangeEnvelope } {
    return { key, batchSeq, envelope: { v: 1, epoch: 1, batchSeq, rows } };
}

function deferredPointer(replayRef: string, batchKey: string, batchSeq: number) {
    return { replay_ref: replayRef, batch_key: batchKey, batch_seq: batchSeq };
}

function pendingSet(refs: Iterable<string>): (ref: string) => boolean {
    const set = new Set(refs);
    return (ref: string) => set.has(ref);
}

const neverPending = (): boolean => false;

function deferredKeySet(items: Array<{ table: string; recordId: string }>): Set<string> {
    return new Set(items.map((i) => rowIdentityKey(i.table, i.recordId)));
}

function expectPlanInvariants(plan: MergePlan): void {
    const writeKeys = plan.toWriteRows.map((i) => rowIdentityKey(i.table, i.recordId));
    const saveKeys = Array.from(deferredKeySet(plan.toSaveDeferred));

    // No duplicate keys within either output list.
    expect(new Set(writeKeys).size).toBe(writeKeys.length);
    expect(new Set(saveKeys).size).toBe(saveKeys.length);

    // toSaveDeferred ∩ toWriteRows = ∅ and keysToRemoveFromDeferred ∩ toSaveDeferred = ∅.
    const writeKeySet = new Set(writeKeys);
    for (const sk of saveKeys) {
        expect(writeKeySet.has(sk)).toBe(false);
        expect(plan.keysToRemoveFromDeferred).not.toContain(sk);
    }

    // Every written key is removed from deferred_replay and matches finalWinners / winnerSource.
    const removeSet = new Set(plan.keysToRemoveFromDeferred);
    for (const item of plan.toWriteRows) {
        const k = rowIdentityKey(item.table, item.recordId);
        expect(removeSet.has(k)).toBe(true);
        const fw = plan.finalWinners.get(k);
        expect(fw).toBeDefined();
        expect(fw?.source).toBe(item.source);
        expect(fw?.batchSeq).toBe(item.batchSeq);
        expect(plan.winnerSource.get(k)).toBe(item.source);
    }
}

// ---------------------------------------------------------------------------
// ① isPendingRef full matrix + invalid refs + prefetchOutboxStatuses
// ---------------------------------------------------------------------------

const SEQ_BY_STATUS: Record<string, number> = {
    pending: 101,
    pushed: 102,
    failed: 103,
    acked: 104,
    abandoned: 105
};
const MISSING_SEQ = 99999;

interface StatusCase {
    status: string | null;
    normalExpected: boolean;
    holdExpected: boolean;
}

const STATUS_CASES: StatusCase[] = [
    { status: 'pending', normalExpected: true, holdExpected: true },
    { status: 'pushed', normalExpected: true, holdExpected: true },
    { status: 'failed', normalExpected: true, holdExpected: false },
    { status: 'acked', normalExpected: false, holdExpected: false },
    { status: 'abandoned', normalExpected: false, holdExpected: false },
    { status: null, normalExpected: false, holdExpected: false }
];

interface MatrixCase {
    label: string;
    ref: string;
    deviceId: string;
    expected: boolean;
}

function seqForStatus(status: string | null): number {
    if (status === null) {
        return MISSING_SEQ;
    }
    const seq = SEQ_BY_STATUS[status];
    if (seq === undefined) {
        throw new Error(`Unknown test status ${status}`);
    }
    return seq;
}

const MATRIX_CASES: MatrixCase[] = [];
for (const prefix of ['', 'hold:'] as const) {
    for (const dev of ['dev1', 'otherDev']) {
        for (const sc of STATUS_CASES) {
            const ref = `${prefix}${dev}:${seqForStatus(sc.status)}`;
            const base = prefix === 'hold:' ? sc.holdExpected : sc.normalExpected;
            const expected = dev === DEV ? base : false;
            MATRIX_CASES.push({
                label: `${ref} on ${DEV} -> ${String(expected)}`,
                ref,
                deviceId: DEV,
                expected
            });
        }
    }
}

function createCountingTx(target: SqliteDriver | SqliteTx): {
    tx: SqliteTx;
    getQueryCount: () => number;
    sqls: string[];
} {
    let count = 0;
    const sqls: string[] = [];
    return {
        tx: {
            query: async <T>(sql: string, params?: SqlValue[]): Promise<T[]> => {
                count++;
                sqls.push(sql);
                return target.query<T>(sql, params);
            },
            run: async (sql: string, params?: SqlValue[]): Promise<void> => {
                await target.run(sql, params);
            }
        },
        getQueryCount: () => count,
        sqls
    };
}

describe('replayRef: isPendingRef, createIsPendingRefFromMap, prefetchOutboxStatuses', () => {
    let driver: SqliteDriver;
    let fullOutboxMap: Map<number, { status: string }>;

    beforeAll(async () => {
        driver = await createTestDriverWithSchema();
        for (const [status, seq] of Object.entries(SEQ_BY_STATUS)) {
            await driver.run(
                'INSERT INTO "outbox" ("seq", "status", "payload") VALUES (?, ?, ?)',
                [seq, status, '{}']
            );
        }
        fullOutboxMap = await prefetchOutboxStatuses(
            driver,
            Object.values(SEQ_BY_STATUS).concat([MISSING_SEQ])
        );
    });

    afterAll(async () => {
        await driver.close?.();
    });

    it('matrix covers all 2 prefixes × 2 devices × 6 status/missing combinations (24 cases)', () => {
        expect(MATRIX_CASES).toHaveLength(24);
    });

    it.each(MATRIX_CASES)('createIsPendingRefFromMap: $label', (c) => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const isPending = createIsPendingRefFromMap(fullOutboxMap, c.deviceId);
        expect(isPending(c.ref)).toBe(c.expected);
        // Valid-format refs never warn (even when other-device or missing outbox row).
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each(MATRIX_CASES)('async isPendingRef(driver): $label', async (c) => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(await isPendingRef(driver, c.ref, c.deviceId)).toBe(c.expected);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('sync map predicate matches async isPendingRef inside a SqliteTx for all 24 cases', async () => {
        for (const c of MATRIX_CASES) {
            const fromTx = await driver.withTransaction((tx) =>
                isPendingRef(tx, c.ref, c.deviceId)
            );
            expect(fromTx, `tx: ${c.ref}`).toBe(c.expected);
            const syncPred = createIsPendingRefFromMap(fullOutboxMap, DEV);
            expect(syncPred(c.ref), `sync: ${c.ref}`).toBe(c.expected);
        }
    });

    it('hold: prefix returns false for failed outbox status (lets row land after failure)', async () => {
        expect(await isPendingRef(driver, `hold:${DEV}:103`, DEV)).toBe(false);
        expect(createIsPendingRefFromMap(fullOutboxMap, DEV)(`hold:${DEV}:103`)).toBe(false);
        // Whereas normal replay prefix on failed stays pending (true) per anti-deadlock rule.
        expect(await isPendingRef(driver, `${DEV}:103`, DEV)).toBe(true);
    });

    it('abandoned outbox status returns false for BOTH normal and hold prefixes (terminal abandonment)', async () => {
        expect(await isPendingRef(driver, `${DEV}:105`, DEV)).toBe(false);
        expect(await isPendingRef(driver, `hold:${DEV}:105`, DEV)).toBe(false);
        expect(createIsPendingRefFromMap(fullOutboxMap, DEV)(`${DEV}:105`)).toBe(false);
    });

    const INVALID_REFS: Array<{ label: string; value: unknown }> = [
        { label: 'a:b:c', value: 'a:b:c' },
        { label: 'hold:a:b:c', value: 'hold:a:b:c' },
        { label: 'empty string', value: '' },
        { label: 'dev:0', value: 'dev1:0' },
        { label: 'hold:dev:0', value: 'hold:dev1:0' },
        { label: 'negative seq', value: 'dev1:-2' },
        { label: 'non-numeric seq', value: 'dev1:abc' },
        { label: 'leading zero seq', value: 'dev1:01' },
        { label: 'empty dev', value: ':123' },
        { label: 'hold empty dev', value: 'hold::123' },
        { label: 'missing seq', value: 'dev1:' },
        { label: 'extra colon', value: 'dev1:1:2' },
        { label: 'unsafe integer seq', value: 'dev1:99999999999999999999' },
        { label: 'undefined', value: undefined },
        { label: 'null', value: null },
        { label: 'number', value: 123 },
        { label: 'object', value: {} },
        { label: 'array', value: [] },
        { label: 'boolean', value: true }
    ];

    it.each(INVALID_REFS)(
        'invalid ref $label warns and returns false (map version)',
        ({ value }) => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            const pred = createIsPendingRefFromMap(fullOutboxMap, DEV);
            expect(pred(value as string)).toBe(false);
            expect(warnSpy).toHaveBeenCalledTimes(1);
        }
    );

    it.each(INVALID_REFS)(
        'invalid ref $label warns and returns false WITHOUT querying DB (async isPendingRef)',
        async ({ value }) => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            let queryCalls = 0;
            const noDbTx: SqliteTx = {
                query: async <T>(): Promise<T[]> => {
                    queryCalls++;
                    return [];
                },
                run: async (): Promise<void> => undefined
            };
            expect(await isPendingRef(noDbTx, value as string, DEV)).toBe(false);
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(queryCalls).toBe(0);
        }
    );

    it('async isPendingRef returns false for other-device ref WITHOUT querying DB even if seq exists locally', async () => {
        let queryCalls = 0;
        const noDbTx: SqliteTx = {
            query: async <T>(): Promise<T[]> => {
                queryCalls++;
                return [];
            },
            run: async (): Promise<void> => undefined
        };
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        // seq 101 IS pending locally for dev1, but ref belongs to otherDev.
        expect(await isPendingRef(noDbTx, 'otherDev:101', DEV)).toBe(false);
        expect(await isPendingRef(noDbTx, 'hold:otherDev:101', DEV)).toBe(false);
        expect(queryCalls).toBe(0);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('prefetchOutboxStatuses returns empty Map for empty / invalid seq input without querying', async () => {
        const { tx, getQueryCount } = createCountingTx(driver);
        const empty = await prefetchOutboxStatuses(tx, []);
        expect(empty.size).toBe(0);
        expect(getQueryCount()).toBe(0);

        const invalid = await prefetchOutboxStatuses(tx, [Number.NaN, Number.POSITIVE_INFINITY, 1.5]);
        expect(invalid.size).toBe(0);
        expect(getQueryCount()).toBe(0);
    });

    it('prefetchOutboxStatuses runs a single IN query with deduped seqs and numeric Map keys', async () => {
        const { tx, getQueryCount, sqls } = createCountingTx(driver);
        const map = await prefetchOutboxStatuses(tx, [101, 102, 101, 105, MISSING_SEQ]);
        expect(getQueryCount()).toBe(1);
        expect(sqls[0]).toContain('WHERE "seq" IN (?, ?, ?, ?)');
        expect(map.size).toBe(3);
        for (const k of map.keys()) {
            expect(typeof k).toBe('number');
        }
        expect(map.get(101)).toEqual({ status: 'pending' });
        expect(map.get(102)).toEqual({ status: 'pushed' });
        expect(map.get(105)).toEqual({ status: 'abandoned' });
        expect(map.has(MISSING_SEQ)).toBe(false);

        // Works identically through SqliteTx in a transaction and matches Number-key lookup.
        await driver.withTransaction(async (dbTx) => {
            const txMap = await prefetchOutboxStatuses(dbTx, [103]);
            expect(txMap.get(103)).toEqual({ status: 'failed' });
            expect(createIsPendingRefFromMap(txMap, DEV)(`${DEV}:103`)).toBe(true);
        });
    });

    it('prefetchOutboxStatuses normalizes string seq cells from drivers via Number(r.seq)', async () => {
        const stringSeqTx: SqliteTx = {
            query: async <T>(): Promise<T[]> => {
                return [{ seq: '101', status: 'pending' }] as unknown as T[];
            },
            run: async (): Promise<void> => undefined
        };
        const map = await prefetchOutboxStatuses(stringSeqTx, [101]);
        expect(map.has(101)).toBe(true);
        expect(createIsPendingRefFromMap(map, DEV)(`${DEV}:101`)).toBe(true);
        expect(createIsPendingRefFromMap(map, DEV)(`hold:${DEV}:101`)).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// indexChangeEnvelopeRows
// ---------------------------------------------------------------------------

describe('indexChangeEnvelopeRows', () => {
    it('indexes by rowIdentityKey(table, recordId), later row wins, tables separated', () => {
        const firstTx = makeRow('transaction', '123', 'upsert', { data: { v: 1 } });
        const acct = makeRow('account', '123', 'upsert', { data: { name: 'a' } });
        const lastTx = makeRow('transaction', '123', 'upsert', { data: { v: 2 } });
        const delRow = makeRow('transaction', '999', 'delete');
        const env: ChangeEnvelope = {
            v: 1,
            epoch: 1,
            batchSeq: 3,
            rows: [firstTx, acct, lastTx, delRow]
        };
        const indexed = indexChangeEnvelopeRows(env);
        expect(indexed.size).toBe(3);
        expect(indexed.get(rowIdentityKey('transaction', '123'))).toBe(lastTx);
        expect(indexed.get(rowIdentityKey('account', '123'))).toBe(acct);
        expect(indexed.get(rowIdentityKey('transaction', '999'))?.op).toBe('delete');

        const parsed = parseRowIdentityKey(rowIdentityKey('transaction', '123'));
        expect(parsed).toEqual({ table: 'transaction', recordId: '123' });
    });
});

// ---------------------------------------------------------------------------
// ②–⑥ planChangesMerge
// ---------------------------------------------------------------------------

describe('planChangesMerge: skip conditions and deferred merge (②–⑥)', () => {
    it('② condition① skip (replay + hold origins) goes to skipUpserts & toSaveDeferred, not winners/toWriteRows', () => {
        const key1 = 'changes/000000000005-1700000000005.json';
        const rowA = makeRow('transaction', '9001', 'upsert', { origin: 'replay', replayRef: `${DEV}:5` });
        const rowB = makeRow('transaction_tag_index', '7001', 'upsert', { origin: 'hold', replayRef: `hold:${DEV}:6` });
        const rowC = makeRow('account', '100', 'upsert');
        const rowD = makeRow('transaction', '9002', 'delete', { origin: 'replay', replayRef: `${DEV}:7` });

        const plan = planChangesMerge({
            candidates: [makeCandidate(key1, 5, [rowA, rowB, rowC, rowD])],
            existingDeferred: new Map(),
            isPending: pendingSet([`${DEV}:5`, `hold:${DEV}:6`, `${DEV}:7`])
        });

        expect(plan.skipUpserts.size).toBe(3);
        expect(plan.deferredUpdates.size).toBe(0);
        expect(plan.winners.size).toBe(1);
        expect(plan.winners.get(rowIdentityKey('account', '100'))?.op).toBe('upsert');

        expect(plan.toWriteRows).toHaveLength(1);
        expect(plan.toWriteRows[0]).toEqual({
            table: 'account',
            recordId: '100',
            batchSeq: 5,
            source: 'batch',
            batchKey: key1,
            rowFromBatch: rowC
        });

        expect(deferredKeySet(plan.toSaveDeferred)).toEqual(new Set([
            rowIdentityKey('transaction', '9001'),
            rowIdentityKey('transaction_tag_index', '7001'),
            rowIdentityKey('transaction', '9002')
        ]));
        for (const item of plan.toSaveDeferred) {
            expect(item.preserveReplayRefFromExisting).toBe(false);
            expect(item.batchKey).toBe(key1);
            expect(item.batchSeq).toBe(5);
        }
        expect(plan.keysToRemoveFromDeferred).toEqual([rowIdentityKey('account', '100')]);
        expect(plan.requiredDeferredBatchKeys.size).toBe(0);
        expectPlanInvariants(plan);
    });

    it('② non-pending or untagged replayRef rows are NOT skipped by condition①', () => {
        const key1 = 'changes/000000000003-1700000000003.json';
        // outbox seq 50 already acked -> isPending('dev1:50') false -> row lands normally.
        const ackedTagged = makeRow('transaction', '9001', 'upsert', {
            origin: 'replay',
            replayRef: `${DEV}:50`
        });
        const holdFailed = makeRow('transaction', '9002', 'upsert', {
            origin: 'hold',
            replayRef: `hold:${DEV}:51`
        });
        const originWithoutRef = makeRow('transaction', '9003', 'upsert', { origin: 'replay' });

        const plan = planChangesMerge({
            candidates: [makeCandidate(key1, 3, [ackedTagged, holdFailed, originWithoutRef])],
            existingDeferred: new Map(),
            isPending: pendingSet([`${DEV}:999`]) // none of the row refs pending
        });

        expect(plan.skipUpserts.size).toBe(0);
        expect(plan.toSaveDeferred).toHaveLength(0);
        expect(plan.toWriteRows).toHaveLength(3);
        expect(plan.toWriteRows.every((i) => i.source === 'batch' && i.batchKey === key1)).toBe(true);
        expectPlanInvariants(plan);
    });

    it('② condition① skipped across multiple batches points batch_key/batch_seq to latest skipped batch containing row', () => {
        const key2 = 'changes/000000000002-1700000000002.json';
        const key8 = 'changes/000000000008-1700000000008.json';
        const plan = planChangesMerge({
            candidates: [
                makeCandidate(key8, 8, [makeRow('transaction', '1', 'upsert', { origin: 'replay', replayRef: `${DEV}:1` })]),
                makeCandidate(key2, 2, [
                    makeRow('transaction', '1', 'upsert', { origin: 'replay', replayRef: `${DEV}:1` }),
                    makeRow('transaction', '2', 'upsert', { origin: 'replay', replayRef: `${DEV}:2` })
                ])
            ],
            existingDeferred: new Map(),
            isPending: pendingSet([`${DEV}:1`, `${DEV}:2`])
        });

        const row1Entry = plan.toSaveDeferred.find((i) => i.recordId === '1');
        const row2Entry = plan.toSaveDeferred.find((i) => i.recordId === '2');
        expect(plan.toSaveDeferred).toHaveLength(2);
        expect(row1Entry?.batchKey).toBe(key8);
        expect(row1Entry?.batchSeq).toBe(8);
        expect(row2Entry?.batchKey).toBe(key2);
        expect(row2Entry?.batchSeq).toBe(2);
        expect(plan.toWriteRows).toEqual([]);
        expectPlanInvariants(plan);
    });

    it('③ condition② skip preserves original replay_ref and only advances batch_key/batch_seq', () => {
        const oldKey4 = 'changes/000000000004-1700000000004.json';
        const oldKey6 = 'changes/000000000006-1700000000006.json';
        const newKey9 = 'changes/000000000009-1700000000009.json';
        const k1 = rowIdentityKey('transaction', '9001');
        const k2 = rowIdentityKey('transaction_tag_index', '7001');
        const k3 = rowIdentityKey('transaction', '9002');

        const existingDeferred = new Map<string, { replay_ref: string; batch_key: string; batch_seq: number }>([
            [k1, deferredPointer(`${DEV}:10`, oldKey4, 4)],
            [k2, deferredPointer(`hold:${DEV}:11`, oldKey6, 6)],
            [k3, deferredPointer(`${DEV}:12`, oldKey4, 4)] // released (not pending)
        ]);

        // row1: untagged edit while deferred still pending -> cond②.
        // row2: different origin/replayRef tag whose ref is NOT pending -> cond① false, cond② true.
        // row3: deferred replay_ref no longer pending -> neither cond① nor cond② -> lands directly.
        const row1 = makeRow('transaction', '9001', 'upsert', { data: { v: 'w2-edit' } });
        const row2 = makeRow('transaction_tag_index', '7001', 'upsert', {
            origin: 'replay',
            replayRef: `${DEV}:88` // acked -> not pending
        });
        const row3 = makeRow('transaction', '9002', 'upsert');

        const plan = planChangesMerge({
            candidates: [makeCandidate(newKey9, 9, [row1, row2, row3])],
            existingDeferred,
            isPending: pendingSet([`${DEV}:10`, `hold:${DEV}:11`])
        });

        expect(plan.deferredUpdates.size).toBe(2);
        expect(plan.skipUpserts.size).toBe(0);
        expect(plan.deferredUpdates.get(k1)).toEqual({
            table: 'transaction',
            recordId: '9001',
            batchKey: newKey9,
            batchSeq: 9
        });

        expect(deferredKeySet(plan.toSaveDeferred)).toEqual(new Set([k1, k2]));
        const save1 = plan.toSaveDeferred.find((i) => i.recordId === '9001');
        const save2 = plan.toSaveDeferred.find((i) => i.recordId === '7001');
        expect(save1).toEqual({
            table: 'transaction',
            recordId: '9001',
            replayRef: `${DEV}:10`,
            batchKey: newKey9,
            batchSeq: 9,
            preserveReplayRefFromExisting: true
        });
        expect(save2).toEqual({
            table: 'transaction_tag_index',
            recordId: '7001',
            replayRef: `hold:${DEV}:11`,
            batchKey: newKey9,
            batchSeq: 9,
            preserveReplayRefFromExisting: true
        });

        // row3 is directly written (and removed from deferred), NOT saved to deferred.
        expect(plan.toWriteRows.map((i) => rowIdentityKey(i.table, i.recordId))).toEqual([k3]);
        expect(plan.keysToRemoveFromDeferred).toEqual([k3]);
        expect(plan.deferredToApplyKeys).toEqual([k3]);
        expect(plan.deferredToApplyKeys).not.toContain(k1);
        expect(plan.deferredToApplyKeys).not.toContain(k2);
        expectPlanInvariants(plan);
    });

    it('③ row hitting BOTH condition① and ② uses condition① replayRef with preserveReplayRefFromExisting=false', () => {
        const key = 'changes/000000000007-1700000000007.json';
        const k = rowIdentityKey('transaction', '1');
        const plan = planChangesMerge({
            candidates: [
                makeCandidate(key, 7, [
                    makeRow('transaction', '1', 'upsert', { origin: 'replay', replayRef: `${DEV}:20` })
                ])
            ],
            existingDeferred: new Map([[k, deferredPointer(`${DEV}:10`, 'changes/old.json', 3)]]),
            isPending: pendingSet([`${DEV}:10`, `${DEV}:20`])
        });

        expect(plan.toSaveDeferred).toHaveLength(1);
        expect(plan.toSaveDeferred[0]).toEqual({
            table: 'transaction',
            recordId: '1',
            replayRef: `${DEV}:20`,
            batchKey: key,
            batchSeq: 7,
            preserveReplayRefFromExisting: false
        });
        expect(plan.toWriteRows).toHaveLength(0);
        expectPlanInvariants(plan);
    });

    it('④ row in existingDeferred landing directly (unskipped) is in keysToRemoveFromDeferred and NOT toSaveDeferred', () => {
        const oldKey = 'changes/000000000004-1700000000004.json';
        const newKey = 'changes/000000000008-1700000000008.json';
        const k = rowIdentityKey('transaction', '555');
        const existingDeferred = new Map([
            [k, deferredPointer(`${DEV}:4`, oldKey, 4)] // replay_ref NOT pending (released)
        ]);
        const row = makeRow('transaction', '555', 'upsert', { data: { version: 'direct-8' } });

        const plan = planChangesMerge({
            candidates: [makeCandidate(newKey, 8, [row])],
            existingDeferred,
            isPending: neverPending
        });

        expect(plan.toWriteRows).toHaveLength(1);
        expect(plan.toWriteRows[0]?.source).toBe('batch');
        expect(plan.keysToRemoveFromDeferred).toContain(k);
        expect(plan.toSaveDeferred).toEqual([]);
        expect(plan.deferredToApplyKeys).toEqual([k]);
        expectPlanInvariants(plan);
    });

    it('④ row skipped in batch 2 of same round but unskipped in batch 5 lands directly and is NOT in toSaveDeferred', () => {
        const key2 = 'changes/000000000002-1700000000002.json';
        const key5 = 'changes/000000000005-1700000000005.json';
        const k = rowIdentityKey('transaction', '777');
        const r2 = makeRow('transaction', '777', 'upsert', { origin: 'replay', replayRef: `${DEV}:5` });
        const r5 = makeRow('transaction', '777', 'upsert', { data: { version: 'unmarked-5' } });

        const plan = planChangesMerge({
            candidates: [makeCandidate(key2, 2, [r2]), makeCandidate(key5, 5, [r5])],
            existingDeferred: new Map(),
            isPending: pendingSet([`${DEV}:5`])
        });

        // Batch 2 skipped it into skipUpserts, but final winner is batch 5's direct write.
        expect(plan.skipUpserts.has(k)).toBe(true);
        expect(plan.toWriteRows).toHaveLength(1);
        expect(plan.toWriteRows[0]).toEqual({
            table: 'transaction',
            recordId: '777',
            batchSeq: 5,
            source: 'batch',
            batchKey: key5,
            rowFromBatch: r5
        });
        expect(plan.toSaveDeferred).toEqual([]);
        expect(plan.keysToRemoveFromDeferred).toEqual([k]);
        expectPlanInvariants(plan);
    });

    it('④ unskipped delete op participates in merge, writes via toWriteRows, and clears deferred', () => {
        const k = rowIdentityKey('transaction', '888');
        const delRow = makeRow('transaction', '888', 'delete');
        const plan = planChangesMerge({
            candidates: [makeCandidate('changes/000000000006-1700000000006.json', 6, [delRow])],
            existingDeferred: new Map([[k, deferredPointer(`${DEV}:99`, 'changes/old.json', 2)]]),
            isPending: neverPending
        });

        expect(plan.toWriteRows).toHaveLength(1);
        expect(plan.toWriteRows[0]?.rowFromBatch?.op).toBe('delete');
        expect(plan.finalWinners.get(k)?.row?.op).toBe('delete');
        expect(plan.keysToRemoveFromDeferred).toEqual([k]);
        expect(plan.toSaveDeferred).toEqual([]);
        expectPlanInvariants(plan);
    });

    it('⑤ deferred(batch_seq=10) beats new candidate(batchSeq=2) — numeric comparison, not lexicographic "10"<"2"', () => {
        const oldBatchKey = 'changes/000000000010-1700000000000.json';
        const newBatchKey = 'changes/000000000002-1700000000999.json';
        const k = rowIdentityKey('transaction', '1001');
        const newRow = makeRow('transaction', '1001', 'upsert', { data: { version: 'batch-2' } });

        const plan = planChangesMerge({
            candidates: [makeCandidate(newBatchKey, 2, [newRow])],
            existingDeferred: new Map([[k, deferredPointer(`${DEV}:5`, oldBatchKey, 10)]]),
            isPending: pendingSet([]) // `${DEV}:5` is now acked -> deferred is ready to re-apply
        });

        expect(plan.deferredToApplyKeys).toEqual([k]);
        // Intermediate winners DOES contain the batch-2 candidate — A19 must NOT write winners!
        expect(plan.winners.get(k)?.batchSeq).toBe(2);
        expect(plan.winnerSource.get(k)).toBe('deferred');
        expect(plan.finalWinners.get(k)).toEqual({
            source: 'deferred',
            batchSeq: 10,
            table: 'transaction',
            recordId: '1001',
            deferredBatchKey: oldBatchKey
        });

        expect(plan.toWriteRows).toHaveLength(1);
        expect(plan.toWriteRows[0]).toEqual({
            table: 'transaction',
            recordId: '1001',
            batchSeq: 10,
            source: 'deferred',
            batchKey: oldBatchKey
        });
        expect(plan.toWriteRows[0]?.rowFromBatch).toBeUndefined();
        expect(plan.requiredDeferredBatchKeys).toEqual(new Set([oldBatchKey]));
        expect(plan.keysToRemoveFromDeferred).toEqual([k]);
        expect(plan.toSaveDeferred).toEqual([]);
        expectPlanInvariants(plan);
    });

    it('⑤ new candidate(batchSeq=10) beats deferred(batch_seq=2), and old batch_key is not required to fetch', () => {
        const oldBatchKey = 'changes/000000000002-1700000000000.json';
        const newBatchKey = 'changes/000000000010-1700000000999.json';
        const k = rowIdentityKey('transaction', '1001');
        const newRow = makeRow('transaction', '1001', 'upsert', { data: { version: 'batch-10' } });

        const plan = planChangesMerge({
            candidates: [makeCandidate(newBatchKey, 10, [newRow])],
            existingDeferred: new Map([[k, deferredPointer(`${DEV}:5`, oldBatchKey, 2)]]),
            isPending: neverPending
        });

        expect(plan.deferredToApplyKeys).toEqual([k]);
        expect(plan.winnerSource.get(k)).toBe('batch');
        expect(plan.finalWinners.get(k)).toEqual({
            source: 'batch',
            batchSeq: 10,
            table: 'transaction',
            recordId: '1001',
            row: newRow
        });
        expect(plan.toWriteRows).toEqual([
            {
                table: 'transaction',
                recordId: '1001',
                batchSeq: 10,
                source: 'batch',
                batchKey: newBatchKey,
                rowFromBatch: newRow
            }
        ]);
        expect(plan.requiredDeferredBatchKeys.size).toBe(0);
        expect(plan.keysToRemoveFromDeferred).toEqual([k]);
        expect(plan.toSaveDeferred).toEqual([]);
        expectPlanInvariants(plan);
    });

    it('⑤ equal batch_seq (10 vs 10) resolves to new batch source (documented tie-break) and clears deferred', () => {
        const oldBatchKey = 'changes/000000000010-1700000000001.json';
        const newBatchKey = 'changes/000000000010-1700000000002.json';
        const k = rowIdentityKey('transaction', '1001');
        const plan = planChangesMerge({
            candidates: [makeCandidate(newBatchKey, 10, [makeRow('transaction', '1001')])],
            existingDeferred: new Map([[k, deferredPointer(`${DEV}:5`, oldBatchKey, 10)]]),
            isPending: neverPending
        });
        expect(plan.winnerSource.get(k)).toBe('batch');
        expect(plan.toWriteRows[0]?.batchKey).toBe(newBatchKey);
        expect(plan.requiredDeferredBatchKeys.size).toBe(0);
        expect(plan.keysToRemoveFromDeferred).toEqual([k]);
        expect(plan.toSaveDeferred).toEqual([]);
        expectPlanInvariants(plan);
    });

    it('⑤ comparisons never use key string order (adversarial keys on deferred and candidates)', () => {
        const k = rowIdentityKey('transaction', '42');
        const oldBatchKey = 'changes/zzz-last-lexicographically.json'; // lexicographically largest key
        // Candidate has batchSeq 2 but key 'changes/000-first-lexicographically.json' (lexicographically smaller).
        const newBatchKey = 'changes/000-first-lexicographically.json';

        const deferredWins = planChangesMerge({
            candidates: [makeCandidate(newBatchKey, 2, [makeRow('transaction', '42')])],
            existingDeferred: new Map([[k, deferredPointer(`${DEV}:5`, oldBatchKey, 10)]]),
            isPending: neverPending
        });
        expect(deferredWins.toWriteRows[0]?.source).toBe('deferred');
        expect(deferredWins.toWriteRows[0]?.batchKey).toBe(oldBatchKey);
        expect(deferredWins.toWriteRows[0]?.batchSeq).toBe(10);

        const batchWins = planChangesMerge({
            candidates: [makeCandidate(oldBatchKey, 10, [makeRow('transaction', '42')])],
            existingDeferred: new Map([[k, deferredPointer(`${DEV}:5`, newBatchKey, 2)]]),
            isPending: neverPending
        });
        expect(batchWins.toWriteRows[0]?.source).toBe('batch');
        expect(batchWins.toWriteRows[0]?.batchKey).toBe(oldBatchKey);
        expect(batchWins.toWriteRows[0]?.batchSeq).toBe(10);
    });

    it('⑤ deferred re-apply absent from new batches uses old batch_key; still-pending deferred stays untouched', () => {
        const oldKey11 = 'changes/000000000011-1700000000011.json';
        const newKey12 = 'changes/000000000012-1700000000012.json';
        const kD1 = rowIdentityKey('transaction', '11'); // released, absent from new batches
        const kD2 = rowIdentityKey('transaction', '22'); // still pending, absent from new batches
        const kD3 = rowIdentityKey('transaction', '33'); // still pending, appears in new batch untagged

        const existingDeferred = new Map([
            [kD1, deferredPointer(`${DEV}:1`, oldKey11, 11)],
            [kD2, deferredPointer(`${DEV}:2`, oldKey11, 11)],
            [kD3, deferredPointer(`${DEV}:3`, oldKey11, 11)]
        ]);

        const plan = planChangesMerge({
            candidates: [makeCandidate(newKey12, 12, [makeRow('transaction', '33', 'upsert')])],
            existingDeferred,
            isPending: pendingSet([`${DEV}:2`, `${DEV}:3`])
        });

        expect(plan.deferredToApplyKeys).toEqual([kD1]);
        // Only D1 is written (from old historical batch 11).
        expect(plan.toWriteRows).toEqual([
            {
                table: 'transaction',
                recordId: '11',
                batchSeq: 11,
                source: 'deferred',
                batchKey: oldKey11
            }
        ]);
        expect(plan.requiredDeferredBatchKeys).toEqual(new Set([oldKey11]));
        // D3 is skipped by cond② and re-pointed to batch 12 which actually contains it.
        expect(plan.toSaveDeferred).toEqual([
            {
                table: 'transaction',
                recordId: '33',
                replayRef: `${DEV}:3`,
                batchKey: newKey12,
                batchSeq: 12,
                preserveReplayRefFromExisting: true
            }
        ]);
        // D2 is completely untouched (not written, not removed, not in toSaveDeferred).
        expect(plan.keysToRemoveFromDeferred).toEqual([kD1]);
        expectPlanInvariants(plan);
    });

    it('⑥ all rows in new batches skipped -> toWriteRows empty, toSaveDeferred non-empty (cursor still advances)', () => {
        const key4 = 'changes/000000000004-1700000000004.json';
        const key9 = 'changes/000000000009-1700000000009.json';
        const kExisting = rowIdentityKey('transaction', '101');
        const existingDeferred = new Map([
            [kExisting, deferredPointer(`${DEV}:50`, key4, 4)]
        ]);

        const plan = planChangesMerge({
            candidates: [
                makeCandidate(key4, 4, [
                    makeRow('transaction', '101', 'upsert'), // cond② skip (dev1:50 pending)
                    makeRow('transaction', '102', 'upsert', { origin: 'replay', replayRef: `${DEV}:51` }) // cond① skip
                ]),
                makeCandidate(key9, 9, [
                    makeRow('transaction', '101', 'upsert'), // cond② skip again in batch 9
                    makeRow('account', '5', 'upsert', { origin: 'hold', replayRef: `hold:${DEV}:52` }) // cond① hold skip
                ])
            ],
            existingDeferred,
            isPending: pendingSet([`${DEV}:50`, `${DEV}:51`, `hold:${DEV}:52`])
        });

        expect(plan.toWriteRows).toEqual([]);
        expect(plan.finalWinners.size).toBe(0);
        expect(plan.winnerSource.size).toBe(0);
        expect(plan.winners.size).toBe(0);
        expect(plan.keysToRemoveFromDeferred).toEqual([]);
        expect(plan.requiredDeferredBatchKeys.size).toBe(0);
        expect(plan.deferredToApplyKeys).toEqual([]);

        expect(plan.toSaveDeferred).toHaveLength(3);
        expect(deferredKeySet(plan.toSaveDeferred)).toEqual(new Set([
            kExisting,
            rowIdentityKey('transaction', '102'),
            rowIdentityKey('account', '5')
        ]));
        // Row 101 latest skipped batch containing it is batch 9, with original replay_ref preserved.
        const save101 = plan.toSaveDeferred.find((i) => i.recordId === '101');
        expect(save101?.batchKey).toBe(key9);
        expect(save101?.batchSeq).toBe(9);
        expect(save101?.replayRef).toBe(`${DEV}:50`);
        expect(save101?.preserveReplayRefFromExisting).toBe(true);
        expectPlanInvariants(plan);
    });
});

// ---------------------------------------------------------------------------
// Determinism, numeric batch ordering, input immutability, and A19 contract
// ---------------------------------------------------------------------------

describe('planChangesMerge: determinism, ordering and A19 execution contract', () => {
    it('sorts candidates by numeric batchSeq (10 > 2) regardless of key lexicographic order or input order', () => {
        const k = rowIdentityKey('transaction', '1');
        // Deliberately adversarial keys: lexicographic order is k10 < k2 < k9, numeric order is 2 < 9 < 10.
        const c10 = makeCandidate('k10', 10, [makeRow('transaction', '1', 'upsert', { data: { v: 10 } })]);
        const c2 = makeCandidate('k2', 2, [makeRow('transaction', '1', 'upsert', { data: { v: 2 } })]);
        const c9 = makeCandidate('k9', 9, [makeRow('transaction', '1', 'upsert', { data: { v: 9 } })]);

        const orders = [
            [c10, c2, c9],
            [c2, c9, c10],
            [c9, c10, c2],
            [c10, c9, c2]
        ];
        for (const order of orders) {
            const plan = planChangesMerge({
                candidates: order,
                existingDeferred: new Map(),
                isPending: neverPending
            });
            expect(plan.winners.get(k)?.batchSeq).toBe(10);
            expect(plan.toWriteRows).toHaveLength(1);
            expect(plan.toWriteRows[0]?.batchSeq).toBe(10);
            expect(plan.toWriteRows[0]?.batchKey).toBe('k10');
            expect(plan.toWriteRows[0]?.rowFromBatch?.data?.['v']).toBe(10);
        }
    });

    it('produces identical output for shuffled candidate array input (and does not mutate frozen input)', () => {
        const kA = rowIdentityKey('transaction', 'A');
        const kB = rowIdentityKey('transaction', 'B');
        const c5 = makeCandidate('changes/b-5.json', 5, [
            makeRow('transaction', 'A', 'upsert', { origin: 'replay', replayRef: `${DEV}:5` }),
            makeRow('transaction', 'B', 'upsert', { data: { v: 'b5' } })
        ]);
        const c12 = makeCandidate('changes/a-12.json', 12, [
            makeRow('transaction', 'B', 'upsert', { data: { v: 'b12' } })
        ]);
        const frozenCandidates = Object.freeze([
            c12,
            c5
        ]) as unknown as Array<{ key: string; batchSeq: number; envelope: ChangeEnvelope }>;

        const input: PlanChangesMergeInput = {
            candidates: frozenCandidates,
            existingDeferred: new Map([[kA, deferredPointer(`${DEV}:5`, 'changes/old-1.json', 1)]]),
            isPending: pendingSet([`${DEV}:5`])
        };
        const planA = planChangesMerge(input);

        const inputReversed: PlanChangesMergeInput = {
            ...input,
            candidates: [c5, c12]
        };
        const planB = planChangesMerge(inputReversed);

        expect(planA.toWriteRows).toEqual(planB.toWriteRows);
        expect(planA.toSaveDeferred).toEqual(planB.toSaveDeferred);
        expect(planA.keysToRemoveFromDeferred).toEqual(planB.keysToRemoveFromDeferred);
        expect(planA.deferredToApplyKeys).toEqual(planB.deferredToApplyKeys);

        expect(planA.toWriteRows.map((i) => rowIdentityKey(i.table, i.recordId))).toEqual([kB]);
        expect(planA.toWriteRows[0]?.batchSeq).toBe(12);
        expect(planA.toSaveDeferred.map((i) => i.recordId)).toEqual(['A']);
        expectPlanInvariants(planA);
    });

    it('breaks equal-batchSeq candidate ties by key lexicographic order and later duplicate envelope row wins', () => {
        const k = rowIdentityKey('transaction', '1');
        const kOther = rowIdentityKey('transaction', '2');
        const cA = makeCandidate('key-a', 5, [
            makeRow('transaction', '1', 'upsert', { data: { who: 'first-row' } }),
            makeRow('transaction', '1', 'upsert', { data: { who: 'last-row-in-envelope' } }),
            makeRow('transaction', '2', 'upsert', { data: { who: 'from-A' } })
        ]);
        const cB = makeCandidate('key-b', 5, [
            makeRow('transaction', '1', 'upsert', { data: { who: 'from-B' } })
        ]);

        const p1 = planChangesMerge({
            candidates: [cB, cA],
            existingDeferred: new Map(),
            isPending: neverPending
        });
        const p2 = planChangesMerge({
            candidates: [cA, cB],
            existingDeferred: new Map(),
            isPending: neverPending
        });
        expect(p1.toWriteRows).toEqual(p2.toWriteRows);
        expect(p1.toWriteRows.find((i) => i.recordId === '1')?.rowFromBatch?.data?.['who']).toBe('from-B');
        expect(p1.toWriteRows.find((i) => i.recordId === '2')?.rowFromBatch?.data?.['who']).toBe('from-A');

        // Within a single envelope only: last duplicate row wins in both indexChangeEnvelopeRows and winners.
        const pSingle = planChangesMerge({
            candidates: [cA],
            existingDeferred: new Map(),
            isPending: neverPending
        });
        expect(pSingle.winners.get(k)?.row).toBe(cA.envelope.rows[1]);
        expect(pSingle.winners.get(kOther)?.row).toBe(cA.envelope.rows[2]);
        expect(pSingle.toWriteRows.find((i) => i.recordId === '1')?.rowFromBatch).toBe(cA.envelope.rows[1]);
    });

    it('A19 contract: every toWriteRows batchKey envelope contains the row via indexChangeEnvelopeRows + rowIdentityKey, with correct winning version', () => {
        // Historical batch 10 envelope (contains row '1' version 10; row '2' version 10).
        const oldKey10 = 'changes/000000000010-1700000000000.json';
        const histEnv10: ChangeEnvelope = {
            v: 1,
            epoch: 1,
            batchSeq: 10,
            rows: [
                makeRow('transaction', '1', 'upsert', { data: { version: 'hist-10' } }),
                makeRow('transaction', '2', 'upsert', { data: { version: 'hist-10' } })
            ]
        };
        const oldKey8 = 'changes/000000000008-1700000000000.json';
        const histEnv8: ChangeEnvelope = {
            v: 1,
            epoch: 1,
            batchSeq: 8,
            rows: [makeRow('account', '77', 'upsert', { data: { version: 'hist-8' } })]
        };
        // New batch 2 candidate has version 2 for row '1' (must LOSE to hist batch 10 deferred).
        const newKey2 = 'changes/000000000002-1700000000999.json';
        const newCand2 = makeCandidate(newKey2, 2, [
            makeRow('transaction', '1', 'upsert', { data: { version: 'batch-2' } }),
            makeRow('transaction', '3', 'delete')
        ]);

        const plan = planChangesMerge({
            candidates: [newCand2],
            existingDeferred: new Map([
                [rowIdentityKey('transaction', '1'), deferredPointer(`${DEV}:10`, oldKey10, 10)],
                [rowIdentityKey('account', '77'), deferredPointer(`${DEV}:11`, oldKey8, 8)]
            ]),
            isPending: neverPending
        });

        // Simulate A19: candidate cache + GET of requiredDeferredBatchKeys.
        const envelopeByKey = new Map<string, ChangeEnvelope>([[newKey2, newCand2.envelope]]);
        for (const requiredKey of plan.requiredDeferredBatchKeys) {
            expect(envelopeByKey.has(requiredKey)).toBe(false); // historical keys not in candidate cache
            if (requiredKey === oldKey10) {
                envelopeByKey.set(requiredKey, histEnv10);
            } else if (requiredKey === oldKey8) {
                envelopeByKey.set(requiredKey, histEnv8);
            }
        }

        // A19 verification + resolution pass over toWriteRows (NOT winners).
        const resolved: Array<{ item: string; op: string; version: unknown }> = [];
        for (const item of plan.toWriteRows) {
            const envelope = envelopeByKey.get(item.batchKey);
            expect(envelope, `envelope for batchKey ${item.batchKey}`).toBeDefined();
            if (!envelope) {
                throw new Error('missing envelope');
            }
            const rowMap = indexChangeEnvelopeRows(envelope);
            const row = rowMap.get(rowIdentityKey(item.table, item.recordId));
            expect(row, `row ${item.table}/${item.recordId} inside ${item.batchKey}`).toBeDefined();
            if (!row) {
                throw new Error('missing row');
            }
            resolved.push({
                item: `${item.table}/${item.recordId}`,
                op: row.op,
                version: row.data?.['version']
            });
        }

        expect(resolved).toEqual([
            { item: 'account/77', op: 'upsert', version: 'hist-8' },
            { item: 'transaction/1', op: 'upsert', version: 'hist-10' }, // NOT 'batch-2'!
            { item: 'transaction/3', op: 'delete', version: undefined }
        ]);

        // Deferred_replay DELETE list keys parse cleanly and match written keys.
        for (const keyToDelete of plan.keysToRemoveFromDeferred) {
            const parsed = parseRowIdentityKey(keyToDelete);
            expect(parsed).not.toBeNull();
            expect(
                plan.toWriteRows.some(
                    (i) => i.table === parsed?.table && i.recordId === parsed?.recordId
                )
            ).toBe(true);
        }
        expect(plan.toSaveDeferred).toEqual([]);
        expectPlanInvariants(plan);
    });
});
