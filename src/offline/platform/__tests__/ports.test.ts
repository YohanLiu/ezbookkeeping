import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import { createMemoryPlatform } from '../memory.ts';
import type { HttpTransport, Platform } from '../ports.ts';

/** Compile-time check that `createMemoryPlatform` satisfies the `Platform` aggregate port. */
function assertPlatformShape(platform: Platform): void {
    expect(platform.keyValueStore).toBeDefined();
    expect(platform.secureStore).toBeDefined();
    expect(platform.fileStore).toBeDefined();
    expect(platform.networkMonitor).toBeDefined();
    expect(typeof platform.httpTransport).toBe('function');
    expect(typeof platform.createSqliteDriver).toBe('function');
}

/** Builds a deterministic binary payload containing 0x00, 0xff and high-byte values. */
function makeBinaryFixture(length = 70_003): Uint8Array {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
        if (i % 7 === 0) {
            bytes[i] = 0x00;
        } else if (i % 7 === 3) {
            bytes[i] = 0xff;
        } else {
            bytes[i] = (i * 31 + 17) & 0xff;
        }
    }
    return bytes;
}

function collectTopLevelSourceFiles(dir: string): string[] {
    if (!existsSync(dir)) {
        return [];
    }
    return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => (
            entry.isFile() &&
            entry.name.endsWith('.ts') &&
            !entry.name.endsWith('.d.ts') &&
            !entry.name.endsWith('.test.ts')
        ))
        .map((entry) => join(dir, entry.name))
        .sort();
}

