import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HttpTransport } from '../../platform/ports.ts';
import { createMemoryPlatform, type MemoryPlatform } from '../../platform/memory.ts';
import {
    MAC_VIEW_SESSION_KEY,
    clearMacViewSession,
    fetchMacWithSession,
    getMacViewSession,
    setMacViewSession
} from '../../sync/macSession.ts';
import {
    createMacPictureAvailability,
    createServerPictureUrlFetcher
} from '../onlinePictures.ts';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
}

function headerValue(init: RequestInit | undefined, name: string): string | undefined {
    const headers = init?.headers;
    if (!headers) {
        return undefined;
    }
    const record = headers as Record<string, string>;
    return record[name] ?? record[name.toLowerCase()];
}

describe('A13 macSession', () => {
    let platform: MemoryPlatform;
    let reloadSpy: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        platform = createMemoryPlatform();
        reloadSpy = vi.fn();
        vi.stubGlobal('location', { reload: reloadSpy });
        await platform.secureStore.setSecret('userstate', 'local-userstate-secret');
        await platform.keyValueStore.setItem('userstate', '{"token":"local-user-token"}');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('round-trips session with normalized baseUrl, tolerates corrupt JSON, and clears only its own key', async () => {
        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080///', savedAt: 12345 });
        expect(await getMacViewSession(platform)).toEqual({
            token: 'tok-1',
            baseUrl: 'http://mac.local:8080',
            savedAt: 12345
        });

        await platform.secureStore.setSecret(MAC_VIEW_SESSION_KEY, '{not valid json');
        expect(await getMacViewSession(platform)).toBeNull();

        await platform.secureStore.setSecret(MAC_VIEW_SESSION_KEY, JSON.stringify({ token: '' }));
        expect(await getMacViewSession(platform)).toBeNull();

        await setMacViewSession(platform, { token: 'tok-2', baseUrl: 'http://192.168.1.2:8080/' });
        await clearMacViewSession(platform);
        expect(await getMacViewSession(platform)).toBeNull();
        expect(await platform.secureStore.getSecret('userstate')).toBe('local-userstate-secret');
        expect(await platform.keyValueStore.getItem('userstate')).toBe('{"token":"local-user-token"}');
    });

    it('requests ${baseUrl}/api/v1/${path} with Bearer token and X-Timezone-Offset', async () => {
        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080/' });
        const transport = vi.fn<HttpTransport>(async () => jsonResponse({ success: true, result: {} }));

        const res = await fetchMacWithSession(platform, transport, 'transactions/get.json?id=1', {
            method: 'GET',
            headers: { Accept: 'application/json' }
        });
        expect(res?.status).toBe(200);
        expect(transport).toHaveBeenCalledTimes(1);
        const firstCall = transport.mock.calls[0];
        expect(firstCall?.[0]).toBe('http://mac.local:8080/api/v1/transactions/get.json?id=1');
        expect(headerValue(firstCall?.[1], 'Authorization')).toBe('Bearer tok-1');
        expect(headerValue(firstCall?.[1], 'X-Timezone-Offset')).toBe(String(-new Date().getTimezoneOffset()));
        expect(headerValue(firstCall?.[1], 'Accept')).toBe('application/json');
    });

    it('returns null with 0 transport calls when no session exists', async () => {
        const transport = vi.fn<HttpTransport>(async () => jsonResponse({}));
        expect(await fetchMacWithSession(platform, transport, 'transactions/get.json?id=1')).toBeNull();
        expect(transport).not.toHaveBeenCalled();
    });

    it.each([
        { label: 'HTTP 401', response: jsonResponse({ success: false, errorCode: 202003 }, 401) },
        { label: 'HTTP 403', response: jsonResponse({ success: false }, 403) },
        { label: 'JSON auth errorCode 202003 with HTTP 200', response: jsonResponse({ success: false, errorCode: 202003 }, 200) }
    ])('refreshes once and retries once on $label, preserving server originalUrl', async ({ response }) => {
        await setMacViewSession(platform, { token: 'expired-tok', baseUrl: 'http://mac.local:8080/' });
        const serverUrl = 'http://mac.local:8080/api/v1/transaction/picture/get.json?id=88&token=derived%2Btoken%3D';
        const transport = vi.fn<HttpTransport>();
        transport
            .mockImplementationOnce(async () => response)
            .mockImplementationOnce(async () => jsonResponse({ success: true, result: { newToken: 'fresh-tok' } }))
            .mockImplementationOnce(async () => jsonResponse({ success: true, result: { originalUrl: serverUrl } }));

        const res = await fetchMacWithSession(platform, transport, 'transactions/get.json?id=1');
        expect(res).not.toBeNull();
        expect(await res?.json()).toEqual({ success: true, result: { originalUrl: serverUrl } });
        expect(transport).toHaveBeenCalledTimes(3);

        const refreshCall = transport.mock.calls[1];
        expect(refreshCall?.[0]).toBe('http://mac.local:8080/api/v1/tokens/refresh.json');
        expect(refreshCall?.[1]?.method).toBe('POST');
        expect(refreshCall?.[1]?.body).toBe('{}');
        expect(headerValue(refreshCall?.[1], 'Authorization')).toBe('Bearer expired-tok');
        expect(headerValue(refreshCall?.[1], 'X-Timezone-Offset')).toBeDefined();

        const retryCall = transport.mock.calls[2];
        expect(retryCall?.[0]).toBe('http://mac.local:8080/api/v1/transactions/get.json?id=1');
        expect(headerValue(retryCall?.[1], 'Authorization')).toBe('Bearer fresh-tok');

        expect((await getMacViewSession(platform))?.token).toBe('fresh-tok');
        expect(reloadSpy).not.toHaveBeenCalled();
    });

    it('returns null when refresh fails (401), clears only Mac session, never reloads or touches userstate', async () => {
        await setMacViewSession(platform, { token: 'expired-tok', baseUrl: 'http://mac.local:8080' });
        const transport = vi.fn<HttpTransport>()
            .mockResolvedValueOnce(jsonResponse({ success: false, errorCode: 202003 }, 401))
            .mockResolvedValueOnce(jsonResponse({ success: false, errorCode: 202001 }, 401));

        expect(await fetchMacWithSession(platform, transport, 'transactions/get.json?id=1')).toBeNull();
        expect(transport).toHaveBeenCalledTimes(2);
        expect(transport.mock.calls[1]?.[0]).toBe('http://mac.local:8080/api/v1/tokens/refresh.json');
        expect(await getMacViewSession(platform)).toBeNull();
        expect(reloadSpy).not.toHaveBeenCalled();
        expect(await platform.secureStore.getSecret('userstate')).toBe('local-userstate-secret');
        expect(await platform.keyValueStore.getItem('userstate')).toBe('{"token":"local-user-token"}');
    });

    it('stops after one retry when retry still returns 401 (original called exactly twice)', async () => {
        await setMacViewSession(platform, { token: 'expired-tok', baseUrl: 'http://mac.local:8080' });
        const transport = vi.fn<HttpTransport>()
            .mockResolvedValueOnce(jsonResponse({ success: false }, 401))
            .mockResolvedValueOnce(jsonResponse({ success: true, result: { newToken: 'fresh-tok' } }))
            .mockResolvedValueOnce(jsonResponse({ success: false }, 401));

        expect(await fetchMacWithSession(platform, transport, 'transactions/get.json?id=1')).toBeNull();
        expect(transport).toHaveBeenCalledTimes(3);
        expect(await getMacViewSession(platform)).toBeNull();
        expect(reloadSpy).not.toHaveBeenCalled();
    });

    it('swallows non-auth network errors and returns null without clearing session or reloading', async () => {
        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080' });
        const transport = vi.fn<HttpTransport>(async () => {
            throw new Error('network down');
        });
        expect(await fetchMacWithSession(platform, transport, 'transactions/get.json?id=1')).toBeNull();
        expect(transport).toHaveBeenCalledTimes(1);
        expect((await getMacViewSession(platform))?.token).toBe('tok-1');
        expect(reloadSpy).not.toHaveBeenCalled();
    });
});

