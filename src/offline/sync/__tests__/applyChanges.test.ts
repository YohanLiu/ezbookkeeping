import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver, SqliteTx, SqlValue } from '../../db/driver.ts';
import { getTableSpec } from '../../db/columns.ts';
import { decodeRawRowToRowData, encodeRowDataToParams, selectRowByIdSql, upsertRowSql } from '../../db/codec.ts';
import { changesKey } from '../../protocol/codec.ts';
import type { ChangeEnvelope, ChangeRow, RowData } from '../../protocol/types.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { pullAndApplyChanges } from '../applyChanges.ts';
import type { ChangesS3 } from '../applyChanges.ts';

const DEV = 'devA';
const OLD_TS = 1700000000000;

function makeRowData(table: string, pkValue: string, overrides: RowData = {}): RowData {
    const spec = getTableSpec(table);
    const out: RowData = {};
    for (const col of spec.columns) {
        if (col.name === spec.pkCol) {
            out[col.name] = pkValue;
        } else if (col.kind === 'id') {
            out[col.name] = '0';
        } else if (col.kind === 'bool') {
            out[col.name] = false;
        } else if (col.kind === 'int') {
            out[col.name] = 0;
        } else {
            out[col.name] = '';
        }
    }
    return Object.assign(out, overrides);
}

function accountRow(accountId: string, name: string, overrides: RowData = {}): RowData {
    return makeRowData('account', accountId, { name, uid: '1', extend: null, ...overrides });
}

function txRow(txId: string, overrides: RowData = {}): RowData {
    return makeRowData('transaction', txId, { uid: '1', account_id: '100', amount: 1234, ...overrides });
}

function categoryRow(categoryId: string, name: string): RowData {
    return makeRowData('transaction_category', categoryId, { name, uid: '1' });
}

function makeEnvelope(batchSeq: number, rows: ChangeRow[], epoch = 1): ChangeEnvelope {
    return { v: 1, epoch, batchSeq, rows };
}

function putEnvelope(s3: FakeChangesS3, seq: number, rows: ChangeRow[], epoch = 1, tsMs = OLD_TS + seq): string {
    const key = changesKey(seq, tsMs);
    s3.objects.set(key, new TextEncoder().encode(JSON.stringify(makeEnvelope(seq, rows, epoch))));
    return key;
}

class FakeChangesS3 implements ChangesS3 {
    readonly objects = new Map<string, Uint8Array>();
    readonly listCalls: Array<{ prefix: string; opts?: { startAfter?: string } }> = [];
    readonly getCalls: Array<{ key: string; tick: number }> = [];
    readonly failGetKeys = new Set<string>();
    readonly nullGetKeys = new Set<string>();
    /** Mutable overrides (e.g. simulate an envelope missing a specific row on later GET). */
    readonly overrideGetBody = new Map<string, Uint8Array | null>();
    /** Logical clock shared with the test so strict timestamp ordering is deterministic. */
    clock: { tick: number };
    inTxDepth = 0;

    constructor(clock: { tick: number }) {
        this.clock = clock;
    }

    async listObjects(prefix: string, opts?: { startAfter?: string }): Promise<{ key: string }[]> {
        this.listCalls.push({ prefix, ...(opts !== undefined ? { opts } : {}) });
        const all = Array.from(this.objects.keys())
            .filter(k => k.startsWith(prefix))
            .filter(k => !opts?.startAfter || k > opts.startAfter)
            .sort();
        return all.map(key => ({ key }));
    }

    async getObject(key: string): Promise<{ body: Uint8Array } | null> {
        const tick = ++this.clock.tick;
        this.getCalls.push({ key, tick });
        if (this.inTxDepth > 0) {
            throw new Error(`NETWORK GET INSIDE TRANSACTION: ${key}`);
        }
        if (this.failGetKeys.has(key)) {
            throw new Error(`simulated network error for ${key}`);
        }
        if (this.overrideGetBody.has(key)) {
            const overridden = this.overrideGetBody.get(key);
            return overridden ? { body: overridden } : null;
        }
        if (this.nullGetKeys.has(key)) {
            return null;
        }
        const body = this.objects.get(key);
        return body ? { body } : null;
    }
}

