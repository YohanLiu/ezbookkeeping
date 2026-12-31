import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Account } from '@/models/account.ts';
import type { AccountInfoResponse } from '@/models/account.ts';
import { CategoryType } from '@/core/category.ts';
import { TransactionCategory } from '@/models/transaction_category.ts';
import { TransactionTag } from '@/models/transaction_tag.ts';
import { TransactionTagGroup } from '@/models/transaction_tag_group.ts';
import { User } from '@/models/user.ts';
import type { UserBasicInfo, UserProfileResponse } from '@/models/user.ts';
import type { SqliteDriver, SqliteTx } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { getAccountVOById, listAccountVOs } from '../accountVo.ts';
import { listCategoryVOMap, listTagGroupVOs, listTagVOs } from '../catalogVo.ts';
import { getCustomIconsVO, getProfileVO } from '../profileVo.ts';

interface AccountFixture {
    accountId: string;
    parentAccountId?: string;
    category?: number;
    type?: number;
    name?: string;
    balance?: number | string;
    displayOrder?: number;
    hidden?: number;
    deleted?: number;
    extend?: string | Uint8Array | null;
}

interface TxFixture {
    txId: string;
    accountId: string;
    type: number;
    amount: number | string;
    relatedAmount?: number | string;
    deleted?: number;
}

async function insertAccount(db: SqliteTx, fixture: AccountFixture): Promise<void> {
    await db.run(
        'INSERT INTO "account" ' +
        '("account_id", "parent_account_id", "category", "type", "name", "icon", "icon_type", "color", ' +
        '"currency", "balance", "comment", "display_order", "hidden", "deleted", "extend") ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
            fixture.accountId,
            fixture.parentAccountId ?? '0',
            fixture.category ?? 2,
            fixture.type ?? 1,
            fixture.name ?? `Account ${fixture.accountId}`,
            42,
            0,
            '#ff0000',
            'USD',
            fixture.balance ?? 0,
            'note',
            fixture.displayOrder ?? 0,
            fixture.hidden ?? 0,
            fixture.deleted ?? 0,
            fixture.extend === undefined ? null : fixture.extend
        ]
    );
}

async function insertTx(db: SqliteTx, fixture: TxFixture): Promise<void> {
    await db.run(
        'INSERT INTO "transaction" ' +
        '("transaction_id", "account_id", "type", "amount", "related_account_amount", "deleted") ' +
        'VALUES (?, ?, ?, ?, ?, ?)',
        [
            fixture.txId,
            fixture.accountId,
            fixture.type,
            fixture.amount,
            fixture.relatedAmount ?? 0,
            fixture.deleted ?? 0
        ]
    );
}

