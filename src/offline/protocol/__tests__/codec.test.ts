import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isOfflineMode } from '../../env';
import {
    ACK_ERROR_CODES,
    DEFAULT_ROOT_PREFIX,
    MIRROR_TABLE_NAMES,
    PROTOCOL_V,
    SCHEMA_VERSION,
} from '../types';
import type {
    AckEnvelope,
    AckError,
    AckErrorCode,
    BootstrapEnvelope,
    ChangeEnvelope,
    ChangeRow,
    ConfirmEnvelope,
    DaemonStateFile,
    DeviceStateFile,
    InboxCommand,
    Manifest,
    MirrorTableName,
    OfflinePictureLocalItem,
    OfflinePictureRef,
    OutboxEnvelope,
    RowData,
    RowTag,
} from '../types';
import {
    DAEMON_STATE_KEY,
    MANIFEST_KEY,
    ROW_IDENTITY_SEPARATOR,
    ackKey,
    ackPrefix,
    bootstrapKey,
    bootstrapPrefix,
    canonicalJson,
    changesKey,
    changesPrefix,
    confirmKey,
    confirmPrefix,
    daemonStateKey,
    deviceStateKey,
    deviceStatePrefix,
    manifestKey,
    outboxKey,
    outboxPrefix,
    parseAckKey,
    parseBootstrapKey,
    parseChangesKey,
    parseConfirmKey,
    parseDeviceStateKey,
    parseOutboxKey,
    parseReplayRef,
    parseRowIdentityKey,
    parseRowKey,
    parseStagingPictureKey,
    relOutboxKey,
    rowIdentityKey,
    rowKey,
    sha256Hex,
    sha256HexSync,
    stagingPictureKey,
    stagingPicturePrefix,
    validateDeviceId,
} from '../codec';

function nodeSha256Hex(data: Uint8Array | string): string {
    return createHash('sha256').update(data).digest('hex');
}

function makeBytes(length: number, seed = 1): Uint8Array {
    const out = new Uint8Array(length);
    let s = seed >>> 0;
    for (let i = 0; i < length; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        out[i] = (s >>> 24) & 0xff;
    }
    return out;
}

/**
 * Fixed cross-language golden fixture for Go P04 (`canonicalJSON`) and TS A01 (`canonicalJson`).
 * Contains unsorted keys at multiple depths, arrays, Chinese + emoji, `<>&` characters, negative
 * integers, booleans, `null`, and a `<`-prefixed key.
 */
export const GOLDEN_INPUT = {
    zeta: 'last',
    alpha: {
        z: [3, 2, 1, null, true, false],
        a: '中文测试 🚀🎉 <tag> & "quotes"',
        m: -42,
    },
    list: ['b', 'a', { k2: 2, k1: 1 }],
    negative: -123456789,
    zero: 0,
    flags: [true, false],
    '<html>': 'a<b && c>d',
    nothing: null,
};

/** Hand-written canonical JSON string expected from `canonicalJson(GOLDEN_INPUT)`. */
export const GOLDEN_CANONICAL_JSON = '{"<html>":"a<b && c>d","alpha":{"a":"中文测试 🚀🎉 <tag> & \\"quotes\\"","m":-42,"z":[3,2,1,null,true,false]},"flags":[true,false],"list":["b","a",{"k1":1,"k2":2}],"negative":-123456789,"nothing":null,"zero":0,"zeta":"last"}';

/** SHA-256 (lowercase hex) of the UTF-8 bytes of `GOLDEN_CANONICAL_JSON`. */
export const GOLDEN_CANONICAL_SHA256 = '1c8730c8b50ed3473934ac0270ae19650919d25b8a106f822d7cfc82472b389b';

