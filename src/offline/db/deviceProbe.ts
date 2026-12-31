/**
 * Real-device SQLite capability probe (§16.2.6 spike, B04).
 *
 * Verifies against any `SqliteDriver` (Capacitor bridge in production via `getDbReady()`,
 * `node:sqlite` in unit tests):
 * 1. 63-bit integer precision when binding decimal strings into INTEGER columns and reading
 *    back via `CAST(... AS TEXT)` (plus raw non-CAST return types recorded for diagnostics).
 * 2. BLOB UTF-8 byte round-trip (Chinese, emoji, newline, quotes, NUL byte), tolerating
 *    `Uint8Array`, base64 `string`, or `number[]` return shapes from the bridge.
 * 3. 7000-row batched insert inside one transaction + per-account `SUM` aggregation timing.
 * 4. Cleanup: drops `ebk_probe_local_check` (and any stray `ebk_probe_*` tables) unconditionally.
 *
 * Never reads or writes business mirror tables.
 */

import { getDbReady } from './database.ts';
import type { SqliteDriver } from './driver.ts';

export interface DeviceProbeReport {
    ok: boolean;
    checks: Array<{
        name: string;
        passed: boolean;
        detail: string;
        durationMs?: number;
    }>;
    summary: string;
}

type ProbeCheck = DeviceProbeReport['checks'][number];

const PROBE_TABLE = 'ebk_probe_local_check';
const PROBE_TABLE_DDL = `CREATE TABLE ${PROBE_TABLE} (` +
    'id INTEGER PRIMARY KEY, tx_id INTEGER, tag_id INTEGER, raw_blob BLOB, ' +
    'type INTEGER, account_id INTEGER, amount INTEGER)';

const INT64_SAMPLES = [
    '9007199254740993',
    '9223372036854775806',
    '-1',
    '-9007199254740993'
] as const;

const BENCHMARK_ROWS = 7000;
const BENCHMARK_BATCH_SIZE = 100;
const BENCHMARK_ACCOUNT_COUNT = 20;
const BENCHMARK_TYPES = [2, 3, 4] as const;
const BENCHMARK_TIME_LIMIT_MS = 10_000;

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function nowMs(): number {
    return performance.now();
}

function roundMs(ms: number): number {
    return Math.round(ms * 100) / 100;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function describeReceived(value: unknown): string {
    if (value instanceof Uint8Array) {
        return `Uint8Array(len=${value.byteLength})`;
    }
    const ctor = value !== null && typeof value === 'object'
        ? (value as object).constructor?.name ?? 'Object'
        : typeof value;
    const preview = typeof value === 'string' ? value.slice(0, 80) : String(value).slice(0, 80);
    return `${typeof value}(${ctor}) "${preview}"`;
}

function decodeBase64(input: string): Uint8Array {
    const clean = input.replace(/\s+/g, '');
    if (clean.length === 0) {
        return new Uint8Array(0);
    }
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded) || padded.length % 4 !== 0) {
        throw new Error(`Not a valid base64 BLOB string (len=${input.length})`);
    }
    let outLen = (padded.length / 4) * 3;
    if (padded.endsWith('==')) {
        outLen -= 2;
    } else if (padded.endsWith('=')) {
        outLen -= 1;
    }
    const out = new Uint8Array(outLen);
    let offset = 0;
    for (let i = 0; i < padded.length; i += 4) {
        const c0 = B64_ALPHABET.indexOf(padded[i] ?? '');
        const c1 = B64_ALPHABET.indexOf(padded[i + 1] ?? '');
        const c2Char = padded[i + 2] ?? '=';
        const c3Char = padded[i + 3] ?? '=';
        const c2 = c2Char === '=' ? 0 : B64_ALPHABET.indexOf(c2Char);
        const c3 = c3Char === '=' ? 0 : B64_ALPHABET.indexOf(c3Char);
        if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
            throw new Error('Invalid base64 character in BLOB string');
        }
        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (offset < outLen) {
            out[offset++] = (triple >> 16) & 0xff;
        }
        if (offset < outLen) {
            out[offset++] = (triple >> 8) & 0xff;
        }
        if (offset < outLen) {
            out[offset++] = triple & 0xff;
        }
    }
    return out;
}

