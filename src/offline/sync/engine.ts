/**
 * Single-round offline sync engine orchestration, epoch gate and loop backoff (task A23).
 *
 * Fixed normal-round order:
 *   manifest → pushOutbox → pullAcks → pushConfirm → pullChanges
 * (`pullAcks` + its re-key MUST finish before `pullAndApplyChanges` per A19; `pushConfirm` runs right
 * after `pullAcks` so the daemon can clean consumed acks as early as possible).
 *
 * Epoch gate (D25, plan §8.3 line 751 and §8.4.2 情形 C):
 * - Reads `manifest.json` with in-memory `If-None-Match` ETag caching (304 reuses cached manifest;
 *   cold process start has no cache and sends no conditional header).
 * - Validates `v === 1` and `schemaVersion === 1` (otherwise stops round with upgrade hint in `lastError`).
 * - When `manifest.epoch !== sync_state.epoch` (or an epoch transition is flagged), runs A22
 *   `performEpochRebootstrap` and — per plan line 751「后本轮不再推」— ENDS this round immediately
 *   without PUSH outbox (or any further step); the next round runs the normal 4 steps from new cursors.
 */

import type { SqliteDriver } from '../db/driver.ts';
import type { FileStore, Platform } from '../platform/ports.ts';
import { manifestKey } from '../protocol/codec.ts';
import { PROTOCOL_V, SCHEMA_VERSION } from '../protocol/types.ts';
import type { Manifest } from '../protocol/types.ts';
import { pullAndApplyChanges } from './applyChanges.ts';
import { pullAcks } from './pullAcks.ts';
import { pushConfirm } from './pushConfirm.ts';
import { pushOutbox } from './pushOutbox.ts';
import { isEpochTransitionInProgress, performEpochRebootstrap } from './recovery.ts';
import { isS3StatusError } from './s3Types.ts';
import type { S3Client } from './s3Types.ts';
import { refreshStatusCountsFromDb, updateStatusSnapshot } from './syncStore.ts';

export const DEFAULT_BASE_INTERVAL_MS = 60_000;
export const MIN_INTERVAL_FLOOR_MS = 15_000;
export const MAX_BACKOFF_INTERVAL_MS = 5 * 60_000;
export const TRIGGER_SOON_DEBOUNCE_MS = 1_000;

export type SyncStepName =
    | 'manifest'
    | 'reBootstrap'
    | 'pushOutbox'
    | 'pullAcks'
    | 'pushConfirm'
    | 'pullChanges';

export interface OfflineSyncEngineDeps {
    getDriver: () => Promise<SqliteDriver>;
    s3: S3Client;
    getDeviceConfig: () => { deviceId: string };
    onStep?: (step: string) => void;
    onMacProbe?: () => Promise<void>;
    minIntervalMs?: number;
    baseIntervalMs?: number;
    /** Optional file store / platform passed through to A17 `pushOutbox` for staging pictures. */
    fileStore?: FileStore;
    platform?: Pick<Platform, 'fileStore'>;
    onBalanceChanged?: () => void;
    onChangesCommitted?: () => void;
}

export interface OfflineSyncEngine {
    runOnce(): Promise<void>;
    start(baseIntervalMs?: number): void;
    stop(): void;
    triggerSoon(): void;
}

