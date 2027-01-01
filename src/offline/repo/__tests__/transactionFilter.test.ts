import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    buildTagFilterCondition,
    buildKeywordCondition,
    combineFilterConditions
} from '../transactionFilter.ts';

async function insertTx(driver: SqliteDriver, id: string, relatedId: string | null = '0', comment = ''): Promise<void> {
    await driver.run(
        `INSERT INTO "transaction"
         ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time")
         VALUES (?, 1, 0, 3, '10', '20', 1700000000000, 0, 100, ?, ?, 1700000000, 1700000000, 0)`,
        [id, relatedId, comment]
    );
}

async function insertTagIdx(driver: SqliteDriver, indexId: string, tagId: string, txId: string | null, timeMs = 1700000000000, deleted = 0): Promise<void> {
    await driver.run(
        `INSERT INTO "transaction_tag_index"
         ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time")
         VALUES (?, 1, ?, ?, ?, ?, 1700000000)`,
        [indexId, deleted, timeMs, tagId, txId]
    );
}

async function idsMatching(driver: SqliteDriver, tagFilter?: string, kw?: string, matchMode?: number, window?: { minTimeMs?: number; maxTimeMs?: number }): Promise<string[]> {
    const f = combineFilterConditions(
        buildTagFilterCondition(tagFilter, window, 't'),
        buildKeywordCondition(kw, matchMode, 't')
    );
    const where = f.sql ? ` WHERE ${f.sql}` : '';
    const rows = await driver.query<{ id: string }>(`SELECT CAST(t."transaction_id" AS TEXT) AS id FROM "transaction" t${where}`, f.params);
    return rows.map((r) => String(r.id)).sort();
}

describe('transactionFilter (statistics tag/keyword conditions)', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
        // Base transactions: t1 has tag 11; t2 has tags 11 & 12; t3 has tag 12; t4 has no tags;
        // t5 has related_id = t1 (so t5 relates to t1's tag 11); t6 has related_id = 0.
        await insertTx(driver, '1001', '0', 'Alpha coffee');
        await insertTx(driver, '1002', '0', 'beta lunch');
        await insertTx(driver, '1003', '0', 'Gamma taxi');
        await insertTx(driver, '1004', '0', '');
        await insertTx(driver, '1005', '1001', 'related to t1');
        await insertTx(driver, '1006', '0', 'zero related');
        await insertTagIdx(driver, '9001', '11', '1001');
        await insertTagIdx(driver, '9002', '11', '1002');
        await insertTagIdx(driver, '9003', '12', '1002');
        await insertTagIdx(driver, '9004', '12', '1003');
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('supports types 0 HasAny, 1 HasAll, 2 NotHasAny, 3 NotHasAll on transaction_id and related_id', async () => {
        const t11: string[] = ['1001', '1002', '1005'];
        const both11And12: string[] = ['1002'];
        expect(await idsMatching(driver, '0:11')).toEqual(t11.sort());
        expect(await idsMatching(driver, '1:11,12')).toEqual(both11And12);
        expect(await idsMatching(driver, '0:11,12').then((r) => r.sort())).toEqual(['1001', '1002', '1003', '1005']);

        const notHasAny11 = await idsMatching(driver, '2:11');
        expect(notHasAny11).toEqual(['1003', '1004', '1006']);

        const notHasAll11And12 = await idsMatching(driver, '3:11,12');
        expect(notHasAll11And12).toEqual(['1001', '1003', '1004', '1005', '1006']);
    });

    it('handles none, empty/whitespace filters and multiple ; items combined with AND', async () => {
        const noneIds = await idsMatching(driver, 'none');
        expect(noneIds).toEqual(['1004', '1006']);
        expect(await idsMatching(driver, '')).toHaveLength(6);
        expect(await idsMatching(driver, '   ')).toHaveLength(6);
        expect(await idsMatching(driver, '0:11;0:12')).toEqual(['1002']);
    });

    it('applies subquery time window so out-of-window tag indexes do not match', async () => {
        await insertTx(driver, '1007', '0', 'windowed');
        await insertTagIdx(driver, '9007', '11', '1007', 1699999999000); // 1s before window
        const win = { minTimeMs: 1700000000000, maxTimeMs: 1700000005000 };
        const res = await idsMatching(driver, '0:11', undefined, undefined, win);
        expect(res).not.toContain('1007');
        expect(res).toContain('1001');
    });

    it('keyword matches only comment (not transaction_notes), respects matchMode and % wildcard, skips invalid items', async () => {
        await driver.run(
            `INSERT INTO "transaction_notes" ("transaction_id", "uid", "deleted", "content", "created_unix_time")
             VALUES ('1004', 1, 0, ?, 1700000000)`,
            [new TextEncoder().encode('Alpha hidden in notes')]
        );
        expect(await idsMatching(driver, undefined, 'Alpha')).toEqual(['1001']);
        expect(await idsMatching(driver, undefined, 'alpha', 0)).toEqual(['1001']); // SQLite default LIKE is ASCII case-insensitive
        expect(await idsMatching(driver, undefined, 'alpha', 1)).toEqual(['1001']);
        // '%' wildcard (not escaped): pattern '%%coffee%' matches 'Alpha coffee'
        expect(await idsMatching(driver, undefined, '%coffee')).toEqual(['1001']);
        expect(await idsMatching(driver, undefined, 'coffee')).toEqual(['1001']);

        // Invalid tagFilter items skipped without throwing
        expect(await idsMatching(driver, 'baditem;0:;x:11;9:11')).toHaveLength(6);
    });

    it('NULL defense: NULL transaction_id in tag subquery does not silently drop rows from NOT IN, related_id NULL safe', async () => {
        await insertTagIdx(driver, '9008', '99', null);
        const noneIds = await idsMatching(driver, 'none');
        expect(noneIds).toEqual(['1004', '1006']);
        const neg = await idsMatching(driver, '2:99');
        expect(neg).toEqual(expect.arrayContaining(['1001', '1002', '1003', '1004', '1005', '1006']));
        expect(neg).toHaveLength(6);
    });
});