/** Converts bridge-returned BLOB (`Uint8Array`, base64 `string`, or `number[]`) to bytes. */
function normalizeBlobToBytes(val: unknown): Uint8Array {
    if (val instanceof Uint8Array) {
        return new Uint8Array(val);
    }
    if (ArrayBuffer.isView(val)) {
        return new Uint8Array(val.buffer, val.byteOffset, val.byteLength).slice();
    }
    if (val instanceof ArrayBuffer) {
        return new Uint8Array(val.slice(0));
    }
    if (Array.isArray(val)) {
        return Uint8Array.from(val, (n: unknown) => Number(n) & 0xff);
    }
    if (typeof val === 'string') {
        return decodeBase64(val);
    }
    throw new Error(`Unsupported BLOB return value: ${describeReceived(val)}`);
}

async function runInt64Check(driver: SqliteDriver): Promise<ProbeCheck> {
    const name = 'int64-precision';
    const start = nowMs();
    try {
        for (const sample of INT64_SAMPLES) {
            await driver.run(
                `INSERT INTO ${PROBE_TABLE} (id, tx_id, tag_id, raw_blob, type, account_id, amount) VALUES (?, ?, ?, NULL, ?, ?, ?)`,
                [sample, sample, sample, 2, 1, 100]
            );
        }

        const castRows = await driver.query<Record<string, unknown>>(
            `SELECT CAST(tx_id AS TEXT) AS tx_id, CAST(id AS TEXT) AS id, CAST(tag_id AS TEXT) AS tag_id FROM ${PROBE_TABLE}`
        );
        const byTxId = new Map<string, Record<string, unknown>>();
        for (const row of castRows) {
            byTxId.set(String(row['tx_id']), row);
        }

        const mismatches: string[] = [];
        for (const expected of INT64_SAMPLES) {
            const row = byTxId.get(expected);
            if (!row) {
                mismatches.push(`missing tx_id=${expected} (got keys: ${[...byTxId.keys()].join(',')})`);
                continue;
            }
            if (row['tx_id'] !== expected || row['id'] !== expected || row['tag_id'] !== expected) {
                mismatches.push(`expected ${expected}, got id=${String(row['id'])} tx_id=${String(row['tx_id'])} tag_id=${String(row['tag_id'])}`);
            }
        }

        const rawRows = await driver.query<Record<string, unknown>>(
            `SELECT id, tx_id FROM ${PROBE_TABLE} WHERE CAST(tx_id AS TEXT) = ? LIMIT 1`,
            [INT64_SAMPLES[0]]
        );
        const rawSample = rawRows[0];
        const rawInfo = rawSample
            ? `raw (non-CAST) tx_id=${describeReceived(rawSample['tx_id'])}, id=${describeReceived(rawSample['id'])}`
            : 'raw (non-CAST) row not found';

        const durationMs = roundMs(nowMs() - start);
        const passed = mismatches.length === 0 && castRows.length === INT64_SAMPLES.length;
        return {
            name,
            passed,
            durationMs,
            detail: passed
                ? `63bit CAST(TEXT) 逐字符全等（${INT64_SAMPLES.join(', ')}）；${rawInfo}`
                : `63bit CAST 读回不一致: ${mismatches.join('; ')}；${rawInfo}`
        };
    } catch (err) {
        return { name, passed: false, durationMs: roundMs(nowMs() - start), detail: `int64 检查异常: ${errorMessage(err)}` };
    }
}

