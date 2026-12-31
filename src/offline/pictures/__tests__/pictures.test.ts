import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createMemoryPlatform } from '../../platform/memory.ts';
import type { OfflinePictureLocalItem } from '../../protocol/types.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    ALLOWED_PICTURE_EXTS,
    DEFAULT_MAX_PICTURE_BYTES,
    deleteLocalFileIfUnreferenced,
    draftPictureId,
    draftPictureLocalId,
    getDraftPictureId,
    isDraftPictureId,
    isLocalPathReferencedByOutbox,
    picLocalId,
    picLocalIdOf,
    picLocalIdOfItem,
    saveLocalPictureDraft,
    updateDraftOutboxPictures
} from '../localStore.ts';
import {
    ensureOutboxPicturesUploaded,
    LOCAL_PICTURE_FILE_MISSING,
    mimeByExt,
    parseLocalPictureItems,
    toRemoteOfflinePictureRefs
} from '../uploadQueue.ts';
import type { StagingUploadS3 } from '../uploadQueue.ts';
import { createPictureResolver, resolvePicturesForMain } from '../urlResolver.ts';
import type { PictureResolverDeps } from '../urlResolver.ts';

function must<T>(value: T | undefined): T {
    if (value === undefined) {
        throw new Error('Expected value to be defined');
    }
    return value;
}

function nodeSha256(data: Uint8Array): string {
    return createHash('sha256').update(data).digest('hex');
}

function makeLocalItem(overrides: Partial<OfflinePictureLocalItem> = {}): OfflinePictureLocalItem {
    return {
        key: 'staging_pictures/dev-test-1/11111111-1111-4111-8111-111111111111.png',
        ext: 'png',
        sha256: 'a'.repeat(64),
        clientSessionId: 'cs-pic-1',
        localPath: 'offline_pictures/11111111-1111-4111-8111-111111111111.png',
        uploaded: false,
        ...overrides
    };
}

interface OutboxInsertOptions {
    seq: number;
    localId?: string;
    status?: string;
    pushedOnce?: number;
    picturesJson?: string | null;
    payload?: string;
    updatedAt?: number;
}

async function insertOutboxRow(driver: SqliteDriver, opts: OutboxInsertOptions): Promise<void> {
    await driver.run(
        'INSERT INTO "outbox" ("seq", "epoch", "op", "local_id", "client_session_id", "status", "pushed_once", ' +
        '"payload", "payload_hash", "offline_pictures_json", "created_at", "updated_at") ' +
        'VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1700000000, ?)',
        [
            opts.seq,
            'add_transaction',
            opts.localId ?? '-10',
            `cs-outbox-${opts.seq}`,
            opts.status ?? 'pending',
            opts.pushedOnce ?? 0,
            opts.payload ?? '{"pictureIds":[]}',
            'hash-placeholder',
            opts.picturesJson ?? null,
            opts.updatedAt ?? 1700000000
        ]
    );
}

async function readOutboxRow(driver: SqliteDriver, seq: number): Promise<{
    status: string;
    pushed_once: number;
    payload: string;
    offline_pictures_json: string | null;
    updated_at: number;
}> {
    const rows = await driver.query<{
        status: string;
        pushed_once: number;
        payload: string;
        offline_pictures_json: string | null;
        updated_at: number;
    }>(
        'SELECT "status", "pushed_once", "payload", "offline_pictures_json", "updated_at" FROM "outbox" WHERE "seq" = ?',
        [seq]
    );
    return must(rows[0]);
}

async function readOutboxPictureItems(driver: SqliteDriver, seq: number): Promise<OfflinePictureLocalItem[]> {
    const row = await readOutboxRow(driver, seq);
    return JSON.parse(must(row.offline_pictures_json === null ? undefined : row.offline_pictures_json)) as OfflinePictureLocalItem[];
}

async function insertPictureInfoRow(
    driver: SqliteDriver,
    pictureId: string,
    transactionId: string,
    deleted = 0
): Promise<void> {
    await driver.run(
        'INSERT INTO "transaction_picture_info" ("picture_id", "transaction_id", "uid", "deleted", "picture_extension") ' +
        'VALUES (?, ?, \'1001\', ?, \'jpg\')',
        [pictureId, transactionId, deleted]
    );
}

async function insertPictureCacheRow(
    driver: SqliteDriver,
    pictureId: string,
    localFileUri: string
): Promise<void> {
    await driver.run(
        'INSERT INTO "offline_picture_cache" ("picture_id", "local_file_uri") VALUES (?, ?)',
        [pictureId, localFileUri]
    );
}

interface RecordedPut {
    key: string;
    body: Uint8Array;
    opts?: { contentType?: string };
}

