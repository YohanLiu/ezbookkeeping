/**
 * Local scheduled transaction occurrence calculation (`getScheduledTransactionsInMonth`)
 * following upstream Go `GetScheduledTimes` / `IsScheduledOnDate` / `GetScheduledTransactionFinalTime`
 * (方案 v3 §3.4 / §5). Pure helpers are deterministic and DB-independent.
 */

import type { SqliteDriver } from '../db/driver.ts';
import type { ScheduledTransactionOccurrenceResponse } from '@/models/transaction_template.ts';

const DAY_SEC = 86400;
const weekdayIndexMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function isValidTimeZone(name: string): boolean {
    if (!name || !name.trim()) {
        return false;
    }
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: name });
        return true;
    } catch {
        return false;
    }
}

export function getZoneOffsetMinutesAt(unixMs: number, timeZoneName: string, utcOffsetMinutes: number): number {
    if (!isValidTimeZone(timeZoneName)) {
        return utcOffsetMinutes;
    }
    try {
        const fmt = new Intl.DateTimeFormat('en-US', { timeZone: timeZoneName, timeZoneName: 'longOffset' });
        const parts = fmt.formatToParts(new Date(unixMs));
        const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
        const m = /^GMT([+-])(\d{2})(?::(\d{2}))?$/.exec(tzPart);
        if (m) {
            const h = Number(m[2]);
            const min = m[3] ? Number(m[3]) : 0;
            return m[1] === '-' ? -(h * 60 + min) : (h * 60 + min);
        }
        if (tzPart === 'GMT' || tzPart === 'UTC') {
            return 0;
        }
    } catch {
        // fall through to parts method
    }

    const p = getLocalPartsInZone(unixMs, timeZoneName, utcOffsetMinutes);
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return Math.round((localAsUtc - Math.floor(unixMs / 1000) * 1000) / 60000);
}

interface LocalParts {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    weekday: number;
}

function getLocalPartsInZone(unixMs: number, timeZoneName: string, utcOffsetMinutes: number): LocalParts {
    if (isValidTimeZone(timeZoneName)) {
        const fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: timeZoneName,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
            hourCycle: 'h23', weekday: 'short'
        });
        const parts = fmt.formatToParts(new Date(unixMs));
        const pick = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
        const weekdayStr = pick('weekday').slice(0, 3);
        return {
            year: Number(pick('year')),
            month: Number(pick('month')),
            day: Number(pick('day')),
            hour: Number(pick('hour')),
            minute: Number(pick('minute')),
            second: Number(pick('second')),
            weekday: weekdayIndexMap[weekdayStr] ?? 0
        };
    }
    const d = new Date(unixMs + utcOffsetMinutes * 60000);
    return {
        year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
        hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), weekday: d.getUTCDay()
    };
}

function zonedLocalToUtcMs(year: number, month: number, day: number, hour: number, minute: number, second: number, timeZoneName: string, utcOffsetMinutes: number): number {
    const guessUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
    if (!isValidTimeZone(timeZoneName)) {
        return guessUtcMs - utcOffsetMinutes * 60000;
    }
    const off1 = getZoneOffsetMinutesAt(guessUtcMs, timeZoneName, utcOffsetMinutes);
    const cand1 = guessUtcMs - off1 * 60000;
    const off2 = getZoneOffsetMinutesAt(cand1, timeZoneName, utcOffsetMinutes);
    return off2 === off1 ? cand1 : guessUtcMs - off2 * 60000;
}

const minOffsetCache = new Map<string, number>();

export function getMinimumTimezoneOffsetMinutes(createdUnixTime: number, timeZoneName: string, utcOffsetMinutes: number): number {
    if (createdUnixTime <= 0 || !isValidTimeZone(timeZoneName)) {
        return utcOffsetMinutes;
    }
    const year = new Date(createdUnixTime * 1000).getUTCFullYear();
    const key = `${timeZoneName}:${year}`;
    const cached = minOffsetCache.get(key);
    if (cached !== undefined) {
        return cached;
    }
    let minOff = Infinity;
    // Sample 1st and 15th of every month from Jan of creation year to Jan of next year (covers all DST transitions).
    for (let m = 0; m <= 12; m++) {
        for (const day of [1, 15]) {
            const ms = Date.UTC(year, m, day, 0, 0, 0);
            const off = getZoneOffsetMinutesAt(ms, timeZoneName, utcOffsetMinutes);
            if (off < minOff) {
                minOff = off;
            }
        }
    }
    const result = Number.isFinite(minOff) ? minOff : utcOffsetMinutes;
    minOffsetCache.set(key, result);
    return result;
}