async function runBlobCheck(driver: SqliteDriver): Promise<ProbeCheck> {
    const name = 'blob-utf8-roundtrip';
    const start = nowMs();
    const sampleId = '7000000000000001';
    const text = '咖啡☕️🎉\n换行 "双引号" \'单引号\' NUL:\u0000 结束';
    const expectedBytes = new TextEncoder().encode(text);

    try {
        await driver.run(
            `INSERT INTO ${PROBE_TABLE} (id, tx_id, tag_id, raw_blob, type, account_id, amount) VALUES (?, ?, NULL, ?, ?, ?, ?)`,
            [sampleId, sampleId, expectedBytes, 3, 2, 200]
        );
        const rows = await driver.query<Record<string, unknown>>(
            `SELECT raw_blob FROM ${PROBE_TABLE} WHERE CAST(id AS TEXT) = ? LIMIT 1`,
            [sampleId]
        );
        const durationMs = roundMs(nowMs() - start);
        if (rows.length === 0) {
            return { name, passed: false, durationMs, detail: 'BLOB 探针行未读出（0 行）' };
        }

        const rawVal = rows[0]?.['raw_blob'];
        try {
            const actualBytes = normalizeBlobToBytes(rawVal);
            const decoded = new TextDecoder().decode(actualBytes);
            let firstDiff = -1;
            for (let i = 0; i < Math.max(actualBytes.length, expectedBytes.length); i++) {
                if (actualBytes[i] !== expectedBytes[i]) {
                    firstDiff = i;
                    break;
                }
            }
            const passed = actualBytes.length === expectedBytes.length && firstDiff === -1 && decoded === text;
            return {
                name,
                passed,
                durationMs,
                detail: passed
                    ? `BLOB UTF-8 字节完全一致（${expectedBytes.length} 字节，含中文/emoji/换行/引号/NUL）；驱动返回类型 ${describeReceived(rawVal)}`
                    : `BLOB 字节不一致：期望 ${expectedBytes.length} 字节，实际 ${actualBytes.length} 字节，首个差异偏移 ${firstDiff}；驱动返回 ${describeReceived(rawVal)}`
            };
        } catch (decodeErr) {
            return {
                name,
                passed: false,
                durationMs,
                detail: `BLOB 返回值解析失败：${errorMessage(decodeErr)}；实际收到 ${describeReceived(rawVal)}。` +
                    '若 Capacitor 插件将 Uint8Array 当字符串或返回 base64，请在 capacitor.ts / codec.ts 桥接层统一封装 BLOB 参数。'
            };
        }
    } catch (err) {
        return {
            name,
            passed: false,
            durationMs: roundMs(nowMs() - start),
            detail: `BLOB 写入/查询异常: ${errorMessage(err)}。若插件不支持 Uint8Array 直接绑定，请在桥接层修正 BLOB 参数封装。`
        };
    }
}

async function runBenchmarkCheck(driver: SqliteDriver): Promise<ProbeCheck> {
    const name = 'benchmark-7000';
    try {
        await driver.run(`DELETE FROM ${PROBE_TABLE}`);

        const expectedSums = new Array<number>(BENCHMARK_ACCOUNT_COUNT).fill(0);
        for (let i = 0; i < BENCHMARK_ROWS; i++) {
            const accountIdx = i % BENCHMARK_ACCOUNT_COUNT;
            const amount = 50 + ((i * 7) % 1000);
            expectedSums[accountIdx] = (expectedSums[accountIdx] ?? 0) + amount;
        }

        const singlePlaceholder = '(?, ?, ?, NULL, ?, ?, ?)';
        const batchSql = `INSERT INTO ${PROBE_TABLE} (id, tx_id, tag_id, raw_blob, type, account_id, amount) VALUES ` +
            new Array<string>(BENCHMARK_BATCH_SIZE).fill(singlePlaceholder).join(', ');

        const insertStart = nowMs();
        await driver.withTransaction(async (tx) => {
            for (let offset = 0; offset < BENCHMARK_ROWS; offset += BENCHMARK_BATCH_SIZE) {
                const params: Array<string | number> = [];
                for (let i = offset; i < offset + BENCHMARK_BATCH_SIZE; i++) {
                    params.push(
                        String(900_000_000 + i),
                        String(800_000_000 + i),
                        String(100 + (i % 50)),
                        BENCHMARK_TYPES[i % BENCHMARK_TYPES.length] ?? 2,
                        (i % BENCHMARK_ACCOUNT_COUNT) + 1,
                        50 + ((i * 7) % 1000)
                    );
                }
                await tx.run(batchSql, params);
            }
        });
        const insert7000Ms = nowMs() - insertStart;

        const aggStart = nowMs();
        const countRows = await driver.query<Record<string, unknown>>(`SELECT COUNT(*) AS cnt FROM ${PROBE_TABLE}`);
        const aggRows = await driver.query<Record<string, unknown>>(
            `SELECT account_id, SUM(amount) AS total_amount, COUNT(*) AS cnt FROM ${PROBE_TABLE} GROUP BY account_id ORDER BY account_id`
        );
        const aggMs = nowMs() - aggStart;

        const rowCount = Number(countRows[0]?.['cnt'] ?? -1);
        let groupedCountSum = 0;
        let sumsMatch = aggRows.length === BENCHMARK_ACCOUNT_COUNT;
        for (const row of aggRows) {
            const accountId = Number(row['account_id']);
            const totalAmount = Number(row['total_amount']);
            groupedCountSum += Number(row['cnt']);
            if (accountId < 1 || accountId > BENCHMARK_ACCOUNT_COUNT ||
                totalAmount !== (expectedSums[accountId - 1] ?? -1)) {
                sumsMatch = false;
            }
        }

        const dataOk = rowCount === BENCHMARK_ROWS &&
            groupedCountSum === BENCHMARK_ROWS &&
            sumsMatch;
        const timeOk = insert7000Ms < BENCHMARK_TIME_LIMIT_MS && aggMs < BENCHMARK_TIME_LIMIT_MS;
        const totalInsertMs = roundMs(insert7000Ms);
        const totalAggMs = roundMs(aggMs);

        return {
            name,
            passed: dataOk && timeOk,
            durationMs: roundMs(insert7000Ms + aggMs),
            detail: `insert7000Ms=${totalInsertMs}, aggMs=${totalAggMs}；行数=${rowCount}（期望 ${BENCHMARK_ROWS}），` +
                `账户分组数=${aggRows.length}（期望 ${BENCHMARK_ACCOUNT_COUNT}），各账户 SUM 校验=${sumsMatch ? '一致' : '不一致'}` +
                `${timeOk ? '' : '（超出 10s 宽限阈值）'}`
        };
    } catch (err) {
        return { name, passed: false, detail: `7000 行测速异常: ${errorMessage(err)}` };
    }
}