function createRecordingS3(shouldFail: (key: string) => boolean = () => false) {
    const puts: RecordedPut[] = [];
    const putObject = vi.fn(async (key: string, body: Uint8Array, opts?: { contentType?: string }): Promise<unknown> => {
        puts.push({ key, body, opts });
        if (shouldFail(key)) {
            throw new Error(`Simulated S3 PUT failure for ${key}`);
        }
        return { status: 200 };
    });
    const s3: StagingUploadS3 = { putObject };
    return { s3, putObject, puts };
}

function countPutsForKey(puts: readonly RecordedPut[], key: string): number {
    return puts.filter((p) => p.key === key).length;
}

let driver: SqliteDriver;

beforeEach(async () => {
    driver = await createTestDriverWithSchema();
});

afterEach(async () => {
    vi.useRealTimers();
    await driver.close?.();
});

describe('localStore: saveLocalPictureDraft & ID helpers', () => {
    it('exposes backend-aligned extension whitelist and 10 MiB default limit', () => {
        expect(ALLOWED_PICTURE_EXTS).toEqual(['jpg', 'jpeg', 'png', 'gif', 'webp']);
        expect(DEFAULT_MAX_PICTURE_BYTES).toBe(10_485_760);
    });

    it('saves a valid png draft to private storage with staging key, localPath, sha256 and uploaded=false', async () => {
        const platform = createMemoryPlatform();
        const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

        const item = await saveLocalPictureDraft(platform, {
            data: bytes,
            ext: 'PNG',
            clientSessionId: 'cs-draft-1',
            deviceId: 'dev-test-1'
        });

        expect(item.ext).toBe('png');
        expect(item.key.startsWith('staging_pictures/dev-test-1/')).toBe(true);
        expect(item.key.endsWith('.png')).toBe(true);
        expect(item.localPath.startsWith('offline_pictures/')).toBe(true);
        expect(item.localPath.endsWith('.png')).toBe(true);
        expect(item.key).toBe(`staging_pictures/dev-test-1/${item.localPath.slice('offline_pictures/'.length)}`);
        expect(item.sha256).toBe(nodeSha256(bytes));
        expect(item.clientSessionId).toBe('cs-draft-1');
        expect(item.uploaded).toBe(false);
        expect(Object.keys(item).sort()).toEqual(
            ['clientSessionId', 'ext', 'key', 'localPath', 'sha256', 'uploaded'].sort()
        );

        expect(await platform.fileStore.exists(item.localPath)).toBe(true);
        const stored = await platform.fileStore.readBinary(item.localPath);
        expect(Array.from(stored)).toEqual(Array.from(bytes));
    });

    it('accepts dot-prefixed extensions and gif/jpeg per backend pkg/utils/io.go whitelist', async () => {
        const platform = createMemoryPlatform();
        const data = new Uint8Array([1, 2, 3, 4]);

        const gif = await saveLocalPictureDraft(platform, {
            data,
            ext: 'GIF',
            clientSessionId: 'cs-gif',
            deviceId: 'dev-test-1'
        });
        expect(gif.ext).toBe('gif');
        expect(gif.key.endsWith('.gif')).toBe(true);

        const jpgDot = await saveLocalPictureDraft(platform, {
            data,
            ext: '.jpg',
            clientSessionId: 'cs-jpg',
            deviceId: 'dev-test-1'
        });
        expect(jpgDot.ext).toBe('jpg');

        const jpeg = await saveLocalPictureDraft(platform, {
            data,
            ext: 'jpeg',
            clientSessionId: 'cs-jpeg',
            deviceId: 'dev-test-1'
        });
        expect(jpeg.ext).toBe('jpeg');
    });

    it('rejects non-whitelisted extensions (exe, svg, heic) without writing any file', async () => {
        const platform = createMemoryPlatform();
        for (const ext of ['exe', 'svg', 'heic', '']) {
            await expect(saveLocalPictureDraft(platform, {
                data: new Uint8Array([1, 2, 3]),
                ext,
                clientSessionId: 'cs-bad',
                deviceId: 'dev-test-1'
            })).rejects.toThrow(/Unsupported picture extension/i);
        }
    });

    it('enforces size limits via input.maxBytes AND optional 3rd opts.maxBytes, rejects empty data and bad deviceId', async () => {
        const platform = createMemoryPlatform();
        const data = new Uint8Array(100).fill(7);
        const base = { data, ext: 'png', clientSessionId: 'cs-size', deviceId: 'dev-test-1' };

        await expect(saveLocalPictureDraft(platform, { ...base, maxBytes: 50 })).rejects.toThrow(/exceeds maximum/i);
        await expect(saveLocalPictureDraft(platform, base, { maxBytes: 50 })).rejects.toThrow(/exceeds maximum/i);
        // opts.maxBytes takes precedence over input.maxBytes
        await expect(saveLocalPictureDraft(platform, { ...base, maxBytes: 10 }, { maxBytes: 200 })).resolves.toBeDefined();
        await expect(saveLocalPictureDraft(platform, { ...base, maxBytes: 200 }, { maxBytes: 50 })).rejects.toThrow(/exceeds maximum/i);

        await expect(saveLocalPictureDraft(platform, { ...base, data: new Uint8Array(0) })).rejects.toThrow(/non-empty/i);
        await expect(saveLocalPictureDraft(platform, { ...base, deviceId: 'bad/device' })).rejects.toThrow(/deviceId/);
        await expect(saveLocalPictureDraft(platform, { ...base, deviceId: '' })).rejects.toThrow(/deviceId/);
    });

    it('generates a fallback clientSessionId when blank, and derives stable draftpic IDs via all aliases', async () => {
        const platform = createMemoryPlatform();
        const item = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([9, 8, 7]),
            ext: 'webp',
            clientSessionId: '   ',
            deviceId: 'dev-test-1'
        });
        expect(item.clientSessionId.length).toBeGreaterThan(0);

        const expectedId = `draftpic:${item.sha256.slice(0, 24)}`;
        expect(draftPictureId(item.sha256)).toBe(expectedId);
        expect(getDraftPictureId(item.sha256)).toBe(expectedId);
        expect(draftPictureLocalId(item.sha256)).toBe(expectedId);
        expect(picLocalIdOf(item.sha256)).toBe(expectedId);
        expect(picLocalIdOf(item)).toBe(expectedId);
        expect(picLocalIdOfItem(item)).toBe(expectedId);
        expect(picLocalId(item)).toBe(expectedId);

        expect(isDraftPictureId(expectedId)).toBe(true);
        expect(isDraftPictureId('123456')).toBe(false);
        expect(isDraftPictureId('')).toBe(false);
    });
});

