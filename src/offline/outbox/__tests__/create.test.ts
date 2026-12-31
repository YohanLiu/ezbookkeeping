import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransactionType } from '../../../core/transaction.ts';
import type { TransactionCreateRequest } from '../../../models/transaction.ts';
import { decodeRawRowToRowData, encodeRowDataToParams, selectAllRowsSql, upsertRowSql } from '../../db/codec.ts';
import { getTableSpec } from '../../db/columns.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { canonicalJson, sha256HexSync } from '../../protocol/codec.ts';
import type { OfflinePictureLocalItem, RowData } from '../../protocol/types.ts';
import { computeLocalBalance } from '../../repo/balance.ts';
import type { BucketListGetS3 } from '../../sync/seqRecovery.ts';
import { recoverMaxIssuedSeq } from '../../sync/seqRecovery.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { generateUuid, nextNegativeId, nextNegativeIds, nextNegativeIdsFromBase } from '../ids.ts';
import {
    buildLocalMainRow,
    buildLocalNoteRow,
    buildLocalNotesRow,
    buildLocalTagIndexRow,
    buildLocalTagIndexRows,
    buildLocalTransferSecondRow
} from '../rows.ts';
import { createLocalTransaction, createLocalTransactionInTx, validateLocalCreateInput } from '../create.ts';

const UID = '1001';
const ACCT_SOURCE = '101';
const ACCT_DEST = '102';
const ACCT_DELETED = '103';
const CAT_NORMAL = '201';
const CAT_SECOND = '202';
const CAT_DELETED = '203';
const TAG_1 = '301';
const TAG_2 = '302';
const TAG_3 = '303';
const TAG_DELETED = '304';
const TIME_SEC = 1700000000;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NEG_DECIMAL_RE = /^-\d+$/;

function fullRow(table: string, overrides: RowData = {}): RowData {
    const spec = getTableSpec(table);
    const row: RowData = {};
    for (const col of spec.columns) {
        switch (col.kind) {
            case 'id':
                row[col.name] = '0';
                break;
            case 'int':
                row[col.name] = 0;
                break;
            case 'bool':
                row[col.name] = false;
                break;
            case 'text':
                row[col.name] = col.notNull || col.pk ? '' : null;
                break;
            case 'blobText':
                row[col.name] = col.notNull || col.pk ? '' : null;
                break;
        }
    }
    return { ...row, ...overrides };
}

async function insertFixture(qr: SqliteTx | SqliteDriver, table: string, overrides: RowData): Promise<void> {
    await qr.run(upsertRowSql(table), encodeRowDataToParams(table, fullRow(table, overrides)));
}

async function seedFixtures(driver: SqliteDriver): Promise<void> {
    await insertFixture(driver, 'user', { uid: UID, username: 'alice', email: 'alice@example.com' });
    await insertFixture(driver, 'account', {
        account_id: ACCT_SOURCE,
        uid: UID,
        name: 'Wallet USD',
        currency: 'USD',
        deleted: false
    });
    await insertFixture(driver, 'account', {
        account_id: ACCT_DEST,
        uid: UID,
        name: 'Bank EUR',
        currency: 'EUR',
        deleted: false
    });
    await insertFixture(driver, 'account', {
        account_id: ACCT_DELETED,
        uid: UID,
        name: 'Closed account',
        currency: 'USD',
        deleted: true
    });

    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_NORMAL,
        uid: UID,
        name: 'Food',
        type: 3,
        deleted: false
    });
    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_SECOND,
        uid: UID,
        name: 'Transfer category',
        type: 4,
        deleted: false
    });
    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_DELETED,
        uid: UID,
        name: 'Removed category',
        type: 3,
        deleted: true
    });

    for (const tagId of [TAG_1, TAG_2, TAG_3]) {
        await insertFixture(driver, 'transaction_tag', {
            tag_id: tagId,
            uid: UID,
            name: `Tag ${tagId}`,
            deleted: false
        });
    }
    await insertFixture(driver, 'transaction_tag', {
        tag_id: TAG_DELETED,
        uid: UID,
        name: 'Deleted tag',
        deleted: true
    });
}

function makePayload(overrides: Record<string, unknown> = {}): TransactionCreateRequest {
    return {
        type: TransactionType.Expense,
        categoryId: CAT_NORMAL,
        time: TIME_SEC,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: 12345,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: ['777', '778'], // non-empty on input to prove outbox forces []
        comment: 'lunch comment',
        notes: 'notes body 中文 🍜',
        clientSessionId: 'fixed-client-session-1',
        ...overrides
    } as unknown as TransactionCreateRequest;
}

async function selectMirrorRows(qr: SqliteTx | SqliteDriver, table: string): Promise<RowData[]> {
    const raw = await qr.query<Record<string, unknown>>(selectAllRowsSql(table));
    return raw.map(r => decodeRawRowToRowData(table, r));
}

function byId(rows: readonly RowData[], pkCol: string, id: string | null): RowData {
    const found = rows.find(r => r[pkCol] === id);
    if (!found) {
        throw new Error(`Expected row with ${pkCol}=${String(id)} not found`);
    }
    return found;
}

async function readOutboxRows(qr: SqliteTx | SqliteDriver): Promise<Record<string, unknown>[]> {
    return qr.query<Record<string, unknown>>('SELECT * FROM "outbox" ORDER BY "seq" ASC');
}