describe('A13 onlinePictures', () => {
    let platform: MemoryPlatform;
    let reloadSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        platform = createMemoryPlatform();
        reloadSpy = vi.fn();
        vi.stubGlobal('location', { reload: reloadSpy });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('availability probe times out (3s cap respected), returns false, and caches result within 30s TTL', async () => {
        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080' });
        let now = 1_000_000;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            // Transport never settles on its own: AbortController + race must enforce the 3s timeout.
            const hangingTransport = vi.fn<HttpTransport>(() => new Promise<Response>(() => {}));
            const availability = createMacPictureAvailability(platform, hangingTransport, {
                ttlMs: 30_000,
                probeTimeoutMs: 30
            });

            expect(await availability.isMacPictureFetchAvailable()).toBe(false);
            expect(hangingTransport).toHaveBeenCalledTimes(1);

            now += 29_000;
            expect(await availability.isMacPictureFetchAvailable()).toBe(false);
            expect(hangingTransport).toHaveBeenCalledTimes(1);

            now += 2_000; // beyond 30s TTL -> probes again
            expect(await availability.isMacPictureFetchAvailable()).toBe(false);
            expect(hangingTransport).toHaveBeenCalledTimes(2);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it('availability returns false on network error, caches failure, and markMacUnreachable short-circuits', async () => {
        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080' });
        const transport = vi.fn<HttpTransport>(async () => {
            throw new Error('ECONNREFUSED');
        });
        const availability = createMacPictureAvailability(platform, transport);

        expect(await availability.isMacPictureFetchAvailable()).toBe(false);
        expect(await availability.isMacPictureFetchAvailable()).toBe(false);
        expect(transport).toHaveBeenCalledTimes(1);

        transport.mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }));
        availability.markMacUnreachable();
        expect(await availability.isMacPictureFetchAvailable()).toBe(false);
        expect(transport).toHaveBeenCalledTimes(1);
    });

    it('availability returns false without probing when no Mac session exists', async () => {
        const transport = vi.fn<HttpTransport>(async () => new Response('ok'));
        const availability = createMacPictureAvailability(platform, transport);
        expect(await availability.isMacPictureFetchAvailable()).toBe(false);
        expect(transport).not.toHaveBeenCalled();
    });

    it('fetchServerPictureUrls returns null with 0 transport calls when session is absent', async () => {
        const transport = vi.fn<HttpTransport>(async () => jsonResponse({ success: true }));
        const fetchUrls = createServerPictureUrlFetcher(platform, transport);
        expect(await fetchUrls('1001')).toBeNull();
        expect(transport).not.toHaveBeenCalled();
    });

    it('fetchServerPictureUrls fetches via transactions/get.json, returns originalUrl verbatim, and caches 60s', async () => {
        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080' });
        const serverOriginal = 'http://mac.local:8080/api/v1/transaction/picture/get.json?id=p1&token=a%2Fb%2Bc%3D&x=1';
        const transport = vi.fn<HttpTransport>(async () => jsonResponse({
            success: true,
            result: {
                id: '1001',
                pictures: [
                    { pictureId: 'p1', originalUrl: serverOriginal },
                    { pictureId: 'p2', originalUrl: 'https://cdn.example.com/raw/p2.jpg?token=t2' }
                ]
            }
        }));

        const fetchUrls = createServerPictureUrlFetcher(platform, transport);
        const first = await fetchUrls('1001');
        expect(first).toEqual({
            p1: serverOriginal,
            p2: 'https://cdn.example.com/raw/p2.jpg?token=t2'
        });
        expect(first?.['p1']).toBe(serverOriginal);
        expect(transport).toHaveBeenCalledTimes(1);
        const firstCall = transport.mock.calls[0];
        expect(firstCall?.[0]).toBe(
            'http://mac.local:8080/api/v1/transactions/get.json?id=1001&with_pictures=true&with_notes=false&trim_account=true&trim_category=true&trim_tag=true'
        );
        expect(headerValue(firstCall?.[1], 'Authorization')).toBe('Bearer tok-1');

        const second = await fetchUrls('1001');
        expect(second).toEqual(first);
        expect(transport).toHaveBeenCalledTimes(1);
    });

    it('end-to-end layer 3: 401 -> single refresh -> retry succeeds -> returns server originalUrl untouched', async () => {
        await setMacViewSession(platform, { token: 'stale-tok', baseUrl: 'http://mac.local:8080' });
        const serverOriginal = 'http://mac.local:8080/pic/get.json?token=derived-signed-token';
        const transport = vi.fn<HttpTransport>()
            .mockResolvedValueOnce(jsonResponse({ success: false, errorCode: 202003 }, 401))
            .mockResolvedValueOnce(jsonResponse({ success: true, result: { newToken: 'fresh-tok' } }))
            .mockResolvedValueOnce(jsonResponse({
                success: true,
                result: { pictures: [{ pictureId: 'pic-9', originalUrl: serverOriginal }] }
            }));

        const fetchUrls = createServerPictureUrlFetcher(platform, transport);
        const urls = await fetchUrls('1002');
        expect(urls).toEqual({ 'pic-9': serverOriginal });
        expect(transport).toHaveBeenCalledTimes(3);
        const refreshCalls = transport.mock.calls.filter((call) => call[0].endsWith('tokens/refresh.json'));
        expect(refreshCalls).toHaveLength(1);
        expect(headerValue(transport.mock.calls[2]?.[1], 'Authorization')).toBe('Bearer fresh-tok');
        expect(reloadSpy).not.toHaveBeenCalled();
    });

    it('fetchServerPictureUrls returns null on refresh failure, network failure, and timeout; never reloads', async () => {
        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080' });

        const refresh401Transport = vi.fn<HttpTransport>()
            .mockResolvedValueOnce(jsonResponse({ success: false }, 401))
            .mockResolvedValueOnce(jsonResponse({ success: false }, 401));
        expect(await createServerPictureUrlFetcher(platform, refresh401Transport)('1003')).toBeNull();
        expect(refresh401Transport).toHaveBeenCalledTimes(2);
        expect(reloadSpy).not.toHaveBeenCalled();

        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080' });
        const netErrTransport = vi.fn<HttpTransport>(async () => {
            throw new Error('socket hang up');
        });
        expect(await createServerPictureUrlFetcher(platform, netErrTransport)('1004')).toBeNull();
        expect(netErrTransport).toHaveBeenCalledTimes(1);

        await setMacViewSession(platform, { token: 'tok-1', baseUrl: 'http://mac.local:8080' });
        const hangTransport = vi.fn<HttpTransport>(() => new Promise<Response>(() => {}));
        expect(await createServerPictureUrlFetcher(platform, hangTransport, { timeoutMs: 20 })('1005')).toBeNull();
        expect(reloadSpy).not.toHaveBeenCalled();
        expect(await platform.secureStore.getSecret('userstate')).toBeNull();
    });
});