/** Wraps a real node:sqlite driver to record write-tx boundaries and inject mid-tx failures. */
function wrapDriverWithTxSpy(base: SqliteDriver, clock: { tick: number }) {
    const spyState = {
        txStarts: [] as number[],
        failOnSqlIncludes: null as string | null,
        runCount: 0,
        txRunCountAtFailure: 0
    };
    const driver: SqliteDriver = {
        query: (sql, params) => base.query(sql, params),
        run: (sql, params) => base.run(sql, params),
        exec: (sql) => base.exec(sql),
        close: () => base.close?.() ?? Promise.resolve(),
        withTransaction: async <T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T> => {
            return base.withTransaction(async (realTx) => {
                const startTick = ++clock.tick;
                spyState.txStarts.push(startTick);
                spyState.runCount = 0;
                s3.inTxDepth++;
                const proxiedTx: SqliteTx = {
                    query: (sql, params) => realTx.query(sql, params),
                    run: async (sql: string, params?: SqlValue[]) => {
                        spyState.runCount++;
                        if (spyState.failOnSqlIncludes && sql.includes(spyState.failOnSqlIncludes)) {
                            spyState.txRunCountAtFailure = spyState.runCount;
                            throw new Error(`injected mid-transaction failure on: ${spyState.failOnSqlIncludes}`);
                        }
                        await realTx.run(sql, params);
                    }
                };
                try {
                    return await fn(proxiedTx);
                } finally {
                    s3.inTxDepth--;
                }
            });
        }
    };
    return { driver, spyState };
}

let clock: { tick: number };
let s3: FakeChangesS3;
let baseDriver: SqliteDriver;
let driver: SqliteDriver;
let spyState: ReturnType<typeof wrapDriverWithTxSpy>['spyState'];

beforeEach(async () => {
    clock = { tick: 0 };
    s3 = new FakeChangesS3(clock);
    baseDriver = await createTestDriverWithSchema();
    const wrapped = wrapDriverWithTxSpy(baseDriver, clock);
    driver = wrapped.driver;
    spyState = wrapped.spyState;
});

afterEach(async () => {
    await baseDriver.close?.();
});

async function setSyncState(opts: { bootstrapDone?: number; lastBatchSeq?: number; lastChangesKey?: string | null; epoch?: number; deviceId?: string } = {}): Promise<void> {
    await driver.run(
        'UPDATE "sync_state" SET "bootstrap_done" = ?, "last_batch_seq" = ?, "last_changes_key" = ?, "epoch" = ?, "device_id" = ? WHERE "id" = 1',
        [
            opts.bootstrapDone ?? 1,
            opts.lastBatchSeq ?? 0,
            opts.lastChangesKey === undefined ? null : opts.lastChangesKey,
            opts.epoch ?? 1,
            opts.deviceId ?? DEV
        ]
    );
}

async function seedOutbox(seq: number, status: string): Promise<void> {
    await driver.run('INSERT INTO "outbox" ("seq", "status", "payload") VALUES (?, ?, ?)', [seq, status, '{}']);
}

async function setOutboxStatus(seq: number, status: string): Promise<void> {
    await driver.run('UPDATE "outbox" SET "status" = ? WHERE "seq" = ?', [status, seq]);
}

async function seedMirror(table: string, rowData: RowData): Promise<void> {
    await driver.run(upsertRowSql(table), encodeRowDataToParams(table, rowData));
}

async function getMirrorRow(table: string, pkValue: string): Promise<RowData | null> {
    const rows = await driver.query<Record<string, unknown>>(selectRowByIdSql(table), [pkValue]);
    const first = rows[0];
    return first ? decodeRawRowToRowData(table, first) : null;
}

async function getDeferredRows(): Promise<Array<Record<string, unknown>>> {
    return driver.query<Record<string, unknown>>('SELECT * FROM "deferred_replay" ORDER BY "table_name", "record_id"');
}

