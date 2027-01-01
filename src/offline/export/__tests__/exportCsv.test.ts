import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { exportLocalTransactionsCsv } from '../exportCsv.ts';
import { formatMinorAmountForCsv } from '../csv.ts';

async function seedData(db: SqliteDriver): Promise<void> {
    // 2 accounts
    const acc = async (id: string, name: string, cur: string) => {
        await db.run(`INSERT INTO "account" ("account_id", "uid", "deleted", "category", "type", "parent_account_id", "name", "currency", "balance") VALUES (?, 1, 0, 1, 1, '0', ?, ?, 0)`, [id, name, cur]);
    };
    await acc('101', '工资卡', 'CNY');
    await acc('102', '外币,卡', 'USD');

    // categories: parent '201' and child '202', flat '203'
    const cat = async (id: string, parent: string, name: string) => {
        await db.run(`INSERT INTO "transaction_category" ("category_id", "uid", "deleted", "type", "name", "parent_category_id", "icon", "color", "display_order", "hidden", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time") VALUES (?, 1, 0, 3, ?, ?, '', '', 0, 0, '', 1700000000, 1700000000, 0)`, [id, name, parent]);
    };
    try {
        await cat('201', '0', '娱乐');
        await cat('202', '201', '游戏');
        await cat('203', '0', '餐饮');
    } catch {
        // fallback minimal insert in case category has fewer NOT NULL columns
        for (const [id, parent, name] of [['201', '0', '娱乐'], ['202', '201', '游戏'], ['203', '0', '餐饮']] as const) {
            await db.run(`INSERT INTO "transaction_category" ("category_id", "uid", "deleted", "type", "name", "parent_category_id", "display_order", "hidden") VALUES (?, 1, 0, 3, ?, ?, 0, 0)`, [id, name, parent]);
        }
    }

    // tags 301, 302
    for (const [id, name] of [['301', '必需'], ['302', '外食']] as const) {
        try {
            await db.run(`INSERT INTO "transaction_tag" ("tag_id", "uid", "deleted", "name", "color", "display_order", "tag_group_id", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time") VALUES (?, 1, 0, ?, '', 0, '0', '', 1700000000, 1700000000, 0)`, [id, name]);
        } catch {
            await db.run(`INSERT INTO "transaction_tag" ("tag_id", "uid", "deleted", "name") VALUES (?, 1, 0, ?)`, [id, name]);
        }
    }

    // rows: type 1, 2, 3, 4 main legs + type 5 second leg + deleted + 2 negative drafts
    const tx = async (id: string, type: number, amount: string, deleted = 0, catId = '202', accId = '101', relAcc = '0', relAmt = '0', comment = '', geoLon = 0, geoLat = 0) => {
        await db.run(
            `INSERT INTO "transaction" ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "related_account_id", "related_account_amount", "comment", "geo_longitude", "geo_latitude", "created_unix_time", "updated_unix_time", "deleted_unix_time")
             VALUES (?, 1, ?, ?, ?, ?, 1798000000000, 480, ?, '0', ?, ?, ?, ?, ?, 1700000000, 1700000000, 0)`,
            [id, deleted, type, catId, accId, amount, relAcc, relAmt, comment, geoLon, geoLat]
        );
    };
    await tx('3861055000000000101', 1, '1000', 0, '203', '101', '0', '0', '余额调整');
    await tx('3861055000000000102', 2, '2500', 0, '203', '101', '0', '0', '工资');
    await tx('3861055000000000103', 3, '1805', 0, '202', '101', '0', '0', '游戏,充值\n附"引号"', 120.1234564, 30);
    await tx('3861055000000000104', 4, '5000', 0, '203', '101', '102', '4950', '转账');
    await tx('3861055000000000105', 5, '5000', 0, '203', '102', '101', '4950', '第二腿'); // type=5 excluded
    await tx('3861055000000000106', 3, '999', 1, '202', '101', '0', '0', '软删'); // deleted excluded
    // 2 negative temporary drafts (unconfirmed)
    await tx('-1', 2, '100', 0, '203', '101', '0', '0', '草稿1');
    await tx('-2', 2, '200', 0, '203', '101', '0', '0', '草稿2');

    await db.run(`INSERT INTO "transaction_tag_index" ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time") VALUES (1, 1, 0, 1798000000000, '302', '3861055000000000103', 1700000000)`);
    await db.run(`INSERT INTO "transaction_tag_index" ("tag_index_id", "uid", "deleted", "transaction_time", "tag_id", "transaction_id", "created_unix_time") VALUES (2, 1, 0, 1798000000000, '301', '3861055000000000103', 1700000000)`);
}

