<script lang="ts">
import type { SyncStatusSnapshot } from '../sync/syncStore.ts';
import type { OutboxTaskItem } from './OutboxTasksSection.vue';
import type { QuarantineTaskItem, QuarantineResolutionAction } from './QuarantineSection.vue';

export type { OutboxTaskItem, OutboxPayloadSummary, OutboxErrorInfo } from './OutboxTasksSection.vue';
export type { QuarantineTaskItem, QuarantineResolutionAction } from './QuarantineSection.vue';

export interface DriftItem {
    accountId: string | number;
    localSum: string | number;
    serverBalance?: string | number | null;
    diff?: string | number;
    accountName?: string;
}

export interface ExportCsvResultLike {
    fileName?: string;
    uri?: string;
    rowCount?: number;
    excludedDraftCount?: number;
}

export interface DeviceProbeReportLike {
    ok?: boolean;
    summary: string;
    checks?: Array<{ name: string; passed: boolean; detail?: string }>;
}

export interface PanelActions {
    retry?: (seq: number, overrides?: { time?: number }) => Promise<unknown> | unknown;
    abandon?: (seq: number) => Promise<unknown> | unknown;
    bindExisting?: (seq: number, serverId: string) => Promise<unknown> | unknown;
    discardOrphan?: (seq: number) => Promise<unknown> | unknown;
    quarantineResolve?: (
        seq: number,
        resolution: QuarantineResolutionAction,
        opts?: { keepOriginalTime?: boolean }
    ) => Promise<unknown> | unknown;
    syncNow?: () => Promise<unknown> | unknown;
    probe?: () => Promise<DeviceProbeReportLike | unknown> | unknown;
    exportCsv?: () => Promise<ExportCsvResultLike | unknown> | ExportCsvResultLike | unknown;
}

export interface PanelRuntimeApi {
    runOnce?: () => Promise<unknown> | unknown;
    runProbe?: () => Promise<DeviceProbeReportLike | unknown> | unknown;
    retry?: PanelActions['retry'];
    abandon?: PanelActions['abandon'];
    bindExisting?: PanelActions['bindExisting'];
    discardOrphan?: PanelActions['discardOrphan'];
    quarantineResolve?: PanelActions['quarantineResolve'];
    exportCsv?: PanelActions['exportCsv'];
}

export interface PanelViewState {
    confirmAbandonSeq?: number | null;
    busy?: boolean;
    probeReport?: DeviceProbeReportLike | null;
}

export type PanelAction =
    | { type: 'retry'; seq: number; time?: number }
    | { type: 'abandon'; seq: number }
    | { type: 'confirmAbandon'; seq: number }
    | { type: 'bindExisting'; seq: number; serverId: string; localId?: string }
    | { type: 'discardOrphan'; seq: number }
    | { type: 'quarantineResolve'; seq: number; resolution: QuarantineResolutionAction; keepOriginalTime?: boolean }
    | { type: 'syncNow' }
    | { type: 'probe' }
    | { type: 'exportCsv' };

export type ButtonActionKind = PanelAction['type'];

export interface ActionButtonInput {
    type?: ButtonActionKind;
    kind?: ButtonActionKind;
    seq?: number;
    time?: number;
    serverId?: string | number;
    localId?: string;
    resolution?: QuarantineResolutionAction;
    keepOriginalTime?: boolean;
    payload?: { time?: number; serverId?: string | number; localId?: string };
}

/**
 * Pure action builder for panel/section buttons.
 * Accepts either an input object `{ kind | type, seq, ... }` or `(kind, input)`.
 */
