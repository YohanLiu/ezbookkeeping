<script lang="ts">
export interface OutboxPayloadSummary {
    time?: number;
    amount?: string | number;
    comment?: string;
    accountName?: string;
}

export interface OutboxErrorInfo {
    code?: string;
    errorCode?: string;
    message?: string;
}

export interface OutboxTaskItem {
    seq: number;
    localId?: string;
    status: string;
    pushedOnce?: boolean | number;
    pushed_once?: boolean | number;
    op?: string;
    payloadSummary?: OutboxPayloadSummary;
    payload?: Record<string, unknown> | string | null;
    lastError?: OutboxErrorInfo | string | null;
    last_error?: string | null;
    retryCount?: number;
    retry_count?: number;
    isCloudRestored?: boolean;
    suggestedTimeSec?: number;
    serverId?: string | number | null;
    updatedAt?: number;
    updated_at?: number;
    createdAt?: number;
    created_at?: number;
    stalled?: boolean;
}

export interface NormalizedOutboxTask {
    seq: number;
    localId: string;
    status: string;
    pushedOnce: boolean;
    op: string;
    summary: OutboxPayloadSummary;
    lastError: OutboxErrorInfo;
    retryCount: number;
    isCloudRestored: boolean;
    suggestedTimeSec?: number;
    serverId?: string;
    updatedAtSec?: number;
    stalled?: boolean;
}

export type OutboxSectionAction =
    | { type: 'retry'; seq: number; time?: number }
    | { type: 'abandon'; seq: number }
    | { type: 'confirmAbandon'; seq: number }
    | { type: 'bindExisting'; seq: number; serverId: string; localId?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Tolerant parser for `outbox.last_error` (raw string, JSON string, or already-parsed object).
 * Never throws on malformed JSON — falls back to a readable message.
 */
export function parseOutboxLastError(raw: unknown): OutboxErrorInfo {
    if (raw === null || raw === undefined || raw === '') {
        return {};
    }
    if (isRecord(raw)) {
        const codeRaw = raw['code'] ?? raw['errorCode'];
        const msgRaw = raw['message'] ?? raw['msg'] ?? raw['detail'];
        const code = typeof codeRaw === 'string' && codeRaw !== '' ? codeRaw : undefined;
        const message = typeof msgRaw === 'string' && msgRaw !== '' ? msgRaw : undefined;
        return { ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}) };
    }
    const text = String(raw).trim();
    if (!text) {
        return {};
    }
    if (text.startsWith('{')) {
        try {
            const parsed: unknown = JSON.parse(text);
            if (isRecord(parsed)) {
                const info = parseOutboxLastError(parsed);
                return Object.keys(info).length > 0 ? info : { message: text };
            }
        } catch {
            return { message: text };
        }
    }
    if (/^[a-zA-Z][a-zA-Z0-9_:-]*$/.test(text)) {
        return { code: text, message: text };
    }
    return { message: text };
}

function toEpochSeconds(value: unknown): number | undefined {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
        return undefined;
    }
    return n >= 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

function parsePayloadObject(raw: unknown): Record<string, unknown> {
    if (isRecord(raw)) {
        return raw;
    }
    if (typeof raw === 'string' && raw.trim() !== '') {
        try {
            const parsed: unknown = JSON.parse(raw);
            if (isRecord(parsed)) {
                return parsed;
            }
        } catch {
            // ignore malformed payload JSON
        }
    }
    return {};
}

export function normalizeOutboxTask(item: OutboxTaskItem): NormalizedOutboxTask {
    const payload = parsePayloadObject(item.payload);
    const rawSummary = item.payloadSummary ?? {};
    const summary: OutboxPayloadSummary = {
        time: rawSummary.time ?? toEpochSeconds(payload['time']),
        amount: rawSummary.amount ?? (payload['amount'] as string | number | undefined),
        comment: rawSummary.comment ?? (typeof payload['comment'] === 'string' ? payload['comment'] : ''),
        accountName: rawSummary.accountName
    };
    const lastError = item.lastError !== undefined && item.lastError !== null
        ? parseOutboxLastError(item.lastError)
        : parseOutboxLastError(item.last_error);
    const pushedOnce = Boolean(item.pushedOnce ?? item.pushed_once);
    const updatedAtSec = toEpochSeconds(item.updatedAt ?? item.updated_at ?? item.createdAt ?? item.created_at)
        ?? summary.time;
    return {
        seq: Number(item.seq),
        localId: String(item.localId ?? ''),
        status: String(item.status),
        pushedOnce,
        op: String(item.op ?? ''),
        summary,
        lastError,
        retryCount: Number(item.retryCount ?? item.retry_count ?? 0),
        isCloudRestored: Boolean(item.isCloudRestored),
        ...(item.suggestedTimeSec !== undefined ? { suggestedTimeSec: item.suggestedTimeSec } : {}),
        ...(item.serverId !== undefined && item.serverId !== null && String(item.serverId) !== ''
            ? { serverId: String(item.serverId) }
            : {}),
        ...(updatedAtSec !== undefined ? { updatedAtSec } : {}),
        ...(item.stalled !== undefined ? { stalled: item.stalled } : {})
    };
}