export function getDateFirstTimeInTimezone(year: number, month: number, day: number, timeZoneName: string, utcOffsetMinutes: number): number | null {
    if (!isValidTimeZone(timeZoneName)) {
        const sec = Math.floor(Date.UTC(year, month - 1, day, 0, 0, 0) / 1000) - utcOffsetMinutes * 60;
        return sec;
    }
    const noonSec = Math.floor(zonedLocalToUtcMs(year, month, day, 12, 0, 0, timeZoneName, utcOffsetMinutes) / 1000);
    const midnightNum = ((year * 100 + month) * 100 + day) * 1000000;
    const toLocalNum = (tSec: number): number => {
        const p = getLocalPartsInZone(tSec * 1000, timeZoneName, utcOffsetMinutes);
        return (((p.year * 100 + p.month) * 100 + p.day) * 100 + p.hour) * 10000 + p.minute * 100 + p.second;
    };
    // Binary search smallest t in [noon - 30h, noon] whose local numeric time >= day 00:00:00.
    let lo = noonSec - 30 * 3600;
    let hi = noonSec;
    if (toLocalNum(hi) < midnightNum) {
        // Day skipped entirely in this timezone (e.g. date-line jump): no valid timestamp.
        return null;
    }
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (toLocalNum(mid) >= midnightNum) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    const found = getLocalPartsInZone(lo * 1000, timeZoneName, utcOffsetMinutes);
    if (found.year !== year || found.month !== month || found.day !== day) {
        return null;
    }
    return lo;
}

export interface TemplateScheduleInput {
    frequencyType: number;
    frequency: string;
    scheduledAt: number;
    startTimeSec: number | null;
    endTimeSec: number | null;
    timeZoneName: string;
    timeZoneUtcOffsetMinutes: number;
    createdUnixTime: number;
}

function isScheduledOnDate(
    template: TemplateScheduleInput,
    values: number[],
    local: LocalParts
): boolean {
    const ft = template.frequencyType;
    if (ft === 1) {
        return values.includes(local.weekday);
    }
    if (ft === 2) {
        for (let v of values) {
            if (v < 0) {
                const maxDay = new Date(Date.UTC(local.year, local.month, 0)).getUTCDate();
                v = maxDay + v + 1;
            }
            if (v === local.day) {
                return true;
            }
        }
        return false;
    }
    if (ft === 3) {
        return true;
    }
    if (ft === 4) {
        return values.includes(local.month * 100 + local.day);
    }
    if (ft === 5) {
        if (template.startTimeSec === null || values.length !== 1 || values[0]! <= 0) {
            return false;
        }
        const n = values[0]!;
        const anchorParts = getLocalPartsInZone(template.startTimeSec * 1000, template.timeZoneName, template.timeZoneUtcOffsetMinutes);
        const daysDiff = Math.round((Date.UTC(local.year, local.month - 1, local.day) - Date.UTC(anchorParts.year, anchorParts.month - 1, anchorParts.day)) / (DAY_SEC * 1000));
        return daysDiff >= 0 && daysDiff % n === 0;
    }
    return false;
}

export function computeTemplateOccurrences(template: TemplateScheduleInput, rangeStartSec: number, rangeEndSec: number): number[] {
    if (template.frequencyType === 0 || !template.frequency) {
        return [];
    }
    const rawParts = template.frequency.split(',');
    const values: number[] = [];
    for (const raw of rawParts) {
        const s = raw.trim();
        if (!/^-?\d+$/.test(s)) {
            return []; // StringArrayToInt64Array failure upstream
        }
        values.push(Number(s));
    }

    let start = rangeStartSec;
    let end = rangeEndSec;
    if (template.startTimeSec !== null && template.startTimeSec > start) {
        start = template.startTimeSec;
    }
    if (template.endTimeSec !== null && template.endTimeSec < end - 1) {
        end = template.endTimeSec + 1;
    }
    if (start >= end) {
        return [];
    }

    const refOffsetMin = getMinimumTimezoneOffsetMinutes(template.createdUnixTime, template.timeZoneName, template.timeZoneUtcOffsetMinutes);
    const startDate = new Date(start * 1000);
    const day0Ms = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate() - 2);
    const hits = new Set<number>();

    for (let daySec = Math.floor(day0Ms / 1000); daySec < end; daySec += DAY_SEC) {
        const expected = new Date((daySec + template.scheduledAt * 60 + refOffsetMin * 60) * 1000);
        const Y = expected.getUTCFullYear();
        const M = expected.getUTCMonth() + 1;
        const D = expected.getUTCDate();
        const H = expected.getUTCHours();
        const Min = expected.getUTCMinutes();

        let finalSec: number;
        if (H === 0 && Min === 0) {
            const firstSec = getDateFirstTimeInTimezone(Y, M, D, template.timeZoneName, template.timeZoneUtcOffsetMinutes);
            if (firstSec === null) {
                continue;
            }
            const check = getLocalPartsInZone(firstSec * 1000, template.timeZoneName, template.timeZoneUtcOffsetMinutes);
            if (check.year !== Y || check.month !== M || check.day !== D) {
                continue;
            }
            finalSec = firstSec;
        } else {
            finalSec = Math.floor(zonedLocalToUtcMs(Y, M, D, H, Min, 0, template.timeZoneName, template.timeZoneUtcOffsetMinutes) / 1000);
        }

        if (finalSec < start || finalSec >= end) {
            continue;
        }
        const local = getLocalPartsInZone(finalSec * 1000, template.timeZoneName, template.timeZoneUtcOffsetMinutes);
        if (isScheduledOnDate(template, values, local)) {
            hits.add(finalSec);
        }
    }
    return Array.from(hits).sort((a, b) => a - b);
}

