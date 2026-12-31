import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { manifestKey } from '../../protocol/codec.ts';
import type { Manifest } from '../../protocol/types.ts';
import * as pushOutboxModule from '../pushOutbox.ts';
import { setEpochTransitionInProgress } from '../recovery.ts';
import type { S3Client } from '../s3Types.ts';
import { createOfflineSyncEngine } from '../engine.ts';
import {
    getStatusSnapshot,
    refreshStatusCountsFromDb,
    subscribeStatus,
    updateStatusSnapshot
} from '../syncStore.ts';

const DEVICE_ID = 'dev-engine-test';
const NORMAL_STEPS = ['manifest', 'pushOutbox', 'pullAcks', 'pushConfirm', 'pullChanges'];
const UTF8 = new TextEncoder();

const openDrivers: SqliteDriver[] = [];

beforeEach(() => {
    setEpochTransitionInProgress(false);
    updateStatusSnapshot({
        syncing: false,
        lastSyncAt: null,
        lastError: null,
        epoch: 1,
        macReachable: false,
        counts: {
            draftEditable: 0,
            pendingOutbox: 0,
            pushedUnacked: 0,
            failed: 0,
            quarantine: 0,
            cloudRestoredPending: 0,
            pendingConfirm: 0,
            deferredCount: 0
        }
    });
});

afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setEpochTransitionInProgress(false);
    while (openDrivers.length > 0) {
        const driver = openDrivers.pop();
        if (driver) {
            await driver.close?.();
        }
    }
});

async function newDriver(bootstrapDone = 1, epoch = 1): Promise<SqliteDriver> {
    const driver = await createTestDriverWithSchema();
    openDrivers.push(driver);
    await driver.run(
        'UPDATE "sync_state" SET "device_id" = ?, "bootstrap_done" = ?, "epoch" = ? WHERE "id" = 1',
        [DEVICE_ID, bootstrapDone, epoch]
    );
    return driver;
}

class FakeS3 implements S3Client {
    public readonly objects = new Map<string, Uint8Array>();
    public readonly etags = new Map<string, string>();
    public readonly putCalls: string[] = [];
    public readonly manifestGetOpts: ({ ifNoneMatch?: string } | undefined)[] = [];
    public readonly listCalls: string[] = [];
    public failManifest = false;
    public delayMs = 0;
    public activeGets = 0;
    public maxActiveGets = 0;

    private etagSeq = 0;

    public putRaw(key: string, body: unknown, etag?: string): void {
        const bytes = typeof body === 'string' ? UTF8.encode(body) : body as Uint8Array;
        this.objects.set(key, bytes);
        const nextEtag = etag ?? `etag-${++this.etagSeq}`;
        this.etags.set(key, nextEtag);
    }

    public async getObject(
        key: string,
        opts?: { ifNoneMatch?: string }
    ): Promise<{ body: Uint8Array; etag?: string; notModified?: boolean } | null> {
        if (key === manifestKey()) {
            this.manifestGetOpts.push(opts ? { ...opts } : undefined);
            if (this.failManifest) {
                throw new Error('simulated manifest network outage');
            }
        }
        this.activeGets++;
        this.maxActiveGets = Math.max(this.maxActiveGets, this.activeGets);
        try {
            if (this.delayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, this.delayMs));
            }
            const body = this.objects.get(key);
            if (!body) {
                return null;
            }
            const etag = this.etags.get(key);
            if (opts?.ifNoneMatch !== undefined && opts.ifNoneMatch === etag) {
                return { body: new Uint8Array(0), etag, notModified: true };
            }
            return etag !== undefined ? { body: new Uint8Array(body), etag } : { body: new Uint8Array(body) };
        } finally {
            this.activeGets--;
        }
    }

    public async putObject(
        key: string,
        body: Uint8Array | string
    ): Promise<{ status: number; etag?: string }> {
        this.putCalls.push(key);
        this.putRaw(key, typeof body === 'string' ? UTF8.encode(body) : new Uint8Array(body));
        return { status: 200 };
    }

    public async deleteObject(key: string): Promise<void> {
        this.objects.delete(key);
        this.etags.delete(key);
    }

    public async listObjects(prefix: string, opts?: { startAfter?: string }): Promise<{ key: string }[]> {
        this.listCalls.push(prefix);
        return Array.from(this.objects.keys())
            .filter(k => k.startsWith(prefix) && (!opts?.startAfter || k > opts.startAfter))
            .sort()
            .map(key => ({ key }));
    }
}

