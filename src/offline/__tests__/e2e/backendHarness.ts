/**
 * Unified E2E test bench: controllable HTTP reverse proxy, `BackendHarness` factories and
 * `fake-s3` child-process manager (task Z01).
 *
 * Red lines enforced here:
 * - Every listen socket binds loopback (`127.0.0.1`), ephemeral port by default.
 * - Proxy targets must be loopback URLs and NEVER port `8081` (production mapping).
 * - `createDockerHarness` only manages containers named `ebk-spike-*` / `ebk-e2e-*`.
 * - `fake-s3` children are killed (`SIGKILL`) and reaped (awaiting process `'close'`) on
 *   `stop()` / `dispose()`; temporary directories are removed via `fs.rmSync` (no shell `rm -rf`).
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess, ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createS3Client } from '../../sync/s3Client.ts';
import type { S3Client, S3ClientConfig } from '../../sync/s3Types.ts';
import {
    DEFAULT_SIM_TOKEN,
    startLocalBackendSim
} from './localBackendSim.ts';
import type { LocalBackendSim, LocalBackendSimOptions } from './localBackendSim.ts';

export const DEFAULT_FAKE_S3_ACCESS_KEY = 'test-ak';
export const DEFAULT_FAKE_S3_SECRET_KEY = 'test-sk';
export const DEFAULT_FAKE_S3_BUCKET = 'test-bucket';
export const DEFAULT_FAKE_S3_PAGE_SIZE = 2;
export const PRODUCTION_PORT = 8081;

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const SYNC_DAEMON_DIR = path.join(REPO_ROOT, 'sync-daemon');

/** Assert a URL points at loopback and NOT production port 8081; throws otherwise. */
export function assertLoopbackNonProdUrl(rawUrl: string, label = 'url'): URL {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error(`${label}: invalid URL "${rawUrl}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`${label}: only http(s) URLs allowed, got "${parsed.protocol}"`);
    }
    const host = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
    const isLoopback = host === 'localhost' || host === '::1' || host.startsWith('127.');
    if (!isLoopback) {
        throw new Error(`${label}: refusing non-loopback host "${parsed.hostname}"`);
    }
    if (parsed.port === String(PRODUCTION_PORT)) {
        throw new Error(`${label}: refusing production port ${PRODUCTION_PORT}`);
    }
    return parsed;
}

/** Check whether an OS process id is currently alive (ESRCH -> false). */
export function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return code === 'EPERM';
    }
}

function sha256Hex(buf: Buffer): string {
    return createHash('sha256').update(buf).digest('hex');
}

// ============================================================================
// Controllable HTTP reverse proxy
// ============================================================================

export type ProxyRequestMatcher = ((method: string, path: string, bodyText: string) => boolean) | string;

export type HoldMode = 'before_forward' | 'after_response';

export interface StartControllableProxyOptions {
    /** Bind port (default `0` ephemeral loopback port). Must not be `8081`. */
    port?: number;
}

export interface ProxyRequestRecord {
    method: string;
    /** Raw path + query as received on the wire. */
    path: string;
    /** Raw URL path without query string. */
    pathname: string;
    bodyText: string;
    bodyBuffer: Buffer;
    /** Hex sha256 of raw body bytes (exact for binary/gzip S3 payloads). */
    bodySha256: string;
    headers: Record<string, string | string[] | undefined>;
    startedAt: number;
    /** Upstream/override HTTP status once response is known. */
    statusCode?: number;
}

export interface HoldRuleOptions {
    /**
     * `'after_response'` (default): forward to backend immediately; once backend responds
     * (write already committed), hold the response from the client until `release()`.
     * `'before_forward'`: hold before sending anything to the backend; backend has NOT seen
     * the request until `release()`.
     */
    mode?: HoldMode;
}

export interface HoldHandle {
    /** Resolves when a matching request has been intercepted (for `after_response`, backend already responded). */
    waitForHit(timeoutMs?: number): Promise<void>;
    /** Alias of `waitForHit` (matches internal holdRules wording). */
    waitUntilFired(timeoutMs?: number): Promise<void>;
    fired(): boolean;
    /** Disable this rule for future requests and release all currently held requests. */
    release(): void;
    /** Disable this rule and release currently held requests (no hang on close). */
    cancelHold(): void;
}

export interface RemovableRuleHandle {
    remove(): void;
}

export interface ControllableProxy {
    url: string;
    port: number;
    targetUrl: string;
    requests: ProxyRequestRecord[];
    addHoldRule(match: ProxyRequestMatcher, options?: HoldRuleOptions | HoldMode): HoldHandle;
    addResponseOverride(
        match: ProxyRequestMatcher,
        status: number,
        body?: unknown,
        headers?: Record<string, string>
    ): RemovableRuleHandle;
    addSocketDestroy(match: ProxyRequestMatcher): RemovableRuleHandle;
    addDelayRule(match: ProxyRequestMatcher, delayMs: number): RemovableRuleHandle;
    clearRules(): void;
    clearRequests(): void;
    close(): Promise<void>;
}

type MatchFn = (method: string, pathname: string, fullPath: string, bodyText: string) => boolean;

function toMatchFn(matcher: ProxyRequestMatcher): MatchFn {
    if (typeof matcher === 'string') {
        const needle = matcher;
        return (_method, pathname, fullPath) => pathname.includes(needle) || fullPath.includes(needle);
    }
    return (method, pathname, _fullPath, bodyText) => matcher(method, pathname, bodyText);
}

function matches(m: MatchFn, method: string, pathname: string, fullPath: string, bodyText: string): boolean {
    try {
        return Boolean(m(method, pathname, fullPath, bodyText));
    } catch {
        return false;
    }
}

interface InternalHoldRule {
    match: MatchFn;
    mode: HoldMode;
    active: boolean;
    hit: boolean;
    hitPromise: Promise<void>;
    notifyHit: () => void;
    pendingReleases: Set<() => void>;
}

interface OverrideRule {
    match: MatchFn;
    status: number;
    bodyBuffer: Buffer;
    headers?: Record<string, string>;
}

interface SocketDestroyRule {
    match: MatchFn;
}

interface DelayRule {
    match: MatchFn;
    delayMs: number;
}

const HOP_BY_HOP_HEADERS = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'trailer-encoding', 'transfer-encoding', 'upgrade'
]);

function cleanForwardHeaders(headers: IncomingMessage['headers'], bodyLength: number): Record<string, string | number | string[]> {
    const out: Record<string, string | number | string[]> = {};
    for (const [key, value] of Object.entries(headers)) {
        const lk = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk) || lk === 'content-length' || value === undefined) {
            continue;
        }
        // Preserve original Host header so SigV4 `host` signature stays valid through the proxy.
        out[lk] = value;
    }
    out['content-length'] = bodyLength;
    return out;
}

function cleanResponseHeaders(headers: http.IncomingHttpHeaders): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(headers)) {
        const lk = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lk) || lk === 'content-length' || value === undefined) {
            continue;
        }
        out[key] = value;
    }
    return out;
}

interface UpstreamResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

export async function startControllableProxy(
    targetUrl: string,
    opts: StartControllableProxyOptions = {}
): Promise<ControllableProxy> {
    const target = assertLoopbackNonProdUrl(targetUrl, 'startControllableProxy targetUrl');
    const port = opts.port ?? 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535 || port === PRODUCTION_PORT) {
        throw new Error(`startControllableProxy: invalid port ${port}`);
    }

    const holdRules: InternalHoldRule[] = [];
    const overrideRules: OverrideRule[] = [];
    const socketDestroyRules: SocketDestroyRule[] = [];
    const delayRules: DelayRule[] = [];
    const requests: ProxyRequestRecord[] = [];
    const openSockets = new Set<import('node:net').Socket>();
    let closed = false;

    const releaseRule = (rule: InternalHoldRule): void => {
        rule.active = false;
        const releases = Array.from(rule.pendingReleases);
        rule.pendingReleases.clear();
        for (const releaseOne of releases) {
            releaseOne();
        }
    };

    const forwardUpstream = (method: string, rawPathAndQuery: string, body: Buffer, headers: IncomingMessage['headers']): Promise<UpstreamResponse> => {
        return new Promise<UpstreamResponse>((resolve, reject) => {
            const basePath = target.pathname.replace(/\/+$/, '');
            const upstreamReq = http.request(
                {
                    protocol: target.protocol,
                    hostname: target.hostname,
                    port: target.port,
                    method,
                    path: `${basePath}${rawPathAndQuery}`,
                    headers: cleanForwardHeaders(headers, body.length)
                },
                upstreamRes => {
                    const chunks: Buffer[] = [];
                    upstreamRes.on('data', (chunk: Buffer | string) => {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    });
                    upstreamRes.on('end', () => {
                        resolve({
                            status: upstreamRes.statusCode ?? 502,
                            headers: upstreamRes.headers,
                            body: Buffer.concat(chunks)
                        });
                    });
                    upstreamRes.on('error', reject);
                }
            );
            upstreamReq.on('error', reject);
            if (body.length > 0) {
                upstreamReq.write(body);
            }
            upstreamReq.end();
        });
    };

    const sendUpstreamResponse = (res: ServerResponse, upstream: UpstreamResponse): void => {
        if (res.writableEnded || res.destroyed) {
            return;
        }
        const outHeaders = cleanResponseHeaders(upstream.headers);
        if (upstream.status !== 204 && upstream.status !== 304) {
            outHeaders['Content-Length'] = String(upstream.body.length);
        }
        res.writeHead(upstream.status, outHeaders);
        if (upstream.status === 204 || upstream.status === 304 || upstream.body.length === 0) {
            res.end();
        } else {
            res.end(upstream.body);
        }
    };

    const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    const handler = (req: IncomingMessage, res: ServerResponse): void => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        req.on('error', () => {
            // Client went away; ignore errors during teardown.
        });
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            const method = req.method ?? 'GET';
            const rawUrl = req.url ?? '/';
            const qIdx = rawUrl.indexOf('?');
            const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
            const fullPath = rawUrl;
            const bodyText = body.toString('utf8');

            const record: ProxyRequestRecord = {
                method,
                path: fullPath,
                pathname,
                bodyText,
                bodyBuffer: body,
                bodySha256: sha256Hex(body),
                headers: { ...req.headers },
                startedAt: Date.now()
            };
            requests.push(record);

            let clientGone = false;
            res.on('close', () => {
                if (!res.writableEnded) {
                    clientGone = true;
                }
            });

            void (async () => {
                try {
                    for (const rule of socketDestroyRules) {
                        if (matches(rule.match, method, pathname, fullPath, bodyText)) {
                            record.statusCode = 0;
                            req.socket.destroy();
                            return;
                        }
                    }

                    for (const rule of overrideRules) {
                        if (matches(rule.match, method, pathname, fullPath, bodyText)) {
                            record.statusCode = rule.status;
                            const outHeaders: Record<string, string | number> = {
                                'Content-Type': 'application/json',
                                'Content-Length': String(rule.bodyBuffer.length),
                                ...(rule.headers ?? {})
                            };
                            res.writeHead(rule.status, outHeaders);
                            res.end(rule.bodyBuffer);
                            return;
                        }
                    }

                    let totalDelayMs = 0;
                    for (const rule of delayRules) {
                        if (matches(rule.match, method, pathname, fullPath, bodyText)) {
                            totalDelayMs += rule.delayMs;
                        }
                    }

                    const matchingHold = holdRules.find(rule =>
                        rule.active && matches(rule.match, method, pathname, fullPath, bodyText)
                    );

                    if (matchingHold && matchingHold.mode === 'before_forward') {
                        matchingHold.hit = true;
                        matchingHold.notifyHit();
                        await new Promise<void>(resolve => {
                            matchingHold.pendingReleases.add(resolve);
                            if (!matchingHold.active) {
                                matchingHold.pendingReleases.delete(resolve);
                                resolve();
                            }
                        });
                        if (clientGone || res.destroyed || closed) {
                            record.statusCode = 0;
                            return;
                        }
                        // If the rule is still active (e.g. only this waiter released), it stays active.
                        const upstream = await forwardUpstream(method, fullPath, body, req.headers);
                        record.statusCode = upstream.status;
                        if (totalDelayMs > 0) {
                            await sleep(totalDelayMs);
                        }
                        sendUpstreamResponse(res, upstream);
                        return;
                    }

                    const upstream = await forwardUpstream(method, fullPath, body, req.headers);
                    record.statusCode = upstream.status;

                    if (matchingHold && matchingHold.mode === 'after_response' && matchingHold.active) {
                        matchingHold.hit = true;
                        matchingHold.notifyHit();
                        await new Promise<void>(resolve => {
                            matchingHold.pendingReleases.add(resolve);
                            if (!matchingHold.active) {
                                matchingHold.pendingReleases.delete(resolve);
                                resolve();
                            }
                        });
                    }

                    if (clientGone || res.destroyed || closed) {
                        return;
                    }
                    if (totalDelayMs > 0) {
                        await sleep(totalDelayMs);
                    }
                    sendUpstreamResponse(res, upstream);
                } catch {
                    if (!res.writableEnded && !res.destroyed) {
                        const msg = Buffer.from('upstream request failed', 'utf8');
                        res.writeHead(502, { 'Content-Type': 'text/plain', 'Content-Length': String(msg.length) });
                        res.end(msg);
                    } else {
                        req.socket.destroy();
                    }
                }
            })();
        });
    };

    const server: Server = http.createServer(handler);
    server.on('connection', socket => {
        openSockets.add(socket);
        socket.on('close', () => openSockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
        server.close();
        throw new Error('startControllableProxy: failed to bind TCP address');
    }

    const makeHoldHandle = (rule: InternalHoldRule): HoldHandle => {
        const waitForHit = (timeoutMs = 15000): Promise<void> => {
            if (rule.hit) {
                return Promise.resolve();
            }
            return new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(`ControllableProxy: hold rule was not hit within ${timeoutMs} ms`));
                }, timeoutMs);
                void rule.hitPromise.then(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        };
        return {
            waitForHit,
            waitUntilFired: waitForHit,
            fired: () => rule.hit,
            release: () => releaseRule(rule),
            cancelHold: () => releaseRule(rule)
        };
    };

    return {
        url: `http://127.0.0.1:${address.port}`,
        port: address.port,
        targetUrl: targetUrl.replace(/\/+$/, ''),
        requests,
        addHoldRule(match: ProxyRequestMatcher, options?: HoldRuleOptions | HoldMode): HoldHandle {
            if (closed) {
                throw new Error('ControllableProxy is closed');
            }
            const mode: HoldMode = typeof options === 'string'
                ? options
                : options?.mode ?? 'after_response';
            let notifyHit: () => void = () => undefined;
            const hitPromise = new Promise<void>(resolve => {
                notifyHit = resolve;
            });
            const rule: InternalHoldRule = {
                match: toMatchFn(match),
                mode,
                active: true,
                hit: false,
                hitPromise,
                notifyHit,
                pendingReleases: new Set()
            };
            holdRules.push(rule);
            return makeHoldHandle(rule);
        },
        addResponseOverride(match, status, body, headers): RemovableRuleHandle {
            let bodyBuffer: Buffer;
            let effectiveHeaders = headers;
            if (body === undefined || body === null) {
                bodyBuffer = Buffer.alloc(0);
            } else if (Buffer.isBuffer(body)) {
                bodyBuffer = body;
            } else if (body instanceof Uint8Array) {
                bodyBuffer = Buffer.from(body);
            } else if (typeof body === 'string') {
                bodyBuffer = Buffer.from(body, 'utf8');
                if (!effectiveHeaders) {
                    effectiveHeaders = { 'Content-Type': 'application/json' };
                }
            } else {
                bodyBuffer = Buffer.from(JSON.stringify(body), 'utf8');
                if (!effectiveHeaders) {
                    effectiveHeaders = { 'Content-Type': 'application/json' };
                }
            }
            const rule: OverrideRule = { match: toMatchFn(match), status, bodyBuffer, ...(effectiveHeaders ? { headers: effectiveHeaders } : {}) };
            overrideRules.push(rule);
            return {
                remove(): void {
                    const idx = overrideRules.indexOf(rule);
                    if (idx >= 0) {
                        overrideRules.splice(idx, 1);
                    }
                }
            };
        },
        addSocketDestroy(match): RemovableRuleHandle {
            const rule: SocketDestroyRule = { match: toMatchFn(match) };
            socketDestroyRules.push(rule);
            return {
                remove(): void {
                    const idx = socketDestroyRules.indexOf(rule);
                    if (idx >= 0) {
                        socketDestroyRules.splice(idx, 1);
                    }
                }
            };
        },
        addDelayRule(match, delayMs): RemovableRuleHandle {
            const rule: DelayRule = { match: toMatchFn(match), delayMs };
            delayRules.push(rule);
            return {
                remove(): void {
                    const idx = delayRules.indexOf(rule);
                    if (idx >= 0) {
                        delayRules.splice(idx, 1);
                    }
                }
            };
        },
        clearRules(): void {
            for (const rule of holdRules) {
                releaseRule(rule);
            }
            holdRules.length = 0;
            overrideRules.length = 0;
            socketDestroyRules.length = 0;
            delayRules.length = 0;
        },
        clearRequests(): void {
            requests.length = 0;
        },
        async close(): Promise<void> {
            if (closed) {
                return;
            }
            closed = true;
            for (const rule of holdRules) {
                releaseRule(rule);
            }
            holdRules.length = 0;
            overrideRules.length = 0;
            socketDestroyRules.length = 0;
            delayRules.length = 0;
            await new Promise<void>(resolve => {
                server.close(() => resolve());
                server.closeAllConnections();
                for (const socket of openSockets) {
                    socket.destroy();
                }
            });
        }
    };
}

