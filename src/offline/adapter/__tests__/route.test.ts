import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransactionType } from '../../../core/transaction.ts';
import type { TransactionCreateRequest } from '../../../models/transaction.ts';
import { encodeRowDataToParams, upsertRowSql } from '../../db/codec.ts';
import { resetLocalDatabaseForTests } from '../../db/database.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { createDefaultRowData } from '../../outbox/rows.ts';
import type { RowData } from '../../protocol/types.ts';
import { createMemoryPlatform } from '../../platform/memory.ts';
import type { MemoryPlatform } from '../../platform/memory.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { LOCAL_ROUTE_METHODS, LOCAL_WRITE_METHODS } from '../routeTable.ts';
import { setOfflineRoutePlatform, wrapOfflineServices } from '../route.ts';
import type { OfflineRouteHandler, OfflineRouteOverrides } from '../route.ts';

const UID = '1001';
const ACCT_SOURCE = '101';
const CAT_EXPENSE = '201';
const TIME_SEC = 1700000000;

function fullRow(table: string, overrides: RowData = {}): RowData {
    return { ...createDefaultRowData(table), ...overrides };
}

async function insertFixture(qr: SqliteTx | SqliteDriver, table: string, overrides: RowData): Promise<void> {
    await qr.run(upsertRowSql(table), encodeRowDataToParams(table, fullRow(table, overrides)));
}

async function seedFixtures(driver: SqliteDriver): Promise<void> {
    await insertFixture(driver, 'user', { uid: UID, username: 'alice', email: 'alice@example.com' });
    await insertFixture(driver, 'account', {
        account_id: ACCT_SOURCE,
        uid: UID,
        name: 'Wallet USD',
        currency: 'USD',
        deleted: false
    });
    await insertFixture(driver, 'transaction_category', {
        category_id: CAT_EXPENSE,
        uid: UID,
        type: 2,
        name: 'Food',
        deleted: false
    });
    await driver.run('UPDATE "sync_state" SET "device_id" = ? WHERE "id" = 1', ['dev-route-a27']);
}

function makeCreateReq(overrides: Partial<TransactionCreateRequest> = {}): TransactionCreateRequest {
    return {
        type: TransactionType.Expense,
        categoryId: CAT_EXPENSE,
        time: TIME_SEC,
        utcOffset: 480,
        sourceAccountId: ACCT_SOURCE,
        destinationAccountId: '0',
        sourceAmount: 10000,
        destinationAmount: 0,
        hideAmount: false,
        tagIds: [],
        pictureIds: [],
        comment: 'comment',
        notes: 'notes',
        clientSessionId: '',
        ...overrides
    };
}

const BASE_METHOD_NAMES = [
    ...LOCAL_ROUTE_METHODS,
    'setLocale',
    'modifyAccount',
    'addAccount',
    'deleteAccount',
    'addTransactionCategory',
    'modifyTransactionCategory',
    'deleteTransactionCategory',
    'addTransactionTag',
    'modifyTransactionTag',
    'addTransactionTagGroup',
    'modifyTransactionTemplate',
    'deleteTransactionTemplate',
    'addTransactionBatch',
    'deleteTransactionBatch',
    'updateProfile',
    'getExchangeRates',
    'futureNewApi'
];

function createBaseServices() {
    const record: Record<string, ReturnType<typeof vi.fn>> = {};
    for (const name of BASE_METHOD_NAMES) {
        record[name] = vi.fn(async () => ({ fromBase: name }));
    }
    return record as Record<string, ReturnType<typeof vi.fn>> & {
        setLocale: ReturnType<typeof vi.fn>;
    };
}

function expectNoBaseCalls(base: Record<string, unknown>) {
    for (const [key, fn] of Object.entries(base)) {
        expect(vi.mocked(fn as ReturnType<typeof vi.fn>), `base.${key} should never be called`).not.toHaveBeenCalled();
    }
}

