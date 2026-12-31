/**
 * Local category / tag / tag-group VO assembly (A11, plan §6.4).
 *
 * - `listCategoryVOMap` returns `Record<number, TransactionCategoryInfoResponse[]>` keyed by
 *   `CategoryType` numeric values (`Income = 1`, `Expense = 2`, `Transfer = 3`). Sub-categories
 *   are nested under `subCategories` of top-level categories, matching upstream
 *   `getTransactionCategoryListByTypeResponse` and `store/transactionCategory.ts` consumption.
 * - `listTagVOs` maps `tag_group_id` -> `groupId` (`TransactionTagInfoResponse.groupId`).
 * - `listTagGroupVOs` maps `TransactionTagGroupInfoResponse` (`{ id, name, displayOrder }`, no `tags`),
 *   matching `services.getAllTransactionTagGroups` and `TransactionTagGroup.ofMulti`.
 */

import type { TransactionCategoryInfoResponse } from '@/models/transaction_category.ts';
import type { TransactionTagInfoResponse } from '@/models/transaction_tag.ts';
import type { TransactionTagGroupInfoResponse } from '@/models/transaction_tag_group.ts';
import type { SqlValue } from '../db/driver.ts';

/** Minimal structural query interface satisfied by both `SqliteDriver` and `SqliteTx`. */
export interface CatalogQueryRunner {
    query<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

interface RawCategoryRow {
    category_id: unknown;
    type: unknown;
    parent_category_id: unknown;
    name: unknown;
    display_order: unknown;
    icon: unknown;
    icon_type: unknown;
    color: unknown;
    hidden: unknown;
    comment: unknown;
}

interface RawTagRow {
    tag_id: unknown;
    name: unknown;
    tag_group_id: unknown;
    display_order: unknown;
    hidden: unknown;
}

interface RawTagGroupRow {
    tag_group_id: unknown;
    name: unknown;
    display_order: unknown;
}

const CATEGORY_TYPE_INCOME = 1;
const CATEGORY_TYPE_EXPENSE = 2;
const CATEGORY_TYPE_TRANSFER = 3;

function toDecimalString(value: unknown, fallback = '0'): string {
    if (value === null || value === undefined || value === '') {
        return fallback;
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    return String(value);
}

function toText(value: unknown): string {
    return value === null || value === undefined ? '' : String(value);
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

function toSafeNumber(value: unknown): number {
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? n : 0;
}

function toCategoryVO(row: RawCategoryRow): TransactionCategoryInfoResponse {
    return {
        id: toDecimalString(row.category_id),
        name: toText(row.name),
        parentId: toDecimalString(row.parent_category_id),
        type: toSafeNumber(row.type),
        icon: toText(row.icon),
        iconType: toSafeNumber(row.icon_type),
        color: toText(row.color),
        comment: toText(row.comment),
        displayOrder: toSafeNumber(row.display_order),
        hidden: toBool(row.hidden)
    };
}

/**
 * Returns all non-deleted categories grouped by numeric `type` (`CategoryType` values),
 * with sub-categories nested in `subCategories` and `display_order` / `id` ordering.
 */
export async function listCategoryVOMap(
    driver: CatalogQueryRunner
): Promise<Record<number, TransactionCategoryInfoResponse[]>> {
    const rows = await driver.query<RawCategoryRow>(
        `SELECT CAST("category_id" AS TEXT) AS "category_id", "type",
                CAST("parent_category_id" AS TEXT) AS "parent_category_id",
                "name", "display_order", "icon", "icon_type", "color", "hidden", "comment"
         FROM "transaction_category"
         WHERE "deleted" = 0
         ORDER BY "display_order" ASC, "category_id" ASC`
    );

    const voById = new Map<string, TransactionCategoryInfoResponse>();
    for (const row of rows) {
        voById.set(toDecimalString(row.category_id), toCategoryVO(row));
    }

    const subMap = new Map<string, TransactionCategoryInfoResponse[]>();
    for (const row of rows) {
        const parentId = toDecimalString(row.parent_category_id);
        const id = toDecimalString(row.category_id);
        if (parentId !== '0' && parentId !== id && voById.has(parentId)) {
            let bucket = subMap.get(parentId);
            if (!bucket) {
                bucket = [];
                subMap.set(parentId, bucket);
            }
            bucket.push(voById.get(id) as TransactionCategoryInfoResponse);
        }
    }

    const result: Record<number, TransactionCategoryInfoResponse[]> = {
        [CATEGORY_TYPE_INCOME]: [],
        [CATEGORY_TYPE_EXPENSE]: [],
        [CATEGORY_TYPE_TRANSFER]: []
    };

    for (const row of rows) {
        const parentId = toDecimalString(row.parent_category_id);
        const id = toDecimalString(row.category_id);
        if (parentId !== '0' && voById.has(parentId)) {
            continue;
        }
        const vo = voById.get(id) as TransactionCategoryInfoResponse;
        const subs = subMap.get(id);
        if (subs && subs.length > 0) {
            (vo as { subCategories?: TransactionCategoryInfoResponse[] }).subCategories = subs;
        }
        const type = vo.type;
        let list = result[type];
        if (!list) {
            list = [];
            result[type] = list;
        }
        list.push(vo);
    }

    return result;
}

/** Lists non-deleted transaction tags (`groupId` from `tag_group_id` column). */
export async function listTagVOs(driver: CatalogQueryRunner): Promise<TransactionTagInfoResponse[]> {
    const rows = await driver.query<RawTagRow>(
        `SELECT CAST("tag_id" AS TEXT) AS "tag_id", "name",
                CAST("tag_group_id" AS TEXT) AS "tag_group_id",
                "display_order", "hidden"
         FROM "transaction_tag"
         WHERE "deleted" = 0
         ORDER BY "display_order" ASC, "tag_id" ASC`
    );

    return rows.map((row) => ({
        id: toDecimalString(row.tag_id),
        name: toText(row.name),
        groupId: toDecimalString(row.tag_group_id),
        displayOrder: toSafeNumber(row.display_order),
        hidden: toBool(row.hidden)
    }));
}

/** Lists non-deleted transaction tag groups (`TransactionTagGroupInfoResponse` shape, no `tags`). */
export async function listTagGroupVOs(driver: CatalogQueryRunner): Promise<TransactionTagGroupInfoResponse[]> {
    const rows = await driver.query<RawTagGroupRow>(
        `SELECT CAST("tag_group_id" AS TEXT) AS "tag_group_id", "name", "display_order"
         FROM "transaction_tag_group"
         WHERE "deleted" = 0
         ORDER BY "display_order" ASC, "tag_group_id" ASC`
    );

    return rows.map((row) => ({
        id: toDecimalString(row.tag_group_id),
        name: toText(row.name),
        displayOrder: toSafeNumber(row.display_order)
    }));
}