// ============================================================================
// BackendHarness factories
// ============================================================================

export interface PostLogEntry {
    method: string;
    path: string;
    pathname: string;
    bodyText: string;
    body: Record<string, unknown> | null;
    bodySha256: string;
    headers: Record<string, string | string[] | undefined>;
    startedAt: number;
    statusCode?: number;
}

export interface BackendHarness {
    apiProxyUrl: string;
    s3ProxyUrl: string;
    backendSimDbPath: string;
    postLog(): PostLogEntry[];
    clearPostLog(): void;
    restartBackend(): Promise<void>;
    dispose(): Promise<void>;
    // Extended conveniences for Z02/Z03:
    apiProxy: ControllableProxy;
    s3Proxy: ControllableProxy;
    /** Same file as `backendSimDbPath`, named explicitly for Go `prodDBPath` / snapshot reader. */
    snapshotDbPath: string;
    /** Direct backend origin (sim.url or docker `http://127.0.0.1:<apiPort>`). */
    backendUrl: string;
    apiToken: string;
    fakeS3?: FakeS3Process;
    sim?: LocalBackendSim;
    /** Idempotent start (factories return started harnesses; resolves immediately when running). */
    start(): Promise<BackendHarness>;
    /** Idempotent full teardown (same as `dispose()`). */
    stop(): Promise<void>;
    /** Alias of `restartBackend()`. */
    restart(): Promise<void>;
    s3ClientConfig(overrides?: Partial<S3ClientConfig>): S3ClientConfig;
    s3Client(overrides?: Partial<S3ClientConfig>): S3Client;
}

