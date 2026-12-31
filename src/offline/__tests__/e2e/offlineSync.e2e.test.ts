/**
 * Cross-end E2E suite for Android offline sync (task Z02).
 *
 * Runs real `sync-daemon` + `fake-s3` Go binaries against `localBackendSim` (real SQLite file +
 * HTTP API with upstream error codes / same-second slot semantics) and real phone-side
 * `node:sqlite` mirror databases using A06/A08/A09 local writes and A15/A17–A21 sync modules.
 *
 * Gated by `EBK_E2E=1` (default unit-test runs skip the whole suite without building or spawning).
 * All temp binaries, DBs, state dirs and configs live under one `fs.mkdtempSync(.../ebk-e2e-*)`
 * directory removed in `afterAll`; every child process and SQLite driver is closed/reaped there.
 */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
    assertLoopbackNonProdUrl,
    createDockerHarness,
    createSimHarness,
    startFakeS3
} from './backendHarness.ts';
import type { BackendHarness, FakeS3Process } from './backendHarness.ts';
import type { LocalBackendSim } from './localBackendSim.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { MIRROR_TABLE_NAMES, getTableSpec } from '../../db/columns.ts';
import type { MirrorTableName } from '../../db/columns.ts';
import {
    decodeRawRowToRowData,
    quoteIdentifier,
    selectAllRowsSql
} from '../../db/codec.ts';
import type { SqliteDriver, SqlValue } from '../../db/driver.ts';
import { createLocalTransaction } from '../../outbox/create.ts';
import { DRAFT_NOT_EDITABLE, deleteLocalDraft, modifyLocalDraft } from '../../outbox/draftEdit.ts';
import { abandonFailedOutboxItem, retryFailedOutboxItem } from '../../outbox/retryAbandon.ts';
import { fetchAndImportBootstrap } from '../../sync/bootstrap.ts';
import { pushOutbox } from '../../sync/pushOutbox.ts';
import { pullAcks } from '../../sync/pullAcks.ts';
import { pushConfirm } from '../../sync/pushConfirm.ts';
import { pullAndApplyChanges } from '../../sync/applyChanges.ts';
import type { S3Client } from '../../sync/s3Types.ts';
import { isPendingRef } from '../../sync/replayRef.ts';
import { setMacViewSession } from '../../sync/macSession.ts';
import { computeLocalBalance, computeRowDelta } from '../../repo/balance.ts';
import { createMacPictureAvailability, createServerPictureUrlFetcher } from '../../repo/onlinePictures.ts';
import { getTransactionVODetail, queryTransactionsPage } from '../../repo/transactionQuery.ts';
import { createPictureResolver } from '../../pictures/urlResolver.ts';
import { createDraftPicturePool } from '../../adapter/draftPicturePool.ts';
import { createWriteRoutes } from '../../adapter/writeRoutes.ts';
import { createMemoryPlatform } from '../../platform/memory.ts';
import type { MemoryPlatform } from '../../platform/memory.ts';
import {
    ackKey,
    canonicalJson,
    changesKey,
    parseChangesKey,
    relOutboxKey,
    sha256HexSync,
    validateDeviceId
} from '../../protocol/codec.ts';
import type {
    AckEnvelope,
    ChangeEnvelope,
    ChangeRow,
    OutboxEnvelope,
    RowData
} from '../../protocol/types.ts';
import type { TransactionCreateRequest, TransactionModifyRequest } from '../../../models/transaction.ts';

const TYPE_INCOME = 2;
const TYPE_EXPENSE = 3;
const TYPE_TRANSFER = 4;

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const SYNC_DAEMON_DIR = path.join(REPO_ROOT, 'sync-daemon');

function must<T>(value: T | undefined | null, label: string): T {
    if (value === undefined || value === null) {
        throw new Error(`Expected defined value for ${label}`);
    }
    return value;
}

interface TableQueryRunner {
    query<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

interface SimDbBackend {
    db: DatabaseSync;
    prepare(sql: string): { all(...p: unknown[]): unknown[] };
}

function simRunner(simDb: SimDbBackend['db']): TableQueryRunner {
    return {
        async query<T>(sql: string, params?: SqlValue[]): Promise<T[]> {
            const stmt = simDb.prepare(sql);
            const allFn = stmt.all.bind(stmt) as (...p: unknown[]) => unknown[];
            const rows = allFn(...(params ?? [])) as Array<Record<string, unknown>>;
            return rows as unknown as T[];
        }
    };
}

async function readCanonicalTable(
    q: TableQueryRunner,
    table: MirrorTableName
): Promise<Map<string, RowData>> {
    const spec = getTableSpec(table);
    const raw = await q.query(selectAllRowsSql(table));
    const map = new Map<string, RowData>();
    for (const r of raw) {
        const row = decodeRawRowToRowData(table, r as Record<string, unknown>);
        map.set(String(row[spec.pkCol]), row);
    }
    return map;
}

function valuesEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    return JSON.stringify(a) === JSON.stringify(b);
}

interface MirrorDiffResult {
    perTable: Record<string, number>;
    totalDiff: number;
    samples: string[];
}

async function diffMirrorTables(phoneDriver: SqliteDriver, simDb: DatabaseSync): Promise<MirrorDiffResult> {
    const serverQ = simRunner(simDb);
    const perTable: Record<string, number> = {};
    const samples: string[] = [];
    let totalDiff = 0;

    for (const table of MIRROR_TABLE_NAMES) {
        const spec = getTableSpec(table);
        const localMap = await readCanonicalTable(phoneDriver, table);
        const serverMap = await readCanonicalTable(serverQ, table);
        let diff = 0;

        for (const [pk, lRow] of localMap) {
            const rRow = serverMap.get(pk);
            if (!rRow) {
                diff++;
                if (samples.length < 8) samples.push(`${table} PK=${pk} exists only locally`);
                continue;
            }
            for (const col of spec.columns) {
                if (!valuesEqual(lRow[col.name], rRow[col.name])) {
                    diff++;
                    if (samples.length < 8) {
                        samples.push(
                            `${table} PK=${pk} col=${col.name} local=${JSON.stringify(lRow[col.name])} server=${JSON.stringify(rRow[col.name])}`
                        );
                    }
                    break;
                }
            }
        }
        for (const pk of serverMap.keys()) {
            if (!localMap.has(pk)) {
                diff++;
                if (samples.length < 8) samples.push(`${table} PK=${pk} missing on phone`);
            }
        }
        perTable[table] = diff;
        totalDiff += diff;
    }
    return { perTable, totalDiff, samples };
}

interface Phone {
    deviceId: string;
    driver: SqliteDriver;
    dbPath: string;
    s3: S3Client;
    platform: MemoryPlatform;
}

