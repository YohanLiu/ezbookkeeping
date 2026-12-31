import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getTableSpec } from '../../db/columns.ts';
import {
    decodeRawRowToRowData,
    encodeRowDataToParams,
    rowDataFromAckRow,
    selectAllRowsSql,
    selectRowByIdSql,
    upsertRowSql
} from '../../db/codec.ts';
import type { SqliteDriver } from '../../db/driver.ts';
import { ackKey, ackPrefix } from '../../protocol/codec.ts';
import type {
    AckEnvelope,
    AckErrorCode,
    AckFailedEnvelope,
    AckSuccessEnvelope,
    RowData
} from '../../protocol/types.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { applySingleAck } from '../applyAck.ts';
import { pullAcks } from '../pullAcks.ts';
import type { AckS3 } from '../pullAcks.ts';

const DEVICE_ID = 'dev1';
const EPOCH = 1;
const UID = '9007199254740993';

let driver: SqliteDriver;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
    driver = await createTestDriverWithSchema();
    await driver.run('UPDATE "sync_state" SET "device_id" = ?, "epoch" = ? WHERE "id" = 1', [DEVICE_ID, EPOCH]);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
    warnSpy.mockRestore();
    await driver.close?.();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fullRow(table: string, overrides: RowData = {}): RowData {
    const spec = getTableSpec(table);
    const out: RowData = {};
    for (const col of spec.columns) {
        if (Object.prototype.hasOwnProperty.call(overrides, col.name) && overrides[col.name] !== undefined) {
            out[col.name] = overrides[col.name];
            continue;
        }
        if (col.pk) {
            out[col.name] = '1';
        } else if (!col.notNull) {
            out[col.name] = null;
        } else {
            switch (col.kind) {
                case 'id':
                    out[col.name] = '0';
                    break;
                case 'int':
                    out[col.name] = 0;
                    break;
                case 'bool':
                    out[col.name] = false;
                    break;
                case 'text':
                case 'blobText':
                    out[col.name] = '';
                    break;
            }
        }
    }
    return out;
}

function canonicalRow(table: string, overrides: RowData = {}): RowData {
    return rowDataFromAckRow(table, fullRow(table, overrides));
}

async function insertMirror(table: string, overrides: RowData): Promise<RowData> {
    const row = canonicalRow(table, overrides);
    await driver.run(upsertRowSql(table), encodeRowDataToParams(table, row));
    return row;
}

async function readRow(table: string, pk: string): Promise<RowData | null> {
    const rows = await driver.query<Record<string, unknown>>(selectRowByIdSql(table), [pk]);
    const first = rows[0];
    return first ? decodeRawRowToRowData(table, first) : null;
}

async function readAll(table: string): Promise<RowData[]> {
    const rows = await driver.query<Record<string, unknown>>(selectAllRowsSql(table));
    return rows.map(r => decodeRawRowToRowData(table, r));
}

function firstRow(rows: Record<string, unknown>[]): Record<string, unknown> {
    const r = rows[0];
    if (!r) {
        throw new Error('Expected at least one row');
    }
    return r;
}

async function insertOutbox(opts: {
    seq: number;
    localId: string;
    relatedLocalId?: string | null;
    status?: string;
    pendingConfirm?: number;
    offlinePicturesJson?: string | null;
    serverId?: string | null;
}): Promise<void> {
    await driver.run(
        'INSERT INTO "outbox" ("seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", ' +
        '"status", "pushed_once", "payload", "payload_hash", "offline_pictures_json", "req_time_sec", ' +
        '"server_id", "retry_count", "pending_confirm", "created_at", "updated_at") ' +
        'VALUES (?, ?, \'create\', ?, ?, ?, ?, 1, \'{}\', \'hash0\', ?, 1700000000, ?, 0, ?, 1700000000, 1700000000)',
        [
            opts.seq,
            EPOCH,
            opts.localId,
            opts.relatedLocalId ?? null,
            `session-${opts.seq}`,
            opts.status ?? 'pushed',
            opts.offlinePicturesJson ?? null,
            opts.serverId ?? null,
            opts.pendingConfirm ?? 0
        ]
    );
}

async function readOutbox(seq: number): Promise<Record<string, unknown>> {
    const rows = await driver.query<Record<string, unknown>>(
        'SELECT "seq", "status", "local_id", "related_local_id", "server_id", "related_server_id", ' +
        '"pending_confirm", "last_error" FROM "outbox" WHERE "seq" = ?',
        [seq]
    );
    return firstRow(rows);
}

function makeSuccessAck(overrides: Partial<AckSuccessEnvelope> = {}): AckSuccessEnvelope {
    const seq = overrides.seq ?? 1;
    const localId = overrides.localId ?? '-101';
    const serverId = overrides.serverId ?? '500000000000000001';
    const base: AckSuccessEnvelope = {
        v: 1,
        epoch: EPOCH,
        deviceId: DEVICE_ID,
        seq,
        status: 'success',
        localId,
        relatedLocalId: null,
        serverId,
        relatedServerId: null,
        serverTransactionTime: 1700000005000,
        relatedServerTransactionTime: null,
        serverTagIndexIds: [],
        serverTransaction: canonicalRow('transaction', {
            transaction_id: serverId,
            uid: UID,
            transaction_time: 1700000005000,
            amount: 12345,
            comment: '服务端主腿'
        }),
        relatedServerTransaction: null,
        serverTagIndexes: [],
        serverNotes: null,
        serverPictureInfos: [],
        replayedAt: 1700000010,
        error: null
    };
    return { ...base, ...overrides };
}

function makeFailedAck(opts: {
    seq: number;
    localId: string;
    code?: AckErrorCode;
    errorCode?: number;
    message?: string;
    omitError?: boolean;
}): AckFailedEnvelope {
    const ack: AckFailedEnvelope = {
        v: 1,
        epoch: EPOCH,
        deviceId: DEVICE_ID,
        seq: opts.seq,
        status: 'failed',
        localId: opts.localId,
        relatedLocalId: null,
        serverId: null,
        relatedServerId: null,
        error: {
            code: opts.code ?? 'server_rejected',
            errorCode: opts.errorCode ?? 202001,
            message: opts.message ?? '服务端拒绝'
        }
    };
    if (opts.omitError) {
        delete ack.error;
    }
    return ack;
}