function errorMessage(err: unknown): string {
    if (err instanceof Error && err.message) {
        return err.message;
    }
    return String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unrefTimer(handle: ReturnType<typeof setTimeout>): void {
    (handle as unknown as { unref?: () => void }).unref?.();
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

function parseAndValidateManifest(rawText: string): Manifest {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText) as unknown;
    } catch (err) {
        throw new Error(`manifest.json is not valid JSON: ${errorMessage(err)}`);
    }
    if (!isRecord(parsed)) {
        throw new Error('Invalid manifest.json: expected a JSON object');
    }
    if (parsed['v'] !== PROTOCOL_V || parsed['schemaVersion'] !== SCHEMA_VERSION) {
        throw new Error(
            `Unsupported manifest version v=${String(parsed['v'])}, schemaVersion=${String(parsed['schemaVersion'])} ` +
            `(expected v=${PROTOCOL_V}, schemaVersion=${SCHEMA_VERSION}): 请升级 APK / sync-daemon 后重试 (client/daemon upgrade required)`
        );
    }
    const epoch = parsed['epoch'];
    if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1) {
        throw new Error(`Invalid manifest.json epoch: ${String(epoch)}`);
    }
    return {
        v: PROTOCOL_V,
        uid: typeof parsed['uid'] === 'string' ? parsed['uid'] : '',
        epoch,
        schemaVersion: SCHEMA_VERSION,
        bootstrapKey: typeof parsed['bootstrapKey'] === 'string' ? parsed['bootstrapKey'] : '',
        updatedAt: typeof parsed['updatedAt'] === 'number' ? parsed['updatedAt'] : 0
    };
}

