import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransactionType } from '../../../core/transaction.ts';
import type { TransactionCreateRequest, TransactionModifyRequest } from '../../../models/transaction.ts';
import { decodeRawRowToRowData, encodeRowDataToParams, selectAllRowsSql, selectRowByIdSql, upsertRowSql } from '../../db/codec.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { parseLocalPictureItems } from '../../pictures/uploadQueue.ts';
import { canonicalJson, sha256HexSync } from '../../protocol/codec.ts';
import type { OfflinePictureLocalItem, RowData } from '../../protocol/types.ts';
import { computeLocalBalance } from '../../repo/balance.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { createLocalTransaction } from '../create.ts';
import {
    DRAFT_NOT_EDITABLE,
    assertDraftEditableInTx,
    deleteLocalDraft,
    modifyLocalDraft
} from '../draftEdit.ts';
import { createDefaultRowData } from '../rows.ts';

const UID = '1001';
const ACCT_SOURCE = '101';
const ACCT_DEST = '102';
const ACCT_DELETED = '103';
const ACCT_THIRD = '104';
const CAT_EXPENSE = '201'; // category type=2 (expense)
const CAT_INCOME = '202'; // category type=1 (income)
const CAT_TRANSFER = '203'; // category type=3 (transfer)
const CAT_DELETED = '204';
const TAG_1 = '301';
const TAG_2 = '302';
const TAG_3 = '303';
const TIME_SEC = 1700000000;

const NEG_DECIMAL_RE = /^-\d+$/;

function fullRow(table: string, overrides: RowData = {}): RowData {
    return { ...createDefaultRowData(table), ...overrides };
}

async function insertFixture(qr: SqliteTx | SqliteDriver, table: string, overrides: RowData): Promise<void> {
    await qr.run(upsertRowSql(table), encodeRowDataToParams(table, fullRow(table, overrides)));
}

async function seedFixtures(driver: SqliteDriver): Promise<void> {
    await insertFixture(driver, 'user', { uid: UID, username: 'alice', email: 'alice@example.com' });

    const accounts: Array<[string, string, boolean]> = [
        [ACCT_SOURCE, 'Wallet USD', false],
        [ACCT_DEST, 'Bank EUR', false],
        [ACCT_DELETED, 'Closed account', true],
        [ACCT_THIRD, 'Second wallet', false]
    ];
    for (const [accountId, name, deleted] of accounts) {
        await insertFixture(driver, 'account', {
            account_id: accountId,
            uid: UID,
            name,
            currency: 'USD',
            deleted
        });
    }

    const categories: Array<[string, number, string, boolean]> = [
        [CAT_EXPENSE, 2, 'Food', false],
        [CAT_INCOME, 1, 'Salary', false],
        [CAT_TRANSFER, 3, 'Transfer', false],
        [CAT_DELETED, 2, 'Removed category', true]
    ];
    for (const [categoryId, type, name, deleted] of categories) {
        await insertFixture(driver, 'transaction_category', {
            category_id: categoryId,
            uid: UID,
            type,
            name,
            deleted
        });
    }

    for (const tagId of [TAG_1, TAG_2, TAG_3]) {
        await insertFixture(driver, 'transaction_tag', {
            tag_id: tagId,
            uid: UID,
            name: `Tag ${tagId}`,
            deleted: false
        });
    }
}

function makePayload(overrides: Record<string, unknown> = {}): TransactionCreateRequest {
    return {
        type: TransactionType.Expense,
        categoryId: CAT_EXPENSE,
        time: TIME_SEC,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: 10000,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: ['555', '666'],
        comment: 'seed comment',
        notes: 'seed notes',
        clientSessionId: 'csid-seed-default',
        ...overrides
    } as unknown as TransactionCreateRequest;
}

function makeModifyReq(id: string, overrides: Record<string, unknown> = {}): TransactionModifyRequest {
    return {
        id,
        type: TransactionType.Expense,
        categoryId: CAT_EXPENSE,
        time: TIME_SEC + 60,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: 2500,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: ['777', '778'],
        comment: 'modified comment',
        notes: 'modified notes',
        ...overrides
    } as unknown as TransactionModifyRequest;
}

function makePicture(n: number, uploaded = false): OfflinePictureLocalItem {
    return {
        key: `staging_pictures/dev-test/pic-${n}.jpg`,
        sha256: n.toString(16).padStart(64, '0'),
        ext: 'jpg',
        clientSessionId: `pic-session-${n}`,
        localPath: `offline_pictures/pic-${n}.jpg`,
        uploaded
    };
}

async function selectMirrorRows(qr: SqliteTx | SqliteDriver, table: string): Promise<RowData[]> {
    const raw = await qr.query<Record<string, unknown>>(selectAllRowsSql(table));
    return raw.map(r => decodeRawRowToRowData(table, r));
}

