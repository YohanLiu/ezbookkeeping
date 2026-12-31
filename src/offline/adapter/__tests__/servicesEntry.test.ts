import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';

const hoisted = vi.hoisted(() => {
    const reloadSpy = vi.fn();
    const data = new Map<string, string>();
    const storage = {
        getItem: (key: string) => data.has(key) ? data.get(key) as string : null,
        setItem: (key: string, value: string) => { data.set(key, String(value)); },
        removeItem: (key: string) => { data.delete(key); },
        clear: () => { data.clear(); },
        key: (index: number) => Array.from(data.keys())[index] ?? null,
        get length() { return data.size; }
    };
    const locationObj = {
        pathname: '/',
        origin: 'http://localhost',
        href: 'http://localhost/',
        reload: reloadSpy
    };

    Object.assign(globalThis, {
        window: {
            location: locationObj,
            localStorage: storage,
            sessionStorage: storage
        },
        location: locationObj,
        localStorage: storage,
        sessionStorage: storage
    });

    return { reloadSpy };
});

describe('services.ts offline entry wiring (U03)', () => {
    const openDrivers: SqliteDriver[] = [];
    let axiosGetSpy: ReturnType<typeof vi.spyOn>;
    let axiosPostSpy: ReturnType<typeof vi.spyOn>;
    let fetchSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        hoisted.reloadSpy.mockClear();
        axiosGetSpy = vi.spyOn(axios, 'get').mockResolvedValue({
            data: { success: true, result: { items: [{ id: 'online-icon' }] } },
            status: 200,
            statusText: 'OK',
            headers: {},
            config: {}
        });
        axiosPostSpy = vi.spyOn(axios, 'post').mockResolvedValue({
            data: { success: true, result: {} },
            status: 200,
            statusText: 'OK',
            headers: {},
            config: {}
        });
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled in test'));
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        delete (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'];
        for (const driver of openDrivers.splice(0)) {
            await driver.close?.();
        }
    });

    it('① __EBK_OFFLINE__=false: default import keeps original behavior and calls axios directly', async () => {
        vi.resetModules();
        vi.stubGlobal('__EBK_OFFLINE__', false);

        const { default: services } = await import('@/lib/services.ts');

        expect(typeof services.getTransactions).toBe('function');
        expect(typeof services.getAllUserCustomIcons).toBe('function');
        expect(typeof services.modifyAccount).toBe('function');

        const res = await services.getAllUserCustomIcons();
        expect(res.data.success).toBe(true);
        expect(res.data.result?.items).toEqual([{ id: 'online-icon' }]);
        expect(axiosGetSpy).toHaveBeenCalledTimes(1);
        expect(axiosGetSpy.mock.calls[0]?.[0]).toContain('custom_icons/list.json');
    });

    it('② __EBK_OFFLINE__=true with vi.resetModules: local reads resolve from sqlite and blocked writes never touch network', async () => {
        // wrapOfflineServices(baseServices) runs once at module evaluation time, so offline flag
        // MUST be stubbed after vi.resetModules() and before dynamic import('@/lib/services.ts').
        vi.resetModules();
        vi.stubGlobal('__EBK_OFFLINE__', true);

        const { setLocalDatabaseDriver, resetLocalDatabaseForTests } = await import('../../db/database.ts');
        const driver = await createTestDriverWithSchema();
        openDrivers.push(driver);
        await setLocalDatabaseDriver(driver);

        try {
            const { default: services } = await import('@/lib/services.ts');

            const icons = await services.getAllUserCustomIcons();
            expect(icons.data.success).toBe(true);
            expect(icons.data.result?.items).toEqual([]);

            const amounts = await services.getTransactionAmounts(
                { useTransactionTimezone: false, today: { startTime: 1700000000, endTime: 1700086399 } },
                [],
                [],
                ''
            );
            expect(amounts.data.success).toBe(true);
            expect(amounts.data.result).toBeDefined();
            expect(typeof amounts.data.result).toBe('object');

            const accountReq = { id: '101', name: 'Wallet', type: 1 } as unknown as Parameters<typeof services.modifyAccount>[0];
            await expect(services.modifyAccount(accountReq)).rejects.toMatchObject({
                processed: false,
                code: 'OFFLINE_WRITE_UNSUPPORTED'
            });
            await expect(services.updateProfile({} as Parameters<typeof services.updateProfile>[0])).rejects.toMatchObject({
                processed: false,
                code: 'OFFLINE_WRITE_UNSUPPORTED'
            });

            // Local route internally rejects with auth-style errorCode 202003: handled by local
            // reject wrapper (processed flag present), never entering axios response interceptor.
            const authError = Object.assign(new Error('token expired 202003'), {
                errorCode: 202003,
                response: { status: 401, data: { errorCode: 202003, success: false }, config: {} }
            });
            const failingDriver: SqliteDriver = {
                query: () => Promise.reject(authError),
                run: () => Promise.reject(authError),
                exec: () => Promise.reject(authError),
                withTransaction: () => Promise.reject(authError)
            };
            resetLocalDatabaseForTests(failingDriver);

            await expect(services.getAllAccounts({ visibleOnly: false })).rejects.toMatchObject({
                processed: false,
                message: expect.stringContaining('202003')
            });

            expect(axiosGetSpy).not.toHaveBeenCalled();
            expect(axiosPostSpy).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(hoisted.reloadSpy).not.toHaveBeenCalled();
        } finally {
            resetLocalDatabaseForTests();
        }
    });
});
