<script lang="ts">
import type { OfflineDeviceConfigWithSecrets } from '../sync/configStore.ts';
import { parseOfflineConfigJSON } from '../sync/configStore.ts';

export interface OnboardingWriteSessionInfo {
    deviceId: string;
    userInfo?: Record<string, unknown>;
}

export interface OnboardingImportDeps {
    importConfig: (cfg: OfflineDeviceConfigWithSecrets) => Promise<void> | void;
    writeSession: (info: OnboardingWriteSessionInfo) => Promise<void> | void;
    reload: () => void;
    onProgress?: (stage: string) => void;
}

export type OnboardingImportResult = { ok: true } | { ok: false; error: string };

export type ParseOnboardingResult =
    | { ok: true; cfg: OfflineDeviceConfigWithSecrets }
    | { ok: false; error: string };

function toErrorMessage(err: unknown): string {
    if (err instanceof Error && err.message) {
        return err.message;
    }
    const text = String(err ?? '').trim();
    return text !== '' ? text : '导入失败，请检查配置后重试';
}

/** Pure validation wrapper around U01 `parseOfflineConfigJSON` (never throws, never persists). */
export function parseOnboardingInput(text: string): ParseOnboardingResult {
    try {
        return { ok: true, cfg: parseOfflineConfigJSON(text) };
    } catch (err) {
        return { ok: false, error: toErrorMessage(err) };
    }
}

/**
 * Pure orchestration: parse -> importConfig -> writeSession -> reload (exactly once).
 * Any failure before `reload` returns `{ ok: false, error }` without calling subsequent steps
 * or clearing user input. Never throws.
 */
export async function runOnboardingImport(
    inputText: string,
    deps: OnboardingImportDeps
): Promise<OnboardingImportResult> {
    const parsed = parseOnboardingInput(inputText);
    if (!parsed.ok) {
        return { ok: false, error: parsed.error };
    }
    const cfg = parsed.cfg;

    try {
        deps.onProgress?.('配置校验通过，正在连接云端桶并导入初始账本快照…');
        await deps.importConfig(cfg);
    } catch (err) {
        return { ok: false, error: toErrorMessage(err) };
    }

    try {
        deps.onProgress?.('本地账本建库完成，正在写入离线登录会话…');
        await deps.writeSession({ deviceId: cfg.deviceId });
    } catch (err) {
        return { ok: false, error: toErrorMessage(err) };
    }

    deps.onProgress?.('初始化完成，正在重新加载进入本地账本…');
    deps.reload();
    return { ok: true };
}

interface MediaTrackLike {
    stop?: () => void;
}

interface MediaStreamLike {
    getTracks?: () => MediaTrackLike[] | null;
}

/** Stops every track of a camera MediaStream; safe on null/partial mocks and never throws. */
export function stopStreamTracks(stream: unknown): void {
    if (stream === null || typeof stream !== 'object') {
        return;
    }
    const getTracks = (stream as MediaStreamLike).getTracks;
    if (typeof getTracks !== 'function') {
        return;
    }
    let tracks: MediaTrackLike[] | null = null;
    try {
        tracks = getTracks.call(stream);
    } catch {
        return;
    }
    if (!Array.isArray(tracks)) {
        return;
    }
    for (const track of tracks) {
        try {
            track?.stop?.();
        } catch {
            // ignore individual track stop failures
        }
    }
}

interface BarcodeDetectorInstance {
    detect(source: unknown): Promise<Array<{ rawValue?: string }>>;
}

type BarcodeDetectorConstructor = new (options?: { formats?: string[] }) => BarcodeDetectorInstance;

function getBarcodeDetectorCtor(target: unknown): BarcodeDetectorConstructor | null {
    if (!target || typeof target !== 'object') {
        return null;
    }
    const ctor = (target as { BarcodeDetector?: unknown }).BarcodeDetector;
    return typeof ctor === 'function' ? (ctor as BarcodeDetectorConstructor) : null;
}

/** True only when both BarcodeDetector and camera getUserMedia exist in the environment. */
export function isQrScannerSupported(target: unknown = globalThis): boolean {
    if (!getBarcodeDetectorCtor(target)) {
        return false;
    }
    if (!target || typeof target !== 'object') {
        return false;
    }
    const nav = (target as { navigator?: { mediaDevices?: { getUserMedia?: unknown } } }).navigator;
    return typeof nav?.mediaDevices?.getUserMedia === 'function';
}
</script>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, onUnmounted, ref } from 'vue';

interface Props {
    importDeps?: Partial<OnboardingImportDeps>;
}

const props = withDefaults(defineProps<Props>(), {
    importDeps: undefined
});

const inputText = ref<string>('');
const importing = ref<boolean>(false);
const progressText = ref<string>('');
const errorMessage = ref<string>('');
const qrSupported = ref<boolean>(isQrScannerSupported());
const scanning = ref<boolean>(false);
const videoEl = ref<HTMLVideoElement | null>(null);

let activeStream: MediaStream | null = null;
let scanTimer: ReturnType<typeof setInterval> | null = null;
let detector: BarcodeDetectorInstance | null = null;
let detecting = false;

