import { describe, expect, it, vi } from 'vitest';
import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import type { Component } from 'vue';
import SyncStatusPanel, {
    buildActionForButton,
    computeDriftDiff,
    computeSuggestedRetryTime,
    buildExportCsvSuccessMessage,
    buildExportCsvErrorMessage
} from '../SyncStatusPanel.vue';
import OutboxTasksSection, {
    datetimeLocalToUnixSeconds,
    formatUnixSeconds,
    parseOutboxLastError,
    unixSecondsToDatetimeLocal
} from '../OutboxTasksSection.vue';
import QuarantineSection from '../QuarantineSection.vue';
import type { SyncStatusSnapshot } from '../../sync/syncStore.ts';

async function render(Component: Component, props: Record<string, unknown>): Promise<string> {
    return renderToString(createSSRApp(Component, props));
}

function makeSnapshot(overrides: Partial<SyncStatusSnapshot> = {}): SyncStatusSnapshot {
    return {
        syncing: false,
        lastSyncAt: 1798765400000,
        lastError: null,
        epoch: 3,
        macReachable: true,
        counts: {
            draftEditable: 2,
            pendingOutbox: 4,
            pushedUnacked: 1,
            failed: 1,
            quarantine: 0,
            cloudRestoredPending: 0,
            pendingConfirm: 6,
            deferredCount: 0
        },
        ...overrides
    };
}

describe('computeSuggestedRetryTime', () => {
    it('is strictly greater than latest MODIFY_BALANCE seconds and respects reqTimeSec', () => {
        const lastModifyMs = 1798765432123;
        const lastModifySec = Math.floor(lastModifyMs / 1000);
        const result = computeSuggestedRetryTime([lastModifySec], lastModifySec - 500);
        expect(result).toBe(lastModifySec + 1);
        expect(result).toBeGreaterThan(Math.floor(lastModifyMs / 1000));

        // Also tolerates raw ms timestamps and picks max of multiple entries
        expect(computeSuggestedRetryTime([lastModifyMs - 90000, lastModifyMs], 0)).toBe(lastModifySec + 1);
    });

    it('uses max(reqTimeSec, latestModify + 1) and falls back to reqTimeSec when empty', () => {
        expect(computeSuggestedRetryTime([1798765432], 1798765900)).toBe(1798765900);
        expect(computeSuggestedRetryTime([], 1798765900)).toBe(1798765900);
        expect(computeSuggestedRetryTime([], 1798765900)).toBeGreaterThanOrEqual(1798765900);
    });
});

describe('buildActionForButton', () => {
    it('maps retry with and without new time', () => {
        expect(buildActionForButton({ kind: 'retry', seq: 11, time: 1798765433 })).toEqual({
            type: 'retry',
            seq: 11,
            time: 1798765433
        });
        expect(buildActionForButton({ kind: 'retry', seq: 12 })).toEqual({
            type: 'retry',
            seq: 12
        });
        expect(buildActionForButton('retry', { seq: 13, payload: { time: 1798765500 } })).toEqual({
            type: 'retry',
            seq: 13,
            time: 1798765500
        });
    });

    it('maps abandon and bindExisting with seq/serverId/localId fields', () => {
        expect(buildActionForButton({ type: 'abandon', seq: 21 })).toEqual({ type: 'abandon', seq: 21 });
        expect(buildActionForButton({ kind: 'bindExisting', seq: 22, serverId: ' 98765 ', localId: '-33' })).toEqual({
            type: 'bindExisting',
            seq: 22,
            serverId: '98765',
            localId: '-33'
        });
    });

    it('maps quarantineResolve with resolution and keepOriginalTime', () => {
        expect(buildActionForButton({
            kind: 'quarantineResolve',
            seq: 31,
            resolution: 'recreate_as_new',
            keepOriginalTime: false
        })).toEqual({
            type: 'quarantineResolve',
            seq: 31,
            resolution: 'recreate_as_new',
            keepOriginalTime: false
        });
    });
});