export interface CreateSimHarnessOptions {
    /** Target fake-s3 origin URL (e.g. `fakeS3.url`). When omitted, harness spawns and owns a `fake-s3` child. */
    s3Url?: string;
    /** Alias of `s3Url`. */
    fakeS3Url?: string;
    /** Alias of `s3Url`. */
    s3Endpoint?: string;
    dbPath?: string;
    token?: string;
    apiToken?: string;
    duplicateIntervalSec?: number;
    maxPictureSize?: number;
    /** Additional `startLocalBackendSim` options (except `dbPath`). */
    simOptions?: Omit<Partial<LocalBackendSimOptions>, 'dbPath'>;
    /** Used when harness spawns its own `fake-s3` child. */
    fakeS3BinaryPath?: string;
    fakeS3PageSize?: number;
    fakeS3Bucket?: string;
    fakeS3RootPrefix?: string;
    /** When false, keep the auto-created temp DB directory on `dispose()`. Default true (clean up). */
    cleanupTempDirOnDispose?: boolean;
}

export interface CreateDockerHarnessOptions {
    containerName: string;
    apiPort: number;
    dbPath: string;
    s3Url?: string;
    fakeS3Url?: string;
    apiToken?: string;
    fakeS3BinaryPath?: string;
    fakeS3PageSize?: number;
    fakeS3Bucket?: string;
    fakeS3RootPrefix?: string;
    dockerBinary?: string;
    restartHealthTimeoutMs?: number;
}

