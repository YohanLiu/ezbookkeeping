import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TransactionTemplate } from '@/models/transaction_template.ts';
import type { ScheduledTransactionOccurrenceResponse } from '@/models/transaction_template.ts';
import { ScheduledTransactionStatus } from '@/core/template.ts';
import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import {
    getScheduledInMonthLocalResult,
    getTemplateVOById,
    listTemplateVOs
} from '../templateVo.ts';

const START_SEC = Date.UTC(2025, 11, 31, 16, 0, 0) / 1000; // 2026-01-01 00:00:00 in UTC+08:00

interface TemplateFixture {
    templateId: string;
    templateType?: number;
    type?: number;
    name?: string;
    categoryId?: string;
    accountId?: string;
    tagIds?: string;
    amount?: number;
    relatedAccountId?: string;
    relatedAccountAmount?: number;
    displayOrder?: number;
    deleted?: number;
    hidden?: number;
    comment?: string;
    freqType?: number | null;
    frequency?: string | null;
    startTime?: number | null;
    endTime?: number | null;
    at?: number;
    tzName?: string | null;
    tzOffset?: number;
}

async function insertTemplate(db: SqliteDriver, f: TemplateFixture): Promise<void> {
    await db.run(
        `INSERT INTO "transaction_template" (
            "template_id", "uid", "deleted", "template_type", "name", "type", "category_id", "account_id",
            "scheduled_frequency_type", "scheduled_frequency", "scheduled_start_time", "scheduled_end_time",
            "scheduled_at", "scheduled_timezone_name", "scheduled_timezone_utc_offset", "tag_ids", "amount",
            "related_account_id", "related_account_amount", "hide_amount", "comment", "display_order", "hidden",
            "created_unix_time", "updated_unix_time"
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1700000000, 1700000000)`,
        [
            f.templateId,
            f.deleted ?? 0,
            f.templateType ?? 1,
            f.name ?? `Template ${f.templateId}`,
            f.type ?? 1,
            f.categoryId ?? '201',
            f.accountId ?? '301',
            f.freqType ?? 0,
            f.frequency ?? '',
            f.startTime ?? null,
            f.endTime ?? null,
            f.at ?? 0,
            f.tzName ?? '',
            f.tzOffset ?? 0,
            f.tagIds ?? '',
            f.amount ?? 1000,
            f.relatedAccountId ?? '0',
            f.relatedAccountAmount ?? 0,
            f.comment ?? '',
            f.displayOrder ?? 10,
            f.hidden ?? 0
        ]
    );
}