describe('protocol constants and types (§2.2)', () => {
    it('pins SCHEMA_VERSION, PROTOCOL_V, DEFAULT_ROOT_PREFIX and the exact 10 mirror tables', () => {
        expect(SCHEMA_VERSION).toBe(1);
        expect(PROTOCOL_V).toBe(1);
        expect(DEFAULT_ROOT_PREFIX).toBe('ebk-sync/v1');
        expect(MIRROR_TABLE_NAMES).toHaveLength(10);
        expect([...MIRROR_TABLE_NAMES].sort()).toEqual([
            'account',
            'transaction',
            'transaction_category',
            'transaction_notes',
            'transaction_picture_info',
            'transaction_tag',
            'transaction_tag_group',
            'transaction_tag_index',
            'transaction_template',
            'user',
        ]);
        const table: MirrorTableName = 'transaction_tag_index';
        expect(MIRROR_TABLE_NAMES).toContain(table);
    });

    it('OfflinePictureRef has exactly 4 fields and OfflinePictureLocalItem adds localPath/uploaded', () => {
        const ref: OfflinePictureRef = {
            key: 'staging_pictures/dev-1/uuid-1.jpg',
            sha256: 'ab'.repeat(32),
            ext: 'jpg',
            clientSessionId: 'cs-1',
        };
        expect(Object.keys(ref).sort()).toEqual(['clientSessionId', 'ext', 'key', 'sha256']);

        const local: OfflinePictureLocalItem = {
            ...ref,
            localPath: 'offline_pictures/uuid-1.jpg',
            uploaded: false,
        };
        expect(Object.keys(local).sort()).toEqual([
            'clientSessionId', 'ext', 'key', 'localPath', 'sha256', 'uploaded',
        ]);
    });

    it('envelope, RowData, RowTag and AckError types carry pinned field names', () => {
        const payload: Record<string, unknown> = {
            type: 2,
            time: 1700000000,
            clientSessionId: 'cs-1',
            pictureIds: [],
        };
        const outbox: OutboxEnvelope = {
            v: PROTOCOL_V,
            epoch: 1,
            deviceId: 'dev-1',
            seq: 7,
            localId: '-1',
            relatedLocalId: null,
            clientSessionId: 'cs-1',
            createdAt: 1700000000,
            payloadHash: sha256HexSync(canonicalJson(payload)),
            offlinePictures: [{
                key: 'staging_pictures/dev-1/uuid-1.jpg',
                sha256: '00'.repeat(32),
                ext: 'jpg',
                clientSessionId: 'cs-1',
            }],
            payload,
        };
        expect(outbox.payload['clientSessionId']).toBe(outbox.clientSessionId);
        expect(outbox.offlinePictures?.[0]).toBeDefined();

        const row: RowData = { transaction_id: '9007199254740993', amount: 1234, deleted: false, comment: null };
        const tag: RowTag = { origin: 'hold', replayRef: 'hold:dev1:12' };
        expect(Object.keys(row)).toContain('transaction_id');
        expect(tag.replayRef).toBe('hold:dev1:12');

        const codes: AckErrorCode[] = [
            'before_balance_modification',
            'server_rejected',
            'picture_upload_rejected',
            'confirmed_not_created',
            'auth_error',
        ];
        expect(ACK_ERROR_CODES).toEqual(codes);

        const errors: AckError[] = codes.map(code => ({ code, errorCode: 400001, message: 'm' }));
        expect(errors).toHaveLength(5);

        const successAck: AckEnvelope = {
            v: 1,
            epoch: 1,
            deviceId: 'dev1',
            seq: 12,
            status: 'success',
            localId: '-1',
            relatedLocalId: null,
            serverId: '101',
            relatedServerId: null,
            serverTransactionTime: 1700000000123,
            relatedServerTransactionTime: null,
            serverTagIndexIds: ['1'],
            serverTransaction: row,
            relatedServerTransaction: null,
            serverTagIndexes: [row],
            serverNotes: null,
            serverPictureInfos: [],
            replayedAt: 1700000001,
            error: null,
        };
        const failedAck: AckEnvelope = {
            v: 1,
            epoch: 1,
            deviceId: 'dev1',
            seq: 13,
            status: 'failed',
            localId: '-2',
            relatedLocalId: null,
            serverId: null,
            error: { code: 'server_rejected', errorCode: 123, message: 'bad' },
        };
        const acks: AckEnvelope[] = [successAck, failedAck];
        for (const ack of acks) {
            // `ack.error?.code` pattern used by A18 applyAck must type-check on the union.
            const code = ack.error?.code ?? 'server_rejected';
            expect(codes).toContain(code);
            if (ack.status === 'success') {
                expect(ack.serverTransaction['transaction_id']).toBe('9007199254740993');
            }
        }

        const changeRows: ChangeRow[] = [
            { table: 'transaction', recordId: '101', op: 'upsert', data: row, origin: 'replay', replayRef: 'dev1:12' },
            { table: 'transaction_notes', recordId: '101', op: 'delete' },
        ];
        const changeEnv: ChangeEnvelope = { v: 1, epoch: 1, batchSeq: 5, rows: changeRows };
        const confirmEmpty: ConfirmEnvelope = { v: 1, epoch: 1, deviceId: 'dev1', createdAt: 1700000000 };
        const confirmFull: ConfirmEnvelope = { ...confirmEmpty, ackedSeqs: [12], ignoredSeqs: [13] };
        const boot: BootstrapEnvelope = {
            v: 1, epoch: 1, batchSeq: 5, lastChangesKey: '', createdAt: 1700000000, tables: { account: [row] },
        };
        const manifest: Manifest = {
            v: 1, uid: 'u1', epoch: 1, schemaVersion: SCHEMA_VERSION, bootstrapKey: 'snapshot/bootstrap-1700000000000.json.gz', updatedAt: 1700000000,
        };
        const devState: DeviceStateFile = { v: 1, epoch: 1, deviceId: 'dev1', maxReplayedSeq: 12, updatedAt: 1700000001 };
        const daemonState: DaemonStateFile = { v: 1, epoch: 1, lastIssuedBatchSeq: 5, lastChangesKey: '', updatedAt: 1700000001 };
        const inbox: InboxCommand = { id: 'cmd-1', type: 'bind_tx', deviceId: 'dev1', seq: 12, serverId: '101', createdAt: 1700000001 };

        expect(changeEnv.rows[1]?.op).toBe('delete');
        expect('ackedSeqs' in confirmEmpty).toBe(false);
        expect(confirmFull.ackedSeqs).toEqual([12]);
        expect(boot.tables['account']).toHaveLength(1);
        expect(manifest.schemaVersion).toBe(1);
        expect(devState.maxReplayedSeq).toBe(12);
        expect(daemonState.lastIssuedBatchSeq).toBe(5);
        expect(inbox.type).toBe('bind_tx');
    });
});