function buildS3ConfigFactory(
    s3ProxyUrl: string,
    bucket: string,
    rootPrefix: string
): (overrides?: Partial<S3ClientConfig>) => S3ClientConfig {
    return (overrides = {}) => ({
        endpoint: s3ProxyUrl,
        bucket,
        region: 'us-east-1',
        accessKey: DEFAULT_FAKE_S3_ACCESS_KEY,
        secretKey: DEFAULT_FAKE_S3_SECRET_KEY,
        rootPrefix,
        usePathStyle: true,
        ...overrides
    });
}

function toPostLogEntries(records: ProxyRequestRecord[]): PostLogEntry[] {
    const out: PostLogEntry[] = [];
    for (const r of records) {
        if (r.method !== 'POST') {
            continue;
        }
        let parsed: Record<string, unknown> | null = null;
        if (r.bodyText !== '') {
            try {
                const j: unknown = JSON.parse(r.bodyText);
                if (typeof j === 'object' && j !== null && !Array.isArray(j)) {
                    parsed = j as Record<string, unknown>;
                }
            } catch {
                parsed = null;
            }
        }
        out.push({
            method: r.method,
            path: r.path,
            pathname: r.pathname,
            bodyText: r.bodyText,
            body: parsed,
            bodySha256: r.bodySha256,
            headers: r.headers,
            ...(r.statusCode !== undefined ? { statusCode: r.statusCode } : {}),
            startedAt: r.startedAt
        });
    }
    return out;
}