describe('parseOutboxLastError & time helpers', () => {
    it('parses JSON last_error strings with code / errorCode / message', () => {
        expect(parseOutboxLastError('{"code":"before_balance_modification","message":"too early"}')).toEqual({
            code: 'before_balance_modification',
            message: 'too early'
        });
        expect(parseOutboxLastError('{"errorCode":"picture_upload_rejected","message":"too big"}')).toEqual({
            code: 'picture_upload_rejected',
            message: 'too big'
        });
        expect(parseOutboxLastError({ code: 'confirmed_not_created', message: 'not created' })).toEqual({
            code: 'confirmed_not_created',
            message: 'not created'
        });
    });

    it('never throws on malformed JSON or non-object strings', () => {
        expect(() => parseOutboxLastError('{"code":')).not.toThrow();
        expect(parseOutboxLastError('{"code":').message).toContain('{"code":');
        expect(parseOutboxLastError('some plain failure message').message).toBe('some plain failure message');
        expect(parseOutboxLastError('epoch_reset_quarantine').code).toBe('epoch_reset_quarantine');
        expect(parseOutboxLastError(null)).toEqual({});
        expect(parseOutboxLastError(undefined)).toEqual({});
    });

    it('converts between unix seconds and datetime-local strings consistently', () => {
        const sec = 1798765432;
        const local = unixSecondsToDatetimeLocal(sec);
        expect(local).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
        expect(datetimeLocalToUnixSeconds(local)).toBe(sec);
        expect(formatUnixSeconds(sec)).toContain('-');
        expect(datetimeLocalToUnixSeconds('invalid')).toBeNull();
    });
});

describe('OutboxTasksSection SSR rendering', () => {
    it('renders before_balance_modification error and suggested time (camelCase + JSON last_error)', async () => {
        const suggested = 1798765432;
        const html = await render(OutboxTasksSection, {
            suggestedTimeSec: suggested,
            items: [
                {
                    seq: 101,
                    localId: '-11',
                    status: 'failed',
                    pushedOnce: false,
                    op: 'create',
                    payloadSummary: { time: 1798765000, amount: '12.34', comment: '午餐' },
                    lastError: { code: 'before_balance_modification', message: 'before balance modification' },
                    retryCount: 2,
                    isCloudRestored: false
                },
                {
                    seq: 102,
                    localId: '-12',
                    status: 'failed',
                    pushed_once: 0,
                    last_error: '{"code":"before_balance_modification","message":"early"}',
                    suggestedTimeSec: 1798770000,
                    payload: { time: 1798765000, amount: '5', comment: '' }
                }
            ]
        });
        expect(html).toContain('时间早于账户余额调整记录');
        expect(html).toContain('早于');
        expect(html).toContain(formatUnixSeconds(suggested));
        expect(html).toContain(unixSecondsToDatetimeLocal(suggested));
        expect(html).toContain('确认改为此时间并重试');
        expect(html).toContain(formatUnixSeconds(1798770000));
    });

    it('renders other failure codes and generic retry/abandon buttons', async () => {
        const html = await render(OutboxTasksSection, {
            items: [
                { seq: 201, status: 'failed', last_error: '{"code":"picture_upload_rejected"}' },
                { seq: 202, status: 'failed', lastError: { code: 'confirmed_not_created' } },
                {
                    seq: 203,
                    status: 'failed',
                    last_error: '{"code":"ErrToken","message":"token 无效或已过期"}'
                }
            ]
        });
        expect(html).toContain('图片上传被拒（格式/大小限制）');
        expect(html).toContain('人工确认未入账，已退回失败');
        expect(html).toContain('token 无效或已过期');
        expect(html).toContain('重试（生成新同步序号）');
    });

    it('renders cloud-restored items under dedicated heading with non-counted notice', async () => {
        const html = await render(OutboxTasksSection, {
            items: [
                {
                    seq: 301,
                    localId: '-91',
                    status: 'pending',
                    isCloudRestored: true,
                    payload: { time: 1798760000, amount: '66.6', comment: '云端恢复消费' }
                }
            ]
        });
        expect(html).toContain('从云端恢复的待同步任务');
        expect(html).toContain('不计入本地余额直至入账');
        expect(html).toContain('66.6');
        expect(html).toContain('云端恢复消费');
        expect(html.indexOf('从云端恢复的待同步任务')).toBeLessThan(html.indexOf('云端恢复消费'));
    });

    it('renders status badges and stalled pushed hint with bindExisting entry', async () => {
        const html = await render(OutboxTasksSection, {
            items: [
                { seq: 401, status: 'pending', pushedOnce: false },
                { seq: 402, status: 'pending', pushedOnce: true },
                { seq: 403, status: 'pushed', pushedOnce: true, stalled: true },
                { seq: 404, status: 'pushed', pushedOnce: true, stalled: false }
            ]
        });
        expect(html).toContain('本地草稿（可改删）');
        expect(html).toContain('上传/确认中（参数已锁定）');
        expect(html).toContain('同步核查中');
        expect(html).toContain('长时间未确认请到 Mac 核查页检查');
        expect(html).toContain('关联已有服务端记录');
    });

    it('renders two-state abandon confirmation button strictly from confirmAbandonSeq prop', async () => {
        const failedItem = {
            seq: 501,
            status: 'failed',
            lastError: { code: 'other', message: '网络拒绝' }
        };
        const unconfirmed = await render(OutboxTasksSection, {
            items: [failedItem],
            confirmAbandonSeq: undefined
        });
        expect(unconfirmed).toContain('放弃');
        expect(unconfirmed).not.toContain('确认放弃？');

        const confirmed = await render(OutboxTasksSection, {
            items: [failedItem],
            confirmAbandonSeq: 501
        });
        expect(confirmed).toContain('确认放弃？');

        const otherConfirmed = await render(OutboxTasksSection, {
            items: [failedItem],
            confirmAbandonSeq: 999
        });
        expect(otherConfirmed).not.toContain('确认放弃？');
    });
});

