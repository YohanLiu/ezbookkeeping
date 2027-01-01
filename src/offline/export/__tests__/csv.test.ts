import { describe, expect, it } from 'vitest';

import { buildTransactionsCsv, formatMinorAmountForCsv, type CsvTransactionInputRow } from '../csv.ts';

const HEADER = 'Time,Timezone,Type,Category,Sub Category,Account,Account Currency,Amount,Account2,Account2 Currency,Account2 Amount,Geographic Location,Tags,Description';

function baseRow(over: Partial<CsvTransactionInputRow>): CsvTransactionInputRow {
    return {
        transactionId: '1',
        transactionTimeMs: Date.UTC(2026, 11, 30, 15, 25, 4), // UTC 15:25:04 -> +08:00 local 23:25:04
        timezoneUtcOffsetMinutes: 480,
        dbType: 3,
        amountMinor: 1800,
        comment: '',
        categoryId: 'c2',
        accountId: 'a1',
        ...over
    };
}

const accountMap = {
    a1: { name: '工作了', currency: 'CNY' },
    a2: { name: '储蓄卡', currency: 'USD' }
};

const categoryMap = {
    c1: { name: '休闲娱乐', parentCategoryId: '0' },
    c2: { name: '玩具游戏', parentCategoryId: 'c1' },
    c0: { name: '餐饮', parentCategoryId: '0' }
};

