import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from '@vue/server-renderer';
import type { Component } from 'vue';
import type { Pinia } from 'pinia';
import { createPinia, setActivePinia } from 'pinia';

import MobileApp from '@/MobileApp.vue';
import { useTokensStore } from '@/stores/token.ts';
import { useAccountsStore } from '@/stores/account.ts';
import { useTransactionCategoriesStore } from '@/stores/transactionCategory.ts';
import { useTransactionTagsStore } from '@/stores/transactionTag.ts';
import { useUserCustomIconsStore } from '@/stores/userCustomIcon.ts';
import { useExchangeRatesStore } from '@/stores/exchangeRates.ts';
import { isUserLogined } from '@/lib/userstate.ts';
import { initOfflineRuntime } from '@/offline/runtime.ts';

vi.mock('@/locales/helpers.ts', () => ({
    useI18n: () => ({
        tt: (key: string) => key,
        getCurrentLanguageInfo: () => undefined,
        setLanguage: () => Promise.resolve({}),
        initLocale: () => Promise.resolve({})
    })
}));

vi.mock('@/router/mobile.ts', () => ({
    default: []
}));

vi.mock('@/lib/version.ts', () => ({
    isProduction: () => true
}));

vi.mock('@/offline/runtime.ts', async importOriginal => {
    const actual = await importOriginal<typeof import('@/offline/runtime.ts')>();
    return {
        ...actual,
        initOfflineRuntime: vi.fn().mockResolvedValue(undefined)
    };
});

vi.mock('@/offline/ui/OfflineRootOverlay.vue', () => ({
    default: {
        name: 'OfflineRootOverlayStub',
        setup: () => () => h('div', { 'data-test-offline-overlay': 'mounted' })
    }
}));

// The stores and MobileApp setup read window/localStorage/document in node environment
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

interface F7AppParams {
    serviceWorker?: {
        path?: string;
    };
}

const capturedF7App: { params: F7AppParams | null } = { params: null };

const F7AppStub: Component = {
    name: 'F7AppStub',
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
        capturedF7App.params = attrs as F7AppParams;
        return () => h('div', { class: 'f7-app-stub' }, slots['default']?.());
    }
};

const F7ViewStub: Component = {
    name: 'F7ViewStub',
    setup: () => () => h('div', { class: 'f7-view-stub' })
};

async function renderMobileApp(offline: boolean, pinia: Pinia): Promise<string> {
    (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = offline;
    (globalThis as Record<string, unknown>)['document'] = { querySelector: () => null, addEventListener: () => undefined };

    const app = createSSRApp(MobileApp);
    app.use(pinia);
    setActivePinia(pinia);
    app.component('f7-app', F7AppStub);
    app.component('f7-view', F7ViewStub);

    return renderToString(app);
}

describe('MobileApp offline wiring', () => {
    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        capturedF7App.params = null;
        vi.mocked(initOfflineRuntime).mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
        delete (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'];
        delete (globalThis as Record<string, unknown>)['document'];
        vi.restoreAllMocks();
    });

    it('disables service worker, skips token refresh, initializes local runtime and mounts overlay in offline mode', async () => {
        localStorage.setItem('ebk_offline_local_session', JSON.stringify({ deviceId: 'dev-offline', createdAt: Date.now() }));

        const pinia = createPinia();
        setActivePinia(pinia);
        const refreshSpy = vi.spyOn(useTokensStore(pinia), 'refreshTokenAndRevokeOldToken').mockResolvedValue({} as never);
        const loadAccountsSpy = vi.spyOn(useAccountsStore(pinia), 'loadAllAccounts').mockResolvedValue([]);
        const categoriesSpy = vi.spyOn(useTransactionCategoriesStore(pinia), 'loadAllCategories').mockResolvedValue({});
        const tagsSpy = vi.spyOn(useTransactionTagsStore(pinia), 'loadAllTags').mockResolvedValue([]);
        const tagGroupsSpy = vi.spyOn(useTransactionTagsStore(pinia), 'loadAllTagGroups').mockResolvedValue([]);
        const iconsSpy = vi.spyOn(useUserCustomIconsStore(pinia), 'loadAllCustomIcons').mockResolvedValue([]);
        const exchangeRatesSpy = vi.spyOn(useExchangeRatesStore(pinia), 'autoUpdateExchangeRatesData').mockResolvedValue(undefined as never);

        const html = await renderMobileApp(true, pinia);
        await vi.waitFor(() => {
            expect(iconsSpy).toHaveBeenCalledTimes(1);
        });
        expect(loadAccountsSpy).toHaveBeenCalledTimes(1);
        expect(categoriesSpy).toHaveBeenCalledTimes(1);
        expect(tagsSpy).toHaveBeenCalledTimes(1);
        expect(tagGroupsSpy).toHaveBeenCalledTimes(1);

        expect(html).toContain('data-test-offline-overlay="mounted"');
        expect(capturedF7App.params?.serviceWorker?.path).toBeUndefined();
        expect(vi.mocked(initOfflineRuntime)).toHaveBeenCalledTimes(1);
        expect(refreshSpy).not.toHaveBeenCalled();
        expect(isUserLogined()).toBe(true);
        expect(exchangeRatesSpy).not.toHaveBeenCalled();
    });

    it('runs original token refresh and service worker path and does not mount overlay when not offline', async () => {
        localStorage.setItem('ebk_user_token', 'test-token');

        const pinia = createPinia();
        setActivePinia(pinia);
        const refreshSpy = vi.spyOn(useTokensStore(pinia), 'refreshTokenAndRevokeOldToken').mockResolvedValue({
            user: { language: 'en', expenseAmountColor: 0, incomeAmountColor: 0 },
            notificationContent: null
        } as never);
        const loadAccountsSpy = vi.spyOn(useAccountsStore(pinia), 'loadAllAccounts').mockResolvedValue([]);
        vi.spyOn(useExchangeRatesStore(pinia), 'removeExpiredExchangeRates').mockImplementation(() => undefined);
        const exchangeRatesSpy = vi.spyOn(useExchangeRatesStore(pinia), 'autoUpdateExchangeRatesData').mockResolvedValue(undefined as never);

        const html = await renderMobileApp(false, pinia);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(html).not.toContain('data-test-offline-overlay');
        expect(capturedF7App.params?.serviceWorker?.path).toBe('./sw.js');
        expect(vi.mocked(initOfflineRuntime)).not.toHaveBeenCalled();
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(loadAccountsSpy).not.toHaveBeenCalled();
        expect(exchangeRatesSpy).toHaveBeenCalledTimes(1);
    });
});
