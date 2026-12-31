/**
 * Unit tests for U01 offline runtime composition root, public barrel and config store.
 * 100% offline: MemoryPlatform + node:sqlite drivers + in-memory S3Client mock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import * as barrel from '../index.ts';
import { getDbReady } from '../db/database.ts';
import type { SqliteDriver } from '../db/driver.ts';
import { createMemoryPlatform } from '../platform/memory.ts';
import type { MemoryPlatform } from '../platform/memory.ts';
import { createNodeSqliteDriver } from './helpers/node-sqlite.ts';
import {
    buildConfigQrPayloadJSON,
    clearOfflineDeviceConfig,
    generateOfflineDeviceId,
    loadOfflineDeviceConfig,
    OFFLINE_DEVICE_CONFIG_KEY,
    OFFLINE_S3_ACCESS_KEY_SECRET,
    OFFLINE_S3_SECRET_KEY_SECRET,
    parseOfflineConfigJSON,
    saveOfflineDeviceConfig
} from '../sync/configStore.ts';
import type { OfflineDeviceConfigWithSecrets } from '../sync/configStore.ts';
import type { S3Client } from '../sync/s3Types.ts';
import {
    getOfflinePictureResolver,
    getOfflinePlatform,
    getOfflineS3Client,
    getOfflineSyncEngine,
    importDeviceConfigAndBootstrap,
    initOfflineRuntime,
    isOfflineBootstrapped,
    resetOfflineRuntimeForTests,
    startOfflineSync,
    stopOfflineSync
} from '../runtime.ts';

const trackedDrivers: SqliteDriver[] = [];

function trackDriver(driver: SqliteDriver): SqliteDriver {
    trackedDrivers.push(driver);
    return driver;
}

function makeTrackedPlatform(): {
    platform: MemoryPlatform;
    createSqliteDriver: ReturnType<typeof vi.fn<(dbName: string) => Promise<SqliteDriver>>>;
} {
    const createSqliteDriver = vi.fn<(dbName: string) => Promise<SqliteDriver>>(async (dbName) => {
        void dbName;
        return trackDriver(createNodeSqliteDriver(':memory:'));
    });
    return { platform: createMemoryPlatform({ createSqliteDriver }), createSqliteDriver };
}

interface MemoryBucket {
    objects: Map<string, Uint8Array>;
    client: S3Client;
}

function createMemoryBucket(initial: Record<string, Uint8Array> = {}): MemoryBucket {
    const objects = new Map<string, Uint8Array>(Object.entries(initial));
    const encoder = new TextEncoder();
    const client: S3Client = {
        putObject: async (key, body) => {
            objects.set(key, typeof body === 'string' ? encoder.encode(body) : new Uint8Array(body));
            return { status: 200, etag: `"etag-${objects.size}"` };
        },
        getObject: async (key) => {
            const body = objects.get(key);
            if (!body) {
                return null;
            }
            return { body: new Uint8Array(body), etag: `"etag-${body.byteLength}"` };
        },
        deleteObject: async (key) => {
            objects.delete(key);
        },
        listObjects: async (prefix, opts) => {
            const after = opts?.startAfter ?? '';
            return Array.from(objects.keys())
                .filter(k => k.startsWith(prefix) && k > after)
                .sort()
                .map(key => ({ key }));
        }
    };
    return { objects, client };
}

function makeFullConfig(overrides: Partial<OfflineDeviceConfigWithSecrets> = {}): OfflineDeviceConfigWithSecrets {
    return {
        v: 1,
        s3Endpoint: 'https://s3.cn-south-1.qiniucs.com',
        s3Region: 'cn-south-1',
        bucket: 'my-ebk-bucket',
        rootPrefix: 'ebk-sync/v1',
        deviceId: 'dev-a1b2c3d4',
        uid: '10001',
        accessKey: 'AKIA-VERY-SECRET-ACCESS-001',
        secretKey: 'SK-SUPER-SECRET-VALUE-XYZ-002',
        ...overrides
    };
}

function expectChineseError(err: unknown): boolean {
    return err instanceof Error && /[\u4e00-\u9fa5]/.test(err.message);
}

function gzipEnvelope(value: unknown): Uint8Array {
    return new Uint8Array(gzipSync(Buffer.from(JSON.stringify(value))));
}

describe('U01 configStore.ts', () => {
    it('stores AK/SK only in secureStore and non-secret JSON in keyValueStore, roundtrips cleanly', async () => {
        const platform = createMemoryPlatform();
        const cfg = makeFullConfig();
        await saveOfflineDeviceConfig(platform, cfg);

        const rawKv = await platform.keyValueStore.getItem(OFFLINE_DEVICE_CONFIG_KEY);
        expect(rawKv).toBeTruthy();
        expect(rawKv).not.toContain(cfg.accessKey);
        expect(rawKv).not.toContain(cfg.secretKey);
        const parsedKv = JSON.parse(rawKv ?? '{}') as Record<string, unknown>;
        expect('accessKey' in parsedKv).toBe(false);
        expect('secretKey' in parsedKv).toBe(false);
        expect(parsedKv['v']).toBe(1);
        expect(parsedKv['deviceId']).toBe('dev-a1b2c3d4');

        expect(await platform.secureStore.getSecret(OFFLINE_S3_ACCESS_KEY_SECRET)).toBe(cfg.accessKey);
        expect(await platform.secureStore.getSecret(OFFLINE_S3_SECRET_KEY_SECRET)).toBe(cfg.secretKey);

        const loaded = await loadOfflineDeviceConfig(platform);
        expect(loaded).toEqual(cfg);

        // Stable deviceId across repeated loads / saves; secrets never touch KV.
        await saveOfflineDeviceConfig(platform, cfg);
        const again = await loadOfflineDeviceConfig(platform);
        expect(again?.deviceId).toBe('dev-a1b2c3d4');
        expect(await platform.keyValueStore.getItem(OFFLINE_DEVICE_CONFIG_KEY)).not.toContain(cfg.secretKey);

        await clearOfflineDeviceConfig(platform);
        expect(await loadOfflineDeviceConfig(platform)).toBeNull();
    });

    it('loadOfflineDeviceConfig returns null on missing secrets, corrupt JSON or invalid stored fields', async () => {
        const platform = createMemoryPlatform();
        expect(await loadOfflineDeviceConfig(platform)).toBeNull();

        await saveOfflineDeviceConfig(platform, makeFullConfig());
        await platform.secureStore.removeSecret(OFFLINE_S3_SECRET_KEY_SECRET);
        expect(await loadOfflineDeviceConfig(platform)).toBeNull();

        await platform.keyValueStore.setItem(OFFLINE_DEVICE_CONFIG_KEY, '{broken json');
        expect(await loadOfflineDeviceConfig(platform)).toBeNull();

        const invalidId = JSON.stringify({ v: 1, s3Endpoint: 'https://e', s3Region: 'r', bucket: 'b', deviceId: 'bad:id' });
        await platform.keyValueStore.setItem(OFFLINE_DEVICE_CONFIG_KEY, invalidId);
        await platform.secureStore.setSecret(OFFLINE_S3_ACCESS_KEY_SECRET, 'ak');
        await platform.secureStore.setSecret(OFFLINE_S3_SECRET_KEY_SECRET, 'sk');
        expect(await loadOfflineDeviceConfig(platform)).toBeNull();
    });

    it('saveOfflineDeviceConfig validates before persisting anything', async () => {
        const platform = createMemoryPlatform();
        await expect(saveOfflineDeviceConfig(platform, makeFullConfig({ deviceId: 'phone:1' })))
            .rejects.toSatisfy(expectChineseError);
        await expect(saveOfflineDeviceConfig(platform, makeFullConfig({ bucket: '  ' })))
            .rejects.toSatisfy(expectChineseError);
        await expect(saveOfflineDeviceConfig(platform, makeFullConfig({ accessKey: '' })))
            .rejects.toSatisfy(expectChineseError);
        await expect(saveOfflineDeviceConfig(platform, makeFullConfig({ secretKey: '' })))
            .rejects.toSatisfy(expectChineseError);
        await expect(saveOfflineDeviceConfig(platform, makeFullConfig({ s3Endpoint: '' })))
            .rejects.toSatisfy(expectChineseError);
        expect(await platform.keyValueStore.getItem(OFFLINE_DEVICE_CONFIG_KEY)).toBeNull();
        expect(await platform.secureStore.getSecret(OFFLINE_S3_ACCESS_KEY_SECRET)).toBeNull();
    });

    it('parseOfflineConfigJSON rejects bad JSON / missing bucket / illegal deviceId with Chinese errors', () => {
        for (const badText of [
            'not valid json{{{',
            '',
            JSON.stringify({ s3Endpoint: 'https://e', s3Region: 'r', accessKey: 'a', secretKey: 's', deviceId: 'dev1' }),
            JSON.stringify({ s3Endpoint: 'https://e', s3Region: 'r', bucket: 'b', accessKey: 'a', secretKey: 's', deviceId: 'dev:9' }),
            JSON.stringify({ s3Endpoint: 'https://e', s3Region: 'r', bucket: 'b', accessKey: '', secretKey: 's' })
        ]) {
            try {
                parseOfflineConfigJSON(badText);
                throw new Error('expected parseOfflineConfigJSON to throw');
            } catch (err) {
                expect(expectChineseError(err)).toBe(true);
            }
        }
    });

    it('parseOfflineConfigJSON accepts flat / nested outer JSON and auto-generates missing deviceId', () => {
        const generated = parseOfflineConfigJSON(JSON.stringify({
            s3Endpoint: 'https://s3.example.com',
            s3Region: 'region-1',
            bucket: 'bucket-a',
            accessKey: 'ak-1',
            secretKey: 'sk-1'
        }));
        expect(generated.deviceId).toMatch(/^dev-[0-9a-f]{8}$/);
        expect(generated.v).toBe(1);
        expect(generated.s3Region).toBe('region-1');

        const nested = parseOfflineConfigJSON(JSON.stringify({
            s3: {
                s3_endpoint: 'https://s3.example.com/base',
                s3_region: 'cn-north-1',
                bucket: 'nested-bucket',
                access_key: 'ak-2',
                secret_key: 'sk-2',
                root_prefix: 'custom/v2'
            },
            macBaseUrl: 'http://192.168.1.5:8081'
        }));
        expect(nested.s3Endpoint).toBe('https://s3.example.com/base');
        expect(nested.bucket).toBe('nested-bucket');
        expect(nested.rootPrefix).toBe('custom/v2');
        expect(nested.deviceId).toMatch(/^dev-[0-9a-f]{8}$/);

        const qrJson = buildConfigQrPayloadJSON(generated);
        expect(parseOfflineConfigJSON(qrJson)).toEqual(generated);
    });

    it('generateOfflineDeviceId produces unique IDs matching dev-xxxxxxxx', () => {
        const a = generateOfflineDeviceId();
        const b = generateOfflineDeviceId();
        expect(a).not.toBe(b);
        expect(a).toMatch(/^dev-[0-9a-f]{8}$/);
    });
});

describe('U01 public barrel index.ts', () => {
    it('loads cleanly in Node without Capacitor installed and exposes expected entries', () => {
        expect(typeof barrel.isOfflineMode).toBe('function');
        expect(typeof barrel.initOfflineRuntime).toBe('function');
        expect(typeof barrel.importDeviceConfigAndBootstrap).toBe('function');
        expect(typeof barrel.isOfflineBootstrapped).toBe('function');
        expect(typeof barrel.subscribeStatus).toBe('function');
        expect(typeof barrel.getStatusSnapshot).toBe('function');
        const keys = barrel as unknown as Record<string, unknown>;
        expect(keys['createCapacitorPlatform']).toBeUndefined();
        expect(keys['createCapacitorSqliteDriver']).toBeUndefined();
    });
});

describe('U01 runtime.ts offline lifecycle & bootstrap', () => {
    beforeEach(() => {
        vi.stubGlobal('__EBK_OFFLINE__', true);
    });

    afterEach(async () => {
        resetOfflineRuntimeForTests();
        const closing = trackedDrivers.map(d => d.close?.());
        await Promise.allSettled(closing);
        trackedDrivers.length = 0;
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('non-offline mode init resolves as a no-op and never touches Capacitor, localStorage or SQLite', async () => {
        vi.stubGlobal('__EBK_OFFLINE__', false);
        resetOfflineRuntimeForTests();
        const { platform, createSqliteDriver } = makeTrackedPlatform();

        const lsSpy = vi.fn(() => { throw new Error('localStorage accessed'); });
        const originalLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: lsSpy });
        const capSpy = vi.fn(() => true);
        vi.stubGlobal('Capacitor', { isNativePlatform: capSpy });

        try {
            await Promise.all([initOfflineRuntime({ platform }), initOfflineRuntime({ platform })]);
            expect(lsSpy).not.toHaveBeenCalled();
            expect(capSpy).not.toHaveBeenCalled();
            expect(createSqliteDriver).not.toHaveBeenCalled();
            expect(getOfflineSyncEngine()).toBeNull();
            expect(getOfflineS3Client()).toBeNull();
            expect(() => getOfflinePlatform()).toThrow(/尚未初始化/);
            await expect(importDeviceConfigAndBootstrap(makeFullConfig())).rejects.toThrow(/非离线模式/);
        } finally {
            if (originalLs) {
                Object.defineProperty(globalThis, 'localStorage', originalLs);
            } else {
                delete (globalThis as Record<string, unknown>)['localStorage'];
            }
        }
    });

    it('unconfigured concurrent init shares one Promise, migrates once, resolves dbReady without polling', async () => {
        const { platform, createSqliteDriver } = makeTrackedPlatform();
        resetOfflineRuntimeForTests(platform);

        const p1 = initOfflineRuntime();
        const p2 = initOfflineRuntime();
        const p3 = initOfflineRuntime();
        expect(p1).toBe(p2);
        expect(p2).toBe(p3);
        await Promise.all([p1, p2, p3]);

        expect(createSqliteDriver).toHaveBeenCalledTimes(1);
        expect(createSqliteDriver).toHaveBeenCalledWith('ebk_offline');
        const driver = await getDbReady();
        expect(driver).toBeDefined();
        await expect(isOfflineBootstrapped()).resolves.toBe(false);
        expect(getOfflineSyncEngine()).toBeNull();
        expect(getOfflineS3Client()).toBeNull();
        expect(platform.networkListenerCount()).toBe(0);

        const resolverA = getOfflinePictureResolver();
        expect(resolverA).toBe(getOfflinePictureResolver());
        await expect(resolverA.resolvePicturesForMain('-999999')).resolves.toBeUndefined();

        // Subsequent calls remain idempotent and do not create another driver.
        await initOfflineRuntime();
        expect(createSqliteDriver).toHaveBeenCalledTimes(1);

        // Injected driver path via resetOfflineRuntimeForTests(platform, nodeDriver) also works.
        const nodeDriver = trackDriver(createNodeSqliteDriver(':memory:'));
        resetOfflineRuntimeForTests(platform, nodeDriver);
        await initOfflineRuntime();
        await expect(isOfflineBootstrapped()).resolves.toBe(false);
    });

    function buildBootstrapFixture(cfg: OfflineDeviceConfigWithSecrets) {
        const envelope = {
            v: 1,
            epoch: 4,
            batchSeq: 37,
            lastChangesKey: 'changes/000000000037.json',
            createdAt: 1_700_000_000,
            tables: {}
        };
        const bucket = createMemoryBucket({
            'manifest.json': new TextEncoder().encode(JSON.stringify({
                v: 1, uid: '10001', epoch: 4, schemaVersion: 1,
                bootstrapKey: 'bootstrap/initial.sqlite.gz', updatedAt: 1_700_000_000
            })),
            'bootstrap/initial.sqlite.gz': gzipEnvelope(envelope),
            [`device_state/${cfg.deviceId}.json`]: new TextEncoder().encode(JSON.stringify({
                v: 1, epoch: 4, deviceId: cfg.deviceId, maxReplayedSeq: 88, updatedAt: 1_700_000_000
            })),
            [`outbox/${cfg.deviceId}/000000000095.json`]: new TextEncoder().encode('{}')
        });
        return { envelope, bucket };
    }

    it('importDeviceConfigAndBootstrap imports manifest bootstrap, raises seq waterline, persists & runs engine', async () => {
        const cfg = makeFullConfig({ rootPrefix: undefined });
        const { envelope, bucket } = buildBootstrapFixture(cfg);
        const { platform } = makeTrackedPlatform();
        const s3Factory = vi.fn(() => bucket.client);
        resetOfflineRuntimeForTests(platform, undefined, { createS3Client: s3Factory });

        await initOfflineRuntime();
        expect(getOfflineSyncEngine()).toBeNull();

        await importDeviceConfigAndBootstrap(cfg);

        await expect(isOfflineBootstrapped()).resolves.toBe(true);
        const driver = await getDbReady();
        const rows = await driver.query<Record<string, unknown>>('SELECT * FROM "sync_state" WHERE "id" = 1');
        const state = rows[0];
        expect(Number(state?.['last_batch_seq'])).toBe(envelope.batchSeq);
        expect(Number(state?.['epoch'])).toBe(envelope.epoch);
        expect(state?.['last_changes_key']).toBe(envelope.lastChangesKey);
        // H = max(88, 95) = 95 -> max_issued_seq = H + 100 safety margin = 195 (> H).
        expect(Number(state?.['max_issued_seq'])).toBe(195);

        const persisted = await loadOfflineDeviceConfig(platform);
        expect(persisted?.deviceId).toBe(cfg.deviceId);
        expect(persisted?.accessKey).toBe(cfg.accessKey);
        const kvRaw = await platform.keyValueStore.getItem(OFFLINE_DEVICE_CONFIG_KEY);
        expect(kvRaw).not.toContain(cfg.accessKey);
        expect(kvRaw).not.toContain(cfg.secretKey);

        expect(getOfflineSyncEngine()).not.toBeNull();
        expect(getOfflineS3Client()).toBe(bucket.client);
        expect(platform.networkListenerCount()).toBe(1);

        // Network recovery hook triggers when back online; stop is idempotent.
        platform.setOnline(false);
        platform.setOnline(true);
        stopOfflineSync();
        stopOfflineSync();
        expect(platform.networkListenerCount()).toBe(0);
        startOfflineSync();
        expect(platform.networkListenerCount()).toBe(1);
    });

    it('cold start with persisted config auto-creates and starts sync engine and picture resolver', async () => {
        const cfg = makeFullConfig();
        const { platform } = makeTrackedPlatform();
        await saveOfflineDeviceConfig(platform, cfg);
        const { bucket } = buildBootstrapFixture(cfg);
        const s3Factory = vi.fn(() => bucket.client);
        resetOfflineRuntimeForTests(platform, undefined, { createS3Client: s3Factory });

        await initOfflineRuntime();
        expect(getOfflineSyncEngine()).not.toBeNull();
        expect(getOfflineS3Client()).toBe(bucket.client);
        expect(platform.networkListenerCount()).toBe(1);
        expect(getOfflinePictureResolver()).toBeDefined();
    });

    it('throws explicit Chinese --export-bootstrap hint when manifest.bootstrapKey is empty', async () => {
        const cfg = makeFullConfig();
        const { bucket } = buildBootstrapFixture(cfg);
        bucket.objects.set('manifest.json', new TextEncoder().encode(JSON.stringify({
            v: 1, uid: '10001', epoch: 4, schemaVersion: 1, bootstrapKey: '', updatedAt: 1
        })));
        const { platform } = makeTrackedPlatform();
        resetOfflineRuntimeForTests(platform, undefined, { createS3Client: () => bucket.client });
        await initOfflineRuntime();

        await expect(importDeviceConfigAndBootstrap(cfg)).rejects.toThrow(/请先在 Mac 运行一次 sync-daemon --export-bootstrap/);
        await expect(isOfflineBootstrapped()).resolves.toBe(false);
    });

    it('warns instead of failing import when post-bootstrap high-water / sync network calls fail', async () => {
        const cfg = makeFullConfig({ rootPrefix: undefined });
        const { bucket } = buildBootstrapFixture(cfg);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const flakyS3: S3Client = {
            ...bucket.client,
            listObjects: async () => { throw new Error('simulated network outage'); }
        };
        const { platform } = makeTrackedPlatform();
        resetOfflineRuntimeForTests(platform, undefined, { createS3Client: () => flakyS3 });
        await initOfflineRuntime();

        await expect(importDeviceConfigAndBootstrap(cfg)).resolves.toBeUndefined();
        await expect(isOfflineBootstrapped()).resolves.toBe(true);
        expect(warnSpy).toHaveBeenCalled();
    });
});

describe('U01 source import boundary checks', () => {
    it('runtime.ts has no static imports of forbidden modules and only dynamic bridge import', () => {
        const runtimePath = fileURLToPath(new URL('../runtime.ts', import.meta.url));
        const source = readFileSync(runtimePath, 'utf8');
        const staticSpecifiers = Array.from(
            source.matchAll(/^\s*import\s+(?!type\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm),
            m => m[1] ?? ''
        );
        for (const spec of staticSpecifiers) {
            expect(spec).not.toContain('userstate');
            expect(spec).not.toContain('services');
            expect(spec).not.toContain('platform/capacitor');
        }
        expect(source).toMatch(/if\s*\(isOfflineMode\(\)\)\s*\{[\s\S]*?await import\('\.\/platform\/capacitor/);

        const indexPath = fileURLToPath(new URL('../index.ts', import.meta.url));
        const indexSource = readFileSync(indexPath, 'utf8');
        expect(indexSource).not.toMatch(/export\s+[^;]*platform\/capacitor/);
        expect(indexSource).not.toMatch(/import\s+[^;]*platform\/capacitor/);
    });
});