async function selectTxRowById(qr: SqliteTx | SqliteDriver, transactionId: string): Promise<RowData | null> {
    const raw = await qr.query<Record<string, unknown>>(selectRowByIdSql('transaction'), [transactionId]);
    return raw[0] ? decodeRawRowToRowData('transaction', raw[0]) : null;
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

async function readOutboxRowFor(qr: SqliteTx | SqliteDriver, localId: string): Promise<Record<string, unknown>> {
    const rows = await qr.query<Record<string, unknown>>(
        'SELECT * FROM "outbox" WHERE "local_id" = ?',
        [localId]
    );
    if (rows.length !== 1 || !rows[0]) {
        throw new Error(`Expected exactly 1 outbox row for local_id=${localId}, got ${rows.length}`);
    }
    return rows[0];
}

function parsePayload(row: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(String(row['payload'])) as Record<string, unknown>;
}

async function expectDraftNotEditable(promise: Promise<unknown>): Promise<void> {
    let rejected = false;
    try {
        await promise;
    } catch (err) {
        rejected = true;
        expect((err as { code?: unknown }).code).toBe(DRAFT_NOT_EDITABLE);
        expect((err as { code?: unknown }).code).toBe('DRAFT_NOT_EDITABLE');
    }
    expect(rejected).toBe(true);
}

interface DbSnapshot {
    outbox: Record<string, unknown>[];
    transactions: RowData[];
    tagIndexes: RowData[];
    notes: RowData[];
    pictureInfos: RowData[];
    idMap: Record<string, unknown>[];
    maxIssuedSeq: number;
}

async function snapshotDb(driver: SqliteDriver): Promise<DbSnapshot> {
    const seqRows = await driver.query<Record<string, unknown>>(
        'SELECT "max_issued_seq" FROM "sync_state" WHERE "id" = 1'
    );
    return {
        outbox: await readOutboxRows(driver),
        transactions: await selectMirrorRows(driver, 'transaction'),
        tagIndexes: await selectMirrorRows(driver, 'transaction_tag_index'),
        notes: await selectMirrorRows(driver, 'transaction_notes'),
        pictureInfos: await selectMirrorRows(driver, 'transaction_picture_info'),
        idMap: await driver.query<Record<string, unknown>>('SELECT * FROM "id_map" ORDER BY "local_id" ASC'),
        maxIssuedSeq: Number(seqRows[0]?.['max_issued_seq'])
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
// assertDraftEditableInTx
// ---------------------------------------------------------------------------

describe('assertDraftEditableInTx', () => {
    it('returns typed outbox row on tx for a valid pending current-epoch draft', async () => {
        const pics = [makePicture(1, false)];
        const created = await createLocalTransaction(driver, {
            payload: makePayload({ clientSessionId: 'csid-assert-1' }),
            offlinePictures: pics,
            nowSec: 1700000500
        });

        const returned = await driver.withTransaction(async (tx) => assertDraftEditableInTx(tx, created.localId));
        expect(returned.local_id).toBe(created.localId);
        expect(returned.related_local_id).toBeNull();
        expect(returned.seq).toBe(created.seq);
        expect(returned.client_session_id).toBe('csid-assert-1');
        expect(returned.epoch).toBe(1);
        expect(returned.status).toBe('pending');
        expect(returned.pushed_once).toBe(0);
        expect(typeof returned.payload).toBe('string');
        expect(parseLocalPictureItems(returned.offline_pictures_json)).toEqual(pics);
    });

    it('rejects invalid/positive/nonexistent IDs, bad statuses, pushed_once=1 and epoch mismatches with DRAFT_NOT_EDITABLE', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload() });
        const localId = created.localId;

        await driver.withTransaction(async (tx) => {
            for (const badId of ['123', '0', '-1.5', 'abc', '', '-99999999', '1-2']) {
                await expectDraftNotEditable(assertDraftEditableInTx(tx, badId));
            }
        });

        // pushed_once = 1 with status = 'pending'
        await driver.run('UPDATE "outbox" SET "pushed_once" = 1 WHERE "local_id" = ?', [localId]);
        await driver.withTransaction(async (tx) => {
            await expectDraftNotEditable(assertDraftEditableInTx(tx, localId));
        });
        await driver.run('UPDATE "outbox" SET "pushed_once" = 0 WHERE "local_id" = ?', [localId]);

        for (const status of ['pushed', 'failed', 'acked', 'abandoned']) {
            await driver.run('UPDATE "outbox" SET "status" = ? WHERE "local_id" = ?', [status, localId]);
            await driver.withTransaction(async (tx) => {
                await expectDraftNotEditable(assertDraftEditableInTx(tx, localId));
            });
        }
        await driver.run('UPDATE "outbox" SET "status" = \'pending\' WHERE "local_id" = ?', [localId]);

        // sync_state.epoch bumped above outbox.epoch
        await driver.run('UPDATE "sync_state" SET "epoch" = 2 WHERE "id" = 1');
        await driver.withTransaction(async (tx) => {
            await expectDraftNotEditable(assertDraftEditableInTx(tx, localId));
        });
        await driver.run('UPDATE "sync_state" SET "epoch" = 1 WHERE "id" = 1');

        // outbox.epoch bumped above sync_state.epoch
        await driver.run('UPDATE "outbox" SET "epoch" = 5 WHERE "local_id" = ?', [localId]);
        await driver.withTransaction(async (tx) => {
            await expectDraftNotEditable(assertDraftEditableInTx(tx, localId));
        });
    });
});

// ---------------------------------------------------------------------------
// modifyLocalDraft — core modify, outbox identity, tags, balance, time
// ---------------------------------------------------------------------------

