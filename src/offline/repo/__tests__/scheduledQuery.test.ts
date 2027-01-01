import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    computeTemplateOccurrences,
    getZoneOffsetMinutesAt,
    getMinimumTimezoneOffsetMinutes,
    getDateFirstTimeInTimezone,
    queryScheduledOccurrencesInMonthLocal,
    type TemplateScheduleInput
} from '../scheduledQuery.ts';

function baseTpl(over: Partial<TemplateScheduleInput>): TemplateScheduleInput {
    return {
        frequencyType: 3,
        frequency: '1',
        scheduledAt: 0,
        startTimeSec: null,
        endTimeSec: null,
        timeZoneName: '',
        timeZoneUtcOffsetMinutes: 0,
        createdUnixTime: 1700000000,
        ...over
    };
}

// Fixed-offset simple local date helper for UTC templates (utcOffset=0, fixed).
function utcLocalStr(unixSec: number): string {
    return new Date(unixSec * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

async function insertTemplate(driver: SqliteDriver, id: string, over: Partial<{
    deleted: number; templateType: number; freqType: number | null; freq: string; startSec: number | null;
    endSec: number | null; scheduledAt: number; zone: string | null; utcOffset: number; createdSec: number;
}> = {}): Promise<void> {
    const freqType = over.freqType === undefined ? 3 : over.freqType;
    await driver.run(
        `INSERT INTO "transaction_template"
         ("template_id", "uid", "deleted", "template_type", "name", "type", "category_id", "account_id",
          "scheduled_frequency_type", "scheduled_frequency", "scheduled_start_time", "scheduled_end_time",
          "scheduled_at", "scheduled_timezone_name", "scheduled_timezone_utc_offset",
          "tag_ids", "amount", "related_account_id", "related_account_amount", "hide_amount", "comment", "display_order", "created_unix_time", "updated_unix_time", "deleted_unix_time")
         VALUES (?, 1, ?, ?, 'tpl', 3, '10', '20', ?, ?, ?, ?, ?, ?, ?, '', 100, '0', 0, 0, '', 1, ?, ?, 0)`,
        [
            id, over.deleted ?? 0, over.templateType ?? 2, freqType, over.freq ?? '1',
            over.startSec === undefined ? null : over.startSec,
            over.endSec === undefined ? null : over.endSec,
            over.scheduledAt ?? 0, over.zone === undefined ? '' : over.zone, over.utcOffset ?? 0,
            over.createdSec ?? 1700000000, 1700000000
        ]
    );
}

function berlinLocalHms(unixSec: number): string {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(unixSec * 1000));
}

describe('scheduledQuery (plan schedule local calculation)', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('daily (3) and weekly (1) weekday numbering 0=Sun..6=Sat', () => {
        const jan4To11 = Date.UTC(2027, 0, 4) / 1000; // Mon 2027-01-04 .. Jan 11
        const daily = computeTemplateOccurrences(baseTpl({ frequencyType: 3 }), jan4To11, jan4To11 + 7 * 86400);
        expect(daily).toHaveLength(7);

        // Monday weekday=1, Sunday weekday=0: schedule Mon(1) & Sun(0)
        const weekly = computeTemplateOccurrences(baseTpl({ frequencyType: 1, frequency: '1,0' }), jan4To11, jan4To11 + 7 * 86400);
        expect(weekly).toHaveLength(2);
        // Mon Jan 4 comes before Sun Jan 10
        expect(new Date(weekly[0]! * 1000).getUTCDay()).toBe(1);
        expect(new Date(weekly[1]! * 1000).getUTCDay()).toBe(0);
        expect(new Date(weekly[0]! * 1000).getUTCDate()).toBe(4);
        expect(new Date(weekly[1]! * 1000).getUTCDate()).toBe(10);
    });

    it('monthly (2) positive and negative last day (-1, -2) across leap/non-leap Feb', () => {
        // Range covering Jan & Feb 2027 & Feb 2028 (leap year)
        const r0 = Date.UTC(2027, 0, 1) / 1000;
        const r1 = Date.UTC(2028, 2, 1) / 1000;
        const minus1 = computeTemplateOccurrences(baseTpl({ frequencyType: 2, frequency: '-1' }), r0, r1);
        const dates = minus1.map((t) => utcLocalStr(t).slice(0, 10));
        expect(dates).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-30', '2027-07-31', '2027-08-31', '2027-09-30', '2027-10-31', '2027-11-30', '2027-12-31', '2028-01-31', '2028-02-29']);

        const minus2 = computeTemplateOccurrences(baseTpl({ frequencyType: 2, frequency: '-2' }), Date.UTC(2027, 1, 1) / 1000, Date.UTC(2027, 2, 1) / 1000);
        expect(minus2).toHaveLength(1);
        expect(utcLocalStr(minus2[0]!).slice(0, 10)).toBe('2027-02-27');

        // Window starting mid-month does not return past dates
        const midStart = Date.UTC(2027, 0, 20) / 1000;
        const pos10 = computeTemplateOccurrences(baseTpl({ frequencyType: 2, frequency: '10' }), midStart, r1);
        expect(pos10.every((t) => t >= midStart)).toBe(true);
        expect(utcLocalStr(pos10[0]!).slice(0, 10)).toBe('2027-02-10');
    });

    it('yearly (4) MMDD incl leap 0229, every N days (5) anchored at template startTimeSec', () => {
        const yrRange0 = Date.UTC(2027, 0, 1) / 1000;
        const yrRange1 = Date.UTC(2029, 0, 1) / 1000;
        const dec5 = computeTemplateOccurrences(baseTpl({ frequencyType: 4, frequency: '1205' }), yrRange0, yrRange1);
        expect(dec5.map((t) => utcLocalStr(t).slice(5, 10))).toEqual(['12-05', '12-05']);

        const leap = computeTemplateOccurrences(baseTpl({ frequencyType: 4, frequency: '229' }), yrRange0, Date.UTC(2030, 0, 1) / 1000);
        expect(leap).toHaveLength(1);
        expect(utcLocalStr(leap[0]!).slice(0, 10)).toBe('2028-02-29');

        const anchorSec = Date.UTC(2027, 0, 10, 12, 0) / 1000; // noon anchor local date Jan 10
        const every3 = computeTemplateOccurrences(baseTpl({ frequencyType: 5, frequency: '3', startTimeSec: anchorSec }), Date.UTC(2027, 0, 1) / 1000, Date.UTC(2027, 0, 20) / 1000);
        expect(every3.map((t) => utcLocalStr(t).slice(8, 10))).toEqual(['13', '16', '19']); // Jan 10 00:00 is before startTimeSec (Jan 10 12:00) so excluded by start clamp
        expect(computeTemplateOccurrences(baseTpl({ frequencyType: 5, frequency: '3', startTimeSec: null }), 0, 99999999)).toEqual([]);
    });

    it('window clamp boundaries, empty/invalid frequency return []', () => {
        const anchor = Date.UTC(2027, 0, 10) / 1000;
        // startTimeSec clamps left
        const t1 = computeTemplateOccurrences(baseTpl({ frequencyType: 3, startTimeSec: anchor }), Date.UTC(2027, 0, 1) / 1000, anchor + 86400);
        expect(t1[0]).toBe(anchor);
        // endTimeSec truncates right (endTimeSec + 1 window)
        const t2 = computeTemplateOccurrences(baseTpl({ frequencyType: 3, endTimeSec: anchor + 86400 }), anchor, Date.UTC(2027, 1, 1) / 1000);
        expect(t2).toHaveLength(2); // Jan 10 and Jan 11 included, Jan 12 excluded

        expect(computeTemplateOccurrences(baseTpl({ frequencyType: 0 }), 0, 1e10)).toEqual([]);
        expect(computeTemplateOccurrences(baseTpl({ frequencyType: 3, frequency: '' }), 0, 1e10)).toEqual([]);
        expect(computeTemplateOccurrences(baseTpl({ frequencyType: 1, frequency: '1,abc' }), 0, 1e10)).toEqual([]);
        expect(computeTemplateOccurrences(baseTpl({ frequencyType: 1, frequency: 'x' }), 0, 1e10)).toEqual([]);
        // start >= end returns []
        expect(computeTemplateOccurrences(baseTpl({ frequencyType: 3 }), anchor, anchor)).toEqual([]);
    });

    it('DST: Berlin minimum offset +60 vs stored +120 gives Berlin 00:00:00 in July and January', () => {
        const createdJul = Date.UTC(2027, 6, 1, 12, 0) / 1000; // summer creation
        const berlinJuly = computeTemplateOccurrences(
            baseTpl({ frequencyType: 3, timeZoneName: 'Europe/Berlin', timeZoneUtcOffsetMinutes: 120, createdUnixTime: createdJul, scheduledAt: 1380 }),
            Date.UTC(2027, 6, 5) / 1000, Date.UTC(2027, 6, 8) / 1000
        );
        expect(berlinJuly.length).toBeGreaterThanOrEqual(3);
        for (const t of berlinJuly) {
            expect(berlinLocalHms(t)).toBe('00:00:00');
            expect(new Date(t * 1000).getUTCHours()).toBe(22); // CEST UTC+2 -> prev UTC day 22:00
        }

        const berlinJan = computeTemplateOccurrences(
            baseTpl({ frequencyType: 3, timeZoneName: 'Europe/Berlin', timeZoneUtcOffsetMinutes: 120, createdUnixTime: createdJul, scheduledAt: 1380 }),
            Date.UTC(2027, 0, 5) / 1000, Date.UTC(2027, 0, 8) / 1000
        );
        for (const t of berlinJan) {
            expect(berlinLocalHms(t)).toBe('00:00:00');
            expect(new Date(t * 1000).getUTCHours()).toBe(23); // CET UTC+1 -> prev UTC day 23:00
        }
    });

    it('DST helpers: getMinimumTimezoneOffsetMinutes, getZoneOffsetMinutesAt, America/Santiago skipped midnight', () => {
        expect(getMinimumTimezoneOffsetMinutes(0, 'Europe/Berlin', 120)).toBe(120);
        expect(getMinimumTimezoneOffsetMinutes(Date.UTC(2027, 6, 1) / 1000, 'Europe/Berlin', 120)).toBe(60);
        expect(getMinimumTimezoneOffsetMinutes(Date.UTC(2027, 6, 1) / 1000, 'America/New_York', -240)).toBe(-300);
        expect(getZoneOffsetMinutesAt(Date.UTC(2027, 0, 1), 'Europe/Berlin', 120)).toBe(60);
        expect(getZoneOffsetMinutesAt(Date.UTC(2027, 6, 1), 'Europe/Berlin', 120)).toBe(120);
        expect(getZoneOffsetMinutesAt(0, 'Invalid/Zone', -45)).toBe(-45);

        // America/Santiago 2027 DST start in September/October: find day where 00:00 is skipped (or returns first legal time in same date)
        // Chile 2027 DST starts first Sunday of Sept -> 2027-09-05 (00:00 -> 01:00). Verify firstSec lands on same local date and hour>=0 or null.
        const s = getDateFirstTimeInTimezone(2027, 9, 5, 'America/Santiago', -240);
        if (s !== null) {
            const local = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(s * 1000));
            expect(local).toBe('2027-09-05');
        }
        // Skipped whole calendar day (Pacific/Apia skipped 2011-12-30 entirely) -> null
        expect(getDateFirstTimeInTimezone(2011, 12, 30, 'Pacific/Apia', 840)).toBeNull();
        expect(getDateFirstTimeInTimezone(2027, 1, 1, 'Invalid/Zone', 120)).toBe(Math.floor(Date.UTC(2027, 0, 1) / 1000) - 120 * 60);
    });

    it('DB integration: filters, COALESCE NULL freqType, 63-bit ID, nowSec floor, numeric tie-break (9 before 10)', async () => {
        const nowSec = Date.UTC(2027, 0, 10) / 1000; // 2027-01-10 UTC, localOffsetMinutes = 0 for deterministic test
        const targetTime = Date.UTC(2027, 0, 15, 12, 0) / 1000;

        // Two templates at same scheduledTime with ids '9' and '10' -> numeric order 9 before 10
        const dailyAtNoon = 720;
        await insertTemplate(driver, '10', { freqType: 3, scheduledAt: dailyAtNoon, createdSec: targetTime });
        await insertTemplate(driver, '9', { freqType: 3, scheduledAt: dailyAtNoon, createdSec: targetTime });
        await insertTemplate(driver, '11', { freqType: 3, deleted: 1 });
        await insertTemplate(driver, '12', { templateType: 1 });
        await insertTemplate(driver, '13', { freqType: 0 });
        await insertTemplate(driver, '14', { freqType: null });
        await insertTemplate(driver, '3861054953741090817', { freqType: 3, scheduledAt: 900 });

        const out = await queryScheduledOccurrencesInMonthLocal(driver, { year: 2027, month: 1 }, { nowSec, localOffsetMinutes: 0 });
        expect(out.length).toBeGreaterThan(0);
        expect(out[0]!.templateId).toBe('9');
        expect(out[1]!.templateId).toBe('10');
        expect(out[0]!.scheduledTime).toBe(out[1]!.scheduledTime);

        const ids = new Set(out.map((o) => o.templateId));
        expect(ids.has('11')).toBe(false);
        expect(ids.has('12')).toBe(false);
        expect(ids.has('13')).toBe(false);
        expect(ids.has('14')).toBe(false);
        expect(ids.has('3861054953741090817')).toBe(true);

        // All scheduledTime >= nowSec (future floor) and Unix seconds magnitude (~1e9), sorted ascending
        for (let i = 0; i < out.length; i++) {
            expect(out[i]!.scheduledTime).toBeGreaterThanOrEqual(nowSec);
            expect(out[i]!.scheduledTime).toBeLessThan(2e9);
            if (i > 0) expect(out[i]!.scheduledTime).toBeGreaterThanOrEqual(out[i - 1]!.scheduledTime);
        }

        // Past month -> empty due to now lift
        const past = await queryScheduledOccurrencesInMonthLocal(driver, { year: 2026, month: 12 }, { nowSec, localOffsetMinutes: 0 });
        expect(past).toEqual([]);

        // Empty {} params does not throw
        await expect(queryScheduledOccurrencesInMonthLocal(driver, {}, { nowSec, localOffsetMinutes: 0 })).resolves.toBeInstanceOf(Array);
        await expect(queryScheduledOccurrencesInMonthLocal(driver)).resolves.toBeInstanceOf(Array);
    });
});