function encodeJson(value: unknown): Uint8Array {
    return new TextEncoder().encode(JSON.stringify(value));
}

function encodeText(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

function makeFakeS3(entries: Map<string, Uint8Array | null>, listKeys?: string[]) {
    const listObjects = vi.fn(async (prefix: string): Promise<{ key: string }[]> => {
        void prefix;
        const keys = listKeys ?? Array.from(entries.keys());
        return keys.map(key => ({ key }));
    });
    const getObject = vi.fn(async (key: string): Promise<{ body: Uint8Array } | null> => {
        const val = entries.get(key);
        if (val === undefined || val === null) {
            return null;
        }
        return { body: val };
    });
    const s3: AckS3 = { listObjects, getObject };
    return { s3, listObjects, getObject };
}

async function snapshotTables(): Promise<Record<string, RowData[]>> {
    const mirrorTables = [
        'transaction',
        'transaction_tag_index',
        'transaction_notes',
        'transaction_picture_info'
    ];
    const snap: Record<string, RowData[]> = {};
    for (const t of mirrorTables) {
        const rows = await readAll(t);
        snap[t] = rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    for (const t of ['outbox', 'id_map', 'offline_picture_cache', 'deferred_replay']) {
        const rows = await driver.query<RowData>(`SELECT * FROM "${t}"`);
        snap[t] = rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
    return snap;
}

// ---------------------------------------------------------------------------
// ① Branch A full re-key
// ---------------------------------------------------------------------------

describe('applySingleAck — Branch A (local temp X1 exists)', () => {
    it('① performs complete field-exact re-key of X1/X2 -> Y1/Y2 with all child tables, id_map, outbox, picture cache, and preserves deferred_replay', async () => {
        const x1 = '-101';
        const x2 = '-102';
        const y1 = '500000000000000001';
        const y2 = '500000000000000002';

        await insertMirror('transaction', {
            transaction_id: x1,
            uid: UID,
            type: 3,
            category_id: '3001',
            account_id: '4001',
            transaction_time: 1700000000123,
            timezone_utc_offset: 480,
            amount: 5000,
            related_id: x2,
            related_account_id: '4002',
            related_account_amount: 5000,
            comment: '本地临时主腿'
        });
        await insertMirror('transaction', {
            transaction_id: x2,
            uid: UID,
            type: 3,
            category_id: '3001',
            account_id: '4002',
            transaction_time: 1700000000123,
            timezone_utc_offset: 480,
            amount: -5000,
            related_id: x1,
            related_account_id: '4001',
            related_account_amount: -5000,
            comment: '本地临时第二腿'
        });
        await insertMirror('transaction_tag_index', {
            tag_index_id: '-501',
            uid: UID,
            transaction_id: x1,
            tag_id: '7001',
            transaction_time: 1700000000123
        });
        await insertMirror('transaction_tag_index', {
            tag_index_id: '-502',
            uid: UID,
            transaction_id: x2,
            tag_id: '7002',
            transaction_time: 1700000000123
        });
        await insertMirror('transaction_notes', {
            transaction_id: x1,
            uid: UID,
            content: '本地临时备注'
        });
        await insertMirror('transaction_notes', {
            transaction_id: x2,
            uid: UID,
            content: '本地第二腿临时备注'
        });
        await insertMirror('transaction_picture_info', {
            picture_id: '88801',
            uid: UID,
            transaction_id: x1,
            picture_extension: 'jpg'
        });
        await insertMirror('transaction_picture_info', {
            picture_id: '88802',
            uid: UID,
            transaction_id: x2,
            picture_extension: 'jpg'
        });

        const offlinePictures = [
            {
                key: 'staging_pictures/dev1/p1.jpg',
                sha256: 'sha1',
                ext: 'jpg',
                clientSessionId: 'session-1',
                localPath: 'offline_pictures/p1.jpg',
                uploaded: true
            },
            {
                key: 'staging_pictures/dev1/p2.png',
                sha256: 'sha2',
                ext: 'png',
                clientSessionId: 'session-1',
                localPath: 'offline_pictures/p2.png',
                uploaded: true
            }
        ];
        await insertOutbox({
            seq: 1,
            localId: x1,
            relatedLocalId: x2,
            status: 'pushed',
            pendingConfirm: 0,
            offlinePicturesJson: JSON.stringify(offlinePictures)
        });

        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "batch_key", "batch_seq", "replay_ref") VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
            [
                'transaction', y1, 'changes/000000000005-1700000005000.json', 5, 'dev1:1',
                'transaction_tag_index', '770011', 'changes/000000000005-1700000005000.json', 5, 'dev1:1'
            ]
        );
        const deferredBefore = await driver.query<RowData>('SELECT * FROM "deferred_replay" ORDER BY "record_id"');

        const mainTxInput: RowData = {
            transaction_id: y1,
            uid: UID,
            deleted: false,
            type: 3,
            category_id: '3001',
            account_id: '4001',
            transaction_time: 1700000005000,
            timezone_utc_offset: 480,
            amount: 5000,
            related_id: y2,
            related_account_id: '4002',
            related_account_amount: 5000,
            hide_amount: true,
            comment: '服务端完整主腿',
            geo_longitude: 116.397128,
            geo_latitude: 39.916527,
            created_ip: '192.0.2.10',
            scheduled_created: true,
            created_unix_time: 1700000005,
            updated_unix_time: 1700000006,
            deleted_unix_time: null
        };
        const relatedTxInput: RowData = {
            transaction_id: y2,
            uid: UID,
            deleted: false,
            type: 3,
            category_id: '3001',
            account_id: '4002',
            transaction_time: 1700000005001,
            timezone_utc_offset: 480,
            amount: -5000,
            related_id: y1,
            related_account_id: '4001',
            related_account_amount: -5000,
            hide_amount: false,
            comment: '服务端完整第二腿',
            created_ip: '192.0.2.10',
            scheduled_created: false,
            created_unix_time: 1700000005,
            updated_unix_time: 1700000005
        };
        const tagInputs: RowData[] = [
            {
                tag_index_id: '770011',
                uid: UID,
                deleted: false,
                transaction_time: 1700000005000,
                tag_id: '8001',
                transaction_id: y1,
                created_unix_time: 1700000005,
                updated_unix_time: 1700000005
            },
            {
                tag_index_id: '770012',
                uid: UID,
                deleted: false,
                transaction_time: 1700000005000,
                tag_id: '8002',
                transaction_id: y1,
                created_unix_time: 1700000005,
                updated_unix_time: 1700000005
            }
        ];
        const notesInput: RowData = {
            transaction_id: y1,
            uid: UID,
            deleted: false,
            content: '中文备注🎉\n第二行\u0000NUL结尾',
            created_unix_time: 1700000005,
            updated_unix_time: 1700000005
        };
        const picInputs: RowData[] = [
            {
                uid: UID,
                deleted: false,
                transaction_id: y1,
                picture_id: '990001',
                picture_extension: 'jpg',
                created_ip: '192.0.2.10',
                created_unix_time: 1700000005,
                updated_unix_time: 1700000005
            },
            {
                uid: UID,
                deleted: false,
                transaction_id: y1,
                picture_id: '990002',
                picture_extension: 'png',
                created_ip: '192.0.2.10',
                created_unix_time: 1700000005,
                updated_unix_time: 1700000005
            }
        ];

        const ack = makeSuccessAck({
            seq: 1,
            localId: x1,
            relatedLocalId: x2,
            serverId: y1,
            relatedServerId: y2,
            serverTransactionTime: 1700000005000,
            relatedServerTransactionTime: 1700000005001,
            serverTagIndexIds: ['770011', '770012'],
            serverTransaction: fullRow('transaction', mainTxInput),
            relatedServerTransaction: fullRow('transaction', relatedTxInput),
            serverTagIndexes: tagInputs.map(t => fullRow('transaction_tag_index', t)),
            serverNotes: fullRow('transaction_notes', notesInput),
            serverPictureInfos: picInputs.map(p => fullRow('transaction_picture_info', p))
        });

        const onBalanceChanged = vi.fn();
        const onDepsBalanceChanged = vi.fn();
        const result = await applySingleAck(driver, ack, {
            fileStore: { dummy: true },
            onBalanceChanged,
            deps: { onBalanceChanged: onDepsBalanceChanged }
        });

        expect(result).toBe('rekeyed');
        expect(onBalanceChanged).toHaveBeenCalledTimes(1);
        expect(onDepsBalanceChanged).toHaveBeenCalledTimes(1);

        // Temp X1 / X2 and temp child rows all gone.
        expect(await readRow('transaction', x1)).toBeNull();
        expect(await readRow('transaction', x2)).toBeNull();
        expect(await readRow('transaction_tag_index', '-501')).toBeNull();
        expect(await readRow('transaction_tag_index', '-502')).toBeNull();
        expect(await readRow('transaction_notes', x1)).toBeNull();
        expect(await readRow('transaction_notes', x2)).toBeNull();
        expect(await readRow('transaction_picture_info', '88801')).toBeNull();
        expect(await readRow('transaction_picture_info', '88802')).toBeNull();

        // Server rows field-by-field deep equal ack RowData.
        expect(await readRow('transaction', y1)).toEqual(canonicalRow('transaction', mainTxInput));
        expect(await readRow('transaction', y2)).toEqual(canonicalRow('transaction', relatedTxInput));
        expect(await readAll('transaction')).toHaveLength(2);
        expect(await readRow('transaction_tag_index', '770011')).toEqual(canonicalRow('transaction_tag_index', tagInputs[0] ?? {}));
        expect(await readRow('transaction_tag_index', '770012')).toEqual(canonicalRow('transaction_tag_index', tagInputs[1] ?? {}));
        expect(await readAll('transaction_tag_index')).toHaveLength(2);
        expect(await readRow('transaction_notes', y1)).toEqual(canonicalRow('transaction_notes', notesInput));
        expect(await readAll('transaction_notes')).toHaveLength(1);
        expect(await readRow('transaction_picture_info', '990001')).toEqual(canonicalRow('transaction_picture_info', picInputs[0] ?? {}));
        expect(await readRow('transaction_picture_info', '990002')).toEqual(canonicalRow('transaction_picture_info', picInputs[1] ?? {}));
        expect(await readAll('transaction_picture_info')).toHaveLength(2);

        // id_map mappings (main + secondary leg row) with final DB transaction_time values.
        const idMapMainRows = await driver.query<RowData>(
            'SELECT * FROM "id_map" WHERE "local_id" = ?',
            [x1]
        );
        const idMapMain = firstRow(idMapMainRows);
        expect(idMapMain['server_id']).toBe(y1);
        expect(idMapMain['related_local_id']).toBe(x2);
        expect(idMapMain['related_server_id']).toBe(y2);
        expect(idMapMain['server_transaction_time']).toBe(1700000005000);
        expect(idMapMain['related_server_transaction_time']).toBe(1700000005001);
        expect(typeof idMapMain['acked_at']).toBe('number');

        const idMapSecond = firstRow(await driver.query<RowData>('SELECT * FROM "id_map" WHERE "local_id" = ?', [x2]));
        expect(idMapSecond['server_id']).toBe(y2);
        expect(idMapSecond['server_transaction_time']).toBe(1700000005001);

        // outbox updated.
        const outbox = await readOutbox(1);
        expect(outbox['status']).toBe('acked');
        expect(outbox['server_id']).toBe(y1);
        expect(outbox['related_server_id']).toBe(y2);
        expect(outbox['pending_confirm']).toBe(1);
        expect(outbox['last_error']).toBeNull();

        // offline_picture_cache paired by declared index.
        const cacheRows = await driver.query<RowData>(
            'SELECT "picture_id", "local_file_uri" FROM "offline_picture_cache" ORDER BY "picture_id"'
        );
        expect(cacheRows).toHaveLength(2);
        expect(cacheRows[0]?.['picture_id']).toBe('990001');
        expect(cacheRows[0]?.['local_file_uri']).toBe('offline_pictures/p1.jpg');
        expect(cacheRows[1]?.['picture_id']).toBe('990002');
        expect(cacheRows[1]?.['local_file_uri']).toBe('offline_pictures/p2.png');

        // deferred_replay rows untouched.
        const deferredAfter = await driver.query<RowData>('SELECT * FROM "deferred_replay" ORDER BY "record_id"');
        expect(deferredAfter).toEqual(deferredBefore);
    });

    it('Branch A same-version pre-existing Y1: preserves local Y1 & 2 newer tags & notes, fills only missing rows', async () => {
        const x1 = '-111';
        const y1 = '500000000000000011';
        const t = 1700000007000;

        await insertMirror('transaction', {
            transaction_id: x1,
            uid: UID,
            transaction_time: 1700000001000,
            comment: '临时行'
        });
        await insertMirror('transaction_tag_index', {
            tag_index_id: '-601',
            uid: UID,
            transaction_id: x1,
            tag_id: '7001',
            transaction_time: 1700000001000
        });

        const localY1 = await insertMirror('transaction', {
            transaction_id: y1,
            uid: UID,
            transaction_time: t,
            comment: 'changes已先落库的备注',
            created_ip: '198.51.100.20',
            updated_unix_time: 1700000007
        });
        const localTag1 = await insertMirror('transaction_tag_index', {
            tag_index_id: '880001',
            uid: UID,
            transaction_id: y1,
            tag_id: '9001',
            transaction_time: t
        });
        const localTag2 = await insertMirror('transaction_tag_index', {
            tag_index_id: '880002',
            uid: UID,
            transaction_id: y1,
            tag_id: '9002',
            transaction_time: t
        });
        const localNotes = await insertMirror('transaction_notes', {
            transaction_id: y1,
            uid: UID,
            content: 'changes已更新的备注内容'
        });

        const ack = makeSuccessAck({
            seq: 2,
            localId: x1,
            serverId: y1,
            serverTransaction: fullRow('transaction', {
                transaction_id: y1,
                uid: UID,
                transaction_time: t,
                comment: 'ack快照里的旧备注',
                created_ip: '192.0.2.1'
            }),
            serverTagIndexes: [
                fullRow('transaction_tag_index', {
                    tag_index_id: '880001',
                    uid: UID,
                    transaction_id: y1,
                    tag_id: '1111',
                    transaction_time: t
                }),
                fullRow('transaction_tag_index', {
                    tag_index_id: '880099',
                    uid: UID,
                    transaction_id: y1,
                    tag_id: '9999',
                    transaction_time: t
                })
            ],
            serverNotes: fullRow('transaction_notes', {
                transaction_id: y1,
                uid: UID,
                content: 'ack旧备注内容'
            })
        });
        await insertOutbox({ seq: 2, localId: x1, status: 'pushed' });

        const result = await applySingleAck(driver, ack);

        expect(result).toBe('rekeyed');
        expect(await readRow('transaction', x1)).toBeNull();
        expect(await readRow('transaction_tag_index', '-601')).toBeNull();
        expect(await readRow('transaction', y1)).toEqual(localY1);
        expect(await readRow('transaction_tag_index', '880001')).toEqual(localTag1);
        expect(await readRow('transaction_tag_index', '880002')).toEqual(localTag2);
        expect(await readRow('transaction_notes', y1)).toEqual(localNotes);
        // Missing tag_index row is filled via INSERT OR IGNORE.
        const filledTag = await readRow('transaction_tag_index', '880099');
        expect(filledTag).not.toBeNull();
        expect(filledTag?.['tag_id']).toBe('9999');
    });

    it('Branch A pre-existing Y1 with different (older) transaction_time: overwrites with ack server row', async () => {
        const x1 = '-113';
        const y1 = '500000000000000013';
        await insertMirror('transaction', { transaction_id: x1, uid: UID, transaction_time: 1700000001000 });
        await insertMirror('transaction', {
            transaction_id: y1,
            uid: UID,
            transaction_time: 1700000001000,
            comment: '旧版本本地行'
        });
        await insertOutbox({ seq: 3, localId: x1, status: 'pushed' });

        const ackMain = fullRow('transaction', {
            transaction_id: y1,
            uid: UID,
            transaction_time: 1700000008000,
            comment: 'ack覆盖的新版本'
        });
        const ack = makeSuccessAck({
            seq: 3,
            localId: x1,
            serverId: y1,
            serverTransaction: ackMain
        });
        const result = await applySingleAck(driver, ack);

        expect(result).toBe('rekeyed');
        expect(await readRow('transaction', y1)).toEqual(canonicalRow('transaction', ackMain));
        expect(await readRow('transaction', x1)).toBeNull();
        const mapRow = firstRow(await driver.query<RowData>('SELECT * FROM "id_map" WHERE "local_id" = ?', [x1]));
        expect(mapRow['server_transaction_time']).toBe(1700000008000);
    });

    it('fills omitted columns on partial ack RowData without throwing (nullable -> null, notNull -> default)', async () => {
        const x1 = '-114';
        const y1 = '500000000000000014';
        await insertMirror('transaction', { transaction_id: x1, uid: UID });
        await insertOutbox({ seq: 4, localId: x1, status: 'pushed' });

        const partialMain = fullRow('transaction', {
            transaction_id: y1,
            uid: UID,
            transaction_time: 1700000009000
        });
        delete partialMain['created_ip'];
        delete partialMain['scheduled_created'];
        delete partialMain['comment'];

        const ack = makeSuccessAck({
            seq: 4,
            localId: x1,
            serverId: y1,
            serverTransaction: partialMain
        });
        const result = await applySingleAck(driver, ack);
        expect(result).toBe('rekeyed');

        const row = await readRow('transaction', y1);
        expect(row).not.toBeNull();
        expect(row?.['created_ip']).toBeNull();
        expect(row?.['scheduled_created']).toBeNull();
        expect(row?.['comment']).toBe('');
        expect(row?.['transaction_time']).toBe(1700000009000);
    });
});

// ---------------------------------------------------------------------------
// ② Branch B
// ---------------------------------------------------------------------------

describe('applySingleAck — Branch B (local temp X1 absent)', () => {
    it('② preserves pre-existing Y1 and its 2 newer tags/notes/pictures, fills missing Y2 and child rows, writes id_map with final local transaction_time', async () => {
        const x1 = '-121';
        const x2 = '-122';
        const y1 = '500000000000000021';
        const y2 = '500000000000000022';

        const localY1 = await insertMirror('transaction', {
            transaction_id: y1,
            uid: UID,
            transaction_time: 1700000010000,
            comment: 'bootstrap快照中的较新版本',
            created_ip: '203.0.113.5'
        });
        const localTagA = await insertMirror('transaction_tag_index', {
            tag_index_id: '660001',
            uid: UID,
            transaction_id: y1,
            tag_id: '101',
            transaction_time: 1700000010000
        });
        const localTagB = await insertMirror('transaction_tag_index', {
            tag_index_id: '660002',
            uid: UID,
            transaction_id: y1,
            tag_id: '102',
            transaction_time: 1700000010000
        });
        const localNotes = await insertMirror('transaction_notes', {
            transaction_id: y1,
            uid: UID,
            content: '本地已存在的notes'
        });
        const localPic = await insertMirror('transaction_picture_info', {
            picture_id: '550001',
            uid: UID,
            transaction_id: y1,
            picture_extension: 'webp'
        });

        await insertOutbox({ seq: 12, localId: x1, relatedLocalId: x2, status: 'pushed' });

        const ackRelated = fullRow('transaction', {
            transaction_id: y2,
            uid: UID,
            transaction_time: 1700000009001,
            related_id: y1,
            comment: '补缺第二腿'
        });
        const ackMissingTag = {
            tag_index_id: '660003',
            uid: UID,
            deleted: false,
            transaction_id: y1,
            tag_id: '103',
            transaction_time: 1700000010000
        };
        const ackPic2 = {
            uid: UID,
            deleted: false,
            transaction_id: y1,
            picture_id: '550002',
            picture_extension: 'png',
            created_ip: null,
            created_unix_time: 1700000009,
            updated_unix_time: 1700000009
        };

        const ack = makeSuccessAck({
            seq: 12,
            localId: x1,
            relatedLocalId: x2,
            serverId: y1,
            relatedServerId: y2,
            serverTransaction: fullRow('transaction', {
                transaction_id: y1,
                uid: UID,
                transaction_time: 1700000009000,
                comment: 'ack旧版本备注'
            }),
            relatedServerTransaction: ackRelated,
            serverTagIndexes: [
                fullRow('transaction_tag_index', {
                    tag_index_id: '660001',
                    uid: UID,
                    transaction_id: y1,
                    tag_id: '999',
                    transaction_time: 1700000009000
                }),
                fullRow('transaction_tag_index', ackMissingTag)
            ],
            serverNotes: fullRow('transaction_notes', {
                transaction_id: y1,
                uid: UID,
                content: 'ack旧notes'
            }),
            serverPictureInfos: [
                fullRow('transaction_picture_info', {
                    picture_id: '550001',
                    uid: UID,
                    transaction_id: y1,
                    picture_extension: 'jpg'
                }),
                fullRow('transaction_picture_info', ackPic2)
            ]
        });

        const result = await applySingleAck(driver, ack);
        expect(result).toBe('rekeyed');

        expect(await readRow('transaction', y1)).toEqual(localY1);
        expect(await readRow('transaction_tag_index', '660001')).toEqual(localTagA);
        expect(await readRow('transaction_tag_index', '660002')).toEqual(localTagB);
        expect(await readRow('transaction_notes', y1)).toEqual(localNotes);
        expect(await readRow('transaction_picture_info', '550001')).toEqual(localPic);

        // Missing rows filled.
        expect(await readRow('transaction', y2)).toEqual(canonicalRow('transaction', ackRelated));
        expect(await readRow('transaction_tag_index', '660003')).toEqual(canonicalRow('transaction_tag_index', ackMissingTag));
        expect(await readRow('transaction_picture_info', '550002')).toEqual(canonicalRow('transaction_picture_info', ackPic2));

        // id_map uses actual local Y1 transaction_time (1700000010000), NOT ack's older 1700000009000.
        const mapMain = firstRow(await driver.query<RowData>('SELECT * FROM "id_map" WHERE "local_id" = ?', [x1]));
        expect(mapMain['server_id']).toBe(y1);
        expect(mapMain['server_transaction_time']).toBe(1700000010000);
        const mapSecond = firstRow(await driver.query<RowData>('SELECT * FROM "id_map" WHERE "local_id" = ?', [x2]));
        expect(mapSecond['server_id']).toBe(y2);

        const outbox = await readOutbox(12);
        expect(outbox['status']).toBe('acked');
        expect(outbox['pending_confirm']).toBe(1);
        expect(outbox['server_id']).toBe(y1);
        expect(outbox['related_server_id']).toBe(y2);
    });

    it('Branch B with neither X1 nor Y1 locally inserts full ack rows', async () => {
        const x1 = '-123';
        const y1 = '500000000000000023';
        await insertOutbox({ seq: 13, localId: x1, status: 'pushed', pendingConfirm: 1 });

        const ackTag = fullRow('transaction_tag_index', {
            tag_index_id: '661001',
            uid: UID,
            transaction_id: y1,
            tag_id: '501',
            transaction_time: 1700000005000
        });
        const ack = makeSuccessAck({
            seq: 13,
            localId: x1,
            serverId: y1,
            serverTagIndexes: [ackTag],
            serverNotes: fullRow('transaction_notes', {
                transaction_id: y1,
                uid: UID,
                content: '重建落库备注'
            })
        });

        const result = await applySingleAck(driver, ack);
        expect(result).toBe('rekeyed');
        expect(await readRow('transaction', y1)).toEqual(canonicalRow('transaction', ack['serverTransaction'] as RowData));
        expect(await readRow('transaction_tag_index', '661001')).toEqual(canonicalRow('transaction_tag_index', ackTag));
        expect(await readRow('transaction_notes', y1)).not.toBeNull();
        expect((await readOutbox(13))['status']).toBe('acked');
    });
});

// ---------------------------------------------------------------------------
// ③ Idempotency & re-receipt
// ---------------------------------------------------------------------------

describe('idempotency, terminal states, and pullAcks isolation/ordering', () => {
    it('③ repeated applySingleAck returns skipped, preserves pending_confirm=1 AND pending_confirm=0, never duplicates rows, and never overwrites abandoned', async () => {
        const x1 = '-131';
        const y1 = '500000000000000031';
        await insertMirror('transaction', { transaction_id: x1, uid: UID, transaction_time: 1700000000123 });
        await insertOutbox({ seq: 31, localId: x1, status: 'pushed', pendingConfirm: 0 });

        const ack = makeSuccessAck({ seq: 31, localId: x1, serverId: y1 });
        const onBalanceChanged = vi.fn();

        expect(await applySingleAck(driver, ack, { onBalanceChanged })).toBe('rekeyed');
        expect((await readOutbox(31))['pending_confirm']).toBe(1);
        expect(onBalanceChanged).toHaveBeenCalledTimes(1);

        // Re-receipt while pending_confirm is still 1 -> skipped, stays 1.
        expect(await applySingleAck(driver, ack, { onBalanceChanged })).toBe('skipped');
        expect((await readOutbox(31))['pending_confirm']).toBe(1);
        expect((await readOutbox(31))['status']).toBe('acked');
        expect(await readAll('transaction')).toHaveLength(1);

        // Simulate PUT confirm success clearing pending_confirm -> 0; re-receipt must NOT reset it to 1.
        await driver.run('UPDATE "outbox" SET "pending_confirm" = 0 WHERE "seq" = ?', [31]);
        expect(await applySingleAck(driver, ack, { onBalanceChanged })).toBe('skipped');
        expect((await readOutbox(31))['pending_confirm']).toBe(0);
        expect((await readOutbox(31))['status']).toBe('acked');
        expect(await readRow('transaction', y1)).toEqual(canonicalRow('transaction', ack.serverTransaction));
        expect(onBalanceChanged).toHaveBeenCalledTimes(1);

        // Abandoned rows are never touched by success or failure acks.
        await insertOutbox({ seq: 32, localId: '-132', status: 'abandoned', pendingConfirm: 0 });
        expect(await applySingleAck(driver, makeSuccessAck({ seq: 32, localId: '-132', serverId: '500000000000000032' }))).toBe('ignored');
        expect(await applySingleAck(driver, makeFailedAck({ seq: 32, localId: '-132' }))).toBe('ignored');
        expect((await readOutbox(32))['status']).toBe('abandoned');
        expect((await readOutbox(32))['pending_confirm']).toBe(0);
    });

    it('allows failed outbox to upgrade to acked on a later success ack', async () => {
        const x1 = '-133';
        const y1 = '500000000000000033';
        await insertMirror('transaction', { transaction_id: x1, uid: UID });
        await insertOutbox({ seq: 33, localId: x1, status: 'failed', pendingConfirm: 1 });
        await driver.run('UPDATE "outbox" SET "last_error" = ? WHERE "seq" = ?', ['{"code":"server_rejected"}', 33]);

        const result = await applySingleAck(driver, makeSuccessAck({ seq: 33, localId: x1, serverId: y1 }));
        expect(result).toBe('rekeyed');
        const row = await readOutbox(33);
        expect(row['status']).toBe('acked');
        expect(row['last_error']).toBeNull();
        expect(row['pending_confirm']).toBe(1);
        expect(await readRow('transaction', x1)).toBeNull();
        expect(await readRow('transaction', y1)).not.toBeNull();
    });

    it('③⑥ pullAcks sorts numerically (seq 2 before 10 despite scrambled LIST), skips bad JSON/null object/invalid keys, continues later seqs, and returns exact counters', async () => {
        // Prepare outbox + local rows for seq 2, 3, 10 (rekeyable), seq 9 already acked, seq 8 pushed (will fail).
        await insertMirror('transaction', { transaction_id: '-202', uid: UID });
        await insertOutbox({ seq: 2, localId: '-202', status: 'pushed' });

        await insertMirror('transaction', { transaction_id: '-203', uid: UID, comment: 'seq3本地临时行' });
        await insertOutbox({ seq: 3, localId: '-203', status: 'pushed' });

        await insertOutbox({ seq: 8, localId: '-208', status: 'pushed' });
        await insertMirror('transaction', { transaction_id: '-208', uid: UID });

        await insertOutbox({ seq: 9, localId: '-209', status: 'acked', pendingConfirm: 0, serverId: '500000000000000109' });

        await insertMirror('transaction', { transaction_id: '-210', uid: UID });
        await insertOutbox({ seq: 10, localId: '-210', status: 'pushed' });

        const key2 = ackKey(DEVICE_ID, 2);
        const key3 = ackKey(DEVICE_ID, 3);
        const key6 = ackKey(DEVICE_ID, 6);
        const key7 = ackKey(DEVICE_ID, 7);
        const key8 = ackKey(DEVICE_ID, 8);
        const key9 = ackKey(DEVICE_ID, 9);
        const key10 = ackKey(DEVICE_ID, 10);
        const badShortKey = `acks/${DEVICE_ID}/10.json`;
        const badExtKey = `acks/${DEVICE_ID}/000000000011.txt`;
        const otherDeviceKey = ackKey('otherdev', 12);
        const nestedKey = `acks/${DEVICE_ID}/sub/000000000013.json`;

        const entries = new Map<string, Uint8Array | null>([
            [key2, encodeJson(makeSuccessAck({
                seq: 2,
                localId: '-202',
                serverId: '500000000000000102',
                serverTransaction: fullRow('transaction', { transaction_id: '500000000000000102', uid: UID, transaction_time: 1700000002000 })
            }))],
            [key3, encodeText('{ this is NOT valid JSON ...')],
            // key6 intentionally absent / null body -> deleted between LIST and GET
            [key6, null],
            // seq 7 has valid ack JSON but NO local outbox row -> 'ignored'
            [key7, encodeJson(makeSuccessAck({ seq: 7, localId: '-207', serverId: '500000000000000107' }))],
            [key8, encodeJson(makeFailedAck({ seq: 8, localId: '-208', code: 'before_balance_modification', errorCode: 202104, message: 'before balance failed' }))],
            [key9, encodeJson(makeSuccessAck({ seq: 9, localId: '-209', serverId: '500000000000000109' }))],
            [key10, encodeJson(makeSuccessAck({
                seq: 10,
                localId: '-210',
                serverId: '500000000000000110',
                serverTransaction: fullRow('transaction', { transaction_id: '500000000000000110', uid: UID, transaction_time: 1700000010000 })
            }))],
            [badShortKey, encodeJson(makeSuccessAck({ seq: 14, localId: '-214', serverId: '500000000000000114' }))],
            [badExtKey, encodeJson(makeSuccessAck({ seq: 11, localId: '-211', serverId: '500000000000000111' }))],
            [otherDeviceKey, encodeJson(makeSuccessAck({ seq: 12, localId: '-212', serverId: '500000000000000112' }))],
            [nestedKey, encodeJson(makeSuccessAck({ seq: 13, localId: '-213', serverId: '500000000000000113' }))]
        ]);

        // Deliberately scrambled array order (10 first, 2 near end); invalid/other-device keys mixed in.
        const scrambledList = [
            key10,
            otherDeviceKey,
            key9,
            key3,
            badExtKey,
            key6,
            key2,
            badShortKey,
            key7,
            key8,
            nestedKey
        ];
        const { s3, listObjects, getObject } = makeFakeS3(entries, scrambledList);
        const onBalanceChanged = vi.fn();

        const summary = await pullAcks(driver, s3, { deviceId: DEVICE_ID, onBalanceChanged });

        expect(summary).toEqual({ rekeyed: 2, skipped: 1, failedMarked: 1, ignored: 1 });
        expect(listObjects).toHaveBeenCalledTimes(1);
        expect(listObjects.mock.calls[0]?.[0]).toBe(ackPrefix(DEVICE_ID));

        // getObject called only for valid keys of this device, in strict numeric seq order: 2, 3, 6, 7, 8, 9, 10.
        const fetchedKeys = getObject.mock.calls.map(c => c[0]);
        expect(fetchedKeys).toEqual([key2, key3, key6, key7, key8, key9, key10]);

        // SQLite rowid insertion order proves applySingleAck executed seq=2 before seq=10.
        const insertedIds = (await driver.query<RowData>(
            'SELECT CAST("transaction_id" AS TEXT) AS "tid" FROM "transaction" WHERE "transaction_id" > 0 ORDER BY "rowid" ASC'
        )).map(r => r['tid']);
        expect(insertedIds).toEqual(['500000000000000102', '500000000000000110']);

        // Bad JSON seq=3 left its local temp row completely untouched.
        const seq3Temp = await readRow('transaction', '-203');
        expect(seq3Temp?.['comment']).toBe('seq3本地临时行');
        expect((await readOutbox(3))['status']).toBe('pushed');
        expect(warnSpy).toHaveBeenCalled();

        // seq=7 had no outbox -> ignored, never inserted into transaction.
        expect(await readRow('transaction', '500000000000000107')).toBeNull();
        expect(await readRow('transaction', '500000000000000114')).toBeNull();

        // seq=8 failure marked failed without deleting X1; seq=9 stayed acked with pending_confirm=0.
        expect((await readOutbox(8))['status']).toBe('failed');
        expect(await readRow('transaction', '-208')).not.toBeNull();
        expect((await readOutbox(9))['pending_confirm']).toBe(0);
        expect(onBalanceChanged).toHaveBeenCalledTimes(2);

        // Outer subsequent changes not blocked: subsequent larger seq applied (already proven by seq=10 above).
        const seq10Row = await readRow('transaction', '500000000000000110');
        expect(seq10Row?.['transaction_time']).toBe(1700000010000);
    });

    it('pullAcks propagates top-level listObjects failure (network-level failure rejects whole call)', async () => {
        const s3: AckS3 = {
            listObjects: vi.fn(async () => {
                throw new Error('network offline');
            }),
            getObject: vi.fn(async () => null)
        };
        await expect(pullAcks(driver, s3, { deviceId: DEVICE_ID })).rejects.toThrow('network offline');
        expect(s3.getObject).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// ④ Failure ack branch
// ---------------------------------------------------------------------------

describe('applySingleAck — failure acks', () => {
    it('④ marks pushed -> failed with pending_confirm=1 and structured last_error, keeps X1 & child rows; abandoned stays abandoned', async () => {
        await insertMirror('transaction', { transaction_id: '-141', uid: UID, comment: '保留我', transaction_time: 1700000000123 });
        await insertMirror('transaction_tag_index', {
            tag_index_id: '-701',
            uid: UID,
            transaction_id: '-141',
            tag_id: '7001',
            transaction_time: 1700000000123
        });
        await insertMirror('transaction_notes', { transaction_id: '-141', uid: UID, content: '本地notes保留' });
        await insertOutbox({ seq: 41, localId: '-141', status: 'pushed', pendingConfirm: 0 });

        const x1Before = await readRow('transaction', '-141');
        const onBalanceChanged = vi.fn();

        const failedAck = makeFailedAck({
            seq: 41,
            localId: '-141',
            code: 'picture_upload_rejected',
            errorCode: 202099,
            message: '图片格式不被支持'
        });
        expect(await applySingleAck(driver, failedAck, { onBalanceChanged })).toBe('failedMarked');

        const outbox = await readOutbox(41);
        expect(outbox['status']).toBe('failed');
        expect(outbox['pending_confirm']).toBe(1);
        expect(typeof outbox['last_error']).toBe('string');
        expect(JSON.parse(String(outbox['last_error']))).toEqual({
            code: 'picture_upload_rejected',
            errorCode: 202099,
            message: '图片格式不被支持'
        });
        expect(await readRow('transaction', '-141')).toEqual(x1Before);
        expect(await readRow('transaction_tag_index', '-701')).not.toBeNull();
        expect(await readRow('transaction_notes', '-141')).not.toBeNull();
        expect(onBalanceChanged).not.toHaveBeenCalled();

        // Missing error object falls back to defaults.
        await insertOutbox({ seq: 42, localId: '-142', status: 'pushed' });
        expect(await applySingleAck(driver, makeFailedAck({ seq: 42, localId: '-142', omitError: true }))).toBe('failedMarked');
        expect(JSON.parse(String((await readOutbox(42))['last_error']))).toEqual({
            code: 'server_rejected',
            errorCode: 0,
            message: ''
        });

        // Already abandoned -> stays abandoned even on failed ack.
        await insertOutbox({ seq: 43, localId: '-143', status: 'abandoned', pendingConfirm: 0 });
        expect(await applySingleAck(driver, makeFailedAck({ seq: 43, localId: '-143' }))).toBe('ignored');
        expect((await readOutbox(43))['status']).toBe('abandoned');
        expect((await readOutbox(43))['last_error']).toBeNull();

        // Already acked -> skipped on failed ack.
        await insertOutbox({ seq: 44, localId: '-144', status: 'acked', pendingConfirm: 0, serverId: '500000000000000044' });
        expect(await applySingleAck(driver, makeFailedAck({ seq: 44, localId: '-144' }))).toBe('skipped');
        expect((await readOutbox(44))['status']).toBe('acked');

        // status='success' without serverId is treated as failure branch (spec: status !== success || !serverId).
        await insertOutbox({ seq: 45, localId: '-145', status: 'pushed' });
        const noServerIdAck: AckEnvelope = { ...makeSuccessAck({ seq: 45, localId: '-145' }), serverId: '' };
        expect(await applySingleAck(driver, noServerIdAck)).toBe('failedMarked');
        expect((await readOutbox(45))['status']).toBe('failed');
    });
});

// ---------------------------------------------------------------------------
// ⑤ Mismatch / invalid inputs -> ignored & 0 DB changes
// ---------------------------------------------------------------------------

describe('applySingleAck — entry guards & rollback atomicity', () => {
    it('⑤ returns ignored with ZERO DB changes on deviceId mismatch, epoch mismatch, missing outbox, localId mismatch, or malformed ack', async () => {
        await insertMirror('transaction', { transaction_id: '-151', uid: UID, comment: '原始本地行', transaction_time: 1700000000123 });
        await insertMirror('transaction_tag_index', {
            tag_index_id: '-751',
            uid: UID,
            transaction_id: '-151',
            tag_id: '7001',
            transaction_time: 1700000000123
        });
        await insertOutbox({ seq: 51, localId: '-151', status: 'pushed', pendingConfirm: 0 });

        const before = await snapshotTables();
        expect((before['transaction'] ?? []).length).toBeGreaterThan(0);
        expect((before['outbox'] ?? []).length).toBeGreaterThan(0);
        const onBalanceChanged = vi.fn();

        const cases: AckEnvelope[] = [
            makeSuccessAck({ seq: 51, localId: '-151', deviceId: 'not-my-device' }),
            makeSuccessAck({ seq: 51, localId: '-151', epoch: EPOCH + 1 }),
            makeSuccessAck({ seq: 9999, localId: '-151' }),
            { ...makeFailedAck({ seq: 51, localId: '-151', code: 'auth_error' }), deviceId: 'another-device' },
            // localId mismatch on success ack: must roll back with 0 partial writes.
            makeSuccessAck({ seq: 51, localId: '-999', serverId: '500000000000000199' })
        ];

        for (const ack of cases) {
            expect(await applySingleAck(driver, ack, { onBalanceChanged })).toBe('ignored');
            expect(await snapshotTables()).toEqual(before);
        }

        // Malformed non-object / missing numeric seq.
        const malformed = [
            null,
            'not-an-object',
            42,
            { ...makeSuccessAck({ seq: 51, localId: '-151' }), seq: '51' },
            { ...makeSuccessAck({ seq: 51, localId: '-151' }), seq: undefined }
        ];
        for (const bad of malformed) {
            expect(await applySingleAck(driver, bad as unknown as AckEnvelope)).toBe('ignored');
            expect(await snapshotTables()).toEqual(before);
        }

        expect(onBalanceChanged).not.toHaveBeenCalled();
    });

    it('sync_state missing row (never initialized) -> ignored', async () => {
        await driver.run('DELETE FROM "sync_state" WHERE "id" = 1');
        await insertOutbox({ seq: 61, localId: '-161', status: 'pushed' });
        const outboxBefore = await readOutbox(61);
        expect(await applySingleAck(driver, makeSuccessAck({ seq: 61, localId: '-161' }))).toBe('ignored');
        expect(await readOutbox(61)).toEqual(outboxBefore);
    });
});