describe('createMemoryPlatform ports', () => {
    it('exposes all required camelCase Platform fields with default online=true', async () => {
        const platform = createMemoryPlatform();
        assertPlatformShape(platform);
        for (const field of [
            'keyValueStore',
            'secureStore',
            'fileStore',
            'networkMonitor',
            'httpTransport',
            'createSqliteDriver'
        ]) {
            expect(Object.prototype.hasOwnProperty.call(platform, field)).toBe(true);
        }
        expect(await platform.networkMonitor.isOnlineHint()).toBe(true);
    });

    describe('KeyValueStore and SecureStore', () => {
        it('supports get/set/overwrite/remove with null for missing keys', async () => {
            const { keyValueStore } = createMemoryPlatform();
            expect(await keyValueStore.getItem('missing')).toBeNull();

            const value = 'eyJzdWIiOiJ1c2VyIn0=';
            await keyValueStore.setItem('token', value);
            expect(await keyValueStore.getItem('token')).toBe(value);

            const updated = '更新后的值\n第二行\u0000🎉';
            await keyValueStore.setItem('token', updated);
            expect(await keyValueStore.getItem('token')).toBe(updated);

            await keyValueStore.removeItem('token');
            expect(await keyValueStore.getItem('token')).toBeNull();
            await expect(keyValueStore.removeItem('token')).resolves.toBeUndefined();
        });

        it('supports getSecret/setSecret/removeSecret independently of KeyValueStore', async () => {
            const { keyValueStore, secureStore } = createMemoryPlatform();

            expect(await secureStore.getSecret('ak')).toBeNull();
            await secureStore.setSecret('ak', 'example-access-key');
            await secureStore.setSecret('sk', 'example-secret-key');
            expect(await secureStore.getSecret('ak')).toBe('example-access-key');
            expect(await secureStore.getSecret('sk')).toBe('example-secret-key');

            await secureStore.setSecret('ak', 'rotated-key');
            expect(await secureStore.getSecret('ak')).toBe('rotated-key');
            await secureStore.removeSecret('ak');
            expect(await secureStore.getSecret('ak')).toBeNull();
            await expect(secureStore.removeSecret('missing')).resolves.toBeUndefined();

            // Same key in both stores must never leak across Maps.
            await keyValueStore.setItem('shared', 'plain-value');
            await secureStore.setSecret('shared', 'secret-value');
            expect(await keyValueStore.getItem('shared')).toBe('plain-value');
            expect(await secureStore.getSecret('shared')).toBe('secret-value');

            await secureStore.removeSecret('shared');
            expect(await keyValueStore.getItem('shared')).toBe('plain-value');
            expect(await secureStore.getSecret('shared')).toBeNull();

            await secureStore.setSecret('shared', 'secret-2');
            await keyValueStore.removeItem('shared');
            expect(await keyValueStore.getItem('shared')).toBeNull();
            expect(await secureStore.getSecret('shared')).toBe('secret-2');
        });
    });

    describe('FileStore', () => {
        it('writes, reads, checks existence and deletes binary data containing 0x00 and 0xff', async () => {
            const { fileStore } = createMemoryPlatform();
            const relPath = 'offline_pictures/pic.png';

            expect(await fileStore.exists(relPath)).toBe(false);
            await expect(fileStore.readBinary(relPath)).rejects.toThrow(/not found/i);

            const original = makeBinaryFixture(131_071);
            await fileStore.writeBinary(relPath, original);
            expect(await fileStore.exists(relPath)).toBe(true);

            const readBack = await fileStore.readBinary(relPath);
            expect(readBack).toBeInstanceOf(Uint8Array);
            expect(readBack).toEqual(original);
            expect(readBack[0]).toBe(0x00);
            expect(readBack.some((b) => b === 0xff)).toBe(true);

            await fileStore.deleteFile(relPath);
            expect(await fileStore.exists(relPath)).toBe(false);
            await expect(fileStore.readBinary(relPath)).rejects.toThrow();

            // Idempotent delete on missing file resolves silently (even repeated).
            await expect(fileStore.deleteFile(relPath)).resolves.toBeUndefined();
            await expect(fileStore.deleteFile(relPath)).resolves.toBeUndefined();
        });

        it('copies bytes defensively on write, read and initialFiles seeding', async () => {
            const initialSeed = new Uint8Array([0x00, 0xff, 0x42]);
            const platform = createMemoryPlatform({
                initialFiles: { 'seed/initial.bin': initialSeed }
            });
            const { fileStore } = platform;

            // Mutating initialFiles input after factory call must not alter stored bytes.
            initialSeed[0] = 0x11;
            initialSeed[1] = 0x22;
            expect(await fileStore.readBinary('seed/initial.bin')).toEqual(new Uint8Array([0x00, 0xff, 0x42]));

            // Mutating write input must not alter stored bytes.
            const input = new Uint8Array([0x00, 0xff, 0x7f, 0x80]);
            const expected = new Uint8Array([0x00, 0xff, 0x7f, 0x80]);
            await fileStore.writeBinary('dir/file.bin', input);
            input.fill(0x55);
            expect(await fileStore.readBinary('dir/file.bin')).toEqual(expected);

            // Mutating read output must not alter stored bytes.
            const read1 = await fileStore.readBinary('dir/file.bin');
            const read2 = await fileStore.readBinary('dir/file.bin');
            expect(read1).not.toBe(read2);
            read1.fill(0x00);
            read1[1] = 0x12;
            expect(await fileStore.readBinary('dir/file.bin')).toEqual(expected);
        });

        it('handles subarray views, empty files, path normalization and overwrite', async () => {
            const { fileStore } = createMemoryPlatform();
            const backing = new Uint8Array([0xee, 0x00, 0xff, 0x7f, 0xee]);
            const view = backing.subarray(1, 4);
            await fileStore.writeBinary('nested/view.bin', view);
            expect(await fileStore.readBinary('nested/view.bin')).toEqual(new Uint8Array([0x00, 0xff, 0x7f]));

            await fileStore.writeBinary('nested/empty.bin', new Uint8Array(0));
            expect(await fileStore.exists('nested/empty.bin')).toBe(true);
            expect((await fileStore.readBinary('nested/empty.bin')).byteLength).toBe(0);

            await fileStore.writeBinary('nested/view.bin', new Uint8Array([0xff]));
            expect(await fileStore.readBinary('nested/view.bin')).toEqual(new Uint8Array([0xff]));

            // Backslashes, leading ./ and duplicate slashes normalize to the same relative path.
            await fileStore.writeBinary('./offline_pictures\\sub//pic.jpg', new Uint8Array([0x00, 0xff]));
            expect(await fileStore.exists('offline_pictures/sub/pic.jpg')).toBe(true);
            expect(await fileStore.readBinary('offline_pictures/sub/pic.jpg')).toEqual(new Uint8Array([0x00, 0xff]));

            await fileStore.deleteFile('./offline_pictures\\sub/pic.jpg');
            expect(await fileStore.exists('offline_pictures/sub/pic.jpg')).toBe(false);
            // Sibling paths are unaffected.
            expect(await fileStore.exists('nested/view.bin')).toBe(true);
        });

        it('returns deterministic memory://files/<relPath> WebView URIs', () => {
            const { fileStore } = createMemoryPlatform();
            expect(fileStore.toWebviewUri('offline_pictures/abc-123.jpg')).toBe(
                'memory://files/offline_pictures/abc-123.jpg'
            );
            expect(fileStore.toWebviewUri('./offline_pictures\\abc-123.jpg')).toBe(
                'memory://files/offline_pictures/abc-123.jpg'
            );
        });
    });

    describe('NetworkMonitor', () => {
        it('respects initial isOnline option and notifies listeners on setOnline changes', async () => {
            const offlinePlatform = createMemoryPlatform({ isOnline: false });
            expect(await offlinePlatform.networkMonitor.isOnlineHint()).toBe(false);

            const events: boolean[] = [];
            const listenerA = vi.fn((online: boolean) => events.push(online));
            const listenerB = vi.fn((online: boolean) => events.push(online));

            const offA = offlinePlatform.networkMonitor.onChange(listenerA);
            offlinePlatform.networkMonitor.onChange(listenerB);
            expect(offlinePlatform.networkListenerCount()).toBe(2);

            offlinePlatform.setOnline(true);
            expect(await offlinePlatform.networkMonitor.isOnlineHint()).toBe(true);
            expect(listenerA).toHaveBeenCalledTimes(1);
            expect(listenerA).toHaveBeenCalledWith(true);
            expect(listenerB).toHaveBeenCalledTimes(1);

            // Same-value update is a no-op (mirrors native networkStatusChange semantics).
            offlinePlatform.setOnline(true);
            expect(listenerA).toHaveBeenCalledTimes(1);

            offlinePlatform.setOnline(false);
            expect(await offlinePlatform.networkMonitor.isOnlineHint()).toBe(false);
            expect(events).toEqual([true, true, false, false]);

            offA();
            offA(); // Idempotent unsubscribe.
            expect(offlinePlatform.networkListenerCount()).toBe(1);

            offlinePlatform.setOnline(true);
            expect(listenerA).toHaveBeenCalledTimes(2); // Still 2: no further calls after offA().
            expect(listenerB).toHaveBeenCalledTimes(3);
            expect(events).toEqual([true, true, false, false, true]);
        });

        it('allows a listener to unsubscribe during notification without skipping later listeners', async () => {
            const platform = createMemoryPlatform();
            const calls: string[] = [];
            let offSelf = (): void => undefined;
            offSelf = platform.networkMonitor.onChange(() => {
                calls.push('self');
                offSelf();
            });
            platform.networkMonitor.onChange(() => {
                calls.push('other');
            });

            platform.setOnline(false);
            platform.setOnline(true);
            expect(calls).toEqual(['self', 'other', 'other']);
        });
    });

    describe('HttpTransport', () => {
        it('uses an injected HttpTransport by reference and forwards url/init', async () => {
            const response = new Response('{"ok":true}', {
                status: 200,
                headers: { 'content-type': 'application/json' }
            });
            const customTransport = vi.fn<HttpTransport>(() => Promise.resolve(response));
            const platform = createMemoryPlatform({ httpTransport: customTransport });
            expect(platform.httpTransport).toBe(customTransport);

            const init: RequestInit = { method: 'POST', body: 'payload' };
            const result = await platform.httpTransport('http://127.0.0.1:18081/sync', init);
            expect(result).toBe(response);
            expect(customTransport).toHaveBeenCalledTimes(1);
            expect(customTransport).toHaveBeenCalledWith('http://127.0.0.1:18081/sync', init);
        });

        it('defaults httpTransport to global fetch resolved lazily (and global fetch is assignable)', async () => {
            // Global `fetch` is directly assignable to HttpTransport without casts.
            const directFetch: HttpTransport = globalThis.fetch;
            expect(typeof directFetch).toBe('function');

            // Construct BEFORE installing the spy to prove globalThis.fetch is looked up at call time.
            const platform = createMemoryPlatform();
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('lazy-ok', { status: 200 }));
            try {
                const res = await platform.httpTransport('http://127.0.0.1:18081/ping', { method: 'GET' });
                expect(await res.text()).toBe('lazy-ok');
                expect(fetchSpy).toHaveBeenCalledTimes(1);
                expect(fetchSpy).toHaveBeenCalledWith('http://127.0.0.1:18081/ping', { method: 'GET' });
            } finally {
                fetchSpy.mockRestore();
            }
        });
    });

    describe('createSqliteDriver injection', () => {
        it('rejects with a clear error when no sqlite factory is configured', async () => {
            const platform = createMemoryPlatform();
            await expect(platform.createSqliteDriver('ebk_offline')).rejects.toThrow(
                /sqlite factory not configured on memory platform/
            );
        });

        it('delegates to an injected sqlite factory (e.g. node:sqlite test driver) with dbName', async () => {
            const dbNames: string[] = [];
            const platform = createMemoryPlatform({
                createSqliteDriver: async (dbName: string) => {
                    dbNames.push(dbName);
                    return createTestDriverWithSchema();
                }
            });

            const driver = await platform.createSqliteDriver('custom_test_db');
            try {
                expect(dbNames).toEqual(['custom_test_db']);
                const rows = await driver.query<{ user_version?: number }>('PRAGMA user_version');
                expect(Number(rows[0]?.user_version)).toBe(1);
                await driver.withTransaction(async (tx) => {
                    await tx.run('CREATE TABLE IF NOT EXISTS _probe (id TEXT PRIMARY KEY)');
                    await tx.run('INSERT INTO _probe (id) VALUES (?)', ['9007199254740993']);
                });
                const inserted = await driver.query<{ id: string }>('SELECT id FROM _probe');
                expect(inserted[0]?.id).toBe('9007199254740993');
            } finally {
                await driver.close?.();
            }
        });
    });
});