describe('canonicalJson', () => {
    it('matches the fixed cross-language golden string and SHA-256 byte-for-byte', async () => {
        const out = canonicalJson(GOLDEN_INPUT);
        expect(out).toBe(GOLDEN_CANONICAL_JSON);
        // No structural whitespace after ':' or ',' (spaces inside string literals are data).
        expect(out).not.toContain(': ');
        expect(out).not.toContain(', ');
        expect(JSON.parse(out)).toEqual(GOLDEN_INPUT);
        // Compact JSON must not escape `<`, `>`, `&` or Chinese/emoji.
        expect(out).toContain('中文测试 🚀🎉');
        expect(out).toContain('a<b && c>d');

        const expectedHash = nodeSha256Hex(GOLDEN_CANONICAL_JSON);
        expect(expectedHash).toBe(GOLDEN_CANONICAL_SHA256);
        expect(sha256HexSync(out)).toBe(GOLDEN_CANONICAL_SHA256);
        expect(sha256HexSync(new TextEncoder().encode(out))).toBe(GOLDEN_CANONICAL_SHA256);
        expect(await sha256Hex(out)).toBe(GOLDEN_CANONICAL_SHA256);
    });

    it('sorts keys recursively by default JS .sort() and keeps arrays in order', () => {
        expect(canonicalJson({ b: 1, a: 2, c: { z: 1, y: [{ b: 2, a: 1 }] } })).toBe('{"a":2,"b":1,"c":{"y":[{"a":1,"b":2}],"z":1}}');
        expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
        expect(canonicalJson({ '2': 'b', '10': 'a', '1': 'c' })).toBe('{"1":"c","10":"a","2":"b"}');
        expect(canonicalJson({})).toBe('{}');
        expect(canonicalJson([])).toBe('[]');
        expect(canonicalJson('中文😀<>&')).toBe('"中文😀<>&"');
    });

    it('formats numbers, booleans and null as standard compact JSON', () => {
        expect(canonicalJson(1)).toBe('1');
        expect(canonicalJson(1.0)).toBe('1');
        expect(canonicalJson(-0)).toBe('0');
        expect(canonicalJson(-12.5)).toBe('-12.5');
        expect(canonicalJson(Number.MAX_SAFE_INTEGER)).toBe('9007199254740991');
        expect(canonicalJson(true)).toBe('true');
        expect(canonicalJson(false)).toBe('false');
        expect(canonicalJson(null)).toBe('null');
    });

    it('omits undefined object keys and throws on unsupported / non-finite / circular values', () => {
        expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}');

        const badValues: unknown[] = [
            undefined,
            NaN,
            Infinity,
            -Infinity,
            1n,
            Symbol('s'),
            () => 1,
            { nested: NaN },
            { nested: Infinity },
            [undefined],
            [NaN],
            [1n],
            new Array(2),
        ];
        for (const value of badValues) {
            expect(() => canonicalJson(value)).toThrow(TypeError);
        }

        const circular: Record<string, unknown> = { a: 1 };
        circular['self'] = circular;
        expect(() => canonicalJson(circular)).toThrow(TypeError);

        // Shared (non-circular) reference used twice in different branches is valid and deterministic.
        const shared = { k: 1 };
        expect(canonicalJson({ x: shared, y: shared })).toBe('{"x":{"k":1},"y":{"k":1}}');
    });
});