describe('csv.ts pure CSV builder (upstream ReplaceDelimiters semantics)', () => {
    it('header, LF endings, empty rows -> header+newline only, includeBom default false', () => {
        const empty = buildTransactionsCsv({ rows: [], accountMap, categoryMap });
        expect(empty).toBe(`${HEADER}\n`);
        expect(empty.startsWith('\uFEFF')).toBe(false);
        expect(buildTransactionsCsv({ rows: [], accountMap, categoryMap, includeBom: true }).startsWith('\uFEFF')).toBe(true);

        const one = buildTransactionsCsv({ rows: [baseRow({})], accountMap, categoryMap });
        expect(one.endsWith('\n')).toBe(true);
        expect(one.slice(0, -1).split('\n')).toHaveLength(2);
    });

    it('formatMinorAmountForCsv BigInt precision and invalid fallback', () => {
        expect(formatMinorAmountForCsv(5)).toBe('0.05');
        expect(formatMinorAmountForCsv(105)).toBe('1.05');
        expect(formatMinorAmountForCsv(1805)).toBe('18.05');
        expect(formatMinorAmountForCsv(-205)).toBe('-2.05');
        expect(formatMinorAmountForCsv('9007199254740993')).toBe('90071992547409.93');
        expect(formatMinorAmountForCsv('not-a-number')).toBe('0.00');
        expect(formatMinorAmountForCsv(NaN)).toBe('0.00');
    });

    it('category parent/sub rules, account, Amount and Time/Timezone formatting', () => {
        const csv = buildTransactionsCsv({ rows: [baseRow({})], accountMap, categoryMap });
        const cols = csv.trimEnd().split('\n')[1]!.split(',');
        expect(cols).toHaveLength(14);
        expect(cols[0]).toBe('2026-12-30 23:25:04');
        expect(cols[1]).toBe('+08:00');
        expect(cols[2]).toBe('Expense');
        expect(cols[3]).toBe('休闲娱乐');
        expect(cols[4]).toBe('玩具游戏');
        expect(cols[5]).toBe('工作了');
        expect(cols[6]).toBe('CNY');
        expect(cols[7]).toBe('18.00');
        expect(cols[8]).toBe('');
        expect(cols[9]).toBe('');
        expect(cols[10]).toBe('');

        // Level-one category has Category == Sub Category
        const flat = buildTransactionsCsv({ rows: [baseRow({ categoryId: 'c0' })], accountMap, categoryMap });
        const fc = flat.trimEnd().split('\n')[1]!.split(',');
        expect(fc[3]).toBe('餐饮');
        expect(fc[4]).toBe('餐饮');

        // Missing category -> empty category cols
        const miss = buildTransactionsCsv({ rows: [baseRow({ categoryId: 'missing' })], accountMap, categoryMap });
        const mc = miss.trimEnd().split('\n')[1]!.split(',');
        expect(mc[3]).toBe('');
        expect(mc[4]).toBe('');

        expect(formatTimezoneOffsetForTest(-300)).toBe('-05:00');
        expect(formatTimezoneOffsetForTest(0)).toBe('+00:00');
    });

    it('type labels, Account2 columns only for transfer dbType=4, related amount exact', () => {
        const rows = [
            baseRow({ dbType: 1, amountMinor: 500 }),
            baseRow({ dbType: 2, amountMinor: 1200 }),
            baseRow({ dbType: 3, amountMinor: 300 }),
            baseRow({ dbType: 4, amountMinor: 5000, relatedAccountAmountMinor: 4950, accountId: 'a1', relatedAccountId: 'a2' }),
            baseRow({ dbType: 99, amountMinor: 100 })
        ];
        const csv = buildTransactionsCsv({ rows, accountMap, categoryMap });
        const dataLines = csv.trimEnd().split('\n').slice(1);
        const tRows = dataLines.map((l) => l.split(','));
        expect(tRows.map((c) => c[2])).toEqual(['Balance Modification', 'Income', 'Expense', 'Transfer', '']);
        const tr = tRows[3]!;
        expect(tr[8]).toBe('储蓄卡');
        expect(tr[9]).toBe('USD');
        expect(tr[10]).toBe('49.50');
        expect(tRows[0]![8]).toBe('');
        expect(tRows[0]![9]).toBe('');
        expect(tRows[0]![10]).toBe('');
        // Unknown dbType with non-transfer still must not emit Account2 amount (isTransfer false)
        expect(tRows[4]![10]).toBe('');
    });

    it('ReplaceDelimiters cleanup: commas/newlines -> single space, quotes preserved unwrapped, every row splits to 14 cols', () => {
        const trickyAccountMap = {
            a1: { name: 'My, Account "Q"', currency: 'CNY' }
        };
        const trickyCatMap = {
            c2: { name: '玩具,\n游戏', parentCategoryId: 'c1' },
            c1: { name: '休闲\r\n娱乐', parentCategoryId: '0' }
        };
        const csv = buildTransactionsCsv({
            rows: [baseRow({ comment: '第一行\r\n第二行, 带"引号" 🎉', accountId: 'a1' })],
            accountMap: trickyAccountMap,
            categoryMap: trickyCatMap,
            tagsByTransactionId: { '1': ['tag,1', '工作;加班'] }
        });
        const lines = csv.slice(0, -1).split('\n');
        expect(lines).toHaveLength(2); // header + 1 row, no embedded newlines
        const cols = lines[0]!.split(',');
        expect(cols).toHaveLength(14);
        const rcols = lines[1]!.split(',');
        expect(rcols).toHaveLength(14);
        expect(rcols[3]).toBe('休闲 娱乐');
        expect(rcols[13]).toBe('第一行 第二行  带"引号" 🎉');
        expect(rcols[5]).toBe('My  Account "Q"');
        expect(rcols[12]).toBe('tag 1;工作 加班');
    });

    it('geo location 6-decimal lon lat with space, and timezone offset format helper', () => {
        const csv = buildTransactionsCsv({ rows: [baseRow({ geoLongitude: 120.1234564, geoLatitude: 30, timezoneUtcOffsetMinutes: -300 })], accountMap, categoryMap });
        const cols = csv.trimEnd().split('\n')[1]!.split(',');
        expect(cols[11]).toBe('120.123456 30.000000');
        expect(cols[1]).toBe('-05:00');
        expect(cols[0]).toBe('2026-12-30 10:25:04');
    });
});

function formatTimezoneOffsetForTest(min: number): string {
    return buildTransactionsCsv({ rows: [baseRow({ timezoneUtcOffsetMinutes: min })], accountMap, categoryMap }).trimEnd().split('\n')[1]!.split(',')[1]!;
}