describe('templateVo (A12)', () => {
    let driver: SqliteDriver;

    beforeEach(async () => {
        driver = await createTestDriverWithSchema();
        await insertTemplate(driver, {
            templateId: '101',
            templateType: 1,
            type: 2, // API expense type — must pass through untouched
            tagIds: '101,102',
            amount: 5000,
            displayOrder: 2,
            comment: 'coffee'
        });
        await insertTemplate(driver, {
            templateId: '102',
            templateType: 1,
            type: 3, // API income type
            tagIds: '',
            amount: 2000,
            displayOrder: 1
        });
        await insertTemplate(driver, {
            templateId: '103',
            templateType: 1,
            type: 4, // transfer
            tagIds: '0',
            amount: 6000,
            relatedAccountId: '302',
            relatedAccountAmount: 6100,
            displayOrder: 3
        });
        await insertTemplate(driver, {
            templateId: '199',
            templateType: 1,
            deleted: 1,
            displayOrder: 0
        });
        await insertTemplate(driver, {
            templateId: '201',
            templateType: 2,
            type: 3,
            displayOrder: 1,
            freqType: 2, // monthly
            frequency: '15',
            startTime: START_SEC,
            endTime: null,
            at: 540,
            tzName: 'Asia/Shanghai',
            tzOffset: 480
        });
        await insertTemplate(driver, {
            templateId: '202',
            templateType: 2,
            type: 1,
            displayOrder: 2,
            freqType: 0, // disabled frequency
            tzOffset: -300
        });
        await insertTemplate(driver, {
            templateId: '203',
            templateType: 2,
            type: 2,
            displayOrder: 3,
            freqType: 1, // weekly, past end time
            endTime: Math.floor(Date.now() / 1000) - 86400,
            tzOffset: 330
        });
        await insertTemplate(driver, {
            templateId: '9007199254740993', // > Number.MAX_SAFE_INTEGER
            templateType: 1,
            displayOrder: 99
        });
    });

    afterEach(async () => {
        await driver.close?.();
    });

    it('maps normal template tag_ids, omits scheduled*/geoLocation, and passes API type through', async () => {
        const list = await listTemplateVOs(driver, { templateType: 1 });
        const vo101 = list.find(v => v.id === '101');
        expect(vo101).toBeDefined();
        expect(vo101?.tagIds).toEqual(['101', '102']);
        expect(vo101?.type).toBe(2);
        expect(vo101?.time).toBe(0);
        expect(vo101?.timeSequenceId).toBe(String(1700000000 * 1000));
        expect(vo101?.categoryId).toBe('201');
        expect(vo101?.sourceAccountId).toBe('301');
        expect(vo101?.sourceAmount).toBe(5000);
        expect(vo101?.hideAmount).toBe(false);
        expect(vo101?.comment).toBe('coffee');
        expect(vo101?.utcOffset).toBe(-new Date().getTimezoneOffset());
        expect(Object.keys(vo101 ?? {}).filter(k => k.startsWith('scheduled'))).toEqual([]);
        expect(vo101 && 'geoLocation' in vo101).toBe(false);

        const vo102 = list.find(v => v.id === '102');
        expect(vo102?.tagIds).toEqual([]);
        expect(vo102?.type).toBe(3);

        const vo103 = list.find(v => v.id === '103');
        expect(vo103?.tagIds).toEqual([]);
        expect(vo103?.type).toBe(4);
        expect(vo103?.destinationAccountId).toBe('302');
        expect(vo103?.destinationAmount).toBe(6100);
    });

    it('excludes deleted rows and orders by display_order ASC', async () => {
        const all = await listTemplateVOs(driver);
        expect(all.some(v => v.id === '199')).toBe(false);
        const normalOrders = (await listTemplateVOs(driver, { templateType: '1' })).map(v => v.displayOrder);
        expect(normalOrders).toEqual([...normalOrders].sort((a, b) => a - b));
        expect(normalOrders[0]).toBe(1);
        expect(all).toHaveLength(7);
    });

    it('filters scheduled templates by derived scheduledStatus without a status column', async () => {
        const active = await listTemplateVOs(driver, { templateType: 2, scheduledStatus: 1 });
        expect(active.map(v => v.id)).toEqual(['201']);

        const disabled = await listTemplateVOs(driver, { templateType: '2', scheduledStatus: '2' });
        expect(disabled.map(v => v.id)).toEqual(['202']);

        const expired = await listTemplateVOs(driver, { templateType: 2, scheduledStatus: ScheduledTransactionStatus.Expired });
        expect(expired.map(v => v.id)).toEqual(['203']);
    });

    it('uses scheduled_timezone_utc_offset and fills scheduled* fields for schedule templates', async () => {
        const vo = await getTemplateVOById(driver, '201');
        expect(vo).not.toBeNull();
        expect(vo?.utcOffset).toBe(480);
        expect(vo?.timeZone).toBe('Asia/Shanghai');
        expect(vo?.type).toBe(3);
        expect(vo?.scheduledFrequencyType).toBe(2);
        expect(vo?.scheduledFrequency).toBe('15');
        expect(vo?.scheduledAt).toBe(540);
        expect(vo?.scheduledStatus).toBe(ScheduledTransactionStatus.Active);
        expect(vo?.scheduledStartDate).toBe('2026-01-01');
        expect(vo && 'geoLocation' in vo).toBe(false);

        const vo202 = await getTemplateVOById(driver, '202');
        expect(vo202?.utcOffset).toBe(-300);
        expect(vo202?.scheduledStatus).toBe(ScheduledTransactionStatus.Disabled);
    });

    it('getTemplateVOById returns null when missing or deleted and keeps 64-bit ids exact', async () => {
        expect(await getTemplateVOById(driver, 'does-not-exist')).toBeNull();
        expect(await getTemplateVOById(driver, '999999')).toBeNull();
        expect(await getTemplateVOById(driver, '199')).toBeNull();

        const big = await getTemplateVOById(driver, '9007199254740993');
        expect(big?.id).toBe('9007199254740993');
    });

    it('integrates with TransactionTemplate.ofMultiTemplates / ofTemplate', () => {
        return (async () => {
            const normals = await listTemplateVOs(driver, { templateType: 1 });
            const models = TransactionTemplate.ofMultiTemplates(normals);
            expect(models.length).toBe(normals.length);
            const m101 = models.find(m => m.id === '101');
            expect(m101?.type).toBe(2);
            expect(m101?.tagIds).toEqual(['101', '102']);
            expect(m101?.scheduledFrequencyType).toBeUndefined();

            const scheduleVO = await getTemplateVOById(driver, '201');
            if (!scheduleVO) {
                throw new Error('expected schedule template 201 to exist');
            }
            const scheduleModel = TransactionTemplate.ofTemplate(scheduleVO);
            expect(scheduleModel.templateType).toBe(2);
            expect(scheduleModel.utcOffset).toBe(480);
            expect(scheduleModel.type).toBe(3);
        })();
    });

    it('getScheduledInMonthLocalResult returns an empty array matching services result type', () => {
        const result: ScheduledTransactionOccurrenceResponse[] = getScheduledInMonthLocalResult();
        expect(Array.isArray(result)).toBe(true);
        expect(result).toEqual([]);
    });
});