interface TestProxy {
    [key: string]: (...args: unknown[]) => Promise<{
        status: number;
        data: { success: boolean; result?: Record<string, unknown> | unknown[] | string | number };
    }>;
}

describe('offline adapter wrapOfflineServices (A27)', () => {
    let driver: SqliteDriver;
    let platform: MemoryPlatform;
    let base: ReturnType<typeof createBaseServices>;
    const prevOfflineFlag = (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'];

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
        await seedFixtures(driver);
        platform = createMemoryPlatform();
        base = createBaseServices();
        setOfflineRoutePlatform(platform);
        vi.stubGlobal('__EBK_OFFLINE__', true);
    });

    afterEach(async () => {
        setOfflineRoutePlatform(null);
        resetLocalDatabaseForTests();
        vi.unstubAllGlobals();
        (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = prevOfflineFlag;
        await driver.close?.();
    });

    it('① non-offline mode returns baseServices by exact reference and delegates to base', async () => {
        vi.stubGlobal('__EBK_OFFLINE__', false);
        const fakeHandlers = { getAllAccounts: vi.fn(async () => []) };
        const result = wrapOfflineServices(base, { readHandlers: fakeHandlers });

        expect(result).toBe(base);
        await (result['getAllAccounts'] as unknown as () => Promise<unknown>)();
        expect(base['getAllAccounts']).toHaveBeenCalledTimes(1);
        expect(fakeHandlers.getAllAccounts).not.toHaveBeenCalled();
        expect(wrapOfflineServices(base)).toBe(base);
    });

    it('caches proxy per baseServices, hides `then` (Promise.resolve safe), caches method identity & symbols', async () => {
        const sym = Symbol('meta');
        (base as unknown as Record<symbol, unknown>)[sym] = { tag: 'ok' };

        const proxy = wrapOfflineServices(base);
        expect(wrapOfflineServices(base)).toBe(proxy);
        expect((proxy as unknown as Record<string, unknown>)['then']).toBeUndefined();

        const resolved = await Promise.race([
            Promise.resolve(proxy),
            new Promise<never>((_, reject) => {
                setTimeout(() => reject(new Error('Promise.resolve(proxy) timed out')), 1000);
            })
        ]);
        expect(resolved).toBe(proxy);
        expect((proxy as unknown as Record<symbol, unknown>)[sym]).toEqual({ tag: 'ok' });

        const p1 = (proxy as unknown as Record<string, unknown>)['getAllAccounts'];
        const p2 = (proxy as unknown as Record<string, unknown>)['getAllAccounts'];
        expect(p1).toBe(p2);
    });

    it('routes ALL 24 local read/write methods to injected handlers returning {success:true,result} without touching base', async () => {
        const readHandlers: Record<string, OfflineRouteHandler> = {};
        const writeHandlers: Record<string, OfflineRouteHandler> = {};
        for (const name of LOCAL_ROUTE_METHODS) {
            const fn = vi.fn(async () => ({ route: name }));
            if ((LOCAL_WRITE_METHODS as readonly string[]).includes(name)) {
                writeHandlers[name] = fn;
            } else {
                readHandlers[name] = fn;
            }
        }

        const proxy = wrapOfflineServices(base, { readHandlers, writeHandlers }) as unknown as TestProxy;
        for (const name of LOCAL_ROUTE_METHODS) {
            const resp = await proxy[name]!({ arg: name }, 'extra');
            expect(resp.status).toBe(200);
            expect(resp.data).toEqual({ success: true, result: { route: name } });
        }
        expectNoBaseCalls(base);
    });

    it('② uses real default read routes with default getDbReady() driver: getAllUserCustomIcons resolves {success:true}', async () => {
        resetLocalDatabaseForTests(driver);
        const proxy = wrapOfflineServices(base) as unknown as TestProxy;

        const icons = await proxy['getAllUserCustomIcons']!();
        expect(icons.data.success).toBe(true);
        expect((icons.data.result as { items: unknown[] }).items).toEqual([]);

        const accounts = await proxy['getAllAccounts']!();
        expect(accounts.data.success).toBe(true);
        expect(Array.isArray(accounts.data.result)).toBe(true);
        expect((accounts.data.result as unknown[]).length).toBe(1);
        expectNoBaseCalls(base);
    });

    it('② forwards getTransactionAmounts 4 positional args verbatim', async () => {
        const amountsResult = { totalAmount: '123', categoryAmounts: [] };
        const getTransactionAmounts = vi.fn(async () => amountsResult);
        const proxy = wrapOfflineServices(base, {
            readHandlers: { getTransactionAmounts }
        }) as unknown as TestProxy;

        const params = { useTransactionTimezone: false, startTime: 1 };
        const exAcct = ['11'];
        const exCat = ['22'];
        const tagFilter = '33';
        const resp = await proxy['getTransactionAmounts']!(params, exAcct, exCat, tagFilter);

        expect(getTransactionAmounts).toHaveBeenCalledTimes(1);
        expect(getTransactionAmounts).toHaveBeenCalledWith(params, exAcct, exCat, tagFilter);
        expect(resp.data).toEqual({ success: true, result: amountsResult });
        expectNoBaseCalls(base);
    });

    it('setLocale is passthrough bound to base target (this preserved) and base spy called', async () => {
        const contextBase = {
            marker: 'bound-target',
            setLocale: vi.fn(function (this: { marker: string }, locale: string) {
                return `${this.marker}:${locale}`;
            })
        };
        const proxy = wrapOfflineServices(contextBase) as unknown as Record<string, (l: string) => unknown>;
        const bound = proxy['setLocale'] as (l: string) => unknown;
        expect(bound('zh-CN')).toBe('bound-target:zh-CN');
        expect(contextBase.setLocale).toHaveBeenCalledTimes(1);

        const spyProxy = wrapOfflineServices(base) as unknown as TestProxy;
        await spyProxy['setLocale']!('en');
        expect(base.setLocale).toHaveBeenCalledTimes(1);
        expect(base.setLocale).toHaveBeenCalledWith('en');
    });

    it('silentReadFallback rejects silently with processed:true and never calls base', async () => {
        const proxy = wrapOfflineServices(base) as unknown as TestProxy;
        await expect(proxy['getExchangeRates']!()).rejects.toMatchObject({
            message: '本地模式该只读接口不镜像',
            processed: true
        });
        expectNoBaseCalls(base);
    });

    it('③ blocked methods reject locally with OFFLINE_WRITE_UNSUPPORTED and categorized Chinese messages, base 0 calls', async () => {
        const proxy = wrapOfflineServices(base) as unknown as TestProxy;

        for (const name of ['addTransactionBatch', 'deleteTransactionBatch']) {
            await expect(proxy[name]!({ ids: ['1'] })).rejects.toMatchObject({
                processed: false,
                code: 'OFFLINE_WRITE_UNSUPPORTED',
                message: '本地模式不支持批量修改/删除，请到网页版操作',
                response: { data: { success: false, errorMessage: '本地模式不支持批量修改/删除，请到网页版操作' } }
            });
        }

        for (const name of ['modifyAccount', 'updateProfile', 'addTransactionCategory', 'modifyTransactionTemplate']) {
            await expect(proxy[name]!({})).rejects.toMatchObject({
                processed: false,
                code: 'OFFLINE_WRITE_UNSUPPORTED',
                message: '本地模式不支持修改账户/基础资料/模板，请到网页版操作'
            });
        }

        for (const name of ['futureNewApi', 'removeSomethingElse']) {
            await expect(proxy[name]!()).rejects.toMatchObject({
                processed: false,
                code: 'OFFLINE_WRITE_UNSUPPORTED',
                message: '本地离线模式不支持此操作'
            });
        }

        expectNoBaseCalls(base);
    });

    it('④ local handler error with 202003 errorCode becomes local reject and never triggers location.reload', async () => {
        const reloadSpy = vi.fn();
        vi.stubGlobal('location', { reload: reloadSpy });

        const readHandlers = {
            getAllAccounts: vi.fn(async () => {
                throw { message: 'auth expired 202003', errorCode: 202003 };
            }),
            getProfile: vi.fn(async () => {
                throw new Error('202003 token invalid');
            })
        };
        const proxy = wrapOfflineServices(base, { readHandlers }) as unknown as TestProxy;

        await expect(proxy['getAllAccounts']!()).rejects.toMatchObject({
            processed: false,
            message: 'auth expired 202003'
        });
        await expect(proxy['getProfile']!()).rejects.toMatchObject({
            processed: false,
            message: '202003 token invalid'
        });
        expect(reloadSpy).not.toHaveBeenCalled();
        expectNoBaseCalls(base);
    });

    it('throws clear local error for picture write routes when platform not initialized, while non-picture reads still work', async () => {
        setOfflineRoutePlatform(null);
        resetLocalDatabaseForTests(driver);
        const proxy = wrapOfflineServices(base) as unknown as TestProxy;

        await expect(
            proxy['uploadTransactionPicture']!({ pictureFile: new Blob([new Uint8Array([1])]) })
        ).rejects.toMatchObject({
            processed: false,
            message: '离线平台尚未初始化'
        });
        const icons = await proxy['getAllUserCustomIcons']!();
        expect(icons.data.success).toBe(true);
        expectNoBaseCalls(base);
    });

    it('⑦ full picture flow via default real handlers: uploadTransactionPicture -> addTransaction negative id -> removeUnused', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        resetLocalDatabaseForTests(driver);
        setOfflineRoutePlatform(platform);

        const overrides: OfflineRouteOverrides = {};
        const proxy = wrapOfflineServices(base, overrides) as unknown as TestProxy;
        const proxyDefault = wrapOfflineServices(base) as unknown as TestProxy;

        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
        const upResp = await proxyDefault['uploadTransactionPicture']!({
            pictureFile: new Blob([pngBytes], { type: 'image/png' })
        });
        expect(upResp.data.success).toBe(true);
        const pictureId = (upResp.data.result as { pictureId: string }).pictureId;
        expect(pictureId).toMatch(/^draftpic:[0-9a-f]{24}$/);

        const upUnused = await proxy['uploadTransactionPicture']!({
            pictureFile: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' })
        });
        const unusedPictureId = (upUnused.data.result as { pictureId: string }).pictureId;

        const addResp = await proxyDefault['addTransaction']!(makeCreateReq({ pictureIds: [pictureId] }));
        expect(addResp.data.success).toBe(true);
        const vo = addResp.data.result as { id: string; pictures?: { pictureId: string }[] };
        expect(Number(vo.id)).toBeLessThan(0);
        expect(vo.pictures?.map((p) => p.pictureId)).toContain(pictureId);

        const removeResp = await proxyDefault['removeUnusedTransactionPicture']!({ id: unusedPictureId });
        expect(removeResp.data).toEqual({ success: true, result: true });

        expect(fetchSpy).not.toHaveBeenCalled();
        expectNoBaseCalls(base);
    });

    it('⑥ route.ts source has NO static imports of runtime, services, or Capacitor bridge', () => {
        const source = readFileSync(new URL('../route.ts', import.meta.url), 'utf8');
        const staticImports = source.match(/^\s*import\s+[^;]+from\s+['"][^'"]+['"]/gm) ?? [];
        expect(staticImports.length).toBeGreaterThan(0);
        for (const line of staticImports) {
            expect(line).not.toMatch(/runtime|services|capacitor/);
        }
        expect(source).not.toMatch(/import\s*\(\s*['"][^'"]*runtime/);
    });
});