export async function createSimHarness(opts: CreateSimHarnessOptions = {}): Promise<BackendHarness> {
    const explicitS3Url = opts.s3Url ?? opts.fakeS3Url ?? opts.s3Endpoint;
    if (explicitS3Url) {
        assertLoopbackNonProdUrl(explicitS3Url, 'createSimHarness s3Url');
    }

    let ownedTmpDir: string | null = null;
    let dbPath = opts.dbPath;
    if (!dbPath) {
        ownedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebk-sim-harness-'));
        dbPath = path.join(ownedTmpDir, 'ezbookkeeping.db');
    }

    let ownedFakeS3: FakeS3Process | undefined;
    if (!explicitS3Url) {
        ownedFakeS3 = await startFakeS3({
            ...(opts.fakeS3BinaryPath ? { binaryPath: opts.fakeS3BinaryPath } : {}),
            pageSize: opts.fakeS3PageSize ?? DEFAULT_FAKE_S3_PAGE_SIZE,
            bucket: opts.fakeS3Bucket ?? DEFAULT_FAKE_S3_BUCKET
        });
    }
    const realS3Url = explicitS3Url ?? ownedFakeS3?.url;
    if (!realS3Url) {
        throw new Error('createSimHarness: no S3 target available');
    }

    const sim: LocalBackendSim = await startLocalBackendSim({
        ...(opts.simOptions ?? {}),
        dbPath,
        token: opts.token ?? opts.apiToken ?? DEFAULT_SIM_TOKEN,
        ...(opts.duplicateIntervalSec !== undefined ? { duplicateIntervalSec: opts.duplicateIntervalSec } : {}),
        ...(opts.maxPictureSize !== undefined ? { maxPictureSize: opts.maxPictureSize } : {})
    });

    const apiProxy = await startControllableProxy(sim.url);
    const s3Proxy = await startControllableProxy(realS3Url);
    const bucket = opts.fakeS3Bucket ?? DEFAULT_FAKE_S3_BUCKET;
    const rootPrefix = opts.fakeS3RootPrefix ?? 'ebk-sync/v1';
    const s3ConfigFactory = buildS3ConfigFactory(s3Proxy.url, bucket, rootPrefix);

    let disposed = false;
    const dispose = async (): Promise<void> => {
        if (disposed) {
            return;
        }
        disposed = true;
        await Promise.all([apiProxy.close(), s3Proxy.close()]);
        await sim.close();
        if (ownedFakeS3) {
            await ownedFakeS3.dispose();
        }
        if (ownedTmpDir && opts.cleanupTempDirOnDispose !== false) {
            fs.rmSync(ownedTmpDir, { recursive: true, force: true });
        }
    };

    const harness: BackendHarness = {
        apiProxyUrl: apiProxy.url,
        s3ProxyUrl: s3Proxy.url,
        backendSimDbPath: sim.dbPath,
        snapshotDbPath: sim.dbPath,
        backendUrl: sim.url,
        apiToken: sim.token,
        apiProxy,
        s3Proxy,
        sim,
        ...(ownedFakeS3 ? { fakeS3: ownedFakeS3 } : {}),
        postLog: () => toPostLogEntries(apiProxy.requests),
        clearPostLog: () => {
            apiProxy.clearRequests();
            sim.clearRequestsLog();
        },
        restartBackend: async () => {
            sim.clearDuplicateMemory();
        },
        dispose,
        start: async () => harness,
        stop: dispose,
        restart: async () => sim.clearDuplicateMemory(),
        s3ClientConfig: s3ConfigFactory,
        s3Client: (overrides?: Partial<S3ClientConfig>) => createS3Client(s3ConfigFactory(overrides))
    };
    return harness;
}