export function buildActionForButton(
    kindOrInput: ButtonActionKind | ActionButtonInput,
    extra: Omit<ActionButtonInput, 'type' | 'kind'> = {}
): PanelAction {
    const input: ActionButtonInput = typeof kindOrInput === 'string'
        ? { ...extra, kind: kindOrInput }
        : kindOrInput;
    const kind: ButtonActionKind = (input.kind ?? input.type ?? 'retry') as ButtonActionKind;
    const mergedTime = input.time ?? input.payload?.time;
    const mergedServerId = input.serverId ?? input.payload?.serverId;
    const mergedLocalId = input.localId ?? input.payload?.localId;

    switch (kind) {
        case 'retry':
            return {
                type: 'retry',
                seq: Number(input.seq ?? 0),
                ...(mergedTime !== undefined ? { time: mergedTime } : {})
            };
        case 'abandon':
            return { type: 'abandon', seq: Number(input.seq ?? 0) };
        case 'confirmAbandon':
            return { type: 'confirmAbandon', seq: Number(input.seq ?? 0) };
        case 'bindExisting':
            return {
                type: 'bindExisting',
                seq: Number(input.seq ?? 0),
                serverId: String(mergedServerId ?? '').trim(),
                ...(mergedLocalId !== undefined ? { localId: mergedLocalId } : {})
            };
        case 'quarantineResolve':
            return {
                type: 'quarantineResolve',
                seq: Number(input.seq ?? 0),
                resolution: input.resolution ?? 'already_on_web',
                ...(input.keepOriginalTime !== undefined ? { keepOriginalTime: input.keepOriginalTime } : {})
            };
        case 'discardOrphan':
            return { type: 'discardOrphan', seq: Number(input.seq ?? 0) };
        case 'syncNow':
            return { type: 'syncNow' };
        case 'exportCsv':
            return { type: 'exportCsv' };
        case 'probe':
        default:
            return { type: 'probe' };
    }
}

/**
 * Suggested retry time in Unix seconds for `before_balance_modification` (plan §1.4 item 6):
 * `max(reqTimeSec, floor(最晚 MODIFY_BALANCE 秒) + 1)` — strictly greater than the latest
 * balance-modification timestamp. `modifyTimesSec` accepts seconds (or ms values >= 1e11).
 */
export function computeSuggestedRetryTime(modifyTimesSec: number[], reqTimeSec: number): number {
    const reqSec = Number.isFinite(reqTimeSec) ? Math.floor(reqTimeSec) : 0;
    const normalized = (Array.isArray(modifyTimesSec) ? modifyTimesSec : [])
        .filter(t => Number.isFinite(Number(t)) && Number(t) > 0)
        .map(t => (Number(t) >= 1e11 ? Math.floor(Number(t) / 1000) : Math.floor(Number(t))));
    if (normalized.length === 0) {
        return reqSec;
    }
    const latestModifySec = Math.max(...normalized);
    return Math.max(reqSec, latestModifySec + 1);
}

/** Computes drift difference (`localSum - serverBalance`), using BigInt for integer strings. */
export function computeDriftDiff(drift: DriftItem): string {
    if (drift.diff !== undefined && drift.diff !== null) {
        return String(drift.diff);
    }
    if (drift.serverBalance === undefined || drift.serverBalance === null || drift.serverBalance === '') {
        return '';
    }
    const localStr = String(drift.localSum);
    const serverStr = String(drift.serverBalance);
    if (/^-?\d+$/.test(localStr) && /^-?\d+$/.test(serverStr)) {
        return (BigInt(localStr) - BigInt(serverStr)).toString();
    }
    const localNum = Number(localStr);
    const serverNum = Number(serverStr);
    if (!Number.isFinite(localNum) || !Number.isFinite(serverNum)) {
        return '';
    }
    return String(Math.round((localNum - serverNum) * 1000000) / 1000000);
}

export function buildExportCsvSuccessMessage(result: { fileName: string; rowCount: number; excludedDraftCount?: number }): string {
    const base = `已导出 ${result.fileName}（${result.rowCount} 笔），请到手机「文件管理 → 文档」查看`;
    return result.excludedDraftCount && result.excludedDraftCount > 0
        ? `${base}（另有 ${result.excludedDraftCount} 笔本地未确认草稿未导出）`
        : base;
}

export function buildExportCsvErrorMessage(err: unknown): string {
    const message = err instanceof Error && err.message
        ? err.message
        : (typeof err === 'string' && err ? err : '未知错误');
    return `导出失败：${message}`;
}