describe('static architecture guardrails (A04 acceptance)', () => {
    it('db, repo and outbox top-level source files never import @capacitor packages', () => {
        const dirs = [
            fileURLToPath(new URL('../../db', import.meta.url)),
            fileURLToPath(new URL('../../repo', import.meta.url)),
            fileURLToPath(new URL('../../outbox', import.meta.url)),
            fileURLToPath(new URL('../../export', import.meta.url))
        ];

        let checkedCount = 0;
        for (const dir of dirs) {
            // Skip gracefully only if a concurrently-developed directory has not been created yet.
            if (!existsSync(dir)) {
                continue;
            }
            const files = collectTopLevelSourceFiles(dir);
            for (const file of files) {
                const source = readFileSync(file, 'utf8');
                expect(source.includes("from '@capacitor"), `${file}: from '@capacitor`).toBe(false);
                expect(source.includes("from \"@capacitor"), `${file}: from "@capacitor`).toBe(false);
                expect(source.includes("import('@capacitor"), `${file}: import('@capacitor`).toBe(false);
                expect(source.includes('import("@capacitor'), `${file}: import("@capacitor`).toBe(false);
                checkedCount += 1;
            }
        }

        // `db` and `repo` already contain production modules; guard against a vacuous pass.
        expect(checkedCount).toBeGreaterThan(0);
        expect(collectTopLevelSourceFiles(fileURLToPath(new URL('../../db', import.meta.url))).length).toBeGreaterThan(0);
        expect(collectTopLevelSourceFiles(fileURLToPath(new URL('../../export', import.meta.url))).length).toBeGreaterThan(0);
    });

    it('ports.ts and memory.ts have no @capacitor imports or references', () => {
        const portFiles = [
            fileURLToPath(new URL('../ports.ts', import.meta.url)),
            fileURLToPath(new URL('../memory.ts', import.meta.url))
        ];
        for (const file of portFiles) {
            const source = readFileSync(file, 'utf8');
            expect(source).not.toContain('@capacitor');
            expect(source).not.toContain("from '@capacitor");
            expect(source).not.toContain("import('@capacitor");
        }
    });
});
