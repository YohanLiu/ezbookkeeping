import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { resetLocalDatabaseForTests } from '../database.ts';
import { runDeviceDbProbe } from '../deviceProbe.ts';
import type { DeviceProbeReport } from '../deviceProbe.ts';
import type { SqliteDriver, SqliteTx, SqlValue } from '../driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../../../..');
const INSTALL_SCRIPT = join(REPO_ROOT, 'android-app/scripts/install-apk.sh');

const driversToClose: SqliteDriver[] = [];
const tempDirs: string[] = [];

function track<T extends SqliteDriver>(driver: T): T {
    driversToClose.push(driver);
    return driver;
}

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'ebk-b04-test-'));
    tempDirs.push(dir);
    return dir;
}

async function listUserTables(driver: SqliteDriver): Promise<string[]> {
    const rows = await driver.query<{ name: string }>(
        `SELECT name FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    );
    return rows.map((r) => r.name);
}

async function listProbeTables(driver: SqliteDriver): Promise<string[]> {
    const rows = await driver.query<{ name: string }>(
        `SELECT name FROM pragma_table_list WHERE name LIKE 'ebk_probe_%'`
    );
    return rows.map((r) => r.name);
}

function findCheck(report: DeviceProbeReport, name: string) {
    const check = report.checks.find((c) => c.name === name);
    expect(check, `missing check ${name} in ${JSON.stringify(report)}`).toBeDefined();
    return check!;
}

function wrapDriverForBlob(driver: SqliteDriver, transform: (val: unknown) => unknown): SqliteDriver {
    const wrapQuery = (target: SqliteTx): SqliteTx => ({
        run: target.run.bind(target),
        query: async <T>(sql: string, params?: SqlValue[]): Promise<T[]> => {
            const rows = await target.query<T>(sql, params);
            if (sql.includes('raw_blob FROM')) {
                return rows.map((row) => {
                    const record = { ...(row as Record<string, unknown>) };
                    if ('raw_blob' in record) {
                        record['raw_blob'] = transform(record['raw_blob']);
                    }
                    return record as T;
                });
            }
            return rows;
        }
    });

    return {
        run: driver.run.bind(driver),
        exec: driver.exec.bind(driver),
        query: wrapQuery(driver).query,
        withTransaction: <T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T> =>
            driver.withTransaction((tx) => fn(wrapQuery(tx)))
    };
}

interface StubRunResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

function runInstallScript(
    args: string[],
    envOverrides: Record<string, string>
): StubRunResult {
    const result = spawnSync('bash', [INSTALL_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
            ...process.env,
            ANDROID_SERIAL: '',
            ANDROID_DEVICE: '',
            ...envOverrides
        }
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function createFakeAdb(dir: string, devicesOutput: string, installOutput = 'Success'): { adbPath: string; logPath: string } {
    const adbPath = join(dir, 'fake-adb');
    const logPath = join(dir, 'adb-calls.log');
    const devicesB64 = Buffer.from(devicesOutput, 'utf8').toString('base64');
    const installB64 = Buffer.from(installOutput, 'utf8').toString('base64');
    const cleanStub = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${logPath}"
args=("$@")
# Strip optional leading "-s <serial>"
idx=0
if [[ "\${args[0]:-}" == "-s" ]]; then
    idx=2
fi
cmd="\${args[$idx]:-}"
case "$cmd" in
    devices)
        printf '%s' "${devicesB64}" | base64 -d
        ;;
    get-state)
        echo "device"
        ;;
    install)
        printf '%s' "${installB64}" | base64 -d
        ;;
    shell)
        sub="\${args[$((idx + 1))]:-}"
        if [[ "$sub" == "pm" ]]; then
            echo "package:/data/app/dev.yohan.ezbookkeeping/base.apk"
        elif [[ "$sub" == "monkey" ]]; then
            echo "Events injected: 1"
        fi
        ;;
esac
exit 0
`;
    writeFileSync(adbPath, cleanStub, 'utf8');
    chmodSync(adbPath, 0o755);
    return { adbPath, logPath };
}

afterEach(async () => {
    resetLocalDatabaseForTests();
    while (driversToClose.length > 0) {
        await driversToClose.pop()?.close?.();
    }
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe('runDeviceDbProbe', () => {
    it('passes all checks on node:sqlite without touching business tables or leaving probe tables behind', async () => {
        const driver = track(await createTestDriverWithSchema());
        const tablesBefore = await listUserTables(driver);

        const report = await runDeviceDbProbe(driver);

        expect(report.ok, report.summary).toBe(true);
        expect(report.checks.length).toBe(4);
        expect(report.checks.every((c) => c.passed)).toBe(true);
        expect(report.summary).toContain('全部通过');

        const int64Check = findCheck(report, 'int64-precision');
        for (const v of ['9007199254740993', '9223372036854775806', '-1', '-9007199254740993']) {
            expect(int64Check.detail).toContain(v);
        }
        expect(int64Check.detail).toContain('non-CAST');

        const blobCheck = findCheck(report, 'blob-utf8-roundtrip');
        expect(blobCheck.detail).toContain('BLOB UTF-8');

        const benchCheck = findCheck(report, 'benchmark-7000');
        expect(benchCheck.detail).toMatch(/insert7000Ms=\d+/);
        expect(benchCheck.detail).toMatch(/aggMs=\d+/);
        expect(benchCheck.detail).toContain('行数=7000');
        expect(benchCheck.durationMs ?? 99_999).toBeLessThan(10_000);

        expect(await listUserTables(driver)).toEqual(tablesBefore);
        expect(await listProbeTables(driver)).toEqual([]);
    });

    it('uses getDbReady() driver when called without arguments', async () => {
        const driver = track(await createTestDriverWithSchema());
        resetLocalDatabaseForTests(driver);

        const report = await runDeviceDbProbe();
        expect(report.ok, report.summary).toBe(true);
        expect(await listProbeTables(driver)).toEqual([]);
    });

    it('accepts base64 string and number[] BLOB return shapes from the bridge', async () => {
        for (const mode of ['base64', 'number-array'] as const) {
            const base = track(await createTestDriverWithSchema());
            const wrapped = wrapDriverForBlob(base, (val) => {
                const bytes = val instanceof Uint8Array ? val : new Uint8Array(0);
                if (mode === 'base64') {
                    return Buffer.from(bytes).toString('base64');
                }
                return Array.from(bytes);
            });
            const report = await runDeviceDbProbe(wrapped);
            expect(report.ok, `${mode}: ${report.summary}`).toBe(true);
            expect(findCheck(report, 'blob-utf8-roundtrip').detail).toContain('驱动返回类型');
            expect(await listProbeTables(base)).toEqual([]);
        }
    });

    it('fails BLOB check with diagnostic detail (not unhandled rejection) when plugin stringifies Uint8Array', async () => {
        const base = track(await createTestDriverWithSchema());
        const broken = wrapDriverForBlob(base, () => '[object Uint8Array]');

        const report = await runDeviceDbProbe(broken);

        expect(report.ok).toBe(false);
        const blobCheck = findCheck(report, 'blob-utf8-roundtrip');
        expect(blobCheck.passed).toBe(false);
        expect(blobCheck.detail).toContain('string');
        expect(blobCheck.detail).toContain('[object Uint8Array]');
        expect(blobCheck.detail).toContain('桥接层');
        // Other probes and cleanup still run.
        expect(findCheck(report, 'int64-precision').passed).toBe(true);
        expect(findCheck(report, 'benchmark-7000').passed).toBe(true);
        expect(findCheck(report, 'cleanup').passed).toBe(true);
        expect(await listProbeTables(base)).toEqual([]);
    });
});

describe('install-apk.sh', () => {
    const validApkName = 'app-release.apk';

    function makeValidApk(dir: string): string {
        const apkPath = join(dir, validApkName);
        writeFileSync(apkPath, 'fake-apk-binary-content');
        return apkPath;
    }

    it('passes bash -n, is executable, and contains no destructive data wipe commands', () => {
        const syntax = spawnSync('bash', ['-n', INSTALL_SCRIPT], { encoding: 'utf8' });
        expect(syntax.status, syntax.stderr).toBe(0);
        expect(statSync(INSTALL_SCRIPT).mode & 0o111).not.toBe(0);

        const content = readFileSync(INSTALL_SCRIPT, 'utf8');
        expect(content).toContain('set -euo pipefail');
        expect(content).not.toMatch(/adb\s+uninstall/);
        expect(content).not.toMatch(/pm\s+clear/);
    });

    it('rejects a nonexistent APK before touching adb at all', () => {
        const dir = makeTempDir();
        const { adbPath, logPath } = createFakeAdb(dir, 'List of devices attached\nemulator-5554\tdevice\n');

        const res = runInstallScript([join(dir, 'does-not-exist.apk')], { ADB: adbPath });
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('APK 文件不存在');
        expect(existsSync(logPath)).toBe(false);
    });

    it('rejects a 0-byte .apk and non-.apk files before touching adb', () => {
        const dir = makeTempDir();
        const { adbPath, logPath } = createFakeAdb(dir, 'List of devices attached\nemulator-5554\tdevice\n');
        const emptyApk = join(dir, 'empty.apk');
        writeFileSync(emptyApk, '');

        const emptyRes = runInstallScript([emptyApk], { ADB: adbPath });
        expect(emptyRes.status).not.toBe(0);
        expect(existsSync(logPath)).toBe(false);

        const txtPath = join(dir, 'notes.txt');
        writeFileSync(txtPath, 'hello');
        const txtRes = runInstallScript([txtPath], { ADB: adbPath });
        expect(txtRes.status).not.toBe(0);
        expect(existsSync(logPath)).toBe(false);
    });

    it('exits cleanly with install instructions when adb is not found', () => {
        const dir = makeTempDir();
        const apkPath = makeValidApk(dir);
        const missingAdb = join(dir, 'no-such-adb-binary');

        const res = runInstallScript([apkPath], { ADB: missingAdb, ANDROID_HOME: '' });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain('adb');
        expect(res.stderr).toContain('Platform-Tools');
    });

    it('installs, verifies package, and launches monkey on a single online device', () => {
        const dir = makeTempDir();
        const apkPath = makeValidApk(dir);
        const { adbPath, logPath } = createFakeAdb(dir, 'List of devices attached\nemulator-5554\tdevice\n');

        const res = runInstallScript([apkPath], { ADB: adbPath });
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);

        const calls = readFileSync(logPath, 'utf8').trim().split('\n');
        expect(calls.some((l) => l.includes('install -r') && l.endsWith(apkPath))).toBe(true);
        expect(calls.some((l) => l.includes('shell pm path dev.yohan.ezbookkeeping'))).toBe(true);
        expect(calls.some((l) => l.includes('shell monkey -p dev.yohan.ezbookkeeping'))).toBe(true);
        expect(calls.some((l) => l.includes('uninstall') || l.includes('pm clear'))).toBe(false);
    });

    it('fails on multiple online devices unless ANDROID_SERIAL is specified, then targets that serial', () => {
        const dir = makeTempDir();
        const apkPath = makeValidApk(dir);
        const devices = 'List of devices attached\nemulator-5554\tdevice\nR58M123456\tdevice\n';
        const { adbPath, logPath } = createFakeAdb(dir, devices);

        const ambiguous = runInstallScript([apkPath], { ADB: adbPath });
        expect(ambiguous.status).not.toBe(0);
        expect(ambiguous.stderr).toContain('emulator-5554');
        expect(ambiguous.stderr).toContain('R58M123456');
        expect(ambiguous.stderr).toContain('ANDROID_SERIAL');
        const callsAfterAmbiguous = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
        expect(callsAfterAmbiguous).not.toContain('install');

        const targeted = runInstallScript([apkPath], { ADB: adbPath, ANDROID_SERIAL: 'R58M123456' });
        expect(targeted.status, `${targeted.stdout}\n${targeted.stderr}`).toBe(0);
        const targetedCalls = readFileSync(logPath, 'utf8');
        expect(targetedCalls).toContain('-s R58M123456 install -r');
    });

    it('never auto-uninstalls on signature mismatch and prints manual recovery guidance', () => {
        const dir = makeTempDir();
        const apkPath = makeValidApk(dir);
        const { adbPath, logPath } = createFakeAdb(
            dir,
            'List of devices attached\nemulator-5554\tdevice\n',
            'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]'
        );

        const res = runInstallScript([apkPath], { ADB: adbPath });
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain('手机已装签名不同的旧测试包');
        const calls = readFileSync(logPath, 'utf8');
        expect(calls).not.toContain('uninstall');
        expect(calls).not.toContain('monkey');
    });
});
