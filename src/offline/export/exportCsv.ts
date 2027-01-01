/**
 * Orchestrates local confirmed-transactions CSV export (pure TS: no `@capacitor/*` or
 * `platform/capacitor.ts` import — file IO is injected via `writePublicFile`).
 *
 * Rules (方案 v3 §3.5 / §6.3):
 * - Excludes soft-deleted, type=5 second legs and negative temporary-ID unconfirmed drafts
 *   (`transaction_id >= 0`); unconfirmed drafts count is reported via `excludedDraftCount`.
 * - `rowCount === 0` never writes a file (a header-only CSV breaks ezbookkeeping's default
 *   importer which treats the empty trailing line as a data row and fails parsing `Time`).
 */

import type { SqliteDriver } from '../db/driver.ts';
import { buildTransactionsCsv, type CsvTransactionInputRow } from './csv.ts';

export interface ExportCsvDeps {
    getDriver: () => Promise<SqliteDriver>;
    writePublicFile?: ((fileName: string, content: string) => Promise<{ uri: string }>) | undefined;
}

export interface ExportCsvResult {
    fileName: string;
    uri: string;
    rowCount: number;
    excludedDraftCount: number;
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function makeLocalFileName(d: Date): string {
    const datePart = `${String(d.getFullYear()).padStart(4, '0')}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
    const timePart = `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
    return `ezbookkeeping-${datePart}-${timePart}.csv`;
}

interface ExportTxRow {
    transaction_id: unknown;
    category_id: unknown;
    account_id: unknown;
    related_account_id: unknown;
    type: unknown;
    transaction_time: unknown;
    timezone_utc_offset: unknown;
    amount: unknown;
    related_account_amount: unknown;
    comment: unknown;
    geo_longitude: unknown;
    geo_latitude: unknown;
}

export async function exportLocalTransactionsCsv(deps: ExportCsvDeps, now?: Date): Promise<ExportCsvResult> {
    if (!deps || typeof deps.getDriver !== 'function') {
        throw new Error('缺少本地数据库驱动');
    }
    const writePublicFile = deps.writePublicFile;
    if (!writePublicFile) {
        throw new Error('当前环境不支持写入公共文档目录');
    }

    const driver = await deps.getDriver();

    const txRows = await driver.query<ExportTxRow>(
        `SELECT CAST(t."transaction_id" AS TEXT) AS "transaction_id", CAST(t."category_id" AS TEXT) AS "category_id", CAST(t."account_id" AS TEXT) AS "account_id", CAST(t."related_account_id" AS TEXT) AS "related_account_id", t."type", t."transaction_time", t."timezone_utc_offset", CAST(t."amount" AS TEXT) AS "amount", CAST(t."related_account_amount" AS TEXT) AS "related_account_amount", t."comment", t."geo_longitude", t."geo_latitude"
         FROM "transaction" t
         WHERE t."deleted" = 0 AND t."type" IN (1, 2, 3, 4) AND t."transaction_id" >= 0
         ORDER BY t."transaction_time" DESC, t."transaction_id" DESC`
    );

    const draftCountRows = await driver.query<{ c: number | string }>(
        `SELECT COUNT(*) AS "c" FROM "transaction" t WHERE t."deleted" = 0 AND t."type" IN (1, 2, 3, 4) AND t."transaction_id" < 0`
    );
    const excludedDraftCount = Number(draftCountRows[0]?.c ?? 0);

    const rowCount = txRows.length;
    if (rowCount === 0) {
        throw new Error('本地暂无可导出的流水');
    }

    const accountRows = await driver.query<{ account_id: string | null; name: string | null; currency: string | null }>(
        `SELECT CAST("account_id" AS TEXT) AS "account_id", "name", "currency" FROM "account" WHERE "deleted" = 0`
    );
    const categoryRows = await driver.query<{ category_id: string | null; parent_category_id: string | null; name: string | null }>(
        `SELECT CAST("category_id" AS TEXT) AS "category_id", CAST("parent_category_id" AS TEXT) AS "parent_category_id", "name" FROM "transaction_category" WHERE "deleted" = 0`
    );
    const tagRows = await driver.query<{ tag_id: string | null; name: string | null }>(
        `SELECT CAST("tag_id" AS TEXT) AS "tag_id", "name" FROM "transaction_tag" WHERE "deleted" = 0`
    );
    const tagIndexRows = await driver.query<{ transaction_id: string | null; tag_id: string | null }>(
        `SELECT CAST(i."transaction_id" AS TEXT) AS "transaction_id", CAST(i."tag_id" AS TEXT) AS "tag_id" FROM "transaction_tag_index" i WHERE i."deleted" = 0 ORDER BY i."tag_index_id" ASC`
    );

    const accountMap: Record<string, { name: string; currency: string }> = {};
    for (const a of accountRows) {
        if (a.account_id !== null && a.account_id !== undefined) {
            accountMap[String(a.account_id)] = { name: String(a.name ?? ''), currency: String(a.currency ?? '') };
        }
    }
    const categoryMap: Record<string, { name: string; parentCategoryId: string }> = {};
    for (const c of categoryRows) {
        if (c.category_id !== null && c.category_id !== undefined) {
            categoryMap[String(c.category_id)] = {
                name: String(c.name ?? ''),
                parentCategoryId: String(c.parent_category_id ?? '0')
            };
        }
    }

    const tagNameById = new Map<string, string>();
    for (const t of tagRows) {
        if (t.tag_id !== null && t.tag_id !== undefined) {
            tagNameById.set(String(t.tag_id), String(t.name ?? ''));
        }
    }
    const tagsByTransactionId: Record<string, string[]> = {};
    for (const idx of tagIndexRows) {
        if (idx.transaction_id === null || idx.transaction_id === undefined || idx.tag_id === null || idx.tag_id === undefined) {
            continue;
        }
        const tagName = tagNameById.get(String(idx.tag_id));
        if (tagName === undefined) {
            continue;
        }
        const key = String(idx.transaction_id);
        const list = tagsByTransactionId[key] ?? [];
        list.push(tagName);
        tagsByTransactionId[key] = list;
    }

    const rows: CsvTransactionInputRow[] = txRows.map((r) => {
        const txId = String(r.transaction_id ?? '0');
        const relRaw = r.related_account_id;
        const relStr = relRaw === null || relRaw === undefined ? '0' : String(relRaw);
        return {
            transactionId: txId,
            transactionTimeMs: Number(r.transaction_time ?? 0),
            timezoneUtcOffsetMinutes: Number(r.timezone_utc_offset ?? 0),
            dbType: Number(r.type ?? 0),
            amountMinor: String(r.amount ?? '0'),
            ...(r.related_account_amount !== null && r.related_account_amount !== undefined
                ? { relatedAccountAmountMinor: String(r.related_account_amount) }
                : {}),
            comment: String(r.comment ?? ''),
            geoLongitude: Number(r.geo_longitude ?? 0),
            geoLatitude: Number(r.geo_latitude ?? 0),
            categoryId: String(r.category_id ?? '0'),
            accountId: String(r.account_id ?? '0'),
            relatedAccountId: relStr
        };
    });

    const content = buildTransactionsCsv({ rows, accountMap, categoryMap, tagsByTransactionId });
    const fileName = makeLocalFileName(now ?? new Date());
    const result = await writePublicFile(fileName, content);
    return { fileName, uri: result.uri, rowCount, excludedDraftCount };
}