async function cleanupProbeTables(driver: SqliteDriver): Promise<ProbeCheck> {
    const name = 'cleanup';
    const start = nowMs();
    try {
        await driver.run(`DROP TABLE IF EXISTS ${PROBE_TABLE}`);
        const beforeRemaining = await driver.query<Record<string, unknown>>(
            `SELECT name FROM pragma_table_list WHERE name LIKE 'ebk_probe_%'`
        );
        for (const row of beforeRemaining) {
            const tableName = String(row['name'] ?? '');
            if (/^ebk_probe_[a-zA-Z0-9_]+$/.test(tableName)) {
                await driver.run(`DROP TABLE IF EXISTS "${tableName}"`);
            }
        }
        const after = await driver.query<Record<string, unknown>>(
            `SELECT name FROM pragma_table_list WHERE name LIKE 'ebk_probe_%'`
        );
        const durationMs = roundMs(nowMs() - start);
        return {
            name,
            passed: after.length === 0,
            durationMs,
            detail: after.length === 0
                ? `无残留 ebk_probe_* 表（已清理 ${beforeRemaining.length} 张）`
                : `仍有残留探针表: ${after.map((r) => String(r['name'])).join(', ')}`
        };
    } catch (err) {
        return { name, passed: false, durationMs: roundMs(nowMs() - start), detail: `清理探针表失败: ${errorMessage(err)}` };
    }
}

/**
 * Runs the local SQLite capability probe and returns a structured report (never rejects on
 * SQLite assertion/probe failures — they are captured into `checks[].passed = false`).
 *
 * When `driver` is omitted, resolves the runtime driver via `await getDbReady()`.
 */
export async function runDeviceDbProbe(driver?: SqliteDriver): Promise<DeviceProbeReport> {
    const activeDriver = driver ?? (await getDbReady());
    const checks: ProbeCheck[] = [];

    try {
        await activeDriver.run(`DROP TABLE IF EXISTS ${PROBE_TABLE}`);
        await activeDriver.run(PROBE_TABLE_DDL);
        checks.push(await runInt64Check(activeDriver));
        checks.push(await runBlobCheck(activeDriver));
        checks.push(await runBenchmarkCheck(activeDriver));
    } catch (err) {
        checks.push({ name: 'probe-setup', passed: false, detail: `探针初始化失败: ${errorMessage(err)}` });
    }

    const cleanup = await cleanupProbeTables(activeDriver);
    checks.push(cleanup);

    const passedCount = checks.filter((c) => c.passed).length;
    const ok = checks.length > 0 && passedCount === checks.length;
    const benchmarkDetail = checks.find((c) => c.name === 'benchmark-7000')?.detail ?? '';
    const summary = ok
        ? `本地 SQLite 自检全部通过（${passedCount}/${checks.length}）。${benchmarkDetail.split('；')[0] ?? ''}`
        : `本地 SQLite 自检未通过（${passedCount}/${checks.length} 通过）：` +
          checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.detail}`).join(' | ');

    return { ok, checks, summary };
}