describe('modifyLocalDraft — basic edit keeps single outbox row, seq/clientSessionId/hash rules', () => {
    it('modifies amount/time/tags/notes/comment/category without touching seq, client_session_id or pushed_once', async () => {
        const pics = [makePicture(1, false), makePicture(2, true)];
        const created = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Expense,
                categoryId: CAT_EXPENSE,
                sourceAmount: 12345,
                time: TIME_SEC,
                tagIds: [TAG_1, TAG_2],
                notes: 'original notes',
                comment: 'orig comment',
                clientSessionId: 'csid-keep-me-123'
            }),
            offlinePictures: pics,
            nowSec: 1700001000
        });

        const beforeOutbox = await readOutboxRowFor(driver, created.localId);
        const beforeMain = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', created.localId);
        const beforeTagRows = (await selectMirrorRows(driver, 'transaction_tag_index'))
            .filter(r => r['transaction_id'] === created.localId);
        const beforeTagIndexIds = beforeTagRows.map(r => String(r['tag_index_id'])).sort();
        expect(beforeTagIndexIds).toHaveLength(2);
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-12345');

        const newTimeSec = TIME_SEC + 123;
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {
            type: TransactionType.Expense,
            categoryId: CAT_EXPENSE,
            sourceAccountId: ACCT_SOURCE,
            sourceAmount: 77777,
            time: newTimeSec,
            utcOffset: -300,
            tagIds: [TAG_2, TAG_3],
            notes: 'updated notes 中文 🎉',
            comment: 'new comment',
            hideAmount: true,
            pictureIds: ['999999']
        }));

        // Exactly ONE outbox row total (and for this draft)
        const allOutbox = await readOutboxRows(driver);
        expect(allOutbox).toHaveLength(1);
        const ob = await readOutboxRowFor(driver, created.localId);
        expect(ob['seq']).toBe(beforeOutbox['seq']);
        expect(ob['seq']).toBe(created.seq);
        expect(ob['local_id']).toBe(created.localId);
        expect(ob['client_session_id']).toBe('csid-keep-me-123');
        expect(ob['pushed_once']).toBe(0);
        expect(ob['status']).toBe('pending');
        expect(ob['created_at']).toBe(beforeOutbox['created_at']);
        expect(ob['pending_confirm']).toBe(0);
        expect(ob['op']).toBe('add_transaction');
        expect(ob['related_local_id']).toBeNull();
        expect(ob['req_time_sec']).toBe(newTimeSec);
        expect(ob['offline_pictures_json']).toBe(beforeOutbox['offline_pictures_json']); // omitted -> unchanged

        const payloadStr = String(ob['payload']);
        expect(payloadStr).not.toBe(String(beforeOutbox['payload']));
        const parsed = parsePayload(ob);
        expect(parsed['pictureIds']).toEqual([]);
        expect(parsed['time']).toBe(newTimeSec);
        expect(parsed['utcOffset']).toBe(-300);
        expect(parsed['sourceAmount']).toBe(77777);
        expect(parsed['comment']).toBe('new comment');
        expect(parsed['clientSessionId']).toBe('csid-keep-me-123');
        expect('id' in parsed).toBe(false);
        expect('clientSessionId' in parsed && parsed['clientSessionId']).toBe(ob['client_session_id']);

        const hash = String(ob['payload_hash']);
        expect(hash).not.toBe(String(beforeOutbox['payload_hash']));
        expect(hash).toBe(sha256HexSync(canonicalJson(parsed)));
        expect(hash).toBe(createHash('sha256').update(canonicalJson(parsed), 'utf8').digest('hex'));

        // Main transaction row updated in place
        const txRows = await selectMirrorRows(driver, 'transaction');
        expect(txRows).toHaveLength(1);
        const main = byId(txRows, 'transaction_id', created.localId);
        expect(main['type']).toBe(3);
        expect(main['amount']).toBe(77777);
        expect(main['account_id']).toBe(ACCT_SOURCE);
        expect(main['category_id']).toBe(CAT_EXPENSE);
        expect(main['comment']).toBe('new comment');
        expect(main['hide_amount']).toBe(true);
        expect(main['timezone_utc_offset']).toBe(-300); // timezone_utc_offset column, no utc_offset column
        expect('utc_offset' in main).toBe(false);
        expect(main['related_id']).toBe('0');
        expect(main['related_account_id']).toBe('0');
        expect(main['related_account_amount']).toBe(77777);
        expect(main['uid']).toBe(beforeMain['uid']);
        expect(main['uid']).toBe(UID);
        expect(main['created_unix_time']).toBe(beforeMain['created_unix_time']);
        expect(Number(main['updated_unix_time'])).toBeGreaterThanOrEqual(Number(beforeMain['updated_unix_time']));
        expect(Math.floor(Number(main['transaction_time']) / 1000)).toBe(newTimeSec);

        // Tags fully replaced with fresh negative tag_index_ids
        const tagRows = (await selectMirrorRows(driver, 'transaction_tag_index'))
            .filter(r => r['transaction_id'] === created.localId);
        expect(tagRows).toHaveLength(2);
        expect(tagRows.map(r => String(r['tag_id'])).sort()).toEqual([TAG_2, TAG_3].sort());
        const newTagIndexIds = tagRows.map(r => String(r['tag_index_id']));
        expect(new Set(newTagIndexIds).size).toBe(2);
        for (const id of newTagIndexIds) {
            expect(NEG_DECIMAL_RE.test(id)).toBe(true);
            expect(beforeTagIndexIds).not.toContain(id);
        }
        for (const tr of tagRows) {
            expect(tr['transaction_time']).toBe(main['transaction_time']);
            expect(tr['uid']).toBe(UID);
            expect(tr['deleted']).toBe(false);
        }

        // Notes upserted on main leg
        const notesRows = await selectMirrorRows(driver, 'transaction_notes');
        expect(notesRows).toHaveLength(1);
        expect(notesRows[0]?.['transaction_id']).toBe(created.localId);
        expect(notesRows[0]?.['content']).toBe('updated notes 中文 🎉');
        expect(notesRows[0]?.['deleted']).toBe(false);

        // Local Σ updated immediately
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-77777');

        // Outbox seq high-water (max_issued_seq) is not consumed by editing
        const seqRows = await driver.query<Record<string, unknown>>('SELECT "max_issued_seq" FROM "sync_state" WHERE "id" = 1');
        expect(Number(seqRows[0]?.['max_issued_seq'])).toBe(created.seq);
    });

    it('recomputes transaction_time inside req.time second without colliding with own old slot or neighbors', async () => {
        // Draft A created first in second T, then Draft B in the same second T -> B has higher slot in window T.
        const draftA = await createLocalTransaction(driver, {
            payload: makePayload({ time: TIME_SEC, sourceAmount: 100, clientSessionId: 'csid-time-a' })
        });
        const draftB = await createLocalTransaction(driver, {
            payload: makePayload({ time: TIME_SEC, sourceAmount: 200, clientSessionId: 'csid-time-b' })
        });
        const beforeA = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', draftA.localId);
        const beforeB = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', draftB.localId);
        const oldATime = Number(beforeA['transaction_time']);
        const bTime = Number(beforeB['transaction_time']);
        expect(Math.floor(oldATime / 1000)).toBe(TIME_SEC);
        expect(Math.floor(bTime / 1000)).toBe(TIME_SEC);

        // Re-modify draft A with SAME time second T (time unchanged) — must stay in second T, fresh non-colliding slot.
        await modifyLocalDraft(driver, makeModifyReq(draftA.localId, { time: TIME_SEC, sourceAmount: 111 }));
        let afterA = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', draftA.localId);
        expect(Math.floor(Number(afterA['transaction_time']) / 1000)).toBe(TIME_SEC);
        expect(Number(afterA['transaction_time'])).not.toBe(oldATime);
        expect(Number(afterA['transaction_time'])).not.toBe(bTime);
        const midB = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', draftB.localId);
        expect(Number(midB['transaction_time'])).toBe(bTime); // neighbor untouched

        // Change time to a second already occupied by another transaction (draft B moved to TIME_SEC + 50 first)
        const occupiedSec = TIME_SEC + 50;
        await modifyLocalDraft(driver, makeModifyReq(draftB.localId, { time: occupiedSec, sourceAmount: 222 }));
        const otherRowAtTarget = await createLocalTransaction(driver, {
            payload: makePayload({ time: occupiedSec, sourceAmount: 300, clientSessionId: 'csid-time-c' })
        });
        void otherRowAtTarget;

        await modifyLocalDraft(driver, makeModifyReq(draftA.localId, { time: occupiedSec, sourceAmount: 333 }));
        afterA = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', draftA.localId);
        expect(Math.floor(Number(afterA['transaction_time']) / 1000)).toBe(occupiedSec);
        expect((await readOutboxRowFor(driver, draftA.localId))['req_time_sec']).toBe(occupiedSec);
        expect(parsePayload(await readOutboxRowFor(driver, draftA.localId))['time']).toBe(occupiedSec);

        // Transfer pair also stays inside req.time window after modify
        await modifyLocalDraft(driver, makeModifyReq(draftA.localId, {
            type: TransactionType.Transfer,
            categoryId: CAT_TRANSFER,
            sourceAccountId: ACCT_SOURCE,
            destinationAccountId: ACCT_DEST,
            sourceAmount: 400,
            destinationAmount: 380,
            time: occupiedSec
        }));
        const mainA = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', draftA.localId);
        const x2 = (await readOutboxRowFor(driver, draftA.localId))['related_local_id'];
        const secondA = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', String(x2));
        expect(Math.floor(Number(mainA['transaction_time']) / 1000)).toBe(occupiedSec);
        expect(Math.floor(Number(secondA['transaction_time']) / 1000)).toBe(occupiedSec);
    });

    it('uses ONLY tx.query/tx.run inside withTransaction (never driver.query/driver.run)', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload() });
        const querySpy = vi.spyOn(driver, 'query');
        const runSpy = vi.spyOn(driver, 'run');
        try {
            await modifyLocalDraft(driver, makeModifyReq(created.localId, {
                sourceAmount: 4321,
                notes: 'tx-only check'
            }), [makePicture(9)]);
            await deleteLocalDraft(driver, created.localId);
            expect(querySpy).not.toHaveBeenCalled();
            expect(runSpy).not.toHaveBeenCalled();
        } finally {
            querySpy.mockRestore();
            runSpy.mockRestore();
        }
    });
});

