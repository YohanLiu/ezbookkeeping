<script lang="ts">
export type QuarantineResolutionAction = 'already_on_web' | 'recreate_as_new';

export interface QuarantineTaskItem {
    seq: number;
    localId?: string;
    status?: string;
    lastError?: string | null;
    last_error?: string | null;
    payload?: Record<string, unknown> | string | null;
}

export interface NormalizedQuarantineItem {
    seq: number;
    localId: string;
    time?: number;
    amount?: string | number;
    sourceAmount?: string | number;
    comment: string;
    type?: number | string;
}

export type QuarantineSectionAction = {
    type: 'quarantineResolve';
    seq: number;
    resolution: QuarantineResolutionAction;
    keepOriginalTime?: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeQuarantineItem(item: QuarantineTaskItem): NormalizedQuarantineItem {
    let payload: Record<string, unknown> = {};
    if (isRecord(item.payload)) {
        payload = item.payload;
    } else if (typeof item.payload === 'string' && item.payload.trim() !== '') {
        try {
            const parsed: unknown = JSON.parse(item.payload);
            if (isRecord(parsed)) {
                payload = parsed;
            }
        } catch {
            // ignore malformed payload JSON
        }
    }
    const rawTime = Number(payload['time']);
    const time = Number.isFinite(rawTime) && rawTime > 0 ? Math.floor(rawTime) : undefined;
    return {
        seq: Number(item.seq),
        localId: String(item.localId ?? ''),
        ...(time !== undefined ? { time } : {}),
        ...(payload['amount'] !== undefined ? { amount: payload['amount'] as string | number } : {}),
        ...(payload['sourceAmount'] !== undefined
            ? { sourceAmount: payload['sourceAmount'] as string | number }
            : {}),
        comment: typeof payload['comment'] === 'string' ? payload['comment'] : '',
        ...(payload['type'] !== undefined ? { type: payload['type'] as number | string } : {})
    };
}
</script>

<script setup lang="ts">
import { computed, reactive } from 'vue';
import { formatUnixSeconds } from './OutboxTasksSection.vue';

interface Props {
    items?: QuarantineTaskItem[];
}

const props = withDefaults(defineProps<Props>(), {
    items: () => []
});

const emit = defineEmits<{
    action: [action: QuarantineSectionAction];
    changed: [];
}>();

const normalizedItems = computed<NormalizedQuarantineItem[]>(() =>
    props.items.map(normalizeQuarantineItem)
);

const keepOriginalTimeMap = reactive<Record<number, boolean>>({});

function getKeepOriginalTime(seq: number): boolean {
    return keepOriginalTimeMap[seq] ?? true;
}

function onKeepOriginalTimeChange(seq: number, event: Event): void {
    const target = event.target as { checked?: boolean } | null;
    keepOriginalTimeMap[seq] = Boolean(target?.checked);
}

function onResolveAlreadyOnWeb(item: NormalizedQuarantineItem): void {
    emit('action', { type: 'quarantineResolve', seq: item.seq, resolution: 'already_on_web' });
    emit('changed');
}

function onResolveRecreateAsNew(item: NormalizedQuarantineItem): void {
    emit('action', {
        type: 'quarantineResolve',
        seq: item.seq,
        resolution: 'recreate_as_new',
        keepOriginalTime: getKeepOriginalTime(item.seq)
    });
    emit('changed');
}
</script>

<template>
  <section v-if="items.length > 0" class="ebk-quarantine-section">
    <div class="ebk-quarantine-banner">
      账本同步纪元已重置（daemon 重建），以下任务需人工核对（不会自动重推）
    </div>
    <article v-for="item in normalizedItems" :key="item.seq" class="ebk-quarantine-card">
      <div class="ebk-quarantine-line">
        <span class="ebk-q-time">{{ formatUnixSeconds(item.time) }}</span>
        <span class="ebk-q-amount">金额：{{ item.amount ?? '-' }}</span>
      </div>
      <div v-if="item.comment" class="ebk-q-comment">备注：{{ item.comment }}</div>
      <label class="ebk-q-checkbox">
        <input
          type="checkbox"
          :checked="getKeepOriginalTime(item.seq)"
          @change="onKeepOriginalTimeChange(item.seq, $event)"
        >
        <span>保留原时间</span>
      </label>
      <div class="ebk-q-actions">
        <button type="button" class="ebk-q-btn" @click="onResolveAlreadyOnWeb(item)">
          核对网页版已有此账
        </button>
        <button type="button" class="ebk-q-btn ebk-q-btn-primary" @click="onResolveRecreateAsNew(item)">
          服务端没有，重新记为新账
        </button>
      </div>
    </article>
  </section>
</template>

<style scoped>
.ebk-quarantine-section { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.ebk-quarantine-banner {
  background: rgba(230, 126, 34, 0.14);
  color: #c0560b;
  border: 1px solid rgba(230, 126, 34, 0.35);
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.5;
}
.ebk-quarantine-card {
  border: 1px solid rgba(230, 126, 34, 0.3);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--ebk-card-bg, #fff);
  color: var(--ebk-text, #222);
}
.ebk-quarantine-line { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; flex-wrap: wrap; }
.ebk-q-comment { font-size: 12px; opacity: 0.8; margin-top: 4px; }
.ebk-q-checkbox { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; font-size: 12px; margin-top: 4px; }
.ebk-q-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.ebk-q-btn {
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}
.ebk-q-btn-primary { background: var(--f7-theme-color, #4a90d9); border-color: var(--f7-theme-color, #4a90d9); color: #fff; }

@media (prefers-color-scheme: dark) {
  .ebk-quarantine-card { background: #1f2228; color: #ececec; }
  .ebk-quarantine-banner { color: #ffb74d; }
}
</style>