function putManifest(s3: FakeS3, epoch: number, overrides: Record<string, unknown> = {}, etag?: string): Manifest {
    const manifest: Manifest = {
        v: 1,
        uid: '1',
        epoch,
        schemaVersion: 1,
        bootstrapKey: `snapshot/bootstrap-${epoch}.json`,
        updatedAt: 1700000000,
        ...overrides
    } as Manifest;
    s3.putRaw(manifestKey(), JSON.stringify(manifest), etag ?? `manifest-etag-${epoch}-${JSON.stringify(overrides)}`);
    return manifest;
}

function putBootstrap(s3: FakeS3, key: string, epoch: number): void {
    const envelope = {
        v: 1,
        epoch,
        batchSeq: 10,
        lastChangesKey: '',
        createdAt: 1700000000,
        tables: {}
    };
    s3.putRaw(key, JSON.stringify(envelope));
}

async function insertOutboxRow(
    driver: SqliteDriver,
    seq: number,
    overrides: Partial<{ status: string; pushed_once: number; epoch: number; pending_confirm: number; last_error: string | null }> = {}
): Promise<void> {
    await driver.run(
        'INSERT INTO "outbox" ("seq", "epoch", "op", "local_id", "client_session_id", "status", "pushed_once", ' +
        '"payload", "payload_hash", "req_time_sec", "pending_confirm", "last_error") ' +
        'VALUES (?, ?, \'create\', ?, ?, ?, ?, ?, \'hash\', 1700000000, ?, ?)',
        [
            seq,
            overrides.epoch ?? 1,
            String(-seq),
            `csid-${seq}`,
            overrides.status ?? 'pending',
            overrides.pushed_once ?? 0,
            JSON.stringify({ type: 3, categoryId: '101', time: 1700000000, clientSessionId: `csid-${seq}` }),
            overrides.pending_confirm ?? 0,
            overrides.last_error ?? null
        ]
    );
}

function makeEngineDeps(driver: SqliteDriver, s3: FakeS3, steps: string[]) {
    return {
        getDriver: () => Promise.resolve(driver),
        s3,
        getDeviceConfig: () => ({ deviceId: DEVICE_ID }),
        onStep: (step: string) => {
            steps.push(step);
        }
    };
}

async function settleMicrotasks(): Promise<void> {
    for (let i = 0; i < 30; i++) {
        await Promise.resolve();
    }
}

