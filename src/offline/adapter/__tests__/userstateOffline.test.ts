import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
    saveOfflineLocalSession,
    hasOfflineLocalSession,
    getOfflineLocalSession,
    isUserLogined,
    isUserUnlocked,
    getCurrentUserInfo,
    getCurrentToken,
    updateCurrentUserInfo,
    clearCurrentTokenAndUserInfo
} from '@/lib/userstate.ts';
import type { UserBasicInfo } from '@/models/user.ts';

vi.mock('@/lib/cache.ts', () => ({
    clearAllUserCaches: vi.fn(() => Promise.resolve())
}));

class MemoryStorage implements Storage {
    private store = new Map<string, string>();

    get length(): number {
        return this.store.size;
    }

    clear(): void {
        this.store.clear();
    }

    getItem(key: string): string | null {
        return this.store.has(key) ? this.store.get(key)! : null;
    }

    key(index: number): string | null {
        return Array.from(this.store.keys())[index] ?? null;
    }

    removeItem(key: string): void {
        this.store.delete(key);
    }

    setItem(key: string, value: string): void {
        this.store.set(key, String(value));
    }
}

describe('userstate offline adaptation', () => {
    let local: MemoryStorage;
    let session: MemoryStorage;
    let reloadSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        local = new MemoryStorage();
        session = new MemoryStorage();
        reloadSpy = vi.fn();

        vi.stubGlobal('localStorage', local);
        vi.stubGlobal('sessionStorage', session);
        vi.stubGlobal('window', {
            location: { reload: reloadSpy },
            caches: undefined
        });
    });

    afterEach(() => {
        delete (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'];
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('keeps original behavior unchanged when __EBK_OFFLINE__ is false', () => {
        (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = false;

        expect(isUserLogined()).toBe(false);
        expect(isUserUnlocked()).toBe(false);
        expect(getCurrentToken()).toBeNull();
        expect(getCurrentUserInfo()).toBeNull();
        expect(hasOfflineLocalSession()).toBe(false);

        local.setItem('ebk_user_token', 'server-token-123');
        expect(getCurrentToken()).toBe('server-token-123');
        expect(isUserLogined()).toBe(true);
        expect(isUserUnlocked()).toBe(true);

        const user = { username: 'alice', email: 'alice@example.com' } as UserBasicInfo;
        updateCurrentUserInfo(user);
        expect(getCurrentUserInfo()?.username).toBe('alice');

        // Offline session presence must NOT affect non-offline mode.
        saveOfflineLocalSession({ deviceId: 'offline-dev' });
        expect(isUserLogined()).toBe(true);
        expect(getCurrentToken()).toBe('server-token-123');

        clearCurrentTokenAndUserInfo(true);
        expect(isUserLogined()).toBe(false);
        expect(getCurrentToken()).toBeNull();
        expect(getCurrentUserInfo()).toBeNull();
        // Non-offline clear keeps original semantics and leaves offline session key untouched.
        expect(local.getItem('ebk_offline_local_session')).not.toBeNull();
        expect(hasOfflineLocalSession()).toBe(true);
    });

    it('tracks offline local session lifecycle without returning a token', () => {
        (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = true;

        expect(isUserLogined()).toBe(false);
        expect(isUserUnlocked()).toBe(false);
        expect(hasOfflineLocalSession()).toBe(false);
        expect(getOfflineLocalSession()).toBeNull();
        expect(getCurrentUserInfo()).toBeNull();
        expect(getCurrentToken()).toBeNull();

        // Even if a server token is lingering in localStorage, offline getCurrentToken stays null.
        local.setItem('ebk_user_token', 'lingering-server-token');
        expect(getCurrentToken()).toBeNull();

        saveOfflineLocalSession({ deviceId: 'dev-1', userInfo: { username: 'me' } });

        expect(isUserLogined()).toBe(true);
        expect(isUserUnlocked()).toBe(true);
        expect(hasOfflineLocalSession()).toBe(true);
        expect(getCurrentToken()).toBeNull();

        const stored = getOfflineLocalSession();
        expect(stored?.deviceId).toBe('dev-1');
        expect(stored?.userInfo?.['username']).toBe('me');
        expect(typeof stored?.createdAt).toBe('number');
        expect(getCurrentUserInfo()?.username).toBe('me');

        // Server token and userInfo keys are not clobbered by offline clear.
        sessionStorage.setItem('ebk_user_session_token', 'cached-session-token');
        clearCurrentTokenAndUserInfo(false);
        expect(sessionStorage.getItem('ebk_user_session_token')).toBeNull();
        expect(isUserLogined()).toBe(false);
        expect(isUserUnlocked()).toBe(false);
        expect(hasOfflineLocalSession()).toBe(false);
        expect(reloadSpy).not.toHaveBeenCalled();
        expect(local.getItem('ebk_user_token')).toBe('lingering-server-token');
    });

    it('returns null userInfo in offline mode when session has no userInfo', () => {
        (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = true;
        saveOfflineLocalSession({ deviceId: 'dev-only' });
        expect(isUserLogined()).toBe(true);
        expect(getOfflineLocalSession()?.userInfo).toBeUndefined();
        expect(getCurrentUserInfo()).toBeNull();
        expect(getCurrentToken()).toBeNull();
    });

    it('handles corrupted JSON and invalid shapes without throwing', () => {
        (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = true;
        for (const bad of ['{broken', 'null', '123', '"str"', '{}', '{"deviceId":42}']) {
            local.setItem('ebk_offline_local_session', bad);
            expect(hasOfflineLocalSession()).toBe(false);
            expect(getOfflineLocalSession()).toBeNull();
            expect(isUserLogined()).toBe(false);
            expect(isUserUnlocked()).toBe(false);
            expect(getCurrentUserInfo()).toBeNull();
        }
    });

    it('handles throwing localStorage (privacy mode / unavailable) without throwing', () => {
        (globalThis as Record<string, unknown>)['__EBK_OFFLINE__'] = true;
        const throwingStorage = {
            getItem: () => { throw new Error('denied'); },
            setItem: () => { throw new Error('denied'); },
            removeItem: () => { throw new Error('denied'); }
        };
        vi.stubGlobal('localStorage', throwingStorage);
        vi.stubGlobal('sessionStorage', throwingStorage);

        expect(() => saveOfflineLocalSession({ deviceId: 'dev-x' })).not.toThrow();
        expect(hasOfflineLocalSession()).toBe(false);
        expect(getOfflineLocalSession()).toBeNull();
        expect(isUserLogined()).toBe(false);
        expect(isUserUnlocked()).toBe(false);
        expect(getCurrentUserInfo()).toBeNull();
        expect(getCurrentToken()).toBeNull();
        expect(() => clearCurrentTokenAndUserInfo(false)).not.toThrow();
        expect(reloadSpy).not.toHaveBeenCalled();
    });
});

