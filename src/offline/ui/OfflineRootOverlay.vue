<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import type { SyncStatusSnapshot } from '../sync/syncStore.ts';
import { getStatusSnapshot, subscribeStatus } from '../sync/syncStore.ts';
import { isOfflineMode } from '../env.ts';
import { initOfflineRuntime, isOfflineBootstrapped } from '../runtime.ts';
import { getDbReady } from '../db/database.ts';
import { computeBalanceDrift } from '../repo/balance.ts';
import SyncStatusPanel, { computeSuggestedRetryTime } from './SyncStatusPanel.vue';
import type { DriftItem, PanelViewState } from './SyncStatusPanel.vue';
import type { OutboxTaskItem } from './OutboxTasksSection.vue';
import type { QuarantineTaskItem } from './QuarantineSection.vue';
import OnboardingPanel from './OnboardingPanel.vue';

interface Props {
    offlineMode?: boolean;
    initialReady?: boolean;
    initialBootstrapped?: boolean;
    initialPanelOpen?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
    offlineMode: undefined,
    initialReady: undefined,
    initialBootstrapped: undefined,
    initialPanelOpen: false
});

const offlineMode = ref<boolean>(props.offlineMode ?? isOfflineMode());
const ready = ref<boolean>(props.initialReady ?? false);
const bootstrapped = ref<boolean>(props.initialBootstrapped ?? false);
const panelOpen = ref<boolean>(props.initialPanelOpen);
const panelBusy = ref<boolean>(false);
const snapshot = ref<SyncStatusSnapshot>(getStatusSnapshot());
const outboxItems = ref<OutboxTaskItem[]>([]);
const quarantineItems = ref<QuarantineTaskItem[]>([]);
const driftList = ref<DriftItem[]>([]);
const suggestedTimeSec = ref<Record<number, number> | undefined>(undefined);

let unsubscribe: (() => void) | null = null;

interface OutboxRow {
    seq: number | string;
    local_id: string | null;
    status: string | null;
    pushed_once: number | string | null;
    op: string | null;
    payload: string | null;
    last_error: string | null;
    retry_count: number | string | null;
    server_id: string | null;
    req_time_sec: number | string | null;
    is_cloud_restored: number | string | null;
}

interface QuarantineRow {
    seq: number | string;
    local_id: string | null;
    status: string | null;
    last_error: string | null;
    payload: string | null;
}

interface MaxTimeRow {
    max_time: number | string | null;
}

const panelProps = computed(() => ({
    snapshot: snapshot.value,
    outboxItems: outboxItems.value,
    quarantineItems: quarantineItems.value,
    driftList: driftList.value,
    suggestedTimeSec: suggestedTimeSec.value,
    busy: panelBusy.value,
    panelState: { busy: panelBusy.value } satisfies PanelViewState
}));

const alertCount = computed<number>(() =>
    Number(snapshot.value.counts.failed ?? 0) + Number(snapshot.value.counts.quarantine ?? 0)
);
const pendingCount = computed<number>(() => Number(snapshot.value.counts.pendingOutbox ?? 0));

const fabText = computed<string>(() => {
    if (snapshot.value.syncing) {
        return '同步中…';
    }
    if (alertCount.value > 0) {
        return `同步 · ${alertCount.value} 待核对`;
    }
    if (pendingCount.value > 0) {
        return `同步 · 待传 ${pendingCount.value}`;
    }
    return '本地同步';
});

async function safeIsBootstrapped(): Promise<boolean> {
    try {
        return await isOfflineBootstrapped();
    } catch (err) {
        console.warn('[OfflineRootOverlay] isOfflineBootstrapped failed:', err);
        return false;
    }
}