describe('localStore: updateDraftOutboxPictures & reference safety', () => {
    it('updates offline_pictures_json and updated_at ONLY for pending && pushed_once=0 rows, leaving payload untouched', async () => {
        const itemA = makeLocalItem({ localPath: 'offline_pictures/a.png' });
        const itemB = makeLocalItem({
            key: 'staging_pictures/dev-test-1/22222222-2222-4222-8222-222222222222.jpg',
            ext: 'jpg',
            sha256: 'b'.repeat(64),
            localPath: 'offline_pictures/b.jpg'
        });
        const originalPayload = '{"pictureIds":[],"comment":"keep me"}';

        await insertOutboxRow(driver, {
            seq: 1,
            status: 'pending',
            pushedOnce: 0,
            picturesJson: JSON.stringify([itemA]),
            payload: originalPayload,
            updatedAt: 100
        });

        await updateDraftOutboxPictures(driver, 1, [itemA, itemB]);
        const updated = await readOutboxRow(driver, 1);
        expect(JSON.parse(updated.offline_pictures_json ?? 'null')).toEqual([itemA, itemB]);
        expect(updated.payload).toBe(originalPayload);
        expect(updated.status).toBe('pending');
        expect(updated.pushed_once).toBe(0);
        expect(updated.updated_at).toBeGreaterThan(100);
    });

    it('rejects edits for pushed_once=1 (even pending), non-pending status, or missing rows without mutating JSON', async () => {
        const item = makeLocalItem();
        const originalJson = JSON.stringify([item]);

        await insertOutboxRow(driver, {
            seq: 2,
            status: 'pending',
            pushedOnce: 1,
            picturesJson: originalJson,
            updatedAt: 1234
        });
        await expect(updateDraftOutboxPictures(driver, 2, [])).rejects.toThrow(/not editable/);
        expect(await readOutboxRow(driver, 2)).toMatchObject({
            offline_pictures_json: originalJson,
            updated_at: 1234,
            pushed_once: 1,
            status: 'pending'
        });

        await insertOutboxRow(driver, {
            seq: 3,
            status: 'pushed',
            pushedOnce: 1,
            picturesJson: originalJson
        });
        await expect(updateDraftOutboxPictures(driver, 3, [])).rejects.toThrow(/not editable/);

        await insertOutboxRow(driver, {
            seq: 4,
            status: 'pushed',
            pushedOnce: 0,
            picturesJson: originalJson
        });
        await expect(updateDraftOutboxPictures(driver, 4, [])).rejects.toThrow(/not editable/);

        expect((await readOutboxRow(driver, 3)).offline_pictures_json).toBe(originalJson);
        expect((await readOutboxRow(driver, 4)).offline_pictures_json).toBe(originalJson);

        await expect(updateDraftOutboxPictures(driver, 9999, [item])).rejects.toThrow(/not editable/);
    });

    it('checks references among non-acked outbox rows and deletes only unreferenced local files safely', async () => {
        const platform = createMemoryPlatform();
        const referenced = makeLocalItem({ localPath: 'offline_pictures/ref-keep.png' });
        const ackedOnly = makeLocalItem({
            key: 'staging_pictures/dev-test-1/33333333-3333-4333-8333-333333333333.png',
            sha256: 'c'.repeat(64),
            localPath: 'offline_pictures/acked-only.png'
        });
        const unreferencedPath = 'offline_pictures/unreferenced.png';

        await platform.fileStore.writeBinary(referenced.localPath, new Uint8Array([1]));
        await platform.fileStore.writeBinary(ackedOnly.localPath, new Uint8Array([2]));
        await platform.fileStore.writeBinary(unreferencedPath, new Uint8Array([3]));

        await insertOutboxRow(driver, {
            seq: 11,
            status: 'pending',
            picturesJson: JSON.stringify([referenced])
        });
        await insertOutboxRow(driver, {
            seq: 12,
            status: 'acked',
            picturesJson: JSON.stringify([ackedOnly])
        });
        await insertOutboxRow(driver, {
            seq: 13,
            status: 'failed',
            picturesJson: '{corrupt-json'
        });

        expect(await isLocalPathReferencedByOutbox(driver, referenced.localPath)).toBe(true);
        expect(await isLocalPathReferencedByOutbox(driver, ackedOnly.localPath)).toBe(false);
        expect(await isLocalPathReferencedByOutbox(driver, unreferencedPath)).toBe(false);

        expect(await deleteLocalFileIfUnreferenced(driver, platform, referenced.localPath)).toBe(false);
        expect(await platform.fileStore.exists(referenced.localPath)).toBe(true);

        expect(await deleteLocalFileIfUnreferenced(driver, platform, ackedOnly.localPath)).toBe(true);
        expect(await platform.fileStore.exists(ackedOnly.localPath)).toBe(false);

        expect(await deleteLocalFileIfUnreferenced(driver, platform, unreferencedPath)).toBe(true);
        expect(await platform.fileStore.exists(unreferencedPath)).toBe(false);
    });
});

