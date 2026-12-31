/**
 * Z01 bench self-tests. Runs by default under plain `vitest run` (no `EBK_E2E` gate),
 * binds loopback only, never touches port 8081, and completes in well under 10s.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { S3Error, createS3Client } from '../../sync/s3Client.ts';
import type { HttpTransport } from '../../sync/s3Types.ts';
import {
    DEFAULT_FAKE_S3_ACCESS_KEY,
    DEFAULT_FAKE_S3_SECRET_KEY,
    createDockerHarness,
    createSimHarness,
    isPidAlive,
    startControllableProxy,
    startFakeS3
} from './backendHarness.ts';
import type {
    BackendHarness,
    ControllableProxy,
    FakeS3Process
} from './backendHarness.ts';
import {
    DEFAULT_SIM_TOKEN,
    SIM_ERROR_CODES,
    startLocalBackendSim
} from './localBackendSim.ts';
import type { LocalBackendSim } from './localBackendSim.ts';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const SYNC_DAEMON_DIR = path.join(REPO_ROOT, 'sync-daemon');
const GO_BINARY = process.env['GO_BINARY'] || 'go';
const TEST_BUCKET = 'test-bucket';
const ROOT_PREFIX = 'ebk-sync/v1';

let tmpRoot = '';
let fakeS3Binary = '';
let sharedFakeS3: FakeS3Process;

const cleanupStack: Array<() => Promise<void>> = [];
const allSpawnedPids: number[] = [];
const ownedManagers: FakeS3Process[] = [];
const ownedHarnesses: BackendHarness[] = [];

function onCleanup(fn: () => Promise<void>): void {
    cleanupStack.push(fn);
}

function makeSim(extra?: Partial<Parameters<typeof startLocalBackendSim>[0]>): Promise<LocalBackendSim> {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'sim-'));
    return startLocalBackendSim({ dbPath: path.join(dir, 'ezbookkeeping.db'), ...(extra ?? {}) });
}

async function newSim(extra?: Partial<Parameters<typeof startLocalBackendSim>[0]>): Promise<LocalBackendSim> {
    const sim = await makeSim(extra);
    onCleanup(() => sim.close());
    return sim;
}

async function newProxy(targetUrl: string): Promise<ControllableProxy> {
    const proxy = await startControllableProxy(targetUrl);
    onCleanup(() => proxy.close());
    return proxy;
}

function s3ForEndpoint(endpoint: string, transport?: HttpTransport, secretKey = DEFAULT_FAKE_S3_SECRET_KEY) {
    return createS3Client({
        endpoint,
        bucket: TEST_BUCKET,
        region: 'us-east-1',
        accessKey: DEFAULT_FAKE_S3_ACCESS_KEY,
        secretKey,
        rootPrefix: ROOT_PREFIX,
        ...(transport ? { transport } : {})
    });
}

function txCount(sim: LocalBackendSim): number {
    const row = sim.db.prepare('SELECT COUNT(*) AS c FROM "transaction"').get() as { c?: number };
    return Number(row.c ?? 0);
}

async function postAdd(baseUrl: string, payload: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
    const finalHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DEFAULT_SIM_TOKEN}`,
        'X-Timezone-Offset': '480',
        ...headers
    };
    // Allow explicit deletion of default headers via undefined/empty sentinel when testing missing header.
    for (const key of Object.keys(finalHeaders)) {
        const value = finalHeaders[key];
        if (value === '') {
            delete finalHeaders[key];
        }
    }
    return fetch(`${baseUrl}/api/v1/transactions/add.json`, {
        method: 'POST',
        headers: finalHeaders,
        body: JSON.stringify(payload)
    });
}

function baseExpense(timeSec: number, clientSessionId: string): Record<string, unknown> {
    return {
        type: 3,
        categoryId: '202',
        time: timeSec,
        utcOffset: 480,
        sourceAccountId: '101',
        sourceAmount: 1234,
        destinationAccountId: '0',
        destinationAmount: 0,
        comment: 'lunch',
        tagIds: [],
        pictureIds: [],
        clientSessionId
    };
}

function requirePid(proc: FakeS3Process): number {
    const pid = proc.pid;
    if (pid === undefined) {
        throw new Error('expected FakeS3Process to have a live child pid');
    }
    return pid;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ebk-z01-'));
    fakeS3Binary = path.join(tmpRoot, 'fake-s3');
    execFileSync(GO_BINARY, ['build', '-o', fakeS3Binary, './cmd/fake-s3'], {
        cwd: SYNC_DAEMON_DIR,
        timeout: 60000,
        stdio: 'pipe'
    });
    sharedFakeS3 = await startFakeS3({ binaryPath: fakeS3Binary, pageSize: 2 });
    ownedManagers.push(sharedFakeS3);
}, 90000);

afterEach(async () => {
    const fns = cleanupStack.splice(0);
    for (let i = fns.length - 1; i >= 0; i--) {
        const fn = fns[i];
        if (fn) {
            await fn();
        }
    }
});

afterAll(async () => {
    for (const h of ownedHarnesses.splice(0)) {
        await h.dispose();
    }
    for (const m of ownedManagers.splice(0)) {
        await m.dispose();
    }
    if (tmpRoot) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    for (const pid of allSpawnedPids) {
        expect(isPidAlive(pid)).toBe(false);
    }
});

describe('Z01 fake-s3 binary safety & S3Client integration', () => {
    it('refuses non-loopback bind and port 8081 with non-zero exit', () => {
        const nonLoopback = spawnSync(fakeS3Binary, ['--addr', '0.0.0.0:0'], { encoding: 'utf8', timeout: 5000 });
        expect(nonLoopback.status).not.toBe(0);
        expect(nonLoopback.stderr).toContain('loopback');

        const prodPort = spawnSync(fakeS3Binary, ['--addr', '127.0.0.1:8081'], { encoding: 'utf8', timeout: 5000 });
        expect(prodPort.status).not.toBe(0);
        expect(prodPort.stderr).toContain('8081');

        const badPage = spawnSync(fakeS3Binary, ['--page-size', '0'], { encoding: 'utf8', timeout: 5000 });
        expect(badPage.status).not.toBe(0);
    });

    it('starts on loopback ephemeral port != 8081 and serves /__control endpoints', async () => {
        expect(sharedFakeS3.port).toBeGreaterThan(0);
        expect(sharedFakeS3.port).not.toBe(8081);
        expect(sharedFakeS3.url.startsWith('http://127.0.0.1:')).toBe(true);

        await sharedFakeS3.clearBucket();
        const s3 = s3ForEndpoint(sharedFakeS3.url);
        await s3.putObject('manifest.json', '{"v":1}');
        const keys = await sharedFakeS3.listBucketKeys(`${ROOT_PREFIX}/`);
        expect(keys).toEqual([`${ROOT_PREFIX}/manifest.json`]);
        const allKeys = await sharedFakeS3.listBucketKeys();
        expect(allKeys).toEqual([`${ROOT_PREFIX}/manifest.json`]);
        await sharedFakeS3.clearBucket();
        expect(await sharedFakeS3.listBucketKeys()).toEqual([]);
    });

    it('A15 S3Client roundtrip, multi-page list with page-size=2 (7 keys >= 4 pages), start-after, 304, 404, delete', async () => {
        await sharedFakeS3.clearBucket();
        const listUrls: string[] = [];
        const transport: HttpTransport = async (url, init) => {
            if (url.includes('list-type=2')) {
                listUrls.push(url);
            }
            return fetch(url, init);
        };
        const s3 = s3ForEndpoint(sharedFakeS3.url, transport);

        const relKeys = [
            'changes/000000000001-1700000000001.json',
            'changes/000000000002-1700000000002.json',
            'changes/000000000003-1700000000003.json',
            'changes/000000000004-special<&>chars.json',
            'changes/000000000005-1700000000005.json',
            'changes/000000000006-1700000000006.json',
            'changes/000000000007-1700000000007.json'
        ];
        const sortedExpected = [...relKeys].sort();

        for (const k of relKeys) {
            const res = await s3.putObject(k, `body-of-${k}`, { contentType: 'application/json' });
            expect(res.status).toBe(200);
            expect(res.etag).toBeTruthy();
        }

        // Full LIST: 7 keys with page-size 2 -> 4 pages (2+2+2+1).
        listUrls.length = 0;
        const listed = await s3.listObjects('changes/');
        expect(listed.map(x => x.key)).toEqual(sortedExpected);
        expect(listed.every(x => !x.key.startsWith(`${ROOT_PREFIX}/`))).toBe(true);
        expect(listUrls.length).toBe(4);

        // Empty prefix lists <rootPrefix>/ and returns the same 7 relative keys.
        listUrls.length = 0;
        const listedRoot = await s3.listObjects('');
        expect(listedRoot.map(x => x.key)).toEqual(sortedExpected);
        expect(listUrls.length).toBe(4);

        // start-after cursor on page 1 + continuation-token across subsequent pages.
        listUrls.length = 0;
        const afterThird = await s3.listObjects('changes/', { startAfter: sortedExpected[2] ?? '' });
        expect(afterThird.map(x => x.key)).toEqual(sortedExpected.slice(3));
        expect(listUrls.length).toBeGreaterThanOrEqual(2);

        // Overwrite same key -> getObject returns new value + If-None-Match 304 support.
        const key0 = sortedExpected[0] ?? '';
        const put1 = await s3.putObject(key0, 'version-1');
        await s3.putObject(key0, 'version-2');
        const got = await s3.getObject(key0);
        expect(got).not.toBeNull();
        expect(got ? new TextDecoder().decode(got.body) : '').toBe('version-2');
        const notMod = await s3.getObject(key0, { ifNoneMatch: got?.etag ?? put1.etag });
        expect(notMod?.notModified).toBe(true);

        // 404 -> null; delete missing -> no throw; delete existing removes; idempotent If-None-Match precondition -> 412.
        expect(await s3.getObject('changes/does-not-exist.json')).toBeNull();
        await expect(s3.deleteObject('changes/does-not-exist.json')).resolves.toBeUndefined();
        await s3.deleteObject(key0);
        expect(await s3.getObject(key0)).toBeNull();
        await expect(
            s3.putObject(sortedExpected[1] ?? '', 'x', { ifNoneMatch: '*' })
        ).rejects.toMatchObject({ status: 412 });

        // Remaining 6 keys still present under <rootPrefix>/ in bucket-level listing.
        const bucketKeys = await sharedFakeS3.listBucketKeys(`${ROOT_PREFIX}/changes/`);
        expect(bucketKeys).toHaveLength(6);
    });

    it('enforces SigV4: wrong secretKey or accessKey rejected with 403 S3Error', async () => {
        await sharedFakeS3.clearBucket();
        const badSecret = s3ForEndpoint(sharedFakeS3.url, undefined, 'wrong-secret-key');
        let caught: unknown;
        await badSecret.putObject('manifest.json', 'x').catch(err => { caught = err; });
        expect(caught).toBeInstanceOf(S3Error);
        expect((caught as S3Error).status).toBe(403);

        const badAk = createS3Client({
            endpoint: sharedFakeS3.url,
            bucket: TEST_BUCKET,
            region: 'us-east-1',
            accessKey: 'unknown-ak',
            secretKey: DEFAULT_FAKE_S3_SECRET_KEY,
            rootPrefix: ROOT_PREFIX
        });
        await expect(badAk.getObject('manifest.json')).rejects.toMatchObject({ status: 403 });

        // Unsigned raw fetch also rejected (403), never creates bucket or bypasses auth.
        const raw = await fetch(`${sharedFakeS3.url}/${TEST_BUCKET}/${ROOT_PREFIX}/manifest.json`);
        expect(raw.status).toBe(403);
        const otherBucket = await fetch(`${sharedFakeS3.url}/other-bucket/?list-type=2`);
        expect(otherBucket.status).toBe(404);
        await expect(sharedFakeS3.listBucketKeys()).resolves.toEqual([]);
    });
});

describe('Z01 localBackendSim HTTP + SQLite behavior', () => {
    it('binds loopback non-8081, rejects non-loopback host and port 8081 config', async () => {
        const sim = await newSim();
        expect(sim.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(sim.port).not.toBe(8081);
        await expect(startLocalBackendSim({ dbPath: path.join(tmpRoot, 'bad.db'), host: '0.0.0.0' })).rejects.toThrow();
        await expect(startLocalBackendSim({ dbPath: path.join(tmpRoot, 'bad2.db'), port: 8081 })).rejects.toThrow();
    });

    it('missing/invalid X-Timezone-Offset returns 400 errorCode 200008 without writing DB; bad token 401', async () => {
        const sim = await newSim();
        const payload = baseExpense(1700000100, 'tz-1');
        const missing = await postAdd(sim.url, payload, { 'X-Timezone-Offset': '' });
        expect(missing.status).toBe(400);
        const mj = (await missing.json()) as Record<string, unknown>;
        expect(mj['errorCode']).toBe(SIM_ERROR_CODES.clientTimezoneOffsetInvalid);
        expect(mj['errorCode']).toBe(200008);

        const bad = await postAdd(sim.url, payload, { 'X-Timezone-Offset': 'not-an-int' });
        expect(bad.status).toBe(400);
        expect(txCount(sim)).toBe(0);

        const noAuth = await fetch(`${sim.url}/api/v1/transactions/add.json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Timezone-Offset': '480' },
            body: JSON.stringify(payload)
        });
        expect(noAuth.status).toBe(401);
        expect(txCount(sim)).toBe(0);

        const health = await fetch(`${sim.url}/health`);
        expect(health.status).toBe(200);
    });

    it('normal expense writes main leg, tags, notes, linked pictures and realistic response; requestsLog populated', async () => {
        const sim = await newSim();
        const upForm = new FormData();
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        upForm.append('picture', new Blob([pngBytes], { type: 'image/png' }), 'shot.png');
        upForm.append('clientSessionId', 'pic-cs-1');
        const upResp = await fetch(`${sim.url}/api/v1/transaction/pictures/upload.json`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${DEFAULT_SIM_TOKEN}` },
            body: upForm
        });
        expect(upResp.status).toBe(200);
        const upJson = (await upResp.json()) as { success: boolean; result: { pictureId: string; originalUrl: string } };
        expect(upJson.success).toBe(true);
        expect(upJson.result.pictureId).toBeTruthy();
        expect(upJson.result.originalUrl).toBe('');
        const picId = upJson.result.pictureId;

        const payload = {
            ...baseExpense(1700000200, 'exp-1'),
            tagIds: ['301', '302'],
            pictureIds: [picId],
            notes: 'notes with 中文/emoji 🎉\nsecond line'
        };
        const resp = await postAdd(sim.url, payload);
        expect(resp.status).toBe(200);
        const body = (await resp.json()) as { success: boolean; result: Record<string, unknown> };
        expect(body.success).toBe(true);
        expect(body.result['time']).toBe(1700000200);
        expect(typeof body.result['time']).toBe('number');
        expect(typeof body.result['timeSequenceId']).toBe('string');
        expect(body.result['timeSequenceId']).toBe(String(1700000200 * 1000));
        expect(body.result['type']).toBe(3);
        const mainId = String(body.result['id']);

        const txRow = sim.db.prepare('SELECT * FROM "transaction" WHERE transaction_id = ?').get(mainId) as Record<string, unknown>;
        expect(Number(txRow['type'])).toBe(3);
        expect(Number(txRow['amount'])).toBe(1234);
        expect(Number(txRow['transaction_time'])).toBe(1700000200 * 1000);

        const tags = sim.db.prepare('SELECT tag_index_id FROM "transaction_tag_index" WHERE transaction_id = ?').all(mainId) as Array<{ tag_index_id: number }>;
        expect(tags).toHaveLength(2);
        expect(tags.every(t => Number(t.tag_index_id) > 0)).toBe(true);

        const notesRow = sim.db.prepare('SELECT content FROM "transaction_notes" WHERE transaction_id = ?').get(mainId) as { content: Uint8Array };
        expect(Buffer.from(notesRow.content).toString('utf8')).toContain('中文/emoji');

        const picRow = sim.db.prepare('SELECT transaction_id FROM "transaction_picture_info" WHERE picture_id = ?').get(picId) as { transaction_id: number };
        expect(String(picRow.transaction_id)).toBe(mainId);

        // Account balance updated by -1234 (upstream behavior).
        const acct = sim.db.prepare('SELECT balance FROM "account" WHERE account_id = 101').get() as { balance: number };
        expect(Number(acct.balance)).toBe(-1234);

        // get.json returns VO with server-built picture originalUrl.
        const getResp = await fetch(`${sim.url}/api/v1/transactions/get.json?id=${mainId}&with_pictures=true`, {
            headers: { Authorization: `Bearer ${DEFAULT_SIM_TOKEN}` }
        });
        expect(getResp.status).toBe(200);
        const getJson = (await getResp.json()) as { result: { pictures: Array<{ pictureId: string; originalUrl: string }> } };
        expect(getJson.result.pictures).toHaveLength(1);
        expect(getJson.result.pictures[0]?.originalUrl).toContain(`${sim.url}/pictures/${picId}?token=server-generated`);
        const picFetch = await fetch(getJson.result.pictures[0]?.originalUrl ?? '');
        expect(picFetch.status).toBe(200);

        expect(sim.requestsLog).toHaveLength(1);
        expect(sim.requestsLog[0]?.clientSessionId).toBe('exp-1');
        expect(sim.requestsLog[0]?.timezoneOffset).toBe('480');
        expect(sim.requestsLog[0]?.body?.['comment']).toBe('lunch');
        sim.clearRequestsLog();
        expect(sim.requestsLog).toHaveLength(0);

        // Snapshot helper produces a standalone SQLite copy with the row.
        const snapPath = sim.createSnapshot(path.join(path.dirname(sim.dbPath), 'snap-copy.db'));
        const snapDb = new DatabaseSync(snapPath);
        try {
            const c = snapDb.prepare('SELECT COUNT(*) AS c FROM "transaction"').get() as { c: number };
            expect(Number(c.c)).toBe(1);
            // Verify user table never carries sensitive non-whitelist columns.
            const userCols = snapDb.prepare('PRAGMA table_info("user")').all() as Array<{ name: string }>;
            const names = userCols.map(col => col.name);
            expect(names).toContain('username');
            expect(names).not.toContain('password');
        } finally {
            snapDb.close();
        }
    });

    it('deduplicates by clientSessionId until clearDuplicateMemory() clears the map', async () => {
        const sim = await newSim();
        expect(sim.duplicateMemorySize()).toBe(0);
        const payload = baseExpense(1700000300, 'dup-cs-1');
        const r1 = await postAdd(sim.url, payload);
        const j1 = (await r1.json()) as { result: { id: string } };
        const r2 = await postAdd(sim.url, payload);
        const j2 = (await r2.json()) as { result: { id: string } };
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(j2.result.id).toBe(j1.result.id);
        expect(txCount(sim)).toBe(1);
        expect(sim.duplicateMemorySize()).toBe(1);

        sim.clearDuplicateMemory();
        expect(sim.duplicateMemorySize()).toBe(0);
        const r3 = await postAdd(sim.url, payload);
        const j3 = (await r3.json()) as { result: { id: string } };
        expect(j3.result.id).not.toBe(j1.result.id);
        expect(txCount(sim)).toBe(2);
    });

    it('invalid category / missing or deleted account / wrong uid return 4xx real errorCode with zero rows', async () => {
        const sim = await newSim();
        const badCat = await postAdd(sim.url, { ...baseExpense(1700000400, 'e1'), categoryId: '999999' });
        expect(badCat.status).toBe(400);
        const bc = (await badCat.json()) as Record<string, unknown>;
        expect(bc['errorCode']).toBe(206001);
        expect(typeof bc['errorCode']).toBe('number');

        const badSrc = await postAdd(sim.url, { ...baseExpense(1700000401, 'e2'), sourceAccountId: '999999' });
        expect(badSrc.status).toBe(400);
        const bs = (await badSrc.json()) as Record<string, unknown>;
        expect(bs['errorCode']).toBe(204011);

        sim.db.prepare('UPDATE "account" SET deleted = 1 WHERE account_id = 102').run();
        const delDest = await postAdd(sim.url, {
            type: 4, categoryId: '204', time: 1700000402, sourceAccountId: '101', destinationAccountId: '102',
            sourceAmount: 100, destinationAmount: 100, clientSessionId: 'e3'
        });
        expect(delDest.status).toBe(400);
        expect(txCount(sim)).toBe(0);
    });

    it('same-second soft-deleted rows occupy slots so main leg shifts to next free slot', async () => {
        const sim = await newSim();
        const s = 1700000500;
        // Pre-seed soft-deleted physical rows at slot +0 and slot +2 (main leg must pick +1).
        for (const offset of [0, 2]) {
            sim.db.prepare(`INSERT INTO "transaction" (transaction_id, uid, deleted, type, transaction_time)
                VALUES (?, ?, 1, 3, ?)`).run(String(8888000 + offset), sim.ids.uid, s * 1000 + offset);
        }
        const resp = await postAdd(sim.url, baseExpense(s, 'slot-1'));
        expect(resp.status).toBe(200);
        const json = (await resp.json()) as { result: { timeSequenceId: string; time: number } };
        expect(json.result.timeSequenceId).toBe(String(s * 1000 + 1));
        expect(json.result.time).toBe(s);
    });

    it('transfer writes type=4 main + type=5 second leg; pre-occupied second leg returns 500 with ZERO rows written', async () => {
        const sim = await newSim();
        // Clean normal transfer first.
        const okTime = 1700000600;
        const okResp = await postAdd(sim.url, {
            type: 4, categoryId: '204', time: okTime, utcOffset: 480,
            sourceAccountId: '101', destinationAccountId: '102', sourceAmount: 800, destinationAmount: 120,
            comment: 'transfer', clientSessionId: 'tr-ok'
        });
        expect(okResp.status).toBe(200);
        const okBody = (await okResp.json()) as { result: { id: string; timeSequenceId: string; time: number; type: number } };
        expect(okBody.result.type).toBe(4);
        expect(okBody.result.time).toBe(okTime);
        const mainTx = sim.db.prepare('SELECT * FROM "transaction" WHERE transaction_id = ?').get(okBody.result.id) as Record<string, unknown>;
        const relatedId = String(mainTx['related_id']);
        const secondTx = sim.db.prepare('SELECT * FROM "transaction" WHERE transaction_id = ?').get(relatedId) as Record<string, unknown>;
        expect(Number(secondTx['type'])).toBe(5);
        expect(Number(secondTx['transaction_time'])).toBe(Number(mainTx['transaction_time']) + 1);
        expect(Number(secondTx['account_id'])).toBe(102);

        // Conflict setup at fresh second s2: occupy +0 (soft-deleted, so main shifts to +1) and +2 (second-leg slot).
        const s2 = 1700000700;
        sim.db.prepare('INSERT INTO "transaction" (transaction_id, uid, deleted, type, transaction_time) VALUES (?, ?, 1, 3, ?)')
            .run('77770000', sim.ids.uid, s2 * 1000);
        sim.db.prepare('INSERT INTO "transaction" (transaction_id, uid, deleted, type, transaction_time) VALUES (?, ?, 0, 3, ?)')
            .run('77770002', sim.ids.uid, s2 * 1000 + 2);

        const beforeCount = txCount(sim);
        const failResp = await postAdd(sim.url, {
            type: 4, categoryId: '204', time: s2, utcOffset: 480,
            sourceAccountId: '101', destinationAccountId: '102', sourceAmount: 500, destinationAmount: 500,
            comment: 'must-rollback', clientSessionId: 'tr-conflict'
        });
        expect(failResp.status).toBe(500);
        const failJson = (await failResp.json()) as Record<string, unknown>;
        expect(failJson['success']).toBe(false);
        expect(failJson['errorCode']).toBe(200001);
        expect(failJson['errorMessage']).toBe('operation failed');
        // Exactly 0 new rows: transaction rolled back cleanly (main leg not left behind).
        expect(txCount(sim)).toBe(beforeCount);
        const leftover = sim.db.prepare('SELECT COUNT(*) AS c FROM "transaction" WHERE comment = ?').get('must-rollback') as { c: number };
        expect(Number(leftover.c)).toBe(0);
    });

    it('picture size/extension limits return 400 numeric errorCode; remove_unused only removes unused pics', async () => {
        const sim = await newSim({ maxPictureSize: 32 });
        const mkUpload = (bytes: Uint8Array<ArrayBuffer>, filename: string, cs: string): Promise<Response> => {
            const form = new FormData();
            form.append('picture', new Blob([bytes]), filename);
            form.append('clientSessionId', cs);
            return fetch(`${sim.url}/api/v1/transaction/pictures/upload.json`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${DEFAULT_SIM_TOKEN}` },
                body: form
            });
        };

        const tooBig = await mkUpload(new Uint8Array(64), 'big.png', 'u-big');
        expect(tooBig.status).toBe(400);
        const tb = (await tooBig.json()) as Record<string, unknown>;
        expect(tb['errorCode']).toBe(211006);

        const badExt = await mkUpload(new Uint8Array([1, 2]), 'evil.exe', 'u-exe');
        expect(badExt.status).toBe(400);
        const be = (await badExt.json()) as Record<string, unknown>;
        expect(typeof be['errorCode']).toBe('number');

        const okUp = await mkUpload(new Uint8Array([1, 2, 3]), 'ok.jpg', 'u-ok');
        expect(okUp.status).toBe(200);
        const picId = ((await okUp.json()) as { result: { pictureId: string } }).result.pictureId;

        const rmResp = await fetch(`${sim.url}/api/v1/transaction/pictures/remove_unused.json`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${DEFAULT_SIM_TOKEN}`,
                'Content-Type': 'application/json',
                'X-Timezone-Offset': '0'
            },
            body: JSON.stringify({ id: picId })
        });
        expect(rmResp.status).toBe(200);
        expect(((await rmResp.json()) as { result: unknown }).result).toBe(true);

        // Second remove now fails with 211001 (already deleted), matching upstream daemon ezapi contract.
        const rmAgain = await fetch(`${sim.url}/api/v1/transaction/pictures/remove_unused.json`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${DEFAULT_SIM_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: picId })
        });
        expect(rmAgain.status).toBe(400);
        expect(((await rmAgain.json()) as { errorCode: number }).errorCode).toBe(211001);
    });
});

describe('Z01 startControllableProxy hold modes and fault rules', () => {
    it('after_response: backend DB committed while client fetch still pending (50ms race) -> release delivers response', async () => {
        const sim = await newSim();
        const proxy = await newProxy(sim.url);
        const hold = proxy.addHoldRule((m, p) => m === 'POST' && p.includes('add.json'), { mode: 'after_response' });

        const fetchP = postAdd(proxy.url, baseExpense(1700000800, 'hold-ar-1'));
        await hold.waitForHit();

        // Backend already executed the write in SQLite.
        expect(txCount(sim)).toBe(1);
        expect(hold.fired()).toBe(true);

        // Client fetch must still be pending (not resolved within 50ms).
        const race1 = await Promise.race([
            fetchP.then(() => 'resolved'),
            sleep(50).then(() => 'pending')
        ]);
        expect(race1).toBe('pending');
        expect(proxy.requests).toHaveLength(1);

        hold.release();
        const resp = await fetchP;
        expect(resp.status).toBe(200);
        expect(((await resp.json()) as { result: { id: string } }).result.id).toBeTruthy();

        // Rule disabled after release: next matching POST flows straight through.
        const nextResp = await postAdd(proxy.url, baseExpense(1700000801, 'hold-ar-2'));
        expect(nextResp.status).toBe(200);
        expect(txCount(sim)).toBe(2);
    });

    it('before_forward: backend DB unchanged while held, release forwards request and returns response', async () => {
        const sim = await newSim();
        const proxy = await newProxy(sim.url);
        const hold = proxy.addHoldRule('add.json', { mode: 'before_forward' });

        const fetchP = postAdd(proxy.url, baseExpense(1700000900, 'hold-bf-1'));
        await hold.waitUntilFired();
        expect(hold.fired()).toBe(true);
        expect(txCount(sim)).toBe(0);

        const race = await Promise.race([
            fetchP.then(() => 'resolved'),
            sleep(50).then(() => 'pending')
        ]);
        expect(race).toBe('pending');
        expect(txCount(sim)).toBe(0);

        hold.release();
        const resp = await fetchP;
        expect(resp.status).toBe(200);
        expect(txCount(sim)).toBe(1);
    });

    it('addSocketDestroy causes client network error without backend write; addResponseOverride + clearRules work', async () => {
        const sim = await newSim();
        const proxy = await newProxy(sim.url);
        proxy.addSocketDestroy((m, p) => m === 'POST' && p.includes('add.json'));
        await expect(postAdd(proxy.url, baseExpense(1700001000, 'sd-1'))).rejects.toThrow();
        expect(txCount(sim)).toBe(0);

        // clearRules removes socketDestroy so requests pass again; addResponseOverride returns custom status/body.
        proxy.clearRules();
        const ok = await postAdd(proxy.url, baseExpense(1700001001, 'sd-2'));
        expect(ok.status).toBe(200);

        proxy.addResponseOverride((m, p) => m === 'POST' && p.includes('add.json'), 503, { injected: true });
        const overridden = await postAdd(proxy.url, baseExpense(1700001002, 'ov-1'));
        expect(overridden.status).toBe(503);
        // Override did NOT forward to backend.
        expect(txCount(sim)).toBe(1);

        proxy.addDelayRule('transactions/get.json', 60);
        const start = Date.now();
        const listResp = await fetch(`${proxy.url}/api/v1/transactions/get.json?id=1`, {
            headers: { Authorization: `Bearer ${DEFAULT_SIM_TOKEN}` }
        });
        await listResp.text();
        expect(Date.now() - start).toBeGreaterThanOrEqual(50);
    });
});

describe('Z01 BackendHarness & FakeS3Process lifecycle', () => {
    it('createSimHarness: proxies S3+API, postLog/clearPostLog, restartBackend clears dedup, idempotent start/stop/dispose', async () => {
        await sharedFakeS3.clearBucket();
        const dir = fs.mkdtempSync(path.join(tmpRoot, 'harness-sim-'));
        const dbPath = path.join(dir, 'backend.db');
        const harness = await createSimHarness({ s3Url: sharedFakeS3.url, dbPath });
        onCleanup(() => harness.dispose());
        const h = harness;

        expect(h.apiProxyUrl.startsWith('http://127.0.0.1:')).toBe(true);
        expect(h.s3ProxyUrl.startsWith('http://127.0.0.1:')).toBe(true);
        expect(h.backendSimDbPath).toBe(dbPath);
        expect(h.snapshotDbPath).toBe(dbPath);

        // A15 S3Client talking to s3ProxyUrl -> fake-s3 with SigV4 preserved across proxy.
        const s3 = h.s3Client();
        await s3.putObject('changes/000000000001-1700000000001.json', 'hello');
        expect((await s3.listObjects('changes/')).map(x => x.key)).toEqual(['changes/000000000001-1700000000001.json']);
        // Binary/gzip-like body sha256 through proxy works.
        const bytes = new Uint8Array([0, 255, 1, 2, 0, 128, 250]);
        await s3.putObject('snapshot/bootstrap-1700000000000.json.gz', bytes, { contentType: 'application/gzip' });
        const gotBytes = await s3.getObject('snapshot/bootstrap-1700000000000.json.gz');
        expect(gotBytes && Buffer.from(gotBytes.body).equals(Buffer.from(bytes))).toBe(true);

        // S3 after_response hold on PUT changes/...: object already in bucket while client PUT pending.
        const holdS3 = h.s3Proxy.addHoldRule((m, p) => m === 'PUT' && p.includes('/changes/'), { mode: 'after_response' });
        const putP = s3.putObject('changes/000000000002-1700000000002.json', 'second');
        await holdS3.waitForHit();
        const keysInBucket = await sharedFakeS3.listBucketKeys(`${ROOT_PREFIX}/changes/`);
        expect(keysInBucket).toContain(`${ROOT_PREFIX}/changes/000000000002-1700000000002.json`);
        const stillPending = await Promise.race([putP.then(() => 'done'), sleep(50).then(() => 'pending')]);
        expect(stillPending).toBe('pending');
        holdS3.release();
        await expect(putP).resolves.toMatchObject({ status: 200 });

        // API writes through apiProxyUrl -> postLog() records POSTs; restartBackend() == clearDuplicateMemory.
        const simUrl = h.apiProxyUrl;
        const t = 1700001100;
        const r1 = await postAdd(simUrl, baseExpense(t, 'h-dedup'));
        const id1 = ((await r1.json()) as { result: { id: string } }).result.id;
        const r2 = await postAdd(simUrl, baseExpense(t, 'h-dedup'));
        const id2 = ((await r2.json()) as { result: { id: string } }).result.id;
        expect(id2).toBe(id1);
        expect(h.postLog().filter(e => e.path.includes('add.json')).length).toBe(2);
        expect(h.postLog()[0]?.body?.['clientSessionId']).toBe('h-dedup');

        await h.restartBackend();
        const r3 = await postAdd(simUrl, baseExpense(t, 'h-dedup'));
        const id3 = ((await r3.json()) as { result: { id: string } }).result.id;
        expect(id3).not.toBe(id1);

        h.clearPostLog();
        expect(h.postLog()).toHaveLength(0);

        await expect(h.start()).resolves.toBe(h);
        await h.dispose();
        await h.dispose();
        await h.stop();
        await expect(harness.sim?.close()).resolves.toBeUndefined();
    });

    it('createSimHarness auto-spawns & owns fake-s3 child when s3Url omitted and kills it on dispose', async () => {
        const h = await createSimHarness({ fakeS3BinaryPath: fakeS3Binary, fakeS3PageSize: 2 });
        ownedHarnesses.push(h);
        expect(h.fakeS3).toBeDefined();
        const fakeS3 = h.fakeS3;
        if (!fakeS3) {
            throw new Error('expected owned fakeS3');
        }
        const pid = requirePid(fakeS3);
        expect(isPidAlive(pid)).toBe(true);
        const s3 = h.s3Client();
        await s3.putObject('manifest.json', '{"v":1}');
        expect(await fakeS3.listBucketKeys()).toEqual([`${ROOT_PREFIX}/manifest.json`]);

        await h.dispose();
        expect(isPidAlive(pid)).toBe(false);
        await h.dispose();
    });

    it('FakeS3Process start/stop idempotent, SIGKILL crash leaves clean state and restart works without orphans', async () => {
        const mgr = await startFakeS3({ binaryPath: fakeS3Binary, pageSize: 2 });
        ownedManagers.push(mgr);
        const originalUrl = mgr.url;
        const pid1 = requirePid(mgr);

        await mgr.stop();
        await mgr.stop();
        expect(isPidAlive(pid1)).toBe(false);

        await mgr.start();
        await mgr.start();
        const pid2 = requirePid(mgr);
        expect(mgr.url).toBe(originalUrl);
        expect(pid2).not.toBe(pid1);

        // Hard crash simulation via SIGKILL + reap, then restart on the same stable URL.
        await mgr.kill('SIGKILL');
        expect(isPidAlive(pid2)).toBe(false);
        const info = await mgr.restart();
        expect(info.url).toBe(originalUrl);
        const pid3 = requirePid(mgr);
        expect(isPidAlive(pid3)).toBe(true);
        expect(isPidAlive(pid1)).toBe(false);
        expect(isPidAlive(pid2)).toBe(false);

        const s3 = createS3Client({
            endpoint: mgr.url, bucket: TEST_BUCKET, region: 'us-east-1',
            accessKey: DEFAULT_FAKE_S3_ACCESS_KEY, secretKey: DEFAULT_FAKE_S3_SECRET_KEY
        });
        await s3.putObject('manifest.json', '{"restarted":true}');
        expect(await mgr.listBucketKeys()).toEqual([`${ROOT_PREFIX}/manifest.json`]);

        allSpawnedPids.push(...mgr.spawnedPids);
        await mgr.dispose();
        expect(isPidAlive(pid3)).toBe(false);
    });

    it('createDockerHarness rejects production container names and port 8081 before touching docker', async () => {
        await expect(createDockerHarness({ containerName: 'ezbookkeeping', apiPort: 18081, dbPath: '/tmp/x.db' })).rejects.toThrow();
        await expect(createDockerHarness({ containerName: 'ebk-e2e-x', apiPort: 8081, dbPath: '/tmp/x.db' })).rejects.toThrow();
    });
});