describe('QuarantineSection SSR rendering', () => {
    it('hides pending quarantine items when list is empty', async () => {
        const html = await render(QuarantineSection, { items: [] });
        expect(html).not.toContain('核对网页版已有此账');
        expect(html).not.toContain('不会自动重推');
        expect(html).not.toContain('ebk-quarantine-card');
    });

    it('shows persistent reminder, summary and both resolution buttons when non-empty', async () => {
        const html = await render(QuarantineSection, {
            items: [
                {
                    seq: 601,
                    localId: '-77',
                    payload: { time: 1798761234, amount: '88.00', sourceAmount: '88.00', comment: '隔离账单', type: 3 }
                }
            ]
        });
        expect(html).toContain('账本同步纪元已重置（daemon 重建），以下任务需人工核对（不会自动重推）');
        expect(html).toContain('核对网页版已有此账');
        expect(html).toContain('重新记为新账');
        expect(html).toContain('服务端没有，重新记为新账');
        expect(html).toContain('保留原时间');
        expect(html).toContain('隔离账单');
        expect(html).toContain('88.00');
        expect(html).toContain(formatUnixSeconds(1798761234));
        expect(html).toContain('checked');
    });
});

describe('SyncStatusPanel SSR composition & emits contract', () => {
    it('declares action/close/refresh emits (and child action emits) for U06 binding', () => {
        const panelEmits = (SyncStatusPanel as unknown as { emits?: string[] }).emits ?? [];
        const outboxEmits = (OutboxTasksSection as unknown as { emits?: string[] }).emits ?? [];
        const quarantineEmits = (QuarantineSection as unknown as { emits?: string[] }).emits ?? [];
        expect(panelEmits).toContain('action');
        expect(panelEmits).toContain('close');
        expect(panelEmits).toContain('refresh');
        expect(outboxEmits).toContain('action');
        expect(quarantineEmits).toContain('action');
        expect(quarantineEmits).toContain('changed');
    });

    it('renders status badges, 6 counts, fixed notes, drift list, probe report and embedded sections', async () => {
        const html = await render(SyncStatusPanel, {
            snapshot: makeSnapshot({
                syncing: true,
                lastError: 'S3 网络超时',
                macReachable: false,
                epoch: 9,
                counts: {
                    draftEditable: 7,
                    pendingOutbox: 8,
                    pushedUnacked: 5,
                    failed: 3,
                    quarantine: 2,
                    cloudRestoredPending: 1,
                    pendingConfirm: 4,
                    deferredCount: 0
                }
            }),
            outboxItems: [
                { seq: 701, status: 'pending', pushedOnce: false, localId: '-1' }
            ],
            quarantineItems: [
                { seq: 702, localId: '-2', payload: { time: 1798760000, amount: '10', comment: 'q' } }
            ],
            driftList: [
                { accountId: '42', localSum: '1000', serverBalance: '900' }
            ],
            probeReport: { ok: true, summary: 'SQLite 探针全部通过' }
        });

        expect(html).toContain('本地账本与同步');
        expect(html).toContain('同步中');
        expect(html).toContain('S3 网络超时');
        expect(html).toContain('Mac 不可达');
        expect(html).toContain('epoch：9');
        expect(html).toContain('>7</');
        expect(html).toContain('>8</');
        expect(html).toContain('待补发确认');
        expect(html).toContain('本地新账在入账确认前以负数临时 ID 显示；已推待确认的账在确认前不可修改');
        expect(html).toContain('资产趋势等复杂报表请回网页版查看');
        expect(html).toContain('导出流水 CSV');
        expect(html).toContain('Mac 离线或未登录会话时，历史已入账图片暂不加载，本机新拍图片可随时查看');
        expect(html).toContain('从云端恢复的待同步任务');
        expect(html).toContain('账户 ID：42');
        expect(html).toContain('含本地未确认流水差额属正常');
        expect(html).toContain('差额：100');
        expect(html).toContain('SQLite 探针全部通过');
        expect(html).toContain('立即同步一轮');
        expect(html).toContain('运行本地库自检');
        expect(html).toContain('本地草稿（可改删）');
        expect(html).toContain('核对网页版已有此账');
    });

    it('supports injected actions prop and runtimeApi without type errors and computes drift helper', () => {
        const fakeActions = {
            retry: vi.fn(),
            abandon: vi.fn(),
            bindExisting: vi.fn(),
            discardOrphan: vi.fn(),
            quarantineResolve: vi.fn(),
            syncNow: vi.fn(),
            probe: vi.fn()
        };
        const app = createSSRApp(SyncStatusPanel, {
            snapshot: makeSnapshot(),
            actions: fakeActions,
            runtimeApi: { runOnce: vi.fn() },
            panelState: { confirmAbandonSeq: 5, busy: false }
        });
        expect(app).toBeTruthy();
        expect(computeDriftDiff({ accountId: 1, localSum: '12345678901234567890', serverBalance: '1' })).toBe(
            '12345678901234567889'
        );
        expect(computeDriftDiff({ accountId: 1, localSum: '10.5', serverBalance: '10' })).toBe('0.5');
    });
});


