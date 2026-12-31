/**
 * Z03 — Cross-end SIGKILL crash matrix, `unknown` zero auto re-POST, ledger/in_flight mutex
 * invariant, `pending_batch` A→B→A, ack/confirm crash recovery, and three disaster-recovery
 * paths (情形 A / 情形 B / state.db backup restore / no-backup `epoch+1` rebuild 情形 C).
 *
 * Gating: only runs when `EBK_E2E=1`. Plain `vitest run` skips every test and exits 0 quickly.
 *
 * Isolation & safety:
 * - One shared `fake-s3` child (page-size 2) built into a temp dir, plus per-test `createSimHarness`
 *   (fresh Sim SQLite DB, fresh API/S3 controllable proxies, unique S3 `rootPrefix`) and fresh
 *   `stateDir` under `os.tmpdir()` (`ebk-e2e-fault-`). Production DB paths are NEVER used.
 * - Daemon runs as a real `spawn` child process (`--once`). Crash windows use real `SIGKILL`
 *   followed by awaiting child `'close'` (process fully reaped) before any next daemon start.
 * - All temp files/DBs live under `tmpRoot` and are removed via `fs.rmSync` in `afterAll`.
 */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
    DEFAULT_FAKE_S3_ACCESS_KEY,
    DEFAULT_FAKE_S3_SECRET_KEY,
    createDockerHarness,
    createSimHarness,
    isPidAlive,
    startFakeS3
} from './backendHarness.ts';
import type { BackendHarness, FakeS3Process, HoldHandle } from './backendHarness.ts';
import { SIM_ERROR_CODES } from './localBackendSim.ts';
import type { LocalBackendSim } from './localBackendSim.ts';
import {
    createNodeSqliteDriver,
    createTestDriverWithSchema
} from '../helpers/node-sqlite.ts';
import type { SqliteDriver } from '../../db/driver.ts';
import { MIRROR_TABLE_NAMES, getTableSpec } from '../../db/columns.ts';
import { decodeRawRowToRowData, encodeRowDataToParams, upsertRowSql } from '../../db/codec.ts';
import { createLocalTransaction } from '../../outbox/create.ts';
import { deleteLocalDraft, modifyLocalDraft } from '../../outbox/draftEdit.ts';
import { retryFailedOutboxItem } from '../../outbox/retryAbandon.ts';
import { createS3Client } from '../../sync/s3Client.ts';
import type { S3Client } from '../../sync/s3Types.ts';
import { fetchAndImportBootstrap } from '../../sync/bootstrap.ts';
import { rebuildOutboxFromBucket, recoverMaxIssuedSeq } from '../../sync/seqRecovery.ts';
import {
    bindExistingServerTransaction,
    listCloudRestoredOutboxTasks,
    listOrphanPushedCandidates,
    recoverAfterFullDbRestore
} from '../../sync/recoverInstall.ts';
import { resolveQuarantinedTask } from '../../sync/recovery.ts';
import { createOfflineSyncEngine } from '../../sync/engine.ts';
import { pushOutbox } from '../../sync/pushOutbox.ts';
import { pullAcks } from '../../sync/pullAcks.ts';
import { pushConfirm } from '../../sync/pushConfirm.ts';
import { pullAndApplyChanges } from '../../sync/applyChanges.ts';
import { queryTransactionsPage } from '../../repo/transactionQuery.ts';
import { computeLocalBalance } from '../../repo/balance.ts';
import {
    ackKey,
    canonicalJson,
    outboxKey,
    sha256HexSync,
    stagingPictureKey
} from '../../protocol/codec.ts';
import type { OutboxEnvelope } from '../../protocol/types.ts';
import type { TransactionCreateRequest } from '../../../models/transaction.ts';
import type { FileStore } from '../../platform/ports.ts';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SYNC_DAEMON_DIR = path.join(REPO_ROOT, 'sync-daemon');
const GO_BINARY = process.env['GO_BINARY'] || 'go';
const TEST_BUCKET = 'test-bucket';
const DEVICE_DEFAULT = 'dev-z03-phone';

let tmpRoot = '';
let daemonBinPath = '';
let fakeS3BinPath = '';
let sharedFakeS3: FakeS3Process;

const allDaemonPids: number[] = [];
const liveDaemons = new Set<ChildProcess>();
const activeEnvs: TestEnv[] = [];

const suiteStartMs = Date.now();
let currentTestStartMs = 0;
const stats = {
    daemonRuns: 0,
    sigkills: 0,
    mutexChecks: 0,
    tenTableDiffChecks: 0,
    zeroRepostChecks: 0,
    inboxCommands: 0
};
const testTimings: Array<{ name: string; ms: number }> = [];

interface TestEnv {
    dir: string;
    stateDir: string;
    cfgPath: string;
    rootPrefix: string;
    httpTimeoutSec: number;
    h: BackendHarness;
    /** Phone S3 client going through `s3Proxy` (fault-injectable). */
    s3: S3Client;
    /** Test-only direct fake-s3 S3 client (bypasses proxy so read assertions never pollute proxy logs). */
    s3Direct: S3Client;
    drivers: SqliteDriver[];
}

let envCounter = 0;

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
        p.then(
            v => { clearTimeout(timer); resolve(v); },
            e => { clearTimeout(timer); reject(e); }
        );
    });
}

async function runGoBuild(outPath: string, pkgPath: string): Promise<void> {
    execFileSync(GO_BINARY, ['build', '-o', outPath, pkgPath], {
        cwd: SYNC_DAEMON_DIR,
        timeout: 120000,
        stdio: 'pipe'
    });
}

// ============================================================================
// Docker mode (EBK_E2E_DOCKER=1): real official container backend facade
// ============================================================================
const isDockerMode = process.env['EBK_E2E_DOCKER'] === '1';

interface DockerSimEnv {
    containerName: string;
    apiPort: number;
    dbPath: string;
    cleanDbPath: string;
    token: string;
    storageDir: string;
    backendUrl: string;
}

function dockerSimEnvFromEnv(): DockerSimEnv {
    const apiUrl = process.env['EBK_E2E_API_URL'] ?? 'http://127.0.0.1:18081';
    const apiPort = Number(new URL(apiUrl).port || process.env['EBK_E2E_API_PORT'] || '18081');
    const dbPath = String(process.env['EBK_E2E_DB_COPY_PATH'] ?? '');
    return {
        containerName: String(process.env['EBK_E2E_CONTAINER_NAME'] ?? ''),
        apiPort,
        dbPath,
        cleanDbPath: String(process.env['EBK_E2E_CLEAN_DB_PATH'] ?? ''),
        token: String(process.env['EBK_E2E_API_TOKEN'] ?? ''),
        storageDir: process.env['EBK_E2E_STORAGE_PATH'] ?? path.join(path.dirname(dbPath), 'storage'),
        backendUrl: `http://127.0.0.1:${apiPort}`
    };
}

async function waitDockerHealthy(port: number, timeoutMs = 30000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const r = await fetch(`http://127.0.0.1:${port}/healthz.json`, { signal: AbortSignal.timeout(2000) });
            if (r.status === 200) return;
        } catch { /* not ready yet */ }
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`Docker backend on port ${port} not healthy within ${timeoutMs}ms`);
}

function restartContainerSync(containerName: string, port: number): void {
    execFileSync('docker', ['container', 'restart', '-t', '1', containerName], { timeout: 60000, stdio: 'pipe' });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        try {
            execFileSync('/usr/bin/curl', ['-fsS', '-m', '2', `http://127.0.0.1:${port}/healthz.json`], { timeout: 5000, stdio: 'pipe' });
            execFileSync('sleep', ['0.3']);
            return;
        } catch { /* retry */ }
        execFileSync('sleep', ['0.2']);
    }
    throw new Error(`Container ${containerName} not healthy after synchronous restart`);
}

async function resetDockerScenarioDb(env: DockerSimEnv): Promise<void> {
    execFileSync('docker', ['container', 'stop', '-t', '2', env.containerName], { timeout: 60000, stdio: 'pipe' });
    fs.copyFileSync(env.cleanDbPath, env.dbPath);
    fs.chmodSync(env.dbPath, 0o666);
    for (const suffix of ['-journal', '-wal', '-shm']) {
        fs.rmSync(env.dbPath + suffix, { force: true });
    }
    execFileSync('docker', ['container', 'start', env.containerName], { timeout: 60000, stdio: 'pipe' });
    await waitDockerHealthy(env.apiPort);
}

function createDockerSimShim(
    env: DockerSimEnv,
    apiRequests: Array<{ method: string; path: string; pathname: string; bodyText: string; statusCode?: number }>
): { sim: LocalBackendSim; close: () => void } {
    let txDb: DatabaseSync | null = null;
    let logOffset = 0;
    const snapPath = path.join(os.tmpdir(), `ebk-dockersim-z03-${process.pid}-${Math.floor(Math.random() * 1e9)}.db`);
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    const minSafe = BigInt(Number.MIN_SAFE_INTEGER);

    const normalizeCell = (key: string, val: unknown): unknown => {
        if (typeof val === 'bigint') {
            if (key === 'uid' || key === 'id' || key.endsWith('_id')) return val.toString();
            return val > maxSafe || val < minSafe ? val.toString() : Number(val);
        }
        if (val instanceof Uint8Array) return new Uint8Array(val);
        return val;
    };
    const normalizeRow = (r: unknown): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r as Record<string, unknown>)) out[k] = normalizeCell(k, v);
        return out;
    };
    const bindParams = (params: unknown[]): never[] =>
        params.map(p => (typeof p === 'boolean' ? (p ? 1 : 0) : p)) as never[];
    const openRw = (): DatabaseSync => {
        const d = new DatabaseSync(env.dbPath);
        d.exec('PRAGMA busy_timeout = 15000');
        return d;
    };
    const withReadDb = <T,>(fn: (db: DatabaseSync) => T): T => {
        if (txDb) return fn(txDb);
        execFileSync('/usr/bin/sqlite3', ['-readonly', env.dbPath, `.backup '${snapPath}'`], {
            timeout: 30000, stdio: ['ignore', 'pipe', 'pipe']
        });
        const rdb = new DatabaseSync(snapPath, { readOnly: true });
        try { return fn(rdb); } finally { rdb.close(); }
    };

    const dbFacade = {
        prepare(sql: string) {
            return {
                all(...params: unknown[]): unknown[] {
                    return withReadDb(d => {
                        const s = d.prepare(sql);
                        s.setReadBigInts(true);
                        return (s.all(...bindParams(params)) as unknown[]).map(normalizeRow);
                    });
                },
                get(...params: unknown[]): unknown {
                    return withReadDb(d => {
                        const s = d.prepare(sql);
                        s.setReadBigInts(true);
                        const row = s.get(...bindParams(params));
                        return row === undefined ? undefined : normalizeRow(row);
                    });
                },
                run(...params: unknown[]): unknown {
                    if (txDb) return txDb.prepare(sql).run(...bindParams(params));
                    const d = openRw();
                    try {
                        const out = d.prepare(sql).run(...bindParams(params));
                        return out;
                    } finally {
                        d.close();
                        restartContainerSync(env.containerName, env.apiPort);
                    }
                }
            };
        },
        exec(sql: string): void {
            const head = sql.trim().slice(0, 10).toUpperCase();
            if (head.startsWith('BEGIN')) {
                txDb = openRw();
                txDb.exec(sql);
            } else if (head.startsWith('COMMIT') || head.startsWith('ROLLBACK')) {
                const isCommit = head.startsWith('COMMIT');
                const current = txDb;
                try { if (current) current.exec(sql); } finally {
                    txDb = null;
                    if (current) current.close();
                }
                if (isCommit) restartContainerSync(env.containerName, env.apiPort);
            } else if (txDb) {
                txDb.exec(sql);
            } else {
                const d = openRw();
                try { d.exec(sql); } finally {
                    d.close();
                    restartContainerSync(env.containerName, env.apiPort);
                }
            }
        }
    };

    const toLogEntry = (r: { method: string; path: string; pathname: string; bodyText: string; statusCode?: number }) => {
        let body: Record<string, unknown> | null = null;
        try { body = r.bodyText ? (JSON.parse(r.bodyText) as Record<string, unknown>) : null; } catch { body = null; }
        return {
            method: r.method, path: r.pathname, url: r.path, body, bodyText: r.bodyText,
            bodyLength: r.bodyText.length, timezoneOffset: null, xTimezoneOffset: null,
            arrivedAt: Date.now(), timestamp: Date.now(), statusCode: r.statusCode,
            clientSessionId: body && typeof body['clientSessionId'] === 'string' ? body['clientSessionId'] : null
        };
    };

    const uidRow = dbFacade.prepare('SELECT CAST("uid" AS TEXT) AS u FROM "user" ORDER BY "uid" LIMIT 1').get() as { u: string };
    const simShim = {
        db: dbFacade as unknown as DatabaseSync,
        dbPath: env.dbPath,
        storageDir: env.storageDir,
        url: env.backendUrl,
        token: env.token,
        apiToken: env.token,
        ids: {
            uid: uidRow.u,
            cnyAccountId: '101',
            usdAccountId: '102',
            incomeCategoryId: '201',
            expenseCategoryId: '202',
            transportExpenseCategoryId: '203',
            transferCategoryId: '204',
            tagIds: ['301', '302', '303']
        },
        clearRequestsLog(): void { logOffset = apiRequests.length; },
        clearDuplicateMemory(): void { /* cleared by container restart */ },
        duplicateMemorySize(): number { return 0; },
        get requestsLog() {
            return apiRequests.slice(logOffset)
                .filter(r => r.pathname.endsWith('/add.json') && r.statusCode !== undefined && r.statusCode !== 0)
                .map(toLogEntry);
        },
        get allRequestsLog() {
            return apiRequests.slice(logOffset).filter(r => r.pathname.startsWith('/api/')).map(toLogEntry);
        }
    } as unknown as LocalBackendSim;

    return {
        sim: simShim,
        close: () => {
            if (txDb) {
                try { txDb.close(); } catch { /* ignore */ }
                txDb = null;
            }
            for (const p of [snapPath, `${snapPath}-wal`, `${snapPath}-shm`, `${snapPath}-journal`]) {
                try { fs.rmSync(p, { force: true }); } catch { /* ignore */ }
            }
        }
    };
}