const defaultPanelActions: Required<Pick<PanelActions, 'retry' | 'abandon' | 'bindExisting' | 'discardOrphan' | 'quarantineResolve' | 'probe' | 'exportCsv'>> & { syncNow: () => Promise<void> } = {
    async retry(seq, overrides) {
        const [{ getDbReady }, { retryFailedOutboxItem }] = await Promise.all([
            import('../db/database.ts'),
            import('../outbox/retryAbandon.ts')
        ]);
        const driver = await getDbReady();
        return retryFailedOutboxItem(driver, seq, overrides?.time !== undefined ? { time: overrides.time } : undefined);
    },
    async abandon(seq) {
        const [{ getDbReady }, { abandonFailedOutboxItem }] = await Promise.all([
            import('../db/database.ts'),
            import('../outbox/retryAbandon.ts')
        ]);
        return abandonFailedOutboxItem(await getDbReady(), seq);
    },
    async bindExisting(seq, serverId) {
        const [{ getDbReady }, { bindExistingServerTransaction }] = await Promise.all([
            import('../db/database.ts'),
            import('../sync/recoverInstall.ts')
        ]);
        return bindExistingServerTransaction(await getDbReady(), seq, serverId);
    },
    async discardOrphan(seq) {
        const [{ getDbReady }, { discardOrphanPushedOutbox }] = await Promise.all([
            import('../db/database.ts'),
            import('../sync/recoverInstall.ts')
        ]);
        return discardOrphanPushedOutbox(await getDbReady(), seq);
    },
    async quarantineResolve(seq, resolution, opts) {
        const [{ getDbReady }, { resolveQuarantinedTask }] = await Promise.all([
            import('../db/database.ts'),
            import('../sync/recovery.ts')
        ]);
        return resolveQuarantinedTask(await getDbReady(), seq, resolution, opts);
    },
    async syncNow() {
        const { getOfflineSyncEngine } = await import('../runtime.ts');
        const engine = getOfflineSyncEngine();
        if (engine) {
            await engine.runOnce();
        }
    },
    async probe() {
        const { runDeviceDbProbe } = await import('../db/deviceProbe.ts');
        return runDeviceDbProbe();
    },
    async exportCsv() {
        const [{ getDbReady }, { exportLocalTransactionsCsv }, { getOfflinePlatform }] = await Promise.all([
            import('../db/database.ts'),
            import('../export/exportCsv.ts'),
            import('../runtime.ts')
        ]);
        const platform = getOfflinePlatform();
        if (!platform.writePublicDocumentText) {
            throw new Error('当前环境不支持写入公共文档目录');
        }
        return await exportLocalTransactionsCsv({
            getDriver: getDbReady,
            writePublicFile: (n, c) => platform.writePublicDocumentText!(n, c)
        });
    }
};
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import OutboxTasksSection from './OutboxTasksSection.vue';
import { formatUnixSeconds } from './OutboxTasksSection.vue';
import QuarantineSection from './QuarantineSection.vue';

interface Props {
    snapshot?: SyncStatusSnapshot;
    outboxItems?: OutboxTaskItem[];
    quarantineItems?: QuarantineTaskItem[];
    driftList?: DriftItem[];
    probeReport?: DeviceProbeReportLike | null;
    busy?: boolean;
    confirmAbandonSeq?: number | null;
    suggestedTimeSec?: number | Record<number, number>;
    actions?: PanelActions;
    runtimeApi?: PanelRuntimeApi;
    panelState?: PanelViewState;
}

const props = withDefaults(defineProps<Props>(), {
    snapshot: () => ({
        syncing: false,
        lastSyncAt: null,
        lastError: null,
        epoch: 1,
        macReachable: false,
        counts: {
            draftEditable: 0,
            pendingOutbox: 0,
            pushedUnacked: 0,
            failed: 0,
            quarantine: 0,
            cloudRestoredPending: 0,
            pendingConfirm: 0,
            deferredCount: 0
        }
    }),
    outboxItems: () => [],
    quarantineItems: () => [],
    driftList: () => [],
    probeReport: null,
    busy: false,
    confirmAbandonSeq: null,
    suggestedTimeSec: undefined,
    actions: undefined,
    runtimeApi: undefined,
    panelState: undefined
});

const emit = defineEmits<{
    close: [];
    refresh: [];
    action: [action: PanelAction];
}>();

const innerConfirmAbandonSeq = ref<number | null>(props.confirmAbandonSeq ?? null);
watch(() => props.confirmAbandonSeq, (val) => {
    innerConfirmAbandonSeq.value = val ?? null;
});

const effectiveConfirmAbandonSeq = computed<number | null>(() =>
    props.confirmAbandonSeq ?? props.panelState?.confirmAbandonSeq ?? innerConfirmAbandonSeq.value
);
const isBusy = computed<boolean>(() => props.busy || Boolean(props.panelState?.busy));
const localProbeReport = ref<DeviceProbeReportLike | null>(null);
const actionError = ref<string>('');
const displayProbeReport = computed<DeviceProbeReportLike | null>(() =>
    props.probeReport ?? props.panelState?.probeReport ?? localProbeReport.value
);