function pad2(n: number): string {
    return n < 10 ? `0${n}` : String(n);
}

/** Formats unix seconds (or ms if >= 1e11) as `YYYY-MM-DD HH:mm:ss` in local timezone. */
export function formatUnixSeconds(sec: number | undefined | null): string {
    if (sec === undefined || sec === null || !Number.isFinite(Number(sec))) {
        return '';
    }
    const ms = Number(sec) >= 1e11 ? Math.floor(Number(sec)) : Math.floor(Number(sec)) * 1000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) {
        return '';
    }
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
        `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function unixSecondsToDatetimeLocal(sec: number): string {
    const formatted = formatUnixSeconds(sec);
    return formatted ? formatted.replace(' ', 'T') : '';
}

export function datetimeLocalToUnixSeconds(value: string): number | null {
    if (!value || !value.trim()) {
        return null;
    }
    const normalized = value.trim().length === 16 ? `${value.trim()}:00` : value.trim();
    const ms = new Date(normalized).getTime();
    if (Number.isNaN(ms)) {
        return null;
    }
    return Math.floor(ms / 1000);
}

export function isPushedStalled(item: NormalizedOutboxTask, nowSec: number = Math.floor(Date.now() / 1000)): boolean {
    if (typeof item.stalled === 'boolean') {
        return item.stalled;
    }
    if (!item.updatedAtSec) {
        return false;
    }
    return nowSec - item.updatedAtSec >= 30 * 60;
}
</script>

<script setup lang="ts">
import { computed, reactive } from 'vue';

interface Props {
    items?: OutboxTaskItem[];
    confirmAbandonSeq?: number | null;
    suggestedTimeSec?: number | Record<number, number>;
    nowSec?: number;
}

const props = withDefaults(defineProps<Props>(), {
    items: () => [],
    confirmAbandonSeq: null,
    suggestedTimeSec: undefined,
    nowSec: undefined
});

const emit = defineEmits<{
    action: [action: OutboxSectionAction];
}>();

const normalizedItems = computed<NormalizedOutboxTask[]>(() => props.items.map(normalizeOutboxTask));
const regularItems = computed<NormalizedOutboxTask[]>(() =>
    normalizedItems.value.filter(item => !item.isCloudRestored)
);
const cloudRestoredItems = computed<NormalizedOutboxTask[]>(() =>
    normalizedItems.value.filter(item => item.isCloudRestored)
);

const retryTimeInputs = reactive<Record<number, string>>({});
const bindServerIds = reactive<Record<number, string>>({});

function resolveSuggestedTime(item: NormalizedOutboxTask): number {
    if (item.suggestedTimeSec !== undefined) {
        return item.suggestedTimeSec;
    }
    if (typeof props.suggestedTimeSec === 'number') {
        return props.suggestedTimeSec;
    }
    if (props.suggestedTimeSec && typeof props.suggestedTimeSec === 'object') {
        const mapped = props.suggestedTimeSec[item.seq];
        if (typeof mapped === 'number') {
            return mapped;
        }
    }
    return (item.summary.time ?? Math.floor(Date.now() / 1000)) + 1;
}

function getRetryTimeInput(item: NormalizedOutboxTask): string {
    return retryTimeInputs[item.seq] ?? unixSecondsToDatetimeLocal(resolveSuggestedTime(item));
}

function onRetryTimeInput(seq: number, event: Event): void {
    const target = event.target as { value?: string } | null;
    retryTimeInputs[seq] = target?.value ?? '';
}

function onRetryTimeChanged(item: NormalizedOutboxTask): void {
    const parsed = datetimeLocalToUnixSeconds(getRetryTimeInput(item));
    const time = parsed ?? resolveSuggestedTime(item);
    emit('action', { type: 'retry', seq: item.seq, time });
}

function onAbandonClick(item: NormalizedOutboxTask): void {
    if (props.confirmAbandonSeq === item.seq) {
        emit('action', { type: 'abandon', seq: item.seq });
    } else {
        emit('action', { type: 'confirmAbandon', seq: item.seq });
    }
}

function onBindExistingClick(item: NormalizedOutboxTask): void {
    const serverId = (bindServerIds[item.seq] ?? '').trim();
    if (!serverId) {
        return;
    }
    emit('action', {
        type: 'bindExisting',
        seq: item.seq,
        serverId,
        ...(item.localId ? { localId: item.localId } : {})
    });
}

function onBindServerIdInput(seq: number, event: Event): void {
    const target = event.target as { value?: string } | null;
    bindServerIds[seq] = target?.value ?? '';
}

function getErrorDisplayText(item: NormalizedOutboxTask): string {
    if (item.lastError.code === 'before_balance_modification') {
        return '时间早于账户余额调整记录';
    }
    if (item.lastError.code === 'picture_upload_rejected') {
        return '图片上传被拒（格式/大小限制）';
    }
    if (item.lastError.code === 'confirmed_not_created') {
        return '人工确认未入账，已退回失败';
    }
    return item.lastError.message || item.lastError.code || '同步失败，请稍后重试或放弃';
}

function isPushedOverdue(item: NormalizedOutboxTask): boolean {
    return isPushedStalled(item, props.nowSec);
}
</script>

<template>
  <div class="ebk-outbox-section">
    <section v-if="regularItems.length > 0" class="ebk-outbox-group">
      <h3 class="ebk-section-title">待同步与失败任务（{{ regularItems.length }}）</h3>
      <article v-for="item in regularItems" :key="item.seq" class="ebk-task-card">
        <div class="ebk-task-head">
          <span class="ebk-task-amount">{{ item.summary.amount ?? '-' }}</span>
          <span v-if="item.summary.accountName" class="ebk-task-account">{{ item.summary.accountName }}</span>
        </div>
        <div class="ebk-task-meta">
          <span>{{ formatUnixSeconds(item.summary.time) }}</span>
          <span v-if="item.summary.comment"> · {{ item.summary.comment }}</span>
        </div>

        <div v-if="item.status === 'pending' && !item.pushedOnce" class="ebk-badge ebk-badge-green">
          本地草稿（可改删）
        </div>
        <div v-else-if="item.status === 'pending' && item.pushedOnce" class="ebk-badge ebk-badge-blue">
          上传/确认中（参数已锁定）
        </div>
        <div v-else-if="item.status === 'pushed'" class="ebk-pushed-block">
          <div class="ebk-badge ebk-badge-orange">同步核查中</div>
          <p class="ebk-note">请勿重复记账，等待 daemon 确认回执。</p>
          <template v-if="isPushedOverdue(item)">
            <p class="ebk-warn-text">长时间未确认请到 Mac 核查页检查</p>
            <div v-if="!item.isCloudRestored" class="ebk-inline-form">
              <input
                class="ebk-input"
                type="text"
                inputmode="numeric"
                placeholder="服务端记录 ID"
                :value="bindServerIds[item.seq] ?? ''"
                @input="onBindServerIdInput(item.seq, $event)"
              >
              <button type="button" class="ebk-btn" @click="onBindExistingClick(item)">
                关联已有服务端记录
              </button>
            </div>
          </template>
        </div>

        <div v-else-if="item.status === 'failed'" class="ebk-failed-block">
          <p class="ebk-error-text">{{ getErrorDisplayText(item) }}</p>
          <p v-if="item.lastError.code && item.lastError.message" class="ebk-note">
            {{ item.lastError.code }}: {{ item.lastError.message }}
          </p>
          <div v-if="item.lastError.code === 'before_balance_modification'" class="ebk-retry-time-box">
            <label class="ebk-label">修改入账时间（建议晚于余额调整时间）</label>
            <p class="ebk-suggested-time">
              建议时间：{{ formatUnixSeconds(resolveSuggestedTime(item)) }}
            </p>
            <input
              class="ebk-input"
              type="datetime-local"
              :value="getRetryTimeInput(item)"
              @input="onRetryTimeInput(item.seq, $event)"
            >
            <button type="button" class="ebk-btn ebk-btn-primary" @click="onRetryTimeChanged(item)">
              确认改为此时间并重试
            </button>
          </div>
          <div v-else class="ebk-inline-actions">
            <button
              type="button"
              class="ebk-btn ebk-btn-primary"
              @click="emit('action', { type: 'retry', seq: item.seq })"
            >
              重试（生成新同步序号）
            </button>
          </div>
          <div class="ebk-inline-actions">
            <button
              type="button"
              class="ebk-btn"
              :class="{ 'ebk-btn-danger': confirmAbandonSeq === item.seq }"
              @click="onAbandonClick(item)"
            >
              {{ confirmAbandonSeq === item.seq ? '确认放弃？再点一次确认' : '放弃这笔' }}
            </button>
          </div>
        </div>
      </article>
    </section>

    <section v-if="cloudRestoredItems.length > 0" class="ebk-outbox-group ebk-cloud-restored-group">
      <h3 class="ebk-section-title">从云端恢复的待同步任务</h3>
      <p class="ebk-note">不计入本地余额直至入账</p>
      <article v-for="item in cloudRestoredItems" :key="`cloud-${item.seq}`" class="ebk-task-card ebk-cloud-card">
        <div class="ebk-task-head">
          <span class="ebk-task-amount">{{ item.summary.amount ?? '-' }}</span>
          <span class="ebk-badge ebk-badge-blue">{{ item.status }}</span>
        </div>
        <div class="ebk-task-meta">
          <span>{{ formatUnixSeconds(item.summary.time) }}</span>
          <span v-if="item.summary.comment"> · {{ item.summary.comment }}</span>
        </div>
        <p class="ebk-note">不计入本地余额直至入账（由云端同步确认后自动入账）</p>
      </article>
    </section>
  </div>
</template>

<style scoped>
.ebk-outbox-section { display: flex; flex-direction: column; gap: 12px; }
.ebk-section-title { margin: 4px 0 8px; font-size: 14px; font-weight: 600; color: var(--ebk-text, #222); }
.ebk-task-card {
  border: 1px solid rgba(128, 128, 128, 0.25);
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 8px;
  background: var(--ebk-card-bg, #fff);
  color: var(--ebk-text, #222);
}
.ebk-task-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ebk-task-amount { font-size: 15px; font-weight: 600; }
.ebk-task-account { font-size: 12px; opacity: 0.8; }
.ebk-task-meta { font-size: 12px; opacity: 0.8; margin-top: 4px; }
.ebk-badge { display: inline-block; margin-top: 6px; padding: 3px 8px; border-radius: 6px; font-size: 12px; }
.ebk-badge-green { background: rgba(46, 125, 50, 0.14); color: #2e7d32; }
.ebk-badge-blue { background: rgba(74, 144, 217, 0.15); color: var(--f7-theme-color, #4a90d9); }
.ebk-badge-orange { background: rgba(230, 126, 34, 0.15); color: #d35400; }
.ebk-note { font-size: 12px; opacity: 0.72; margin: 4px 0; }
.ebk-warn-text { font-size: 12px; color: #d35400; margin: 4px 0; }
.ebk-error-text { font-size: 13px; color: #c62828; font-weight: 500; margin: 6px 0 4px; }
.ebk-suggested-time { font-size: 12px; color: #2e7d32; margin: 4px 0; }
.ebk-label { display: block; font-size: 12px; margin-top: 4px; }
.ebk-input {
  width: 100%;
  box-sizing: border-box;
  min-height: 36px;
  margin: 6px 0;
  padding: 6px 8px;
  border: 1px solid rgba(128, 128, 128, 0.4);
  border-radius: 6px;
  font-size: 13px;
  background: var(--ebk-card-bg, #fff);
  color: inherit;
}
.ebk-inline-form { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ebk-inline-form .ebk-input { flex: 1; min-width: 120px; }
.ebk-inline-actions { margin-top: 6px; display: flex; gap: 8px; flex-wrap: wrap; }
.ebk-btn {
  min-height: 36px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: transparent;
  color: inherit;
  font-size: 13px;
  cursor: pointer;
}
.ebk-btn-primary { background: var(--f7-theme-color, #4a90d9); border-color: var(--f7-theme-color, #4a90d9); color: #fff; }
.ebk-btn-danger { border-color: #c62828; color: #c62828; }

@media (prefers-color-scheme: dark) {
  .ebk-section-title, .ebk-task-card { --ebk-text: #ececec; }
  .ebk-task-card { --ebk-card-bg: #1f2228; background: #1f2228; color: #ececec; }
  .ebk-badge-green { color: #81c784; }
  .ebk-suggested-time { color: #81c784; }
  .ebk-error-text { color: #ff8a80; }
}
</style>