describe('A11 account VO', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('uses local Σ for VO balance (parent + subAccounts) without mutating SQLite account.balance, and filters visibleOnly', async () => {
        await insertAccount(driver, {
            accountId: '9007199254740993',
            type: 2,
            category: 2,
            name: 'P',
            balance: '1000',
            displayOrder: 2
        });
        await insertAccount(driver, {
            accountId: '9007199254740994',
            parentAccountId: '9007199254740993',
            name: 'C',
            balance: '200',
            displayOrder: 1
        });
        await insertAccount(driver, {
            accountId: '9007199254740995',
            parentAccountId: '9007199254740993',
            name: 'C-hidden',
            balance: '999',
            displayOrder: 2,
            hidden: 1
        });
        await insertAccount(driver, {
            accountId: '9007199254740996',
            name: 'H-top',
            balance: '50',
            hidden: 1
        });
        await insertAccount(driver, {
            accountId: '777',
            name: 'Deleted',
            deleted: 1
        });

        // Parent local Σ: +500 income - 200 expense = 300 (soft-deleted +999 excluded).
        await insertTx(driver, { txId: '1', accountId: '9007199254740993', type: 2, amount: 500 });
        await insertTx(driver, { txId: '2', accountId: '9007199254740993', type: 3, amount: 200 });
        await insertTx(driver, { txId: '3', accountId: '9007199254740993', type: 2, amount: 999, deleted: 1 });
        // Child local Σ: -50 expense.
        await insertTx(driver, { txId: '4', accountId: '9007199254740994', type: 3, amount: 50 });

        const allVos = await listAccountVOs(driver);
        expect(allVos.map((v) => v.id).sort()).toEqual(['9007199254740993', '9007199254740996']);
        const vos = await listAccountVOs(driver, { visibleOnly: true });
        expect(vos).toHaveLength(1);
        const p = vos[0] as AccountInfoResponse;
        expect(p.id).toBe('9007199254740993');
        expect(p.parentId).toBe('0');
        expect(p.balance).toBe('300');
        expect(p.hidden).toBe(false);
        expect(typeof p.isAsset).toBe('boolean');
        expect(typeof p.isLiability).toBe('boolean');
        expect(p.subAccounts).toHaveLength(1);
        expect(p.subAccounts?.[0]?.id).toBe('9007199254740994');
        expect(p.subAccounts?.[0]?.balance).toBe('-50');
        expect(p.subAccounts?.[0]?.parentId).toBe('9007199254740993');

        // SQLite column values untouched.
        const rawBalances = await driver.query<{ account_id: string; balance: string | number }>(
            'SELECT CAST("account_id" AS TEXT) AS "account_id", "balance" FROM "account" ORDER BY "account_id" ASC'
        );
        const balanceMap = new Map(rawBalances.map((r) => [String(r.account_id), String(r.balance)]));
        expect(balanceMap.get('9007199254740993')).toBe('1000');
        expect(balanceMap.get('9007199254740994')).toBe('200');

        const visibleVos = await listAccountVOs(driver, { visibleOnly: true });
        expect(visibleVos).toHaveLength(1);
        expect(visibleVos[0]?.subAccounts?.map((s) => s.id)).toEqual(['9007199254740994']);

        const single = await getAccountVOById(driver, '9007199254740993');
        expect(single.balance).toBe('300');
        expect(single.subAccounts?.map((s) => s.id)).toEqual(['9007199254740994', '9007199254740995']);

        await expect(getAccountVOById(driver, '777')).rejects.toThrow();
        await expect(getAccountVOById(driver, '123456')).rejects.toThrow();
    });

    it('orders by display_order then id and maps extend credit card fields and credit-card defaults', async () => {
        await insertAccount(driver, { accountId: '300', displayOrder: 2 });
        await insertAccount(driver, { accountId: '200', displayOrder: 1 });
        await insertAccount(driver, { accountId: '100', displayOrder: 1 });
        const extend = new TextEncoder().encode(
            JSON.stringify({ creditCardStatementDate: 15, creditCardLimit: '50000', lastReconciledTime: 1700000000 })
        );
        await insertAccount(driver, {
            accountId: '400',
            category: 3,
            displayOrder: 3,
            extend
        });
        await insertAccount(driver, { accountId: '500', category: 3, displayOrder: 4 });

        const vos = await listAccountVOs(driver);
        expect(vos.map((v) => v.id)).toEqual(['100', '200', '300', '400', '500']);

        const cc = vos.find((v) => v.id === '400');
        expect(cc?.creditCardStatementDate).toBe(15);
        expect(cc?.creditCardLimit).toBe('50000');
        expect(cc?.lastReconciledTime).toBe(1700000000);
        expect(cc?.isAsset).toBe(false);
        expect(cc?.isLiability).toBe(true);

        const ccDefault = vos.find((v) => v.id === '500');
        expect(ccDefault?.creditCardStatementDate).toBe(0);
        expect(ccDefault?.creditCardLimit).toBe('0');

        for (const vo of vos) {
            expect(vo.balance).toBe('0');
        }
    });

    it('smoke: Account.ofMulti consumes VOs and Account.balance equals local Σ', async () => {
        await insertAccount(driver, { accountId: '101', balance: '1000', type: 2, name: 'Parent' });
        await insertAccount(driver, {
            accountId: '102',
            parentAccountId: '101',
            balance: '200',
            name: 'Child'
        });
        await insertTx(driver, { txId: '11', accountId: '101', type: 2, amount: 300 });
        await insertTx(driver, { txId: '12', accountId: '102', type: 3, amount: 50 });

        const vos = await listAccountVOs(driver);
        const accounts = Account.ofMulti(vos);
        expect(accounts).toHaveLength(1);
        expect(accounts[0]?.id).toBe('101');
        expect(accounts[0]?.balance).toBe('300');
        expect(accounts[0]?.subAccounts?.[0]?.balance).toBe('-50');
        expect(accounts[0]?.visible).toBe(true);
    });
});