const uploadingCount = computed<number>(() => {
    const pushingLocal = props.outboxItems.filter(item => item.status === 'pending' && Boolean(item.pushedOnce ?? item.pushed_once)).length;
    return pushingLocal > 0 ? pushingLocal : props.snapshot.counts.pendingOutbox;
});

const cloudRestoredCount = computed<number>(() => {
    const fromItems = props.outboxItems.filter(item => item.isCloudRestored).length;
    return fromItems > 0 ? fromItems : props.snapshot.counts.cloudRestoredPending;
});

function resolveExecutor(): PanelActions {
    if (props.actions) {
        return props.actions;
    }
    if (props.runtimeApi) {
        const api = props.runtimeApi;
        return {
            retry: api.retry,
            abandon: api.abandon,
            bindExisting: api.bindExisting,
            discardOrphan: api.discardOrphan,
            quarantineResolve: api.quarantineResolve,
            syncNow: api.runOnce,
            probe: api.runProbe,
            exportCsv: api.exportCsv
        };
    }
    return defaultPanelActions;
}

function isProbeReportLike(value: unknown): value is DeviceProbeReportLike {
    return value !== null && typeof value === 'object' && typeof (value as { summary?: unknown }).summary === 'string';
}

async function runProbe(): Promise<void> {
    const executor = resolveExecutor();
    try {
        const report = executor.probe ? await executor.probe() : await defaultPanelActions.probe();
        if (isProbeReportLike(report)) {
            localProbeReport.value = report;
        }
        emit('refresh');
    } catch (err) {
        actionError.value = err instanceof Error ? err.message : String(err);
    }
}

async function handleAction(action: PanelAction): Promise<void> {
    emit('action', action);
    actionError.value = '';

    if (action.type === 'confirmAbandon') {
        innerConfirmAbandonSeq.value = action.seq;
        return;
    }
    if (action.type === 'abandon') {
        innerConfirmAbandonSeq.value = null;
    }

    const executor = resolveExecutor();
    try {
        switch (action.type) {
            case 'retry':
                if (executor.retry) {
                    await executor.retry(action.seq, action.time !== undefined ? { time: action.time } : undefined);
                }
                break;
            case 'abandon':
                if (executor.abandon) {
                    await executor.abandon(action.seq);
                }
                break;
            case 'bindExisting':
                if (executor.bindExisting) {
                    await executor.bindExisting(action.seq, action.serverId);
                }
                break;
            case 'discardOrphan':
                if (executor.discardOrphan) {
                    await executor.discardOrphan(action.seq);
                }
                break;
            case 'quarantineResolve':
                if (executor.quarantineResolve) {
                    await executor.quarantineResolve(action.seq, action.resolution, {
                        keepOriginalTime: action.keepOriginalTime ?? true
                    });
                }
                break;
            case 'syncNow':
                if (executor.syncNow) {
                    await executor.syncNow();
                }
                break;
            case 'probe':
                await runProbe();
                return;
            case 'exportCsv':
                await onExportCsvClick();
                return;
        }
        emit('refresh');
    } catch (err) {
        actionError.value = err instanceof Error ? err.message : String(err);
    }
}

function onSyncNowClick(): void {
    void handleAction({ type: 'syncNow' });
}

function onProbeClick(): void {
    void handleAction({ type: 'probe' });
}

const exportingCsv = ref(false);
const exportCsvMessage = ref('');
const exportCsvError = ref('');

async function onExportCsvClick(): Promise<void> {
    if (exportingCsv.value || isBusy.value) {
        return;
    }
    exportingCsv.value = true;
    exportCsvMessage.value = '';
    exportCsvError.value = '';
    try {
        const executor = resolveExecutor();
        const result = await (executor.exportCsv ?? defaultPanelActions.exportCsv)();
        if (!result || typeof result !== 'object' ||
            typeof (result as ExportCsvResultLike).fileName !== 'string' ||
            typeof (result as ExportCsvResultLike).rowCount !== 'number' ||
            !Number.isFinite((result as ExportCsvResultLike).rowCount)) {
            throw new Error('导出结果格式异常');
        }
        const r = result as { fileName: string; rowCount: number; excludedDraftCount?: number };
        exportCsvMessage.value = buildExportCsvSuccessMessage({
            fileName: r.fileName,
            rowCount: r.rowCount,
            ...(r.excludedDraftCount !== undefined ? { excludedDraftCount: r.excludedDraftCount } : {})
        });
    } catch (err) {
        exportCsvError.value = buildExportCsvErrorMessage(err);
    } finally {
        exportingCsv.value = false;
    }
}