// ---------------------------------------------------------------------------
// modifyLocalDraft — type transitions & local Σ
// ---------------------------------------------------------------------------

describe('modifyLocalDraft — non-transfer <-> transfer and transfer <-> transfer transitions', () => {
    it('non-transfer -> transfer allocates fresh negative X2 with mutual related_id, add_transfer op and transfer Σ', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Expense,
                categoryId: CAT_EXPENSE,
                sourceAccountId: ACCT_SOURCE,
                sourceAmount: 1000,
                clientSessionId: 'csid-to-transfer',
                notes: 'was expense'
            })
        });
        expect(created.relatedLocalId).toBeNull();
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-1000');

        const t = TIME_SEC + 200;
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {
            type: TransactionType.Transfer,
            categoryId: CAT_TRANSFER,
            sourceAccountId: ACCT_SOURCE,
            destinationAccountId: ACCT_DEST,
            sourceAmount: 5000,
            destinationAmount: 4500,
            utcOffset: -60,
            time: t,
            tagIds: [TAG_1],
            notes: 'now transfer'
        }));

        const ob = await readOutboxRowFor(driver, created.localId);
        expect(await readOutboxRows(driver)).toHaveLength(1);
        expect(ob['seq']).toBe(created.seq);
        expect(ob['client_session_id']).toBe('csid-to-transfer');
        expect(ob['op']).toBe('add_transfer');
        const x2 = ob['related_local_id'];
        expect(typeof x2).toBe('string');
        expect(String(x2)).toMatch(NEG_DECIMAL_RE);
        expect(x2).not.toBe(created.localId);
        expect(ob['related_local_id']).toBe(x2);

        const txRows = await selectMirrorRows(driver, 'transaction');
        expect(txRows).toHaveLength(2);
        const main = byId(txRows, 'transaction_id', created.localId);
        const second = byId(txRows, 'transaction_id', String(x2));

        // Main leg
        expect(main['type']).toBe(4);
        expect(main['account_id']).toBe(ACCT_SOURCE);
        expect(main['related_account_id']).toBe(ACCT_DEST);
        expect(main['amount']).toBe(5000);
        expect(main['related_account_amount']).toBe(4500);
        expect(main['related_id']).toBe(x2);
        expect(main['category_id']).toBe(CAT_TRANSFER);
        expect(main['timezone_utc_offset']).toBe(-60);

        // Second leg (A06 conventions: account_id=destinationAccountId, amount=destinationAmount, etc.)
        expect(second['type']).toBe(5);
        expect(second['account_id']).toBe(ACCT_DEST);
        expect(second['related_account_id']).toBe(ACCT_SOURCE);
        expect(second['amount']).toBe(4500);
        expect(second['related_account_amount']).toBe(5000);
        expect(second['related_id']).toBe(created.localId);
        expect(second['category_id']).toBe(CAT_TRANSFER);
        expect(second['timezone_utc_offset']).toBe(-60);
        expect(second['hide_amount']).toBe(false);

        expect(Math.floor(Number(main['transaction_time']) / 1000)).toBe(t);
        expect(Math.floor(Number(second['transaction_time']) / 1000)).toBe(t);
        expect(Number(second['transaction_time'])).toBe(Number(main['transaction_time']) + 1);

        // outbox payload matches transfer create shape
        const parsed = parsePayload(ob);
        expect(parsed['type']).toBe(4);
        expect(parsed['pictureIds']).toEqual([]);
        expect(parsed['destinationAccountId']).toBe(ACCT_DEST);
        expect(parsed['clientSessionId']).toBe('csid-to-transfer');
        expect(ob['payload_hash']).toBe(sha256HexSync(canonicalJson(parsed)));

        // Σ: source loses sourceAmount once (type 4 -> -amount), dest gains destinationAmount once (type 5 -> +amount)
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-5000');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('4500');
    });

    it('transfer -> non-transfer physically deletes X2, nulls related_local_id, sets related_id "0", updates op and Σ', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                categoryId: CAT_TRANSFER,
                sourceAccountId: ACCT_SOURCE,
                destinationAccountId: ACCT_DEST,
                sourceAmount: 8000,
                destinationAmount: 7600,
                clientSessionId: 'csid-from-transfer'
            })
        });
        const x2 = created.relatedLocalId;
        if (x2 === null) {
            throw new Error('expected transfer second leg ID');
        }
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-8000');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('7600');

        const t = TIME_SEC + 300;
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {
            type: TransactionType.Income,
            categoryId: CAT_INCOME,
            sourceAccountId: ACCT_THIRD, // also switch source account
            destinationAccountId: '0',
            sourceAmount: 3200,
            destinationAmount: 0,
            time: t,
            notes: ''
        }));

        // Second leg physically gone from transaction
        expect(await selectTxRowById(driver, x2)).toBeNull();
        const txRows = await selectMirrorRows(driver, 'transaction');
        expect(txRows).toHaveLength(1);
        const main = byId(txRows, 'transaction_id', created.localId);
        expect(main['type']).toBe(2);
        expect(main['account_id']).toBe(ACCT_THIRD);
        expect(main['amount']).toBe(3200);
        expect(main['related_id']).toBe('0');
        expect(main['related_account_id']).toBe('0');
        expect(main['category_id']).toBe(CAT_INCOME);
        expect(Math.floor(Number(main['transaction_time']) / 1000)).toBe(t);

        const ob = await readOutboxRowFor(driver, created.localId);
        expect(await readOutboxRows(driver)).toHaveLength(1);
        expect(ob['seq']).toBe(created.seq);
        expect(ob['client_session_id']).toBe('csid-from-transfer');
        expect(ob['op']).toBe('add_transaction');
        expect(ob['related_local_id']).toBeNull();
        expect(parsePayload(ob)['type']).toBe(2);
        expect(parsePayload(ob)['pictureIds']).toEqual([]);

        // Σ only counts new type/account — old legs gone, no leftover transfer contributions
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('0');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('0');
        expect(await computeLocalBalance(driver, ACCT_THIRD)).toBe('3200'); // income +amount
    });

    it('transfer -> non-transfer expense counts -amount only on source account', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                categoryId: CAT_TRANSFER,
                sourceAccountId: ACCT_SOURCE,
                destinationAccountId: ACCT_DEST,
                sourceAmount: 6000,
                destinationAmount: 5900
            })
        });
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {
            type: TransactionType.Expense,
            categoryId: CAT_EXPENSE,
            sourceAccountId: ACCT_SOURCE,
            sourceAmount: 1500,
            time: TIME_SEC + 310
        }));

        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-1500');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('0');
        expect((await selectMirrorRows(driver, 'transaction'))).toHaveLength(1);
    });

    it('transfer -> transfer keeps X2 ID unchanged, updates both legs accounts/amounts/category/time/utcOffset and Σ', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                categoryId: CAT_TRANSFER,
                sourceAccountId: ACCT_SOURCE,
                destinationAccountId: ACCT_DEST,
                sourceAmount: 10000,
                destinationAmount: 9000,
                time: TIME_SEC,
                clientSessionId: 'csid-tt'
            })
        });
        const x2 = created.relatedLocalId;
        if (x2 === null) {
            throw new Error('expected X2');
        }
        const beforeMain = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', created.localId);
        const beforeSecond = byId(await selectMirrorRows(driver, 'transaction'), 'transaction_id', x2);

        const t = TIME_SEC + 400;
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {
            type: TransactionType.Transfer,
            categoryId: CAT_TRANSFER,
            sourceAccountId: ACCT_THIRD,
            destinationAccountId: ACCT_SOURCE,
            sourceAmount: 2000,
            destinationAmount: 1800,
            utcOffset: 120,
            time: t,
            comment: 'tt updated comment',
            tagIds: [TAG_3]
        }));

        const txRows = await selectMirrorRows(driver, 'transaction');
        expect(txRows).toHaveLength(2); // no extra leg inserted
        const main = byId(txRows, 'transaction_id', created.localId);
        const second = byId(txRows, 'transaction_id', x2);

        expect(main['type']).toBe(4);
        expect(main['account_id']).toBe(ACCT_THIRD);
        expect(main['related_account_id']).toBe(ACCT_SOURCE);
        expect(main['amount']).toBe(2000);
        expect(main['related_account_amount']).toBe(1800);
        expect(main['related_id']).toBe(x2);
        expect(main['category_id']).toBe(CAT_TRANSFER);
        expect(main['comment']).toBe('tt updated comment');
        expect(main['timezone_utc_offset']).toBe(120);
        expect(main['created_unix_time']).toBe(beforeMain['created_unix_time']);

        expect(second['type']).toBe(5);
        expect(second['account_id']).toBe(ACCT_SOURCE);
        expect(second['related_account_id']).toBe(ACCT_THIRD);
        expect(second['amount']).toBe(1800);
        expect(second['related_account_amount']).toBe(2000);
        expect(second['related_id']).toBe(created.localId);
        expect(second['category_id']).toBe(CAT_TRANSFER);
        expect(second['timezone_utc_offset']).toBe(120);
        expect(second['created_unix_time']).toBe(beforeSecond['created_unix_time']);

        expect(Math.floor(Number(main['transaction_time']) / 1000)).toBe(t);
        expect(Math.floor(Number(second['transaction_time']) / 1000)).toBe(t);

        const ob = await readOutboxRowFor(driver, created.localId);
        expect(await readOutboxRows(driver)).toHaveLength(1);
        expect(ob['related_local_id']).toBe(x2);
        expect(ob['op']).toBe('add_transfer');
        expect(ob['seq']).toBe(created.seq);
        expect(ob['client_session_id']).toBe('csid-tt');

        // Old destination ACCT_DEST is no longer involved -> Σ = 0
        expect(await computeLocalBalance(driver, ACCT_THIRD)).toBe('-2000');
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('1800');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('0');
    });
});