describe('exportLocalTransactionsCsv (T06 orchestration)', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
        await seedData(driver);
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('exports only confirmed non-deleted main legs, excludes drafts with excludedDraftCount, local filename, no BOM, 14 clean cols', async () => {
        const writeSpy = vi.fn(async (fileName: string, _content: string) => { void _content; return { uri: 'file:///mock/' + fileName }; });
        const now = new Date(2027, 0, 1, 1, 15, 0);
        const res = await exportLocalTransactionsCsv({ getDriver: async () => driver, writePublicFile: writeSpy }, now);

        expect(res.fileName).toBe('ezbookkeeping-20270101-011500.csv');
        expect(res.fileName).toMatch(/^ezbookkeeping-\d{8}-\d{6}\.csv$/);
        expect(res.rowCount).toBe(4); // 4 confirmed main legs (type 1,2,3,4), excludes type5, deleted, drafts
        expect(res.excludedDraftCount).toBe(2);
        expect(res.uri).toBe('file:///mock/' + res.fileName);
        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(writeSpy.mock.calls[0]![1]).toBeDefined();
        const csv = writeSpy.mock.calls[0]![1];

        expect(csv.startsWith('\uFEFF')).toBe(false);
        expect(csv.startsWith('Time,')).toBe(true);
        const lines = csv.slice(0, -1).split('\n');
        expect(lines[0]).toBe('Time,Timezone,Type,Category,Sub Category,Account,Account Currency,Amount,Account2,Account2 Currency,Account2 Amount,Geographic Location,Tags,Description');
        for (const l of lines) {
            expect(l.split(',')).toHaveLength(14);
        }
        expect(lines.join('\n')).not.toContain('草稿1');

        const gameLine = lines.find((l) => l.includes('18.05'))!;
        expect(gameLine).toBeDefined();
        const gcols = gameLine.split(',');
        expect(gcols[4]).toBe('游戏');
        expect(gcols[3]).toBe('娱乐');
        expect(gcols[7]).toBe(formatMinorAmountForCsv('1805'));
        expect(gcols[11]).toBe('120.123456 30.000000');
        expect(gcols[12]).toBe('外食;必需'); // tag_index_id ASC: index 1 has tag 302(外食), index 2 has tag 301(必需)
        expect(gcols[13]).toBe('游戏 充值 附"引号"'); // comma -> space, newline -> space (comma after newline had no trailing space)

        const transferLine = lines.find((l) => l.split(',')[2] === 'Transfer')!;
        expect(transferLine.split(',')[8]).toBe('外币 卡'); // comma in account name sanitized to space
        expect(transferLine.split(',')[10]).toBe('49.50');
    });

    it('rejects when writePublicFile missing', async () => {
        await expect(exportLocalTransactionsCsv({ getDriver: async () => driver, writePublicFile: undefined })).rejects.toThrow('当前环境不支持写入公共文档目录');
    });

    it('0 exportable rows -> throws 本地暂无可导出的流水 and NEVER writes file', async () => {
        await driver.run(`DELETE FROM "transaction" WHERE "transaction_id" >= 0 OR 1=1`); // delete all transactions
        // Insert ONLY a negative unconfirmed draft
        await driver.run(`INSERT INTO "transaction" ("transaction_id", "uid", "deleted", "type", "category_id", "account_id", "transaction_time", "timezone_utc_offset", "amount", "related_id", "related_account_id", "comment", "created_unix_time", "updated_unix_time", "deleted_unix_time") VALUES (-9, 1, 0, 3, '10', '101', 1798000000000, 480, 100, '0', '0', 'only draft', 1700000000, 1700000000, 0)`);
        const spy = vi.fn(async (f: string) => ({ uri: f }));
        await expect(exportLocalTransactionsCsv({ getDriver: async () => driver, writePublicFile: spy })).rejects.toThrow('本地暂无可导出的流水');
        expect(spy).not.toHaveBeenCalled();
    });
});