defineExpose({ handleAction, buildActionForButton });
</script>

<template>
  <section class="ebk-sync-panel" role="dialog" aria-label="本地账本与同步">
    <header class="ebk-panel-header">
      <h2 class="ebk-panel-title">本地账本与同步</h2>
      <button type="button" class="ebk-close-btn" aria-label="关闭" @click="emit('close')">
        关闭
      </button>
    </header>

    <div class="ebk-status-card">
      <div class="ebk-status-line">
        <span class="ebk-status-pill" :class="{ 'ebk-status-pill-syncing': snapshot.syncing }">
          {{ snapshot.syncing ? '同步中' : '空闲' }}
        </span>
        <span class="ebk-status-item">最近同步时间：{{ snapshot.lastSyncAt ? formatUnixSeconds(snapshot.lastSyncAt) : '尚未同步' }}</span>
      </div>
      <div class="ebk-status-line">
        <span class="ebk-status-item">
          桶连接状态：{{ snapshot.macReachable ? '正常（Mac 可达）' : '未连接（Mac 不可达）' }}
        </span>
        <span class="ebk-status-item">epoch：{{ snapshot.epoch }}</span>
      </div>
      <p v-if="snapshot.lastError" class="ebk-panel-error">最近错误：{{ snapshot.lastError }}</p>
      <p v-if="actionError" class="ebk-panel-error">操作失败：{{ actionError }}</p>
    </div>

    <div class="ebk-count-grid">
      <div class="ebk-count-card">
        <div class="ebk-count-value">{{ snapshot.counts.draftEditable }}</div>
        <div class="ebk-count-label">可改草稿</div>
      </div>
      <div class="ebk-count-card">
        <div class="ebk-count-value">{{ uploadingCount }}</div>
        <div class="ebk-count-label">上传中</div>
      </div>
      <div class="ebk-count-card">
        <div class="ebk-count-value">{{ snapshot.counts.pushedUnacked }}</div>
        <div class="ebk-count-label">已推待确认</div>
      </div>
      <div class="ebk-count-card">
        <div class="ebk-count-value">{{ snapshot.counts.failed }}</div>
        <div class="ebk-count-label">失败可处理</div>
      </div>
      <div class="ebk-count-card">
        <div class="ebk-count-value">{{ snapshot.counts.quarantine }}</div>
        <div class="ebk-count-label">纪元待核对</div>
      </div>
      <div class="ebk-count-card">
        <div class="ebk-count-value">{{ snapshot.counts.pendingConfirm }}</div>
        <div class="ebk-count-label">待补发确认</div>
      </div>
    </div>

    <ul class="ebk-fixed-notes">
      <li>本地新账在入账确认前以负数临时 ID 显示；已推待确认的账在确认前不可修改</li>
      <li>资产趋势等复杂报表请回网页版查看</li>
      <li>Mac 离线或未登录会话时，历史已入账图片暂不加载，本机新拍图片可随时查看</li>
      <li>从云端恢复的待同步任务（{{ cloudRestoredCount }} 条）由云端同步入账后自动入账显</li>
    </ul>

    <section v-if="driftList.length > 0" class="ebk-drift-section">
      <h3 class="ebk-sub-title">Σ 与服务端余额对照（{{ driftList.length }}）</h3>
      <div v-for="(d, idx) in driftList" :key="`${d.accountId}-${idx}`" class="ebk-drift-row">
        <div>账户 ID：{{ d.accountId }}<span v-if="d.accountName">（{{ d.accountName }}）</span></div>
        <div>
          本地 Σ：{{ d.localSum }} · 服务端：{{ d.serverBalance ?? '-' }} · 差额：{{ computeDriftDiff(d) }}
        </div>
      </div>
      <p class="ebk-note">含本地未确认流水差额属正常</p>
    </section>

    <div class="ebk-panel-actions">
      <button
        type="button"
        class="ebk-p-btn ebk-p-btn-primary"
        :disabled="isBusy"
        @click="onSyncNowClick"
      >
        立即同步一轮
      </button>
      <button
        type="button"
        class="ebk-p-btn"
        :disabled="isBusy"
        @click="onProbeClick"
      >
        运行本地库自检
      </button>
      <button
        type="button"
        class="ebk-p-btn"
        :disabled="isBusy || exportingCsv"
        @click="onExportCsvClick"
      >
        {{ exportingCsv ? '正在导出…' : '导出流水 CSV' }}
      </button>
    </div>
    <p v-if="exportCsvMessage" class="ebk-note">{{ exportCsvMessage }}</p>
    <p v-if="exportCsvError" class="ebk-panel-error">{{ exportCsvError }}</p>
    <div v-if="displayProbeReport" class="ebk-probe-report">
      自检摘要：{{ displayProbeReport.summary }}
    </div>

    <OutboxTasksSection
      :items="outboxItems"
      :confirm-abandon-seq="effectiveConfirmAbandonSeq"
      :suggested-time-sec="suggestedTimeSec"
      @action="handleAction"
    />
    <QuarantineSection :items="quarantineItems" @action="handleAction" />
  </section>