// ---------------------------------------------------------------------------
// Notes & offline pictures semantics
// ---------------------------------------------------------------------------

describe('modifyLocalDraft — notes and offline_pictures_json semantics', () => {
    it('notes === undefined preserves existing notes row; notes === "" deletes; non-empty upserts', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({ notes: 'preserve me 📝', comment: 'c1' })
        });
        const beforeNotes = byId(await selectMirrorRows(driver, 'transaction_notes'), 'transaction_id', created.localId);

        // 1. undefined -> preserve untouched content
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {
            notes: undefined,
            comment: 'c2',
            sourceAmount: 1111
        }));
        let notesRows = await selectMirrorRows(driver, 'transaction_notes');
        expect(notesRows).toHaveLength(1);
        expect(notesRows[0]?.['content']).toBe('preserve me 📝');
        expect(notesRows[0]?.['deleted']).toBe(false);
        expect(notesRows[0]?.['uid']).toBe(UID);
        // Payload is complete create-request shape with preserved notes string & hash matching formula
        const ob1 = await readOutboxRowFor(driver, created.localId);
        expect(typeof parsePayload(ob1)['notes']).toBe('string');
        expect(ob1['payload_hash']).toBe(sha256HexSync(canonicalJson(parsePayload(ob1))));

        // 2. '' -> physically deletes notes row for X1
        await modifyLocalDraft(driver, makeModifyReq(created.localId, { notes: '' }));
        notesRows = await selectMirrorRows(driver, 'transaction_notes');
        expect(notesRows).toHaveLength(0);

        // Calling '' again when no row exists is a no-op (no error, still 0 rows)
        await modifyLocalDraft(driver, makeModifyReq(created.localId, { notes: '' }));
        expect(await selectMirrorRows(driver, 'transaction_notes')).toHaveLength(0);

        // undefined when no notes row exists -> still 0 rows
        await modifyLocalDraft(driver, makeModifyReq(created.localId, { notes: undefined }));
        expect(await selectMirrorRows(driver, 'transaction_notes')).toHaveLength(0);

        // 3. non-empty -> inserts fresh full row
        await modifyLocalDraft(driver, makeModifyReq(created.localId, { notes: 'fresh note 1' }));
        notesRows = await selectMirrorRows(driver, 'transaction_notes');
        expect(notesRows).toHaveLength(1);
        expect(notesRows[0]?.['content']).toBe('fresh note 1');
        expect(notesRows[0]?.['transaction_id']).toBe(created.localId);
        expect(notesRows[0]?.['deleted']).toBe(false);
        const createdUnixTime = notesRows[0]?.['created_unix_time'];

        // 4. non-empty again -> upserts on same PK without conflict or duplicate row
        await modifyLocalDraft(driver, makeModifyReq(created.localId, { notes: 'fresh note 2' }));
        notesRows = await selectMirrorRows(driver, 'transaction_notes');
        expect(notesRows).toHaveLength(1);
        expect(notesRows[0]?.['content']).toBe('fresh note 2');
        expect(notesRows[0]?.['created_unix_time']).toBe(createdUnixTime);
        expect(notesRows[0]).toHaveProperty('uid');
        expect(notesRows[0]).toHaveProperty('updated_unix_time');

        // unrelated beforeNotes variable used to avoid unused lint & assert created_unix_time type sanity
        expect(typeof beforeNotes['created_unix_time']).toBe('number');
    });

    it('offlinePictures arg provided updates offline_pictures_json (incl. []); omitted preserves old value', async () => {
        const initialPics = [makePicture(1, false)];
        const created = await createLocalTransaction(driver, {
            payload: makePayload({ pictureIds: ['111'] }),
            offlinePictures: initialPics
        });
        const oldJson = (await readOutboxRowFor(driver, created.localId))['offline_pictures_json'];
        expect(oldJson).toBe(JSON.stringify(initialPics));

        // Omitted -> unchanged byte-for-byte
        await modifyLocalDraft(driver, makeModifyReq(created.localId, { sourceAmount: 1234 }));
        expect((await readOutboxRowFor(driver, created.localId))['offline_pictures_json']).toBe(oldJson);

        // Provided -> replaced exactly (localPath & uploaded preserved in JSON, NOT in payload.pictureIds)
        const nextPics = [makePicture(2, true), makePicture(3, false)];
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {
            pictureIds: ['111', '222', '333']
        }), nextPics);
        const ob2 = await readOutboxRowFor(driver, created.localId);
        expect(ob2['offline_pictures_json']).toBe(JSON.stringify(nextPics));
        expect(parseLocalPictureItems(ob2['offline_pictures_json'] as string)).toEqual(nextPics);
        expect(parsePayload(ob2)['pictureIds']).toEqual([]);

        // Explicit [] -> clears offline_pictures_json to '[]'
        await modifyLocalDraft(driver, makeModifyReq(created.localId, {}), []);
        expect((await readOutboxRowFor(driver, created.localId))['offline_pictures_json']).toBe('[]');
    });
});

