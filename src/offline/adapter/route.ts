/**
 * Unified offline routing proxy for `services.ts` (A27, task §1.4 item 3, plan §6.4).
 *
 * - Non-offline mode (`!isOfflineMode()`): returns `baseServices` unchanged (same reference).
 * - Offline mode: wraps `baseServices` in a `Proxy` (cached per `baseServices` via `WeakMap`) that
 *   NEVER invokes axios or token-refresh interceptors for local/blocked/fallback routes, so auth
 *   error codes (e.g. 202003) cannot trigger `clearCurrentTokenAndUserInfo` or `location.reload()`.
 * - Default local handlers are assembled lazily on first local call, using `getDbReady()` from
 *   `db/database.ts` and the platform registered via `setOfflineRoutePlatform(platform)` (called by
 *   U01 `runtime.ts` after platform init). ZERO imports of `runtime.ts`, `lib/services.ts`, or
 *   Capacitor bridges here (no circular dependency, pure web build dead-code elimination friendly).
 */

import { isOfflineMode } from '../env.ts';
import { getDbReady } from '../db/database.ts';
import type { SqliteDriver } from '../db/driver.ts';
import type { Platform } from '../platform/ports.ts';
import { classifyServiceMethod } from './routeTable.ts';
import { rejectLocal, runLocalCall } from './response.ts';
import { createReadRoutes } from './readRoutes.ts';
import {
    createLocalDraftResolvePictures,
    createWriteRoutes
} from './writeRoutes.ts';
import type { ResolvePicturesFn, WriteRoutes } from './writeRoutes.ts';
import { createDraftPicturePool } from './draftPicturePool.ts';
import type { PoolGetDriver } from './draftPicturePool.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous service route map signature
export type OfflineRouteHandler = (...args: any[]) => Promise<unknown>;

export interface OfflineRouteOverrides {
    getDriver?: PoolGetDriver;
    readHandlers?: Record<string, OfflineRouteHandler>;
    writeHandlers?: Record<string, OfflineRouteHandler>;
}

const WRITE_ROUTE_NAMES = [
    'addTransaction',
    'modifyTransaction',
    'deleteTransaction',
    'uploadTransactionPicture',
    'removeUnusedTransactionPicture'
] as const;

const OFFLINE_PLATFORM_NOT_READY_MESSAGE = '离线平台尚未初始化';

let offlineRoutePlatform: Platform | null = null;

/**
 * Registers the platform ports used by default local write routes and picture resolution.
 * Called once by U01 `runtime.ts` after platform initialization; tests pass `memoryPlatform`.
 */
export function setOfflineRoutePlatform(platform: Platform | null): void {
    offlineRoutePlatform = platform;
}