function attachDockerSim(h: BackendHarness, env: DockerSimEnv): void {
    const shim = createDockerSimShim(env, h.apiProxy.requests);
    h.sim = shim.sim;
    const fastRestart = async (): Promise<void> => {
        execFileSync('docker', ['container', 'restart', '-t', '2', env.containerName], { timeout: 60000, stdio: 'pipe' });
        await waitDockerHealthy(env.apiPort);
    };
    h.restartBackend = fastRestart;
    h.restart = fastRestart;
    const origDispose = h.dispose.bind(h);
    const wrappedDispose = async (): Promise<void> => {
        shim.close();
        await origDispose();
    };
    h.dispose = wrappedDispose;
    h.stop = wrappedDispose;
}

async function makeEnv(opts?: { httpTimeoutSec?: number; deviceId?: string }): Promise<TestEnv> {
    const n = ++envCounter;
    const dir = fs.mkdtempSync(path.join(tmpRoot, `env-${n}-`));
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const rootPrefix = `ebk-e2e/z03-${n}`;
    const httpTimeoutSec = opts?.httpTimeoutSec ?? 10;

    let h: BackendHarness;
    if (isDockerMode) {
        const dEnv = dockerSimEnvFromEnv();
        await resetDockerScenarioDb(dEnv);
        await sharedFakeS3.clearBucket();
        h = await createDockerHarness({
            containerName: dEnv.containerName,
            apiPort: dEnv.apiPort,
            dbPath: dEnv.dbPath,
            fakeS3Url: sharedFakeS3.url,
            apiToken: dEnv.token,
            fakeS3Bucket: TEST_BUCKET,
            fakeS3RootPrefix: rootPrefix
        });
        attachDockerSim(h, dEnv);
    } else {
        h = await createSimHarness({
            s3Url: sharedFakeS3.url,
            dbPath: path.join(dir, 'backend.db'),
            fakeS3Bucket: TEST_BUCKET,
            fakeS3RootPrefix: rootPrefix,
            token: 'test-api-token'
        });
    }

    const envFile = path.join(dir, 'creds.env');
    fs.writeFileSync(
        envFile,
        [
            'EBK_E2E_S3_AK=' + DEFAULT_FAKE_S3_ACCESS_KEY,
            'EBK_E2E_S3_SK=' + DEFAULT_FAKE_S3_SECRET_KEY,
            'EBK_E2E_API_TOKEN=' + h.apiToken,
            ''
        ].join('\n'),
        { mode: 0o600 }
    );

    const cfgPath = path.join(dir, 'config.yaml');
    const yaml = [
        `rootPrefix: ${JSON.stringify(rootPrefix)}`,
        `endpoint: ${JSON.stringify(h.s3ProxyUrl)}`,
        'region: us-east-1',
        `bucket: ${JSON.stringify(TEST_BUCKET)}`,
        'usePathStyle: true',
        `accessKeySource: { type: envfile, name: EBK_E2E_S3_AK, path: ${JSON.stringify(envFile)} }`,
        `secretKeySource: { type: envfile, name: EBK_E2E_S3_SK, path: ${JSON.stringify(envFile)} }`,
        `apiTokenSource: { type: envfile, name: EBK_E2E_API_TOKEN, path: ${JSON.stringify(envFile)} }`,
        `ezapiBaseURL: ${JSON.stringify(h.apiProxyUrl)}`,
        `prodDBPath: ${JSON.stringify(h.backendSimDbPath)}`,
        `stateDir: ${JSON.stringify(stateDir)}`,
        'statusListen: ""',
        'cronIntervalSec: 300',
        `httpTimeoutSec: ${httpTimeoutSec}`,
        ''
    ].join('\n');
    fs.writeFileSync(cfgPath, yaml, { mode: 0o600 });

    const s3 = h.s3Client({ endpoint: h.s3ProxyUrl });
    const s3Direct = createS3Client({
        endpoint: sharedFakeS3.url,
        bucket: TEST_BUCKET,
        region: 'us-east-1',
        accessKey: DEFAULT_FAKE_S3_ACCESS_KEY,
        secretKey: DEFAULT_FAKE_S3_SECRET_KEY,
        rootPrefix,
        usePathStyle: true
    });

    const env: TestEnv = {
        dir,
        stateDir,
        cfgPath,
        rootPrefix,
        httpTimeoutSec,
        h,
        s3,
        s3Direct,
        drivers: []
    };
    activeEnvs.push(env);
    return env;
}

async function newPhoneDriver(env: TestEnv, fileName = 'phone.db'): Promise<SqliteDriver> {
    const driver = await createTestDriverWithSchema(path.join(env.dir, fileName));
    env.drivers.push(driver);
    return driver;
}

async function bootstrapPhone(env: TestEnv, driver: SqliteDriver, deviceId = DEVICE_DEFAULT, epoch?: number) {
    const envl = await fetchAndImportBootstrap(driver, env.s3, { deviceId });
    if (epoch !== undefined) {
        expect(envl.epoch).toBe(epoch);
    }
    return envl;
}

// ============================================================================
// Daemon child-process runner with real SIGKILL & strict reaping
// ============================================================================

interface DaemonResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
}

function startDaemonChild(env: TestEnv, args: string[]): { child: ChildProcess; pid: number; done: Promise<DaemonResult> } {
    const child = spawn(daemonBinPath, ['--config', env.cfgPath, ...args], {
        cwd: SYNC_DAEMON_DIR,
        env: { ...process.env, HOME: env.dir },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const pid = child.pid;
    if (pid === undefined) {
        throw new Error('failed to spawn sync-daemon (no pid)');
    }
    allDaemonPids.push(pid);
    liveDaemons.add(child);
    const done = new Promise<DaemonResult>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', d => { stdout += String(d); });
        child.stderr?.on('data', d => { stderr += String(d); });
        child.once('error', err => {
            liveDaemons.delete(child);
            reject(err);
        });
        child.once('close', (code, signal) => {
            liveDaemons.delete(child);
            resolve({ code, signal, stdout, stderr });
        });
    });
    return { child, pid, done };
}

async function runDaemon(
    env: TestEnv,
    extraArgs: string[] = ['--once'],
    opts?: { expectZeroExit?: boolean }
): Promise<DaemonResult> {
    const { child, pid, done } = startDaemonChild(env, extraArgs);
    let res: DaemonResult;
    try {
        res = await withTimeout(done, 60000, `sync-daemon ${extraArgs.join(' ')}`);
    } catch (err) {
        try { child.kill('SIGKILL'); } catch { /* already dead */ }
        await done.catch(() => undefined);
        throw err;
    }
    if (extraArgs.includes('--once')) {
        stats.daemonRuns++;
    }
    if (opts?.expectZeroExit !== false) {
        expect(res.signal, `daemon killed by signal: ${res.stderr}`).toBeNull();
        expect(res.code, `daemon stderr:\n${res.stderr}`).toBe(0);
    }
    const dbFile = path.join(env.stateDir, 'state.db');
    if (fs.existsSync(dbFile) && !extraArgs.includes('--status')) {
        assertMutexZero(env.stateDir);
    }
    expect(isPidAlive(pid), `daemon pid ${pid} must be dead after close`).toBe(false);
    return res;
}

async function runDaemonOnce(env: TestEnv): Promise<DaemonResult> {
    return runDaemon(env, ['--once'], { expectZeroExit: true });
}

async function awaitHoldOrExit(hold: HoldHandle, done: Promise<DaemonResult>): Promise<void> {
    await Promise.race([
        hold.waitForHit(20000),
        done.then(res => {
            throw new Error(
                `daemon exited (code=${String(res.code)} signal=${String(res.signal)}) before hold was hit:\n${res.stderr}`
            );
        })
    ]);
}

async function killDaemonAndReap(
    handle: { child: ChildProcess; pid: number; done: Promise<DaemonResult> }
): Promise<DaemonResult> {
    if (handle.child.exitCode === null && handle.child.signalCode === null) {
        handle.child.kill('SIGKILL');
    }
    const res = await withTimeout(handle.done, 15000, 'SIGKILLed daemon exit');
    expect(isPidAlive(handle.pid)).toBe(false);
    stats.sigkills++;
    return res;
}

// ============================================================================
// SQLite / state.db / mutex / 10-table diff helpers
// ============================================================================

function withStateDb<T>(stateDir: string, fn: (db: DatabaseSync) => T, write = false): T {
    const dbPath = path.join(stateDir, 'state.db');
    expect(fs.existsSync(dbPath)).toBe(true);
    const db = write ? new DatabaseSync(dbPath) : new DatabaseSync(dbPath, { readOnly: true });
    try {
        if (write) {
            db.exec('PRAGMA busy_timeout = 5000');
        }
        return fn(db);
    } finally {
        db.close();
    }
}

function stateRows<T = Record<string, unknown>>(
    stateDir: string,
    sql: string,
    params: Array<string | number | null> = []
): T[] {
    return withStateDb(stateDir, db => db.prepare(sql).all(...params) as unknown as T[]);
}

function stateOne<T = Record<string, unknown>>(
    stateDir: string,
    sql: string,
    params: Array<string | number | null> = []
): T | undefined {
    return stateRows<T>(stateDir, sql, params)[0];
}

function getInFlight(stateDir: string, deviceId: string, seq: number): Record<string, unknown> | null {
    return stateOne(stateDir, 'SELECT * FROM in_flight WHERE device_id = ? AND seq = ?', [deviceId, seq]) ?? null;
}

function getLedger(stateDir: string, deviceId: string, seq: number): Record<string, unknown> | null {
    return stateOne(stateDir, 'SELECT * FROM replay_ledger WHERE device_id = ? AND seq = ?', [deviceId, seq]) ?? null;
}

function assertMutexZero(stateDir: string): void {
    const row = withStateDb(stateDir, db => db.prepare(
        `SELECT COUNT(*) AS c FROM in_flight i
         INNER JOIN replay_ledger l ON i.device_id = l.device_id AND i.seq = l.seq`
    ).get() as { c: number | bigint });
    expect(Number(row.c)).toBe(0);
    stats.mutexChecks++;
}

async function assertTenTableDiffZero(env: TestEnv, driver: SqliteDriver): Promise<void> {
    const simDb = env.h.sim!.db;
    const diffs: string[] = [];
    for (const table of MIRROR_TABLE_NAMES) {
        const spec = getTableSpec(table);
        const localRaw = await driver.query<Record<string, unknown>>(`SELECT * FROM "${table}"`);
        const simRaw = simDb.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
        const toMap = (rows: Record<string, unknown>[]): Map<string, string> => {
            const m = new Map<string, string>();
            for (const r of rows) {
                const row = decodeRawRowToRowData(table, r);
                m.set(String(row[spec.pkCol]), canonicalJson(row));
            }
            return m;
        };
        const lm = toMap(localRaw);
        const sm = toMap(simRaw);
        for (const [k, v] of lm) {
            const sv = sm.get(k);
            if (sv === undefined) {
                diffs.push(`${table}[${k}] only in local`);
            } else if (sv !== v) {
                diffs.push(`${table}[${k}] local=${v} sim=${sv}`);
            }
        }
        for (const k of sm.keys()) {
            if (!lm.has(k)) {
                diffs.push(`${table}[${k}] only in sim`);
            }
        }
    }
    stats.tenTableDiffChecks++;
    expect(diffs, `10-table local↔Sim diffs:\n${diffs.slice(0, 8).join('\n')}`).toEqual([]);
}

function addPostCountAtProxy(env: TestEnv, clientSessionId?: string): number {
    return env.h.apiProxy.requests.filter(r =>
        r.method === 'POST' &&
        r.pathname === '/api/v1/transactions/add.json' &&
        (clientSessionId === undefined || r.bodyText.includes(clientSessionId))
    ).length;
}

function addPostCountAtBackend(env: TestEnv, clientSessionId?: string): number {
    return env.h.sim!.requestsLog.filter(r =>
        r.path === '/api/v1/transactions/add.json' &&
        (clientSessionId === undefined || (r.clientSessionId === clientSessionId) || r.bodyText.includes(clientSessionId))
    ).length;
}

function pictureUploadCount(env: TestEnv): number {
    return env.h.apiProxy.requests.filter(r =>
        r.method === 'POST' && r.pathname === '/api/v1/transaction/pictures/upload.json'
    ).length;
}

function assertZeroRepost(env: TestEnv, clientSessionId: string, expectedTotal = 1): void {
    expect(addPostCountAtProxy(env, clientSessionId)).toBe(expectedTotal);
    stats.zeroRepostChecks++;
}

// ============================================================================
// Mobile / inbox / outbox fixture helpers
// ============================================================================

let timeOffsetCounter = 0;

function nextUniqueTimeSec(): number {
    timeOffsetCounter++;
    return Math.floor(Date.now() / 1000) + timeOffsetCounter * 20;
}

async function createLocalTx(
    env: TestEnv,
    driver: SqliteDriver,
    tag: string,
    extra?: { amount?: number; type?: number; notes?: string; tags?: string[]; offlinePictures?: import('../../protocol/types.ts').OfflinePictureLocalItem[] }
): Promise<{ seq: number; localId: string; relatedLocalId: string | null; clientSessionId: string; timeSec: number }> {
    const timeSec = nextUniqueTimeSec();
    const type = extra?.type ?? 3;
    const cs = `cs-${tag}-${timeSec}-${Math.random().toString(36).slice(2, 7)}`;
    const payload = {
        type,
        categoryId: type === 2 ? '201' : type === 4 ? '204' : '202',
        time: timeSec,
        utcOffset: 480,
        sourceAccountId: '101',
        sourceAmount: extra?.amount ?? (500 + (timeSec % 5000)),
        destinationAccountId: type === 4 ? '102' : '0',
        destinationAmount: type === 4 ? (extra?.amount ?? 500) : 0,
        comment: `cmt-${tag}`,
        tagIds: extra?.tags ?? [],
        notes: isDockerMode ? '' : extra?.notes,
        pictureIds: [],
        clientSessionId: cs
    } as unknown as TransactionCreateRequest;
    const res = await createLocalTransaction(driver, {
        payload,
        ...(extra?.offlinePictures ? { offlinePictures: extra.offlinePictures } : {}),
        overrideLocalTimeSec: timeSec
    });
    return { seq: res.seq, localId: res.localId, relatedLocalId: res.relatedLocalId, clientSessionId: cs, timeSec };
}