// ---------------------------------------------------------------------------
// DRAFT_NOT_EDITABLE rejections, validation rejections & rollback safety
// ---------------------------------------------------------------------------

describe('modifyLocalDraft & deleteLocalDraft — non-editable drafts reject and leave everything unchanged', () => {
    it('pushed_once=1 with status=pending rejects modify & delete with DRAFT_NOT_EDITABLE and byte-identical payload/rows', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                categoryId: CAT_TRANSFER,
                destinationAccountId: ACCT_DEST,
                sourceAmount: 9000,
                destinationAmount: 8500,
                tagIds: [TAG_1, TAG_2],
                notes: 'retry-state notes'
            }),
            offlinePictures: [makePicture(1)]
        });
        // Simulate PUT failed / retry state: pushed_once=1 while status stays 'pending'
        await driver.run('UPDATE "outbox" SET "pushed_once" = 1 WHERE "local_id" = ?', [created.localId]);

        const before = await snapshotDb(driver);
        const payloadBeforeStr = String(before.outbox[0]?.['payload']);
        const balancesBefore = {
            source: await computeLocalBalance(driver, ACCT_SOURCE),
            dest: await computeLocalBalance(driver, ACCT_DEST)
        };

        await expectDraftNotEditable(modifyLocalDraft(driver, makeModifyReq(created.localId, {
            type: TransactionType.Expense, // even a type-flipping attempt must roll back completely
            sourceAmount: 1
        }), [makePicture(2)]));
        await expectDraftNotEditable(deleteLocalDraft(driver, created.localId));

        const after = await snapshotDb(driver);
        expect(after).toEqual(before);
        expect(String(after.outbox[0]?.['payload'])).toBe(payloadBeforeStr); // byte-identical payload
        expect(after.transactions).toHaveLength(2); // both legs untouched
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe(balancesBefore.source);
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe(balancesBefore.dest);
    });

    it('rejects status pushed / failed / acked for both modify and delete with DRAFT_NOT_EDITABLE and unchanged state', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({ notes: 'status notes', tagIds: [TAG_3] })
        });

        for (const status of ['pushed', 'failed', 'acked']) {
            await driver.run('UPDATE "outbox" SET "status" = ?, "pushed_once" = 1 WHERE "local_id" = ?', [status, created.localId]);
            // Also test status changed while pushed_once stays 0
            await driver.run('UPDATE "outbox" SET "pushed_once" = 0 WHERE "local_id" = ?', [created.localId]);
            const before = await snapshotDb(driver);

            await expectDraftNotEditable(modifyLocalDraft(driver, makeModifyReq(created.localId)));
            await expectDraftNotEditable(deleteLocalDraft(driver, created.localId));
            expect(await snapshotDb(driver)).toEqual(before);
        }
    });

    it('rejects positive server ID, non-existent ID and malformed ID for modify and delete', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload() });
        const before = await snapshotDb(driver);

        for (const badId of ['123', '99999999', '0', '-99999999', 'not-an-id', '']) {
            await expectDraftNotEditable(modifyLocalDraft(driver, makeModifyReq(badId)));
            await expectDraftNotEditable(deleteLocalDraft(driver, badId));
        }
        expect(await snapshotDb(driver)).toEqual(before);
        expect(created.localId).toMatch(NEG_DECIMAL_RE);
    });

    it('rejects when outbox epoch differs from bumped sync_state.epoch (and recovers if epoch restored)', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload() });
        await driver.run('UPDATE "sync_state" SET "epoch" = 99 WHERE "id" = 1');

        const before = await snapshotDb(driver);
        await expectDraftNotEditable(modifyLocalDraft(driver, makeModifyReq(created.localId)));
        await expectDraftNotEditable(deleteLocalDraft(driver, created.localId));
        expect(await snapshotDb(driver)).toEqual(before);

        await driver.run('UPDATE "sync_state" SET "epoch" = 1 WHERE "id" = 1');
        await modifyLocalDraft(driver, makeModifyReq(created.localId, { sourceAmount: 42 }));
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-42');

        await deleteLocalDraft(driver, created.localId);
        expect(await readOutboxRows(driver)).toHaveLength(0);
    });

    it('rolls back cleanly on FK or static validation failure (no partial row/tag/outbox changes)', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({ tagIds: [TAG_1, TAG_2], notes: 'still here', clientSessionId: 'csid-rb' }),
            offlinePictures: [makePicture(5)]
        });
        const before = await snapshotDb(driver);

        const invalidCases: Array<Record<string, unknown>> = [
            { type: TransactionType.ModifyBalance }, // type=1 rejected like A06
            { sourceAmount: 0 }, // non-positive amount
            { sourceAmount: '-50' },
            { time: 1700000000123 }, // ms instead of seconds
            { time: 1e11 },
            { utcOffset: 999 },
            { categoryId: '0' },
            { categoryId: CAT_DELETED }, // deleted category
            { categoryId: '888888' }, // missing category
            { sourceAccountId: ACCT_DELETED }, // deleted source account
            { sourceAccountId: '777777' }, // nonexistent source account
            { type: TransactionType.Transfer, destinationAccountId: ACCT_DELETED, sourceAmount: 100, destinationAmount: 90 }, // deleted dest
            { type: TransactionType.Transfer, destinationAccountId: ACCT_SOURCE, sourceAmount: 100, destinationAmount: 90 }, // same src & dest
            { tagIds: ['not-a-tag'] }
        ];

        for (const overrides of invalidCases) {
            await expect(modifyLocalDraft(driver, makeModifyReq(created.localId, overrides))).rejects.toThrow();
            expect(await snapshotDb(driver)).toEqual(before);
        }
    });
});