function runExecFile(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, (err: ExecFileException | null, stdout, stderr) => {
            if (err) {
                const enriched = new Error(`${cmd} ${args.join(' ')} failed: ${err.message}\n${stderr}`);
                reject(enriched);
            } else {
                resolve({ stdout: String(stdout), stderr: String(stderr) });
            }
        });
    });
}

export async function createDockerHarness(opts: CreateDockerHarnessOptions): Promise<BackendHarness> {
    if (!opts || !opts.containerName || !/^(ebk-spike|ebk-e2e)-[A-Za-z0-9_.-]+$/.test(opts.containerName)) {
        throw new Error('createDockerHarness: containerName must match ebk-spike-* or ebk-e2e-*');
    }
    if (!Number.isInteger(opts.apiPort) || opts.apiPort <= 0 || opts.apiPort > 65535 || opts.apiPort === PRODUCTION_PORT) {
        throw new Error(`createDockerHarness: apiPort must be non-8081 TCP port, got ${opts.apiPort}`);
    }
    if (!opts.dbPath || opts.dbPath.trim() === '') {
        throw new Error('createDockerHarness: dbPath is required');
    }
    const explicitS3Url = opts.s3Url ?? opts.fakeS3Url;
    if (explicitS3Url) {
        assertLoopbackNonProdUrl(explicitS3Url, 'createDockerHarness s3Url');
    }

    let ownedFakeS3: FakeS3Process | undefined;
    if (!explicitS3Url) {
        ownedFakeS3 = await startFakeS3({
            ...(opts.fakeS3BinaryPath ? { binaryPath: opts.fakeS3BinaryPath } : {}),
            pageSize: opts.fakeS3PageSize ?? DEFAULT_FAKE_S3_PAGE_SIZE,
            bucket: opts.fakeS3Bucket ?? DEFAULT_FAKE_S3_BUCKET
        });
    }
    const realS3Url = explicitS3Url ?? ownedFakeS3?.url;
    if (!realS3Url) {
        throw new Error('createDockerHarness: no S3 target available');
    }

    const backendBaseUrl = `http://127.0.0.1:${opts.apiPort}`;
    assertLoopbackNonProdUrl(backendBaseUrl, 'createDockerHarness backend');

    const apiProxy = await startControllableProxy(backendBaseUrl);
    const s3Proxy = await startControllableProxy(realS3Url);
    const dockerBin = opts.dockerBinary ?? 'docker';
    const token = opts.apiToken ?? DEFAULT_SIM_TOKEN;
    const s3ConfigFactory = buildS3ConfigFactory(
        s3Proxy.url,
        opts.fakeS3Bucket ?? DEFAULT_FAKE_S3_BUCKET,
        opts.fakeS3RootPrefix ?? 'ebk-sync/v1'
    );

    const restartBackend = async (): Promise<void> => {
        await runExecFile(dockerBin, ['restart', opts.containerName]);
        const deadline = Date.now() + (opts.restartHealthTimeoutMs ?? 60000);
        while (Date.now() < deadline) {
            try {
                const resp = await fetch(`${backendBaseUrl}/api/v1/server_settings`);
                if (resp.status === 200) {
                    return;
                }
            } catch {
                // Not ready yet.
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new Error(`createDockerHarness: backend ${opts.containerName} did not become healthy within timeout`);
    };

    let disposed = false;
    const dispose = async (): Promise<void> => {
        if (disposed) {
            return;
        }
        disposed = true;
        await Promise.all([apiProxy.close(), s3Proxy.close()]);
        if (ownedFakeS3) {
            await ownedFakeS3.dispose();
        }
    };

    const harness: BackendHarness = {
        apiProxyUrl: apiProxy.url,
        s3ProxyUrl: s3Proxy.url,
        backendSimDbPath: opts.dbPath,
        snapshotDbPath: opts.dbPath,
        backendUrl: backendBaseUrl,
        apiToken: token,
        apiProxy,
        s3Proxy,
        ...(ownedFakeS3 ? { fakeS3: ownedFakeS3 } : {}),
        postLog: () => toPostLogEntries(apiProxy.requests),
        clearPostLog: () => apiProxy.clearRequests(),
        restartBackend,
        dispose,
        start: async () => harness,
        stop: dispose,
        restart: restartBackend,
        s3ClientConfig: s3ConfigFactory,
        s3Client: (overrides?: Partial<S3ClientConfig>) => createS3Client(s3ConfigFactory(overrides))
    };
    return harness;
}

// ============================================================================
// fake-s3 binary build & child-process manager
// ============================================================================

export interface StartFakeS3Options {
    /** Prebuilt fake-s3 binary path. When omitted, builds `./cmd/fake-s3` via `go build`. */
    binaryPath?: string;
    /** Go binary name/path (default `process.env.GO_BINARY || 'go'`). */
    goBinary?: string;
    /** S3 listen addr (`--addr`), default `127.0.0.1:0`; on `restart()` reuses assigned port. */
    pageSize?: number;
    bucket?: string;
    accessKey?: string;
    secretKey?: string;
    disableAuth?: boolean;
}

export interface FakeS3StartInfo {
    port: number;
    url: string;
}

export interface FakeS3Process {
    url: string;
    port: number;
    pid: number | undefined;
    /** Every child PID spawned by this manager (including old ones killed on restart). */
    readonly spawnedPids: number[];
    readonly binaryPath: string;
    readonly accessKey: string;
    readonly secretKey: string;
    readonly bucket: string;
    start(): Promise<FakeS3StartInfo>;
    /** Send signal (default SIGKILL) and await child exit/reap. Idempotent when not running. */
    stop(signal?: NodeJS.Signals): Promise<void>;
    /** Send SIGKILL (or signal) without restarting (simulates process crash). */
    kill(signal?: NodeJS.Signals): Promise<void>;
    /** Kill current child if running and spawn a fresh fake-s3 on the same loopback port (empty bucket). */
    restart(): Promise<FakeS3StartInfo>;
    /** Kill & reap child and remove temporary build/output dirs created by this manager. */
    dispose(): Promise<void>;
    /** Test control: `POST /__control/clear` on fake-s3. */
    clearBucket(): Promise<void>;
    /** Test control: `GET /__control/list?prefix=` on fake-s3 -> sorted bucket-level keys. */
    listBucketKeys(prefix?: string): Promise<string[]>;
}

export async function buildFakeS3Binary(opts?: { goBinary?: string; destDir?: string }): Promise<{ binaryPath: string; cleanupDir: string | null }> {
    const goBin = opts?.goBinary ?? process.env['GO_BINARY'] ?? 'go';
    let cleanupDir: string | null = null;
    let destDir = opts?.destDir;
    if (!destDir) {
        cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebk-fake-s3-build-'));
        destDir = cleanupDir;
    }
    fs.mkdirSync(destDir, { recursive: true });
    const binaryPath = path.join(destDir, process.platform === 'win32' ? 'fake-s3.exe' : 'fake-s3');
    await runExecFile(goBin, ['build', '-o', binaryPath, './cmd/fake-s3']).catch(async err => {
        if (cleanupDir) {
            fs.rmSync(cleanupDir, { recursive: true, force: true });
        }
        throw err;
    });
    return { binaryPath, cleanupDir };
}

export async function startFakeS3(opts: StartFakeS3Options = {}): Promise<FakeS3Process> {
    let ownedBuildDir: string | null = null;
    let binaryPath = opts.binaryPath;
    if (!binaryPath) {
        const built = await buildFakeS3Binary(opts.goBinary !== undefined ? { goBinary: opts.goBinary } : {});
        binaryPath = built.binaryPath;
        ownedBuildDir = built.cleanupDir;
    } else if (!path.isAbsolute(binaryPath)) {
        binaryPath = path.resolve(process.cwd(), binaryPath);
    }
    if (!binaryPath) {
        throw new Error('startFakeS3: binaryPath resolution failed');
    }

    const pageSize = opts.pageSize ?? DEFAULT_FAKE_S3_PAGE_SIZE;
    const bucket = opts.bucket ?? DEFAULT_FAKE_S3_BUCKET;
    const accessKey = opts.accessKey ?? DEFAULT_FAKE_S3_ACCESS_KEY;
    const secretKey = opts.secretKey ?? DEFAULT_FAKE_S3_SECRET_KEY;
    const spawnedPids: number[] = [];

    let child: ChildProcess | null = null;
    let currentUrl = '';
    let currentPort = 0;
    let disposed = false;

    const spawnChild = (listenAddr: string): Promise<FakeS3StartInfo> => {
        const args = [
            '--addr', listenAddr,
            '--page-size', String(pageSize),
            '--bucket', bucket,
            '--access-key', accessKey,
            '--secret-key', secretKey,
            ...(opts.disableAuth ? ['--disable-auth'] : [])
        ];
        const proc = spawn(binaryPath, args, {
            cwd: SYNC_DAEMON_DIR,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        child = proc;
        if (proc.pid !== undefined) {
            spawnedPids.push(proc.pid);
        }

        return new Promise<FakeS3StartInfo>((resolve, reject) => {
            let settled = false;
            let lineBuffer = '';
            let stderrBuffer = '';
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    try {
                        proc.kill('SIGKILL');
                    } catch {
                        // ignore
                    }
                    reject(new Error(`fake-s3 did not print startup JSON within 10000 ms; stderr: ${stderrBuffer}`));
                }
            }, 10000);

            const onExitOrError = (reason: string): void => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error(`fake-s3 exited before startup (${reason}); stderr: ${stderrBuffer}`));
                }
            };

            proc.once('error', err => onExitOrError(err.message));
            proc.once('exit', (code, signal) => onExitOrError(`code=${String(code)} signal=${String(signal)}`));

            proc.stderr?.on('data', (chunk: Buffer | string) => {
                stderrBuffer += chunk.toString();
            });
            proc.stdout?.on('data', (chunk: Buffer | string) => {
                if (settled) {
                    return;
                }
                lineBuffer += chunk.toString('utf8');
                const nl = lineBuffer.indexOf('\n');
                if (nl === -1) {
                    return;
                }
                const firstLine = lineBuffer.slice(0, nl).trim();
                try {
                    const parsed = JSON.parse(firstLine) as { port?: unknown; url?: unknown };
                    if (typeof parsed.port !== 'number' || typeof parsed.url !== 'string') {
                        throw new Error(`unexpected startup JSON shape: ${firstLine}`);
                    }
                    assertLoopbackNonProdUrl(parsed.url, 'fake-s3 url');
                    settled = true;
                    clearTimeout(timer);
                    currentUrl = parsed.url;
                    currentPort = parsed.port;
                    resolve({ port: parsed.port, url: parsed.url });
                } catch (err) {
                    settled = true;
                    clearTimeout(timer);
                    try {
                        proc.kill('SIGKILL');
                    } catch {
                        // ignore
                    }
                    reject(err instanceof Error ? err : new Error(String(err)));
                }
            });
        });
    };

    const waitForExit = (proc: ChildProcess): Promise<void> => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            const done = (): void => resolve();
            proc.once('close', done);
            proc.once('exit', () => {
                // Wait briefly for 'close' (stdio reaped) before resolving fallback.
                setTimeout(done, 50).unref();
            });
        });
    };

    const stopChild = async (signal: NodeJS.Signals = 'SIGKILL'): Promise<void> => {
        const current = child;
        if (!current) {
            return;
        }
        child = null;
        const exited = waitForExit(current);
        try {
            if (current.exitCode === null && current.signalCode === null) {
                current.kill(signal);
            }
        } catch {
            // Process already exited.
        }
        await exited;
    };

    const manager: FakeS3Process = {
        get url(): string {
            return currentUrl;
        },
        get port(): number {
            return currentPort;
        },
        get pid(): number | undefined {
            return child?.pid;
        },
        spawnedPids,
        binaryPath,
        accessKey,
        secretKey,
        bucket,
        async start(): Promise<FakeS3StartInfo> {
            if (disposed) {
                throw new Error('FakeS3Process has been disposed');
            }
            if (child && child.exitCode === null && child.signalCode === null) {
                return { port: currentPort, url: currentUrl };
            }
            const addr = currentPort > 0 ? `127.0.0.1:${currentPort}` : '127.0.0.1:0';
            return spawnChild(addr);
        },
        stop(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
            return stopChild(signal);
        },
        async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
            await stopChild(signal);
        },
        async restart(): Promise<FakeS3StartInfo> {
            if (disposed) {
                throw new Error('FakeS3Process has been disposed');
            }
            await stopChild('SIGKILL');
            const addr = currentPort > 0 ? `127.0.0.1:${currentPort}` : '127.0.0.1:0';
            return spawnChild(addr);
        },
        async dispose(): Promise<void> {
            if (disposed) {
                return;
            }
            await stopChild('SIGKILL');
            disposed = true;
            if (ownedBuildDir) {
                fs.rmSync(ownedBuildDir, { recursive: true, force: true });
                ownedBuildDir = null;
            }
        },
        async clearBucket(): Promise<void> {
            const resp = await fetch(`${currentUrl}/__control/clear`, { method: 'POST' });
            if (!resp.ok) {
                throw new Error(`fake-s3 /__control/clear failed with HTTP ${resp.status}`);
            }
        },
        async listBucketKeys(prefix?: string): Promise<string[]> {
            const qs = prefix !== undefined ? `?prefix=${encodeURIComponent(prefix)}` : '';
            const resp = await fetch(`${currentUrl}/__control/list${qs}`);
            if (!resp.ok) {
                throw new Error(`fake-s3 /__control/list failed with HTTP ${resp.status}`);
            }
            const data = (await resp.json()) as unknown;
            if (Array.isArray(data)) {
                return data.map(String);
            }
            if (typeof data === 'object' && data !== null) {
                const keys = (data as Record<string, unknown>)['keys'];
                if (Array.isArray(keys)) {
                    return keys.map(String);
                }
            }
            return [];
        }
    };

    await manager.start();
    return manager;
}