describe('createOfflineSyncEngine', () => {
    it('① normal round emits exact step order and reuses ETag cache with If-None-Match on 304', async () => {
        const driver = await newDriver();
        const s3 = new FakeS3();
        putManifest(s3, 1, {}, 'etag-v1');
        const steps: string[] = [];
        const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, steps));

        await engine.runOnce();
        expect(steps).toEqual(NORMAL_STEPS);
        expect(s3.manifestGetOpts[0]).toBeUndefined();
        expect(getStatusSnapshot().syncing).toBe(false);
        expect(getStatusSnapshot().lastError).toBeNull();
        expect(getStatusSnapshot().lastSyncAt).not.toBeNull();

        steps.length = 0;
        await engine.runOnce();
        expect(steps).toEqual(NORMAL_STEPS);
        expect(s3.manifestGetOpts[1]).toEqual({ ifNoneMatch: 'etag-v1' });
    });

    it('② epoch mismatch runs re-bootstrap with 0 pushOutbox this round, then normal 5 steps next round', async () => {
        const driver = await newDriver(1, 1);
        await insertOutboxRow(driver, 1);
        const s3 = new FakeS3();
        putManifest(s3, 2);
        putBootstrap(s3, 'snapshot/bootstrap-2.json', 2);

        const steps: string[] = [];
        const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, steps));

        await engine.runOnce();
        expect(steps).toContain('reBootstrap');
        expect(steps).not.toContain('pushOutbox');
        expect(s3.putCalls.filter(k => k.startsWith('outbox/'))).toHaveLength(0);

        const stateRows = await driver.query<{ epoch: number; last_batch_seq: number }>(
            'SELECT "epoch", "last_batch_seq" FROM "sync_state" WHERE "id" = 1'
        );
        expect(Number(stateRows[0]?.epoch)).toBe(2);
        expect(Number(stateRows[0]?.last_batch_seq)).toBe(10);
        expect(getStatusSnapshot().counts.quarantine).toBe(1);

        steps.length = 0;
        await engine.runOnce();
        expect(steps).toEqual(NORMAL_STEPS);
    });

    it('③ bootstrap_done=0 returns early with 0 outbox PUT and 0 changes pull', async () => {
        const driver = await newDriver(0, 1);
        await insertOutboxRow(driver, 1);
        const s3 = new FakeS3();
        putManifest(s3, 1);
        const steps: string[] = [];
        const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, steps));

        await engine.runOnce();
        expect(steps).toEqual([]);
        expect(s3.putCalls).toHaveLength(0);
        expect(s3.listCalls).toHaveLength(0);
        expect(s3.manifestGetOpts).toHaveLength(0);
        expect(getStatusSnapshot().syncing).toBe(false);
    });

    it('④ concurrent runOnce() calls never overlap SQLite/S3 bodies and coalesce into at most one rerun', async () => {
        const driver = await newDriver();
        const s3 = new FakeS3();
        s3.delayMs = 10;
        putManifest(s3, 1);
        const steps: string[] = [];
        const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, steps));

        const results = await Promise.all([
            engine.runOnce(),
            engine.runOnce(),
            engine.runOnce(),
            engine.runOnce(),
            engine.runOnce()
        ]);
        expect(results).toHaveLength(5);
        expect(s3.maxActiveGets).toBe(1);
        expect(steps.length % NORMAL_STEPS.length).toBe(0);
        expect(steps.length).toBeGreaterThanOrEqual(NORMAL_STEPS.length);
        expect(steps.length).toBeLessThanOrEqual(NORMAL_STEPS.length * 2);
        for (let i = 0; i < steps.length; i += NORMAL_STEPS.length) {
            expect(steps.slice(i, i + NORMAL_STEPS.length)).toEqual(NORMAL_STEPS);
        }
    });

    it('⑤ pushOutbox rejection still runs pullAcks/pushConfirm/pullChanges and records lastError', async () => {
        const driver = await newDriver();
        const s3 = new FakeS3();
        putManifest(s3, 1);
        const spy = vi.spyOn(pushOutboxModule, 'pushOutbox').mockRejectedValueOnce(new Error('pushOutbox boom'));

        const steps: string[] = [];
        const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, steps));
        await engine.runOnce();

        expect(spy).toHaveBeenCalledTimes(1);
        expect(steps).toEqual(NORMAL_STEPS);
        expect(s3.listCalls.some(p => p.startsWith('acks/'))).toBe(true);
        expect(s3.listCalls).toContain('changes/');
        expect(getStatusSnapshot().lastError).toContain('pushOutbox boom');
        expect(getStatusSnapshot().syncing).toBe(false);
    });

    it('stops cleanly with upgrade lastError when manifest version/schemaVersion unsupported, and on missing manifest', async () => {
        const driver = await newDriver();
        const s3 = new FakeS3();
        putManifest(s3, 1, { schemaVersion: 99 });
        const steps: string[] = [];
        const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, steps));

        await engine.runOnce();
        expect(steps).toEqual(['manifest']);
        expect(getStatusSnapshot().lastError).toContain('升级');
        expect(getStatusSnapshot().syncing).toBe(false);

        // Missing manifest (404 -> null from S3Client)
        s3.objects.delete(manifestKey());
        s3.etags.delete(manifestKey());
        const engine2 = createOfflineSyncEngine(makeEngineDeps(driver, s3, []));
        await engine2.runOnce();
        expect(getStatusSnapshot().lastError).not.toBeNull();
        expect(s3.putCalls).toHaveLength(0);
        expect(getStatusSnapshot().syncing).toBe(false);
    });

    it('rejects concurrent epoch transition flag safely without pushing outbox', async () => {
        const driver = await newDriver(1, 1);
        await insertOutboxRow(driver, 5);
        const s3 = new FakeS3();
        putManifest(s3, 1);
        setEpochTransitionInProgress(true);
        try {
            const steps: string[] = [];
            const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, steps));
            await engine.runOnce();
            expect(steps).not.toContain('pushOutbox');
            expect(s3.putCalls.filter(k => k.startsWith('outbox/'))).toHaveLength(0);
        } finally {
            setEpochTransitionInProgress(false);
        }
    });
});