// ---------------------------------------------------------------------------
// deleteLocalDraft — full cleanup, removedPictures return, Σ drop
// ---------------------------------------------------------------------------

describe('deleteLocalDraft — removes all local traces, returns pictures, updates Σ immediately', () => {
    it('deletes both transfer legs, tags, notes, picture_info, id_map and outbox row itself, returns pictures', async () => {
        // Other draft on ACCT_DEST to verify unrelated rows/balances are untouched.
        const other = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Income,
                categoryId: CAT_INCOME,
                sourceAccountId: ACCT_DEST,
                sourceAmount: 1000,
                tagIds: [TAG_3],
                notes: 'other notes',
                clientSessionId: 'csid-other'
            }),
            nowSec: 1700001100
        });

        const targetPics = [makePicture(10, false), makePicture(11, true)];
        const target = await createLocalTransaction(driver, {
            payload: makePayload({
                type: TransactionType.Transfer,
                categoryId: CAT_TRANSFER,
                sourceAccountId: ACCT_SOURCE,
                destinationAccountId: ACCT_DEST,
                sourceAmount: 4000,
                destinationAmount: 3000,
                tagIds: [TAG_1, TAG_2],
                notes: 'target notes',
                clientSessionId: 'csid-target'
            }),
            offlinePictures: targetPics,
            nowSec: 1700001200
        });
        const x1 = target.localId;
        const x2 = target.relatedLocalId;
        if (x2 === null) {
            throw new Error('expected transfer X2');
        }

        // Defensive leftovers: picture_info rows for X1 and X2, id_map rows for X1 and X2, plus unrelated id_map row.
        await insertFixture(driver, 'transaction_picture_info', {
            picture_id: '7001',
            uid: UID,
            transaction_id: x1,
            picture_extension: 'jpg'
        });
        await insertFixture(driver, 'transaction_picture_info', {
            picture_id: '7002',
            uid: UID,
            transaction_id: x2,
            picture_extension: 'png'
        });
        await insertFixture(driver, 'transaction_picture_info', {
            picture_id: '7003',
            uid: UID,
            transaction_id: other.localId,
            picture_extension: 'jpg'
        });
        await driver.run(
            'INSERT INTO "id_map" ("local_id", "server_id", "related_local_id", "related_server_id", "acked_at") VALUES (?, ?, ?, ?, ?)',
            [x1, '88001', x2, '88002', 1700001300]
        );
        await driver.run(
            'INSERT INTO "id_map" ("local_id", "server_id") VALUES (?, ?)',
            [x2, '88002']
        );
        await driver.run(
            'INSERT INTO "id_map" ("local_id", "server_id") VALUES (?, ?)',
            ['55555555', '55555555']
        );

        // Before: ACCT_SOURCE = -4000; ACCT_DEST = +1000 (other income) + 3000 (target second leg) = 4000
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-4000');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('4000');
        const seqRowsBefore = await driver.query<Record<string, unknown>>('SELECT "max_issued_seq" FROM "sync_state" WHERE "id" = 1');

        const result = await deleteLocalDraft(driver, x1);

        // removedPictures matches old offline_pictures_json items exactly (localPath & uploaded included)
        expect(result).toEqual({ removedPictures: targetPics });
        expect(result.removedPictures).toHaveLength(2);

        // transaction: neither X1 nor X2 remains; other draft row intact
        expect(await selectTxRowById(driver, x1)).toBeNull();
        expect(await selectTxRowById(driver, x2)).toBeNull();
        const remainingTx = await selectMirrorRows(driver, 'transaction');
        expect(remainingTx).toHaveLength(1);
        expect(remainingTx[0]?.['transaction_id']).toBe(other.localId);

        // transaction_tag_index: only target tags removed
        const remainingTags = await selectMirrorRows(driver, 'transaction_tag_index');
        expect(remainingTags).toHaveLength(1);
        expect(remainingTags[0]?.['transaction_id']).toBe(other.localId);
        expect(remainingTags[0]?.['tag_id']).toBe(TAG_3);

        // transaction_notes: only target notes removed
        const remainingNotes = await selectMirrorRows(driver, 'transaction_notes');
        expect(remainingNotes).toHaveLength(1);
        expect(remainingNotes[0]?.['transaction_id']).toBe(other.localId);
        expect(remainingNotes[0]?.['content']).toBe('other notes');

        // transaction_picture_info: both X1 and X2 cleaned, unrelated kept
        const remainingPics = await selectMirrorRows(driver, 'transaction_picture_info');
        expect(remainingPics).toHaveLength(1);
        expect(remainingPics[0]?.['picture_id']).toBe('7003');

        // id_map: no residue for X1 or X2
        const remainingIdMap = await driver.query<Record<string, unknown>>('SELECT * FROM "id_map" ORDER BY "local_id" ASC');
        expect(remainingIdMap.map(r => String(r['local_id']))).toEqual(['55555555']);

        // outbox: row physically deleted — NOT marked abandoned, no pending_confirm row left
        const remainingOutbox = await readOutboxRows(driver);
        expect(remainingOutbox).toHaveLength(1);
        expect(remainingOutbox[0]?.['local_id']).toBe(other.localId);
        const abandonedOrLeftover = await driver.query<Record<string, unknown>>(
            'SELECT * FROM "outbox" WHERE "local_id" = ? OR "status" = ?',
            [x1, 'abandoned']
        );
        expect(abandonedOrLeftover).toHaveLength(0);

        // sync_state.max_issued_seq untouched (high-water not rewound)
        const seqRowsAfter = await driver.query<Record<string, unknown>>('SELECT "max_issued_seq" FROM "sync_state" WHERE "id" = 1');
        expect(Number(seqRowsAfter[0]?.['max_issued_seq'])).toBe(Number(seqRowsBefore[0]?.['max_issued_seq']));

        // Local Σ drops immediately by target's contributions only
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('0');
        expect(await computeLocalBalance(driver, ACCT_DEST)).toBe('1000');
    });

    it('deletes non-transfer draft with NULL offline_pictures_json and returns empty removedPictures', async () => {
        const created = await createLocalTransaction(driver, {
            payload: makePayload({ sourceAmount: 2222, tagIds: [TAG_2], notes: 'bye' })
        });
        await driver.run('UPDATE "outbox" SET "offline_pictures_json" = NULL WHERE "local_id" = ?', [created.localId]);
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('-2222');

        const result = await deleteLocalDraft(driver, created.localId);
        expect(result).toEqual({ removedPictures: [] });
        expect(await readOutboxRows(driver)).toHaveLength(0);
        expect(await selectMirrorRows(driver, 'transaction')).toHaveLength(0);
        expect(await selectMirrorRows(driver, 'transaction_tag_index')).toHaveLength(0);
        expect(await selectMirrorRows(driver, 'transaction_notes')).toHaveLength(0);
        expect(await computeLocalBalance(driver, ACCT_SOURCE)).toBe('0');
    });

    it('handles malformed offline_pictures_json safely via parseLocalPictureItems', async () => {
        const created = await createLocalTransaction(driver, { payload: makePayload() });
        await driver.run('UPDATE "outbox" SET "offline_pictures_json" = ? WHERE "local_id" = ?', ['{not-json', created.localId]);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const result = await deleteLocalDraft(driver, created.localId);
            expect(result).toEqual({ removedPictures: [] });
        } finally {
            warnSpy.mockRestore();
        }
        expect(await readOutboxRows(driver)).toHaveLength(0);
    });
});