async function readMaxIssuedSeq(qr: SqliteTx | SqliteDriver): Promise<number> {
    const rows = await qr.query<Record<string, unknown>>('SELECT "max_issued_seq" FROM "sync_state" WHERE "id" = 1');
    return Number(rows[0]?.['max_issued_seq']);
}

async function readConflictIds(qr: SqliteTx | SqliteDriver): Promise<string[]> {
    const rows = await qr.query<Record<string, unknown>>('SELECT "id" FROM "conflict_copy" ORDER BY "id" ASC');
    return rows.map(r => String(r['id']));
}

interface DbSnapshot {
    transactions: RowData[];
    tagIndexes: RowData[];
    notes: RowData[];
    outbox: Record<string, unknown>[];
    maxIssuedSeq: number;
}

async function snapshotDb(driver: SqliteDriver): Promise<DbSnapshot> {
    return {
        transactions: await selectMirrorRows(driver, 'transaction'),
        tagIndexes: await selectMirrorRows(driver, 'transaction_tag_index'),
        notes: await selectMirrorRows(driver, 'transaction_notes'),
        outbox: await readOutboxRows(driver),
        maxIssuedSeq: await readMaxIssuedSeq(driver)
    };
}

let driver: SqliteDriver;

beforeEach(async () => {
    driver = await createTestDriverWithSchema();
    await seedFixtures(driver);
});

afterEach(async () => {
    await driver.close?.();
});

// ---------------------------------------------------------------------------
// ids.ts
// ---------------------------------------------------------------------------

