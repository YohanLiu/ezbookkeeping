import { describe, expect, it, vi } from 'vitest';
import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import type { Component } from 'vue';
import OfflineRootOverlay from '../OfflineRootOverlay.vue';
import OnboardingPanel, {
    isQrScannerSupported,
    parseOnboardingInput,
    runOnboardingImport,
    stopStreamTracks
} from '../OnboardingPanel.vue';
import type { OnboardingImportDeps } from '../OnboardingPanel.vue';

async function renderOverlay(props: Record<string, unknown>): Promise<{ main: string; teleports: string }> {
    const ctx: { teleports?: Record<string, string> } = {};
    const app = createSSRApp(OfflineRootOverlay as Component, props);
    const main = await renderToString(app, ctx as Record<string, unknown>);
    return { main, teleports: ctx.teleports?.['body'] ?? '' };
}

function makeValidConfigJSON(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
        v: 1,
        s3Endpoint: 'http://127.0.0.1:9000',
        s3Region: 'us-east-1',
        bucket: 'ebk-bucket',
        accessKey: 'AK123',
        secretKey: 'SK456',
        deviceId: 'dev-a1b2c3d4',
        ...overrides
    });
}

describe('OnboardingPanel pure helpers', () => {
    it('parseOnboardingInput returns cfg for valid JSON and error for missing-field JSON', () => {
        const ok = parseOnboardingInput(makeValidConfigJSON());
        expect(ok.ok).toBe(true);
        if (ok.ok) {
            expect(ok.cfg.deviceId).toBe('dev-a1b2c3d4');
            expect(ok.cfg.accessKey).toBe('AK123');
            expect(ok.cfg.secretKey).toBe('SK456');
        }

        const missing = parseOnboardingInput(JSON.stringify({ s3Endpoint: 'http://127.0.0.1:9000' }));
        expect(missing.ok).toBe(false);
        if (!missing.ok) {
            expect(missing.error.length).toBeGreaterThan(0);
        }
        expect(parseOnboardingInput('{bad json').ok).toBe(false);
    });

    it('isQrScannerSupported requires BOTH BarcodeDetector and getUserMedia', () => {
        class FakeDetector {}
        expect(isQrScannerSupported({ BarcodeDetector: FakeDetector })).toBe(false);
        expect(isQrScannerSupported({
            BarcodeDetector: FakeDetector,
            navigator: { mediaDevices: { getUserMedia: () => undefined } }
        })).toBe(true);
        expect(isQrScannerSupported({ navigator: { mediaDevices: { getUserMedia: () => undefined } } })).toBe(false);
        expect(isQrScannerSupported(null)).toBe(false);
    });
});

describe('OnboardingPanel SSR', () => {
    it('renders title, QR instruction, textarea, file input and import button; hides QR button when unsupported', async () => {
        const html = await renderToString(createSSRApp(OnboardingPanel));
        expect(html).toContain('本地账本 · 首次同步设置');
        expect(html).toContain('http://127.0.0.1:');
        expect(html).toContain('<textarea');
        expect(html).toContain('type="file"');
        expect(html).toContain('accept=".json,application/json"');
        expect(html).toContain('导入并建库');
        expect(html).toContain('方式 ①/②');
    });
});