describe('SyncStatusPanel CSV export actions and pure message helpers (T06)', () => {
    it('buildActionForButton routes exportCsv to its own action (before default probe)', () => {
        expect(buildActionForButton('exportCsv')).toEqual({ type: 'exportCsv' });
        expect(buildActionForButton('exportCsv')).not.toEqual({ type: 'probe' });
    });

    it('success and error message builders format draft counts and fallbacks', () => {
        expect(buildExportCsvSuccessMessage({ fileName: 'ezbookkeeping-20270101-011500.csv', rowCount: 3 })).toBe('已导出 ezbookkeeping-20270101-011500.csv（3 笔），请到手机「文件管理 → 文档」查看');
        const withDraft = buildExportCsvSuccessMessage({ fileName: 'x.csv', rowCount: 3, excludedDraftCount: 2 });
        expect(withDraft).toContain('另有 2 笔本地未确认草稿未导出');
        expect(buildExportCsvSuccessMessage({ fileName: 'x.csv', rowCount: 3, excludedDraftCount: 0 })).not.toContain('未导出');
        expect(buildExportCsvErrorMessage(new Error('拒绝访问'))).toBe('导出失败：拒绝访问');
        expect(buildExportCsvErrorMessage({})).toBe('导出失败：未知错误');
    });

    it('SSR renders cleanly with injected actions and runtimeApi containing exportCsv', async () => {
        const actions = { exportCsv: async () => ({ fileName: 'x.csv', rowCount: 1, excludedDraftCount: 0 }) };
        const runtimeApi = { exportCsv: actions.exportCsv };
        const html = await render(SyncStatusPanel as unknown as Component, { actions, runtimeApi });
        expect(html).toContain('导出流水 CSV');
    });
});