describe('uploadQueue: mimeByExt, parseLocalPictureItems & ensureOutboxPicturesUploaded', () => {
    it('maps extensions to MIME types with octet-stream fallback', () => {
        expect(mimeByExt('jpg')).toBe('image/jpeg');
        expect(mimeByExt('jpeg')).toBe('image/jpeg');
        expect(mimeByExt('.JPG')).toBe('image/jpeg');
        expect(mimeByExt('png')).toBe('image/png');
        expect(mimeByExt('gif')).toBe('image/gif');
        expect(mimeByExt('webp')).toBe('image/webp');
        expect(mimeByExt('unknown')).toBe('application/octet-stream');
        expect(mimeByExt('')).toBe('application/octet-stream');
    });

    it('parses local picture JSON safely for display paths and handles 0/1 uploaded flags', () => {
        expect(parseLocalPictureItems(null)).toEqual([]);
        expect(parseLocalPictureItems('')).toEqual([]);
        expect(parseLocalPictureItems('[]')).toEqual([]);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        expect(parseLocalPictureItems('{bad json')).toEqual([]);
        expect(parseLocalPictureItems('{"a":1}')).toEqual([]);
        warnSpy.mockRestore();

        const valid = makeLocalItem();
        expect(parseLocalPictureItems(JSON.stringify([valid]))).toEqual([valid]);
    });

    it('returns {ready:true, uploadedNow:0} with zero PUTs for empty offline_pictures_json and throws for missing row', async () => {
        const platform = createMemoryPlatform();
        const { s3, putObject } = createRecordingS3();

        for (const [seq, json] of [[1, null], [2, ''], [3, '[]']] as const) {
            await insertOutboxRow(driver, { seq, picturesJson: json });
            await expect(ensureOutboxPicturesUploaded(driver, platform, s3, seq)).resolves.toEqual({
                ready: true,
                uploadedNow: 0
            });
        }
        expect(putObject).toHaveBeenCalledTimes(0);

        await expect(ensureOutboxPicturesUploaded(driver, platform, s3, 999)).rejects.toThrow(/outbox row not found/);
    });

    it('① persists item 1 uploaded=true after success, aborts on item 2 failure, and never re-uploads item 1 on retry', async () => {
        const platform = createMemoryPlatform();
        const item0 = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([10, 20, 30]),
            ext: 'png',
            clientSessionId: 'cs-img-0',
            deviceId: 'dev-test-1'
        });
        const item1Base = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([40, 50, 60]),
            ext: 'jpg',
            clientSessionId: 'cs-img-1',
            deviceId: 'dev-test-1'
        });
        const item1 = { ...item1Base, extraMeta: 'preserved' };
        const originalPayload = '{"pictureIds":[],"type":3}';

        await insertOutboxRow(driver, {
            seq: 101,
            status: 'pending',
            pushedOnce: 0,
            picturesJson: JSON.stringify([item0, item1]),
            payload: originalPayload
        });

        let failSecond = true;
        const { s3, puts } = createRecordingS3((key) => key === item1.key && failSecond);

        await expect(ensureOutboxPicturesUploaded(driver, platform, s3, 101)).rejects.toThrow(/Simulated S3 PUT failure/);

        const afterFail = await readOutboxRow(driver, 101);
        const itemsAfterFail = JSON.parse(afterFail.offline_pictures_json ?? '[]') as Array<OfflinePictureLocalItem & { extraMeta?: string }>;
        expect(itemsAfterFail).toHaveLength(2);
        expect(must(itemsAfterFail[0]).uploaded).toBe(true);
        expect(must(itemsAfterFail[1]).uploaded).toBe(false);
        expect(must(itemsAfterFail[0]).localPath).toBe(item0.localPath);
        expect(must(itemsAfterFail[1]).extraMeta).toBe('preserved');
        expect(afterFail.status).toBe('pending');
        expect(afterFail.pushed_once).toBe(0);
        expect(afterFail.payload).toBe(originalPayload);

        failSecond = false;
        const result = await ensureOutboxPicturesUploaded(driver, platform, s3, 101);
        expect(result).toEqual({ ready: true, uploadedNow: 1 });

        expect(countPutsForKey(puts, item0.key)).toBe(1);
        expect(countPutsForKey(puts, item1.key)).toBe(2);
        expect(puts).toHaveLength(3);
        for (const put of puts) {
            expect(put.key.startsWith('staging_pictures/')).toBe(true);
            expect(put.key.startsWith('outbox/')).toBe(false);
        }
        expect(puts[0]?.opts).toEqual({ contentType: 'image/png' });
        expect(puts[2]?.opts).toEqual({ contentType: 'image/jpeg' });
        expect(Array.from(puts[2]?.body ?? [])).toEqual([40, 50, 60]);

        const afterRetry = await readOutboxRow(driver, 101);
        const finalItems = JSON.parse(afterRetry.offline_pictures_json ?? '[]') as OfflinePictureLocalItem[];
        expect(finalItems.every((it) => it.uploaded === true)).toBe(true);
        expect(afterRetry.status).toBe('pending');
    });

    it('treats numeric uploaded=1 in stored JSON as already uploaded and skips its PUT', async () => {
        const platform = createMemoryPlatform();
        const item0 = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([1, 1]),
            ext: 'png',
            clientSessionId: 'cs-num-0',
            deviceId: 'dev-test-1'
        });
        const item1 = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([2, 2]),
            ext: 'png',
            clientSessionId: 'cs-num-1',
            deviceId: 'dev-test-1'
        });
        // Persist raw JSON with numeric 1 for item0.uploaded
        await insertOutboxRow(driver, {
            seq: 102,
            picturesJson: JSON.stringify([{ ...item0, uploaded: 1 }, item1])
        });

        const { s3, puts } = createRecordingS3();
        const res = await ensureOutboxPicturesUploaded(driver, platform, s3, 102);
        expect(res).toEqual({ ready: true, uploadedNow: 1 });
        expect(countPutsForKey(puts, item0.key)).toBe(0);
        expect(countPutsForKey(puts, item1.key)).toBe(1);
        const finalItems = await readOutboxPictureItems(driver, 102);
        expect(finalItems.every((it) => Boolean(it.uploaded))).toBe(true);
    });

    it('② throws LOCAL_PICTURE_FILE_MISSING when local file was deleted without setting uploaded or calling S3', async () => {
        const platform = createMemoryPlatform();
        const item0 = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([5, 6, 7]),
            ext: 'png',
            clientSessionId: 'cs-miss-0',
            deviceId: 'dev-test-1'
        });
        const item1 = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([8, 9, 10]),
            ext: 'png',
            clientSessionId: 'cs-miss-1',
            deviceId: 'dev-test-1'
        });
        await platform.fileStore.deleteFile(item0.localPath);

        await insertOutboxRow(driver, {
            seq: 202,
            status: 'pending',
            picturesJson: JSON.stringify([item0, item1])
        });

        const { s3, putObject } = createRecordingS3();
        let caught: unknown;
        try {
            await ensureOutboxPicturesUploaded(driver, platform, s3, 202);
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(Error);
        expect((caught as { code?: string }).code).toBe(LOCAL_PICTURE_FILE_MISSING);
        expect((caught as Error).message).toContain(item0.localPath);
        expect((caught as Error).message).toContain('202');
        expect((caught as { cause?: unknown }).cause).toBeDefined();
        expect(putObject).toHaveBeenCalledTimes(0);

        const dbItems = await readOutboxPictureItems(driver, 202);
        expect(dbItems[0]?.uploaded).toBe(false);
        expect(dbItems[1]?.uploaded).toBe(false);
        expect((await readOutboxRow(driver, 202)).status).toBe('pending');
    });

    it('③ never PUTs outbox/*.json envelope keys and never mutates outbox.status during successful upload', async () => {
        const platform = createMemoryPlatform();
        const items: OfflinePictureLocalItem[] = [];
        for (let i = 0; i < 3; i++) {
            items.push(await saveLocalPictureDraft(platform, {
                data: new Uint8Array([i + 1, i + 2]),
                ext: 'webp',
                clientSessionId: `cs-env-${i}`,
                deviceId: 'dev-test-1'
            }));
        }

        await insertOutboxRow(driver, {
            seq: 303,
            status: 'pending',
            pushedOnce: 1,
            picturesJson: JSON.stringify(items)
        });

        const { s3, puts } = createRecordingS3();
        const result = await ensureOutboxPicturesUploaded(driver, platform, s3, 303);
        expect(result).toEqual({ ready: true, uploadedNow: 3 });
        expect(puts).toHaveLength(3);
        expect(puts.every((p) => p.key.startsWith('staging_pictures/dev-test-1/') && p.key.endsWith('.webp'))).toBe(true);
        expect(puts.some((p) => p.key.startsWith('outbox/') || p.key.includes('outbox') || p.key.endsWith('.json'))).toBe(false);

        const row = await readOutboxRow(driver, 303);
        expect(row.status).toBe('pending');
        expect(row.pushed_once).toBe(1);
    });

    it('④ toRemoteOfflinePictureRefs outputs exactly the 4 wire fields and never localPath/uploaded', () => {
        const localItems = [
            makeLocalItem({ sha256: '1'.repeat(64), localPath: 'offline_pictures/x.png' }),
            makeLocalItem({
                key: 'staging_pictures/dev-test-1/44444444-4444-4444-8444-444444444444.webp',
                sha256: '2'.repeat(64),
                ext: 'webp',
                clientSessionId: 'cs-other',
                localPath: 'offline_pictures/y.webp',
                uploaded: true
            })
        ];

        const refs = toRemoteOfflinePictureRefs(localItems);
        expect(refs).toHaveLength(2);
        for (const [idx, ref] of refs.entries()) {
            expect(Object.keys(ref).sort()).toEqual(['clientSessionId', 'ext', 'key', 'sha256']);
            expect('localPath' in ref).toBe(false);
            expect('uploaded' in ref).toBe(false);
            const src = must(localItems[idx]);
            expect(ref).toEqual({
                key: src.key,
                sha256: src.sha256,
                ext: src.ext,
                clientSessionId: src.clientSessionId
            });
        }
        expect(localItems[0]?.uploaded).toBe(false);
    });
});