async function defaultImportConfig(cfg: OfflineDeviceConfigWithSecrets): Promise<void> {
    const { importDeviceConfigAndBootstrap } = await import('../runtime.ts');
    await importDeviceConfigAndBootstrap(cfg);
}

async function defaultWriteSession(info: OnboardingWriteSessionInfo): Promise<void> {
    let userInfo: Record<string, unknown> = {};
    try {
        const [{ getDbReady }, { getProfileVO }] = await Promise.all([
            import('../db/database.ts'),
            import('../repo/profileVo.ts')
        ]);
        const driver = await getDbReady();
        const profile = await getProfileVO(driver);
        userInfo = { ...(profile as unknown as Record<string, unknown>) };
    } catch {
        // Profile mirror lookup must never block local session creation after bootstrap succeeded.
    }
    const { saveOfflineLocalSession } = await import('@/lib/userstate.ts');
    saveOfflineLocalSession({ deviceId: info.deviceId, userInfo });
}

function defaultReload(): void {
    window.location.reload();
}

function stopScan(): void {
    if (scanTimer !== null) {
        clearInterval(scanTimer);
        scanTimer = null;
    }
    stopStreamTracks(activeStream);
    activeStream = null;
    if (videoEl.value) {
        videoEl.value.srcObject = null;
    }
    scanning.value = false;
}

async function submitImport(): Promise<void> {
    if (importing.value) {
        return;
    }
    importing.value = true;
    errorMessage.value = '';
    progressText.value = '正在解析配置…';

    const result = await runOnboardingImport(inputText.value, {
        importConfig: props.importDeps?.importConfig ?? defaultImportConfig,
        writeSession: props.importDeps?.writeSession ?? defaultWriteSession,
        reload: props.importDeps?.reload ?? defaultReload,
        onProgress: (stage: string) => {
            progressText.value = stage;
        }
    });

    if (!result.ok) {
        errorMessage.value = result.error;
        progressText.value = '';
        importing.value = false;
    }
    // On success the injected/default reload() runs once; keep `importing` true until page unloads.
}

async function onFileChange(event: Event): Promise<void> {
    const target = event.target as { files?: ArrayLike<File> | null; value?: string } | null;
    const file = target?.files?.[0];
    if (!file) {
        return;
    }
    try {
        const text = typeof file.text === 'function' ? await file.text() : await readFileViaReader(file);
        inputText.value = text;
        errorMessage.value = '';
        await submitImport();
    } catch {
        errorMessage.value = '读取配置文件失败，请重试或手动粘贴 JSON';
    } finally {
        if (target) {
            target.value = '';
        }
    }
}

function readFileViaReader(file: File): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(new Error('文件读取失败'));
        reader.readAsText(file);
    });
}

async function tickScan(): Promise<void> {
    if (!scanning.value || detecting || !detector || !videoEl.value) {
        return;
    }
    detecting = true;
    try {
        const codes = await detector.detect(videoEl.value);
        const found = Array.isArray(codes)
            ? codes.find(c => typeof c?.rawValue === 'string' && c.rawValue.trim() !== '')
            : undefined;
        const raw = found?.rawValue?.trim() ?? '';
        if (raw !== '') {
            stopScan();
            inputText.value = raw;
            await submitImport();
        }
    } catch {
        // Transient decode error on a frame: keep scanning until closed/unmounted or valid code.
    } finally {
        detecting = false;
    }
}

async function startScan(): Promise<void> {
    if (importing.value || scanning.value) {
        return;
    }
    const ctor = getBarcodeDetectorCtor(globalThis);
    if (!ctor || !isQrScannerSupported(globalThis)) {
        qrSupported.value = false;
        errorMessage.value = '当前环境不支持扫码，请使用方式 ①/② 粘贴或导入配置 JSON';
        return;
    }
    stopScan();
    errorMessage.value = '';
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        activeStream = stream;
        scanning.value = true;
        try {
            detector = new ctor({ formats: ['qr_code'] });
        } catch {
            detector = new ctor();
        }
        await nextTick();
        if (videoEl.value) {
            videoEl.value.srcObject = stream;
            await videoEl.value.play().catch(() => undefined);
        }
        scanTimer = setInterval(() => {
            void tickScan();
        }, 500);
    } catch (err) {
        stopScan();
        errorMessage.value = `无法打开摄像头：${toErrorMessage(err)}，请改用粘贴或文件导入`;
    }
}

onMounted(() => {
    qrSupported.value = isQrScannerSupported();
});

onBeforeUnmount(stopScan);
onUnmounted(stopScan);

defineExpose({ submitImport, stopScan, stopStreamTracks });
</script>