describe('A11 catalog VOs', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('groups categories by CategoryType numeric keys with nested subCategories and camelCase fields', async () => {
        await driver.run(
            `INSERT INTO "transaction_category"
             ("category_id", "type", "parent_category_id", "name", "icon", "icon_type", "color", "hidden", "comment", "display_order", "deleted")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['9001', CategoryType.Income, '0', 'Salary', 11, 0, '#00ff00', 0, 'income-cat', 2, 0]
        );
        await driver.run(
            `INSERT INTO "transaction_category"
             ("category_id", "type", "parent_category_id", "name", "icon", "icon_type", "color", "hidden", "comment", "display_order", "deleted")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['9002', CategoryType.Income, '9001', 'Bonus', 12, 0, '#00ff00', 1, 'sub-cat', 1, 0]
        );
        await driver.run(
            `INSERT INTO "transaction_category"
             ("category_id", "type", "parent_category_id", "name", "icon", "icon_type", "color", "hidden", "comment", "display_order", "deleted")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['9003', CategoryType.Expense, '0', 'Food', 13, 0, '#ff0000', 0, '', 1, 0]
        );
        await driver.run(
            `INSERT INTO "transaction_category"
             ("category_id", "type", "parent_category_id", "name", "icon", "icon_type", "color", "hidden", "comment", "display_order", "deleted")
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['9004', CategoryType.Expense, '0', 'DeletedCat', 14, 0, '#ff0000', 0, '', 1, 1]
        );

        const map = await listCategoryVOMap(driver);
        expect(Object.keys(map).sort()).toEqual(
            [CategoryType.Income, CategoryType.Expense, CategoryType.Transfer].map(String).sort()
        );
        expect(map[CategoryType.Income]).toHaveLength(1);
        expect(map[CategoryType.Expense]).toHaveLength(1);
        expect(map[CategoryType.Transfer]).toEqual([]);

        const income = map[CategoryType.Income]?.[0];
        expect(income?.id).toBe('9001');
        expect(income?.type).toBe(CategoryType.Income);
        expect(income?.parentId).toBe('0');
        expect(income?.icon).toBe('11');
        expect(income?.iconType).toBe(0);
        expect(income?.hidden).toBe(false);
        expect(income?.comment).toBe('income-cat');
        expect(income?.subCategories).toHaveLength(1);
        expect(income?.subCategories?.[0]?.id).toBe('9002');
        expect(income?.subCategories?.[0]?.hidden).toBe(true);

        const byType = TransactionCategory.ofMap(map);
        expect(byType[CategoryType.Income]?.[0]?.subCategories?.[0]?.id).toBe('9002');
    });

    it('maps tags (groupId from tag_group_id) and tag groups without embedded tags', async () => {
        await driver.run(
            `INSERT INTO "transaction_tag_group" ("tag_group_id", "name", "display_order", "deleted") VALUES (?, ?, ?, ?)`,
            ['8002', 'SecondGroup', 2, 0]
        );
        await driver.run(
            `INSERT INTO "transaction_tag_group" ("tag_group_id", "name", "display_order", "deleted") VALUES (?, ?, ?, ?)`,
            ['8001', 'FirstGroup', 1, 0]
        );
        await driver.run(
            `INSERT INTO "transaction_tag" ("tag_id", "tag_group_id", "name", "display_order", "hidden", "deleted")
             VALUES (?, ?, ?, ?, ?, ?)`,
            ['7001', '8001', 'TagA', 1, 0, 0]
        );
        await driver.run(
            `INSERT INTO "transaction_tag" ("tag_id", "tag_group_id", "name", "display_order", "hidden", "deleted")
             VALUES (?, ?, ?, ?, ?, ?)`,
            ['7002', '8002', 'TagHidden', 2, 1, 0]
        );
        await driver.run(
            `INSERT INTO "transaction_tag" ("tag_id", "tag_group_id", "name", "display_order", "hidden", "deleted")
             VALUES (?, ?, ?, ?, ?, ?)`,
            ['7003', '8001', 'TagDeleted', 3, 0, 1]
        );

        const tags = await listTagVOs(driver);
        expect(tags.map((t) => t.id)).toEqual(['7001', '7002']);
        expect(tags[0]).toEqual({
            id: '7001',
            name: 'TagA',
            groupId: '8001',
            displayOrder: 1,
            hidden: false
        });
        expect(tags[1]?.groupId).toBe('8002');
        expect(tags[1]?.hidden).toBe(true);
        expect(() => TransactionTag.ofMulti(tags)).not.toThrow();

        const groups = await listTagGroupVOs(driver);
        expect(groups).toEqual([
            { id: '8001', name: 'FirstGroup', displayOrder: 1 },
            { id: '8002', name: 'SecondGroup', displayOrder: 2 }
        ]);
        expect(Object.prototype.hasOwnProperty.call(groups[0] as object, 'tags')).toBe(false);
        expect(TransactionTagGroup.ofMulti(groups)).toHaveLength(2);
    });
});