async function getSyncStateRow(): Promise<Record<string, unknown>> {
    const rows = await driver.query<Record<string, unknown>>('SELECT * FROM "sync_state" WHERE "id" = 1');
    return rows[0]!;
}

async function expectUnchanged(before: { tx: RowData[]; deferred: Array<Record<string, unknown>>; state: Record<string, unknown> }): Promise<void> {
    const afterTxRaw = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" ORDER BY "transaction_id"');
    const afterTx = afterTxRaw.map(r => decodeRawRowToRowData('transaction', r));
    expect(afterTx).toEqual(before.tx);
    expect(await getDeferredRows()).toEqual(before.deferred);
    expect(await getSyncStateRow()).toEqual(before.state);
}

async function snapshotState(): Promise<{ tx: RowData[]; deferred: Array<Record<string, unknown>>; state: Record<string, unknown> }> {
    const txRaw = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" ORDER BY "transaction_id"');
    return {
        tx: txRaw.map(r => decodeRawRowToRowData('transaction', r)),
        deferred: await getDeferredRows(),
        state: await getSyncStateRow()
    };
}

describe('pullAndApplyChanges (A19)', () => {
    it('returns not_bootstrapped immediately with zero S3 LIST/GET calls when bootstrap_done !== 1', async () => {
        await setSyncState({ bootstrapDone: 0, lastBatchSeq: 4 });
        putEnvelope(s3, 5, [{ table: 'account', recordId: '100', op: 'upsert', data: accountRow('100', 'A') }]);

        const result = await pullAndApplyChanges(driver, s3);

        expect(result.applied).toBe(false);
        expect(result.reason).toBe('not_bootstrapped');
        expect(result.batchSeq).toBe(4);
        expect(s3.listCalls).toHaveLength(0);
        expect(s3.getCalls).toHaveLength(0);
    });

    it('① applies upsert, soft-delete (deleted=1 upsert), physical delete, BLOB round-trip, and advances cursor', async () => {
        await setSyncState({ lastBatchSeq: 2, lastChangesKey: changesKey(2, OLD_TS + 2) });
        await seedMirror('transaction_category', categoryRow('300', 'old category'));
        await seedMirror('transaction', txRow('555', { deleted: false, amount: 500 }));

        const extendText = '配置\n扩展😀\u0000tail';
        const notesContent = '备注中文🎉\n第二行\u0000end';
        const rows: ChangeRow[] = [
            { table: 'account', recordId: '100', op: 'upsert', data: accountRow('100', '新账户A', { extend: extendText, balance: 777 }) },
            { table: 'transaction', recordId: '555', op: 'upsert', data: txRow('555', { deleted: true, amount: 999 }) },
            { table: 'transaction_notes', recordId: '555', op: 'upsert', data: makeRowData('transaction_notes', '555', { content: notesContent, uid: '1' }) },
            { table: 'transaction_category', recordId: '300', op: 'delete' }
        ];
        const key = putEnvelope(s3, 3, rows);

        const result = await pullAndApplyChanges(driver, s3);

        expect(result).toMatchObject({ applied: true, batchSeq: 3, upserted: 3, skipped: 0, deferredApplied: 0 });
        expect(s3.listCalls).toEqual([{ prefix: 'changes/', opts: { startAfter: changesKey(2, OLD_TS + 2) } }]);

        const acc = await getMirrorRow('account', '100');
        expect(acc?.['name']).toBe('新账户A');
        expect(acc?.['extend']).toBe(extendText);
        expect(acc?.['balance']).toBe(777);

        // Soft-deleted upsert lands in mirror with deleted=1 and is excluded by `WHERE deleted = 0`.
        const deletedTx = await getMirrorRow('transaction', '555');
        expect(deletedTx?.['deleted']).toBe(true);
        const visibleRaw = await driver.query<Record<string, unknown>>('SELECT "transaction_id" FROM "transaction" WHERE "deleted" = 0');
        expect(visibleRaw).toHaveLength(0);

        const notes = await getMirrorRow('transaction_notes', '555');
        expect(notes?.['content']).toBe(notesContent);

        // op='delete' physically deletes the row.
        expect(await getMirrorRow('transaction_category', '300')).toBeNull();

        const state = await getSyncStateRow();
        expect(Number(state['last_batch_seq'])).toBe(3);
        expect(state['last_changes_key']).toBe(key);
        expect(state['last_pull_at']).toBeTypeOf('number');
    });

    it('strictly filters 12-digit batchSeq > last_batch_seq and sorts numerically ascending', async () => {
        await setSyncState({ lastBatchSeq: 9, lastChangesKey: null });
        // Malformed keys (non-12-digit seq or bad ts) must be ignored even if LIST returns them.
        s3.objects.set('changes/12-short.json', new TextEncoder().encode('{"v":1}'));
        s3.objects.set('changes/000000000010.json', new TextEncoder().encode('{"v":1}'));
        s3.objects.set('changes/abc-1700000000000.json', new TextEncoder().encode('{"v":1}'));
        // Lower/equal batchSeq with lexicographically larger key (loose LIST simulation via startAfter undefined).
        putEnvelope(s3, 5, [{ table: 'account', recordId: '105', op: 'upsert', data: accountRow('105', 'old5') }]);
        putEnvelope(s3, 9, [{ table: 'account', recordId: '109', op: 'upsert', data: accountRow('109', 'old9') }]);
        // Valid newer batches placed out of order; cursor must end at numeric max (10, not e.g. lexicographic confusion).
        const k10 = putEnvelope(s3, 10, [{ table: 'account', recordId: '110', op: 'upsert', data: accountRow('110', 'ten') }]);
        putEnvelope(s3, 11, [{ table: 'account', recordId: '111', op: 'upsert', data: accountRow('111', 'eleven') }]);
        // Make listObjects return unsorted order by inserting keys in non-sorted Map order:
        // (FakeChangesS3 sorts lexicographically, which for 12-digit keys already equals numeric order.)

        const result = await pullAndApplyChanges(driver, s3);
        expect(result.applied).toBe(true);
        expect(result.batchSeq).toBe(11);
        expect(await getMirrorRow('account', '105')).toBeNull();
        expect(await getMirrorRow('account', '109')).toBeNull();
        expect((await getMirrorRow('account', '110'))?.['name']).toBe('ten');
        expect((await getMirrorRow('account', '111'))?.['name']).toBe('eleven');
        expect((await getSyncStateRow())['last_changes_key']).not.toBe(k10);
        expect((await getSyncStateRow())['last_changes_key']).toBe(changesKey(11, OLD_TS + 11));
    });

    it('② re-applies released deferred rows by GETting historical batch_key outside tx and removes deferred pointer', async () => {
        const histKey = changesKey(5, OLD_TS + 5);
        putEnvelope(s3, 5, [
            { table: 'transaction', recordId: '501', op: 'upsert', data: txRow('501', { amount: 5550, comment: 'hist v1' }), origin: 'replay', replayRef: `${DEV}:77` }
        ]);
        await seedOutbox(77, 'acked');
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['transaction', '501', `${DEV}:77`, histKey, 5]
        );
        await setSyncState({ lastBatchSeq: 7, lastChangesKey: changesKey(7, OLD_TS + 7) });

        // New batch 8 touches an unrelated account.
        const newKey = putEnvelope(s3, 8, [
            { table: 'account', recordId: '108', op: 'upsert', data: accountRow('108', 'batch8') }
        ]);

        const result = await pullAndApplyChanges(driver, s3);

        expect(result).toMatchObject({ applied: true, batchSeq: 8, upserted: 2, deferredApplied: 1, skipped: 0 });
        expect(s3.getCalls.map(c => c.key)).toContain(histKey);
        expect((await getMirrorRow('transaction', '501'))?.['comment']).toBe('hist v1');
        expect(await getMirrorRow('account', '108')).not.toBeNull();
        expect(await getDeferredRows()).toHaveLength(0);
        expect((await getSyncStateRow())['last_changes_key']).toBe(newKey);
        // All GETs strictly precede write transaction start.
        expect(s3.getCalls.every(c => c.tick < spyState.txStarts[0]!)).toBe(true);
    });

    it('③ anti-regression A→B→A: newer batchSeq v2 (10) wins over historical deferred v1 (5), and reverse case fetches historical when deferred is newer', async () => {
        const histKey5 = putEnvelope(s3, 5, [
            { table: 'transaction', recordId: '900', op: 'upsert', data: txRow('900', { comment: 'v1-old' }), origin: 'replay', replayRef: `${DEV}:88` }
        ]);
        await seedOutbox(88, 'acked');
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['transaction', '900', `${DEV}:88`, histKey5, 5]
        );
        await setSyncState({ lastBatchSeq: 9, lastChangesKey: changesKey(9, OLD_TS + 9) });
        putEnvelope(s3, 10, [
            { table: 'transaction', recordId: '900', op: 'upsert', data: txRow('900', { comment: 'v2-new' }) }
        ]);

        const r1 = await pullAndApplyChanges(driver, s3);
        expect(r1.applied).toBe(true);
        expect((await getMirrorRow('transaction', '900'))?.['comment']).toBe('v2-new');
        expect(await getDeferredRows()).toHaveLength(0);
        // Deferred lost to batch 10 so its historical key was not even needed for GET.
        expect(s3.getCalls.some(c => c.key === histKey5)).toBe(false);

        // Second scenario: deferred row's batchSeq (12) beats nothing directly competing for the same identity
        // in new batches, but requires fetching its OLD historical key below `last_changes_key` cursor.
        const histKey12 = putEnvelope(s3, 12, [
            { table: 'transaction', recordId: '901', op: 'upsert', data: txRow('901', { comment: 'deferred-v12' }) }
        ]);
        await setSyncState({ lastBatchSeq: 12, lastChangesKey: histKey12 });
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['transaction', '901', `${DEV}:88`, histKey12, 12]
        );
        putEnvelope(s3, 13, [
            { table: 'transaction', recordId: '902', op: 'upsert', data: txRow('902', { comment: 'batch-v13-other' }) }
        ]);

        const r2 = await pullAndApplyChanges(driver, s3);
        expect(r2.applied).toBe(true);
        expect(r2.deferredApplied).toBe(1);
        expect((await getMirrorRow('transaction', '901'))?.['comment']).toBe('deferred-v12');
        expect(s3.getCalls.some(c => c.key === histKey12)).toBe(true);
        expect(await getDeferredRows()).toHaveLength(0);
    });

    it('④a aborts with incomplete_batch and leaves DB 100% unchanged when historical batch GET returns null (404)', async () => {
        const histKey = changesKey(5, OLD_TS + 5);
        await seedMirror('transaction', txRow('1', { comment: 'existing' }));
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['transaction', '501', `${DEV}:77`, histKey, 5]
        );
        await setSyncState({ lastBatchSeq: 7, lastChangesKey: changesKey(7, OLD_TS + 7) });
        s3.nullGetKeys.add(histKey);
        // New batch 8 contains new work + new skipped rows that must NOT be persisted on abort.
        await seedOutbox(99, 'pending');
        putEnvelope(s3, 8, [
            { table: 'transaction', recordId: '888', op: 'upsert', data: txRow('888') },
            { table: 'account', recordId: '188', op: 'upsert', data: accountRow('188', 'skip'), origin: 'replay', replayRef: `${DEV}:99` }
        ]);
        const before = await snapshotState();
        const onCommitted = vi.fn();

        const result = await pullAndApplyChanges(driver, s3, { onCommitted });

        expect(result).toMatchObject({ applied: false, reason: 'incomplete_batch' });
        expect(onCommitted).not.toHaveBeenCalled();
        expect(spyState.txStarts).toHaveLength(0);
        await expectUnchanged(before);
        expect(await getMirrorRow('transaction_category', '188')).toBeNull();
        expect(await getMirrorRow('account', '188')).toBeNull();
        expect(await getMirrorRow('transaction', '888')).toBeNull();
    });

    it('④b aborts with incomplete_batch and leaves DB 100% unchanged when historical envelope lacks the deferred row', async () => {
        const histKey = changesKey(5, OLD_TS + 5);
        await seedMirror('transaction', txRow('1', { comment: 'existing' }));
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['transaction', '501', `${DEV}:77`, histKey, 5]
        );
        await setSyncState({ lastBatchSeq: 7, lastChangesKey: changesKey(7, OLD_TS + 7) });
        // Envelope exists but contains a DIFFERENT recordId.
        s3.objects.set(histKey, new TextEncoder().encode(JSON.stringify(makeEnvelope(5, [
            { table: 'transaction', recordId: '999', op: 'upsert', data: txRow('999') }
        ]))));
        putEnvelope(s3, 8, [
            { table: 'transaction', recordId: '888', op: 'upsert', data: txRow('888') }
        ]);
        const before = await snapshotState();

        const result = await pullAndApplyChanges(driver, s3);

        expect(result).toMatchObject({ applied: false, reason: 'incomplete_batch' });
        expect(spyState.txStarts).toHaveLength(0);
        await expectUnchanged(before);
        expect(await getMirrorRow('transaction', '888')).toBeNull();
    });

    it('⑤ filters out old-epoch batches and advances cursor ONLY to max valid current-epoch batchSeq and its key', async () => {
        await setSyncState({ lastBatchSeq: 10, lastChangesKey: changesKey(10, OLD_TS + 10), epoch: 2 });
        putEnvelope(s3, 25, [
            { table: 'account', recordId: '125', op: 'upsert', data: accountRow('125', 'old-epoch-25') }
        ], 1); // old epoch = 1, larger batchSeq = 25
        const key22 = putEnvelope(s3, 22, [
            { table: 'account', recordId: '122', op: 'upsert', data: accountRow('122', 'cur-epoch-22') }
        ], 2);

        const result = await pullAndApplyChanges(driver, s3);

        expect(result).toMatchObject({ applied: true, batchSeq: 22 });
        expect(await getMirrorRow('account', '125')).toBeNull();
        expect((await getMirrorRow('account', '122'))?.['name']).toBe('cur-epoch-22');
        const state = await getSyncStateRow();
        expect(Number(state['last_batch_seq'])).toBe(22);
        expect(state['last_changes_key']).toBe(key22);
    });

    it('⑤b when ONLY old-epoch batches exist, returns applied:true with no tx and leaves cursor untouched', async () => {
        await setSyncState({ lastBatchSeq: 10, lastChangesKey: changesKey(10, OLD_TS + 10), epoch: 2 });
        putEnvelope(s3, 30, [
            { table: 'account', recordId: '130', op: 'upsert', data: accountRow('130', 'old') }
        ], 1);
        const before = await getSyncStateRow();

        const result = await pullAndApplyChanges(driver, s3);

        expect(result).toMatchObject({ applied: true, batchSeq: 10, upserted: 0, skipped: 0, deferredApplied: 0 });
        expect(spyState.txStarts).toHaveLength(0);
        expect(await getSyncStateRow()).toEqual(before);
        expect(await getMirrorRow('account', '130')).toBeNull();
    });

    it('⑥ advances cursor past an all-skipped batch, saves 3 deferred pointers, and releases them once outbox acks arrive', async () => {
        await setSyncState({ lastBatchSeq: 4 });
        await seedOutbox(11, 'pending');
        await seedOutbox(12, 'pushed');
        await seedOutbox(13, 'pending');
        const batchKey = putEnvelope(s3, 5, [
            { table: 'transaction', recordId: '11', op: 'upsert', data: txRow('11'), origin: 'replay', replayRef: `${DEV}:11` },
            { table: 'transaction', recordId: '12', op: 'upsert', data: txRow('12'), origin: 'hold', replayRef: `hold:${DEV}:12` },
            { table: 'account', recordId: '13', op: 'upsert', data: accountRow('13', 'acc13'), origin: 'replay', replayRef: `${DEV}:13` }
        ]);

        const r1 = await pullAndApplyChanges(driver, s3);
        expect(r1).toMatchObject({ applied: true, batchSeq: 5, upserted: 0, skipped: 3 });
        expect(await getMirrorRow('transaction', '11')).toBeNull();
        expect(await getMirrorRow('account', '13')).toBeNull();
        const deferred = await getDeferredRows();
        expect(deferred).toHaveLength(3);
        expect(deferred.map(d => d['replay_ref']).sort()).toEqual([`${DEV}:11`, `${DEV}:13`, `hold:${DEV}:12`].sort());
        expect(deferred.every(d => d['batch_key'] === batchKey && Number(d['batch_seq']) === 5)).toBe(true);
        expect(Number((await getSyncStateRow())['last_batch_seq'])).toBe(5);

        // Round 2: no new batches and refs still pending -> early return, cursor unchanged, zero GETs.
        s3.getCalls.length = 0;
        const r2 = await pullAndApplyChanges(driver, s3);
        expect(r2).toMatchObject({ applied: true, batchSeq: 5, upserted: 0, deferredApplied: 0 });
        expect(s3.getCalls).toHaveLength(0);

        // Round 3: outbox statuses resolve (acked / failed) -> deferred release triggers re-fetch & apply WITHOUT new batches.
        await setOutboxStatus(11, 'acked');
        await setOutboxStatus(12, 'failed'); // hold: releases on failed too
        await setOutboxStatus(13, 'acked');
        const r3 = await pullAndApplyChanges(driver, s3);
        expect(r3.applied).toBe(true);
        expect(r3.deferredApplied).toBe(3);
        expect(await getDeferredRows()).toHaveLength(0);
        expect(await getMirrorRow('transaction', '11')).not.toBeNull();
        expect(await getMirrorRow('account', '13')).not.toBeNull();
        // Only deferred re-applied (no valid new batches): cursor stays at 5.
        expect(Number((await getSyncStateRow())['last_batch_seq'])).toBe(5);
        expect(s3.getCalls.some(c => c.key === batchKey)).toBe(true);
    });

    it('⑦ returns fetch_failed with zero writes and untouched cursor/deferred when a candidate GET throws', async () => {
        await setSyncState({ lastBatchSeq: 6, lastChangesKey: changesKey(6, OLD_TS + 6) });
        await seedMirror('transaction', txRow('50', { comment: 'keep' }));
        const goodKey = putEnvelope(s3, 7, [
            { table: 'account', recordId: '170', op: 'upsert', data: accountRow('170', 'seven') }
        ]);
        const badKey = putEnvelope(s3, 8, [
            { table: 'account', recordId: '180', op: 'upsert', data: accountRow('180', 'eight') }
        ]);
        s3.failGetKeys.add(badKey);
        const before = await snapshotState();
        const onCommitted = vi.fn();

        const result = await pullAndApplyChanges(driver, s3, { onCommitted });

        expect(result).toMatchObject({ applied: false, reason: 'fetch_failed' });
        expect(onCommitted).not.toHaveBeenCalled();
        expect(spyState.txStarts).toHaveLength(0);
        expect(s3.getCalls.map(c => c.key)).toContain(goodKey);
        await expectUnchanged(before);
        expect(await getMirrorRow('account', '170')).toBeNull();

        // Retry after network recovers succeeds idempotently.
        s3.failGetKeys.clear();
        const retry = await pullAndApplyChanges(driver, s3);
        expect(retry).toMatchObject({ applied: true, batchSeq: 8 });
        expect(await getMirrorRow('account', '180')).not.toBeNull();
    });

    it('⑧ keeps every s3.getObject strictly before write-tx start and calls onCommitted after commit', async () => {
        const histKey = changesKey(3, OLD_TS + 3);
        putEnvelope(s3, 3, [
            { table: 'transaction', recordId: '33', op: 'upsert', data: txRow('33', { comment: 'deferred-33' }) }
        ]);
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['transaction', '33', `${DEV}:404`, histKey, 3] // no outbox row -> !isPending
        );
        await setSyncState({ lastBatchSeq: 4 });
        putEnvelope(s3, 5, [
            { table: 'account', recordId: '200', op: 'upsert', data: accountRow('200', 'two hundred') }
        ]);

        let committedAtTick = 0;
        let lastGetTickBeforeCommit = 0;
        const onCommitted = vi.fn(() => {
            committedAtTick = ++clock.tick;
        });

        const result = await pullAndApplyChanges(driver, s3, { onCommitted });

        expect(result.applied).toBe(true);
        expect(onCommitted).toHaveBeenCalledTimes(1);
        expect(spyState.txStarts).toHaveLength(1);
        const txStart = spyState.txStarts[0]!;
        expect(s3.getCalls.length).toBeGreaterThanOrEqual(2);
        for (const call of s3.getCalls) {
            expect(call.tick).toBeLessThan(txStart);
        }
        lastGetTickBeforeCommit = Math.max(...s3.getCalls.map(c => c.tick));
        expect(txStart).toBeGreaterThan(lastGetTickBeforeCommit);
        expect(committedAtTick).toBeGreaterThan(txStart);
    });

    it('rolls back mirror writes, deferred changes, and cursor when a mid-transaction write fails (and does NOT call onCommitted)', async () => {
        await setSyncState({ lastBatchSeq: 4, lastChangesKey: changesKey(4, OLD_TS + 4) });
        await seedMirror('transaction', txRow('10', { comment: 'orig-10' }));
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['transaction', '31', `${DEV}:77`, changesKey(2, OLD_TS + 2), 2]
        );
        await seedOutbox(77, 'pending'); // keeps record 31 deferred via condition② if it appears in new batch

        putEnvelope(s3, 5, [
            { table: 'transaction', recordId: '10', op: 'upsert', data: txRow('10', { comment: 'changed-10' }) },
            { table: 'transaction', recordId: '31', op: 'upsert', data: txRow('31') } // condition② -> toSaveDeferred
        ]);
        // Force failure AFTER mirror upsert of row 10 and DURING deferred upsert / cursor update:
        // Instead fail on the UPDATE of sync_state so both mirror & deferred statements execute first.
        spyState.failOnSqlIncludes = 'UPDATE "sync_state"';
        const before = await snapshotState();
        const onCommitted = vi.fn();

        await expect(pullAndApplyChanges(driver, s3, { onCommitted })).rejects.toThrow('injected mid-transaction failure');
        expect(onCommitted).not.toHaveBeenCalled();
        expect(spyState.txRunCountAtFailure).toBeGreaterThan(1);
        await expectUnchanged(before);

        spyState.failOnSqlIncludes = null;
    });

    it('supports startAfter omitted when last_changes_key is null/empty and reuses candidate cache for deferred batch_key', async () => {
        await setSyncState({ lastBatchSeq: 0, lastChangesKey: null });
        // Deferred pointer points to a batch that is ALSO a new candidate this round -> reuse in-memory envelope, no extra GET.
        const sharedKey = changesKey(1, OLD_TS + 1);
        putEnvelope(s3, 1, [
            { table: 'account', recordId: '301', op: 'upsert', data: accountRow('301', 'shared') }
        ]);
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") VALUES (?, ?, ?, ?, ?)',
            ['account', '301', `${DEV}:777`, sharedKey, 1]
        );

        const result = await pullAndApplyChanges(driver, s3);
        expect(result.applied).toBe(true);
        expect(s3.listCalls[0]).toEqual({ prefix: 'changes/' });
        // Envelope fetched ONCE for candidate LIST/GET and reused for deferred lookup (deduplicated GET keys).
        expect(s3.getCalls.filter(c => c.key === sharedKey)).toHaveLength(1);
        expect((await getMirrorRow('account', '301'))?.['name']).toBe('shared');
        expect(await getDeferredRows()).toHaveLength(0);
    });
});