function blockedMessageFor(method: string): string {
    if (/batch/i.test(method)) {
        return '本地模式不支持批量修改/删除，请到网页版操作';
    }

    if (/account|category|tag|template|profile/i.test(method)) {
        return '本地模式不支持修改账户/基础资料/模板，请到网页版操作';
    }

    return '本地离线模式不支持此操作';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches public generic constraint
function createOfflineProxy<T extends Record<string, any>>(target: T,
    overrides?: OfflineRouteOverrides
): T {
    const getDriver: PoolGetDriver = overrides?.getDriver ?? (() => getDbReady());
    const asyncGetDriver = async (): Promise<SqliteDriver> => await getDriver();

    let defaultHandlers: Record<string, OfflineRouteHandler> | null = null;

    function getDefaultHandlers(): Record<string, OfflineRouteHandler> {
        if (defaultHandlers) {
            return defaultHandlers;
        }

        let resolverCache: { platform: Platform; fn: ResolvePicturesFn } | null = null;
        const resolvePictures: ResolvePicturesFn = async (transactionId: string) => {
            const platform = offlineRoutePlatform;
            if (!platform) {
                return undefined;
            }
            if (!resolverCache || resolverCache.platform !== platform) {
                resolverCache = {
                    platform,
                    fn: createLocalDraftResolvePictures(platform, getDriver)
                };
            }
            return resolverCache.fn(transactionId);
        };

        const readRoutes = createReadRoutes({
            getDriver: asyncGetDriver,
            resolvePictures
        });

        let writeCache: { platform: Platform; routes: WriteRoutes } | null = null;
        const getWriteRoutes = (): WriteRoutes => {
            const platform = offlineRoutePlatform;
            if (!platform) {
                throw new Error(OFFLINE_PLATFORM_NOT_READY_MESSAGE);
            }
            if (!writeCache || writeCache.platform !== platform) {
                const pool = createDraftPicturePool(platform, { getDriver });
                writeCache = {
                    platform,
                    routes: createWriteRoutes({
                        getDriver,
                        pool,
                        platform,
                        resolvePictures
                    })
                };
            }
            return writeCache.routes;
        };

        const defaults: Record<string, OfflineRouteHandler> = { ...readRoutes };
        for (const name of WRITE_ROUTE_NAMES) {
            defaults[name] = async (...args: unknown[]) => {
                const writeRoute = getWriteRoutes()[name] as OfflineRouteHandler;
                return await writeRoute(...args);
            };
        }

        defaultHandlers = defaults;
        return defaults;
    }

    function resolveLocalHandler(prop: string): OfflineRouteHandler | undefined {
        return (
            overrides?.readHandlers?.[prop] ??
            overrides?.writeHandlers?.[prop] ??
            getDefaultHandlers()[prop]
        );
    }

    const methodCache = new Map<string, unknown>();

    return new Proxy(target, {
        get(proxyTarget, prop, receiver): unknown {
            if (typeof prop !== 'string') {
                return Reflect.get(proxyTarget, prop, receiver);
            }
            if (prop === 'then') {
                return undefined;
            }

            if (methodCache.has(prop)) {
                return methodCache.get(prop);
            }

            const category = classifyServiceMethod(prop);
            let wrapped: unknown;

            switch (category) {
                case 'passthrough': {
                    const original: unknown = Reflect.get(proxyTarget, prop, proxyTarget);
                    wrapped = typeof original === 'function' ? original.bind(proxyTarget) : original;
                    break;
                }
                case 'silentReadFallback':
                    wrapped = () => rejectLocal('本地模式该只读接口不镜像', { silent: true });
                    break;
                case 'local':
                    wrapped = (...args: unknown[]) =>
                        runLocalCall(async () => {
                            const handler = resolveLocalHandler(prop);
                            if (!handler) {
                                throw new Error('未实现的本地路由: ' + prop);
                            }
                            return await handler(...args);
                        });
                    break;
                case 'blocked':
                    wrapped = () =>
                        rejectLocal(blockedMessageFor(prop), {
                            code: 'OFFLINE_WRITE_UNSUPPORTED'
                        });
                    break;
            }

            methodCache.set(prop, wrapped);
            return wrapped;
        }
    });
}

const defaultProxyCache = new WeakMap<object, object>();
const overrideProxyCache = new WeakMap<object, Map<OfflineRouteOverrides, object>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches spec-pinned generic constraint
export function wrapOfflineServices<T extends Record<string, any>>(baseServices: T,
    overrides?: OfflineRouteOverrides
): T {
    if (!isOfflineMode()) {
        return baseServices;
    }

    if (!overrides) {
        const cached = defaultProxyCache.get(baseServices);
        if (cached) {
            return cached as T;
        }
        const proxy = createOfflineProxy(baseServices);
        defaultProxyCache.set(baseServices, proxy);
        return proxy;
    }

    let byOverrides = overrideProxyCache.get(baseServices);
    if (!byOverrides) {
        byOverrides = new Map<OfflineRouteOverrides, object>();
        overrideProxyCache.set(baseServices, byOverrides);
    }
    const cached = byOverrides.get(overrides);
    if (cached) {
        return cached as T;
    }
    const proxy = createOfflineProxy(baseServices, overrides);
    byOverrides.set(overrides, proxy);
    return proxy;
}
