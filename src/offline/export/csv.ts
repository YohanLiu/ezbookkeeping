/**
 * Pure CSV generator matching upstream ezbookkeeping default CSV exporter format
 * (方案 v3 §3.5 / §6.2): 14 columns, LF line endings, ReplaceDelimiters whitespace cleanup,
 * default NO UTF-8 BOM so files round-trip through ezbookkeeping's default CSV importer.
 */

export interface CsvTransactionInputRow {
    /** Optional transaction ID used to look up tags in `tagsByTransactionId`. */
    transactionId?: string;
    transactionTimeMs: number; // 毫秒 transaction_time
    timezoneUtcOffsetMinutes: number;
    dbType: number; // 1 余额调整 / 2 收入 / 3 支出 / 4 转账主腿
    amountMinor: string | number; // 分（字符串或安全整数），内部用 BigInt 处理
    relatedAccountAmountMinor?: string | number;
    comment: string;
    geoLongitude?: number | null;
    geoLatitude?: number | null;
    categoryId: string;
    accountId: string;
    relatedAccountId?: string;
}

const HEADER_COLUMNS = [
    'Time', 'Timezone', 'Type', 'Category', 'Sub Category', 'Account', 'Account Currency',
    'Amount', 'Account2', 'Account2 Currency', 'Account2 Amount',
    'Geographic Location', 'Tags', 'Description'
] as const;

const TYPE_NAME_MAP: Record<number, string> = {
    1: 'Balance Modification',
    2: 'Income',
    3: 'Expense',
    4: 'Transfer'
};

function sanitizeDelimiters(value: string): string {
    return value
        .replace(/\r\n/g, ' ')
        .replace(/\r/g, ' ')
        .replace(/\n/g, ' ')
        .replace(/,/g, ' ');
}

export function formatMinorAmountForCsv(minor: string | number): string {
    let v: bigint;
    try {
        if (typeof minor === 'number') {
            if (!Number.isFinite(minor)) {
                throw new Error('non-finite');
            }
            v = BigInt(Math.trunc(minor));
        } else {
            const s = String(minor ?? '').trim();
            if (!s) {
                throw new Error('empty');
            }
            v = BigInt(s);
        }
    } catch {
        console.debug('[offline/csv] invalid minor amount, fallback to 0.00:', minor);
        return '0.00';
    }
    const negative = v < 0n;
    const abs = negative ? -v : v;
    const whole = abs / 100n;
    const frac = (abs % 100n).toString().padStart(2, '0');
    return `${negative ? '-' : ''}${whole.toString()}.${frac}`;
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function formatTimeByRowOffset(timeMs: number, offsetMinutes: number): string {
    const d = new Date(timeMs + offsetMinutes * 60000);
    return `${String(d.getUTCFullYear()).padStart(4, '0')}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function formatTimezoneOffset(minutesRaw: number): string {
    const minutes = Number.isFinite(minutesRaw) ? Math.trunc(minutesRaw) : 0;
    const sign = minutes < 0 ? '-' : '+';
    const abs = Math.abs(minutes);
    return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function buildTransactionsCsv(input: {
    rows: CsvTransactionInputRow[];
    accountMap: Record<string, { name: string; currency: string }>;
    categoryMap: Record<string, { name: string; parentCategoryId: string }>;
    tagsByTransactionId?: Record<string, string[]>;
    includeBom?: boolean;
}): string {
    const lines: string[] = [HEADER_COLUMNS.join(',')];
    const tagsMap = input.tagsByTransactionId ?? {};

    for (const row of input.rows) {
        const cat = input.categoryMap[row.categoryId];
        let categoryName = '';
        let subCategoryName = '';
        if (cat) {
            subCategoryName = cat.name;
            if (String(cat.parentCategoryId ?? '0') === '0') {
                categoryName = cat.name;
            } else {
                const parent = input.categoryMap[String(cat.parentCategoryId)];
                categoryName = parent ? parent.name : '';
            }
        }

        const account = input.accountMap[row.accountId];
        const isTransfer = row.dbType === 4;
        const relAccountId = row.relatedAccountId ?? '';
        const relAccount = isTransfer ? input.accountMap[relAccountId] : undefined;

        const lon = Number(row.geoLongitude ?? 0);
        const lat = Number(row.geoLatitude ?? 0);
        const geo = (lon !== 0 || lat !== 0) ? `${lon.toFixed(6)} ${lat.toFixed(6)}` : '';

        const rawTags = row.transactionId !== undefined ? (tagsMap[String(row.transactionId)] ?? []) : [];
        const tagsText = rawTags
            .map((name) => name.replace(/;/g, ' '))
            .join(';');

        const cells: string[] = [
            formatTimeByRowOffset(row.transactionTimeMs, row.timezoneUtcOffsetMinutes),
            formatTimezoneOffset(row.timezoneUtcOffsetMinutes),
            TYPE_NAME_MAP[row.dbType] ?? '',
            categoryName,
            subCategoryName,
            account ? account.name : '',
            account ? account.currency : '',
            formatMinorAmountForCsv(row.amountMinor),
            isTransfer && relAccount ? relAccount.name : '',
            isTransfer && relAccount ? relAccount.currency : '',
            isTransfer ? formatMinorAmountForCsv(row.relatedAccountAmountMinor ?? '0') : '',
            geo,
            tagsText,
            row.comment ?? ''
        ].map(sanitizeDelimiters);

        lines.push(cells.join(','));
    }

    const body = lines.join('\n') + '\n';
    return input.includeBom === true ? `\uFEFF${body}` : body;
}
