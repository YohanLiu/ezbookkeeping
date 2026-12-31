/**
 * Mac backend view-only session credentials & refresh fallback (A13, plan §6.5).
 *
 * Stores a dedicated Mac session token in `platform.secureStore` under `'mac_view_session'`
 * (JSON `{token, baseUrl, savedAt}`), completely separate from Qiniu AK/SK and the local
 * `userstate` session. Never touches `userstate`, `localStorage`, or `location.reload()`.
 */

import type { HttpTransport, Platform } from '../platform/ports.ts';

export const MAC_VIEW_SESSION_KEY = 'mac_view_session';

export interface MacViewSession {
    token: string;
    baseUrl: string;
    savedAt: number;
}

export interface MacViewSessionInput {
    token: string;
    baseUrl: string;
    savedAt?: number;
}

type SecureStorePlatform = Pick<Platform, 'secureStore'>;

/** Auth failure codes mirrored from `src/lib/services.ts` response interceptor. */
const AUTH_ERROR_CODES = new Set<number>([
    202001, // unauthorized access
    202002, // current token is invalid
    202003, // current token is expired
    202004, // current token type is invalid
    202005, // current token requires two-factor authorization
    202006, // current token does not require two-factor authorization
    202012 // token is empty
]);

const defaultTransport: HttpTransport = (url, init) => globalThis.fetch(url, init);

function normalizeBaseUrl(baseUrl: string): string {
    return baseUrl.trim().replace(/\/+$/, '');
}

function timezoneOffsetHeaderValue(): string {
    // Matches `getTimezoneOffsetMinutes` sign convention used by `services.ts` (UTC+8 -> 480).
    return String(-new Date().getTimezoneOffset());
}

function buildHeaders(init: RequestInit | undefined, token: string): Record<string, string> {
    const headers: Record<string, string> = {};
    const initHeaders = init?.headers;
    if (initHeaders) {
        if (typeof Headers !== 'undefined' && initHeaders instanceof Headers) {
            initHeaders.forEach((value, key) => {
                headers[key] = value;
            });
        } else if (Array.isArray(initHeaders)) {
            for (const pair of initHeaders) {
                headers[pair[0]] = pair[1];
            }
        } else {
            Object.assign(headers, initHeaders);
        }
    }
    headers['Authorization'] = `Bearer ${token}`;
    headers['X-Timezone-Offset'] = timezoneOffsetHeaderValue();
    return headers;
}

async function readJsonQuietly(response: Response): Promise<unknown> {
    try {
        if (typeof response.clone === 'function') {
            return await response.clone().json();
        }
        return await response.json();
    } catch {
        return null;
    }
}

async function isAuthFailure(response: Response): Promise<boolean> {
    if (response.status === 401 || response.status === 403) {
        return true;
    }
    const body = await readJsonQuietly(response);
    if (body && typeof body === 'object') {
        const errorCode = (body as { errorCode?: unknown }).errorCode;
        if (typeof errorCode === 'number' && AUTH_ERROR_CODES.has(errorCode)) {
            return true;
        }
    }
    return false;
}

export async function setMacViewSession(
    platform: SecureStorePlatform,
    session: MacViewSessionInput
): Promise<void> {
    const token = session.token.trim();
    const baseUrl = normalizeBaseUrl(session.baseUrl);
    if (!token || !baseUrl) {
        throw new Error('Mac view session requires non-empty token and baseUrl');
    }
    const value: MacViewSession = {
        token,
        baseUrl,
        savedAt: typeof session.savedAt === 'number' && Number.isFinite(session.savedAt) ? session.savedAt : Date.now()
    };
    await platform.secureStore.setSecret(MAC_VIEW_SESSION_KEY, JSON.stringify(value));
}

export async function getMacViewSession(platform: SecureStorePlatform): Promise<MacViewSession | null> {
    try {
        const raw = await platform.secureStore.getSecret(MAC_VIEW_SESSION_KEY);
        if (!raw) {
            return null;
        }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        const record = parsed as { token?: unknown; baseUrl?: unknown; savedAt?: unknown };
        if (typeof record.token !== 'string' || !record.token.trim()) {
            return null;
        }
        if (typeof record.baseUrl !== 'string' || !normalizeBaseUrl(record.baseUrl)) {
            return null;
        }
        return {
            token: record.token,
            baseUrl: normalizeBaseUrl(record.baseUrl),
            savedAt: typeof record.savedAt === 'number' && Number.isFinite(record.savedAt) ? record.savedAt : 0
        };
    } catch {
        return null;
    }
}

export async function clearMacViewSession(platform: SecureStorePlatform): Promise<void> {
    try {
        await platform.secureStore.removeSecret(MAC_VIEW_SESSION_KEY);
    } catch {
        // Never let cleanup failure surface as an unhandled rejection.
    }
}

async function tryRefreshSession(
    platform: SecureStorePlatform,
    transport: HttpTransport,
    session: MacViewSession
): Promise<MacViewSession | null> {
    try {
        // Verified against `src/lib/services.ts` `refreshToken`: POST `v1/tokens/refresh.json`,
        // body `{}`, Bearer token header, new token at `result.newToken`.
        const response = await transport(`${session.baseUrl}/api/v1/tokens/refresh.json`, {
            method: 'POST',
            headers: {
                ...buildHeaders(undefined, session.token),
                'Content-Type': 'application/json'
            },
            body: '{}'
        });
        if (!response || response.status === 401 || response.status === 403 || !response.ok) {
            return null;
        }
        const body = await response.json() as {
            success?: boolean;
            result?: { newToken?: unknown } | null;
        } | null;
        const newToken = body?.result?.newToken;
        if (!body || body.success === false || typeof newToken !== 'string' || !newToken) {
            return null;
        }
        const updated: MacViewSession = {
            token: newToken,
            baseUrl: session.baseUrl,
            savedAt: Date.now()
        };
        await setMacViewSession(platform, updated);
        return updated;
    } catch {
        return null;
    }
}

/**
 * Performs `${session.baseUrl}/api/v1/${path}` with Bearer token and `X-Timezone-Offset`.
 * On HTTP 401/403 or auth `errorCode` JSON, attempts at most one `tokens/refresh.json` refresh
 * and one retry of the original request. Returns `null` when session is unavailable or invalid;
 * never throws on transport/network/JSON errors and never reloads or touches local `userstate`.
 */
export async function fetchMacWithSession(
    platform: SecureStorePlatform,
    transport: HttpTransport | undefined,
    path: string,
    init?: RequestInit
): Promise<Response | null> {
    const send = transport ?? defaultTransport;
    const session = await getMacViewSession(platform);
    if (!session) {
        return null;
    }

    const url = `${session.baseUrl}/api/v1/${path.replace(/^\/+/, '')}`;
    const sendOnce = async (token: string): Promise<Response> => {
        const requestInit: RequestInit = {
            ...init,
            headers: buildHeaders(init, token)
        };
        return send(url, requestInit);
    };

    try {
        let response: Response;
        try {
            response = await sendOnce(session.token);
        } catch {
            return null;
        }

        if (!(await isAuthFailure(response))) {
            return response;
        }

        const refreshed = await tryRefreshSession(platform, send, session);
        if (!refreshed) {
            await clearMacViewSession(platform);
            return null;
        }

        let retryResponse: Response;
        try {
            retryResponse = await sendOnce(refreshed.token);
        } catch {
            return null;
        }
        if (await isAuthFailure(retryResponse)) {
            await clearMacViewSession(platform);
            return null;
        }
        return retryResponse;
    } catch {
        return null;
    }
}