describe('ids.ts — nextNegativeId / nextNegativeIds / generateUuid', () => {
    it('allocates MIN-1 strings on tx without Number conversion (exact beyond 2^53)', async () => {
        expect(await nextNegativeId(driver, 'transaction', 'transaction_id')).toBe('-1');

        await insertFixture(driver, 'transaction', {
            transaction_id: '-9007199254740993', // -(2^53 + 1): not representable exactly as JS Number
            uid: UID,
            type: 3,
            account_id: ACCT_SOURCE,
            transaction_time: 1700000000000
        });
        // -9007199254740992 would round to -9007199254740992 in float; exact BigInt/SQLite gives ...994:
        expect(await nextNegativeId(driver, 'transaction', 'transaction_id')).toBe('-9007199254740994');

        await driver.withTransaction(async (tx) => {
            expect(await nextNegativeId(tx, 'transaction_tag_index', 'tag_index_id')).toBe('-1');
        });
    });

    it('rejects non-mirror tables, wrong pkCol, and SQL injection attempts before querying', async () => {
        const spy = vi.spyOn(driver, 'query');
        await expect(nextNegativeId(driver, 'outbox', 'seq')).rejects.toThrow();
        await expect(nextNegativeId(driver, 'sync_state', 'id')).rejects.toThrow();
        await expect(nextNegativeId(driver, 'transaction; DROP TABLE "user"; --', 'transaction_id')).rejects.toThrow();
        await expect(nextNegativeId(driver, 'transaction', 'account_id')).rejects.toThrow();
        await expect(nextNegativeId(driver, 'transaction', 'tag_index_id')).rejects.toThrow();
        await expect(nextNegativeId(driver, 'transaction', 'transaction_id" FROM "user" --')).rejects.toThrow();
        await expect(nextNegativeIds(driver, 'bad_table', 'id', 0)).rejects.toThrow();
        expect(spy).not.toHaveBeenCalled();
    });

    it('nextNegativeIds and nextNegativeIdsFromBase produce distinct exact BigInt-decremented strings', async () => {
        expect(nextNegativeIdsFromBase('-1', 3)).toEqual(['-1', '-2', '-3']);
        expect(nextNegativeIdsFromBase('-5', 4)).toEqual(['-5', '-6', '-7', '-8']);
        expect(nextNegativeIdsFromBase('-9007199254740993', 2)).toEqual([
            '-9007199254740993',
            '-9007199254740994'
        ]);
        expect(nextNegativeIdsFromBase('-1', 0)).toEqual([]);
        expect(() => nextNegativeIdsFromBase('-1', -1)).toThrow();
        expect(() => nextNegativeIdsFromBase('-1', 1.5)).toThrow();
        expect(() => nextNegativeIdsFromBase('abc', 1)).toThrow();

        const batch = await nextNegativeIds(driver, 'transaction_tag_index', 'tag_index_id', 4);
        expect(batch).toEqual(['-1', '-2', '-3', '-4']);
        expect(new Set(batch).size).toBe(4);
        expect(await nextNegativeIds(driver, 'transaction_tag_index', 'tag_index_id', 0)).toEqual([]);
        await expect(nextNegativeIds(driver, 'transaction_tag_index', 'tag_index_id', -2)).rejects.toThrow();
    });

    it('generateUuid returns non-empty UUID v4 strings on primary and fallback paths', () => {
        const normal = generateUuid();
        expect(normal).toMatch(UUID_V4_RE);
        const set = new Set(Array.from({ length: 30 }, () => generateUuid()));
        expect(set.size).toBe(30);

        try {
            // Force Math.random fallback (crypto undefined).
            vi.stubGlobal('crypto', undefined);
            expect(generateUuid()).toMatch(UUID_V4_RE);

            // Force getRandomValues fallback (no randomUUID method).
            vi.stubGlobal('crypto', {
                getRandomValues: (arr: Uint8Array): Uint8Array => {
                    for (let i = 0; i < arr.length; i++) {
                        arr[i] = (i * 37 + 11) % 256;
                    }
                    return arr;
                }
            });
            expect(generateUuid()).toMatch(UUID_V4_RE);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

// ---------------------------------------------------------------------------
// rows.ts pure builders
// ---------------------------------------------------------------------------

describe('rows.ts — complete pure RowData builders', () => {
    it('buildLocalMainRow builds complete non-transfer and transfer main rows', () => {
        const expensePayload = makePayload({ hideAmount: true });
        const main = buildLocalMainRow({
            localId: '-1',
            relatedLocalId: null,
            payload: expensePayload,
            localTime: TIME_SEC * 1000 + 7,
            nowSec: 1700000099,
            uid: UID
        });
        const spec = getTableSpec('transaction');
        expect(Object.keys(main).sort()).toEqual(spec.columns.map(c => c.name).sort());
        for (const col of spec.columns) {
            expect(main[col.name]).not.toBeUndefined();
        }
        expect(() => encodeRowDataToParams('transaction', main)).not.toThrow();

        expect(main['transaction_id']).toBe('-1');
        expect(main['type']).toBe(3);
        expect(main['account_id']).toBe(ACCT_SOURCE);
        expect(main['amount']).toBe(12345);
        expect(main['related_account_id']).toBe('0');
        expect(main['related_id']).toBe('0');
        expect(main['related_account_amount']).toBe(12345); // spec line 435 local convention
        expect(main['category_id']).toBe(CAT_NORMAL);
        expect(main['transaction_time']).toBe(TIME_SEC * 1000 + 7);
        expect(main['timezone_utc_offset']).toBe(480);
        expect(main['hide_amount']).toBe(true);
        expect(main['comment']).toBe('lunch comment');
        expect(main['created_unix_time']).toBe(1700000099);
        expect(main['updated_unix_time']).toBe(1700000099);
        expect(main['deleted']).toBe(false);
        expect(main['uid']).toBe(UID);

        const transferPayload = makePayload({
            type: TransactionType.Transfer,
            destinationAccountId: ACCT_DEST,
            sourceAmount: 1000,
            destinationAmount: 900
        });
        const tMain = buildLocalMainRow({
            localId: '-10',
            relatedLocalId: '-11',
            payload: transferPayload,
            localTime: TIME_SEC * 1000 + 1,
            nowSec: 1700000099,
            uid: UID
        });
        expect(tMain['type']).toBe(4);
        expect(tMain['related_id']).toBe('-11');
        expect(tMain['related_account_id']).toBe(ACCT_DEST);
        expect(tMain['related_account_amount']).toBe(900);
        expect(tMain['uid']).toBe(UID);
    });

    it('buildLocalTransferSecondRow supports mainLocalId and relatedLocalId-as-main alias and amount fallback', () => {
        const transferPayload = makePayload({
            type: TransactionType.Transfer,
            destinationAccountId: ACCT_DEST,
            sourceAmount: 1000,
            destinationAmount: 900,
            utcOffset: -300
        });
        const second = buildLocalTransferSecondRow({
            localId: '-2',
            mainLocalId: '-1',
            payload: transferPayload,
            localTime: TIME_SEC * 1000 + 2,
            nowSec: 1700000099,
            uid: UID
        });
        expect(() => encodeRowDataToParams('transaction', second)).not.toThrow();
        expect(second['transaction_id']).toBe('-2');
        expect(second['type']).toBe(5);
        expect(second['account_id']).toBe(ACCT_DEST);
        expect(second['amount']).toBe(900);
        expect(second['related_account_id']).toBe(ACCT_SOURCE);
        expect(second['related_account_amount']).toBe(1000);
        expect(second['related_id']).toBe('-1');
        expect(second['category_id']).toBe(CAT_NORMAL); // upstream GetRelatedTransferTransaction copies main CategoryId
        expect(second['timezone_utc_offset']).toBe(-300);

        // Alias: relatedLocalId treated as main leg localId when mainLocalId omitted
        const aliasSecond = buildLocalTransferSecondRow({
            localId: '-4',
            relatedLocalId: '-3',
            payload: { ...transferPayload, destinationAmount: 0 },
            localTime: TIME_SEC * 1000 + 5,
            nowSec: 1700000099
        });
        expect(aliasSecond['related_id']).toBe('-3');
        expect(aliasSecond['transaction_id']).toBe('-4');
        expect(aliasSecond['amount']).toBe(1000); // destinationAmount 0 -> falls back to sourceAmount
        expect(aliasSecond['uid']).toBe('0');
    });

    it('tag_index and notes builders produce complete encodable rows and aliases', () => {
        const tagRow = buildLocalTagIndexRow({
            tagIndexId: '-1',
            tagId: TAG_1,
            transactionId: '-10',
            transactionTime: 1700000000005,
            uid: UID,
            nowSec: 1700000001
        });
        expect(() => encodeRowDataToParams('transaction_tag_index', tagRow)).not.toThrow();
        expect(tagRow['tag_index_id']).toBe('-1');
        expect(tagRow['transaction_id']).toBe('-10');
        expect(tagRow['transaction_time']).toBe(1700000000005);
        expect(tagRow['tag_id']).toBe(TAG_1);
        expect(tagRow['deleted']).toBe(false);

        const batch = buildLocalTagIndexRows({
            tagIndexIds: ['-1', '-2'],
            tagIds: [TAG_1, TAG_2],
            transactionId: '-10',
            localTime: 1700000000005,
            uid: UID,
            nowSec: 1700000001
        });
        expect(batch).toHaveLength(2);
        expect(batch[1]?.['tag_index_id']).toBe('-2');
        expect(batch[1]?.['tag_id']).toBe(TAG_2);
        expect(batch[1]?.['transaction_time']).toBe(1700000000005);

        const notes = buildLocalNotesRow({
            transactionId: '-10',
            content: '备注 ABC 🎉',
            uid: UID,
            nowSec: 1700000001
        });
        expect(notes).toEqual(buildLocalNoteRow({
            transactionId: '-10',
            content: '备注 ABC 🎉',
            uid: UID,
            nowSec: 1700000001
        }));
        const params = encodeRowDataToParams('transaction_notes', notes);
        expect(params.some(p => p instanceof Uint8Array)).toBe(true); // blobText content encoded to UTF-8 bytes
    });
});

// ---------------------------------------------------------------------------
// createLocalTransaction — A06 acceptance bullets
// ---------------------------------------------------------------------------

describe('createLocalTransaction — IDs, transfer legs, tags, notes, outbox', () => {
    it('3 creates -> delete middle transaction row -> 4th create uses current MIN-1 without PK collision', async () => {
        const r1 = await createLocalTransaction(driver, { payload: makePayload({ type: TransactionType.Expense }) });
        const r2 = await createLocalTransaction(driver, { payload: makePayload({ type: TransactionType.Income, sourceAmount: 500 }) });
        const r3 = await createLocalTransaction(driver, { payload: makePayload({ type: TransactionType.Expense }) });

        expect([r1.localId, r2.localId, r3.localId]).toEqual(['-1', '-2', '-3']);
        for (const id of [r1.localId, r2.localId, r3.localId]) {
            expect(NEG_DECIMAL_RE.test(id)).toBe(true);
            expect(BigInt(id) < 0n).toBe(true);
            expect(r1.relatedLocalId).toBeNull();
            expect(r2.relatedLocalId).toBeNull();
            expect(r3.relatedLocalId).toBeNull();
        }

        // Manually delete the middle transaction mirror row (simulating local hard-delete / re-key cleanup).
        await driver.run('DELETE FROM "transaction" WHERE "transaction_id" = ?', [r2.localId]);
        const remaining = await selectMirrorRows(driver, 'transaction');
        expect(remaining.map(r => r['transaction_id']).sort()).toEqual(['-1', '-3']);

        const r4 = await createLocalTransaction(driver, { payload: makePayload() });
        // Current MIN is -3 -> MIN - 1 = -4, distinct from every existing PK and < 0.
        expect(r4.localId).toBe('-4');
        expect(r4.localId).not.toBe(r1.localId);
        expect(r4.localId).not.toBe(r2.localId);
        expect(r4.localId).not.toBe(r3.localId);

        const afterRows = await selectMirrorRows(driver, 'transaction');
        const pkList = afterRows.map(r => String(r['transaction_id']));
        expect(new Set(pkList).size).toBe(pkList.length);
        for (const pk of pkList) {
            expect(BigInt(pk) < 0n).toBe(true);
        }
        expect(pkList).toContain('-4');
    });

    it('transfer creates X1/X2 negative mutual related_id legs with DB types 4/5 and same-second local times', async () => {
        const timeSec = TIME_SEC + 500;
        const res = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                sourceAccountId: ACCT_SOURCE,
                destinationAccountId: ACCT_DEST,
                sourceAmount: 1000,
                destinationAmount: 900,
                time: timeSec,
                utcOffset: -300,
                categoryId: CAT_SECOND,
                tagIds: [TAG_1, TAG_2, TAG_3]
            }),
            nowSec: 1700000600
        });

        const x1 = res.localId;
        const x2 = res.relatedLocalId;
        expect(x2).not.toBeNull();
        if (x2 === null) {
            throw new Error('unreachable: transfer relatedLocalId is non-null');
        }
        expect(NEG_DECIMAL_RE.test(x1)).toBe(true);
        expect(NEG_DECIMAL_RE.test(x2)).toBe(true);
        expect(x1).not.toBe(x2);

        const txRows = await selectMirrorRows(driver, 'transaction');
        expect(txRows).toHaveLength(2);
        const main = byId(txRows, 'transaction_id', x1);
        const second = byId(txRows, 'transaction_id', x2);

        // Mutual related_id references (each leg's related_id is the OTHER leg's transaction_id).
        expect(main['related_id']).toBe(x2);
        expect(main['related_id']).toBe(second['transaction_id']);
        expect(second['related_id']).toBe(x1);
        expect(second['related_id']).toBe(main['transaction_id']);

        // DB types & accounts & amounts
        expect(main['type']).toBe(4);
        expect(second['type']).toBe(5);
        expect(main['account_id']).toBe(ACCT_SOURCE);
        expect(second['account_id']).toBe(ACCT_DEST);
        expect(main['amount']).toBe(1000);
        expect(main['related_account_id']).toBe(ACCT_DEST);
        expect(main['related_account_amount']).toBe(900);
        expect(second['amount']).toBe(900);
        expect(second['related_account_id']).toBe(ACCT_SOURCE);
        expect(second['related_account_amount']).toBe(1000);

        // category_id on second leg follows upstream GetRelatedTransferTransaction (= main category)
        expect(main['category_id']).toBe(CAT_SECOND);
        expect(second['category_id']).toBe(CAT_SECOND);
        expect(main['timezone_utc_offset']).toBe(-300);
        expect(second['timezone_utc_offset']).toBe(-300);
        expect(main['deleted']).toBe(false);
        expect(second['deleted']).toBe(false);
        expect(main['uid']).toBe(UID);
        expect(second['uid']).toBe(UID);

        // Both legs land inside payload.time's Unix-second window
        const mainMs = Number(main['transaction_time']);
        const secondMs = Number(second['transaction_time']);
        expect(Math.floor(mainMs / 1000)).toBe(timeSec);
        expect(Math.floor(secondMs / 1000)).toBe(timeSec);
        expect(secondMs).toBe(mainMs + 1);

        // outbox mapping for transfer
        const outbox = await readOutboxRows(driver);
        expect(outbox).toHaveLength(1);
        const ob = outbox[0];
        expect(ob?.['op']).toBe('add_transfer');
        expect(ob?.['local_id']).toBe(x1);
        expect(ob?.['related_local_id']).toBe(x2);
        expect(ob?.['req_time_sec']).toBe(timeSec);

        // Tag index rows attach ONLY to main leg X1 with distinct negative tag_index_ids
        const tagRows = await selectMirrorRows(driver, 'transaction_tag_index');
        expect(tagRows).toHaveLength(3);
        const tagIndexIds = tagRows.map(r => String(r['tag_index_id']));
        expect(new Set(tagIndexIds).size).toBe(3);
        for (const id of tagIndexIds) {
            expect(NEG_DECIMAL_RE.test(id)).toBe(true);
            expect(BigInt(id) < 0n).toBe(true);
        }
        for (const tr of tagRows) {
            expect(tr['transaction_id']).toBe(x1);
            expect(tr['transaction_id']).not.toBe(x2);
            expect(tr['transaction_time']).toBe(mainMs);
            expect(tr['uid']).toBe(UID);
            expect(tr['deleted']).toBe(false);
        }
        expect(tagRows.map(r => r['tag_id']).sort()).toEqual([TAG_1, TAG_2, TAG_3].sort());

        // Local Σ balance: source loses 1000 only once, destination gains 900 only once
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-1000');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('900');

        // A second transfer right away gets fresh distinct negative IDs
        const secondTransfer = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                sourceAccountId: ACCT_SOURCE,
                destinationAccountId: ACCT_DEST,
                sourceAmount: 200,
                destinationAmount: 0, // fallback to sourceAmount when not provided
                time: timeSec,
                tagIds: [TAG_3]
            })
        });
        expect(secondTransfer.relatedLocalId).not.toBeNull();
        expect(secondTransfer.localId).not.toBe(x1);
        expect(secondTransfer.localId).not.toBe(x2);
        expect(secondTransfer.relatedLocalId).not.toBe(x1);
        expect(secondTransfer.relatedLocalId).not.toBe(x2);
        const allTx = await selectMirrorRows(driver, 'transaction');
        const pks = allTx.map(r => String(r['transaction_id']));
        expect(new Set(pks).size).toBe(4);

        const tagAfter = await selectMirrorRows(driver, 'transaction_tag_index');
        expect(tagAfter).toHaveLength(4);
        expect(new Set(tagAfter.map(r => r['tag_index_id'])).size).toBe(4);
    });

    it('allocates an independent negative tag_index_id sequence across multiple creates with tags', async () => {
        const first = await createLocalTransaction(driver, {
            payload: makePayload({ tagIds: [TAG_1, TAG_2, TAG_3] })
        });
        const second = await createLocalTransaction(driver, {
            payload: makePayload({ tagIds: [TAG_1, TAG_2] })
        });

        const tagRows = await selectMirrorRows(driver, 'transaction_tag_index');
        expect(tagRows).toHaveLength(5);
        const ids = tagRows.map(r => String(r['tag_index_id']));
        expect(new Set(ids).size).toBe(5);
        expect(ids.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))).toEqual(['-5', '-4', '-3', '-2', '-1']);

        const firstTags = tagRows.filter(r => r['transaction_id'] === first.localId);
        const secondTags = tagRows.filter(r => r['transaction_id'] === second.localId);
        expect(firstTags).toHaveLength(3);
        expect(secondTags).toHaveLength(2);
        expect(secondTags.map(r => r['tag_id']).sort()).toEqual([TAG_1, TAG_2].sort());
    });

    it('inserts transaction_notes from payload.notes on main leg X1 (and skips empty notes)', async () => {
        const notesText = '详细备注 第一行\n第二行 emoji 🎉 & <html>';
        const res = await createLocalTransaction(driver, {
            payload: makePayload({ notes: notesText, comment: 'short comment' })
        });
        const notesRows = await selectMirrorRows(driver, 'transaction_notes');
        expect(notesRows).toHaveLength(1);
        const n = notesRows[0];
        expect(n?.['transaction_id']).toBe(res.localId);
        expect(n?.['content']).toBe(notesText);
        expect(n?.['deleted']).toBe(false);
        expect(n?.['uid']).toBe(UID);
        expect(n?.['created_unix_time']).toBeTypeOf('number');

        const txRow = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', res.localId);
        expect(txRow['comment']).toBe('short comment');

        // Empty notes -> no notes row for that transaction
        const res2 = await createLocalTransaction(driver, {
            payload: makePayload({ notes: '', comment: 'only comment', time: TIME_SEC + 1 })
        });
        const notesAfter = await selectMirrorRows(driver, 'transaction_notes');
        expect(notesAfter).toHaveLength(1);
        expect(notesAfter.some(r => r['transaction_id'] === res2.localId)).toBe(false);
    });

    it('accepts decimal string sourceAmount (BigInt validated, exact int in DB)', async () => {
        const res = await createLocalTransaction(driver, {
            payload: makePayload({ sourceAmount: '45678' })
        });
        const row = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', res.localId);
        expect(row['amount']).toBe(45678);
    });

    it('outbox rows have sequential seq, pending state, pictureIds [], second time, clientSessionId, hash', async () => {
        const pics: OfflinePictureLocalItem[] = [
            {
                key: 'staging_pictures/dev-1/uuid-1.jpg',
                sha256: 'a'.repeat(64),
                ext: 'jpg',
                clientSessionId: 'pic-session-1',
                localPath: 'offline_pictures/uuid-1.jpg',
                uploaded: false
            }
        ];

        const inputs = [
            { payload: makePayload({ time: TIME_SEC + 10, clientSessionId: 'csid-1', notes: '' }), offlinePictures: pics, nowSec: 1700001001 },
            { payload: makePayload({ type: TransactionType.Income, time: TIME_SEC + 11, clientSessionId: '' }), nowSec: 1700001002 },
            { payload: makePayload({ time: TIME_SEC + 12, clientSessionId: 'csid-3' }), nowSec: 1700001003, overrideLocalTimeSec: TIME_SEC + 99 }
        ];

        const results = [];
        for (const input of inputs) {
            results.push(await createLocalTransaction(driver, input));
        }
        expect(results.map(r => r.seq)).toEqual([1, 2, 3]);

        const outbox = await readOutboxRows(driver);
        expect(outbox).toHaveLength(3);
        expect(outbox.map(r => Number(r['seq']))).toEqual([1, 2, 3]);

        for (let i = 0; i < outbox.length; i++) {
            const row = outbox[i];
            const input = inputs[i];
            const res = results[i];
            if (!row || !input || !res) {
                throw new Error('index mismatch');
            }
            expect(row['status']).toBe('pending');
            expect(Number(row['pushed_once'])).toBe(0);
            expect(Number(row['pending_confirm'])).toBe(0);
            expect(Number(row['retry_count'])).toBe(0);
            expect(row['last_error']).toBeNull();
            expect(row['epoch']).toBe(1);
            expect(row['op']).toBe('add_transaction');
            expect(row['local_id']).toBe(res.localId);
            expect(row['related_local_id']).toBeNull();
            expect(Number(row['created_at'])).toBe(input.nowSec);
            expect(Number(row['updated_at'])).toBe(input.nowSec);

            const parsed = JSON.parse(String(row['payload'])) as Record<string, unknown>;
            expect(parsed['pictureIds']).toEqual([]);
            const expectedTimeSec = input.overrideLocalTimeSec ?? Number(input.payload.time);
            expect(parsed['time']).toBe(expectedTimeSec);
            expect(Number.isInteger(parsed['time'])).toBe(true);
            expect(row['req_time_sec']).toBe(expectedTimeSec);

            const csid = parsed['clientSessionId'];
            expect(typeof csid).toBe('string');
            expect(String(csid).length).toBeGreaterThan(0);
            expect(row['client_session_id']).toBe(csid);
            if (input.payload.clientSessionId !== '') {
                expect(csid).toBe(input.payload.clientSessionId);
            } else {
                expect(String(csid)).toMatch(UUID_V4_RE);
            }

            const txRow = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', res.localId);
            expect(Math.floor(Number(txRow['transaction_time']) / 1000)).toBe(parsed['time']);
            expect(Math.floor(Number(txRow['transaction_time']) / 1000)).toBe(expectedTimeSec);

            // Independent payload_hash verification (both helper and node:crypto sha256)
            const canonical = canonicalJson(parsed);
            expect(row['payload_hash']).toBe(sha256HexSync(canonical));
            expect(row['payload_hash']).toBe(createHash('sha256').update(canonical, 'utf8').digest('hex'));

            if (input.offlinePictures) {
                expect(JSON.parse(String(row['offline_pictures_json']))).toEqual(pics);
            } else {
                expect(JSON.parse(String(row['offline_pictures_json']))).toEqual([]);
            }
        }

        expect(await readMaxIssuedSeq(driver)).toBe(3);
    });

    it('allocates seq strictly above high-water after recoverMaxIssuedSeq', async () => {
        await createLocalTransaction(driver, { payload: makePayload() }); // seq 1

        const s3: BucketListGetS3 = {
            getObject: async () => null,
            listObjects: async (prefix: string) =>
                prefix === 'outbox/dev-1/' ? [{ key: 'outbox/dev-1/000000000130.json' }] : []
        };
        const highWater = await recoverMaxIssuedSeq(driver, s3, { deviceId: 'dev-1' });
        expect(highWater).toBe(230); // H=130 + 100 safety margin

        const next1 = await createLocalTransaction(driver, { payload: makePayload({ time: TIME_SEC + 1 }) });
        const next2 = await createLocalTransaction(driver, { payload: makePayload({ time: TIME_SEC + 2 }) });
        expect(next1.seq).toBe(231);
        expect(next1.seq).toBeGreaterThan(highWater);
        expect(next1.seq).toBeGreaterThan(130);
        expect(next2.seq).toBe(232);
    });

    it('falls back uid to "0" with console.warn when local user table is empty', async () => {
        await driver.run('DELETE FROM "user"');
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const res = await createLocalTransaction(driver, { payload: makePayload() });
        const row = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', res.localId);
        expect(row['uid']).toBe('0');
        expect(warnSpy).toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// Rejections & atomicity
// ---------------------------------------------------------------------------

describe('createLocalTransaction — validation rejections leave DB and max_issued_seq untouched', () => {
    const rejectionCases: Array<[string, Record<string, unknown>, Partial<{ overrideLocalTimeSec: number; nowSec: number }>]> = [
        ['type=1 MODIFY_BALANCE', { type: TransactionType.ModifyBalance, categoryId: '0' }, {}],
        ['type=0 unknown', { type: 0 }, {}],
        ['type=5 unknown', { type: 5 }, {}],
        ['type=99 unknown', { type: 99 }, {}],
        ['deleted source account', { sourceAccountId: ACCT_DELETED }, {}],
        ['nonexistent source account', { sourceAccountId: '999999' }, {}],
        ['empty source account', { sourceAccountId: '' }, {}],
        ['nonexistent categoryId', { categoryId: '999999' }, {}],
        ["categoryId '0'", { categoryId: '0' }, {}],
        ["categoryId ''", { categoryId: '' }, {}],
        ['deleted categoryId', { categoryId: CAT_DELETED }, {}],
        ['millisecond time 1700000000000', { time: 1700000000000 }, {}],
        ['zero time', { time: 0 }, {}],
        ['negative time', { time: -100 }, {}],
        ['fractional time', { time: TIME_SEC + 0.5 }, {}],
        ['millisecond overrideLocalTimeSec', {}, { overrideLocalTimeSec: 1700000000000 }],
        ['negative sourceAmount string "-100"', { sourceAmount: '-100' }, {}],
        ['zero sourceAmount number', { sourceAmount: 0 }, {}],
        ["zero sourceAmount string '0'", { sourceAmount: '0' }, {}],
        ['fractional sourceAmount string', { sourceAmount: '12.34' }, {}],
        ['fractional sourceAmount number', { sourceAmount: 12.34 }, {}],
        ['unsafe > 2^53-1 sourceAmount', { sourceAmount: '9007199254740992' }, {}],
        ['non-digit exponent sourceAmount', { sourceAmount: '1e5' }, {}],
        ['utcOffset > 840', { utcOffset: 841 }, {}],
        ['utcOffset < -840', { utcOffset: -900 }, {}],
        ['utcOffset fractional', { utcOffset: 30.5 }, {}],
        ['transfer same source & destination account', {
            type: TransactionType.Transfer,
            sourceAccountId: ACCT_SOURCE,
            destinationAccountId: ACCT_SOURCE,
            destinationAmount: 12345
        }, {}],
        ['transfer deleted destination account', {
            type: TransactionType.Transfer,
            sourceAccountId: ACCT_SOURCE,
            destinationAccountId: ACCT_DELETED,
            destinationAmount: 12345
        }, {}],
        ['transfer nonexistent destination account', {
            type: TransactionType.Transfer,
            sourceAccountId: ACCT_SOURCE,
            destinationAccountId: '888888',
            destinationAmount: 12345
        }, {}],
        ['transfer empty destination account', {
            type: TransactionType.Transfer,
            sourceAccountId: ACCT_SOURCE,
            destinationAccountId: '',
            destinationAmount: 12345
        }, {}],
        ['transfer negative destinationAmount', {
            type: TransactionType.Transfer,
            sourceAccountId: ACCT_SOURCE,
            destinationAccountId: ACCT_DEST,
            destinationAmount: -10
        }, {}],
        ['deleted tagId', { tagIds: [TAG_1, TAG_DELETED] }, {}],
        ['nonexistent tagId', { tagIds: [TAG_1, '999999'] }, {}],
        ["empty tagId ''", { tagIds: [''] }, {}],
        ["negative tagId '-1'", { tagIds: ['-1'] }, {}],
        ['non-array tagIds', { tagIds: TAG_1 }, {}]
    ];

    for (const [label, overrides, extra] of rejectionCases) {
        it(`rejects ${label} without any row or max_issued_seq change`, async () => {
            // Establish some pre-existing state so we also detect accidental modification of existing rows.
            await createLocalTransaction(driver, { payload: makePayload({ tagIds: [TAG_1], notes: 'pre-existing' }) });
            const before = await snapshotDb(driver);

            const input = {
                payload: makePayload(overrides),
                ...extra
            };

            await expect(createLocalTransaction(driver, input)).rejects.toThrow();

            const after = await snapshotDb(driver);
            expect(after).toEqual(before);
            expect(after.transactions).toHaveLength(before.transactions.length);
            expect(after.outbox).toHaveLength(before.outbox.length);
            expect(after.maxIssuedSeq).toBe(before.maxIssuedSeq);
        });
    }

    it('validateLocalCreateInput throws synchronously for static invalid inputs', () => {
        expect(() => validateLocalCreateInput({ payload: makePayload({ type: 1 }) })).toThrow();
        expect(() => validateLocalCreateInput({ payload: makePayload({ time: 1700000000000 }) })).toThrow();
        expect(() => validateLocalCreateInput({ payload: makePayload({ sourceAmount: '-100' }) })).toThrow();
        expect(() => validateLocalCreateInput({ payload: makePayload({ categoryId: '0' }) })).toThrow();
        // Valid input does not throw statically (FK checked later in tx):
        expect(() => validateLocalCreateInput({ payload: makePayload() })).not.toThrow();
    });
});

// ---------------------------------------------------------------------------
// createLocalTransactionInTx — composability inside outer withTransaction
// ---------------------------------------------------------------------------

describe('createLocalTransactionInTx — outer transaction commit / rollback', () => {
    it('commits transaction mirror rows, tag/notes rows, outbox row, max_issued_seq AND an outer write together', async () => {
        const res = await driver.withTransaction(async (tx) => {
            const created = await createLocalTransactionInTx(tx, {
                payload: makePayload({ tagIds: [TAG_1, TAG_2], notes: 'in-tx notes' }),
                nowSec: 1700002000
            });
            await tx.run(
                'INSERT INTO "conflict_copy" ("id", "source", "note") VALUES (?, ?, ?)',
                ['cc-commit-1', 'a06-test', 'outer write committed']
            );
            return created;
        });

        expect(res.seq).toBe(1);
        expect(await readConflictIds(driver)).toEqual(['cc-commit-1']);
        const txRows = await selectMirrorRows(driver, 'transaction');
        expect(byId(txRows, 'transaction_id', res.localId)['uid']).toBe(UID);
        const outbox = await readOutboxRows(driver);
        expect(outbox).toHaveLength(1);
        expect(outbox[0]?.['local_id']).toBe(res.localId);
        expect(await readMaxIssuedSeq(driver)).toBe(1);
        expect(await selectMirrorRows(driver, 'transaction_tag_index')).toHaveLength(2);
        expect(await selectMirrorRows(driver, 'transaction_notes')).toHaveLength(1);
    });

    it('rolls back EVERYTHING (transaction/tag/notes/outbox rows, max_issued_seq, outer write) when outer callback throws', async () => {
        // Commit one baseline create first so max_issued_seq is non-zero.
        const baseline = await createLocalTransaction(driver, { payload: makePayload() });
        expect(baseline.seq).toBe(1);
        const before = await snapshotDb(driver);
        const conflictBefore = await readConflictIds(driver);

        await expect(
            driver.withTransaction(async (tx) => {
                await createLocalTransactionInTx(tx, {
                    payload: makePayload({
                        type: TransactionType.Transfer,
                        destinationAccountId: ACCT_DEST,
                        destinationAmount: 12000,
                        time: TIME_SEC + 700,
                        tagIds: [TAG_1, TAG_3],
                        notes: 'should be rolled back'
                    }),
                    nowSec: 1700003000
                });
                await tx.run(
                    'INSERT INTO "conflict_copy" ("id", "source", "note") VALUES (?, ?, ?)',
                    ['cc-rollback-1', 'a06-test', 'outer write rolled back']
                );
                throw new Error('intentional outer callback failure');
            })
        ).rejects.toThrow('intentional outer callback failure');

        const after = await snapshotDb(driver);
        expect(after).toEqual(before);
        expect(await readConflictIds(driver)).toEqual(conflictBefore);
        expect(after.maxIssuedSeq).toBe(1);
        expect(after.transactions).toHaveLength(1);
        expect(after.outbox).toHaveLength(1);

        // Next create reuses seq = 2 cleanly (rolled-back seq allocation left no gap or drift).
        const afterRollback = await createLocalTransaction(driver, { payload: makePayload({ time: TIME_SEC + 701 }) });
        expect(afterRollback.seq).toBe(2);
    });

    it('performs FK checks before any write so catching an FK rejection inside outer tx leaves no partial writes', async () => {
        const before = await snapshotDb(driver);
        await driver.withTransaction(async (tx) => {
            await expect(
                createLocalTransactionInTx(tx, {
                    payload: makePayload({ tagIds: ['999999'], notes: 'must not persist', time: TIME_SEC + 900 })
                })
            ).rejects.toThrow();

            await tx.run(
                'INSERT INTO "conflict_copy" ("id", "source", "note") VALUES (?, ?, ?)',
                ['cc-after-caught-fk', 'a06-test', 'committed outer write']
            );
        });

        const after = await snapshotDb(driver);
        expect(after).toEqual(before); // no partial transaction / tag / notes / outbox rows and max_issued_seq unchanged
        expect(await readConflictIds(driver)).toEqual(['cc-after-caught-fk']);
    });
});