describe('A11 profile and custom-icon VOs', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('assembles UserProfileResponse with string uid, preferences, booleans, and no secrets', async () => {
        await driver.run(
            `INSERT INTO "user" (
                "uid", "username", "email", "nickname", "default_account_id", "use_last_reconciled_time",
                "transaction_edit_scope", "language", "default_currency", "first_day_of_week", "fiscal_year_start",
                "calendar_display_type", "date_display_type", "long_date_format", "short_date_format",
                "long_time_format", "short_time_format", "fiscal_year_format", "currency_display_type",
                "numeral_system", "decimal_separator", "digit_grouping_symbol", "digit_grouping",
                "coordinate_display_type", "expense_amount_color", "income_amount_color", "email_verified"
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                '9007199254740993', 'alice', 'alice@example.com', 'Alice', '12345', 1,
                2, 'zh_CN', 'CNY', 1, 1,
                1, 2, 3, 4,
                5, 6, 7, 8,
                9, 1, 2, 3,
                4, 10, 20, 1
            ]
        );

        const profile = await getProfileVO(driver);
        expect(profile.uid).toBe('9007199254740993');
        expect(typeof profile.uid).toBe('string');
        expect(profile.username).toBe('alice');
        expect(profile.email).toBe('alice@example.com');
        expect(profile.nickname).toBe('Alice');
        expect(profile.defaultCurrency).toBe('CNY');
        expect(profile.defaultAccountId).toBe('12345');
        expect(profile.useLastReconciledTime).toBe(true);
        expect(profile.emailVerified).toBe(true);
        expect(profile.language).toBe('zh_CN');
        expect(profile.expenseAmountColor).toBe(10);
        expect(profile.incomeAmountColor).toBe(20);
        expect(profile.lastLoginAt).toBe(0);
        expect(profile.noPassword).toBe(true);

        expect('password' in profile).toBe(false);
        expect('salt' in profile).toBe(false);
        expect('last_login_unix_time' in profile).toBe(false);

        // Typed consumption + model factory smoke.
        const asBasic: UserBasicInfo = profile;
        const asProfile: UserProfileResponse = profile;
        expect(asBasic.defaultCurrency).toBe('CNY');
        expect(asProfile.lastLoginAt).toBe(0);
        const user = User.of(profile);
        expect(user.defaultCurrency).toBe('CNY');
        expect(user.useLastReconciledTime).toBe(true);
    });

    it('throws when local user row is missing and returns empty custom icons VO with future expiresAt', async () => {
        await expect(getProfileVO(driver)).rejects.toThrow();

        const before = Math.floor(Date.now() / 1000);
        const icons = getCustomIconsVO();
        const after = Math.floor(Date.now() / 1000);
        expect(icons.items).toEqual([]);
        expect(icons.expiresAt).toBeGreaterThanOrEqual(before + 86400);
        expect(icons.expiresAt).toBeLessThanOrEqual(after + 86400);
    });
});
