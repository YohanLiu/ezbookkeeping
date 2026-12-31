import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { useOverviewStore } from '@/stores/overview.ts';
import { DateRange } from '@/core/datetime.ts';
import { setDefaultTimezone } from '@/lib/datetime.ts';
import services from '@/lib/services.ts';

// The stores read window.location and localStorage when they are loaded and the test environment is node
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

function setOfflineFlag(value: boolean): void {
    (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = value;
}

describe('overview store offline short-circuit', () => {
    beforeEach(() => {
        setDefaultTimezone('UTC');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-10-18T12:00:00Z'));
        localStorage.clear();
        setActivePinia(createPinia());
    });

    afterEach(() => {
        delete (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'];
        vi.restoreAllMocks();
        vi.useRealTimers();
        setDefaultTimezone();
    });

    it('resolves fixed empty results without calling services in offline mode', async () => {
        setOfflineFlag(true);

        const getStatistics = vi.spyOn(services, 'getTransactionStatistics').mockRejectedValue(new Error('network should not be called'));
        const getAssetTrends = vi.spyOn(services, 'getTransactionStatisticsAssetTrends').mockRejectedValue(new Error('network should not be called'));

        const overviewStore = useOverviewStore();

        const statistics = await overviewStore.loadTransactionCategoryStatistics({ force: true, dateType: DateRange.ThisMonth.type });
        expect(Array.isArray(statistics.items)).toBe(true);
        expect(statistics.items).toEqual([]);
        expect(typeof statistics.startTime).toBe('number');
        expect(typeof statistics.endTime).toBe('number');

        const trends = await overviewStore.loadTransactionAssetTrends({ force: true, months: 6 });
        expect(Array.isArray(trends)).toBe(true);
        expect(trends).toEqual([]);

        // Subsequent cached calls still resolve without hitting services
        await expect(overviewStore.loadTransactionCategoryStatistics({ force: false, dateType: DateRange.ThisMonth.type })).resolves.toEqual(statistics);
        await expect(overviewStore.loadTransactionAssetTrends({ force: false, months: 6 })).resolves.toEqual(trends);

        expect(getStatistics).not.toHaveBeenCalled();
        expect(getAssetTrends).not.toHaveBeenCalled();
    });

    it('calls services normally when offline mode is disabled', async () => {
        setOfflineFlag(false);

        const statisticsResult = {
            startTime: 100,
            endTime: 200,
            items: [{ categoryId: 'c1', accountId: 'a1', amount: '12.34' }]
        };
        const trendsResult = [{ year: 2026, month: 10, day: 18, items: [] }];

        const getStatistics = vi.spyOn(services, 'getTransactionStatistics').mockResolvedValue({
            data: { success: true, result: statisticsResult }
        } as never);
        const getAssetTrends = vi.spyOn(services, 'getTransactionStatisticsAssetTrends').mockResolvedValue({
            data: { success: true, result: trendsResult }
        } as never);

        const overviewStore = useOverviewStore();

        await expect(overviewStore.loadTransactionCategoryStatistics({ force: true, dateType: DateRange.ThisMonth.type })).resolves.toEqual(statisticsResult);
        await expect(overviewStore.loadTransactionAssetTrends({ force: true, months: 6 })).resolves.toEqual(trendsResult);

        expect(getStatistics).toHaveBeenCalledTimes(1);
        expect(getAssetTrends).toHaveBeenCalledTimes(1);
    });
});