describe('urlResolver: three-layer D27 picture URL resolution', () => {
    function makeDeps(
        overrides: Partial<PictureResolverDeps> & Pick<PictureResolverDeps, 'platform'>
    ): {
        deps: PictureResolverDeps;
        isMacSpy: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
        fetchSpy: ReturnType<typeof vi.fn<(id: string) => Promise<Record<string, string> | null>>>;
    } {
        const isMacSpy = vi.fn(async (): Promise<boolean> => true);
        const fetchSpy = vi.fn<(id: string) => Promise<Record<string, string> | null>>(async () => ({}));
        const deps: PictureResolverDeps = {
            driver,
            isMacPictureFetchAvailable: isMacSpy,
            fetchServerPictureUrls: fetchSpy,
            ...overrides
        };
        return { deps, isMacSpy, fetchSpy };
    }

    it('⑤ layer 1: local draft outbox pictures override server picture_info with local URIs and ZERO network calls', async () => {
        const platform = createMemoryPlatform();
        const local0 = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([11, 12]),
            ext: 'png',
            clientSessionId: 'cs-l0',
            deviceId: 'dev-test-1'
        });
        const local1 = await saveLocalPictureDraft(platform, {
            data: new Uint8Array([13, 14]),
            ext: 'jpg',
            clientSessionId: 'cs-l1',
            deviceId: 'dev-test-1'
        });

        await insertOutboxRow(driver, {
            seq: 1,
            localId: '-10',
            status: 'pending',
            picturesJson: JSON.stringify([local0, local1])
        });
        // A newer ACKED row must NOT be used for layer 1
        const ackedOnly = makeLocalItem({ localPath: 'offline_pictures/acked-should-ignore.png' });
        await insertOutboxRow(driver, {
            seq: 2,
            localId: '-10',
            status: 'acked',
            picturesJson: JSON.stringify([ackedOnly])
        });

        for (const pid of ['7001', '7002', '7003']) {
            await insertPictureInfoRow(driver, pid, '-10');
        }

        const { deps, isMacSpy, fetchSpy } = makeDeps({ platform });
        const resolver = createPictureResolver(deps);
        const result = await resolver.resolvePicturesForMain('-10');

        expect(result).toHaveLength(2);
        expect(result?.map((p) => p.pictureId)).toEqual([
            draftPictureId(local0.sha256),
            draftPictureId(local1.sha256)
        ]);
        expect(result?.map((p) => p.originalUrl)).toEqual([
            platform.fileStore.toWebviewUri(local0.localPath),
            platform.fileStore.toWebviewUri(local1.localPath)
        ]);
        expect(result?.[0]?.originalUrl.startsWith('memory://files/')).toBe(true);
        for (const entry of result ?? []) {
            expect(Object.keys(entry).sort()).toEqual(['originalUrl', 'pictureId']);
        }
        expect(fetchSpy).toHaveBeenCalledTimes(0);
        expect(isMacSpy).toHaveBeenCalledTimes(0);

        // Also verify standalone helper + bare FileStore platform + async driver factory support
        const standalone = await resolvePicturesForMain(
            { ...deps, platform: platform.fileStore, driver: async () => driver },
            '-10'
        );
        expect(standalone).toEqual(result);
        expect(fetchSpy).toHaveBeenCalledTimes(0);
        expect(isMacSpy).toHaveBeenCalledTimes(0);
    });

    it('⑤ layer 2: all server pictures cached in offline_picture_cache return local URIs without fetcher calls', async () => {
        const platform = createMemoryPlatform();
        await insertOutboxRow(driver, {
            seq: 5,
            localId: '500',
            status: 'pending',
            picturesJson: '[]'
        });
        await insertPictureInfoRow(driver, '9002', '500');
        await insertPictureInfoRow(driver, '9001', '500');
        await insertPictureInfoRow(driver, '9003', '500', 1); // deleted row must be excluded

        await insertPictureCacheRow(driver, '9001', 'offline_pictures/cache-9001.jpg');
        await insertPictureCacheRow(driver, '9002', 'offline_pictures/cache-9002.jpg');

        const { deps, isMacSpy, fetchSpy } = makeDeps({ platform });
        const result = await createPictureResolver(deps).resolvePicturesForMain('500');

        expect(result).toEqual([
            {
                pictureId: '9001',
                originalUrl: platform.fileStore.toWebviewUri('offline_pictures/cache-9001.jpg')
            },
            {
                pictureId: '9002',
                originalUrl: platform.fileStore.toWebviewUri('offline_pictures/cache-9002.jpg')
            }
        ]);
        expect(fetchSpy).toHaveBeenCalledTimes(0);
        expect(isMacSpy).toHaveBeenCalledTimes(0);
    });

    it('⑤ layer 3 offline: partial cache hit returns only cached items; zero cache hits returns undefined', async () => {
        const platform = createMemoryPlatform();
        await insertPictureInfoRow(driver, '9101', '600');
        await insertPictureInfoRow(driver, '9102', '600');
        await insertPictureCacheRow(driver, '9101', 'offline_pictures/only-9101.jpg');

        const isMacSpy = vi.fn(async (): Promise<boolean> => false);
        const fetchSpy = vi.fn(async (): Promise<Record<string, string> | null> => ({}));
        const resolver = createPictureResolver({
            driver,
            platform,
            isMacPictureFetchAvailable: isMacSpy,
            fetchServerPictureUrls: fetchSpy
        });

        const partial = await resolver.resolvePicturesForMain('600');
        expect(partial).toEqual([
            {
                pictureId: '9101',
                originalUrl: platform.fileStore.toWebviewUri('offline_pictures/only-9101.jpg')
            }
        ]);
        expect(fetchSpy).toHaveBeenCalledTimes(0);

        await insertPictureInfoRow(driver, '9103', '601');
        await insertPictureInfoRow(driver, '9104', '601');
        const none = await resolver.resolvePicturesForMain('601');
        expect(none).toBeUndefined();
        expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it('⑤ layer 3 Mac online: merges cached URI and verbatim server originalUrl, caches online URLs for 60s TTL, never appends token= in source', async () => {
        const platform = createMemoryPlatform();
        await insertPictureInfoRow(driver, '9201', '700');
        await insertPictureInfoRow(driver, '9202', '700');
        await insertPictureInfoRow(driver, '9203', '700');
        await insertPictureCacheRow(driver, '9201', 'offline_pictures/cached-9201.jpg');

        const url9202 = 'https://mac.example.com/api/v1/pictures/9202.png?sig=abc&scope=tx';
        const url9203 = 'https://mac.example.com/api/v1/pictures/9203.png?sig=def';
        const isMacSpy = vi.fn(async (): Promise<boolean> => true);
        const fetchSpy = vi.fn<(mainId: string) => Promise<Record<string, string> | null>>(async () => ({
            '9202': url9202,
            '9203': url9203
        }));

        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));

        const resolver = createPictureResolver({
            driver,
            platform,
            isMacPictureFetchAvailable: isMacSpy,
            fetchServerPictureUrls: fetchSpy,
            ttlMs: 60_000
        });

        const result = await resolver.resolvePicturesForMain('700');
        expect(result).toEqual([
            {
                pictureId: '9201',
                originalUrl: platform.fileStore.toWebviewUri('offline_pictures/cached-9201.jpg')
            },
            { pictureId: '9202', originalUrl: url9202 },
            { pictureId: '9203', originalUrl: url9203 }
        ]);
        expect(result?.[1]?.originalUrl).toBe(url9202);
        expect(result?.[2]?.originalUrl).toBe(url9203);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith('700');

        // Second call within TTL uses in-memory online URL cache -> fetcher still 1 call
        const second = await resolver.resolvePicturesForMain('700');
        expect(second).toEqual(result);
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        // After TTL expiry it refetches remaining online URLs again
        vi.advanceTimersByTime(60_001);
        await resolver.resolvePicturesForMain('700');
        expect(fetchSpy).toHaveBeenCalledTimes(2);

        vi.useRealTimers();

        // Read source and verify no manual credential query parameter concatenation exists
        const sourcePath = fileURLToPath(new URL('../urlResolver.ts', import.meta.url));
        const source = readFileSync(sourcePath, 'utf8');
        expect(source).not.toContain('token=');
        expect(source).not.toContain('?token=');
    });

    it('⑤ empty results normalize to undefined: no picture rows, empty online fetcher map, or null fetcher', async () => {
        const platform = createMemoryPlatform();

        // No picture_info rows and no outbox pictures -> undefined, zero fetcher calls
        const base = makeDeps({ platform });
        expect(await createPictureResolver(base.deps).resolvePicturesForMain('800')).toBeUndefined();
        expect(base.fetchSpy).toHaveBeenCalledTimes(0);
        expect(base.isMacSpy).toHaveBeenCalledTimes(0);

        // Online fetcher returns {} for all uncached -> undefined (not [])
        const emptyFetch = vi.fn(async (): Promise<Record<string, string> | null> => ({}));
        await insertPictureInfoRow(driver, '9301', '801');
        const emptyResolver = createPictureResolver({
            driver,
            platform,
            isMacPictureFetchAvailable: () => true,
            fetchServerPictureUrls: emptyFetch
        });
        expect(await emptyResolver.resolvePicturesForMain('801')).toBeUndefined();
        expect(emptyFetch).toHaveBeenCalledTimes(1);

        // Online fetcher returns null -> undefined
        const nullResolver = createPictureResolver({
            driver,
            platform,
            isMacPictureFetchAvailable: () => true,
            fetchServerPictureUrls: async () => null
        });
        expect(await nullResolver.resolvePicturesForMain('801')).toBeUndefined();

        // Partial cache hit + empty online fetcher -> returns the cached subset, not undefined
        await insertPictureInfoRow(driver, '9302', '801');
        await insertPictureCacheRow(driver, '9302', 'offline_pictures/cached-9302.jpg');
        const partialEmptyFetch = createPictureResolver({
            driver,
            platform,
            isMacPictureFetchAvailable: () => true,
            fetchServerPictureUrls: async () => ({})
        });
        expect(await partialEmptyFetch.resolvePicturesForMain('801')).toEqual([
            {
                pictureId: '9302',
                originalUrl: platform.fileStore.toWebviewUri('offline_pictures/cached-9302.jpg')
            }
        ]);
    });

    it('supports offline_picture_cache rows storing a full URI verbatim (:// passthrough)', async () => {
        const platform = createMemoryPlatform();
        await insertPictureInfoRow(driver, '9401', '900');
        const fullUri = 'file:///var/mobile/Containers/Data/Application/local-cache/9401.jpg';
        await insertPictureCacheRow(driver, '9401', fullUri);

        const { deps, fetchSpy } = makeDeps({ platform });
        const result = await createPictureResolver(deps).resolvePicturesForMain('900');
        expect(result).toEqual([{ pictureId: '9401', originalUrl: fullUri }]);
        expect(fetchSpy).toHaveBeenCalledTimes(0);
    });
});