function baseCreateInput(
    ids: { cnyAccountId: string; usdAccountId: string; expenseCategoryId: string; incomeCategoryId: string; transferCategoryId: string },
    overrides: Partial<TransactionCreateRequest> & { time: number }
): TransactionCreateRequest {
    return {
        type: TYPE_EXPENSE,
        categoryId: ids.expenseCategoryId,
        utcOffset: 480,
        sourceAccountId: ids.cnyAccountId,
        destinationAccountId: '0',
        sourceAmount: 1000,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: [],
        comment: '',
        notes: '',
        clientSessionId: `cs-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
        ...overrides,
        // Official Nov-21 image predates long-text transaction_notes API support.
        ...(isDockerMode ? { notes: '' } : {}),
        time: overrides.time
    } as TransactionCreateRequest;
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

function httpPostJsonFresh(
    rawUrl: string,
    extraHeaders: Record<string, string>,
    bodyText: string
): Promise<{ status: number; json: Record<string, unknown> }> {
    const u = new URL(rawUrl);
    const payload = Buffer.from(bodyText, 'utf8');
    return new Promise((resolve, reject) => {
        const req = http.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port,
            method: 'POST',
            path: u.pathname + u.search,
            agent: false,
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': payload.length,
                'Connection': 'close',
                'X-Timezone-Offset': '480',
                ...extraHeaders
            }
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                try {
                    resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> });
                } catch {
                    reject(new Error(`non-JSON response HTTP ${String(res.statusCode)}: ${text.slice(0, 200)}`));
                }
            });
        });
        req.on('error', reject);
        req.end(payload);
    });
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
    const snapPath = path.join(os.tmpdir(), `ebk-dockersim-${process.pid}-${Math.floor(Math.random() * 1e9)}.db`);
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
        clearDuplicateMemory(): void { /* cleared by container restart in Docker reset */ },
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

describe.skipIf(process.env['EBK_E2E'] !== '1')('Offline Sync E2E', () => {
    let tmpRoot = '';
    let daemonBin = '';
    let fakeS3Bin = '';
    let fakeS3: FakeS3Process;
    let harness: BackendHarness;
    let seedSnapshotRows: Record<string, Array<Record<string, unknown>>> = {};
    const liveDrivers = new Set<SqliteDriver>();
    const liveChildren = new Set<ChildProcess>();
    let currentConfigPath = '';
    let currentStateDir = '';
    let dockerEnv: DockerSimEnv | null = null;
    let scenarioCounter = 0;
    let phoneCounter = 0;

    function goBinary(): string {
        return fs.existsSync('/opt/homebrew/bin/go') ? '/opt/homebrew/bin/go' : 'go';
    }

    function cleanDaemonEnv(): NodeJS.ProcessEnv {
        return {
            PATH: process.env['PATH'] ?? '/usr/bin:/bin',
            HOME: path.join(tmpRoot, 'fake-home'),
            TMPDIR: tmpRoot
        };
    }

    async function runDaemonOnce(extraArgs: string[] = []): Promise<{ stdout: string; stderr: string; report: Record<string, unknown> | null }> {
        if (!currentConfigPath) throw new Error('runDaemonOnce called before resetScenario configured daemon');
        assertLoopbackNonProdUrl(harness.apiProxyUrl, 'daemon api proxy');
        assertLoopbackNonProdUrl(harness.s3ProxyUrl, 'daemon s3 proxy');
        const args = ['--config', currentConfigPath, ...(extraArgs.length > 0 ? extraArgs : ['--once'])];
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
            const child = spawn(daemonBin, args, {
                cwd: REPO_ROOT,
                env: cleanDaemonEnv(),
                stdio: ['ignore', 'pipe', 'pipe']
            });
            liveChildren.add(child);
            let stdout = '';
            let stderr = '';
            const timer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }, 60000);
            child.stdout?.on('data', (c: Buffer | string) => { stdout += c.toString(); });
            child.stderr?.on('data', (c: Buffer | string) => { stderr += c.toString(); });
            child.once('error', err => {
                clearTimeout(timer);
                liveChildren.delete(child);
                reject(err);
            });
            child.once('close', (code) => {
                clearTimeout(timer);
                liveChildren.delete(child);
                resolve({ code: code ?? -1, stdout, stderr });
            });
        });
        if (result.code !== 0) {
            throw new Error(`daemon ${args.join(' ')} exited ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
        }
        let report: Record<string, unknown> | null = null;
        const matches = [...result.stderr.matchAll(/report: (\{.*\})/g)];
        const last = matches[matches.length - 1];
        if (last && last[1]) {
            try { report = JSON.parse(last[1]) as Record<string, unknown>; } catch { /* optional */ }
        }
        return { ...result, report };
    }

    function readStateDbRows<T = Record<string, unknown>>(sql: string, params: Array<string | number> = []): T[] {
        const dbPath = path.join(currentStateDir, 'state.db');
        const db = new DatabaseSync(dbPath);
        try {
            return db.prepare(sql).all(...params) as unknown as T[];
        } finally {
            db.close();
        }
    }

    function writeDaemonConfig(stateDir: string): string {
        fs.mkdirSync(stateDir, { recursive: true });
        const cfg = {
            rootPrefix: harness.s3ClientConfig().rootPrefix,
            endpoint: harness.s3ProxyUrl,
            region: harness.s3ClientConfig().region,
            bucket: harness.s3ClientConfig().bucket,
            usePathStyle: true,
            accessKey: 'test-ak',
            secretKey: 'test-sk',
            apiToken: harness.apiToken,
            ezapiBaseURL: harness.apiProxyUrl,
            prodDBPath: harness.snapshotDbPath,
            stateDir,
            statusListen: '',
            cronIntervalSec: 300,
            httpTimeoutSec: 20
        };
        assertLoopbackNonProdUrl(cfg.endpoint, 'daemon config endpoint');
        assertLoopbackNonProdUrl(cfg.ezapiBaseURL, 'daemon config ezapiBaseURL');
        const yaml = Object.entries(cfg)
            .map(([k, v]) => `${k}: ${typeof v === 'string' ? JSON.stringify(v) : String(v)}`)
            .join('\n') + '\n';
        const configPath = path.join(tmpRoot, `daemon-${path.basename(stateDir)}.yaml`);
        fs.writeFileSync(configPath, yaml, { mode: 0o600 });
        return configPath;
    }

    async function closeAllLiveDrivers(): Promise<void> {
        const all = Array.from(liveDrivers);
        liveDrivers.clear();
        for (const d of all) {
            try { await d.close?.(); } catch { /* ignore */ }
        }
    }

    /** Full isolation between scenarios/sub-phases: closes old drivers, resets Sim DB to pristine seed, clears bucket & proxies, fresh stateDir. */
    async function resetScenario(slug: string): Promise<void> {
        await closeAllLiveDrivers();
        harness.apiProxy.clearRules();
        harness.s3Proxy.clearRules();
        harness.clearPostLog();
        harness.apiProxy.clearRequests();
        harness.s3Proxy.clearRequests();

        if (isDockerMode) {
            await resetDockerScenarioDb(dockerEnv as DockerSimEnv);
            await fakeS3.clearBucket();
            scenarioCounter++;
            currentStateDir = path.join(tmpRoot, `state-${scenarioCounter}-${slug}`);
            currentConfigPath = writeDaemonConfig(currentStateDir);
            return;
        }

        const sim = must(harness.sim, 'harness.sim');
        sim.clearDuplicateMemory();
        sim.clearRequestsLog();
        sim.db.exec('BEGIN IMMEDIATE');
        try {
            for (const t of MIRROR_TABLE_NAMES) {
                sim.db.exec(`DELETE FROM ${quoteIdentifier(t)}`);
            }
            for (const t of MIRROR_TABLE_NAMES) {
                for (const rawRow of seedSnapshotRows[t] ?? []) {
                    const cols = Object.keys(rawRow);
                    const sql = `INSERT INTO ${quoteIdentifier(t)} (${cols.map(quoteIdentifier).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
                    sim.db.prepare(sql).run(...(cols.map(c => rawRow[c]) as never[]));
                }
            }
            sim.db.exec('COMMIT');
        } catch (err) {
            sim.db.exec('ROLLBACK');
            throw err;
        }
        for (const f of fs.readdirSync(sim.storageDir)) {
            fs.rmSync(path.join(sim.storageDir, f), { force: true });
        }

        await fakeS3.clearBucket();
        scenarioCounter++;
        currentStateDir = path.join(tmpRoot, `state-${scenarioCounter}-${slug}`);
        currentConfigPath = writeDaemonConfig(currentStateDir);
    }

    async function createPhone(name: string, doBootstrap = true): Promise<Phone> {
        const deviceId = `dev_${name}_${++phoneCounter}`.replace(/[^A-Za-z0-9_-]/g, '_');
        if (!validateDeviceId(deviceId) || deviceId.includes(':')) {
            throw new Error(`Invalid generated deviceId: ${deviceId}`);
        }
        const dbPath = path.join(tmpRoot, `phone-${deviceId}-${Date.now()}.db`);
        const driver = await createTestDriverWithSchema(dbPath);
        liveDrivers.add(driver);
        const s3 = harness.s3Client();
        const platform = createMemoryPlatform({
            createSqliteDriver: async () => driver
        });
        const phone: Phone = { deviceId, driver, dbPath, s3, platform };
        if (doBootstrap) {
            await bootstrapPhone(phone);
        }
        return phone;
    }

    async function bootstrapPhone(phone: Phone): Promise<void> {
        const env = await fetchAndImportBootstrap(phone.driver, phone.s3, { deviceId: phone.deviceId });
        const rows = await phone.driver.query<{ last_batch_seq: number | string; last_changes_key: string | null; epoch: number | string }>(
            'SELECT "last_batch_seq", "last_changes_key", "epoch" FROM "sync_state" WHERE "id" = 1'
        );
        expect(Number(must(rows[0], 'sync_state').last_batch_seq)).toBe(env.batchSeq);
        expect(rows[0]?.last_changes_key ?? '').toBe(env.lastChangesKey);
        expect(Number(rows[0]?.epoch)).toBe(env.epoch);
    }

    function epochOf(phone: Phone): Promise<number> {
        return phone.driver.query<{ epoch: number | string }>('SELECT "epoch" FROM "sync_state" WHERE "id" = 1')
            .then(rows => Number(must(rows[0], 'sync_state epoch').epoch));
    }

    async function pushPhone(phone: Phone): Promise<void> {
        const epoch = await epochOf(phone);
        await pushOutbox(phone.driver, phone.s3, {
            deviceId: phone.deviceId,
            epoch,
            fileStore: phone.platform.fileStore
        });
    }

    /** Drive daemon + phone through ack/re-key/confirm/changes until bucket outbox/confirm/acks are all empty and phone mirror == server. */
    async function convergeWithDaemon(phone: Phone, label: string, verifyBucketClean = true): Promise<MirrorDiffResult> {
        await pushPhone(phone);
        await runDaemonOnce();
        await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
        await pushConfirm(phone.driver, phone.s3, { deviceId: phone.deviceId });
        await pullAndApplyChanges(phone.driver, phone.s3);
        await runDaemonOnce();
        await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
        await pushConfirm(phone.driver, phone.s3, { deviceId: phone.deviceId });
        await pullAndApplyChanges(phone.driver, phone.s3);

        if (verifyBucketClean) {
            await assertBucketSyncPrefixesEmpty();
        }
        return assertFullConvergence(phone, label);
    }

    async function assertBucketSyncPrefixesEmpty(): Promise<void> {
        const s3 = harness.s3Client();
        const outbox = await s3.listObjects('outbox/');
        const confirm = await s3.listObjects('confirm/');
        const acks = await s3.listObjects('acks/');
        expect({ outbox: outbox.length, confirm: confirm.length, acks: acks.length })
            .toEqual({ outbox: 0, confirm: 0, acks: 0 });
    }

    async function assertFullConvergence(phone: Phone, label: string): Promise<MirrorDiffResult> {
        const sim = must(harness.sim, 'sim');
        const diff = await diffMirrorTables(phone.driver, sim.db);
        console.log(`[Z02 diff] ${label}: total=${diff.totalDiff} perTable=${JSON.stringify(diff.perTable)}`);
        if (diff.totalDiff !== 0) {
            console.error(`[Z02 diff details] ${diff.samples.join(' | ')}`);
        }
        expect(diff.samples, diff.samples.join('\n')).toEqual([]);
        expect(diff.totalDiff).toBe(0);
        for (const t of MIRROR_TABLE_NAMES) {
            expect(diff.perTable[t], `table ${t} diff`).toBe(0);
        }

        // User whitelist check: never expose password/salt columns.
        const userRows = await phone.driver.query<Record<string, unknown>>('SELECT * FROM "user"');
        for (const u of userRows) {
            expect('password' in u).toBe(false);
            expect('salt' in u).toBe(false);
        }

        // computeLocalBalance per account == server account.balance (no initial drift fixture).
        const balances = await assertBalancesMatchServer(phone);
        console.log(`[Z02 balance] ${label}: ${JSON.stringify(balances)}`);

        const negTx = await phone.driver.query<{ c: number }>('SELECT COUNT(*) AS "c" FROM "transaction" WHERE "transaction_id" < 0');
        const negTag = await phone.driver.query<{ c: number }>('SELECT COUNT(*) AS "c" FROM "transaction_tag_index" WHERE "tag_index_id" < 0');
        expect(Number(must(negTx[0], 'negTx').c)).toBe(0);
        expect(Number(must(negTag[0], 'negTag').c)).toBe(0);
        return diff;
    }

    async function assertBalancesMatchServer(phone: Phone): Promise<Record<string, string>> {
        const sim = must(harness.sim, 'sim');
        const serverQ = simRunner(sim.db);
        const accts = await phone.driver.query<{ account_id: string | number; balance: string | number }>(
            'SELECT CAST("account_id" AS TEXT) AS "account_id", "balance" FROM "account" WHERE "deleted" = 0 ORDER BY "account_id" ASC'
        );
        const out: Record<string, string> = {};
        for (const a of accts) {
            const acctId = String(a.account_id);
            const localSum = await computeLocalBalance(phone.driver, acctId);
            const serverSumFromTx = await computeLocalBalance(serverQ, acctId);
            const serverAcct = must(
                (await sim.db.prepare('SELECT CAST("balance" AS TEXT) AS "b" FROM "account" WHERE "account_id" = ?').all(acctId) as Array<{ b: string | number }>)[0],
                `server account ${acctId}`
            );
            expect(localSum, `local balance for ${acctId}`).toBe(String(serverAcct.b));
            expect(serverSumFromTx, `server Σ for ${acctId}`).toBe(String(serverAcct.b));
            out[acctId] = localSum;
        }
        return out;
    }

    async function putChangeBatch(s3: S3Client, batchSeq: number, epoch: number, rows: ChangeRow[]): Promise<string> {
        const key = changesKey(batchSeq, Date.now() + batchSeq);
        const env: ChangeEnvelope = { v: 1, epoch, batchSeq, rows };
        const res = await s3.putObject(key, new TextEncoder().encode(JSON.stringify(env)), { contentType: 'application/json' });
        expect(res.status).toBeGreaterThanOrEqual(200);
        expect(res.status).toBeLessThan(300);
        return key;
    }

    async function fetchJsonObject<T>(s3: S3Client, key: string): Promise<T> {
        const res = await s3.getObject(key);
        expect(res, `S3 GET ${key}`).not.toBeNull();
        return JSON.parse(new TextDecoder().decode(must(res, key).body)) as T;
    }

    async function maxExistingChangesBatchSeq(s3: S3Client): Promise<number> {
        const listed = await s3.listObjects('changes/');
        let max = 0;
        for (const item of listed) {
            const p = parseChangesKey(item.key);
            if (p && p.batchSeq > max) max = p.batchSeq;
        }
        return max;
    }

    beforeAll(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ebk-e2e-'));
        const binDir = path.join(tmpRoot, 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(path.join(tmpRoot, 'fake-home'), { recursive: true });

        const goBin = goBinary();
        daemonBin = path.join(binDir, 'sync-daemon');
        fakeS3Bin = path.join(binDir, 'fake-s3');
        execFileSync(goBin, ['build', '-o', daemonBin, './cmd/sync-daemon'], {
            cwd: SYNC_DAEMON_DIR, timeout: 180000
        });
        execFileSync(goBin, ['build', '-o', fakeS3Bin, './cmd/fake-s3'], {
            cwd: SYNC_DAEMON_DIR, timeout: 180000
        });

        fakeS3 = await startFakeS3({
            binaryPath: fakeS3Bin,
            pageSize: 5,
            bucket: 'test-bucket'
        });
        assertLoopbackNonProdUrl(fakeS3.url, 'fake-s3');

        if (isDockerMode) {
            const apiUrl = process.env['EBK_E2E_API_URL'] ?? 'http://127.0.0.1:18081';
            const apiPort = Number(new URL(apiUrl).port || process.env['EBK_E2E_API_PORT'] || '18081');
            const containerName = must(process.env['EBK_E2E_CONTAINER_NAME'], 'EBK_E2E_CONTAINER_NAME');
            const dbPath = must(process.env['EBK_E2E_DB_COPY_PATH'], 'EBK_E2E_DB_COPY_PATH');
            const cleanDbPath = must(process.env['EBK_E2E_CLEAN_DB_PATH'], 'EBK_E2E_CLEAN_DB_PATH');
            const token = must(process.env['EBK_E2E_API_TOKEN'], 'EBK_E2E_API_TOKEN');
            dockerEnv = {
                containerName,
                apiPort,
                dbPath,
                cleanDbPath,
                token,
                storageDir: process.env['EBK_E2E_STORAGE_PATH'] ?? path.join(path.dirname(dbPath), 'storage'),
                backendUrl: `http://127.0.0.1:${apiPort}`
            };
            harness = await createDockerHarness({
                containerName,
                apiPort,
                dbPath,
                fakeS3Url: fakeS3.url,
                apiToken: token,
                fakeS3PageSize: 5
            });
            attachDockerSim(harness, dockerEnv);
        } else {
            harness = await createSimHarness({
                s3Url: fakeS3.url,
                dbPath: path.join(tmpRoot, 'sim', 'ezbookkeeping.db')
            });
            const sim = must(harness.sim, 'sim');
            const snap: Record<string, Array<Record<string, unknown>>> = {};
            for (const t of MIRROR_TABLE_NAMES) {
                snap[t] = sim.db.prepare(`SELECT * FROM ${quoteIdentifier(t)}`).all() as Array<Record<string, unknown>>;
            }
            seedSnapshotRows = snap;
        }
        assertLoopbackNonProdUrl(harness.apiProxyUrl, 'harness apiProxy');
        assertLoopbackNonProdUrl(harness.s3ProxyUrl, 'harness s3Proxy');
    }, 180000);

    afterAll(async () => {
        await closeAllLiveDrivers();
        const remainingChildren = Array.from(liveChildren);
        liveChildren.clear();
        await Promise.all(remainingChildren.map(child => new Promise<void>(resolve => {
            const done = (): void => resolve();
            child.once('close', done);
            try { child.kill('SIGKILL'); } catch { resolve(); return; }
            setTimeout(() => { resolve(); }, 3000);
        })));
        if (harness) {
            try { await harness.dispose(); } catch { /* ignore */ }
        }
        if (fakeS3) {
            try { await fakeS3.dispose(); } catch { /* ignore */ }
        }
        if (tmpRoot && fs.existsSync(tmpRoot)) {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }, 60000);

    // =========================================================================
    // 1. First-launch bootstrap & end-to-end closed loop
    // =========================================================================
    it('1. bootstrap 同源游标 + 离线记 4 笔 → push/回放/分支A re-key/confirm → 桶清空与 10 表 diff=0', async () => {
        const t0 = Date.now();
        await resetScenario('s1');
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;

        await runDaemonOnce();
        const phone = await createPhone('s1');
        const st = await phone.driver.query<{ last_batch_seq: number; last_changes_key: string }>(
            'SELECT "last_batch_seq", "last_changes_key" FROM "sync_state" WHERE "id" = 1'
        );
        console.log(`[Z02 s1] bootstrap cursor last_batch_seq=${must(st[0], 'st').last_batch_seq} last_changes_key=${must(st[0], 'st').last_changes_key}`);

        const acctBefore = await phone.driver.query<{ account_id: string; balance: number }>(
            'SELECT CAST("account_id" AS TEXT) AS "account_id", "balance" FROM "account" ORDER BY "account_id"'
        );
        const sumBefore101 = await computeLocalBalance(phone.driver, ids.cnyAccountId);
        const sumBefore102 = await computeLocalBalance(phone.driver, ids.usdAccountId);

        harness.clearPostLog();
        const baseSec = Math.floor(Date.now() / 1000) - 30;
        // Same-second 2 expense + 1 income (2 支 1 收), plus 1 multi-account transfer with 2 tags & notes.
        const c1 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, { type: TYPE_EXPENSE, sourceAmount: 1200, time: baseSec, comment: 'e1' })
        });
        const c2 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, { type: TYPE_EXPENSE, sourceAmount: 800, time: baseSec, comment: 'e2', categoryId: ids.transportExpenseCategoryId })
        });
        const c3 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, {
                type: TYPE_INCOME, categoryId: ids.incomeCategoryId, sourceAmount: 5000, time: baseSec, comment: 'income1'
            })
        });
        const c4 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, {
                type: TYPE_TRANSFER,
                categoryId: ids.transferCategoryId,
                sourceAccountId: ids.cnyAccountId,
                destinationAccountId: ids.usdAccountId,
                sourceAmount: 3000,
                destinationAmount: 3000,
                tagIds: ids.tagIds.slice(0, 2),
                notes: '转账备注-离线多账户',
                comment: 'transfer1',
                time: baseSec + 5
            })
        });
        // Verify local PK non-collision on same-second creates.
        expect(new Set([c1.localId, c2.localId, c3.localId, c4.localId]).size).toBe(4);
        for (const lid of [c1.localId, c2.localId, c3.localId, c4.localId]) {
            expect(BigInt(lid) < 0n).toBe(true);
        }

        // Zero backend network requests while offline; account.balance column untouched.
        expect(harness.postLog()).toEqual([]);
        expect(sim.allRequestsLog).toEqual([]);
        const acctAfter = await phone.driver.query<{ account_id: string; balance: number }>(
            'SELECT CAST("account_id" AS TEXT) AS "account_id", "balance" FROM "account" ORDER BY "account_id"'
        );
        expect(acctAfter).toEqual(acctBefore);
        expect(await computeLocalBalance(phone.driver, ids.cnyAccountId)).toBe((BigInt(sumBefore101) - 1200n - 800n + 5000n - 3000n).toString());
        expect(await computeLocalBalance(phone.driver, ids.usdAccountId)).toBe((BigInt(sumBefore102) + 3000n).toString());

        await pushPhone(phone);
        const outboxListed = await phone.s3.listObjects('outbox/');
        expect(outboxListed).toHaveLength(4);
        for (const item of outboxListed) {
            expect(item.key).toMatch(/^outbox\/[A-Za-z0-9_-]+\/\d{12}\.json$/);
        }
        const envC4Before = await fetchJsonObject<OutboxEnvelope>(phone.s3, relOutboxKey(phone.deviceId, c4.seq));

        await runDaemonOnce();

        // Branch A re-key via pullAcks.
        const ackRes = await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
        expect(ackRes.rekeyed).toBe(4);
        for (const oldC of [c1, c2, c3, c4]) {
            const stillOld = await phone.driver.query('SELECT "transaction_id" FROM "transaction" WHERE "transaction_id" = ?', [oldC.localId]);
            expect(stillOld).toHaveLength(0);
        }
        const outboxRows = await phone.driver.query<{ seq: number; status: string; server_id: string }>(
            'SELECT "seq", "status", "server_id" FROM "outbox" ORDER BY "seq" ASC'
        );
        expect(outboxRows.map(r => r.status)).toEqual(['acked', 'acked', 'acked', 'acked']);
        for (const r of outboxRows) expect(Number(r.server_id) > 0).toBe(true);

        const voC4 = await getTransactionVODetail(phone.driver, must(outboxRows[3], 'outbox4').server_id);
        expect(voC4).not.toBeNull();
        expect(voC4?.editable).toBe(false);
        expect(Number(voC4?.id) > 0).toBe(true);
        expect(voC4?.time).toBe(Math.floor(Number(voC4?.timeSequenceId) / 1000));
        expect(voC4?.tagIds).toHaveLength(2);
        expect(voC4?.notes ?? '').toBe(isDockerMode ? '' : '转账备注-离线多账户');
        expect(voC4?.destinationAccountId).toBe(ids.usdAccountId);
        expect(envC4Before.payload['pictureIds']).toEqual([]);

        await pushConfirm(phone.driver, phone.s3, { deviceId: phone.deviceId });
        await pullAndApplyChanges(phone.driver, phone.s3);
        await runDaemonOnce();
        await pullAndApplyChanges(phone.driver, phone.s3);

        await assertBucketSyncPrefixesEmpty();
        await assertFullConvergence(phone, 's1-final');

        // Confirm row_ids / time alignment on tag_index vs server snapshot and no leftover negative rows.
        const localTags = await phone.driver.query<{ transaction_id: number }>(
            'SELECT "transaction_id" FROM "transaction_tag_index" WHERE "deleted" = 0 AND "tag_id" = ?',
            [must(ids.tagIds[0], 'tag0')]
        );
        expect(localTags.length).toBeGreaterThan(0);
        console.log(`[Z02] scenario 1 done in ${Date.now() - t0}ms`);
    }, 180000);

    // =========================================================================
    // 2. Web edits & soft-delete tombstones
    // =========================================================================
    it('2. 网页版软删墓碑(不改updated)/移除标签/改notes/改账户名与余额同步 → VO过滤且 10 表 diff=0', async () => {
        const t0 = Date.now();
        await resetScenario('s2');
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;

        await runDaemonOnce();
        const phone = await createPhone('s2');

        // Seed two expenses via phone so they have tags and notes, then sync fully.
        const txA = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, {
                sourceAmount: 2200, tagIds: [ids.tagIds[0]!, ids.tagIds[1]!], notes: '原始备注A', comment: 'keepA', time: Math.floor(Date.now() / 1000) - 20
            })
        });
        const txB = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, {
                sourceAmount: 1500, tagIds: [ids.tagIds[0]!], notes: '备注B', comment: 'keepB', time: Math.floor(Date.now() / 1000) - 15
            })
        });
        void txB;
        await convergeWithDaemon(phone, 's2-pre-web-edit');

        const outbox = await phone.driver.query<{ local_id: string; server_id: string }>(
            'SELECT "local_id", "server_id" FROM "outbox" WHERE "seq" = ?',
            [txA.seq]
        );
        const yA = must(outbox[0], 'outbox A').server_id;
        const serverRowA = must(sim.db.prepare('SELECT * FROM "transaction" WHERE "transaction_id" = ?').get(yA) as Record<string, unknown> | undefined, 'server txA');
        const typeA = Number(serverRowA['type']);
        const amountA = String(serverRowA['amount']);
        const relAmtA = serverRowA['related_account_amount'] === null ? null : String(serverRowA['related_account_amount']);

        // Web edits directly in backend SQLite:
        const ts = Math.floor(Date.now() / 1000);
        let yB = '';
        sim.db.exec('BEGIN IMMEDIATE');
        try {
            // 1) Tombstone soft delete with deliberately UNCHANGED updated_unix_time.
            sim.db.prepare('UPDATE "transaction" SET "deleted" = 1 WHERE "transaction_id" = ?').run(yA);
            // Soft-delete must also adjust server account.balance like web delete so Σ == balance.
            sim.db.prepare('UPDATE "account" SET "balance" = "balance" + ?, "updated_unix_time" = ? WHERE "account_id" = ?')
                .run(-Number(computeRowDelta(typeA, amountA, relAmtA)), ts, ids.cnyAccountId);

            // 2) Remove 1 tag (tag_index.deleted = 1).
            const tagRow = sim.db.prepare(
                'SELECT "tag_index_id" FROM "transaction_tag_index" WHERE "transaction_id" = ? AND "tag_id" = ? LIMIT 1'
            ).get(yA, must(ids.tagIds[1], 'tag1')) as { tag_index_id: number } | undefined;
            const tiId = must(tagRow, 'tag_index row to remove').tag_index_id;
            sim.db.prepare('UPDATE "transaction_tag_index" SET "deleted" = 1, "updated_unix_time" = ? WHERE "tag_index_id" = ?').run(ts, tiId);

            // 3) Modify notes.content on another transaction (find txB server id).
            const obB = await phone.driver.query<{ server_id: string }>('SELECT "server_id" FROM "outbox" WHERE "seq" = ?', [txB.seq]);
            yB = must(obB[0], 'outboxB').server_id;
            if (isDockerMode) {
                sim.db.prepare('INSERT INTO "transaction_notes" ("transaction_id", "uid", "deleted", "content", "created_unix_time", "updated_unix_time", "deleted_unix_time") VALUES (?, ?, 0, ?, ?, ?, 0) ON CONFLICT("transaction_id") DO UPDATE SET "content" = excluded."content", "updated_unix_time" = excluded."updated_unix_time"')
                    .run(yB, sim.ids.uid, Buffer.from('网页版改后的备注B', 'utf8'), ts, ts);
            } else {
                sim.db.prepare('UPDATE "transaction_notes" SET "content" = ?, "updated_unix_time" = ? WHERE "transaction_id" = ?')
                    .run(Buffer.from('网页版改后的备注B', 'utf8'), ts, yB);
            }

            // 4) Rename account + balance update via MODIFY_BALANCE row so account.balance & Σ agree.
            sim.db.prepare('UPDATE "account" SET "name" = ?, "updated_unix_time" = ? WHERE "account_id" = ?')
                .run('Cash Renamed Web', ts, ids.cnyAccountId);
            sim.db.exec('COMMIT');
        } catch (e) {
            sim.db.exec('ROLLBACK');
            throw e;
        }

        // Daemon diff -> phone pullAndApplyChanges.
        const run = await runDaemonOnce();
        expect(run.report).not.toBeNull();
        await pullAndApplyChanges(phone.driver, phone.s3);

        // Local soft-deleted row exists with deleted=1; query VO omits it.
        const localRowA = await phone.driver.query<{ deleted: number; updated_unix_time: number }>(
            'SELECT "deleted", "updated_unix_time" FROM "transaction" WHERE "transaction_id" = ?',
            [yA]
        );
        expect(Number(must(localRowA[0], 'local txA').deleted)).toBe(1);
        expect(Number(localRowA[0]?.updated_unix_time)).toBe(Number(serverRowA['updated_unix_time']));
        expect(await getTransactionVODetail(phone.driver, yA)).toBeNull();
        const page = await queryTransactionsPage(phone.driver, { count: 50, page: 1 });
        expect(page.items.some(i => i.id === yA)).toBe(false);

        const tiAfter = await phone.driver.query<{ deleted: number }>(
            'SELECT "deleted" FROM "transaction_tag_index" WHERE "transaction_id" = ? AND "tag_id" = ?',
            [yA, must(ids.tagIds[1], 'tag1')]
        );
        expect(Number(must(tiAfter[0], 'tiAfter').deleted)).toBe(1);
        const voB = await getTransactionVODetail(phone.driver, yB);
        expect(voB?.notes).toBe('网页版改后的备注B');
        const acctRow = await phone.driver.query<{ name: string; balance: number }>(
            'SELECT "name", "balance" FROM "account" WHERE "account_id" = ?', [ids.cnyAccountId]
        );
        expect(must(acctRow[0], 'acct101').name).toBe('Cash Renamed Web');

        await assertBucketSyncPrefixesEmpty();
        await assertFullConvergence(phone, 's2-final');
        console.log(`[Z02] scenario 2 done in ${Date.now() - t0}ms`);
    }, 180000);

    // =========================================================================
    // 3. Duplicate replay idempotency & multi-device same-seq isolation
    // =========================================================================
    it('3. 重复回放幂等(原key原字节重推0次重POST) + 多设备同 seq=1 账本/replayRef 隔离', async () => {
        const t0 = Date.now();
        await resetScenario('s3');
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;

        await runDaemonOnce();
        const phoneA = await createPhone('s3devA');
        const phoneB = await createPhone('s3devB');
        expect(phoneA.deviceId).not.toContain(':');
        expect(phoneB.deviceId).not.toContain(':');
        expect(validateDeviceId(phoneA.deviceId)).toBe(true);

        // Device A seq=1.
        const a1 = await createLocalTransaction(phoneA.driver, {
            payload: baseCreateInput(ids, { comment: 'A-seq1-unique', sourceAmount: 1111, time: Math.floor(Date.now() / 1000) - 10 })
        });
        expect(a1.seq).toBe(1);
        await pushPhone(phoneA);
        const outboxAKey = relOutboxKey(phoneA.deviceId, 1);
        const envelopeABytes = must((await phoneA.s3.getObject(outboxAKey))?.body, 'envelope A bytes');
        await runDaemonOnce();
        await pullAcks(phoneA.driver, phoneA.s3, { deviceId: phoneA.deviceId });
        await pushConfirm(phoneA.driver, phoneA.s3, { deviceId: phoneA.deviceId });
        await pullAndApplyChanges(phoneA.driver, phoneA.s3);
        await runDaemonOnce(); // consumes confirm -> acks & outbox removed

        const ledgerBefore = readStateDbRows<{ server_id: string; replayed_at: number; confirmed: number }>(
            'SELECT "server_id", "replayed_at", "confirmed" FROM "replay_ledger" WHERE "device_id" = ? AND "seq" = 1',
            [phoneA.deviceId]
        );
        expect(ledgerBefore).toHaveLength(1);
        const yA1 = must(ledgerBefore[0], 'ledger A1').server_id;

        // Re-PUT exact same outbox envelope at exact same key after confirm consumed everything.
        await phoneA.s3.putObject(outboxAKey, envelopeABytes, { contentType: 'application/json' });
        sim.clearRequestsLog();
        await runDaemonOnce();
        // Zero POSTs to backend because replay_ledger already has conclusion; residual outbox cleaned.
        expect(sim.requestsLog).toHaveLength(0);
        const serverRowsForA = sim.db.prepare('SELECT "transaction_id" FROM "transaction" WHERE "comment" = ?').all('A-seq1-unique');
        expect(serverRowsForA).toHaveLength(1);
        expect(String((serverRowsForA[0] as { transaction_id: unknown }).transaction_id)).toBe(yA1);
        expect(await phoneA.s3.getObject(outboxAKey)).toBeNull();
        expect(await phoneA.s3.getObject(ackKey(phoneA.deviceId, 1))).toBeNull();
        const ledgerAfter = readStateDbRows<{ server_id: string; replayed_at: number; confirmed: number }>(
            'SELECT "server_id", "replayed_at", "confirmed" FROM "replay_ledger" WHERE "device_id" = ? AND "seq" = 1',
            [phoneA.deviceId]
        );
        expect(ledgerAfter).toEqual(ledgerBefore);

        // Device B also has seq=1 -> independent replay_ledger rows.
        const b1 = await createLocalTransaction(phoneB.driver, {
            payload: baseCreateInput(ids, { comment: 'B-seq1-unique', sourceAmount: 2222, time: Math.floor(Date.now() / 1000) - 5 })
        });
        expect(b1.seq).toBe(1);
        await pushPhone(phoneB);
        await runDaemonOnce();
        const bothLedgers = readStateDbRows<{ device_id: string; seq: number; server_id: string }>(
            'SELECT "device_id", "seq", "server_id" FROM "replay_ledger" WHERE "seq" = 1 ORDER BY "device_id" ASC'
        );
        expect(bothLedgers).toHaveLength(2);
        expect(bothLedgers.map(r => r.device_id)).toEqual([phoneA.deviceId, phoneB.deviceId].sort());
        const bServerId = must(bothLedgers.find(r => r.device_id === phoneB.deviceId), 'ledger B').server_id;

        // isPendingRef('B:1') on A is ALWAYS false across A seq=1 statuses pending/failed/acked,
        // and false for missing local outbox seq, while A's own pending/failed refs are true.
        const refB1 = `${phoneB.deviceId}:1`;
        for (const status of ['pending', 'failed', 'acked']) {
            await phoneA.driver.run('UPDATE "outbox" SET "status" = ? WHERE "seq" = 1', [status]);
            expect(await isPendingRef(phoneA.driver, refB1, phoneA.deviceId)).toBe(false);
            expect(await isPendingRef(phoneA.driver, `${phoneB.deviceId}:999`, phoneA.deviceId)).toBe(false);
            expect(await isPendingRef(phoneA.driver, `${phoneA.deviceId}:1`, phoneA.deviceId)).toBe(status !== 'acked');
        }
        // No local outbox row with that seq -> false.
        expect(await isPendingRef(phoneA.driver, `${phoneA.deviceId}:77777`, phoneA.deviceId)).toBe(false);
        await phoneA.driver.run('UPDATE "outbox" SET "status" = ? WHERE "seq" = 1', ['acked']);

        // Construct B replay batch directly onto phone A local DB for each status of A seq=1 -> upserts B row normally.
        const bTxRowRaw = must(sim.db.prepare('SELECT * FROM "transaction" WHERE "transaction_id" = ?').get(bServerId) as Record<string, unknown> | undefined, 'B tx row');
        const bTxRowData = decodeRawRowToRowData('transaction', bTxRowRaw);
        const bTagRows = sim.db.prepare('SELECT * FROM "transaction_tag_index" WHERE "transaction_id" = ?').all(bServerId) as Record<string, unknown>[];
        const bTagData = bTagRows.map(r => decodeRawRowToRowData('transaction_tag_index', r));
        const bRows: ChangeRow[] = [
            { table: 'transaction', recordId: bServerId, op: 'upsert', data: bTxRowData, origin: 'replay', replayRef: refB1 },
            ...bTagData.map(t => ({ table: 'transaction_tag_index', recordId: String(t['tag_index_id']), op: 'upsert' as const, data: t, origin: 'replay' as const, replayRef: refB1 }))
        ];
        let lastSeq = await maxExistingChangesBatchSeq(phoneA.s3);
        for (const status of ['pending', 'failed', 'acked']) {
            await phoneA.driver.run('UPDATE "outbox" SET "status" = ? WHERE "seq" = 1', [status]);
            lastSeq++;
            await putChangeBatch(phoneA.s3, lastSeq, 1, bRows);
            await pullAndApplyChanges(phoneA.driver, phoneA.s3);
            const gotB = await phoneA.driver.query('SELECT "transaction_id" FROM "transaction" WHERE "transaction_id" = ?', [bServerId]);
            expect(gotB).toHaveLength(1);
            const defB = await phoneA.driver.query('SELECT * FROM "deferred_replay" WHERE "table_name" = ? AND "record_id" = ?', ['transaction', bServerId]);
            expect(defB).toHaveLength(0);
        }

        // Clean up phone B's unacked items -> converge both buckets.
        await phoneA.driver.run('UPDATE "outbox" SET "status" = ? WHERE "seq" = 1', ['acked']);
        await pullAcks(phoneB.driver, phoneB.s3, { deviceId: phoneB.deviceId });
        await pushConfirm(phoneB.driver, phoneB.s3, { deviceId: phoneB.deviceId });
        await runDaemonOnce();
        await assertBucketSyncPrefixesEmpty();
        console.log(`[Z02] scenario 3 done in ${Date.now() - t0}ms`);
    }, 180000);

    // =========================================================================
    // 4. Out-of-order changes-before-acks, W2 condition②, 3-cycle delayed ack, 404 rollback
    // =========================================================================
    it('4. 乱序 applyChanges 先于 pullAcks + W2 条件②保留 replay_ref + ack 跨 3 轮延迟 + batch_key 404 整轮回滚', async () => {
        const t0 = Date.now();
        await resetScenario('s4');
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;

        await runDaemonOnce();
        const phone = await createPhone('s4');
        const baseSec = Math.floor(Date.now() / 1000) - 40;
        const x1Res = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, {
                sourceAmount: 3100, comment: 'W2-src-1', tagIds: [ids.tagIds[0]!], notes: 'X1备注', time: baseSec
            })
        });
        const x2Res = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, {
                sourceAmount: 4200, comment: 'W2-src-2', tagIds: [ids.tagIds[1]!], time: baseSec + 1
            })
        });
        const X1 = x1Res.localId;
        const X2 = x2Res.localId;
        await pushPhone(phone);
        await runDaemonOnce();

        // Fetch ack bytes from bucket but DO NOT apply them yet (save & delete for delayed rounds later).
        const ackKey1 = ackKey(phone.deviceId, x1Res.seq);
        const ackKey2 = ackKey(phone.deviceId, x2Res.seq);
        const ackObj1 = must(await phone.s3.getObject(ackKey1), 'ack1');
        const ackObj2 = must(await phone.s3.getObject(ackKey2), 'ack2');
        const ack1 = JSON.parse(new TextDecoder().decode(ackObj1.body)) as AckEnvelope;
        if (ack1.status !== 'success') throw new Error('expected success ack1');
        const Y1 = ack1.serverId;
        const ack2 = JSON.parse(new TextDecoder().decode(ackObj2.body)) as AckEnvelope;
        if (ack2.status !== 'success') throw new Error('expected success ack2');
        const Y2 = ack2.serverId;
        expect(Number(Y1) > 0 && Number(Y2) > 0).toBe(true);

        // Locate daemon's changes batch k containing Y1/Y2 with origin='replay'.
        const listedChanges = await phone.s3.listObjects('changes/');
        let kKey = '';
        let kSeq = 0;
        let kEnv: ChangeEnvelope | null = null;
        for (const item of listedChanges) {
            const env = await fetchJsonObject<ChangeEnvelope>(phone.s3, item.key);
            if (env.rows.some(r => r.table === 'transaction' && r.recordId === Y1 && r.origin === 'replay')) {
                kKey = item.key;
                kSeq = env.batchSeq;
                kEnv = env;
            }
        }
        expect(kEnv).not.toBeNull();

        // 1) Apply changes BEFORE pullAcks -> skip into deferred_replay, cursor advances, no double Y rows.
        const resK = await pullAndApplyChanges(phone.driver, phone.s3);
        expect(resK.applied).toBe(true);
        expect(resK.batchSeq).toBe(kSeq);
        const stAfterK = await phone.driver.query<{ last_batch_seq: number }>('SELECT "last_batch_seq" FROM "sync_state" WHERE "id" = 1');
        expect(Number(must(stAfterK[0], 'stK').last_batch_seq)).toBe(kSeq);

        const onlyXs = await phone.driver.query<{ id: string }>(
            'SELECT CAST("transaction_id" AS TEXT) AS "id" FROM "transaction" WHERE "transaction_id" IN (?, ?, ?, ?) ORDER BY "transaction_id"',
            [X1, X2, Y1, Y2]
        );
        expect(onlyXs.map(r => String(r.id)).sort()).toEqual([X1, X2].sort());
        const defAfterK = await phone.driver.query<{ record_id: string; replay_ref: string; batch_key: string; batch_seq: number }>(
            'SELECT CAST("record_id" AS TEXT) AS "record_id", "replay_ref", "batch_key", "batch_seq" FROM "deferred_replay" WHERE "table_name" = \'transaction\' AND "record_id" IN (?, ?)',
            [Y1, Y2]
        );
        expect(defAfterK).toHaveLength(2);
        const ref1 = `${phone.deviceId}:${x1Res.seq}`;
        const ref2 = `${phone.deviceId}:${x2Res.seq}`;
        expect(defAfterK.find(d => d.record_id === Y1)?.replay_ref).toBe(ref1);
        expect(defAfterK.find(d => d.record_id === Y2)?.replay_ref).toBe(ref2);
        expect(defAfterK.every(d => d.batch_key === kKey)).toBe(true);

        // Remove acks from bucket to simulate acks not generated yet for 3 cycles (daemon not re-run in between).
        await phone.s3.deleteObject(ackKey1);
        await phone.s3.deleteObject(ackKey2);

        // 2) W2: M1 batch (larger batchSeq) contains online edit of Y1 with NO origin and comment='M编辑'.
        const y1ChangeInK = must(kEnv?.rows.find(r => r.table === 'transaction' && r.recordId === Y1), 'Y1 in batch k');
        const m1Data: RowData = { ...must(y1ChangeInK.data, 'y1 data'), comment: 'M编辑' };
        const m1Row: ChangeRow = { table: 'transaction', recordId: Y1, op: 'upsert', data: m1Data }; // no origin/replayRef
        const m1Seq = kSeq + 1;
        const m1Key = await putChangeBatch(phone.s3, m1Seq, 1, [m1Row]);
        // Also reflect comment in Sim DB so final row matches server snapshot field-by-field on every column.
        sim.db.prepare('UPDATE "transaction" SET "comment" = ? WHERE "transaction_id" = ?').run('M编辑', Y1);

        const resM1 = await pullAndApplyChanges(phone.driver, phone.s3);
        expect(resM1.applied).toBe(true);
        const defY1AfterM1 = must((await phone.driver.query<{ replay_ref: string; batch_key: string; batch_seq: number }>(
            'SELECT "replay_ref", "batch_key", "batch_seq" FROM "deferred_replay" WHERE "table_name" = ? AND "record_id" = ?',
            ['transaction', Y1]
        ))[0], 'deferred Y1 after M1');
        expect(defY1AfterM1.batch_key).toBe(m1Key);
        expect(Number(defY1AfterM1.batch_seq)).toBe(m1Seq);
        expect(defY1AfterM1.replay_ref).toBe(ref1); // replay_ref preserved unchanged!
        // Still not written to mirror Y1 while pending.
        expect(await phone.driver.query('SELECT 1 FROM "transaction" WHERE "transaction_id" = ?', [Y1])).toHaveLength(0);

        // 3) Three consecutive rounds with pullAcks finding 0 acks + other normal changes still applying.
        const totalDefBeforeRounds = Number(must((await phone.driver.query<{ c: number }>('SELECT COUNT(*) AS "c" FROM "deferred_replay"'))[0], 'totalDef0').c);
        const acctRaw = must(sim.db.prepare('SELECT * FROM "account" WHERE "account_id" = ?').get(ids.cnyAccountId) as Record<string, unknown> | undefined, 'acct raw');
        for (let round = 1; round <= 3; round++) {
            const normalData: RowData = { ...decodeRawRowToRowData('account', acctRaw), comment: `normal-round-${round}` };
            await putChangeBatch(phone.s3, m1Seq + round, 1, [
                { table: 'account', recordId: ids.cnyAccountId, op: 'upsert', data: normalData }
            ]);
            const pullRes = await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
            expect(pullRes.rekeyed).toBe(0);
            const applyRes = await pullAndApplyChanges(phone.driver, phone.s3);
            expect(applyRes.applied).toBe(true);
            const acctCmt = await phone.driver.query<{ comment: string }>('SELECT "comment" FROM "account" WHERE "account_id" = ?', [ids.cnyAccountId]);
            expect(must(acctCmt[0], 'acct cmt').comment).toBe(`normal-round-${round}`);
            const defCount = await phone.driver.query<{ c: number }>('SELECT COUNT(*) AS "c" FROM "deferred_replay"');
            expect(Number(must(defCount[0], 'defCount').c)).toBe(totalDefBeforeRounds); // all deferred (tx + children) persist across 3 rounds
        }

        // 4) Round 4: acks arrive -> applySingleAck Branch A re-key -> outbox acked -> isPendingRef false.
        await phone.s3.putObject(ackKey1, ackObj1.body, { contentType: 'application/json' });
        await phone.s3.putObject(ackKey2, ackObj2.body, { contentType: 'application/json' });
        const ackRes4 = await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
        expect(ackRes4.rekeyed).toBe(2);
        expect(await phone.driver.query('SELECT 1 FROM "transaction" WHERE "transaction_id" IN (?, ?)', [X1, X2])).toHaveLength(0);

        // 4b) Historical batch_key GET 404 -> whole changes round rolls back (mirror/deferred/cursor unchanged).
        const m1Bytes = must((await phone.s3.getObject(m1Key))?.body, 'm1 bytes');
        await phone.s3.deleteObject(m1Key);
        const mirrorBefore404 = await readCanonicalTable(phone.driver, 'transaction');
        const defBefore404 = await phone.driver.query('SELECT * FROM "deferred_replay" ORDER BY "record_id"');
        const stBefore404 = await phone.driver.query('SELECT * FROM "sync_state" WHERE "id" = 1');
        const res404 = await pullAndApplyChanges(phone.driver, phone.s3);
        expect(res404.applied).toBe(false);
        expect(res404.reason).toBe('incomplete_batch');
        expect(await readCanonicalTable(phone.driver, 'transaction')).toEqual(mirrorBefore404);
        expect(await phone.driver.query('SELECT * FROM "deferred_replay" ORDER BY "record_id"')).toEqual(defBefore404);
        expect(await phone.driver.query('SELECT * FROM "sync_state" WHERE "id" = 1')).toEqual(stBefore404);

        // Restore M1 envelope -> next applyChanges re-applies deferred from M1 (newer batch_seq than k -> does NOT regress to k).
        await phone.s3.putObject(m1Key, m1Bytes, { contentType: 'application/json' });
        const resAfter = await pullAndApplyChanges(phone.driver, phone.s3);
        expect(resAfter.applied).toBe(true);
        expect(resAfter.deferredApplied).toBeGreaterThanOrEqual(2);
        expect(await phone.driver.query('SELECT * FROM "deferred_replay"')).toHaveLength(0);

        // Final field-by-field assertions vs backend snapshot.
        const rowsLocal = await phone.driver.query<{ transaction_id: string; comment: string; transaction_time: number }>(
            'SELECT CAST("transaction_id" AS TEXT) AS "transaction_id", "comment", "transaction_time" FROM "transaction" WHERE "transaction_id" IN (?, ?) ORDER BY "transaction_id"',
            [Y1, Y2]
        );
        expect(rowsLocal).toHaveLength(2);
        const y1Local = must(rowsLocal.find(r => r.transaction_id === Y1), 'local Y1');
        expect(y1Local.comment).toBe('M编辑');
        const serverQ = simRunner(sim.db);
        for (const serverId of [Y1, Y2]) {
            const lRaw = must((await phone.driver.query<Record<string, unknown>>(selectAllRowsSql('transaction') + ' WHERE "transaction_id" = ?', [serverId]))[0], `l ${serverId}`);
            const sRaw = must((await serverQ.query<Record<string, unknown>>(selectAllRowsSql('transaction') + ' WHERE "transaction_id" = ?', [serverId]))[0], `s ${serverId}`);
            const lDec = decodeRawRowToRowData('transaction', lRaw);
            const sDec = decodeRawRowToRowData('transaction', sRaw);
            expect(lDec).toEqual(sDec);
        }
        // tag_index and notes also match server snapshot rows for Y1 (tags) and notes.
        const lTags = await readCanonicalTable(phone.driver, 'transaction_tag_index');
        const sTags = await readCanonicalTable(serverQ, 'transaction_tag_index');
        for (const [pk, sRow] of sTags) {
            expect(lTags.get(pk)).toEqual(sRow);
        }
        const lNotes = await readCanonicalTable(phone.driver, 'transaction_notes');
        const sNotes = await readCanonicalTable(serverQ, 'transaction_notes');
        for (const [pk, sRow] of sNotes) {
            expect(lNotes.get(pk)).toEqual(sRow);
        }

        await pushConfirm(phone.driver, phone.s3, { deviceId: phone.deviceId });
        await runDaemonOnce();
        await assertBucketSyncPrefixesEmpty();
        console.log(`[Z02] scenario 4 done in ${Date.now() - t0}ms`);
    }, 180000);

    // =========================================================================
    // 5. >1000 LIST pagination, >100 confirm consumption, numeric seq 1..12 & slot boundary
    // =========================================================================
    it('5. >1000 changes 跨>150页LIST分页 + 增量start-after + >100 confirm清空 + 12笔严格数值序回放与10表diff + 同秒槽位边界', async () => {
        const t0 = Date.now();
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;

        // --- 5a: 120 pre-seeded confirm/ objects consumed by daemon across many LIST pages ---
        await resetScenario('s5confirm');
        await runDaemonOnce(); // manifest epoch=1
        const confDevice = 'devConfirmPage';
        for (let i = 1; i <= 120; i++) {
            const key = `confirm/${confDevice}/${String(1700000000000 + i).padStart(13, '0')}-abcd.json`;
            const body = { v: 1, epoch: 1, deviceId: confDevice, createdAt: Math.floor(Date.now() / 1000), ackedSeqs: [900000 + i] };
            await harness.s3Client().putObject(key, JSON.stringify(body), { contentType: 'application/json' });
        }
        const preConfs = await harness.s3Client().listObjects('confirm/');
        expect(preConfs.length).toBe(120);
        harness.s3Proxy.clearRequests();
        const confRun = await runDaemonOnce();
        expect(Number(confRun.report?.['confirmsProcessed'] ?? 0)).toBe(120);
        expect(await harness.s3Client().listObjects('confirm/')).toHaveLength(0);
        console.log(`[Z02 s5] confirm pagination consumed=120, LIST page requests=${harness.s3Proxy.requests.filter(r => r.method === 'GET' && r.path.includes('list-type=2')).length}`);

        // --- 5b: 1050 changes objects -> >150 LIST pages with page-size 5; cursor -> 1050 -> incremental start-after -> 1051 ---
        await resetScenario('s5pages');
        const phone = await createPhone('s5pages', false);
        await phone.driver.run(
            'UPDATE "sync_state" SET "device_id" = ?, "epoch" = 1, "bootstrap_done" = 1, "last_batch_seq" = 0, "last_changes_key" = ? WHERE "id" = 1',
            [phone.deviceId, '']
        );
        for (let i = 1; i <= 1050; i++) {
            const key = changesKey(i, 1700000000000);
            const env: ChangeEnvelope = { v: 1, epoch: 1, batchSeq: i, rows: [] };
            await phone.s3.putObject(key, JSON.stringify(env), { contentType: 'application/json' });
        }
        harness.s3Proxy.clearRequests();
        const resPages = await pullAndApplyChanges(phone.driver, phone.s3);
        expect(resPages.batchSeq).toBe(1050);
        const listGetCount = harness.s3Proxy.requests.filter(r => r.method === 'GET' && r.path.includes('list-type=2')).length;
        expect(listGetCount).toBeGreaterThan(150);
        const stPages = await phone.driver.query<{ last_batch_seq: number; last_changes_key: string }>(
            'SELECT "last_batch_seq", "last_changes_key" FROM "sync_state" WHERE "id" = 1'
        );
        expect(Number(must(stPages[0], 'stPages').last_batch_seq)).toBe(1050);
        expect(String(must(stPages[0], 'stPages').last_changes_key)).toContain('000000001050-');

        // Incremental: 1 more batch 1051 -> start-after = last_changes_key, only GETs batch 1051.
        const key1051 = changesKey(1051, 1700000000100);
        await putChangeBatchAtKey(phone.s3, key1051, { v: 1, epoch: 1, batchSeq: 1051, rows: [] });
        const fetchedKeys: string[] = [];
        const wrappedS3: S3Client = {
            ...phone.s3,
            putObject: (k, b, o) => phone.s3.putObject(k, b, o),
            getObject: (k, o) => { fetchedKeys.push(k); return phone.s3.getObject(k, o); },
            deleteObject: k => phone.s3.deleteObject(k),
            listObjects: (p, o) => phone.s3.listObjects(p, o)
        };
        harness.s3Proxy.clearRequests();
        const lastKeyBefore1051 = must(must(stPages[0], 'stPages').last_changes_key, 'lastChangesKey1050');
        const res1051 = await pullAndApplyChanges(phone.driver, wrappedS3);
        expect(res1051.batchSeq).toBe(1051);
        expect(fetchedKeys).toEqual([key1051]);
        const listReqs = harness.s3Proxy.requests.filter(r => r.method === 'GET' && r.path.includes('list-type=2'));
        expect(listReqs.length).toBeGreaterThan(0);
        const expectedPrefix = harness.s3ClientConfig().rootPrefix;
        const decodedListUrl = decodeURIComponent(must(listReqs[0], 'first list req').path);
        expect(decodedListUrl).toContain(`start-after=${expectedPrefix}/${lastKeyBefore1051}`);

        // --- 5c: 12 offline items pushed at once -> daemon replays strictly seq 1..12 -> full convergence & 10-table diff ---
        await resetScenario('s5seq12');
        await runDaemonOnce();
        const phone12 = await createPhone('s5seq12');
        const baseSec12 = Math.floor(Date.now() / 1000) - 100;
        for (let i = 1; i <= 12; i++) {
            await createLocalTransaction(phone12.driver, {
                payload: baseCreateInput(ids, {
                    sourceAmount: 1000 + i, comment: `ordmark-${i}`, time: baseSec12, categoryId: ids.expenseCategoryId
                })
            });
        }
        const push12 = await pushOutbox(phone12.driver, phone12.s3, { deviceId: phone12.deviceId, epoch: 1 });
        expect(push12.pushed).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        const ob12 = await phone12.s3.listObjects('outbox/');
        expect(ob12).toHaveLength(12);
        await runDaemonOnce();
        const ordRows = sim.db.prepare(
            `SELECT "comment", "transaction_id", "transaction_time" FROM "transaction" WHERE "comment" LIKE 'ordmark-%' ORDER BY "transaction_time" ASC, "transaction_id" ASC`
        ).all() as Array<{ comment: string; transaction_id: number; transaction_time: number }>;
        expect(ordRows).toHaveLength(12);
        expect(ordRows.map(r => r.comment)).toEqual(Array.from({ length: 12 }, (_, i) => `ordmark-${i + 1}`));
        // Also ascending serverId order is identical numeric order 1..12.
        const byServerId = [...ordRows].sort((a, b) => Number(a.transaction_id) - Number(b.transaction_id));
        expect(byServerId.map(r => r.comment)).toEqual(ordRows.map(r => r.comment));

        await convergeWithDaemon(phone12, 's5-12-converged');
        console.log(`[Z02 s5] 1050 changes pages=${listGetCount} LISTs (>150 verified), incremental fetched=${JSON.stringify(fetchedKeys)}, 12-tx strict order verified`);

        // --- 5d: same-second slot boundary (+998, soft-delete occupies slot, transfer +999 second leg, spill to next second) ---
        await resetScenario('s5slots');
        const slotSec = Math.floor(Date.now() / 1000) - 500;
        const baseMs = slotSec * 1000;
        // Pre-seed offsets 0..997 physically (100 of them soft-deleted so we prove soft rows still occupy slots).
        sim.db.exec('BEGIN IMMEDIATE');
        try {
            for (let off = 0; off <= 997; off++) {
                const deleted = off < 100 ? 1 : 0;
                sim.db.prepare(`INSERT INTO "transaction" (
                    "transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time",
                    "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount",
                    "hide_amount", "comment", "created_ip", "created_unix_time", "updated_unix_time"
                ) VALUES (?, ?, ?, 3, ?, ?, ?, 480, 1, 0, 0, 0, 0, 'slotfill', '127.0.0.1', ?, ?)`).run(
                    String(500000 + off), sim.ids.uid, deleted, ids.expenseCategoryId, ids.cnyAccountId, baseMs + off, slotSec, slotSec
                );
            }
            sim.db.exec('COMMIT');
        } catch (e) {
            sim.db.exec('ROLLBACK');
            throw e;
        }
        const postSimAdd = async (body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> => {
            if (isDockerMode) {
                // Fresh non-pooled TCP connection (agent:false) avoids stale keep-alive sockets across docker restarts.
                return httpPostJsonFresh(`${sim.url}/api/v1/transactions/add.json`, {
                    'Authorization': `Bearer ${sim.token}`
                }, JSON.stringify(body));
            }
            const resp = await fetch(`${sim.url}/api/v1/transactions/add.json`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${sim.token}`, 'X-Timezone-Offset': '480' },
                body: JSON.stringify(body)
            });
            return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
        };
        const mkBody = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
            type: 3, categoryId: ids.expenseCategoryId, time: slotSec, utcOffset: 480,
            sourceAccountId: ids.cnyAccountId, sourceAmount: 10, destinationAccountId: '0',
            tagIds: [], pictureIds: [], comment: 'slot-probe', ...extra
        });
        // Next free main slot is +998.
        const r998 = await postSimAdd(mkBody());
        expect(r998.status).toBe(200);
        const ts998 = Number((r998.json['result'] as Record<string, unknown>)['timeSequenceId']);
        expect(ts998).toBe(baseMs + 998);
        // Official backend reserves slot .999 for transfer second leg: when .000..998 are all
        // occupied it rejects with 205007 instead of spilling over to the next second.
        const rSpill = await postSimAdd(mkBody());
        let tsSpill: number | null = null;
        if (isDockerMode) {
            expect(rSpill.status).toBe(400);
            expect(Number(rSpill.json['errorCode'])).toBe(205007);
        } else {
            expect(rSpill.status).toBe(200);
            tsSpill = Number((rSpill.json['result'] as Record<string, unknown>)['timeSequenceId']);
            expect(tsSpill).toBe((slotSec + 1) * 1000);
        }

        // Fresh second: offsets 0..997 occupied -> transfer main leg at +998 and second leg at +999 same second.
        const slotSec2 = slotSec + 10;
        sim.db.exec('BEGIN IMMEDIATE');
        try {
            for (let off = 0; off <= 997; off++) {
                sim.db.prepare(`INSERT INTO "transaction" (
                    "transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time",
                    "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount",
                    "hide_amount", "comment", "created_ip", "created_unix_time", "updated_unix_time"
                ) VALUES (?, ?, 0, 3, ?, ?, ?, 480, 1, 0, 0, 0, 0, 'slotfill2', '127.0.0.1', ?, ?)`).run(
                    String(600000 + off), sim.ids.uid, ids.expenseCategoryId, ids.cnyAccountId, slotSec2 * 1000 + off, slotSec2, slotSec2
                );
            }
            sim.db.exec('COMMIT');
        } catch (e) {
            sim.db.exec('ROLLBACK');
            throw e;
        }
        const rPair = await postSimAdd(mkBody({
            type: 4, categoryId: ids.transferCategoryId, time: slotSec2, sourceAmount: 50, destinationAccountId: ids.usdAccountId, destinationAmount: 50
        }));
        expect(rPair.status, JSON.stringify(rPair.json)).toBe(200);
        const pairRes = rPair.json['result'] as Record<string, unknown>;
        const mainMs = Number(pairRes['timeSequenceId']);
        expect(mainMs).toBe(slotSec2 * 1000 + 998);
        const legs = sim.db.prepare('SELECT "transaction_time", "type" FROM "transaction" WHERE "related_id" = ? OR "transaction_id" = ?').all(String(pairRes['id']), String(pairRes['id'])) as Array<{ transaction_time: number; type: number }>;
        const legTimes = legs.map(l => Number(l.transaction_time)).sort((a, b) => a - b);
        expect(legTimes).toEqual([slotSec2 * 1000 + 998, slotSec2 * 1000 + 999]);

        console.log(`[Z02 s5 slot boundary] +998 hit=${ts998 - baseMs} spill=${tsSpill !== null ? `${tsSpill - baseMs}ms (next second +0)` : '205007 capacity boundary'} transfer legs=[${legTimes.map(t => t - slotSec2 * 1000).join(',')}]`);
        console.log(`[Z02] scenario 5 done in ${Date.now() - t0}ms`);
    }, 180000);

    async function putChangeBatchAtKey(s3: S3Client, key: string, env: ChangeEnvelope): Promise<void> {
        await s3.putObject(key, JSON.stringify(env), { contentType: 'application/json' });
    }

    // =========================================================================
    // 6. D20 deterministic failure & D23 retry/abandon & before_balance_modification & TransactionEditScope
    // =========================================================================
    it('6. 确定性失败 failed → A09 重试(新seq沿用local_id)与放弃(Σ立减/清残留) + before_balance_modification 改时重试 + server_rejected 单次POST', async () => {
        const t0 = Date.now();
        await resetScenario('s6fail');
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;
        await runDaemonOnce();
        const phone = await createPhone('s6');

        // Sub-case A: category deleted on backend AFTER phone mirror -> 400 categoryNotFound -> failed -> retry with valid category.
        await phone.driver.query('SELECT 1'); // warm
        sim.db.prepare('UPDATE "transaction_category" SET "deleted" = 1 WHERE "category_id" = ?').run(ids.transportExpenseCategoryId);
        // Keep phone mirror unchanged (phone doesn't know yet) — create tx with that category locally.
        const bad1 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, { categoryId: ids.transportExpenseCategoryId, sourceAmount: 700, comment: 'bad-cat-retry', time: Math.floor(Date.now() / 1000) - 20 })
        });
        const sumWithBad1 = await computeLocalBalance(phone.driver, ids.cnyAccountId);
        await pushPhone(phone);
        await runDaemonOnce();

        expect(sim.db.prepare('SELECT COUNT(*) AS c FROM "transaction" WHERE "comment" = ?').get('bad-cat-retry')).toEqual({ c: 0 });
        const ledgerFail1 = readStateDbRows<{ status: string; code: string }>(
            'SELECT "status", "code" FROM "replay_ledger" WHERE "device_id" = ? AND "seq" = ?', [phone.deviceId, bad1.seq]
        );
        expect(ledgerFail1[0]?.status).toBe('failed');
        expect(await phone.s3.listObjects('outbox/' + phone.deviceId + '/')).toHaveLength(0); // outbox deleted by daemon
        const ackObjsFail = await phone.s3.listObjects('acks/' + phone.deviceId + '/');
        expect(ackObjsFail.length).toBe(1);

        const ackSummary1 = await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
        expect(ackSummary1.failedMarked).toBe(1);
        const failedRow = must((await phone.driver.query<{ status: string; last_error: string; local_id: string }>(
            'SELECT "status", "last_error", "local_id" FROM "outbox" WHERE "seq" = ?', [bad1.seq]
        ))[0], 'failedRow');
        expect(failedRow.status).toBe('failed');
        const lastErr1 = JSON.parse(failedRow.last_error) as { code: string; message: string };
        expect(lastErr1.code).toBe('server_rejected');
        expect(lastErr1.message).toBeTruthy();
        // Temp row X1 still exists and Σ still includes it.
        expect((await phone.driver.query('SELECT 1 FROM "transaction" WHERE "transaction_id" = ?', [bad1.localId])).length).toBe(1);
        expect(await computeLocalBalance(phone.driver, ids.cnyAccountId)).toBe(sumWithBad1);

        // User edits category & retries via A09.
        const { newSeq: retrySeq } = await retryFailedOutboxItem(phone.driver, bad1.seq, { categoryId: ids.expenseCategoryId });
        expect(retrySeq).toBeGreaterThan(bad1.seq);
        const obAfterRetry = await phone.driver.query<{ seq: number; status: string; local_id: string; pending_confirm: number }>(
            'SELECT "seq", "status", "local_id", "pending_confirm" FROM "outbox" WHERE "seq" IN (?, ?) ORDER BY "seq"', [bad1.seq, retrySeq]
        );
        const oldObRow = must(obAfterRetry.find(r => r.seq === bad1.seq), 'old ob');
        const newObRow = must(obAfterRetry.find(r => r.seq === retrySeq), 'new ob');
        expect(oldObRow.status).toBe('abandoned');
        expect(Number(oldObRow.pending_confirm)).toBe(1);
        expect(newObRow.local_id).toBe(bad1.localId); // new seq reuses old local_id

        await pushPhone(phone);
        await pushConfirm(phone.driver, phone.s3, { deviceId: phone.deviceId });
        await runDaemonOnce(); // replays new seq, consumes confirm (cleans old abandoned outbox/ack)
        await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
        expect((await phone.driver.query('SELECT 1 FROM "transaction" WHERE "transaction_id" = ?', [bad1.localId])).length).toBe(0);
        const serverRetried = sim.db.prepare('SELECT "transaction_id" FROM "transaction" WHERE "comment" = ?').all('bad-cat-retry');
        expect(serverRetried).toHaveLength(1);
        expect((await phone.driver.query('SELECT "status" FROM "outbox" WHERE "seq" = ?', [retrySeq]))[0]).toMatchObject({ status: 'acked' });
        // Restore category for later checks, then sync changes.
        sim.db.prepare('UPDATE "transaction_category" SET "deleted" = 0 WHERE "category_id" = ?').run(ids.transportExpenseCategoryId);

        // Sub-case B: another failed item -> abandon -> temp row deleted, Σ drops immediately, pushConfirm ignoredSeqs cleans bucket.
        sim.db.prepare('UPDATE "transaction_category" SET "deleted" = 1 WHERE "category_id" = ?').run(ids.transportExpenseCategoryId);
        const bad2 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, { categoryId: ids.transportExpenseCategoryId, sourceAmount: 950, comment: 'bad-cat-abandon', time: Math.floor(Date.now() / 1000) - 10 })
        });
        await pushPhone(phone);
        await runDaemonOnce();
        await pullAcks(phone.driver, phone.s3, { deviceId: phone.deviceId });
        // Simulate residual outbox reappearing in bucket so confirm ignoredSeqs cleanup is proven.
        const bad2Env = await fetchJsonObject<OutboxEnvelope>(phone.s3, relOutboxKey(phone.deviceId, bad2.seq)).catch(() => null);
        const residualKey = relOutboxKey(phone.deviceId, bad2.seq);
        if (!bad2Env) {
            await phone.s3.putObject(residualKey, JSON.stringify({
                v: 1, epoch: 1, deviceId: phone.deviceId, seq: bad2.seq, localId: bad2.localId,
                relatedLocalId: null, clientSessionId: 'residual-abandon-cs', createdAt: Math.floor(Date.now() / 1000),
                payloadHash: 'x', payload: { time: 1, comment: 'residual' }
            }), { contentType: 'application/json' });
        }
        const sumBeforeAbandon = await computeLocalBalance(phone.driver, ids.cnyAccountId);
        await abandonFailedOutboxItem(phone.driver, bad2.seq);
        expect(await computeLocalBalance(phone.driver, ids.cnyAccountId)).toBe((BigInt(sumBeforeAbandon) + 950n).toString()); // expense removed -> Σ increases by 950
        expect((await phone.driver.query('SELECT 1 FROM "transaction" WHERE "transaction_id" = ?', [bad2.localId])).length).toBe(0);
        expect((await phone.driver.query('SELECT "status", "pending_confirm" FROM "outbox" WHERE "seq" = ?', [bad2.seq]))[0]).toMatchObject({ status: 'abandoned', pending_confirm: 1 });

        const pcRes = await pushConfirm(phone.driver, phone.s3, { deviceId: phone.deviceId });
        expect(pcRes.sent).toBe(true);
        expect(pcRes.ignoredSeqs).toContain(bad2.seq);
        sim.db.prepare('UPDATE "transaction_category" SET "deleted" = 0 WHERE "category_id" = ?').run(ids.transportExpenseCategoryId);
        await runDaemonOnce();
        expect(await phone.s3.listObjects('confirm/')).toHaveLength(0);
        expect(await phone.s3.getObject(residualKey)).toBeNull();
        expect(await phone.s3.getObject(ackKey(phone.deviceId, bad2.seq))).toBeNull();

        // Converge phone after sub-cases A & B so mirror is aligned for sub-case C.
        await pullAndApplyChanges(phone.driver, phone.s3);
        await runDaemonOnce();
        await pullAndApplyChanges(phone.driver, phone.s3);

        // Sub-case C: before_balance_modification precheck -> 0 POST reaches backend -> retry at floor(modifyTimeSec)+1 -> success.
        await resetScenario('s6beforeMod');
        await runDaemonOnce();
        const phoneB = await createPhone('s6bm');
        const modifySec = Math.floor(Date.now() / 1000) - 60;
        // Insert MODIFY_BALANCE (type=1) on usdAccountId ('102', currently empty of tx) at modifySec via SQL with known transaction_time.
        const modMs = modifySec * 1000 + 123;
        sim.db.prepare(`INSERT INTO "transaction" (
            "transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time",
            "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount",
            "hide_amount", "comment", "created_ip", "created_unix_time", "updated_unix_time"
        ) VALUES ('950000001', ?, 0, 1, '0', ?, ?, 480, 10000, 0, ?, -20000, 0, 'mod-balance-init', '127.0.0.1', ?, ?)`)
            .run(ids.uid, ids.usdAccountId, modMs, ids.usdAccountId, modifySec, modifySec);
        sim.db.prepare('UPDATE "account" SET "balance" = -20000 WHERE "account_id" = ?').run(ids.usdAccountId);
        await runDaemonOnce(); // publishes MODIFY_BALANCE to changes
        await pullAndApplyChanges(phoneB.driver, phoneB.s3);

        const earlyTx = await createLocalTransaction(phoneB.driver, {
            payload: baseCreateInput(ids, {
                type: TYPE_EXPENSE, sourceAccountId: ids.usdAccountId, categoryId: ids.expenseCategoryId,
                sourceAmount: 500, comment: 'before-mod-tx', time: modifySec
            }),
            overrideLocalTimeSec: modifySec
        });
        await pushPhone(phoneB);
        sim.clearRequestsLog();
        await runDaemonOnce();
        // 0 add.json POSTs reached backend for this item (precheck FailWithoutPost).
        const addPostsForEarly = sim.requestsLog.filter(r => r.path === '/api/v1/transactions/add.json');
        expect(addPostsForEarly).toHaveLength(0);
        expect(sim.db.prepare('SELECT COUNT(*) AS c FROM "transaction" WHERE "comment" = ?').get('before-mod-tx')).toEqual({ c: 0 });

        await pullAcks(phoneB.driver, phoneB.s3, { deviceId: phoneB.deviceId });
        const bmOb = must((await phoneB.driver.query<{ status: string; last_error: string }>(
            'SELECT "status", "last_error" FROM "outbox" WHERE "seq" = ?', [earlyTx.seq]
        ))[0], 'bm outbox');
        expect(bmOb.status).toBe('failed');
        const bmErr = JSON.parse(bmOb.last_error) as { code: string; message: string };
        expect(bmErr.code).toBe('before_balance_modification');
        const mSug = /suggestedTimeSec=(\d+)/.exec(bmErr.message);
        const suggestedSec = mSug && mSug[1] ? Number(mSug[1]) : Math.floor(modMs / 1000) + 1;
        expect(suggestedSec).toBeGreaterThan(Math.floor(modMs / 1000));

        const retryBm = await retryFailedOutboxItem(phoneB.driver, earlyTx.seq, { time: suggestedSec });
        await pushPhone(phoneB);
        await pushConfirm(phoneB.driver, phoneB.s3, { deviceId: phoneB.deviceId });
        await runDaemonOnce();
        await pullAcks(phoneB.driver, phoneB.s3, { deviceId: phoneB.deviceId });
        const bmObAfter = must((await phoneB.driver.query<{ status: string; server_id: string | null }>(
            'SELECT "status", "server_id" FROM "outbox" WHERE "seq" = ?', [retryBm.newSeq]
        ))[0], 'bm ob after');
        expect(bmObAfter.status).toBe('acked');
        const bmServerId = must(bmObAfter.server_id, 'bm server id');
        const serverBmRow = must(sim.db.prepare('SELECT "transaction_time" FROM "transaction" WHERE "transaction_id" = ?').get(bmServerId) as { transaction_time: number } | undefined, 'server bm tx');
        const serverModRow = must(sim.db.prepare('SELECT "transaction_time" FROM "transaction" WHERE "transaction_id" = ?').get('950000001') as { transaction_time: number } | undefined, 'server mod row');
        expect(Number(serverBmRow.transaction_time)).toBeGreaterThan(Number(serverModRow.transaction_time));
        const localBmVo = await getTransactionVODetail(phoneB.driver, bmServerId);
        expect(Math.floor(Number(localBmVo?.timeSequenceId) / 1000)).toBe(Math.floor(Number(serverBmRow.transaction_time) / 1000));
        expect(sim.db.prepare('SELECT COUNT(*) AS c FROM "transaction" WHERE "comment" = ?').get('before-mod-tx')).toEqual({ c: 1 });

        // Sub-case D: TransactionEditScope restricted -> backend 400 override -> failed server_rejected, exactly 1 failed POST per seq.
        const scopeRule = harness.apiProxy.addResponseOverride(
            (method, pathname, bodyText) => method === 'POST' && pathname.includes('/transactions/add.json') && bodyText.includes('scope-reject-tx'),
            400,
            { success: false, errorCode: 205045, errorMessage: 'transaction date out of transaction edit scope' }
        );
        const scopeTx = await createLocalTransaction(phoneB.driver, {
            payload: baseCreateInput(ids, {
                sourceAccountId: ids.cnyAccountId, sourceAmount: 321, comment: 'scope-reject-tx', time: Math.floor(Date.now() / 1000) + 30
            })
        });
        await pushPhone(phoneB);
        harness.apiProxy.clearRequests();
        await runDaemonOnce();
        await runDaemonOnce(); // second cycle must NOT re-POST (ledger failed is final)
        const scopeAddCalls = harness.apiProxy.requests.filter(r => r.method === 'POST' && r.pathname.includes('/transactions/add.json'));
        expect(scopeAddCalls).toHaveLength(1);
        scopeRule.remove();
        await pullAcks(phoneB.driver, phoneB.s3, { deviceId: phoneB.deviceId });
        const scopeOb = must((await phoneB.driver.query<{ status: string; last_error: string }>(
            'SELECT "status", "last_error" FROM "outbox" WHERE "seq" = ?', [scopeTx.seq]
        ))[0], 'scope ob');
        expect(scopeOb.status).toBe('failed');
        expect((JSON.parse(scopeOb.last_error) as { code: string }).code).toBe('server_rejected');
        console.log(`[Z02] scenario 6 done in ${Date.now() - t0}ms`);
    }, 180000);

    // =========================================================================
    // 7. D26 local write gate & pushed_once concurrency interleave
    // =========================================================================
    it('7. D26 未推草稿改/删与类型切换 → pushOutbox 锁 pushed_once=1 后 PUT hold 期间改删被拒且 payload 不变 → 放行回放成功', async () => {
        const t0 = Date.now();
        await resetScenario('s7');
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;
        await runDaemonOnce();
        const phone = await createPhone('s7');

        const baseSec = Math.floor(Date.now() / 1000) - 50;
        const d1 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, { sourceAmount: 1000, tagIds: [ids.tagIds[0]!], time: baseSec, comment: 'draft1' })
        });
        const buildModify = (overrides: Partial<TransactionModifyRequest> & { id: string }): TransactionModifyRequest => ({
            type: TYPE_EXPENSE, categoryId: ids.expenseCategoryId, time: baseSec, utcOffset: 480,
            sourceAccountId: ids.cnyAccountId, destinationAccountId: '0', sourceAmount: 1000, destinationAmount: 0,
            hideAmount: false, tagIds: [ids.tagIds[0]!], pictureIds: [], comment: 'draft1', notes: '', ...overrides
        });
        const obIdentityBefore = must((await phone.driver.query<{ seq: number; client_session_id: string }>(
            'SELECT "seq", "client_session_id" FROM "outbox" WHERE "local_id" = ?', [d1.localId]
        ))[0], 'ob identity');

        // Modify amount/tags/notes, then non-transfer -> transfer, then transfer -> non-transfer.
        await modifyLocalDraft(phone.driver, buildModify({ id: d1.localId, sourceAmount: 1800, tagIds: [ids.tagIds[1]!], notes: '草稿改备注', comment: 'draft1-mod' }));
        await modifyLocalDraft(phone.driver, buildModify({
            id: d1.localId, type: TYPE_TRANSFER, categoryId: ids.transferCategoryId, destinationAccountId: ids.usdAccountId, destinationAmount: 1900, sourceAmount: 1900
        }));
        expect((await phone.driver.query('SELECT 1 FROM "transaction" WHERE "related_id" = ?', [d1.localId])).length).toBe(1);
        await modifyLocalDraft(phone.driver, buildModify({ id: d1.localId, type: TYPE_EXPENSE, sourceAmount: 2000 }));
        expect((await phone.driver.query('SELECT 1 FROM "transaction" WHERE "related_id" = ?', [d1.localId])).length).toBe(0);
        const obAfterEdits = must((await phone.driver.query<{ seq: number; client_session_id: string; payload: string }>(
            'SELECT "seq", "client_session_id", "payload" FROM "outbox" WHERE "local_id" = ?', [d1.localId]
        ))[0], 'ob after edits');
        expect(obAfterEdits.seq).toBe(obIdentityBefore.seq);
        expect(obAfterEdits.client_session_id).toBe(obIdentityBefore.client_session_id);
        expect(JSON.parse(obAfterEdits.payload)['sourceAmount']).toBe(2000);

        // Local delete draft -> physically removes outbox & mirror rows; 0 objects for this seq in bucket & confirm empty.
        await deleteLocalDraft(phone.driver, d1.localId);
        expect((await phone.driver.query('SELECT 1 FROM "outbox" WHERE "seq" = ?', [d1.seq])).length).toBe(0);
        expect(await phone.s3.getObject(relOutboxKey(phone.deviceId, d1.seq))).toBeNull();
        expect(await phone.s3.listObjects('confirm/')).toHaveLength(0);
        expect(await phone.s3.listObjects('outbox/')).toHaveLength(0);

        // Second draft for pushed_once hold interleaving.
        const d2 = await createLocalTransaction(phone.driver, {
            payload: baseCreateInput(ids, { sourceAmount: 777, tagIds: [ids.tagIds[2]!], time: baseSec + 3, comment: 'd2-hold', notes: 'keep-payload' })
        });
        const s3Hold = harness.s3Proxy.addHoldRule(
            (method, pathname) => method === 'PUT' && pathname.includes(`/outbox/${phone.deviceId}/`) && pathname.endsWith(`/${String(d2.seq).padStart(12, '0')}.json`),
            { mode: 'before_forward' }
        );
        const pushPromise = pushOutbox(phone.driver, phone.s3, { deviceId: phone.deviceId, epoch: await epochOf(phone) });
        await s3Hold.waitForHit();

        // Transaction 1 already committed pushed_once=1 BEFORE PUT hit network; draft now locked.
        const lockedRow = must((await phone.driver.query<{ status: string; pushed_once: number; payload: string; payload_hash: string }>(
            'SELECT "status", "pushed_once", "payload", "payload_hash" FROM "outbox" WHERE "seq" = ?', [d2.seq]
        ))[0], 'locked row');
        expect(Number(lockedRow.pushed_once)).toBe(1);
        expect(lockedRow.status).toBe('pending');
        const payloadBeforeAttempt = lockedRow.payload;

        for (const fn of [
            () => modifyLocalDraft(phone.driver, buildModify({ id: d2.localId, sourceAmount: 9999, comment: 'hack-while-pushing' })),
            () => deleteLocalDraft(phone.driver, d2.localId)
        ]) {
            let caught: unknown = null;
            try { await fn(); } catch (e) { caught = e; }
            expect(caught, 'expected DRAFT_NOT_EDITABLE rejection').not.toBeNull();
            expect((caught as { code?: string }).code).toBe(DRAFT_NOT_EDITABLE);
        }
        const afterAttempt = must((await phone.driver.query<{ payload: string; payload_hash: string }>(
            'SELECT "payload", "payload_hash" FROM "outbox" WHERE "seq" = ?', [d2.seq]
        ))[0], 'after attempt');
        expect(afterAttempt.payload).toBe(payloadBeforeAttempt);
        expect(afterAttempt.payload_hash).toBe(lockedRow.payload_hash);
        const txAmt = await phone.driver.query<{ amount: number }>('SELECT "amount" FROM "transaction" WHERE "transaction_id" = ?', [d2.localId]);
        expect(Number(must(txAmt[0], 'txAmt').amount)).toBe(777);

        s3Hold.release();
        const pushRes = await pushPromise;
        expect(pushRes.pushed).toEqual([d2.seq]);
        expect(pushRes.failedPut).toEqual([]);

        // Verify exact key + same payload bytes reached bucket.
        const obEnvelope = await fetchJsonObject<OutboxEnvelope>(phone.s3, relOutboxKey(phone.deviceId, d2.seq));
        expect(obEnvelope.payloadHash).toBe(lockedRow.payload_hash);
        expect(JSON.stringify(obEnvelope.payload)).toBe(canonicalJson(JSON.parse(payloadBeforeAttempt)));

        await convergeWithDaemon(phone, 's7-final');
        console.log(`[Z02] scenario 7 done in ${Date.now() - t0}ms`);
    }, 180000);

    // =========================================================================
    // 8. D27 offline picture staging -> daemon upload+link -> re-key & offline_picture_cache & 3-layer history rule
    // =========================================================================
    it('8. D27 Mac 关机离线传图 → 本地 memory:// 预览 → 暂存图先于信封上桶 → Mac 恢复 daemon 搬图关联无孤儿/清暂存 → 本地缓存与历史三层规则', async () => {
        const t0 = Date.now();
        await resetScenario('s8');
        const sim = must(harness.sim, 'sim');
        const ids = sim.ids;
        await runDaemonOnce();
        const phone = await createPhone('s8');
        const driver = phone.driver;
        const platform = phone.platform;

        // Draft picture pool + A26 write routes (uploadTransactionPicture + addTransaction).
        const { createPictureWriteRoutes } = await import('../../adapter/pictureWriteRoutes.ts');
        const pool = createDraftPicturePool(platform, { getDriver: () => driver, deviceId: phone.deviceId });
        const picRoutes = createPictureWriteRoutes({ getDriver: () => driver, pool });

        // Simulate Mac backend API completely unreachable for phone (503 override on Mac API, S3 unaffected).
        let macApiDown = true;
        const macDownRule = harness.apiProxy.addResponseOverride(
            () => macApiDown,
            503,
            { success: false, errorCode: 200001, errorMessage: 'mac offline simulated' }
        );

        harness.clearPostLog();
        const picBytes1 = new TextEncoder().encode('fake-jpeg-picture-1-bytes-ebk-e2e');
        const picBytes2 = new TextEncoder().encode('fake-jpeg-picture-2-bytes-ebk-e2e-longer');
        const picBytes3 = new TextEncoder().encode('fake-jpeg-picture-3-bytes-ebk-e2e-third');
        const up1 = await picRoutes.uploadTransactionPicture({ pictureFile: picBytes1 });
        const up2 = await picRoutes.uploadTransactionPicture({ pictureFile: picBytes2 });
        const up3 = await picRoutes.uploadTransactionPicture({ pictureFile: picBytes3 });
        expect(up1.pictureId.startsWith('draftpic:')).toBe(true);
        expect(up1.originalUrl.startsWith('memory://')).toBe(true);

        const localPictureResolver = createPictureResolver({
            driver,
            platform,
            isMacPictureFetchAvailable: () => false,
            fetchServerPictureUrls: async () => null
        });
        const writeRoutes = createWriteRoutes({
            getDriver: () => driver,
            pool,
            platform,
            resolvePictures: txId => localPictureResolver.resolvePicturesForMain(txId)
        });

        const baseSec = Math.floor(Date.now() / 1000) - 25;
        const voExpense = await writeRoutes.addTransaction(baseCreateInput(ids, {
            sourceAmount: 1234, pictureIds: [up1.pictureId], comment: 'pic-expense', time: baseSec
        }));
        const voTransfer = await writeRoutes.addTransaction(baseCreateInput(ids, {
            type: TYPE_TRANSFER, categoryId: ids.transferCategoryId,
            sourceAccountId: ids.cnyAccountId, destinationAccountId: ids.usdAccountId,
            sourceAmount: 4321, destinationAmount: 4321,
            pictureIds: [up2.pictureId, up3.pictureId], comment: 'pic-transfer', time: baseSec + 2
        }));

        // Immediate local preview via memory:// URIs and ZERO backend network calls.
        for (const vo of [voExpense, voTransfer]) {
            const pics = (vo as { pictures?: Array<{ pictureId: string; originalUrl: string }> }).pictures ?? [];
            expect(pics.length).toBeGreaterThan(0);
            for (const p of pics) expect(p.originalUrl.startsWith('memory://')).toBe(true);
        }
        expect(harness.postLog()).toHaveLength(0);
        expect(macApiDown).toBe(true);

        // pushOutbox while Mac backend API down: staging pictures & outbox envelopes still go to S3.
        await pushPhone(phone);
        const stagingKeys = await phone.s3.listObjects('staging_pictures/');
        expect(stagingKeys).toHaveLength(3);
        const outboxListed = await phone.s3.listObjects('outbox/');
        expect(outboxListed).toHaveLength(2);


        const outboxRowsLocal = await phone.driver.query<{ seq: number; local_id: string; payload_hash: string; offline_pictures_json: string }>(
            'SELECT "seq", "local_id", "payload_hash", "offline_pictures_json" FROM "outbox" ORDER BY "seq" ASC'
        );
        const seqExpense = must(outboxRowsLocal.find(r => r.local_id === voExpense.id), 'seqExpense').seq;
        const seqTransfer = must(outboxRowsLocal.find(r => r.local_id === voTransfer.id), 'seqTransfer').seq;
        const obEnvExpense = await fetchJsonObject<OutboxEnvelope>(phone.s3, relOutboxKey(phone.deviceId, seqExpense));
        const obEnvTransfer = await fetchJsonObject<OutboxEnvelope>(phone.s3, relOutboxKey(phone.deviceId, seqTransfer));
        for (const [env, expectedCount, expectedHashes] of [
            [obEnvExpense, 1, [sha256HexSync(picBytes1)]],
            [obEnvTransfer, 2, [sha256HexSync(picBytes2), sha256HexSync(picBytes3)]]
        ] as Array<[OutboxEnvelope, number, string[]]>) {
            expect(env.payload['pictureIds']).toEqual([]);
            expect(env.offlinePictures).toHaveLength(expectedCount);
            expect(env.offlinePictures?.map(p => p.sha256)).toEqual(expectedHashes);
            const stagingPutIndices: number[] = [];
            for (const ref of env.offlinePictures ?? []) {
                expect(Object.keys(ref).sort()).toEqual(['clientSessionId', 'ext', 'key', 'sha256']);
                const stagedObj = await phone.s3.getObject(ref.key);
                expect(stagedObj).not.toBeNull();
                expect(sha256HexSync(must(stagedObj, ref.key).body)).toBe(ref.sha256);
                for (const [idx, req] of harness.s3Proxy.requests.entries()) {
                    if (req.method === 'PUT' && req.pathname.endsWith(`/${ref.key}`)) stagingPutIndices.push(idx);
                }
            }
            const envKey = relOutboxKey(phone.deviceId, env.seq);
            let envPutIdx = -1;
            harness.s3Proxy.requests.forEach((req, idx) => {
                if (req.method === 'PUT' && req.pathname.endsWith(`/${envKey}`)) envPutIdx = idx;
            });
            expect(stagingPutIndices.length).toBe(expectedCount);
            expect(envPutIdx).toBeGreaterThan(0);
            expect(Math.max(...stagingPutIndices)).toBeLessThan(envPutIdx); // every staging PUT precedes THIS envelope PUT
        }

        // Restore Mac reachability; run daemon with after_response holds on each add.json so we inspect in_flight finalPayload live.
        macApiDown = false;
        macDownRule.remove();
        await pushPhone(phone); // idempotent re-push for any not-yet-pushed items (none expected here)

        const holdExpense = harness.apiProxy.addHoldRule(
            (method, pathname, body) => method === 'POST' && pathname.endsWith('/transactions/add.json') && body.includes('"pic-expense"'),
            { mode: 'after_response' }
        );

        const daemonProc = spawn(daemonBin, ['--config', currentConfigPath, '--once'], {
            cwd: REPO_ROOT,
            env: cleanDaemonEnv(),
            stdio: ['ignore', 'pipe', 'pipe']
        });
        liveChildren.add(daemonProc);
        let daemonStderr = '';
        daemonProc.stderr?.on('data', (c: Buffer | string) => { daemonStderr += c.toString(); });
        const daemonDone = new Promise<number>((resolve, reject) => {
            daemonProc.once('error', reject);
            daemonProc.once('close', code => resolve(code ?? -1));
        });

        try {
            await holdExpense.waitForHit();
        } catch (err) {
            try { daemonProc.kill('SIGKILL'); } catch { /* ignore */ }
            await daemonDone.catch(() => -1);
            liveChildren.delete(daemonProc);
            console.error('[Z02 s8 diag] daemonStderr:', daemonStderr);
            console.error('[Z02 s8 diag] sim requests:', JSON.stringify(sim.allRequestsLog.map(r => ({ path: r.path, status: r.statusCode, body: r.body ? JSON.stringify(r.body).slice(0, 200) : null }))));
            console.error('[Z02 s8 diag] proxy add calls:', JSON.stringify(harness.apiProxy.requests.map(r => ({ method: r.method, pathname: r.pathname, status: r.statusCode, snippet: r.bodyText.slice(0, 160) }))));
            console.error('[Z02 s8 diag] ledger:', JSON.stringify(readStateDbRows('SELECT "seq", "status", "code", "error_message" FROM "replay_ledger"')), 'inflight:', JSON.stringify(readStateDbRows('SELECT "seq", "stage", "state", "last_error" FROM "in_flight"')));
            throw err;
        }
        const inFlightRows = readStateDbRows<{ seq: number; stage: string; payload_json: string; payload_hash: string }>(
            'SELECT "seq", "stage", "payload_json", "payload_hash" FROM "in_flight" WHERE "device_id" = ? ORDER BY "seq"',
            [phone.deviceId]
        );
        expect(inFlightRows).toHaveLength(2);
        for (const inf of inFlightRows) {
            const finalPayload = JSON.parse(inf.payload_json) as Record<string, unknown>;
            const picIds = finalPayload['pictureIds'] as string[];
            expect(Array.isArray(picIds)).toBe(true);
            expect(picIds.length).toBe(inf.seq === seqExpense ? 1 : 2);
            expect(inf.payload_hash).toBe(sha256HexSync(inf.payload_json));
            // Outer envelope in bucket still has pictureIds=[] and its ORIGINAL payloadHash matching local outbox.
            const outer = await fetchJsonObject<OutboxEnvelope>(phone.s3, relOutboxKey(phone.deviceId, inf.seq));
            expect(outer.payload['pictureIds']).toEqual([]);
            expect(outer.payloadHash).toBe(inf.seq === seqExpense ? obEnvExpense.payloadHash : obEnvTransfer.payloadHash);
            expect(outer.payloadHash).not.toBe(inf.payload_hash); // finalPayload hash differs from outer (pictureIds filled)
        }
        // Ordered pictureIds on transfer finalPayload matches uploaded pic2 then pic3 order.
        const infTransferRow = must(inFlightRows.find(r => r.seq === seqTransfer), 'inf transfer');
        const finalPicsOrder = (JSON.parse(infTransferRow.payload_json) as { pictureIds: string[] }).pictureIds;
        expect(finalPicsOrder).toEqual([...finalPicsOrder].sort((a, b) => Number(a) - Number(b))); // pic2 allocated before pic3

        holdExpense.release();
        const daemonCode = await daemonDone;
        liveChildren.delete(daemonProc);
        expect(daemonCode, `daemon stderr: ${daemonStderr}`).toBe(0);

        // ② staging_pictures cleaned up by daemon; in_flight cleaned.
        expect(await phone.s3.listObjects('staging_pictures/')).toHaveLength(0);
        expect(readStateDbRows('SELECT * FROM "in_flight" WHERE "device_id" = ?', [phone.deviceId])).toHaveLength(0);

        // Server transaction IDs from acks (Y1 for expense & transfer main leg).
        const ackSummary8 = await pullAcks(driver, phone.s3, { deviceId: phone.deviceId });
        expect(ackSummary8.rekeyed).toBe(2);
        await pushConfirm(driver, phone.s3, { deviceId: phone.deviceId });
        await pullAndApplyChanges(driver, phone.s3);
        await runDaemonOnce();
        await pullAndApplyChanges(driver, phone.s3);
        await assertBucketSyncPrefixesEmpty();

        const ob8 = await driver.query<{ seq: number; server_id: string }>('SELECT "seq", "server_id" FROM "outbox" WHERE "seq" IN (?, ?) ORDER BY "seq"', [seqExpense, seqTransfer]);
        const serverExpId = must(ob8.find(r => r.seq === seqExpense), 'serverExp seq').server_id;
        const serverTransferId = must(ob8.find(r => r.seq === seqTransfer), 'serverTransfer seq').server_id;

        // ③ transaction_picture_info rows on backend: transaction_id == main leg Y1 (no transaction_id=0 orphans).
        const serverPicInfos = sim.db.prepare(
            'SELECT "picture_id", "transaction_id", "picture_extension" FROM "transaction_picture_info" WHERE "transaction_id" IN (?, ?) ORDER BY "picture_id"'
        ).all(serverExpId, serverTransferId) as Array<{ picture_id: number; transaction_id: number; picture_extension: string }>;
        expect(serverPicInfos).toHaveLength(3);
        for (const p of serverPicInfos) {
            expect(Number(p.transaction_id)).not.toBe(0);
            expect([serverExpId, serverTransferId]).toContain(String(p.transaction_id));
        }
        const orphans = sim.db.prepare('SELECT COUNT(*) AS c FROM "transaction_picture_info" WHERE "transaction_id" = 0').get() as { c: number };
        expect(Number(orphans.c)).toBe(0);

        // Local transaction_picture_info matches backend; offline_picture_cache maps to local cached URIs (no re-download of own photos).
        const localPicInfos = await readCanonicalTable(driver, 'transaction_picture_info');
        const serverQ = simRunner(sim.db);
        const serverPicMap = await readCanonicalTable(serverQ, 'transaction_picture_info');
        for (const [pk, sRow] of serverPicMap) {
            expect(localPicInfos.get(pk)).toEqual(sRow);
        }
        const cacheRows = await driver.query<{ picture_id: string; local_file_uri: string }>('SELECT CAST("picture_id" AS TEXT) AS "picture_id", "local_file_uri" FROM "offline_picture_cache"');
        expect(cacheRows.length).toBe(3);

        // ④ Local preview after re-key still shows local cached URI (Layer 1 local or Layer 2 offline_picture_cache) with 0 Mac network.
        const localResolverAfterAck = createPictureResolver({
            driver,
            platform,
            isMacPictureFetchAvailable: () => false,
            fetchServerPictureUrls: async () => { throw new Error('should NOT fetch Mac pictures for cached offline photos'); }
        });
        for (const mainId of [serverExpId, serverTransferId]) {
            const resolved = await localResolverAfterAck.resolvePicturesForMain(mainId);
            expect(resolved).toBeDefined();
            for (const p of resolved ?? []) expect(p.originalUrl.startsWith('memory://')).toBe(true);
        }

        // ⑤ Three-layer rule for HISTORICAL pictures with NO offline_picture_cache entry:
        // Create a historical picture + transaction directly on backend via Sim upload + Sim add.json, sync to phone.
        const histFile = buildMultipartFile('pic-hist-bytes-1234567890', 'hist.jpg');
        const upHistResp = await fetch(`${sim.url}/api/v1/transaction/pictures/upload.json`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${sim.token}`, 'Content-Type': histFile.contentType },
            body: histFile.body.slice().buffer
        });
        const histUpJson = (await upHistResp.json()) as { result?: { pictureId?: string } };
        const histPicId = must(histUpJson.result?.pictureId, 'histPicId');
        const histTxResp = await fetch(`${sim.url}/api/v1/transactions/add.json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${sim.token}`, 'X-Timezone-Offset': '480' },
            body: JSON.stringify({
                type: 3, categoryId: ids.expenseCategoryId, time: Math.floor(Date.now() / 1000) - 12, utcOffset: 480,
                sourceAccountId: ids.cnyAccountId, sourceAmount: 66, tagIds: [], pictureIds: [histPicId], comment: 'hist-pic-tx'
            })
        });
        expect(histTxResp.status).toBe(200);
        const histTxJson = (await histTxResp.json()) as { result?: { id?: string } };
        const histServerTxId = must(histTxJson.result?.id, 'histServerTxId');
        await runDaemonOnce();
        await pullAndApplyChanges(driver, phone.s3);

        // Fresh platform / fresh resolver with no cached online URLs; macReachable=false and NO session -> 0 network requests & pictures omitted.
        let phoneTransportCalls = 0;
        const trackingTransport = async (url: string, init?: RequestInit): Promise<Response> => {
            phoneTransportCalls++;
            assertLoopbackNonProdUrl(url, 'phone mac transport');
            return fetch(url, init);
        };
        const platformHist = createMemoryPlatform();
        const resolverOffline = createPictureResolver({
            driver,
            platform: platformHist,
            isMacPictureFetchAvailable: () => false,
            fetchServerPictureUrls: createServerPictureUrlFetcher(platformHist, trackingTransport, { ttlMs: 0 })
        });
        const voHistOffline = await getTransactionVODetail(driver, histServerTxId, {
            resolvePictures: id => resolverOffline.resolvePicturesForMain(id)
        });
        expect(voHistOffline).not.toBeNull();
        expect(voHistOffline?.pictures).toBeUndefined();
        expect(phoneTransportCalls).toBe(0);

        // Also with macReachable=false on real availability checker + session present: still no /transactions/get.json or picture URL fetch when offline check fails.
        let macReachable = false;
        const gatedUrls: string[] = [];
        const gatedTransport = async (url: string, init?: RequestInit): Promise<Response> => {
            phoneTransportCalls++;
            gatedUrls.push(url);
            assertLoopbackNonProdUrl(url, 'gated mac transport');
            if (!macReachable) throw new Error('simulated mac offline');
            return fetch(url, init);
        };
        await setMacViewSession(platformHist, { baseUrl: harness.apiProxyUrl, token: sim.token });
        const availability = createMacPictureAvailability(platformHist, gatedTransport, { ttlMs: 0, baseUrl: harness.apiProxyUrl, probeTimeoutMs: 2000 });
        const freshResolverOffline = createPictureResolver({
            driver,
            platform: platformHist,
            isMacPictureFetchAvailable: () => availability.isMacPictureFetchAvailable(),
            fetchServerPictureUrls: createServerPictureUrlFetcher(platformHist, gatedTransport, { ttlMs: 0, timeoutMs: 2000 })
        });
        phoneTransportCalls = 0;
        const voMacDown = await getTransactionVODetail(driver, histServerTxId, {
            resolvePictures: id => freshResolverOffline.resolvePicturesForMain(id)
        });
        expect(voMacDown?.pictures).toBeUndefined();
        // At most 1 reachability probe attempt (which fails locally in transport), and 0 transaction URL fetches.
        expect(phoneTransportCalls).toBeLessThanOrEqual(1);
        expect(gatedUrls.filter(u => u.includes('transactions/get.json'))).toHaveLength(0);

        // Turn macReachable=true with valid macSession -> VO pictures returns server-provided originalUrl verbatim.
        macReachable = true;
        const freshResolverOnline = createPictureResolver({
            driver,
            platform: platformHist,
            isMacPictureFetchAvailable: () => availability.isMacPictureFetchAvailable(),
            fetchServerPictureUrls: createServerPictureUrlFetcher(platformHist, gatedTransport, { ttlMs: 0, timeoutMs: 5000 })
        });
        const voMacUp = await getTransactionVODetail(driver, histServerTxId, {
            resolvePictures: id => freshResolverOnline.resolvePicturesForMain(id)
        });
        expect(voMacUp?.pictures).toBeDefined();
        expect(voMacUp?.pictures).toHaveLength(1);
        const histOriginalUrl = voMacUp?.pictures?.[0]?.originalUrl;
        if (isDockerMode) {
            // Real backend only derives media ?token= for NORMAL web sessions, never for API tokens.
            const picUrl = new URL(must(histOriginalUrl, 'histOriginalUrl'));
            expect(picUrl.pathname).toBe(`/pictures/${histPicId}.jpg`);
            expect(picUrl.searchParams.get('token')).toBeNull();
        } else {
            expect(histOriginalUrl).toBe(`${sim.url}/pictures/${encodeURIComponent(histPicId)}?token=server-generated`);
        }

        // Ensure 10-table convergence on full mirror (all mirror rows incl. historical tx & pictures).
        await pullAndApplyChanges(driver, phone.s3);
        await assertFullConvergence(phone, 's8-final');
        console.log(`[Z02] scenario 8 done in ${Date.now() - t0}ms`);
    }, 180000);
});

function buildMultipartFile(content: string, filename: string): { body: Uint8Array; contentType: string } {
    const boundary = '----ebkE2EBoundary42';
    const enc = new TextEncoder();
    const head = new Uint8Array(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="picture"; filename="${filename}"\r\nContent-Type: image/jpeg\r\n\r\n`));
    const bodyBytes = enc.encode(content);
    const tail = new Uint8Array(enc.encode(`\r\n--${boundary}--\r\n`));
    const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(head.length + bodyBytes.length + tail.length));
    bytes.set(head, 0);
    bytes.set(bodyBytes, head.length);
    bytes.set(tail, head.length + bodyBytes.length);
    return { body: bytes, contentType: `multipart/form-data; boundary=${boundary}` };
}