describe('syncStore and loop backoff', () => {
    it('⑥ subscribeStatus notifies updates, isolates throwing listeners, and stops after unsubscribe; counts match SQL rules', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const received: number[] = [];
        const badUnsub = subscribeStatus(() => {
            throw new Error('listener failure should be isolated');
        });
        const unsub = subscribeStatus(snap => {
            received.push(snap.counts.draftEditable);
        });

        updateStatusSnapshot({ counts: { draftEditable: 3 } });
        expect(received).toEqual([3]);
        unsub();
        updateStatusSnapshot({ counts: { draftEditable: 4 } });
        expect(received).toEqual([3]);
        badUnsub();

        const driver = await newDriver(1, 1);
        await insertOutboxRow(driver, 1, { status: 'pending', pushed_once: 0, epoch: 1 });
        await insertOutboxRow(driver, 2, { status: 'pending', pushed_once: 1, epoch: 1 });
        await insertOutboxRow(driver, 3, { status: 'pushed', pushed_once: 1, epoch: 1 });
        await insertOutboxRow(driver, 4, { status: 'failed', pushed_once: 1, epoch: 2 });
        await insertOutboxRow(driver, 5, {
            status: 'abandoned',
            pushed_once: 1,
            epoch: 1,
            last_error: 'epoch_reset_quarantine'
        });
        await driver.run(
            'INSERT INTO "outbox" ("seq", "epoch", "status", "pending_confirm", "local_id", "client_session_id", "payload", "last_error") ' +
            'VALUES (6, 1, \'acked\', 1, \'-6\', \'cs-6\', \'{}\', NULL)'
        );
        await driver.run(
            'INSERT INTO "deferred_replay" ("table_name", "record_id", "replay_ref", "batch_key", "batch_seq") ' +
            'VALUES (\'transaction\', \'99\', \'\', \'changes/000000000001-1700000000000.json\', 1)'
        );
        // Give outbox row seq=6 (acked, not counted in cloudRestored) and seq=1 (no mirror tx) presence:
        // rows 1,2,3,4 lack local transaction rows -> cloudRestoredPending = 4.
        const snap = await refreshStatusCountsFromDb(driver);
        expect(snap.counts).toEqual({
            draftEditable: 1,
            pendingOutbox: 2,
            pushedUnacked: 1,
            failed: 0,
            quarantine: 1,
            cloudRestoredPending: 4,
            pendingConfirm: 1,
            deferredCount: 1
        });
    });

    it('⑥ fake timers: start clamps minimum interval to >=15s, backs off exponentially to 5min cap, and resets on success', async () => {
        vi.useFakeTimers();
        const driver = await newDriver();
        const s3 = new FakeS3();
        putManifest(s3, 1);
        const steps: string[] = [];
        const engine = createOfflineSyncEngine({
            ...makeEngineDeps(driver, s3, steps),
            baseIntervalMs: 60_000
        });

        // Minimum interval clamp: start(5_000) -> clamped to 15_000.
        engine.start(5_000);
        await vi.advanceTimersByTimeAsync(14_999);
        expect(s3.manifestGetOpts).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        await settleMicrotasks();
        expect(s3.manifestGetOpts).toHaveLength(1);
        engine.stop();

        // Exponential backoff from base 20s -> 40s, 80s, 160s, 300s(cap), 300s(cap), then reset to 20s on success.
        s3.failManifest = true;
        steps.length = 0;
        engine.start(20_000);
        const expectedDelays = [20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
        for (let i = 0; i < expectedDelays.length; i++) {
            const prevCount = s3.manifestGetOpts.length;
            const delay = expectedDelays[i] ?? 0;
            await vi.advanceTimersByTimeAsync(delay - 1);
            await settleMicrotasks();
            expect(s3.manifestGetOpts.length).toBe(prevCount);
            await vi.advanceTimersByTimeAsync(1);
            await settleMicrotasks();
            expect(s3.manifestGetOpts.length).toBe(prevCount + 1);
        }

        // Now clear failure: after the current 300s timer fires and succeeds, interval returns to 20s.
        s3.failManifest = false;
        const beforeSuccess = s3.manifestGetOpts.length;
        await vi.advanceTimersByTimeAsync(300_000);
        await settleMicrotasks();
        expect(s3.manifestGetOpts.length).toBe(beforeSuccess + 1);

        await vi.advanceTimersByTimeAsync(19_999);
        await settleMicrotasks();
        expect(s3.manifestGetOpts.length).toBe(beforeSuccess + 1);
        await vi.advanceTimersByTimeAsync(1);
        await settleMicrotasks();
        expect(s3.manifestGetOpts.length).toBe(beforeSuccess + 2);
        engine.stop();
    });

    it('fake timers: triggerSoon 1s debounce coalesces bursts, and stop() cancels timers and prevents new rounds', async () => {
        vi.useFakeTimers();
        const driver = await newDriver();
        const s3 = new FakeS3();
        putManifest(s3, 1);
        const engine = createOfflineSyncEngine(makeEngineDeps(driver, s3, []));

        engine.triggerSoon();
        await vi.advanceTimersByTimeAsync(500);
        engine.triggerSoon();
        await vi.advanceTimersByTimeAsync(999);
        expect(s3.manifestGetOpts).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        await settleMicrotasks();
        expect(s3.manifestGetOpts).toHaveLength(1);

        engine.start(60_000);
        await vi.advanceTimersByTimeAsync(58_000);
        engine.triggerSoon();
        await vi.advanceTimersByTimeAsync(1_000);
        await settleMicrotasks();
        expect(s3.manifestGetOpts).toHaveLength(2);

        engine.stop();
        engine.triggerSoon();
        await vi.advanceTimersByTimeAsync(10_000_000);
        await settleMicrotasks();
        expect(s3.manifestGetOpts).toHaveLength(2);
        // Direct runOnce after stop() is also prevented.
        await engine.runOnce();
        expect(s3.manifestGetOpts).toHaveLength(2);

    });
});