<template>
  <section class="ebk-onboarding" role="dialog" aria-modal="true" aria-label="本地账本 · 首次同步设置">
    <div class="ebk-onboarding-card">
      <h1 class="ebk-onboarding-title">本地账本 · 首次同步设置</h1>
      <p class="ebk-onboarding-desc">
        请从 Mac 同步端本地核查页（<code>http://127.0.0.1:&lt;本地端口&gt;/qr</code>）扫码，或粘贴/导入配置 JSON 文件。
      </p>

      <div class="ebk-method-block">
        <div class="ebk-method-label">方式 ① 粘贴配置 JSON</div>
        <textarea
          v-model="inputText"
          class="ebk-json-input"
          rows="8"
          placeholder='{"s3Endpoint":"...","s3Region":"...","bucket":"...","accessKey":"...","secretKey":"..."}'
          :disabled="importing"
          aria-label="配置 JSON"
        />
        <button
          type="button"
          class="ebk-import-btn ebk-import-btn-primary"
          :disabled="importing"
          @click="submitImport"
        >
          {{ importing ? '正在导入…' : '导入并建库' }}
        </button>
      </div>

      <div class="ebk-method-block">
        <div class="ebk-method-label">方式 ② 导入配置文件（读取后自动导入）</div>
        <input
          type="file"
          accept=".json,application/json"
          class="ebk-file-input"
          :disabled="importing"
          aria-label="导入配置文件"
          @change="onFileChange"
        >
      </div>

      <div class="ebk-method-block">
        <div class="ebk-method-label">方式 ③ 扫码导入</div>
        <template v-if="qrSupported">
          <button
            type="button"
            class="ebk-import-btn"
            :disabled="importing || scanning"
            @click="startScan"
          >
            {{ scanning ? '正在扫码…' : '摄像头扫码导入' }}
          </button>
          <video
            v-show="scanning"
            ref="videoEl"
            class="ebk-qr-video"
            playsinline
            muted
          />
          <button
            v-if="scanning"
            type="button"
            class="ebk-import-btn"
            @click="stopScan"
          >
            关闭摄像头
          </button>
        </template>
        <p v-else class="ebk-method-hint">
          当前浏览器不支持 BarcodeDetector 扫码或缺少摄像头能力，请使用上方方式 ①/② 粘贴或导入配置 JSON。
        </p>
      </div>

      <p v-if="progressText" class="ebk-progress-text" aria-live="polite">{{ progressText }}</p>
      <p v-if="errorMessage" class="ebk-error-text" role="alert">{{ errorMessage }}</p>
    </div>
  </section>
</template>

<style scoped>
.ebk-onboarding {
  position: fixed;
  inset: 0;
  z-index: 10000;
  background: #f4f6f9;
  color: #1f2328;
  overflow-y: auto;
  padding: 24px 16px 48px;
  box-sizing: border-box;
}
.ebk-onboarding-card {
  max-width: 560px;
  margin: 0 auto;
  background: #ffffff;
  border-radius: 14px;
  padding: 20px 18px 24px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.12);
  box-sizing: border-box;
}
.ebk-onboarding-title {
  margin: 0 0 10px;
  font-size: 20px;
  font-weight: 700;
}
.ebk-onboarding-desc {
  margin: 0 0 18px;
  font-size: 13px;
  line-height: 1.6;
  color: #4b5563;
  word-break: break-all;
}
.ebk-method-block { margin-bottom: 16px; }
.ebk-method-label { font-size: 13px; font-weight: 600; margin-bottom: 6px; }
.ebk-json-input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid rgba(120, 128, 140, 0.45);
  border-radius: 8px;
  padding: 8px 10px;
  font-family: monospace;
  font-size: 12px;
  resize: vertical;
  background: #fff;
  color: #1f2328;
}
.ebk-file-input { width: 100%; font-size: 13px; }
.ebk-import-btn {
  min-height: 42px;
  padding: 8px 14px;
  margin: 8px 8px 0 0;
  border-radius: 8px;
  border: 1px solid rgba(120, 128, 140, 0.4);
  background: #ffffff;
  color: #1f2328;
  font-size: 14px;
  cursor: pointer;
}
.ebk-import-btn:disabled { opacity: 0.6; cursor: default; }
.ebk-import-btn-primary {
  display: block;
  width: 100%;
  margin-top: 10px;
  background: #2f6fed;
  border-color: #2f6fed;
  color: #ffffff;
  font-weight: 600;
}
.ebk-method-hint { margin: 4px 0 0; font-size: 12px; color: #6b7280; line-height: 1.5; }
.ebk-qr-video {
  display: block;
  width: 100%;
  max-height: 240px;
  margin-top: 8px;
  border-radius: 8px;
  background: #000;
  object-fit: cover;
}
.ebk-progress-text { margin: 10px 0 0; font-size: 13px; color: #2f6fed; }
.ebk-error-text { margin: 10px 0 0; font-size: 13px; color: #c62828; line-height: 1.5; }

@media (prefers-color-scheme: dark) {
  .ebk-onboarding { background: #111317; color: #ececec; }
  .ebk-onboarding-card { background: #1c1f26; }
  .ebk-onboarding-desc, .ebk-method-hint { color: #b0b6c3; }
  .ebk-json-input { background: #121419; color: #ececec; }
  .ebk-import-btn { background: #252932; color: #ececec; }
  .ebk-import-btn-primary { background: #2f6fed; color: #ffffff; }
}
</style>