interface TemplateDbRow {
    template_id: string | null;
    scheduled_frequency_type: number | string | null;
    scheduled_frequency: string | null;
    scheduled_start_time: number | string | null;
    scheduled_end_time: number | string | null;
    scheduled_at: number | string | null;
    scheduled_timezone_name: string | null;
    scheduled_timezone_utc_offset: number | string | null;
    created_unix_time: number | string | null;
}

export async function queryScheduledOccurrencesInMonthLocal(
    driver: SqliteDriver,
    params?: { year?: number; month?: number },
    options?: { nowSec?: number; localOffsetMinutes?: number }
): Promise<ScheduledTransactionOccurrenceResponse[]> {
    const nowSec = typeof options?.nowSec === 'number' && Number.isFinite(options.nowSec)
        ? Math.floor(options.nowSec)
        : Math.floor(Date.now() / 1000);
    const nowDate = new Date(nowSec * 1000);
    let year = params?.year;
    let month = params?.month;
    if (typeof year !== 'number' || !Number.isInteger(year) || year < 1 || year > 9999 ||
        typeof month !== 'number' || !Number.isInteger(month) || month < 1 || month > 12) {
        year = nowDate.getFullYear();
        month = nowDate.getMonth() + 1;
    }

    let monthStartSec: number;
    let nextMonthStartSec: number;
    if (typeof options?.localOffsetMinutes === 'number') {
        const offSec = options.localOffsetMinutes * 60;
        monthStartSec = Math.floor(Date.UTC(year, month - 1, 1) / 1000) - offSec;
        nextMonthStartSec = Math.floor(Date.UTC(year, month, 1) / 1000) - offSec;
    } else {
        monthStartSec = Math.floor(new Date(year, month - 1, 1).getTime() / 1000);
        nextMonthStartSec = Math.floor(new Date(year, month, 1).getTime() / 1000);
    }
    const windowStart = nowSec > monthStartSec ? nowSec : monthStartSec;

    const rows = await driver.query<TemplateDbRow>(
        `SELECT CAST("template_id" AS TEXT) AS "template_id", "scheduled_frequency_type", "scheduled_frequency", "scheduled_start_time", "scheduled_end_time", "scheduled_at", "scheduled_timezone_name", "scheduled_timezone_utc_offset", "created_unix_time"
         FROM "transaction_template"
         WHERE "deleted" = 0 AND "template_type" = 2 AND COALESCE("scheduled_frequency_type", 0) != 0 AND ("scheduled_end_time" IS NULL OR "scheduled_end_time" >= ?)
         ORDER BY "template_id" ASC`,
        [nowSec]
    );

    const out: ScheduledTransactionOccurrenceResponse[] = [];
    for (const row of rows) {
        const template: TemplateScheduleInput = {
            frequencyType: Number(row.scheduled_frequency_type ?? 0),
            frequency: String(row.scheduled_frequency ?? ''),
            scheduledAt: Number(row.scheduled_at ?? 0),
            startTimeSec: row.scheduled_start_time === null || row.scheduled_start_time === undefined ? null : Number(row.scheduled_start_time),
            endTimeSec: row.scheduled_end_time === null || row.scheduled_end_time === undefined ? null : Number(row.scheduled_end_time),
            timeZoneName: String(row.scheduled_timezone_name ?? ''),
            timeZoneUtcOffsetMinutes: Number(row.scheduled_timezone_utc_offset ?? 0),
            createdUnixTime: Number(row.created_unix_time ?? 0)
        };
        const times = computeTemplateOccurrences(template, windowStart, nextMonthStartSec);
        const idStr = String(row.template_id ?? '');
        for (const t of times) {
            out.push({ templateId: idStr, scheduledTime: t });
        }
    }

    out.sort((a, b) => {
        if (a.scheduledTime !== b.scheduledTime) {
            return a.scheduledTime - b.scheduledTime;
        }
        const ba = BigInt(a.templateId || '0');
        const bb = BigInt(b.templateId || '0');
        return ba < bb ? -1 : (ba > bb ? 1 : 0);
    });
    return out;
}