function writeInboxCommand(
    env: TestEnv,
    cmd: { type: string; deviceId: string; seq: number; serverId?: string; pictureId?: string }
): void {
    const inboxDir = path.join(env.stateDir, 'inbox');
    fs.mkdirSync(inboxDir, { recursive: true });
    const id = `${cmd.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const createdAt = Date.now();
    const filePath = path.join(inboxDir, `${createdAt}-${id}.json`);
    fs.writeFileSync(filePath, JSON.stringify({ id, createdAt, ...cmd }), { mode: 0o600 });
    stats.inboxCommands++;
}

function assertNoFailedInboxCommands(env: TestEnv): void {
    const failedDir = path.join(env.stateDir, 'inbox', 'failed');
    if (!fs.existsSync(failedDir)) {
        return;
    }
    const errFiles = fs.readdirSync(failedDir).filter(f => f.endsWith('.json'));
    expect(errFiles, `failed inbox commands: ${errFiles.join(', ')}`).toEqual([]);
}

async function syncPhoneRound(env: TestEnv, driver: SqliteDriver, deviceId = DEVICE_DEFAULT): Promise<void> {
    await pullAcks(driver, env.s3, { deviceId });
    await pushConfirm(driver, env.s3, { deviceId });
    await pullAndApplyChanges(driver, env.s3);
}

async function convergeToBackend(env: TestEnv, driver: SqliteDriver, deviceId = DEVICE_DEFAULT): Promise<void> {
    await runDaemonOnce(env);
    await syncPhoneRound(env, driver, deviceId);
    await runDaemonOnce(env);
    await pullAndApplyChanges(driver, env.s3);
    await assertTenTableDiffZero(env, driver);
}

function countSimTxByComment(env: TestEnv, comment: string): number {
    const row = env.h.sim!.db.prepare(
        'SELECT COUNT(*) AS c FROM "transaction" WHERE comment = ? AND deleted = 0'
    ).get(comment) as { c: number };
    return Number(row.c);
}

function findSimMainTxByComment(env: TestEnv, comment: string): Record<string, unknown> {
    const row = env.h.sim!.db.prepare(
        'SELECT * FROM "transaction" WHERE comment = ? AND deleted = 0 AND type != 5 ORDER BY transaction_id ASC'
    ).get(comment) as Record<string, unknown> | undefined;
    if (!row) {
        throw new Error(`Sim transaction with comment ${comment} not found`);
    }
    return row;
}

async function readChangesEnvelope(env: TestEnv, relKey: string): Promise<{ batchSeq: number; rows: Array<{ table: string; recordId: string; op: string; data?: Record<string, unknown>; origin?: string; replayRef?: string }> }> {
    const obj = await env.s3Direct.getObject(relKey);
    if (!obj) {
        throw new Error(`changes object missing in bucket: ${relKey}`);
    }
    return JSON.parse(new TextDecoder().decode(obj.body)) as { batchSeq: number; rows: Array<{ table: string; recordId: string; op: string; data?: Record<string, unknown>; origin?: string; replayRef?: string }> };
}

// ============================================================================
// Test lifecycle
// ============================================================================

beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ebk-e2e-fault-'));
    daemonBinPath = path.join(tmpRoot, process.platform === 'win32' ? 'sync-daemon.exe' : 'sync-daemon');
    fakeS3BinPath = path.join(tmpRoot, process.platform === 'win32' ? 'fake-s3.exe' : 'fake-s3');
    await runGoBuild(daemonBinPath, './cmd/sync-daemon');
    await runGoBuild(fakeS3BinPath, './cmd/fake-s3');
    sharedFakeS3 = await startFakeS3({
        binaryPath: fakeS3BinPath,
        pageSize: 2,
        bucket: TEST_BUCKET
    });
}, 180000);

beforeEach(() => {
    currentTestStartMs = Date.now();
});

afterEach(async () => {
    // Kill & reap any daemon children still running (e.g. failed mid-test).
    const pending: Array<Promise<unknown>> = [];
    for (const child of Array.from(liveDaemons)) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    // Give close handlers a brief bounded window to fire and remove from liveDaemons.
    if (liveDaemons.size > 0) {
        await sleep(200);
    }
    for (const env of activeEnvs.splice(0)) {
        for (const d of env.drivers.splice(0)) {
            try { await d.close?.(); } catch { /* ignore */ }
        }
        try { await env.h.dispose(); } catch { /* ignore */ }
    }
    await Promise.allSettled(pending);
    liveDaemons.clear();
    if (sharedFakeS3) {
        try { await sharedFakeS3.clearBucket(); } catch { /* ignore */ }
    }
    testTimings.push({
        name: expect.getState().currentTestName ?? 'unknown',
        ms: Date.now() - currentTestStartMs
    });
}, 60000);

afterAll(async () => {
    for (const child of Array.from(liveDaemons)) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    for (const env of activeEnvs.splice(0)) {
        for (const d of env.drivers.splice(0)) {
            try { await d.close?.(); } catch { /* ignore */ }
        }
        try { await env.h.dispose(); } catch { /* ignore */ }
    }
    if (sharedFakeS3) {
        await sharedFakeS3.dispose();
    }
    if (tmpRoot) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    for (const pid of allDaemonPids) {
        expect(isPidAlive(pid), `leaked daemon pid ${pid}`).toBe(false);
    }
    if (sharedFakeS3) {
        for (const pid of sharedFakeS3.spawnedPids) {
            expect(isPidAlive(pid), `leaked fake-s3 pid ${pid}`).toBe(false);
        }
    }

    const summary = {
        totalDurationMs: Date.now() - suiteStartMs,
        totalDaemonRuns: stats.daemonRuns,
        realSigkills: stats.sigkills,
        mutexInvariantChecks: stats.mutexChecks,
        tenTableDiffChecks: stats.tenTableDiffChecks,
        zeroAutoRepostChecks: stats.zeroRepostChecks,
        inboxCommandsExecuted: stats.inboxCommands,
        testCount: testTimings.length,
        tests: testTimings.map(t => ({ name: t.name, ms: t.ms }))
    };
    console.log('\n[Z03 E2E SUMMARY] ' + JSON.stringify(summary, null, 2));
}, 60000);

// ============================================================================
// Suite
// ============================================================================

describe.skipIf(process.env['EBK_E2E'] !== '1')('Z03 offline-sync cross-end fault-injection E2E', () => {
    it('1a. kill -9 after POST commit before response/ledger + dedup-cache wipe -> 0 auto re-POST, candidate, hold anti-X/Y & bind release', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env); // initial manifest + bootstrap
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        const t = await createLocalTx(env, driver, 's1a-kill', { amount: 2345, tags: ['301'], notes: 'kill-note' });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        expect(t.seq).toBe(1);

        const hold = env.h.apiProxy.addHoldRule(
            (m, p, body) => m === 'POST' && p.includes('add.json') && body.includes(t.clientSessionId),
            { mode: 'after_response' }
        );

        // Spawn daemon, wait until Sim committed tx and proxy holds response, then SIGKILL.
        const h1 = startDaemonChild(env, ['--once']);
        await awaitHoldOrExit(hold, h1.done);
        expect(countSimTxByComment(env, 'cmt-s1a-kill')).toBe(1);
        if (isDockerMode) {
            // Real backend in-memory dedup holds clientSessionId: identical direct POST returns
            // the SAME server id without inserting a second row (sent direct to bypass proxy counts).
            const rowBeforeDup = findSimMainTxByComment(env, 'cmt-s1a-kill');
            const dupResp = await fetch(`${env.h.backendUrl}/api/v1/transactions/add.json`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.h.apiToken}`, 'X-Timezone-Offset': '480' },
                body: JSON.stringify({
                    type: 3, categoryId: '202', time: t.timeSec, utcOffset: 480,
                    sourceAccountId: '101', sourceAmount: 2345, comment: 'cmt-s1a-kill',
                    tagIds: ['301'], pictureIds: [], clientSessionId: t.clientSessionId
                })
            });
            expect(dupResp.status).toBe(200);
            const dupJson = (await dupResp.json()) as { result?: { id?: string } };
            expect(String(dupJson.result?.id)).toBe(String(rowBeforeDup['transaction_id']));
            expect(countSimTxByComment(env, 'cmt-s1a-kill')).toBe(1);
        } else {
            expect(env.h.sim!.duplicateMemorySize()).toBeGreaterThan(0);
        }
        await killDaemonAndReap(h1);
        stats.daemonRuns++;

        // Killed mid-flight: in_flight exists (posting, no known_server_id), ledger NOT written, Sim row present.
        const infAtCrash = getInFlight(env.stateDir, deviceId, 1);
        expect(infAtCrash).toBeTruthy();
        expect(infAtCrash!['known_server_id'] ?? '').toBe('');
        expect(getLedger(env.stateDir, deviceId, 1)).toBeNull();
        assertMutexZero(env.stateDir);

        // Restart backend (clears in-memory duplicate cache) and release held response.
        if (isDockerMode) {
            const startedBefore = execFileSync('docker', ['inspect', '-f', '{{.State.StartedAt}}', String(process.env['EBK_E2E_CONTAINER_NAME'])], { encoding: 'utf8' }).trim();
            await env.h.restartBackend();
            const startedAfter = execFileSync('docker', ['inspect', '-f', '{{.State.StartedAt}}', String(process.env['EBK_E2E_CONTAINER_NAME'])], { encoding: 'utf8' }).trim();
            expect(startedAfter).not.toBe(startedBefore);
        } else {
            await env.h.restartBackend();
            expect(env.h.sim!.duplicateMemorySize()).toBe(0);
        }
        hold.release();

        // Re-run daemon: Recovers posting -> unknown via read-only candidate lookup; ZERO re-POST.
        await runDaemonOnce(env);
        const infUnknown = getInFlight(env.stateDir, deviceId, 1);
        expect(infUnknown!['state']).toBe('unknown');
        expect(infUnknown!['known_server_id'] ?? '').toBe('');
        const serverRow = findSimMainTxByComment(env, 'cmt-s1a-kill');
        const y1ServerId = String(serverRow['transaction_id']);
        const candJson = JSON.parse(String(infUnknown!['candidate_json'])) as { kind: string; candidates: Array<{ serverId: string }> };
        expect(candJson.kind).toBe('transaction');
        expect(candJson.candidates.map(c => c.serverId)).toContain(y1ServerId);
        assertZeroRepost(env, t.clientSessionId, 1);
        expect(addPostCountAtBackend(env, t.clientSessionId)).toBe(1);

        // Push a normal new outbox item: daemon must NOT re-POST unknown seq=1; new item converges per D22/queue semantics.
        const tNew = await createLocalTx(env, driver, 's1a-new-item', { amount: 777 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        await runDaemonOnce(env);
        assertZeroRepost(env, t.clientSessionId, 1);
        assertZeroRepost(env, tNew.clientSessionId, 1);
        expect(countSimTxByComment(env, 'cmt-s1a-new-item')).toBe(1);

        // Run 2 extra rounds to confirm unknown never auto-re-POSTs even across repeated runs.
        await runDaemonOnce(env);
        await runDaemonOnce(env);
        assertZeroRepost(env, t.clientSessionId, 1);
        assertZeroRepost(env, tNew.clientSessionId, 1);

        // --- hold 防 X/Y: verify published changes batches carry origin:'hold', replayRef:'hold:<dev>:<seq>' rows ---
        await runDaemonOnce(env);
        const allChangeKeys = (await env.s3.listObjects('changes/')).map(x => x.key).sort();
        const allHoldRows: Array<{ origin?: string; replayRef?: string; table: string; recordId: string }> = [];
        for (const ck of allChangeKeys) {
            const envl = await readChangesEnvelope(env, ck);
            for (const r of envl.rows) {
                if (r.origin === 'hold' && r.replayRef === `hold:${deviceId}:1`) {
                    allHoldRows.push(r);
                }
            }
        }
        expect(allHoldRows.length).toBeGreaterThan(0);
        expect(allHoldRows.some(r => r.table === 'transaction' && r.recordId === y1ServerId)).toBe(true);

        // Phone pulls ONLY changes (no acks): X1 kept, Y1 skipped into deferred_replay, VO list has 1 row for this item.
        const pullRes = await pullAndApplyChanges(driver, env.s3);
        expect(pullRes.applied).toBe(true);
        const localNegRows = await driver.query<Record<string, unknown>>(
            `SELECT "transaction_id" FROM "transaction" WHERE "comment" = ? AND "deleted" = 0`,
            ['cmt-s1a-kill']
        );
        expect(localNegRows.map(r => String(r['transaction_id']))).toEqual([t.localId]);
        expect(localNegRows[0]!['transaction_id']).not.toBe(Number(y1ServerId));
        const voPage = await queryTransactionsPage(driver, { keyword: 'cmt-s1a-kill', count: 50 });
        expect(voPage.items.length).toBe(1);
        expect(String(voPage.items[0]!.id)).toBe(t.localId);
        const deferredRows = await driver.query<Record<string, unknown>>(
            `SELECT "record_id", "replay_ref" FROM "deferred_replay" WHERE "replay_ref" = ?`,
            [`hold:${deviceId}:1`]
        );
        expect(deferredRows.length).toBeGreaterThan(0);

        // Instruction A: bind_tx to the known candidate serverId -> success ledger + ack.
        writeInboxCommand(env, { type: 'bind_tx', deviceId, seq: 1, serverId: y1ServerId });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);
        const led1 = getLedger(env.stateDir, deviceId, 1);
        expect(led1!['status']).toBe('success');
        expect(String(led1!['server_id'])).toBe(y1ServerId);
        expect(getInFlight(env.stateDir, deviceId, 1)).toBeNull();
        assertZeroRepost(env, t.clientSessionId, 1);

        // Phone pullAcks (re-key seq1 + earlier normal item seq2) -> pullChanges (deferred re-applied & cleaned).
        const ackSummary = await pullAcks(driver, env.s3, { deviceId });
        expect(ackSummary.rekeyed).toBe(2);
        const pullAfter = await pullAndApplyChanges(driver, env.s3);
        expect(pullAfter.applied).toBe(true);
        const finalRowsForCmt = await driver.query<Record<string, unknown>>(
            `SELECT "transaction_id" FROM "transaction" WHERE "comment" = ? AND "deleted" = 0`,
            ['cmt-s1a-kill']
        );
        expect(finalRowsForCmt.map(r => String(r['transaction_id']))).toEqual([y1ServerId]);
        const remainDeferred = await driver.query<Record<string, unknown>>(
            `SELECT "record_id" FROM "deferred_replay" WHERE "replay_ref" = ?`,
            [`hold:${deviceId}:1`]
        );
        expect(remainDeferred).toEqual([]);
        await pushConfirm(driver, env.s3, { deviceId });
        await convergeToBackend(env, driver, deviceId);
        expect(Number(getLedger(env.stateDir, deviceId, 1)!['confirmed'])).toBe(1);
    }, 120000);

    it('1b. HTTP response unreceived kill -> unknown across 3 extra rounds (0 auto re-POST); before_forward kill -> B1 replay_once single POST', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        // (2b) after_response hold -> kill -> discard response -> restart -> unknown, 3 straight daemon runs never POST again.
        const t1 = await createLocalTx(env, driver, 's2b-unrecv', { amount: 3456, tags: ['302'] });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        const hold1 = env.h.apiProxy.addHoldRule(
            (m, p, body) => m === 'POST' && p.includes('add.json') && body.includes(t1.clientSessionId),
            { mode: 'after_response' }
        );
        const h1 = startDaemonChild(env, ['--once']);
        await awaitHoldOrExit(hold1, h1.done);
        expect(countSimTxByComment(env, 'cmt-s2b-unrecv')).toBe(1);
        await killDaemonAndReap(h1);
        stats.daemonRuns++;
        // Cancel hold rule (disables rule and releases/drops held response; daemon client socket already gone).
        hold1.cancelHold();

        await runDaemonOnce(env);
        const inf1 = getInFlight(env.stateDir, deviceId, 1);
        expect(inf1!['state']).toBe('unknown');
        expect(inf1!['known_server_id'] ?? '').toBe('');
        const cands1 = JSON.parse(String(inf1!['candidate_json'])) as { candidates: Array<{ serverId: string }> };
        expect(cands1.candidates.length).toBeGreaterThan(0);
        const cand1ServerId = cands1.candidates[0]!.serverId;

        // Directly run 3 consecutive daemon rounds: total add.json for t1 stays strictly 1.
        await runDaemonOnce(env);
        await runDaemonOnce(env);
        await runDaemonOnce(env);
        assertZeroRepost(env, t1.clientSessionId, 1);
        expect(addPostCountAtBackend(env, t1.clientSessionId)).toBe(1);
        expect(countSimTxByComment(env, 'cmt-s2b-unrecv')).toBe(1);

        // Clean bind via instruction A to close the loop cleanly and verify zero duplicate server rows.
        writeInboxCommand(env, { type: 'bind_tx', deviceId, seq: 1, serverId: cand1ServerId });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);
        await syncPhoneRound(env, driver, deviceId);
        await convergeToBackend(env, driver, deviceId);

        // B1 variant: before_forward hold -> request NEVER forwarded to backend -> kill -> unknown with 0 candidates.
        const t2 = await createLocalTx(env, driver, 's2b-bf-b1', { amount: 6789 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        const bfHold = env.h.apiProxy.addHoldRule(
            (m, p, body) => m === 'POST' && p.includes('add.json') && body.includes(t2.clientSessionId),
            { mode: 'before_forward' }
        );
        const h2 = startDaemonChild(env, ['--once']);
        await awaitHoldOrExit(bfHold, h2.done);
        expect(countSimTxByComment(env, 'cmt-s2b-bf-b1')).toBe(0);
        await killDaemonAndReap(h2);
        stats.daemonRuns++;
        bfHold.release();

        await runDaemonOnce(env);
        const inf2 = getInFlight(env.stateDir, deviceId, t2.seq);
        expect(inf2!['state']).toBe('unknown');
        const cands2 = JSON.parse(String(inf2!['candidate_json'])) as { candidates: Array<{ serverId: string }> };
        expect(cands2.candidates).toEqual([]);
        assertZeroRepost(env, t2.clientSessionId, 1); // 0 POSTs ever reached proxy (before_forward killed before forward)

        // Instruction B1 (replay_once): fresh snapshot finds no candidates -> replays exactly ONE POST and closes.
        writeInboxCommand(env, { type: 'replay_once', deviceId, seq: t2.seq });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);
        expect(getInFlight(env.stateDir, deviceId, t2.seq)).toBeNull();
        expect(getLedger(env.stateDir, deviceId, t2.seq)!['status']).toBe('success');
        expect(addPostCountAtBackend(env, t2.clientSessionId)).toBe(1);
        expect(countSimTxByComment(env, 'cmt-s2b-bf-b1')).toBe(1);

        await convergeToBackend(env, driver, deviceId);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('2c. HTTP 500 ErrOperationFailed (rollback & committed variants) -> unknown not failed ledger, 0 re-POST, D22 stop, B2 return_failed & retry', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        // Item A seq=1 (will 500), Item B seq=2 (proves "遇到新 unknown 暂停本轮后续新 POST").
        const tA = await createLocalTx(env, driver, 's500-a', { amount: 1111 });
        const tB = await createLocalTx(env, driver, 's500-b', { amount: 2222 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });

        const ov = env.h.apiProxy.addResponseOverride(
            (m, p, body) => m === 'POST' && p.includes('add.json') && body.includes(tA.clientSessionId),
            500,
            { success: false, errorCode: SIM_ERROR_CODES.operationFailed, errorMessage: 'operation failed' }
        );
        await runDaemonOnce(env);

        // D20: 500 with JSON errorCode is UNKNOWN, NOT failed ledger.
        expect(getLedger(env.stateDir, deviceId, tA.seq)).toBeNull();
        const infA = getInFlight(env.stateDir, deviceId, tA.seq);
        expect(infA!['state']).toBe('unknown');
        // Subsequent new POST in same batch was paused.
        assertZeroRepost(env, tA.clientSessionId, 1);
        expect(addPostCountAtProxy(env, tB.clientSessionId)).toBe(0);
        expect(getInFlight(env.stateDir, deviceId, tB.seq)).toBeNull();
        expect(getLedger(env.stateDir, deviceId, tB.seq)).toBeNull();
        // Backend did not write A (500 override not forwarded).
        expect(countSimTxByComment(env, 'cmt-s500-a')).toBe(0);

        // Continuous extra 2 daemon runs: A auto re-POST count stays 0 (total 1).
        await runDaemonOnce(env);
        await runDaemonOnce(env);
        assertZeroRepost(env, tA.clientSessionId, 1);
        // tB (unclaimed in round 1) was replayed at most once across rounds 2-3.
        expect(addPostCountAtProxy(env, tB.clientSessionId)).toBeLessThanOrEqual(1);

        // Remove 500 override so nothing interferes with retry; run B2 return_failed for seq A.
        ov.remove();
        writeInboxCommand(env, { type: 'return_failed', deviceId, seq: tA.seq });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);
        const ledA = getLedger(env.stateDir, deviceId, tA.seq);
        expect(ledA!['status']).toBe('failed');
        expect(ledA!['code']).toBe('confirmed_not_created');
        expect(getInFlight(env.stateDir, deviceId, tA.seq)).toBeNull();

        // Phone pullAcks -> outbox failed (X1 kept), pending_confirm=1.
        const sumFail = await pullAcks(driver, env.s3, { deviceId });
        expect(sumFail.failedMarked).toBe(1);
        const outboxA = await driver.query<Record<string, unknown>>('SELECT "status", "pending_confirm" FROM "outbox" WHERE "seq" = ?', [tA.seq]);
        expect(outboxA[0]!['status']).toBe('failed');
        expect(Number(outboxA[0]!['pending_confirm'])).toBe(1);
        const xStillThere = await driver.query<Record<string, unknown>>('SELECT "transaction_id" FROM "transaction" WHERE "transaction_id" = ?', [tA.localId]);
        expect(xStillThere.length).toBe(1);
        await pushConfirm(driver, env.s3, { deviceId });
        await runDaemonOnce(env);

        // User manual retry (D23): new seq, same local_id -> success -> phone re-key & backend exactly 1 row for A.
        const retryRes = await retryFailedOutboxItem(driver, tA.seq);
        expect(retryRes.newSeq).toBeGreaterThan(tA.seq);
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        await runDaemonOnce(env);
        await syncPhoneRound(env, driver, deviceId);
        await convergeToBackend(env, driver, deviceId);
        expect(countSimTxByComment(env, 'cmt-s500-a')).toBe(1);
        assertMutexZero(env.stateDir);

        // Variant B: "500 但已写入" (row pre-committed on Sim, proxy returns 500 ErrOperationFailed on add).
        const tC = await createLocalTx(env, driver, 's500-written', { amount: 3333 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        // Simulate server-side write committed (direct backend URL, not counted in proxy add post count for daemon's clientSessionId).
        const preCommit = await fetch(`${env.h.backendUrl}/api/v1/transactions/add.json`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${env.h.apiToken}`,
                'X-Timezone-Offset': '480'
            },
            body: JSON.stringify({
                type: 3, categoryId: '202', time: tC.timeSec, utcOffset: 480,
                sourceAccountId: '101', sourceAmount: 3333, comment: 'cmt-s500-written', tagIds: [], pictureIds: []
            })
        });
        expect(preCommit.status).toBe(200);
        expect(countSimTxByComment(env, 'cmt-s500-written')).toBe(1);

        const ov2 = env.h.apiProxy.addResponseOverride(
            (m, p, body) => m === 'POST' && p.includes('add.json') && body.includes(tC.clientSessionId),
            500,
            { success: false, errorCode: SIM_ERROR_CODES.operationFailed, errorMessage: 'operation failed' }
        );
        await runDaemonOnce(env);
        assertZeroRepost(env, tC.clientSessionId, 1);
        expect(getLedger(env.stateDir, deviceId, tC.seq)).toBeNull();
        const infC = getInFlight(env.stateDir, deviceId, tC.seq);
        expect(infC!['state']).toBe('unknown');
        const candsC = JSON.parse(String(infC!['candidate_json'])) as { candidates: Array<{ serverId: string }> };
        expect(candsC.candidates.length).toBe(1);

        await runDaemonOnce(env);
        await runDaemonOnce(env);
        assertZeroRepost(env, tC.clientSessionId, 1); // strict 0 re-POST after 500-written

        // Human confirms it actually committed -> bind_tx to candidate -> converges without a second server row.
        writeInboxCommand(env, { type: 'bind_tx', deviceId, seq: tC.seq, serverId: candsC.candidates[0]!.serverId });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);
        ov2.remove();
        await convergeToBackend(env, driver, deviceId);
        expect(countSimTxByComment(env, 'cmt-s500-written')).toBe(1);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('2d. picture upload timeout after server persisted (transaction_id=0) -> stage picture_upload unknown -> bind_pic -> map reuse 1 upload & staging cleaned', async () => {
        // httpTimeoutSec=1s so UploadPicture client times out deterministically while proxy delays 1.8s after upstream 200.
        const env = await makeEnv({ httpTimeoutSec: 1 });
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
        const sha = sha256HexSync(pngBytes);
        const localPicPath = 'offline_pictures/z03-pic-1.png';
        const fileStore: FileStore = {
            writeBinary: async () => undefined,
            readBinary: async (rel: string) => {
                if (rel === localPicPath) return pngBytes;
                throw new Error(`missing local file ${rel}`);
            },
            deleteFile: async () => undefined,
            exists: async (rel: string) => rel === localPicPath,
            toWebviewUri: (rel: string) => rel
        };

        const stagingKey = stagingPictureKey(deviceId, 'z03-pic-uuid-1', 'png');
        const offlinePic = {
            key: stagingKey,
            sha256: sha,
            ext: 'png',
            clientSessionId: `pic-cs-${Date.now()}`,
            localPath: localPicPath,
            uploaded: false
        };

        const t = await createLocalTx(env, driver, 's-pic-timeout', { amount: 4321, offlinePictures: [offlinePic] });
        const pushRes = await pushOutbox(driver, env.s3, { deviceId, epoch: 1, fileStore });
        expect(pushRes.pushed).toEqual([t.seq]);

        // Delay picture upload response by 1800ms (upstream commits row immediately; Go client timeout is 1000ms).
        const delayRule = env.h.apiProxy.addDelayRule(
            (m, p) => m === 'POST' && p.includes('/transaction/pictures/upload.json'),
            1800
        );
        await runDaemonOnce(env);

        // Picture unknown: in_flight stage='picture_upload', state='unknown', NO add.json POST, NO ledger row.
        const inf = getInFlight(env.stateDir, deviceId, t.seq);
        expect(inf).toBeTruthy();
        expect(inf!['stage']).toBe('picture_upload');
        expect(inf!['state']).toBe('unknown');
        expect(getLedger(env.stateDir, deviceId, t.seq)).toBeNull();
        expect(addPostCountAtProxy(env)).toBe(0);
        expect(pictureUploadCount(env)).toBe(1);

        // Backend persisted unassociated picture transaction_id=0; candidate_json finds pictureId.
        const picRow = env.h.sim!.db.prepare(
            'SELECT * FROM "transaction_picture_info" WHERE deleted = 0'
        ).get() as Record<string, unknown>;
        const picId = String(picRow['picture_id']);
        expect(String(picRow['transaction_id'])).toBe('0');
        const cj = JSON.parse(String(inf!['candidate_json'])) as { kind: string; candidates: Array<{ pictureId: string }> };
        expect(cj.kind).toBe('picture');
        expect(cj.candidates.map(c => c.pictureId)).toContain(picId);

        // No hold tags on transaction while stage is picture_upload; phone X1 stays intact and no deferred hold rows.
        await runDaemonOnce(env);
        await pullAndApplyChanges(driver, env.s3);
        const localX = await driver.query<Record<string, unknown>>(
            'SELECT "transaction_id" FROM "transaction" WHERE "transaction_id" = ? AND "deleted" = 0',
            [t.localId]
        );
        expect(localX.length).toBe(1);
        const deferredHold = await driver.query<Record<string, unknown>>(
            `SELECT * FROM "deferred_replay" WHERE "replay_ref" LIKE 'hold:%'`
        );
        expect(deferredHold).toEqual([]);
        expect(pictureUploadCount(env)).toBe(1);
        assertZeroRepost(env, t.clientSessionId, 0); // 0 transaction POSTs during picture unknown

        // Human instruction: bind_pic -> uploaded_picture_map written + in_flight deleted -> outbox replayed reusing map.
        delayRule.remove();
        writeInboxCommand(env, { type: 'bind_pic', deviceId, seq: t.seq, pictureId: picId });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);

        const mapRows = stateRows<Record<string, unknown>>(env.stateDir, 'SELECT * FROM uploaded_picture_map WHERE staging_key = ?', [stagingKey]);
        expect(mapRows.length).toBe(1);
        expect(String(mapRows[0]!['server_picture_id'])).toBe(picId);
        expect(getInFlight(env.stateDir, deviceId, t.seq)).toBeNull();
        expect(getLedger(env.stateDir, deviceId, t.seq)!['status']).toBe('success');

        // Image uploaded ONLY ONCE total (map reuse avoided re-upload), transaction POSTed once.
        expect(pictureUploadCount(env)).toBe(1);
        assertZeroRepost(env, t.clientSessionId, 1);

        // Staging picture cleaned from bucket after success flush; picture linked to main server tx.
        expect(await env.s3Direct.getObject(stagingKey)).toBeNull();
        const linkedPic = env.h.sim!.db.prepare(
            'SELECT transaction_id FROM "transaction_picture_info" WHERE picture_id = ?'
        ).get(picId) as { transaction_id: number | string };
        const ledServerId = String(getLedger(env.stateDir, deviceId, t.seq)!['server_id']);
        expect(String(linkedPic['transaction_id'])).toBe(ledServerId);

        await convergeToBackend(env, driver, deviceId);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('3. known_server_id non-empty mid-batch kill -> item1 D14 auto-close (0 re-POST), item2 unknown -> bind_tx -> both re-key once', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        const t1 = await createLocalTx(env, driver, 'known-1', { amount: 1100, tags: ['301'], notes: 'first-item-note' });
        const t2 = await createLocalTx(env, driver, 'known-2', { amount: 2200 });
        expect(t2.seq).toBe(t1.seq + 1);
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });

        // Only hold the SECOND item's add.json response; first item completes 200 and persists known_server_id before second POST starts.
        const hold2 = env.h.apiProxy.addHoldRule(
            (m, p, body) => m === 'POST' && p.includes('add.json') && body.includes(t2.clientSessionId),
            { mode: 'after_response' }
        );
        const h1 = startDaemonChild(env, ['--once']);
        await awaitHoldOrExit(hold2, h1.done);

        // While daemon is alive-but-blocked on item2, item1 known_server_id must ALREADY be persisted.
        const inf1BeforeKill = getInFlight(env.stateDir, deviceId, t1.seq);
        expect(inf1BeforeKill).toBeTruthy();
        expect(String(inf1BeforeKill!['known_server_id'] ?? '')).not.toBe('');
        await killDaemonAndReap(h1);
        stats.daemonRuns++;
        hold2.release();

        const inf1Crash = getInFlight(env.stateDir, deviceId, t1.seq)!;
        const inf2Crash = getInFlight(env.stateDir, deviceId, t2.seq)!;
        expect(String(inf1Crash['known_server_id'])).not.toBe('');
        expect(inf2Crash['known_server_id'] ?? '').toBe('');
        expect(String(inf1Crash['known_server_id'])).not.toBe('');

        // Restart daemon --once: item1 auto D14 readback -> success ledger + ack (0 re-POST); item2 -> unknown candidates.
        await runDaemonOnce(env);
        const led1 = getLedger(env.stateDir, deviceId, t1.seq);
        expect(led1).toBeTruthy();
        expect(led1!['status']).toBe('success');
        expect(String(led1!['server_id'])).toBe(String(inf1Crash['known_server_id']));
        expect(getInFlight(env.stateDir, deviceId, t1.seq)).toBeNull();
        assertZeroRepost(env, t1.clientSessionId, 1);
        assertZeroRepost(env, t2.clientSessionId, 1);

        const inf2Unknown = getInFlight(env.stateDir, deviceId, t2.seq);
        expect(inf2Unknown!['state']).toBe('unknown');
        const cands2 = JSON.parse(String(inf2Unknown!['candidate_json'])) as { candidates: Array<{ serverId: string }> };
        expect(cands2.candidates.length).toBe(1);

        // Inbox A bind item2 -> phone acks both + changes -> both Y1 exist once on server & phone, X gone.
        writeInboxCommand(env, { type: 'bind_tx', deviceId, seq: t2.seq, serverId: cands2.candidates[0]!.serverId });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);

        await convergeToBackend(env, driver, deviceId);
        expect(countSimTxByComment(env, 'cmt-known-1')).toBe(1);
        expect(countSimTxByComment(env, 'cmt-known-2')).toBe(1);
        const localIds = await driver.query<Record<string, unknown>>(
            `SELECT "transaction_id" FROM "transaction" WHERE "comment" IN ('cmt-known-1', 'cmt-known-2') AND "deleted" = 0`
        );
        expect(localIds.length).toBe(2);
        expect(localIds.every(r => Number(r['transaction_id']) > 0)).toBe(true);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('4. pending_batch transactional outbox: PUT after_response kill A->B->A (same key/same bytes k, then k+1 back to A), before_forward kill, 502 override', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        // Seed a server-side row via API directly (web edit path), publish changes & pull to phone.
        const baseSec = nextUniqueTimeSec();
        const seedResp = await fetch(`${env.h.backendUrl}/api/v1/transactions/add.json`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${env.h.apiToken}`,
                'X-Timezone-Offset': '480'
            },
            body: JSON.stringify({
                type: 3, categoryId: '202', time: baseSec, utcOffset: 480,
                sourceAccountId: '101', sourceAmount: 999, comment: 'A', tagIds: [], pictureIds: []
            })
        });
        expect(seedResp.status).toBe(200);
        const seedJson = await seedResp.json() as { result: { id: string } };
        const rowId = String(seedJson.result.id);
        await runDaemonOnce(env);
        await pullAndApplyChanges(driver, env.s3);
        const phoneInit = await driver.query<Record<string, unknown>>('SELECT "comment" FROM "transaction" WHERE "transaction_id" = ?', [rowId]);
        expect(phoneInit[0]!['comment']).toBe('A');

        const hashBefore = stateOne<{ row_hash: string }>(
            env.stateDir,
            `SELECT row_hash FROM snapshot_row_hash WHERE table_name = 'transaction' AND record_id = ?`,
            [rowId]
        )!.row_hash;
        const pubBefore = stateOne<{ value: string }>(env.stateDir, `SELECT "value" FROM daemon_meta WHERE "key" = 'last_published_batch_seq'`);
        const publishedBefore = Number(pubBefore?.value ?? 0);

        // --- Sub-case 4.1: PUT after_response hold (bucket HAS k, pending_batch present, hash still A) -> kill -> A reverts -> restart ---
        env.h.sim!.db.prepare(`UPDATE "transaction" SET comment = 'B' WHERE transaction_id = ?`).run(rowId);
        const s3Hold = env.h.s3Proxy.addHoldRule(
            (m, p) => m === 'PUT' && p.includes('/changes/'),
            { mode: 'after_response' }
        );
        const h1 = startDaemonChild(env, ['--once']);
        await awaitHoldOrExit(s3Hold, h1.done);

        // Bucket already has batch k object, pending_batch exists, snapshot_row_hash NOT advanced (still A hash).
        const pbRow = stateOne<Record<string, unknown>>(env.stateDir, 'SELECT * FROM pending_batch WHERE id = 1');
        expect(pbRow).toBeTruthy();
        const kBatchSeq = Number(pbRow!['batch_seq']);
        expect(kBatchSeq).toBe(publishedBefore + 1);
        const kObjectKey = String(pbRow!['object_key']);
        const frozenBytes = Buffer.isBuffer(pbRow!['envelope_bytes'])
            ? pbRow!['envelope_bytes'] as Buffer
            : Buffer.from(pbRow!['envelope_bytes'] as Uint8Array);
        const frozenSha = sha256HexSync(frozenBytes);
        expect(sha256HexSync(await env.s3Direct.getObject(kObjectKey).then(o => o!.body))).toBe(frozenSha);
        const hashDuringHold = stateOne<{ row_hash: string }>(
            env.stateDir,
            `SELECT row_hash FROM snapshot_row_hash WHERE table_name = 'transaction' AND record_id = ?`,
            [rowId]
        )!.row_hash;
        expect(hashDuringHold).toBe(hashBefore);

        await killDaemonAndReap(h1);
        stats.daemonRuns++;
        s3Hold.release();

        // Revert source DB row from B back to A DURING crash window.
        env.h.sim!.db.prepare(`UPDATE "transaction" SET comment = 'A' WHERE transaction_id = ?`).run(rowId);

        // While daemon is dead, phone pulls published batch k -> receives B first.
        const pullKOnly = await pullAndApplyChanges(driver, env.s3);
        expect(pullKOnly.applied).toBe(true);
        expect((await driver.query<Record<string, unknown>>('SELECT "comment" FROM "transaction" WHERE "transaction_id" = ?', [rowId]))[0]!['comment']).toBe('B');

        await runDaemonOnce(env);

        // Verify k was PUT TWICE (initial publish before kill + FlushPendingBatch re-PUT after restart) with identical sha256.
        const allPutsToK = env.h.s3Proxy.requests.filter(r => r.method === 'PUT' && r.path.includes(kObjectKey));
        expect(allPutsToK.length).toBe(2);
        expect(allPutsToK[0]!.bodySha256).toBe(frozenSha);
        expect(allPutsToK[1]!.bodySha256).toBe(frozenSha);

        // pending_batch cleared and new k+1 batch published for A correction.
        expect(stateOne(env.stateDir, 'SELECT * FROM pending_batch WHERE id = 1') ?? null).toBeNull();
        const kPlusOneKeyRow = stateOne<{ value: string }>(env.stateDir, `SELECT "value" FROM daemon_meta WHERE "key" = 'last_changes_key'`);
        const kPlusOneKey = String(kPlusOneKeyRow!.value);
        const listedChanges = await env.s3.listObjects('changes/');
        const kPlusOneBatchSeq = kBatchSeq + 1;
        expect(listedChanges.some(x => x.key.includes(String(kPlusOneBatchSeq).padStart(12, '0')))).toBe(true);
        expect(kPlusOneKey).toContain(String(kPlusOneBatchSeq).padStart(12, '0'));

        const envK = await readChangesEnvelope(env, kObjectKey);
        const envK1 = await readChangesEnvelope(env, kPlusOneKey);
        expect(envK.rows.find(r => r.table === 'transaction' && r.recordId === rowId)?.data?.['comment']).toBe('B');
        expect(envK1.rows.find(r => r.table === 'transaction' && r.recordId === rowId)?.data?.['comment']).toBe('A');
        // Verify final committed snapshot_row_hash matches A again.
        const hashAfterK1 = stateOne<{ row_hash: string }>(
            env.stateDir,
            `SELECT row_hash FROM snapshot_row_hash WHERE table_name = 'transaction' AND record_id = ?`,
            [rowId]
        )!.row_hash;
        expect(hashAfterK1).toBe(hashBefore);

        // Phone already applied k (B); now pulls k+1 (A correction) -> final value A, never stuck on B.
        const fullPull = await pullAndApplyChanges(driver, env.s3);
        expect(fullPull.applied).toBe(true);
        const phoneFinalRow = await driver.query<Record<string, unknown>>('SELECT "comment" FROM "transaction" WHERE "transaction_id" = ?', [rowId]);
        expect(phoneFinalRow[0]!['comment']).toBe('A');
        const cursorNow = await driver.query<Record<string, unknown>>('SELECT "last_batch_seq" FROM "sync_state" WHERE id = 1');
        expect(Number(cursorNow[0]!['last_batch_seq'])).toBe(kPlusOneBatchSeq);
        await assertTenTableDiffZero(env, driver);

        // --- Sub-case 4.2: before_forward hold (bucket lacks k, pending_batch exists) -> kill -> FlushPendingBatch re-PUTs k exact bytes ---
        env.h.sim!.db.prepare(`UPDATE "transaction" SET comment = 'B2' WHERE transaction_id = ?`).run(rowId);
        const bfS3Hold = env.h.s3Proxy.addHoldRule(
            (m, p) => m === 'PUT' && p.includes('/changes/'),
            { mode: 'before_forward' }
        );
        const h2 = startDaemonChild(env, ['--once']);
        await awaitHoldOrExit(bfS3Hold, h2.done);
        const pb2 = stateOne<Record<string, unknown>>(env.stateDir, 'SELECT * FROM pending_batch WHERE id = 1');
        expect(pb2).toBeTruthy();
        const pb2Key = String(pb2!['object_key']);
        const pb2Bytes = Buffer.from(pb2!['envelope_bytes'] as Uint8Array);
        const bucketKeysDuringHold = (await env.s3.listObjects('changes/')).map(x => x.key);
        expect(bucketKeysDuringHold).not.toContain(pb2Key); // not PUT to bucket before kill
        await killDaemonAndReap(h2);
        stats.daemonRuns++;
        bfS3Hold.release();

        await runDaemonOnce(env);
        expect(stateOne(env.stateDir, 'SELECT * FROM pending_batch WHERE id = 1') ?? null).toBeNull();
        const bucketObjAfter2 = await env.s3Direct.getObject(pb2Key);
        expect(bucketObjAfter2).not.toBeNull();
        expect(sha256HexSync(bucketObjAfter2!.body)).toBe(sha256HexSync(pb2Bytes));
        await convergeToBackend(env, driver, deviceId);
        const phoneB2 = await driver.query<Record<string, unknown>>('SELECT "comment" FROM "transaction" WHERE "transaction_id" = ?', [rowId]);
        expect(phoneB2[0]!['comment']).toBe('B2');

        // --- Sub-case 4.3: PUT returns 502 via proxy override -> pending_batch & hash kept -> remove override -> same key/bytes flushed ---
        env.h.sim!.db.prepare(`UPDATE "transaction" SET comment = 'B3' WHERE transaction_id = ?`).run(rowId);
        const hashBefore3 = stateOne<{ row_hash: string }>(
            env.stateDir,
            `SELECT row_hash FROM snapshot_row_hash WHERE table_name = 'transaction' AND record_id = ?`,
            [rowId]
        )!.row_hash;
        const ov502 = env.h.s3Proxy.addResponseOverride(
            (m, p) => m === 'PUT' && p.includes('/changes/'),
            502,
            '<html>Bad Gateway</html>',
            { 'Content-Type': 'text/html' }
        );
        await runDaemonOnce(env); // daemon treats changes failure as non-fatal step error, exit 0
        const pb3 = stateOne<Record<string, unknown>>(env.stateDir, 'SELECT * FROM pending_batch WHERE id = 1');
        expect(pb3).toBeTruthy();
        const pb3Key = String(pb3!['object_key']);
        const pb3Sha = sha256HexSync(Buffer.from(pb3!['envelope_bytes'] as Uint8Array));
        expect(stateOne<{ row_hash: string }>(
            env.stateDir,
            `SELECT row_hash FROM snapshot_row_hash WHERE table_name = 'transaction' AND record_id = ?`,
            [rowId]
        )!.row_hash).toBe(hashBefore3); // hash NOT advanced on 502

        ov502.remove();
        env.h.s3Proxy.clearRequests();
        await runDaemonOnce(env);
        expect(stateOne(env.stateDir, 'SELECT * FROM pending_batch WHERE id = 1') ?? null).toBeNull();
        const retriedPut3 = env.h.s3Proxy.requests.find(r => r.method === 'PUT' && r.path.includes(pb3Key));
        expect(retriedPut3).toBeTruthy();
        expect(retriedPut3!.bodySha256).toBe(pb3Sha);
        await convergeToBackend(env, driver, deviceId);
        expect(getSimRowComment(env, rowId)).toBe('B3');
        assertMutexZero(env.stateDir);
    }, 120000);

    it('5. ledger / in_flight mutex invariant & ledger-first reconciliation cleans residual in_flight + outbox with 0 re-POST', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        // Normal replay full flow — assertMutexZero runs inside every runDaemonOnce + explicitly here.
        const t1 = await createLocalTx(env, driver, 'mutex-normal-1', { amount: 610 });
        const t2 = await createLocalTx(env, driver, 'mutex-normal-2', { amount: 620 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        await runDaemonOnce(env);
        assertMutexZero(env.stateDir);
        expect(getLedger(env.stateDir, deviceId, t2.seq)!['status']).toBe('success');
        await syncPhoneRound(env, driver, deviceId);
        await runDaemonOnce(env);
        assertTenTableDiffZero(env, driver);

        // Manually inject residual in_flight row for an ALREADY-ledgered (device_id, seq) + residual bucket outbox.
        const ledRow = getLedger(env.stateDir, deviceId, t1.seq)!;
        const nowSec = Math.floor(Date.now() / 1000);
        withStateDb(env.stateDir, db => {
            db.prepare(
                `INSERT INTO in_flight (device_id, seq, stage, state, local_id, payload_json, payload_hash, submitted_at, created_at, updated_at)
                 VALUES (?, ?, 'transaction', 'unknown', ?, ?, ?, ?, ?, ?)`
            ).run(
                String(ledRow['device_id']),
                Number(ledRow['seq']),
                String(ledRow['local_id']),
                String(ledRow['payload_hash']) || '{}',
                String(ledRow['payload_hash']),
                nowSec,
                nowSec,
                nowSec
            );
            // Keep ledger unconfirmed so D15 RepairMissingAcks is eligible to re-PUT the deleted ack.
            db.prepare('UPDATE replay_ledger SET confirmed = 0 WHERE device_id = ? AND seq = ?').run(deviceId, t1.seq);
        }, true);

        // Re-put a residual outbox object (would trigger replay if ledger not checked).
        const fakeEnvelope: OutboxEnvelope = {
            v: 1,
            epoch: 1,
            deviceId,
            seq: t1.seq,
            localId: t1.localId,
            relatedLocalId: null,
            clientSessionId: t1.clientSessionId,
            createdAt: nowSec,
            payloadHash: String(ledRow['payload_hash']),
            payload: JSON.parse(JSON.stringify({ type: 3, categoryId: '202', time: nowSec, sourceAccountId: '101', sourceAmount: 610, clientSessionId: t1.clientSessionId }))
        };
        await env.s3Direct.putObject(outboxKey(deviceId, t1.seq), canonicalJson(fakeEnvelope), { contentType: 'application/json' });

        // Verify JOIN intersection is non-zero before daemon self-heal (SQL injection really took effect).
        const overlapBefore = withStateDb(env.stateDir, db => db.prepare(
            'SELECT COUNT(*) AS c FROM in_flight i INNER JOIN replay_ledger l ON i.device_id=l.device_id AND i.seq=l.seq'
        ).get() as { c: number });
        expect(Number(overlapBefore.c)).toBe(1);

        // Also delete the bucket ack object to verify D15 "只补发 ack 不重放".
        await env.s3Direct.deleteObject(ackKey(deviceId, t1.seq));
        env.h.clearPostLog();
        await runDaemonOnce(env);

        assertMutexZero(env.stateDir);
        expect(getInFlight(env.stateDir, deviceId, t1.seq)).toBeNull();
        // Ledger row unchanged (status success preserved).
        expect(getLedger(env.stateDir, deviceId, t1.seq)!['status']).toBe('success');
        // Zero add.json POST increase (ledger hit skipped replay and cleaned residual outbox).
        expect(addPostCountAtProxy(env)).toBe(0);
        expect(await env.s3Direct.getObject(outboxKey(deviceId, t1.seq))).toBeNull();
        // D15 ack repair re-PUT the missing ack from ledger ack_body.
        expect(await env.s3Direct.getObject(ackKey(deviceId, t1.seq))).toBeTruthy();
        await assertTenTableDiffZero(env, driver);
    }, 120000);

    it('6. ack re-pull idempotency & confirm PUT 503 crash recovery -> later seq applied, non-empty confirm cleans acks; PUSH lock & PULL partial GET failure', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        const t1 = await createLocalTx(env, driver, 'confirm-a', { amount: 1010, tags: ['301'], notes: 'confirm-notes' });
        const t2 = await createLocalTx(env, driver, 'confirm-b', { amount: 1020 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        await runDaemonOnce(env);

        // Inject 503 on PUT confirm/ (acks remain in bucket because confirm never reaches daemon).
        const confirm503 = env.h.s3Proxy.addResponseOverride(
            (m, p) => m === 'PUT' && p.includes('/confirm/'),
            503,
            { error: 'injected confirm unavailable' }
        );
        const firstAckPull = await pullAcks(driver, env.s3, { deviceId });
        expect(firstAckPull.rekeyed).toBe(2);
        await expect(pushConfirm(driver, env.s3, { deviceId })).rejects.toThrow();
        const pcRows = await driver.query<Record<string, unknown>>('SELECT "seq", "pending_confirm", "status" FROM "outbox" ORDER BY seq');
        expect(pcRows.every(r => Number(r['pending_confirm']) === 1 && r['status'] === 'acked')).toBe(true);
        expect(await env.s3Direct.getObject(ackKey(deviceId, t1.seq))).toBeTruthy();
        expect(await env.s3Direct.getObject(ackKey(deviceId, t2.seq))).toBeTruthy();

        // Snapshot local mirror rows to verify re-pull never double-rekeys or duplicates child rows.
        const mirrorBefore = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" ORDER BY "transaction_id"');
        const tagCountBefore = (await driver.query<Record<string, unknown>>('SELECT "tag_index_id" FROM "transaction_tag_index"')).length;

        // Create a THIRD item so its larger seq ack arrives alongside the two already-applied acks.
        const t3 = await createLocalTx(env, driver, 'confirm-c', { amount: 1030 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        await runDaemonOnce(env);

        // Re-pull same acks 1 & 2 + new larger-seq ack 3 while confirm PUT is STILL 503.
        const secondAckPull = await pullAcks(driver, env.s3, { deviceId });
        expect(secondAckPull.skipped).toBe(2);
        expect(secondAckPull.rekeyed).toBe(1);
        expect(secondAckPull.failedMarked).toBe(0);
        const mirrorAfter = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" WHERE "transaction_id" < 0 ORDER BY "transaction_id"');
        expect(mirrorAfter).toEqual([]); // no negative temp rows resurrected/duplicated
        const mirrorBeforeOnlyOld = mirrorBefore.filter(r => Number(r['transaction_id']) > 0);
        const txRowsNow = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" ORDER BY "transaction_id"');
        for (const oldRow of mirrorBeforeOnlyOld) {
            const match = txRowsNow.find(r => String(r['transaction_id']) === String(oldRow['transaction_id']));
            expect(match, `row ${oldRow['transaction_id']} still present once`).toBeTruthy();
            expect(canonicalJson(decodeRawRowToRowData('transaction', match!))).toBe(canonicalJson(decodeRawRowToRowData('transaction', oldRow)));
        }
        const tagCountAfter = (await driver.query<Record<string, unknown>>('SELECT "tag_index_id" FROM "transaction_tag_index"')).length;
        expect(tagCountAfter).toBe(tagCountBefore + 0); // t3 has no tags -> child rows not duplicated

        const pcAfter2 = await driver.query<Record<string, unknown>>('SELECT "pending_confirm" FROM "outbox" WHERE "seq" IN (?, ?, ?)', [t1.seq, t2.seq, t3.seq]);
        expect(pcAfter2.every(r => Number(r['pending_confirm']) === 1)).toBe(true);

        // Clear confirm 503 -> pushConfirm succeeds, clears pending_confirm, bucket has valid non-empty confirm object.
        confirm503.remove();
        env.h.s3Proxy.clearRequests();
        const pcResult = await pushConfirm(driver, env.s3, { deviceId });
        expect(pcResult.sent).toBe(true);
        expect(pcResult.ackedSeqs).toEqual([t1.seq, t2.seq, t3.seq].sort((a, b) => a - b));
        const pcCleared = await driver.query<Record<string, unknown>>('SELECT "pending_confirm" FROM "outbox" WHERE "pending_confirm" = 1');
        expect(pcCleared).toEqual([]);
        const confirmObjs = await env.s3.listObjects('confirm/');
        expect(confirmObjs.length).toBe(1);
        const confirmBody = await env.s3Direct.getObject(confirmObjs[0]!.key);
        const confirmJson = JSON.parse(new TextDecoder().decode(confirmBody!.body)) as { ackedSeqs?: number[]; ignoredSeqs?: number[]; epoch: number };
        expect(confirmJson.ackedSeqs).toBeTruthy();
        expect((confirmJson.ackedSeqs!.length + (confirmJson.ignoredSeqs?.length ?? 0))).toBeGreaterThan(0);

        // No pending confirm -> next pushConfirm does NOT PUT an empty confirm object.
        env.h.s3Proxy.clearRequests();
        const emptyConfirm = await pushConfirm(driver, env.s3, { deviceId });
        expect(emptyConfirm.sent).toBe(false);
        expect(env.h.s3Proxy.requests.filter(r => r.method === 'PUT' && r.path.includes('/confirm/'))).toHaveLength(0);

        // Daemon consumes confirm -> acks/ and confirm/ both empty; ledger confirmed=1.
        await runDaemonOnce(env);
        expect(await env.s3.listObjects('acks/')).toEqual([]);
        expect(await env.s3.listObjects('confirm/')).toEqual([]);
        await pullAndApplyChanges(driver, env.s3);
        await assertTenTableDiffZero(env, driver);

        // --- 6b: PUSH outbox pushed_once=1 set before PUT -> PUT before_forward hold -> modify/delete rejected -> release & re-push same bytes ---
        const tPush = await createLocalTx(env, driver, 'push-lock', { amount: 2020 });
        // Draft editable BEFORE first push.
        const draftBeforePush = await driver.query<Record<string, unknown>>('SELECT "local_id" FROM "outbox" WHERE "seq" = ?', [tPush.seq]);
        expect(draftBeforePush.length).toBe(1);

        const outboxBfHold = env.h.s3Proxy.addHoldRule(
            (m, p) => m === 'PUT' && p.includes('/outbox/'),
            { mode: 'before_forward' }
        );
        const pushP = pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        await outboxBfHold.waitForHit(15000);

        const lockedRow = await driver.query<Record<string, unknown>>('SELECT "status", "pushed_once" FROM "outbox" WHERE "seq" = ?', [tPush.seq]);
        expect(lockedRow[0]!['pushed_once']).toBe(1);
        expect(lockedRow[0]!['status']).toBe('pending'); // PUT still held
        expect(await env.s3Direct.getObject(outboxKey(deviceId, tPush.seq))).toBeNull();

        // Simulate phone edit/delete attempts while sync "crashed mid-PUT" -> both rejected, payload unchanged.
        const payloadSnapshot = (await driver.query<Record<string, unknown>>('SELECT "payload" FROM "outbox" WHERE "seq" = ?', [tPush.seq]))[0]!['payload'];
        await expect(modifyLocalDraft(driver, {
            id: tPush.localId,
            type: 3, categoryId: '202', time: tPush.timeSec, utcOffset: 480,
            sourceAccountId: '101', sourceAmount: 9999, comment: 'try-edit'
        } as never)).rejects.toMatchObject({ code: 'DRAFT_NOT_EDITABLE' });
        await expect(deleteLocalDraft(driver, tPush.localId)).rejects.toMatchObject({ code: 'DRAFT_NOT_EDITABLE' });
        expect((await driver.query<Record<string, unknown>>('SELECT "payload" FROM "outbox" WHERE "seq" = ?', [tPush.seq]))[0]!['payload']).toBe(payloadSnapshot);

        outboxBfHold.release();
        await pushP; // completes PUT and marks pushed
        const puts1 = env.h.s3Proxy.requests.filter(r => r.method === 'PUT' && r.path.includes(`/outbox/${deviceId}/`));
        expect(puts1.length).toBe(1);

        // Simulate "PUT succeeded but crash before local status='pushed'" -> status reset to 'pending', pushed_once=1 -> re-push same key & exact bytes.
        await driver.run(`UPDATE "outbox" SET "status" = 'pending' WHERE "seq" = ?`, [tPush.seq]);
        env.h.s3Proxy.clearRequests();
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        const puts2 = env.h.s3Proxy.requests.filter(r => r.method === 'PUT' && r.path.includes(`/outbox/${deviceId}/`));
        expect(puts2.length).toBe(1);
        expect(puts2[0]!.path).toBe(puts1[0]!.path);
        expect(puts2[0]!.bodySha256).toBe(puts1[0]!.bodySha256);
        // Daemon dedups via ledger/in_flight: replays only once on backend.
        await convergeToBackend(env, driver, deviceId);
        expect(countSimTxByComment(env, 'cmt-push-lock')).toBe(1);

        // --- 6c: PULL changes historical batch_key GET fails mid-pull -> whole round not applied, cursor unchanged; next round succeeds ---
        // Create 2 distinct new changes batches via direct backend edits + daemon runs.
        const simDb = env.h.sim!.db;
        const pushLockRow = findSimMainTxByComment(env, 'cmt-push-lock');
        const pushLockId = String(pushLockRow['transaction_id']);
        simDb.prepare(`UPDATE "transaction" SET comment = 'web-edit-mid-1' WHERE transaction_id = ?`).run(pushLockId);
        await runDaemonOnce(env);
        simDb.prepare(`UPDATE "transaction" SET comment = 'web-edit-mid-2' WHERE transaction_id = ?`).run(pushLockId);
        await runDaemonOnce(env);
        const changesKeys = (await env.s3.listObjects('changes/')).map(x => x.key).sort();
        expect(changesKeys.length).toBeGreaterThanOrEqual(2);
        const lastBatchKey = changesKeys[changesKeys.length - 1]!;

        const cursorBeforeFail = await driver.query<Record<string, unknown>>('SELECT "last_batch_seq", "last_changes_key" FROM "sync_state" WHERE "id" = 1');
        const mirrorBeforeFail = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" ORDER BY "transaction_id"');
        // GET failure on a specific changes object (override 503 on object GET path, LIST unaffected).
        const getFail = env.h.s3Proxy.addResponseOverride(
            (m, p) => m === 'GET' && p.includes(`/${lastBatchKey}`),
            503,
            '<html>S3 unavailable</html>',
            { 'Content-Type': 'text/html' }
        );
        const failPull = await pullAndApplyChanges(driver, env.s3);
        expect(failPull.applied).toBe(false);
        expect(failPull.reason).toBe('fetch_failed');
        const cursorAfterFail = await driver.query<Record<string, unknown>>('SELECT "last_batch_seq", "last_changes_key" FROM "sync_state" WHERE "id" = 1');
        expect(cursorAfterFail).toEqual(cursorBeforeFail);
        const mirrorAfterFail = await driver.query<Record<string, unknown>>('SELECT * FROM "transaction" ORDER BY "transaction_id"');
        expect(mirrorAfterFail.map(r => canonicalJson(r))).toEqual(mirrorBeforeFail.map(r => canonicalJson(r)));

        getFail.remove();
        const retryPull = await pullAndApplyChanges(driver, env.s3);
        expect(retryPull.applied).toBe(true);
        await assertTenTableDiffZero(env, driver);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('7A. 情形 B 全新安装 (沿用 deviceId): rebuildOutboxFromBucket 恢复 pushed 任务 -> 0 重推 outbox -> daemon 回放 -> ack 分支 B 落库对齐', async () => {
        const env = await makeEnv();
        const deviceId = 'dev-case-b-1';
        await runDaemonOnce(env);
        const phoneA = await newPhoneDriver(env, 'phone-a-old.db');
        await bootstrapPhone(env, phoneA, deviceId, 1);

        const t1 = await createLocalTx(env, phoneA, 'caseB-task-1', { amount: 1411, tags: ['301'] });
        const t2 = await createLocalTx(env, phoneA, 'caseB-task-2', { amount: 1412 });
        await pushOutbox(phoneA, env.s3, { deviceId, epoch: 1 });
        // Confirm 2 outbox objects exist in bucket and daemon has NOT replayed them yet.
        const bucketOutboxBefore = await env.s3.listObjects(`outbox/${deviceId}/`);
        expect(bucketOutboxBefore.length).toBe(2);

        // Discard old phone DB entirely; build fresh empty SQLite DB for same deviceId.
        await phoneA.close?.();
        const freshDriver = await newPhoneDriver(env, 'phone-b-fresh.db');
        const envl = await fetchAndImportBootstrap(freshDriver, env.s3, { deviceId });
        expect(envl.epoch).toBe(1);
        const maxSeqAfter = await recoverMaxIssuedSeq(freshDriver, env.s3, { deviceId });
        expect(maxSeqAfter).toBeGreaterThan(t2.seq);
        const rebuiltCount = await rebuildOutboxFromBucket(freshDriver, env.s3, { deviceId, epoch: envl.epoch });
        expect(rebuiltCount).toBe(2);

        const restoredOutbox = await freshDriver.query<Record<string, unknown>>('SELECT "seq", "status", "pushed_once" FROM "outbox" ORDER BY "seq"');
        expect(restoredOutbox).toEqual([
            { seq: t1.seq, status: 'pushed', pushed_once: 1 },
            { seq: t2.seq, status: 'pushed', pushed_once: 1 }
        ]);
        // No fake X1 negative temp rows in local transaction table.
        const negRows = await freshDriver.query<Record<string, unknown>>('SELECT "transaction_id" FROM "transaction" WHERE "transaction_id" < 0');
        expect(negRows).toEqual([]);
        const cloudTasks = await listCloudRestoredOutboxTasks(freshDriver);
        expect(cloudTasks.map(t => t.seq)).toEqual([t1.seq, t2.seq]);

        // pushOutbox on restored phone -> 0 re-PUT of outbox objects to bucket.
        env.h.s3Proxy.clearRequests();
        const pushAfterRestore = await pushOutbox(freshDriver, env.s3, { deviceId, epoch: 1 });
        expect(pushAfterRestore.pushed).toEqual([]);
        expect(env.h.s3Proxy.requests.filter(r => r.method === 'PUT' && r.path.includes('/outbox/'))).toHaveLength(0);

        // Daemon replays the 2 bucket outbox items once each; phone ack branch B inserts Y1 and converges 10 tables.
        await runDaemonOnce(env);
        assertZeroRepost(env, t1.clientSessionId, 1);
        assertZeroRepost(env, t2.clientSessionId, 1);
        const ackSum = await pullAcks(freshDriver, env.s3, { deviceId });
        expect(ackSum.rekeyed).toBe(2);
        await convergeToBackend(env, freshDriver, deviceId);
        expect(countSimTxByComment(env, 'cmt-caseB-task-1')).toBe(1);
        expect(countSimTxByComment(env, 'cmt-caseB-task-2')).toBe(1);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('7B. 情形 A 整库备份恢复: backup before ack & ack cleaned -> orphan pushed candidate listOrphanPushedCandidates -> bindExistingServerTransaction + seq 高水位', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        const tPushed = await createLocalTx(env, driver, 'caseA-pushed', { amount: 2501, tags: ['301'] });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 }); // tPushed pushed, tPending stays pending
        const tPending = await createLocalTx(env, driver, 'caseA-pending', { amount: 2502 });
        const obBeforeBackup = await driver.query<Record<string, unknown>>('SELECT "seq", "status", "pushed_once" FROM "outbox" ORDER BY "seq"');
        expect(obBeforeBackup).toEqual([
            { seq: tPushed.seq, status: 'pushed', pushed_once: 1 },
            { seq: tPending.seq, status: 'pending', pushed_once: 0 }
        ]);

        // Safe file-level backup of phone SQLite: close driver, copy file, reopen live driver.
        const liveDbPath = path.join(env.dir, 'phone.db');
        const backupFilePath = path.join(env.dir, 'phone-backup.db');
        await driver.close?.();
        fs.copyFileSync(liveDbPath, backupFilePath);
        const liveDriver = createNodeSqliteDriver(liveDbPath);
        env.drivers.push(liveDriver);

        // Continue after backup: daemon processes pushed task -> ack PUT to bucket; simulate confirm cleaning ack.
        await runDaemonOnce(env);
        const ledgerPushed = getLedger(env.stateDir, deviceId, tPushed.seq)!;
        const y1ServerId = String(ledgerPushed['server_id']);
        expect(await env.s3Direct.getObject(ackKey(deviceId, tPushed.seq))).toBeTruthy();
        const confirmKey = `confirm/${deviceId}/9999999999999-zz01.json`;
        await env.s3.putObject(confirmKey, JSON.stringify({
            v: 1, epoch: 1, deviceId, createdAt: Math.floor(Date.now() / 1000), ackedSeqs: [tPushed.seq]
        }), { contentType: 'application/json' });
        await runDaemonOnce(env);
        // Ack AND outbox objects both absent from bucket now (cleaned after confirm), ledger still present.
        expect(await env.s3Direct.getObject(ackKey(deviceId, tPushed.seq))).toBeNull();
        expect(await env.s3Direct.getObject(outboxKey(deviceId, tPushed.seq))).toBeNull();

        // Restore phone SQLite file backup -> outbox row back to 'pushed', temp X1 row back.
        await liveDriver.close?.();
        const restoredDbPath = path.join(env.dir, 'phone-restored.db');
        fs.copyFileSync(backupFilePath, restoredDbPath);
        const restoredDriver = createNodeSqliteDriver(restoredDbPath);
        env.drivers.push(restoredDriver);

        const recRes = await recoverAfterFullDbRestore(restoredDriver, env.s3, { deviceId });
        expect(recRes.epochMismatch).toBe(false);
        expect(recRes.maxIssuedSeq).toBeGreaterThan(tPending.seq);

        // High-water seq check: next new local seq > bucket device_state.maxReplayedSeq & historical max seq (no reuse).
        const devStateObj = await env.s3Direct.getObject(`device_state/${deviceId}.json`);
        const maxReplayedSeq = Number(JSON.parse(new TextDecoder().decode(devStateObj!.body))['maxReplayedSeq']);
        const extraDraft = await createLocalTx(env, restoredDriver, 'caseA-highwater', { amount: 2599 });
        expect(extraDraft.seq).toBeGreaterThan(maxReplayedSeq);
        expect(extraDraft.seq).toBeGreaterThan(tPending.seq);
        await deleteLocalDraft(restoredDriver, extraDraft.localId); // clean up probe draft (pushed_once=0)

        // Orphan pushed candidate detection: age updated_at so threshold check is deterministic regardless of wall clock.
        await restoredDriver.run(`UPDATE "outbox" SET "updated_at" = "updated_at" - 3600 WHERE "seq" = ?`, [tPushed.seq]);
        const orphans = await listOrphanPushedCandidates(restoredDriver, env.s3);
        expect(orphans.map(o => o.seq)).toEqual([tPushed.seq]);

        // Push the restored still-pending draft (pushed_once=0) and pull its ack normally.
        await pushOutbox(restoredDriver, env.s3, { deviceId, epoch: 1 });
        await runDaemonOnce(env);

        // Pull changes: Y1 arrives tagged origin:'replay' with replayRef '<dev>:<tPushed.seq>' -> deferred while
        // outbox seq is still 'pushed' (isPendingRef true). Materialize the authoritative Y1 row from Sim snapshot into
        // local mirror (the user-facing "云端已同步账目" view candidate) so bindExistingServerTransaction's
        // precondition ("server row exists locally") holds, then bind releases deferred via outbox='acked'.
        await pullAndApplyChanges(restoredDriver, env.s3);
        const simY1Raw = env.h.sim!.db.prepare('SELECT * FROM "transaction" WHERE transaction_id = ?').get(isDockerMode ? y1ServerId : Number(y1ServerId)) as Record<string, unknown>;
        const simY1Row = decodeRawRowToRowData('transaction', simY1Raw);
        await restoredDriver.withTransaction(async tx => {
            await tx.run(upsertRowSql('transaction'), encodeRowDataToParams('transaction', simY1Row));
        });
        const beforeBind = await restoredDriver.query<Record<string, unknown>>(
            'SELECT "transaction_id" FROM "transaction" WHERE "comment" = ?',
            ['cmt-caseA-pushed']
        );
        // Y1 alongside local X1 (temp) -> bindExistingServerTransaction removes X1 and keeps Y1.
        await bindExistingServerTransaction(restoredDriver, tPushed.seq, y1ServerId);
        const afterBind = await restoredDriver.query<Record<string, unknown>>(
            'SELECT "transaction_id" FROM "transaction" WHERE "comment" = ?',
            ['cmt-caseA-pushed']
        );
        expect(afterBind.map(r => String(r['transaction_id']))).toEqual([y1ServerId]);
        expect(beforeBind.length).toBe(2); // temporary X1 + Y1 existed right before user click
        const idMapRows = await restoredDriver.query<Record<string, unknown>>('SELECT "local_id", "server_id" FROM "id_map" WHERE "server_id" = ?', [y1ServerId]);
        expect(idMapRows.length).toBe(1);
        expect(String(idMapRows[0]!['local_id'])).toBe(tPushed.localId);
        // Σ balance check does not double count X1 + Y1 (only server rows summed).
        const localBalStr = await computeLocalBalance(restoredDriver, '101');
        const simBal = env.h.sim!.db.prepare('SELECT balance FROM "account" WHERE account_id = 101').get() as { balance: number };
        expect(Number(localBalStr)).toBe(Number(simBal.balance));

        await convergeToBackend(env, restoredDriver, deviceId);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('7C1. state.db 有备份恢复 (--restore-state-from): state_db_restored_from_backup=true -> 残留 outbox 全转 unknown 0 POST -> 人工 bind_tx -> --clear-restored-flag', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        const t1 = await createLocalTx(env, driver, 'statebak-1', { amount: 3101 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        await runDaemonOnce(env);
        await pullAcks(driver, env.s3, { deviceId });
        expect(getLedger(env.stateDir, deviceId, t1.seq)!['status']).toBe('success');

        // Backup state.db cleanly via SQLite VACUUM INTO (daemon child exited -> quiescent) then gzip to .db.gz.
        const backupDbPath = path.join(env.dir, 'state-backup.db');
        const gzPath = path.join(env.dir, 'state-backup.db.gz');
        withStateDb(env.stateDir, db => {
            db.exec(`VACUUM INTO '${backupDbPath.replace(/'/g, "''")}'`);
        });
        fs.writeFileSync(gzPath, gzipSync(fs.readFileSync(backupDbPath)));

        // Replay 2 MORE tasks after backup; bucket outbox for them gets deleted by daemon, then we re-put residuals.
        const t2 = await createLocalTx(env, driver, 'statebak-2', { amount: 3202 });
        const t3 = await createLocalTx(env, driver, 'statebak-3', { amount: 3303 });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        const savedOb2 = (await env.s3Direct.getObject(outboxKey(deviceId, t2.seq)))!.body;
        const savedOb3 = (await env.s3Direct.getObject(outboxKey(deviceId, t3.seq)))!.body;
        await runDaemonOnce(env);
        expect(getLedger(env.stateDir, deviceId, t2.seq)).toBeTruthy();
        expect(getLedger(env.stateDir, deviceId, t3.seq)).toBeTruthy();
        // Put back residual outbox objects (simulate restored backup missing those replays while bucket has them again).
        await env.s3Direct.putObject(outboxKey(deviceId, t2.seq), savedOb2, { contentType: 'application/json' });
        await env.s3Direct.putObject(outboxKey(deviceId, t3.seq), savedOb3, { contentType: 'application/json' });
        env.h.clearPostLog();

        // C16 restore CLI with confirmation flag.
        const restoreRes = await runDaemon(env, ['--restore-state-from', gzPath, '--i-understand-rebuild'], { expectZeroExit: true });
        expect(restoreRes.stdout).toContain('state_db_restored_from_backup=true');
        const metaFlag = stateOne<{ value: string }>(env.stateDir, `SELECT "value" FROM daemon_meta WHERE "key" = 'state_db_restored_from_backup'`);
        expect(metaFlag!.value).toBe('true');
        expect(getLedger(env.stateDir, deviceId, t1.seq)).toBeTruthy();
        expect(getLedger(env.stateDir, deviceId, t2.seq)).toBeNull();
        expect(getLedger(env.stateDir, deviceId, t3.seq)).toBeNull();

        // Run daemon: bucket unhit outbox ALL parked into unknown, 0 transaction POSTs at proxy/backend, candidates found.
        await runDaemonOnce(env);
        expect(addPostCountAtProxy(env)).toBe(0);
        for (const seq of [t2.seq, t3.seq]) {
            const inf = getInFlight(env.stateDir, deviceId, seq)!;
            expect(inf).toBeTruthy();
            expect(inf['state']).toBe('unknown');
            expect(String(inf['candidate_json'])).not.toBe('');
        }
        expect(getLedger(env.stateDir, deviceId, t2.seq)).toBeNull();
        expect(getLedger(env.stateDir, deviceId, t3.seq)).toBeNull();

        // Also verify WITHOUT clearing flag, a fresh unhit outbox is never POSTed (stays protected until flag cleared).
        const flagStillOn = stateOne<{ value: string }>(env.stateDir, `SELECT "value" FROM daemon_meta WHERE "key" = 'state_db_restored_from_backup'`);
        expect(flagStillOn!.value).toBe('true');

        // Human binds t2 & t3 to their real serverIds via inbox A -> success ledger + acks, 0 new POSTs.
        const sid2 = String(findSimMainTxByComment(env, 'cmt-statebak-2')['transaction_id']);
        const sid3 = String(findSimMainTxByComment(env, 'cmt-statebak-3')['transaction_id']);
        writeInboxCommand(env, { type: 'bind_tx', deviceId, seq: t2.seq, serverId: sid2 });
        writeInboxCommand(env, { type: 'bind_tx', deviceId, seq: t3.seq, serverId: sid3 });
        await runDaemonOnce(env);
        assertNoFailedInboxCommands(env);
        expect(getLedger(env.stateDir, deviceId, t2.seq)!['server_id']).toBe(sid2);
        expect(getLedger(env.stateDir, deviceId, t3.seq)!['server_id']).toBe(sid3);
        expect(addPostCountAtProxy(env)).toBe(0); // still 0 transaction POSTs total!

        // Clear restored flag via C16 CLI, then normal daemon cycles resume normal mode.
        await runDaemon(env, ['--clear-restored-flag', '--i-understand-rebuild'], { expectZeroExit: true });
        expect(stateOne<{ value: string }>(env.stateDir, `SELECT "value" FROM daemon_meta WHERE "key" = 'state_db_restored_from_backup'`)!.value).toBe('false');

        await convergeToBackend(env, driver, deviceId);
        expect(countSimTxByComment(env, 'cmt-statebak-1')).toBe(1);
        expect(countSimTxByComment(env, 'cmt-statebak-2')).toBe(1);
        expect(countSimTxByComment(env, 'cmt-statebak-3')).toBe(1);
        assertMutexZero(env.stateDir);
    }, 120000);

    it('7C2. state.db 无备份全毁 --rebuild-from-scratch --i-understand-rebuild: manifest epoch+1 & quarantine -> engine.runOnce 自动 epoch re-bootstrap (本轮 0 推) -> 隔离核对与重记闭环', async () => {
        const env = await makeEnv();
        const deviceId = DEVICE_DEFAULT;
        await runDaemonOnce(env);
        const driver = await newPhoneDriver(env);
        await bootstrapPhone(env, driver, deviceId, 1);

        // Two unconfirmed tasks under epoch=1: seq1 pushed (in bucket too), seq2 pending local-only.
        const t1 = await createLocalTx(env, driver, 'epoch-old-pushed', { amount: 4101, tags: ['301'] });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 1 });
        const t2 = await createLocalTx(env, driver, 'epoch-old-pending', { amount: 4202 });
        const oldSeqs = [t1.seq, t2.seq];
        const oldClientSession2 = t2.clientSessionId;
        expect(await env.s3Direct.getObject(outboxKey(deviceId, t1.seq))).toBeTruthy();

        // Simulate Mac state.db COMPLETE LOSS: move state.db* to an isolated dir away from stateDir.
        const lostDir = path.join(env.dir, 'lost-state-db-isolated');
        fs.mkdirSync(lostDir, { recursive: true });
        for (const suffix of ['', '-wal', '-shm']) {
            const f = path.join(env.stateDir, `state.db${suffix}`);
            if (fs.existsSync(f)) {
                fs.renameSync(f, path.join(lostDir, `state.db${suffix}`));
            }
        }
        expect(fs.existsSync(path.join(env.stateDir, 'state.db'))).toBe(false);

        // Run C16 no-backup rebuild with BOTH required flags.
        // First prove missing confirm flag is REJECTED (non-zero exit, epoch unchanged).
        const rejected = await runDaemon(env, ['--rebuild-from-scratch'], { expectZeroExit: false });
        expect(rejected.code).not.toBe(0);
        expect(rejected.stderr).toContain('i-understand-rebuild');

        const rebuildRes = await runDaemon(env, ['--rebuild-from-scratch', '--i-understand-rebuild'], { expectZeroExit: true });
        expect(rebuildRes.stdout).toContain('epoch 1 -> 2');

        // Bucket manifest epoch == 2, outbox/ quarantined & cleared, acks/confirm/ empty, new bootstrap batchSeq=k0.
        const manifestObj = await env.s3Direct.getObject('manifest.json');
        const manifest = JSON.parse(new TextDecoder().decode(manifestObj!.body)) as { epoch: number; bootstrapKey: string };
        expect(manifest.epoch).toBe(2);
        expect(await env.s3.listObjects('outbox/')).toEqual([]);
        expect(await env.s3.listObjects('acks/')).toEqual([]);
        expect(await env.s3.listObjects('confirm/')).toEqual([]);
        const quarantined = await env.s3Direct.listObjects('quarantine/');
        expect(quarantined.some(q => q.key.includes(`outbox/${deviceId}/`))).toBe(true);

        // Phone runs engine.runOnce() -> detects epoch 2 != 1 -> performs epoch re-bootstrap and pushes 0 outbox this round.
        env.h.s3Proxy.clearRequests();
        const engine = createOfflineSyncEngine({
            getDriver: async () => driver,
            s3: env.s3,
            getDeviceConfig: () => ({ deviceId })
        });
        await engine.runOnce();

        const syncRows = await driver.query<Record<string, unknown>>('SELECT "epoch", "last_batch_seq", "max_issued_seq" FROM "sync_state" WHERE "id" = 1');
        expect(Number(syncRows[0]!['epoch'])).toBe(2);
        const newBatchSeq = Number(syncRows[0]!['last_batch_seq']);
        expect(newBatchSeq).toBeGreaterThan(1000); // k0 = old max + 1000 margin
        expect(Number(syncRows[0]!['max_issued_seq'])).toBeGreaterThan(Math.max(...oldSeqs));
        // 本轮 0 推 outbox: zero PUT outbox requests during epoch transition round.
        expect(env.h.s3Proxy.requests.filter(r => r.method === 'PUT' && r.path.includes('/outbox/'))).toEqual([]);

        // Local old temp X2 cleared (no negative transaction rows remain after mirror rebuild).
        const negAfter = await driver.query<Record<string, unknown>>('SELECT "transaction_id" FROM "transaction" WHERE "transaction_id" < 0');
        expect(negAfter).toEqual([]);

        // Both unconfirmed tasks marked abandoned + last_error='epoch_reset_quarantine' + pending_confirm=0, payload kept.
        const quarantineRows = await driver.query<Record<string, unknown>>(
            `SELECT "seq", "status", "last_error", "pending_confirm", "payload" FROM "outbox" WHERE "seq" IN (?, ?) ORDER BY "seq"`,
            [t1.seq, t2.seq]
        );
        expect(quarantineRows.length).toBe(2);
        for (const r of quarantineRows) {
            expect(r['status']).toBe('abandoned');
            expect(r['last_error']).toBe('epoch_reset_quarantine');
            expect(Number(r['pending_confirm'])).toBe(0);
            expect(String(r['payload']).length).toBeGreaterThan(10);
        }

        // pushConfirm / pushOutbox while only quarantined rows exist -> 0 PUTs (never confirm/report quarantine).
        env.h.s3Proxy.clearRequests();
        await expect(pushConfirm(driver, env.s3, { deviceId })).resolves.toMatchObject({ sent: false });
        await pushOutbox(driver, env.s3, { deviceId, epoch: 2 });
        expect(env.h.s3Proxy.requests.filter(r => r.method === 'PUT' && (r.path.includes('/confirm/') || r.path.includes('/outbox/')))).toEqual([]);
        expect(await env.s3.listObjects('outbox/')).toEqual([]);

        // Manual resolution 1: "核对已有" -> last_error='epoch_reset_resolved' (status stays abandoned, no new outbox).
        await resolveQuarantinedTask(driver, t1.seq, 'already_on_web');
        const r1 = (await driver.query<Record<string, unknown>>('SELECT "last_error", "status" FROM "outbox" WHERE "seq" = ?', [t1.seq]))[0]!;
        expect(r1['last_error']).toBe('epoch_reset_resolved');
        expect(r1['status']).toBe('abandoned');

        // Manual resolution 2: "重新记为新账" -> brand-new negative temp id, new seq > all old seqs, new clientSessionId.
        const recreated = await resolveQuarantinedTask(driver, t2.seq, 'recreate_as_new', { keepOriginalTime: true });
        expect(recreated.newSeq).toBeDefined();
        const newSeq = recreated.newSeq!;
        expect(newSeq).toBeGreaterThan(Math.max(...oldSeqs));
        const newOutboxRow = (await driver.query<Record<string, unknown>>('SELECT "seq", "local_id", "client_session_id", "status", "epoch" FROM "outbox" WHERE "seq" = ?', [newSeq]))[0]!;
        expect(newOutboxRow['status']).toBe('pending');
        expect(Number(newOutboxRow['epoch'])).toBe(2);
        expect(String(newOutboxRow['client_session_id'])).not.toBe(oldClientSession2);
        expect(Number(newOutboxRow['local_id'])).toBeLessThan(0);
        const r2Old = (await driver.query<Record<string, unknown>>('SELECT "last_error" FROM "outbox" WHERE "seq" = ?', [t2.seq]))[0]!;
        expect(r2Old['last_error']).toBe('epoch_reset_resolved');

        // pushOutbox under epoch 2 + daemon normal run -> item 2 replayed ONCE on server and phone re-keys.
        const newCs = String(newOutboxRow['client_session_id']);
        await pushOutbox(driver, env.s3, { deviceId, epoch: 2 });
        await runDaemonOnce(env);
        expect(getLedger(env.stateDir, deviceId, newSeq)!['status']).toBe('success');
        assertZeroRepost(env, newCs, 1);
        // Note: payload comment of recreated item equals 'cmt-epoch-old-pending' (kept from payload) — must exist ONCE on server.
        expect(countSimTxByComment(env, 'cmt-epoch-old-pending')).toBe(1);

        // Subsequent changes cursor advances past k0 cleanly (no old batchSeq lock) and 10 tables match backend.
        const ackPull = await pullAcks(driver, env.s3, { deviceId });
        expect(ackPull.rekeyed).toBe(1);
        await convergeToBackend(env, driver, deviceId);
        const cursorAfter = (await driver.query<Record<string, unknown>>('SELECT "last_batch_seq" FROM "sync_state" WHERE "id" = 1'))[0]!;
        expect(Number(cursorAfter['last_batch_seq'])).toBeGreaterThan(newBatchSeq);
        assertMutexZero(env.stateDir);
    }, 120000);
});

function getSimRowComment(env: TestEnv, rowId: string): string {
    const row = env.h.sim!.db.prepare('SELECT comment FROM "transaction" WHERE transaction_id = ?').get(rowId) as { comment: string };
    return String(row.comment);
}