</template>

<style scoped>
.ebk-sync-panel {
  position: fixed;
  left: 12px;
  right: 12px;
  bottom: 76px;
  z-index: 10001;
  max-height: 80vh;
  overflow-y: auto;
  border-radius: 14px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.28);
  background: var(--ebk-panel-bg, #f7f8fa);
  color: var(--ebk-panel-text, #222);
  padding: 12px 14px 16px;
  box-sizing: border-box;
  font-size: 13px;
}
.ebk-panel-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; gap: 12px; }
.ebk-panel-title { margin: 0; font-size: 16px; font-weight: 600; white-space: nowrap; }
.ebk-close-btn {
  width: auto;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 14px;
  white-space: nowrap;
  min-height: 32px;
  min-width: 56px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 8px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.ebk-status-card {
  background: var(--ebk-card-bg, #fff);
  border-radius: 10px;
  padding: 8px 10px;
  margin-bottom: 10px;
}
.ebk-status-line { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 12px; margin: 3px 0; }
.ebk-status-pill { padding: 2px 8px; border-radius: 6px; background: rgba(128, 128, 128, 0.15); font-size: 12px; }
.ebk-status-pill-syncing { background: rgba(74, 144, 217, 0.2); color: var(--f7-theme-color, #4a90d9); }
.ebk-panel-error { color: #c62828; font-size: 12px; margin: 4px 0 0; }
.ebk-count-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 8px; }
.ebk-count-card { background: var(--ebk-card-bg, #fff); border-radius: 8px; padding: 6px 4px; text-align: center; }
.ebk-count-value { font-size: 16px; font-weight: 600; }
.ebk-count-label { font-size: 11px; opacity: 0.78; margin-top: 2px; }
.ebk-fixed-notes { margin: 6px 0 10px; padding-left: 18px; font-size: 11px; line-height: 1.6; opacity: 0.68; }
.ebk-sub-title { margin: 6px 0; font-size: 13px; }
.ebk-drift-section { background: var(--ebk-card-bg, #fff); border-radius: 8px; padding: 8px 10px; margin-bottom: 8px; }
.ebk-drift-row { font-size: 12px; margin-bottom: 6px; }
.ebk-note { font-size: 11px; opacity: 0.72; margin: 4px 0 0; }
.ebk-panel-actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0; }
.ebk-p-btn {
  min-height: 36px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: var(--ebk-card-bg, #fff);
  color: inherit;
  font-size: 13px;
  cursor: pointer;
}
.ebk-p-btn:disabled { opacity: 0.5; cursor: default; }
.ebk-p-btn-primary { background: var(--f7-theme-color, #4a90d9); border-color: var(--f7-theme-color, #4a90d9); color: #fff; }
.ebk-probe-report { font-size: 12px; margin: 4px 0 8px; opacity: 0.85; }

@media (prefers-color-scheme: dark) {
  .ebk-sync-panel { --ebk-panel-bg: #16181d; --ebk-panel-text: #ececec; background: #16181d; color: #ececec; }
  .ebk-status-card, .ebk-count-card, .ebk-drift-section, .ebk-p-btn { background: #1f2228; color: #ececec; }
  .ebk-panel-error { color: #ff8a80; }
}
</style>
