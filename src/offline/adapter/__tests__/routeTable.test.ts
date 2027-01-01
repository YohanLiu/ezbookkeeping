import { describe, expect, it, vi } from 'vitest';

import services from '@/lib/services';

import { okResponse, rejectLocal, runLocalCall } from '../response.ts';
import {
    classifyServiceMethod,
    LOCAL_PASSTHROUGH_METHODS,
    LOCAL_READ_METHODS,
    LOCAL_ROUTE_METHODS,
    LOCAL_WRITE_METHODS
} from '../routeTable.ts';

vi.hoisted(() => {
    const data = new Map<string, string>();
    const storage = {
        getItem: (key: string) => data.has(key) ? data.get(key) as string : null,
        setItem: (key: string, value: string) => { data.set(key, String(value)); },
        removeItem: (key: string) => { data.delete(key); },
        clear: () => { data.clear(); },
        key: (index: number) => Array.from(data.keys())[index] ?? null,
        get length() { return data.size; }
    };

    Object.assign(globalThis, {
        window: { location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/' }, localStorage: storage, sessionStorage: storage },
        localStorage: storage,
        sessionStorage: storage
    });
});

const VALID_CATEGORIES = ['local', 'passthrough', 'blocked', 'silentReadFallback'];

describe('routeTable', () => {
    it('classifies every exported service method and only allows setLocale passthrough', () => {
        const keys = Object.keys(services);
        expect(keys.length).toBeGreaterThan(100);

        for (const key of keys) {
            const category = classifyServiceMethod(key);
            expect(VALID_CATEGORIES).toContain(category);
            if (key === 'setLocale') {
                expect(category).toBe('passthrough');
            } else {
                expect(category).not.toBe('passthrough');
            }
        }

        expect(LOCAL_PASSTHROUGH_METHODS).toEqual(['setLocale']);
    });

    it('routes all specified read and write methods locally', () => {
        const expectedLocal = [
            'getAllAccounts', 'getAccount', 'getAllTransactionCategories', 'getAllTransactionTags',
            'getAllTransactionTagGroups', 'getAllTransactionTemplates', 'getTransactionTemplate',
            'getTransactions', 'getAllTransactionsByMonth', 'getTransaction', 'getTransactionAmounts',
            'getUnreconciledTransactionCounts', 'getTransactionDailyAmounts', 'getProfile',
            'getAllUserCustomIcons', 'getScheduledTransactionsInMonth',
            'getAllTransactions', 'getTransactionStatistics', 'getTransactionStatisticsTrends',
            'addTransaction', 'modifyTransaction', 'deleteTransaction',
            'uploadTransactionPicture', 'removeUnusedTransactionPicture'
        ];

        for (const name of expectedLocal) {
            expect(classifyServiceMethod(name)).toBe('local');
        }

        expect([...LOCAL_READ_METHODS, ...LOCAL_WRITE_METHODS]).toEqual(LOCAL_ROUTE_METHODS);
    });

    it('blocks non-local writes and unknown non-read methods by default', () => {
        const blocked = [
            'modifyAccount', 'createAccount', 'deleteAccount', 'updateProfile', 'addTransactionBatch',
            'modifyTransactionBatch', 'deleteTransactionBatch', 'updateTransactionCategory', 'addTransactionTag',
            'createTransactionTemplate', 'generateQrCodeUrl', 'authorize', 'refreshToken', 'someUnknownMutation'
        ];

        for (const name of blocked) {
            expect(classifyServiceMethod(name)).toBe('blocked');
        }

        expect(classifyServiceMethod('getLatestExchangeRates')).toBe('silentReadFallback');
        expect(classifyServiceMethod('querySomethingNotMirrored')).toBe('silentReadFallback');
        expect(classifyServiceMethod('unknownNewMethod')).toBe('blocked');
    });
});

describe('response helpers', () => {
    it('okResponse builds an Axios-like ApiResponse envelope', () => {
        const result = { items: [1, 2] };
        const res = okResponse(result);
        expect(res.data).toEqual({ success: true, result });
        expect(res.data.success).toBe(true);
        expect(res.data.result).toBe(result);
        expect(res.status).toBe(200);
        expect(res.statusText).toBe('OK');
        expect(res.headers).toEqual({});
        expect(res.config).toBeDefined();
    });

    it('rejectLocal builds non-silent and silent shapes', async () => {
        await expect(rejectLocal('nope', { errorCode: 202003, code: 'ERR_X' })).rejects.toEqual({
            message: 'nope',
            processed: false,
            code: 'ERR_X',
            response: {
                data: { success: false, errorCode: 202003, errorMessage: 'nope' }
            }
        });

        await expect(rejectLocal('quiet', { silent: true })).rejects.toMatchObject({
            message: 'quiet',
            processed: true
        });

        try {
            await rejectLocal('default code');
        } catch (err) {
            const e = err as { response: { data: { success: boolean; errorCode: number; errorMessage: string } }; processed: boolean };
            expect(e.processed).toBe(false);
            expect(e.response.data.success).toBe(false);
            expect(e.response.data.errorCode).toBe(0);
            expect(e.response.data.errorMessage).toBe('default code');
        }
    });

    it('runLocalCall wraps success, plain Error, and already-local rejects', async () => {
        const ok = await runLocalCall(async () => 42);
        expect(ok.data).toEqual({ success: true, result: 42 });
        expect(ok.status).toBe(200);

        await expect(runLocalCall(async () => { throw new Error('x'); })).rejects.toMatchObject({
            message: 'x',
            processed: false,
            response: { data: { success: false, errorMessage: 'x' } }
        });

        await expect(runLocalCall(async () => { throw 'plain string'; })).rejects.toMatchObject({
            message: 'plain string',
            processed: false
        });

        const localErr = { message: 'already', processed: true };
        await expect(runLocalCall(async () => { throw localErr; })).rejects.toBe(localErr);
    });
});