describe('sha256HexSync & sha256Hex', () => {
    it('matches known FIPS SHA-256 vectors', () => {
        expect(sha256HexSync('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
        expect(sha256HexSync('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
        expect(sha256HexSync(new Uint8Array(0))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    });

    it('matches Node createHash on empty, Chinese, 10KB, NUL bytes, multi-block and padding boundaries', () => {
        const inputs: Array<Uint8Array | string> = [
            '',
            '中文与 emoji 🚀😀 测试 <>& 字符串',
            'a\0b\0\0c\0end\0',
            '10KB 长字符串 🚀'.repeat(1024),
            makeBytes(10 * 1024, 42),
            new Uint8Array([0, 0, 0, 0, 1, 0, 255, 128, 127, 0]),
        ];
        for (const len of [1, 31, 32, 54, 55, 56, 57, 63, 64, 65, 66, 119, 120, 121, 127, 128, 129, 1000, 4097]) {
            inputs.push(makeBytes(len, len));
        }

        for (const input of inputs) {
            const expected = nodeSha256Hex(input);
            const syncHex = sha256HexSync(input);
            expect(typeof syncHex).toBe('string');
            expect(syncHex).toBe(expected);
        }
    });

    it('handles Uint8Array subarray views with non-zero byteOffset correctly (sync and async)', async () => {
        const backing = makeBytes(500, 7);
        const view = backing.subarray(13, 287);
        expect(view.byteOffset).toBeGreaterThan(0);
        expect(sha256HexSync(view)).toBe(nodeSha256Hex(view));
        expect(await sha256Hex(view)).toBe(nodeSha256Hex(view));
    });

    it('sha256Hex (WebCrypto) matches sha256HexSync and Node crypto', async () => {
        const samples: Array<Uint8Array | string> = [
            '',
            '中文 abc <>& 😀',
            makeBytes(10 * 1024 + 7, 99),
            new Uint8Array([0, 1, 2, 0, 255]),
        ];
        for (const sample of samples) {
            expect(await sha256Hex(sample)).toBe(sha256HexSync(sample));
            expect(await sha256Hex(sample)).toBe(nodeSha256Hex(sample));
        }
    });

    it('produces payloadHash = sha256HexSync(canonicalJson(payload)) matching independent Node hash', () => {
        const payload = { pictureIds: [], amount: 1234, clientSessionId: 'cs-1', memo: '午饭 🍜 & 咖啡' };
        const expected = nodeSha256Hex(canonicalJson(payload));
        expect(sha256HexSync(canonicalJson(payload))).toBe(expected);
    });
});

describe('relative key builders and strict parsers (§2.1)', () => {
    it('validates deviceId with [A-Za-z0-9_-]+ forbidding ":" and "/"', () => {
        for (const ok of ['dev-1', 'dev_1', 'A', 'aB09_-', '123']) {
            expect(validateDeviceId(ok)).toBe(true);
        }
        for (const bad of ['', 'dev:1', 'dev/1', 'dev.1', 'dev 1', '设备1', 'dev\n1', 'dev+1', ' dev1']) {
            expect(validateDeviceId(bad)).toBe(false);
        }
    });

    it('builds outbox keys with 12-digit zero-padded seq and parses them strictly', () => {
        expect(outboxKey('dev-1', 7)).toBe('outbox/dev-1/000000000007.json');
        expect(relOutboxKey('dev-1', 7)).toBe('outbox/dev-1/000000000007.json');
        expect(outboxPrefix()).toBe('outbox/');
        expect(outboxPrefix('dev-1')).toBe('outbox/dev-1/');

        expect(parseOutboxKey('outbox/dev-1/000000000007.json')).toEqual({ deviceId: 'dev-1', seq: 7 });
        expect(parseOutboxKey(outboxKey('dev_2', 123456789012))).toEqual({ deviceId: 'dev_2', seq: 123456789012 });

        const invalidOutboxKeys = [
            'outbox/dev-1/000007.json', // 6 digits
            'outbox/dev-1/00000000007.json', // 11 digits
            'outbox/dev-1/0000000000007.json', // 13 digits
            'outbox/dev-1/00000000000a.json', // non-digit
            'outbox/dev-1/000000000007', // missing .json
            'outbox/dev-1/000000000007.json.bak',
            'outbox/dev-1/sub/000000000007.json', // extra path level
            'outbox//000000000007.json', // empty deviceId
            'outbox/dev:1/000000000007.json', // ":" in deviceId
            'outbox/dev-1/000000000000.json', // seq = 0
            'ebk-sync/v1/outbox/dev-1/000000000007.json', // rootPrefix not stripped
            '/outbox/dev-1/000000000007.json',
            'outbox/dev-1/-00000000001.json',
            '',
        ];
        for (const key of invalidOutboxKeys) {
            expect(parseOutboxKey(key)).toBeNull();
        }

        expect(() => outboxKey('dev:1', 1)).toThrow();
        expect(() => outboxKey('dev/1', 1)).toThrow();
        expect(() => outboxKey('dev-1', 0)).toThrow();
        expect(() => outboxKey('dev-1', -3)).toThrow();
        expect(() => outboxKey('dev-1', 1.5)).toThrow();
        expect(() => outboxKey('dev-1', 1_000_000_000_000)).toThrow();
    });

    it('builds ack keys/prefixes and parses ack keys strictly', () => {
        expect(ackKey('dev-1', 7)).toBe('acks/dev-1/000000000007.json');
        expect(ackPrefix()).toBe('acks/');
        expect(ackPrefix('dev-1')).toBe('acks/dev-1/');
        expect(parseAckKey('acks/dev-1/000000000007.json')).toEqual({ deviceId: 'dev-1', seq: 7 });
        expect(parseAckKey('acks/dev-1/000007.json')).toBeNull();
        expect(parseAckKey('acks/dev-1/0000000000007.json')).toBeNull();
        expect(parseAckKey('acks/dev-1/000000000000.json')).toBeNull();
        expect(parseAckKey('outbox/dev-1/000000000007.json')).toBeNull();
        expect(parseAckKey('acks/dev-1/000000000007.json/')).toBeNull();
    });

    it('builds fixed keys, device_state and bootstrap keys and parses them strictly', () => {
        expect(manifestKey()).toBe('manifest.json');
        expect(MANIFEST_KEY).toBe('manifest.json');
        expect(daemonStateKey()).toBe('daemon_state.json');
        expect(DAEMON_STATE_KEY).toBe('daemon_state.json');

        expect(deviceStateKey('dev-1')).toBe('device_state/dev-1.json');
        expect(deviceStatePrefix()).toBe('device_state/');
        expect(parseDeviceStateKey('device_state/dev-1.json')).toEqual({ deviceId: 'dev-1' });
        expect(parseDeviceStateKey('device_state/.json')).toBeNull();
        expect(parseDeviceStateKey('device_state/a/b.json')).toBeNull();
        expect(parseDeviceStateKey('device_state/dev:1.json')).toBeNull();

        expect(bootstrapKey(1700000000000)).toBe('snapshot/bootstrap-1700000000000.json.gz');
        expect(bootstrapPrefix()).toBe('snapshot/');
        expect(parseBootstrapKey('snapshot/bootstrap-1700000000000.json.gz')).toEqual({
            tsMs: 1700000000000,
            key: 'snapshot/bootstrap-1700000000000.json.gz',
        });
        expect(parseBootstrapKey('snapshot/bootstrap-170000000000.json.gz')).toBeNull();
        expect(parseBootstrapKey('snapshot/bootstrap-1700000000000.json')).toBeNull();
    });

    it('builds confirm keys/prefixes and parses confirm keys strictly', () => {
        expect(confirmKey('dev-1', 1700000000000, 'aB12')).toBe('confirm/dev-1/1700000000000-aB12.json');
        expect(confirmPrefix()).toBe('confirm/');
        expect(confirmPrefix('dev-1')).toBe('confirm/dev-1/');
        expect(parseConfirmKey('confirm/dev-1/1700000000000-aB12.json')).toEqual({
            deviceId: 'dev-1',
            tsMs: 1700000000000,
            rand4: 'aB12',
        });
        expect(parseConfirmKey('confirm/dev-1/170000000000-aB12.json')).toBeNull(); // 12-digit ts
        expect(parseConfirmKey('confirm/dev-1/17000000000000-aB12.json')).toBeNull(); // 14-digit ts
        expect(parseConfirmKey('confirm/dev-1/1700000000000-abc.json')).toBeNull(); // 3-char rand4
        expect(parseConfirmKey('confirm/dev-1/1700000000000-abcde.json')).toBeNull(); // 5-char rand4
        expect(parseConfirmKey('confirm/dev-1/1700000000000-aB-2.json')).toBeNull(); // non-alnum rand4
        expect(parseConfirmKey('confirm/dev-1/1700000000000-aB12.json/extra')).toBeNull();

        expect(() => confirmKey('dev-1', 1700000000000, 'abc')).toThrow();
        expect(() => confirmKey('dev-1', 170000000000, 'abcd')).toThrow();
    });

    it('builds changes keys/prefixes and parses changes keys with 12-digit batchSeq and 13-digit tsMs', () => {
        const key = changesKey(42, 1700000000000);
        expect(key).toBe('changes/000000000042-1700000000000.json');
        expect(key.slice('changes/'.length, 'changes/'.length + 12)).toBe('000000000042');
        expect(changesPrefix()).toBe('changes/');
        expect(parseChangesKey(key)).toEqual({ batchSeq: 42, tsMs: 1700000000000, key });

        expect(changesKey(7, 1700000000001)).toBe('changes/000000000007-1700000000001.json');
        const invalidChangesKeys = [
            'changes/000042-1700000000000.json', // 6-digit batchSeq
            'changes/0000000000042-1700000000000.json', // 13-digit batchSeq
            'changes/00000000042-1700000000000.json', // 11-digit batchSeq
            'changes/000000000042-170000000000.json', // 12-digit tsMs
            'changes/000000000042-17000000000000.json', // 14-digit tsMs
            'changes/000000000042_1700000000000.json', // wrong separator
            'changes/000000000042-1700000000000', // missing .json
            'changes/sub/000000000042-1700000000000.json', // extra segment
            'ebk-sync/v1/changes/000000000042-1700000000000.json', // rootPrefix included
            '',
        ];
        for (const bad of invalidChangesKeys) {
            expect(parseChangesKey(bad)).toBeNull();
        }
        expect(() => changesKey(1, 12345)).toThrow();
        expect(() => changesKey(-1, 1700000000000)).toThrow();
    });

    it('builds staging picture keys/prefixes and parses them strictly', () => {
        const uuid = '550e8400-e29b-41d4-a716-446655440000';
        const key = stagingPictureKey('dev-1', uuid, 'jpg');
        expect(key).toBe(`staging_pictures/dev-1/${uuid}.jpg`);
        expect(stagingPicturePrefix()).toBe('staging_pictures/');
        expect(stagingPicturePrefix('dev-1')).toBe('staging_pictures/dev-1/');
        expect(parseStagingPictureKey(key)).toEqual({ deviceId: 'dev-1', uuid, ext: 'jpg' });
        expect(parseStagingPictureKey(`staging_pictures/dev-1/${uuid}.jpg/extra`)).toBeNull();
        expect(parseStagingPictureKey(`staging_pictures/dev-1/${uuid}.jpg?x=1`)).toBeNull();
        expect(parseStagingPictureKey('staging_pictures/dev:1/uuid.jpg')).toBeNull();
        expect(parseStagingPictureKey('staging_pictures/dev-1/.jpg')).toBeNull();
    });
});

describe('parseReplayRef', () => {
    it('parses normal and hold replay refs', () => {
        expect(parseReplayRef('dev1:12')).toEqual({ dev: 'dev1', seq: 12, hold: false });
        expect(parseReplayRef('hold:dev1:12')).toEqual({ dev: 'dev1', seq: 12, hold: true });
        expect(parseReplayRef('dev-1:1')).toEqual({ dev: 'dev-1', seq: 1, hold: false });
        expect(parseReplayRef(`hold:dev1:${String(Number.MAX_SAFE_INTEGER)}`)).toEqual({
            dev: 'dev1',
            seq: Number.MAX_SAFE_INTEGER,
            hold: true,
        });
    });

    it('returns null for all listed invalid strings and zero/negative/unsafe seq or bad dev', () => {
        const invalid = [
            'a:b:c',
            'hold:x:',
            'dev:abc',
            '',
            'dev:0',
            'hold:dev:0',
            'dev:-1',
            'hold:dev:-5',
            'dev:1.5',
            'dev:1e3',
            'dev: 12',
            'dev:12 ',
            ':12',
            'dev:',
            'a:b:12',
            'hold:a:b:12',
            'hold:',
            'dev1:01',
            `dev:${String(Number.MAX_SAFE_INTEGER + 1)}`,
        ];
        for (const ref of invalid) {
            expect(parseReplayRef(ref)).toBeNull();
        }
    });
});

describe('rowIdentityKey and inverse parser', () => {
    it('joins with NUL separator and round-trips via parseRowIdentityKey', () => {
        const key = rowIdentityKey('account', '9007199254740993');
        expect(key).toBe('account\u00009007199254740993');
        expect(ROW_IDENTITY_SEPARATOR).toBe('\u0000');
        expect(key.charCodeAt('account'.length)).toBe(0);
        expect(key.includes(':')).toBe(false);
        expect(parseRowIdentityKey(key)).toEqual({ table: 'account', recordId: '9007199254740993' });
        expect(rowKey('account', '1')).toBe(rowIdentityKey('account', '1'));
        expect(parseRowKey(key)).toEqual(parseRowIdentityKey(key));

        expect(parseRowIdentityKey('no-separator')).toBeNull();
        expect(parseRowIdentityKey('\u0000123')).toBeNull();
        expect(parseRowIdentityKey('')).toBeNull();
    });
});

describe('isOfflineMode (__EBK_OFFLINE__ global switch)', () => {
    it('follows globalThis.__EBK_OFFLINE__ true/false toggles and handles undefined', () => {
        const g = globalThis as unknown as { __EBK_OFFLINE__?: boolean };
        const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, '__EBK_OFFLINE__');
        const prev = g.__EBK_OFFLINE__;

        try {
            delete g.__EBK_OFFLINE__;
            expect(isOfflineMode()).toBe(false);

            g.__EBK_OFFLINE__ = undefined;
            expect(isOfflineMode()).toBe(false);

            g.__EBK_OFFLINE__ = true;
            expect(isOfflineMode()).toBe(true);

            g.__EBK_OFFLINE__ = false;
            expect(isOfflineMode()).toBe(false);

            g.__EBK_OFFLINE__ = true;
            expect(isOfflineMode()).toBe(true);
        } finally {
            if (hadOwn) {
                g.__EBK_OFFLINE__ = prev;
            } else {
                delete g.__EBK_OFFLINE__;
            }
        }
    });
});