async function loadPanelData(): Promise<void> {
    panelBusy.value = true;
    try {
        const driver = await getDbReady();
        const [outboxRows, quarantineRows, drifts, maxRows] = await Promise.all([
            driver.query<OutboxRow>(
                'SELECT o."seq", o."local_id", o."status", o."pushed_once", o."op", o."payload", ' +
                'o."last_error", o."retry_count", o."server_id", o."req_time_sec", ' +
                'CASE WHEN t."transaction_id" IS NULL AND o."status" IN (\'pending\', \'pushed\', \'failed\') ' +
                'THEN 1 ELSE 0 END AS "is_cloud_restored" ' +
                'FROM "outbox" o LEFT JOIN "transaction" t ' +
                'ON CAST(t."transaction_id" AS TEXT) = o."local_id" ' +
                'WHERE (o."last_error" IS NULL OR o."last_error" != \'epoch_reset_quarantine\') ' +
                'ORDER BY o."seq" DESC LIMIT 200'
            ).catch(() => [] as OutboxRow[]),
            driver.query<QuarantineRow>(
                'SELECT "seq", "local_id", "status", "last_error", "payload" FROM "outbox" ' +
                'WHERE "last_error" = \'epoch_reset_quarantine\' ORDER BY "seq" DESC LIMIT 200'
            ).catch(() => [] as QuarantineRow[]),
            computeBalanceDrift(driver).catch(() => [] as DriftItem[]),
            driver.query<MaxTimeRow>(
                'SELECT MAX("time") AS "max_time" FROM "transaction" WHERE "type" = 1 AND "deleted" = 0'
            ).catch(() => [] as MaxTimeRow[])
        ]);

        outboxItems.value = outboxRows.map(row => ({
            seq: Number(row.seq),
            localId: String(row.local_id ?? ''),
            status: String(row.status ?? ''),
            pushedOnce: Number(row.pushed_once ?? 0),
            op: String(row.op ?? ''),
            payload: row.payload,
            last_error: row.last_error,
            retry_count: Number(row.retry_count ?? 0),
            serverId: row.server_id,
            isCloudRestored: Number(row.is_cloud_restored ?? 0) === 1
        }));
        quarantineItems.value = quarantineRows.map(row => ({
            seq: Number(row.seq),
            localId: String(row.local_id ?? ''),
            status: row.status ?? undefined,
            last_error: row.last_error,
            payload: row.payload
        }));
        driftList.value = drifts;

        const rawMax = Number(maxRows[0]?.max_time ?? 0);
        const modifySec = rawMax >= 1e11 ? Math.floor(rawMax / 1000) : Math.floor(rawMax);
        if (modifySec > 0) {
            const map: Record<number, number> = {};
            for (const row of outboxRows) {
                const seq = Number(row.seq);
                const reqSec = Number(row.req_time_sec ?? 0) || Math.floor(Date.now() / 1000);
                map[seq] = computeSuggestedRetryTime([modifySec], reqSec);
            }
            suggestedTimeSec.value = map;
        } else {
            suggestedTimeSec.value = undefined;
        }
    } catch (err) {
        console.warn('[OfflineRootOverlay] load panel data failed:', err);
    } finally {
        panelBusy.value = false;
    }
}

async function handlePanelRefresh(): Promise<void> {
    bootstrapped.value = await safeIsBootstrapped();
    if (bootstrapped.value) {
        await loadPanelData();
    }
}

function openPanel(): void {
    panelOpen.value = true;
    void loadPanelData();
}

onMounted(() => {
    unsubscribe = subscribeStatus((next) => {
        snapshot.value = next;
    });

    if (props.initialReady === undefined) {
        void (async () => {
            try {
                await initOfflineRuntime();
            } catch (err) {
                console.warn('[OfflineRootOverlay] initOfflineRuntime failed:', err);
            }
            bootstrapped.value = props.initialBootstrapped ?? await safeIsBootstrapped();
            ready.value = true;
            if (bootstrapped.value) {
                await loadPanelData();
            }
        })();
    } else if (props.initialBootstrapped === undefined) {
        void (async () => {
            bootstrapped.value = await safeIsBootstrapped();
            if (bootstrapped.value) {
                await loadPanelData();
            }
        })();
    } else if (bootstrapped.value) {
        void loadPanelData();
    }
});

onUnmounted(() => {
    if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
    }
});
</script>

<template>
  <Teleport to="body">
    <div v-if="offlineMode && ready" class="ebk-offline-root">
      <OnboardingPanel v-if="!bootstrapped" />

      <template v-else>
        <button
          type="button"
          class="ebk-sync-fab"
          :style="{
            position: 'fixed',
            bottom: '76px',
            right: '12px',
            zIndex: 9998
          }"
          :class="{ 'ebk-sync-fab-alert': alertCount > 0 }"
          aria-label="本地账本同步状态"
          @click="openPanel"
        >
          <span
            v-if="alertCount > 0"
            class="ebk-sync-fab-dot"
            aria-hidden="true"
          />
          <span class="ebk-sync-fab-label">{{ fabText }}</span>
        </button>

        <SyncStatusPanel
          v-if="panelOpen"
          v-bind="panelProps"
          @close="panelOpen = false"
          @refresh="handlePanelRefresh"
        />
      </template>
    </div>
  </Teleport>
</template>

<style scoped>
.ebk-sync-fab {
  display: inline-flex;
  width: auto;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 6px 12px;
  border-radius: 18px;
  border: 1px solid rgba(120, 128, 140, 0.35);
  background: rgba(247, 248, 250, 0.96);
  color: #333;
  box-shadow: 0 3px 12px rgba(0, 0, 0, 0.18);
  font-size: 12px;
  line-height: 1.2;
  cursor: pointer;
}
.ebk-sync-fab-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #e65100;
  flex-shrink: 0;
}
.ebk-sync-fab-label { white-space: nowrap; }
@media (prefers-color-scheme: dark) {
  .ebk-sync-fab { background: rgba(32, 35, 42, 0.96); color: #ececec; }
}
</style>