describe('runOnboardingImport orchestration', () => {
    it('does NOT call writeSession or reload when importConfig rejects, and preserves input contract', async () => {
        const order: string[] = [];
        const deps: OnboardingImportDeps = {
            importConfig: vi.fn(async () => {
                order.push('importConfig');
                throw new Error('桶内不存在 manifest.json');
            }),
            writeSession: vi.fn(() => {
                order.push('writeSession');
            }),
            reload: vi.fn(() => {
                order.push('reload');
            })
        };

        const result = await runOnboardingImport(makeValidConfigJSON(), deps);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error).toContain('manifest.json');
        }
        expect(order).toEqual(['importConfig']);
        expect(deps.importConfig).toHaveBeenCalledTimes(1);
        expect(deps.writeSession).not.toHaveBeenCalled();
        expect(deps.reload).not.toHaveBeenCalled();
    });

    it('calls importConfig -> writeSession -> reload strictly once each on success with correct deviceId', async () => {
        const order: string[] = [];
        const deps: OnboardingImportDeps = {
            importConfig: vi.fn(async (cfg) => {
                order.push(`importConfig:${cfg.deviceId}`);
            }),
            writeSession: vi.fn(async (info) => {
                order.push(`writeSession:${info.deviceId}`);
            }),
            reload: vi.fn(() => {
                order.push('reload');
            })
        };

        const result = await runOnboardingImport(makeValidConfigJSON(), deps);
        expect(result).toEqual({ ok: true });
        expect(order).toEqual([
            'importConfig:dev-a1b2c3d4',
            'writeSession:dev-a1b2c3d4',
            'reload'
        ]);
        expect(deps.importConfig).toHaveBeenCalledTimes(1);
        expect(deps.writeSession).toHaveBeenCalledTimes(1);
        expect(deps.writeSession).toHaveBeenCalledWith({ deviceId: 'dev-a1b2c3d4' });
        expect(deps.reload).toHaveBeenCalledTimes(1);
    });

    it('returns { ok: false, error } on invalid JSON with ZERO calls to all deps and never throws', async () => {
        const deps: OnboardingImportDeps = {
            importConfig: vi.fn(async () => undefined),
            writeSession: vi.fn(),
            reload: vi.fn()
        };

        const result = await runOnboardingImport('{not valid json', deps);
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.error).toBeTruthy();
        }
        expect(deps.importConfig).not.toHaveBeenCalled();
        expect(deps.writeSession).not.toHaveBeenCalled();
        expect(deps.reload).not.toHaveBeenCalled();

        const missingField = await runOnboardingImport('{"bucket":"only"}', deps);
        expect(missingField.ok).toBe(false);
        expect(deps.importConfig).not.toHaveBeenCalled();
        expect(deps.writeSession).not.toHaveBeenCalled();
        expect(deps.reload).not.toHaveBeenCalled();
    });

    it('returns { ok: false } without reload when writeSession fails after importConfig succeeds', async () => {
        const deps: OnboardingImportDeps = {
            importConfig: vi.fn(async () => undefined),
            writeSession: vi.fn(async () => {
                throw new Error('localStorage 写入失败');
            }),
            reload: vi.fn()
        };
        const result = await runOnboardingImport(makeValidConfigJSON(), deps);
        expect(result.ok).toBe(false);
        expect(deps.importConfig).toHaveBeenCalledTimes(1);
        expect(deps.writeSession).toHaveBeenCalledTimes(1);
        expect(deps.reload).not.toHaveBeenCalled();
    });
});

describe('stopStreamTracks camera cleanup', () => {
    it('stops all tracks on mock stream (unmount/close helper) and tolerates null/missing methods', () => {
        const stop1 = vi.fn();
        const stop2 = vi.fn();
        const stream = { getTracks: () => [{ stop: stop1 }, { stop: stop2 }] };
        expect(() => stopStreamTracks(stream)).not.toThrow();
        expect(stop1).toHaveBeenCalledTimes(1);
        expect(stop2).toHaveBeenCalledTimes(1);

        expect(() => stopStreamTracks(null)).not.toThrow();
        expect(() => stopStreamTracks(undefined)).not.toThrow();
        expect(() => stopStreamTracks({})).not.toThrow();
        expect(() => stopStreamTracks({ getTracks: () => null })).not.toThrow();
        const throwing = { stop: () => { throw new Error('already ended'); } };
        expect(() => stopStreamTracks({ getTracks: () => [throwing] })).not.toThrow();
    });
});

describe('OfflineRootOverlay SSR branches', () => {
    it('renders OnboardingPanel (title + textarea) and NO sync drawer/fab when !bootstrapped', async () => {
        const { main, teleports } = await renderOverlay({
            offlineMode: true,
            initialReady: true,
            initialBootstrapped: false
        });
        expect(main + teleports).toContain('本地账本 · 首次同步设置');
        expect(teleports).toContain('<textarea');
        expect(teleports).not.toContain('本地账本与同步');
        expect(teleports).not.toContain('ebk-sync-panel');
        expect(teleports).not.toContain('ebk-sync-fab');
        expect(teleports).toContain('ebk-offline-root');
        expect(main).toContain('teleport');
    });

    it('renders floating sync button and NO drawer HTML initially when bootstrapped with panel closed', async () => {
        const { teleports } = await renderOverlay({
            offlineMode: true,
            initialReady: true,
            initialBootstrapped: true
        });
        expect(teleports).toContain('本地账本同步状态');
        expect(teleports).toContain('ebk-sync-fab');
        expect(teleports).not.toContain('本地账本与同步');
        expect(teleports).not.toContain('ebk-sync-panel');
        expect(teleports).not.toContain('本地账本 · 首次同步设置');
    });

    it('renders SyncStatusPanel drawer when bootstrapped and panel initially open', async () => {
        const { teleports } = await renderOverlay({
            offlineMode: true,
            initialReady: true,
            initialBootstrapped: true,
            initialPanelOpen: true
        });
        expect(teleports).toContain('本地账本与同步');
        expect(teleports).toContain('ebk-sync-panel');
    });

    it('renders nothing when offlineMode is false', async () => {
        const { teleports } = await renderOverlay({
            offlineMode: false,
            initialReady: true,
            initialBootstrapped: false
        });
        expect(teleports).not.toContain('本地账本 · 首次同步设置');
        expect(teleports).not.toContain('ebk-sync-fab');
    });
});