export function createOfflineSyncEngine(deps: OfflineSyncEngineDeps): OfflineSyncEngine {
    let runningPromise: Promise<void> | null = null;
    let pendingRerun = false;
    let stopped = false;

    // Process-local manifest ETag cache (cold restart starts empty -> unconditional GET).
    let cachedManifest: Manifest | null = null;
    let cachedManifestEtag: string | null = null;

    let loopActive = false;
    let loopTimer: ReturnType<typeof setTimeout> | null = null;
    let triggerTimer: ReturnType<typeof setTimeout> | null = null;
    let baseIntervalMs = resolveBaseInterval(deps.baseIntervalMs);
    let currentIntervalMs = baseIntervalMs;
    let lastRoundOk = true;

    function resolveBaseInterval(explicit?: number): number {
        const minAllowed = Math.max(MIN_INTERVAL_FLOOR_MS, deps.minIntervalMs ?? MIN_INTERVAL_FLOOR_MS);
        const requested = explicit ?? deps.baseIntervalMs ?? DEFAULT_BASE_INTERVAL_MS;
        return Math.max(minAllowed, requested);
    }

    function safeStep(step: SyncStepName): void {
        if (!deps.onStep) {
            return;
        }
        try {
            deps.onStep(step);
        } catch (err) {
            console.warn('[offline/sync/engine] onStep hook threw:', err);
        }
    }

    async function fetchManifestWithCache(s3: S3Client): Promise<Manifest> {
        const requestOpts = cachedManifestEtag ? { ifNoneMatch: cachedManifestEtag } : undefined;
        let res: Awaited<ReturnType<S3Client['getObject']>>;
        try {
            res = await s3.getObject(manifestKey(), requestOpts);
        } catch (err) {
            if (isS3StatusError(err, 304) && cachedManifest) {
                return cachedManifest;
            }
            throw err;
        }

        if (!res) {
            throw new Error(
                'Bucket has no manifest (manifest.json 不存在): 请先在 Mac 启动一次 sync-daemon 发布初始快照'
            );
        }
        if (res.notModified) {
            if (cachedManifest) {
                if (res.etag) {
                    cachedManifestEtag = res.etag;
                }
                return cachedManifest;
            }
            // Defensive fallback: 304 without cached manifest (should not happen) -> unconditional GET.
            cachedManifestEtag = null;
            const fresh = await s3.getObject(manifestKey());
            if (!fresh || fresh.notModified) {
                throw new Error('manifest.json not available after conditional request');
            }
            const manifest = parseAndValidateManifest(UTF8_DECODER.decode(fresh.body));
            cachedManifest = manifest;
            cachedManifestEtag = fresh.etag ?? null;
            return manifest;
        }

        const manifest = parseAndValidateManifest(UTF8_DECODER.decode(res.body));
        cachedManifest = manifest;
        cachedManifestEtag = res.etag ?? null;
        return manifest;
    }

    async function readLocalEpoch(driver: SqliteDriver): Promise<number> {
        const rows = await driver.query<{ epoch: number | string }>(
            'SELECT "epoch" FROM "sync_state" WHERE "id" = 1'
        );
        return Number(rows[0]?.epoch ?? 1);
    }

    /**
     * Executes one round. Returns `true` when the round had zero step errors (loop resets backoff).
     */
    async function runSingleRound(): Promise<boolean> {
        updateStatusSnapshot({ syncing: true, lastError: null });
        const errors: string[] = [];
        let ok = true;

        try {
            let driver: SqliteDriver;
            try {
                driver = await deps.getDriver();
            } catch (err) {
                updateStatusSnapshot({ lastError: `getDriver: ${errorMessage(err)}` });
                return false;
            }

            // 1. Bootstrap gate: never push/pull before initial bootstrap completes.
            const stateRows = await driver.query<{ bootstrap_done: number | string }>(
                'SELECT "bootstrap_done" FROM "sync_state" WHERE "id" = 1'
            );
            if (Number(stateRows[0]?.bootstrap_done ?? 0) !== 1) {
                try {
                    await refreshStatusCountsFromDb(driver);
                } catch (err) {
                    updateStatusSnapshot({ lastError: `refreshCounts: ${errorMessage(err)}` });
                }
                return true;
            }

            // 2. Manifest fetch + protocol/schema gate.
            safeStep('manifest');
            let manifest: Manifest;
            try {
                manifest = await fetchManifestWithCache(deps.s3);
            } catch (err) {
                updateStatusSnapshot({ lastError: `manifest: ${errorMessage(err)}` });
                try {
                    await refreshStatusCountsFromDb(driver);
                } catch {
                    // Counts refresh is best-effort when manifest fetch already failed.
                }
                return false;
            }

            const deviceId = deps.getDeviceConfig().deviceId;
            const localEpoch = await readLocalEpoch(driver);
            const transitionFlag = isEpochTransitionInProgress();

            // 2b. Epoch gate / in-flight epoch transition: run 情形 C re-bootstrap, then END this round.
            if (manifest.epoch !== localEpoch || transitionFlag) {
                if (manifest.epoch !== localEpoch) {
                    safeStep('reBootstrap');
                    try {
                        await performEpochRebootstrap(driver, deps.s3, { deviceId });
                    } catch (err) {
                        errors.push(`reBootstrap: ${errorMessage(err)}`);
                        ok = false;
                    }
                } else {
                    // Transition flag set by another flow with no epoch change: do not push during transition.
                    ok = false;
                }
                // Plan line 751「执行情形 C 后本轮不再推」: chosen policy is to end the round directly
                // and run the normal 4-step round from the new cursors on the next round.
                try {
                    await refreshStatusCountsFromDb(driver);
                } catch (err) {
                    errors.push(`refreshCounts: ${errorMessage(err)}`);
                    ok = false;
                }
                updateStatusSnapshot({
                    lastError: errors.length > 0 ? errors.join('; ') : null,
                    ...(errors.length === 0 ? { lastSyncAt: Date.now() } : {})
                });
                return ok;
            }

            // 3. Normal epoch-consistent round: fixed order with independent try/catch per big step.
            const runStep = async (step: SyncStepName, fn: () => Promise<void>): Promise<void> => {
                safeStep(step);
                try {
                    await fn();
                } catch (err) {
                    errors.push(`${step}: ${errorMessage(err)}`);
                    ok = false;
                }
            };

            await runStep('pushOutbox', async () => {
                const epoch = await readLocalEpoch(driver);
                await pushOutbox(driver, deps.s3, {
                    deviceId,
                    epoch,
                    ...(deps.fileStore ? { fileStore: deps.fileStore } : {}),
                    ...(deps.platform ? { platform: deps.platform } : {})
                });
            });

            await runStep('pullAcks', async () => {
                await pullAcks(driver, deps.s3, {
                    deviceId,
                    ...(deps.onBalanceChanged ? { onBalanceChanged: deps.onBalanceChanged } : {})
                });
            });

            await runStep('pushConfirm', async () => {
                await pushConfirm(driver, deps.s3, { deviceId });
            });

            await runStep('pullChanges', async () => {
                const res = await pullAndApplyChanges(driver, deps.s3, {
                    ...(deps.onChangesCommitted ? { onCommitted: deps.onChangesCommitted } : {})
                });
                if (!res.applied && res.reason === 'incomplete_batch') {
                    // Incomplete replay batch is a normal deferred state (A19 keeps cursor unchanged), not a crash.
                    console.debug('[offline/sync/engine] pullChanges incomplete_batch; will retry after acks/deps');
                } else if (!res.applied && res.reason === 'fetch_failed') {
                    throw new Error('changes batch fetch_failed');
                }
            });

            if (deps.onMacProbe) {
                try {
                    await deps.onMacProbe();
                    updateStatusSnapshot({ macReachable: true });
                } catch {
                    updateStatusSnapshot({ macReachable: false });
                }
            }

            // 4. Refresh counts from SQLite before resetting `syncing=false` in `finally`.
            try {
                await refreshStatusCountsFromDb(driver);
            } catch (err) {
                errors.push(`refreshCounts: ${errorMessage(err)}`);
                ok = false;
            }
            updateStatusSnapshot({
                lastError: errors.length > 0 ? errors.join('; ') : null,
                ...(errors.length === 0 ? { lastSyncAt: Date.now() } : {})
            });
            return ok;
        } finally {
            updateStatusSnapshot({ syncing: false });
        }
    }

    function runOnce(): Promise<void> {
        if (stopped) {
            return Promise.resolve();
        }
        if (runningPromise) {
            // Coalesce concurrent triggers: merge into at most ONE follow-up rerun.
            pendingRerun = true;
            return runningPromise;
        }

        runningPromise = (async () => {
            try {
                lastRoundOk = await runSingleRound();
                // At most ONE rerun per burst (guards against self-triggered infinite loops).
                if (pendingRerun && !stopped) {
                    pendingRerun = false;
                    lastRoundOk = await runSingleRound();
                }
            } finally {
                runningPromise = null;
                pendingRerun = false;
            }
        })();

        return runningPromise;
    }

    function clearLoopTimer(): void {
        if (loopTimer !== null) {
            clearTimeout(loopTimer);
            loopTimer = null;
        }
    }

    function scheduleNextLoopTick(delayMs: number): void {
        clearLoopTimer();
        if (!loopActive) {
            return;
        }
        loopTimer = setTimeout(() => {
            loopTimer = null;
            void runLoopTick();
        }, delayMs);
        unrefTimer(loopTimer);
    }

    async function runLoopTick(): Promise<void> {
        if (!loopActive) {
            return;
        }
        await runOnce();
        if (!loopActive) {
            return;
        }
        if (lastRoundOk) {
            currentIntervalMs = baseIntervalMs;
        } else {
            currentIntervalMs = Math.min(MAX_BACKOFF_INTERVAL_MS, currentIntervalMs * 2);
        }
        scheduleNextLoopTick(currentIntervalMs);
    }

    function start(explicitBaseIntervalMs?: number): void {
        clearLoopTimer();
        if (triggerTimer !== null) {
            clearTimeout(triggerTimer);
            triggerTimer = null;
        }
        stopped = false;
        loopActive = true;
        baseIntervalMs = resolveBaseInterval(explicitBaseIntervalMs);
        currentIntervalMs = baseIntervalMs;
        scheduleNextLoopTick(currentIntervalMs);
    }

    function stop(): void {
        stopped = true;
        loopActive = false;
        clearLoopTimer();
        if (triggerTimer !== null) {
            clearTimeout(triggerTimer);
            triggerTimer = null;
        }
    }

    function triggerSoon(): void {
        if (stopped) {
            return;
        }
        if (triggerTimer !== null) {
            clearTimeout(triggerTimer);
        }
        triggerTimer = setTimeout(() => {
            triggerTimer = null;
            if (!stopped) {
                void runOnce();
            }
        }, TRIGGER_SOON_DEBOUNCE_MS);
        unrefTimer(triggerTimer);
    }

    return { runOnce, start, stop, triggerSoon };
}
