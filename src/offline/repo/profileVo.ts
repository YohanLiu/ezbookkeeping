/**
 * Local user profile and custom-icon VOs (A11, plan §6.4).
 *
 * - Reads ONLY the `user` whitelist mirror columns (never `password` / `salt` / `last_login_unix_time`).
 * - Returns every required `UserBasicInfo` / `UserProfileResponse` camelCase field plus `uid`
 *   (decimal string), with `lastLoginAt: 0` and `noPassword: true`.
 * - `getCustomIconsVO` returns `{ items: [], expiresAt }` matching `UserCustomIconListResponse`
 *   and `src/stores/userCustomIcon.ts` consumption.
 */

import type { UserBasicInfo, UserProfileResponse } from '@/models/user.ts';
import type { UserCustomIconListResponse } from '@/models/user_custom_icon.ts';
import { selectAllRowsSql } from '../db/codec.ts';
import type { SqlValue } from '../db/driver.ts';

/** Minimal structural query interface satisfied by both `SqliteDriver` and `SqliteTx`. */
export interface ProfileQueryRunner {
    query<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

export interface ProfileVO extends UserProfileResponse {
    readonly uid: string;
}

interface RawUserRow {
    uid: unknown;
    username: unknown;
    email: unknown;
    nickname: unknown;
    custom_avatar_type: unknown;
    default_account_id: unknown;
    use_last_reconciled_time: unknown;
    transaction_edit_scope: unknown;
    language: unknown;
    default_currency: unknown;
    first_day_of_week: unknown;
    fiscal_year_start: unknown;
    calendar_display_type: unknown;
    date_display_type: unknown;
    long_date_format: unknown;
    short_date_format: unknown;
    long_time_format: unknown;
    short_time_format: unknown;
    fiscal_year_format: unknown;
    currency_display_type: unknown;
    numeral_system: unknown;
    decimal_separator: unknown;
    digit_grouping_symbol: unknown;
    digit_grouping: unknown;
    coordinate_display_type: unknown;
    expense_amount_color: unknown;
    income_amount_color: unknown;
    email_verified: unknown;
}

function toText(value: unknown): string {
    return value === null || value === undefined ? '' : String(value);
}

function toIdText(value: unknown, fallback = '0'): string {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    return typeof value === 'bigint' ? value.toString() : String(value);
}

function toBool(value: unknown): boolean {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
        return Number(value) !== 0;
    }
    return value === '1' || value === 'true';
}

function toSafeNumber(value: unknown, fallback = 0): number {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

/**
 * Assembles `UserProfileResponse` (+ `uid: string`) from the single local `user` whitelist row.
 * Throws if the local `user` table has no row.
 */
export async function getProfileVO(driver: ProfileQueryRunner): Promise<ProfileVO> {
    const rows = await driver.query<RawUserRow>(`${selectAllRowsSql('user')} ORDER BY "uid" ASC LIMIT 1`);
    const row = rows[0];
    if (!row) {
        throw new Error('Local user profile row not found in "user" table');
    }

    const basicInfo: UserBasicInfo = {
        username: toText(row.username),
        email: toText(row.email),
        nickname: toText(row.nickname),
        avatar: '',
        defaultAccountId: toIdText(row.default_account_id),
        useLastReconciledTime: toBool(row.use_last_reconciled_time),
        transactionEditScope: toSafeNumber(row.transaction_edit_scope),
        language: toText(row.language),
        defaultCurrency: toText(row.default_currency),
        firstDayOfWeek: toSafeNumber(row.first_day_of_week),
        fiscalYearStart: toSafeNumber(row.fiscal_year_start),
        calendarDisplayType: toSafeNumber(row.calendar_display_type),
        dateDisplayType: toSafeNumber(row.date_display_type),
        longDateFormat: toSafeNumber(row.long_date_format),
        shortDateFormat: toSafeNumber(row.short_date_format),
        longTimeFormat: toSafeNumber(row.long_time_format),
        shortTimeFormat: toSafeNumber(row.short_time_format),
        fiscalYearFormat: toSafeNumber(row.fiscal_year_format),
        currencyDisplayType: toSafeNumber(row.currency_display_type),
        numeralSystem: toSafeNumber(row.numeral_system),
        decimalSeparator: toSafeNumber(row.decimal_separator),
        digitGroupingSymbol: toSafeNumber(row.digit_grouping_symbol),
        digitGrouping: toSafeNumber(row.digit_grouping),
        coordinateDisplayType: toSafeNumber(row.coordinate_display_type),
        expenseAmountColor: toSafeNumber(row.expense_amount_color),
        incomeAmountColor: toSafeNumber(row.income_amount_color),
        emailVerified: toBool(row.email_verified)
    };

    return {
        ...basicInfo,
        uid: toIdText(row.uid),
        noPassword: true,
        lastLoginAt: 0
    };
}

/** Empty custom-icon list VO (`items: []` plus future `expiresAt` unix seconds). */
export function getCustomIconsVO(): UserCustomIconListResponse {
    return {
        items: [],
        expiresAt: Math.floor(Date.now() / 1000) + 86400
    };
}
