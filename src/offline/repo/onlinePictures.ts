/**
 * Mac online reachability probe and historical server picture URL fetcher (A13, plan §6.5).
 *
 * Feeds A07 `createPictureResolver` (`isMacPictureFetchAvailable` + `fetchServerPictureUrls`).
 * Uses server-provided `originalUrl` strings verbatim (never hand-assembles `?token=` URLs).
 */

import type { HttpTransport, Platform } from '../platform/ports.ts';
import { fetchMacWithSession, getMacViewSession } from '../sync/macSession.ts';

export interface MacPictureAvailabilityOptions {
    /** Reachability probe cache TTL in ms; defaults to 30_000 (30s). */
    ttlMs?: number;
    /** Probe timeout in ms; defaults to 3_000 (3s). */
    probeTimeoutMs?: number;
    /** Optional explicit Mac root base URL override (otherwise taken from the saved session). */
    baseUrl?: string;
}

export interface MacPictureAvailability {
    isMacPictureFetchAvailable(): Promise<boolean>;
    markMacUnreachable(): void;
}

export interface ServerPictureUrlFetcherOptions {
    /** In-memory URL map cache TTL in ms per transaction; defaults to 60_000 (60s). */
    ttlMs?: number;
    /** Per-request timeout in ms; defaults to 10_000 (10s). */
    timeoutMs?: number;
}

export type FetchServerPictureUrls = (mainServerId: string) => Promise<Record<string, string> | null>;

const DEFAULT_REACHABILITY_TTL_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_URL_CACHE_TTL_MS = 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

async function probeMacRoot(
    transport: HttpTransport,
    baseUrl: string,
    timeoutMs: number
): Promise<boolean> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Mac reachability probe timed out'));
        }, timeoutMs);
    });
    try {
        await Promise.race([
            transport(`${baseUrl}/`, { method: 'GET', signal: controller.signal }),
            timeoutPromise
        ]);
        return true;
    } catch {
        return false;
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

/**
 * Creates the `macReachable` availability checker with an in-memory `{checkedAt, reachable}` cache
 * (default TTL 30s) and a 3s `AbortController` probe timeout.
 */
export function createMacPictureAvailability(
    platform: Platform,
    transport?: HttpTransport,
    opts?: MacPictureAvailabilityOptions
): MacPictureAvailability {
    const send = transport ?? platform.httpTransport;
    const ttlMs = opts?.ttlMs ?? DEFAULT_REACHABILITY_TTL_MS;
    const probeTimeoutMs = opts?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

    let cache: { checkedAt: number; reachable: boolean } | null = null;

    const isMacPictureFetchAvailable = async (): Promise<boolean> => {
        try {
            const session = await getMacViewSession(platform);
            if (!session) {
                return false;
            }
            const now = Date.now();
            if (cache && now - cache.checkedAt < ttlMs) {
                return cache.reachable;
            }
            const baseUrl = (opts?.baseUrl ?? session.baseUrl).replace(/\/+$/, '');
            const reachable = baseUrl !== '' ? await probeMacRoot(send, baseUrl, probeTimeoutMs) : false;
            cache = { checkedAt: Date.now(), reachable };
            return reachable;
        } catch {
            return false;
        }
    };

    const markMacUnreachable = (): void => {
        cache = { checkedAt: Date.now(), reachable: false };
    };

    return { isMacPictureFetchAvailable, markMacUnreachable };
}

/**
 * Creates `fetchServerPictureUrls(mainServerId)` which resolves server picture IDs to their
 * server-provided `originalUrl` strings via read-only `transactions/get.json` with a 60s TTL cache.
 * Returns `null` on missing session, unreachable/failing request, or timeout (0 network calls when
 * no session exists). Cached `originalUrl` values are returned completely unmodified.
 */
export function createServerPictureUrlFetcher(
    platform: Platform,
    transport?: HttpTransport,
    opts?: ServerPictureUrlFetcherOptions
): FetchServerPictureUrls {
    const send = transport ?? platform.httpTransport;
    const ttlMs = opts?.ttlMs ?? DEFAULT_URL_CACHE_TTL_MS;
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

    const cache = new Map<string, { expiresAt: number; urls: Record<string, string> }>();

    return async (mainServerId: string): Promise<Record<string, string> | null> => {
        try {
            // Session check FIRST: when absent, return null with zero network requests.
            const session = await getMacViewSession(platform);
            if (!session) {
                return null;
            }

            const cached = cache.get(mainServerId);
            const now = Date.now();
            if (cached && cached.expiresAt > now) {
                return cached.urls;
            }
            if (cached) {
                cache.delete(mainServerId);
            }

            // Query params verified against `services.ts` `getTransaction`:
            // `transactions/get.json?id=...&with_pictures=true&with_notes=false&...`
            const path = 'transactions/get.json' +
                `?id=${encodeURIComponent(mainServerId)}` +
                '&with_pictures=true&with_notes=false&trim_account=true&trim_category=true&trim_tag=true';

            const controller = new AbortController();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timeoutPromise = new Promise<null>((resolve) => {
                timer = setTimeout(() => {
                    controller.abort();
                    resolve(null);
                }, timeoutMs);
            });

            let response: Response | null;
            try {
                response = await Promise.race([
                    fetchMacWithSession(platform, send, path, { signal: controller.signal }),
                    timeoutPromise
                ]);
            } finally {
                if (timer !== undefined) {
                    clearTimeout(timer);
                }
            }

            if (!response || response.status < 200 || response.status >= 300) {
                return null;
            }

            const body = await response.json() as {
                success?: boolean;
                result?: { pictures?: unknown } | null;
                pictures?: unknown;
            } | null;
            if (!body || body.success === false) {
                return null;
            }
            const pictures = body.result && typeof body.result === 'object' ? body.result.pictures : body.pictures;
            if (!Array.isArray(pictures)) {
                return null;
            }

            const urls: Record<string, string> = {};
            for (const item of pictures) {
                if (!item || typeof item !== 'object') {
                    continue;
                }
                const pic = item as { pictureId?: unknown; originalUrl?: unknown };
                if (typeof pic.pictureId === 'string' && pic.pictureId !== '' &&
                    typeof pic.originalUrl === 'string' && pic.originalUrl !== '') {
                    urls[pic.pictureId] = pic.originalUrl;
                }
            }

            cache.set(mainServerId, { expiresAt: Date.now() + ttlMs, urls });
            return urls;
        } catch {
            return null;
        }
    };
}
