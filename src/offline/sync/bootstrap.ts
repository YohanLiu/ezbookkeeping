/**
 * Bootstrap manifest / snapshot fetch, gzip decode, and atomic local mirror import (A21).
 *
 * Contract notes (plan §8.4.1 / §8.2, tasks §2.2 / §A21):
 * - All bucket keys are RELATIVE keys (never include `rootPrefix`); callers pass `S3Client`
 *   (or any structural `BootstrapS3`) whose `getObject` expects relative keys.
 * - Local `sync_state.epoch`, `sync_state.last_batch_seq`, and `sync_state.last_changes_key`
 *   are initialized STRICTLY from the bootstrap envelope cursor — NEVER from LISTing the
 *   newest `changes/` object (M3 / D16 / 同源游标纪律).
 * - Import runs in ONE local write transaction; any failure rolls back mirror writes,
 *   table clears, and `sync_state` updates together.
 */

import type { SqliteDriver } from '../db/driver.ts';
import { getTableSpec, isMirrorTable, MIRROR_TABLE_NAMES } from '../db/columns.ts';
import type { MirrorTableName } from '../db/columns.ts';
import { encodeRowDataToParams, quoteIdentifier, upsertRowSql } from '../db/codec.ts';
import { manifestKey, validateDeviceId } from '../protocol/codec.ts';
import type { BootstrapEnvelope, Manifest, RowData } from '../protocol/types.ts';

/**
 * Minimal structural subset of `S3Client` needed by bootstrap fetchers.
 * Compatible with `src/offline/sync/s3Types.ts` `S3Client.getObject` (A15).
 */
export interface BootstrapS3 {
    getObject(key: string, opts?: { ifNoneMatch?: string }): Promise<{ body: Uint8Array; etag?: string; notModified?: boolean } | null>;
}

/** Options for importing a bootstrap envelope into the local SQLite database. */
export interface ImportBootstrapOptions {
    deviceId: string;
    replaceExisting?: boolean;
}

const PROTOCOL_V = 1;
const SCHEMA_VERSION = 1;
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

const UTF8_DECODER = new TextDecoder('utf-8');

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nowUnixSec(): number {
    return Math.floor(Date.now() / 1000);
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * Gunzip bytes with native `DecompressionStream('gzip')` using the standard
 * `writer` / `readable` stream interface (no `Blob` dependency).
 *
 * IMPORTANT: `new Response(ds.readable).arrayBuffer()` is started BEFORE
 * `writer.write(...)` so the readable side is drained concurrently and backpressure
 * on large payloads can never deadlock the writer.
 */
async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
    const ds = new DecompressionStream('gzip');
    const readP = new Response(ds.readable).arrayBuffer();
    // Attach a handler immediately so a stream error while writing never becomes an unhandled rejection.
    void readP.catch(() => undefined);

    const writer = ds.writable.getWriter();
    try {
        await writer.write(new Uint8Array(bytes));
        await writer.close();
        const ab = await readP;
        return new Uint8Array(ab);
    } catch (err) {
        try {
            await writer.abort(err);
        } catch {
            // Ignore abort errors; rethrow the original failure below.
        }
        throw new Error(`Failed to gunzip bootstrap payload: ${errorMessage(err)}`);
    } finally {
        writer.releaseLock();
    }
}

/**
 * Decompress (when gzip magic `0x1f 0x8b` is present; plain UTF-8 JSON otherwise) and
 * validate a `BootstrapEnvelope` JSON body.
 *
 * Throws a descriptive `Error` when JSON is malformed, `v !== 1`, `epoch`/`batchSeq` are
 * not integers, `lastChangesKey` is not a string, or `tables` is missing / not a plain object.
 */
export async function decodeBootstrapEnvelope(body: Uint8Array): Promise<BootstrapEnvelope> {
    if (!(body instanceof Uint8Array) || body.byteLength === 0) {
        throw new Error('Bootstrap payload is empty or not a Uint8Array');
    }

    const isGzip = body.length >= 2 && body[0] === GZIP_MAGIC_0 && body[1] === GZIP_MAGIC_1;
    const rawBytes = isGzip ? await gunzipBytes(body) : body;

    let parsed: unknown;
    try {
        parsed = JSON.parse(UTF8_DECODER.decode(rawBytes)) as unknown;
    } catch (err) {
        throw new Error(`Bootstrap envelope JSON parse failed: ${errorMessage(err)}`);
    }

    return validateBootstrapEnvelope(parsed);
}

function validateBootstrapEnvelope(value: unknown): BootstrapEnvelope {
    if (!isRecord(value)) {
        throw new Error('Invalid bootstrap envelope: expected a non-null JSON object');
    }
    if (value['v'] !== PROTOCOL_V) {
        throw new Error(`Unsupported bootstrap envelope v=${String(value['v'])} (expected ${PROTOCOL_V}); client may need upgrade`);
    }
    if (typeof value['epoch'] !== 'number' || !Number.isInteger(value['epoch'])) {
        throw new Error(`Invalid bootstrap envelope epoch: expected integer number, got ${String(value['epoch'])}`);
    }
    if (typeof value['batchSeq'] !== 'number' || !Number.isInteger(value['batchSeq'])) {
        throw new Error(`Invalid bootstrap envelope batchSeq: expected integer number, got ${String(value['batchSeq'])}`);
    }
    if (typeof value['lastChangesKey'] !== 'string') {
        throw new Error('Invalid bootstrap envelope lastChangesKey: expected string');
    }
    const tables = value['tables'];
    if (tables === null || typeof tables !== 'object' || Array.isArray(tables)) {
        throw new Error('Invalid bootstrap envelope tables: expected non-null plain object mapping table names to row arrays');
    }

    return {
        v: PROTOCOL_V,
        epoch: value['epoch'],
        batchSeq: value['batchSeq'],
        lastChangesKey: value['lastChangesKey'],
        createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : 0,
        tables: tables as Record<string, RowData[]>
    };
}

/**
 * GET and validate `manifest.json` (relative key `'manifest.json'`).
 *
 * Throws when the bucket has no manifest (telling the user to start `sync-daemon` on Mac first),
 * when JSON / protocol `v` / `schemaVersion` is unsupported (client upgrade hint), or when
 * `bootstrapKey` / `epoch` is invalid.
 */
export async function fetchManifest(s3: BootstrapS3): Promise<Manifest> {
    const res = await s3.getObject(manifestKey());
    if (!res || !res.body) {
        throw new Error(
            'Bucket has no manifest (manifest.json 不存在/桶内尚无 manifest): 请先在 Mac 启动一次 sync-daemon 发布初始快照 ' +
            '(please start sync-daemon on Mac first)'
        );
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(UTF8_DECODER.decode(res.body)) as unknown;
    } catch (err) {
        throw new Error(`manifest.json is not valid UTF-8 JSON: ${errorMessage(err)}`);
    }

    if (!isRecord(parsed)) {
        throw new Error('Invalid manifest.json: expected a non-null JSON object');
    }
    if (parsed['v'] !== PROTOCOL_V) {
        throw new Error(
            `Unsupported manifest protocol version v=${String(parsed['v'])} (expected ${PROTOCOL_V}): ` +
            '客户端版本过旧或不兼容，请升级客户端 (client needs upgrade)'
        );
    }
    if (parsed['schemaVersion'] !== SCHEMA_VERSION) {
        throw new Error(
            `Unsupported manifest schemaVersion=${String(parsed['schemaVersion'])} (expected ${SCHEMA_VERSION}): ` +
            '数据库 schema 版本不受支持，请升级客户端 (client needs upgrade / unsupported schema version)'
        );
    }
    if (typeof parsed['bootstrapKey'] !== 'string' || parsed['bootstrapKey'].length === 0) {
        throw new Error(
            'Invalid manifest.json bootstrapKey (must be a non-empty string; bucket bootstrap 尚未发布或 manifest 损坏): ' +
            '请确认 Mac 上的 sync-daemon 已完成首次 bootstrap 上传'
        );
    }
    if (typeof parsed['epoch'] !== 'number' || !Number.isInteger(parsed['epoch']) || parsed['epoch'] < 1) {
        throw new Error(`Invalid manifest.json epoch: expected integer >= 1, got ${String(parsed['epoch'])}`);
    }

    return {
        v: PROTOCOL_V,
        uid: String(parsed['uid'] ?? ''),
        epoch: parsed['epoch'],
        schemaVersion: SCHEMA_VERSION,
        bootstrapKey: parsed['bootstrapKey'],
        updatedAt: typeof parsed['updatedAt'] === 'number' ? parsed['updatedAt'] : 0
    };
}

/**
 * GET a bootstrap object (by `Manifest` — uses `manifest.bootstrapKey` — or an explicit relative key string)
 * and decode/validate its `BootstrapEnvelope`. Handles both gzip-compressed and plain JSON payloads.
 */
export async function fetchAndDecodeBootstrap(s3: BootstrapS3, manifestOrKey: Manifest | string): Promise<BootstrapEnvelope> {
    const key = typeof manifestOrKey === 'string' ? manifestOrKey : manifestOrKey.bootstrapKey;
    if (typeof key !== 'string' || key.length === 0) {
        throw new Error('fetchAndDecodeBootstrap: bootstrap key must be a non-empty relative key string');
    }

    const res = await s3.getObject(key);
    if (!res || !res.body) {
        throw new Error(`Bootstrap object not found in bucket (GET returned null) for relative key: ${key}`);
    }

    return decodeBootstrapEnvelope(res.body);
}

/**
 * Project a bootstrap `RowData` row onto `table`'s whitelisted `spec.columns`:
 * - Extra/unknown keys (including `password` / `salt` / `last_login_unix_time` on `user`) are dropped.
 * - Primary key is required (throws when missing/null).
 * - Missing non-PK columns are filled with defaults (`null` for nullable columns, `false` for `bool`,
 *   `0` for `int`, `'0'` for FK `id`, `''` for `text`/`blobText`) so `encodeRowDataToParams` always
 *   receives a complete full row.
 */
function normalizeFullRow(table: MirrorTableName, row: RowData): RowData {
    if (!isRecord(row)) {
        throw new Error(`Invalid bootstrap row for table "${table}": expected plain object (RowData)`);
    }

    const spec = getTableSpec(table);
    const pkValue = row[spec.pkCol];
    if (pkValue === undefined || pkValue === null) {
        throw new Error(`Missing primary key "${table}.${spec.pkCol}" in bootstrap row`);
    }

    const out: RowData = {};
    for (const col of spec.columns) {
        const value = row[col.name];
        if (value !== undefined) {
            if (col.pk && value === null) {
                throw new Error(`Primary key "${table}.${col.name}" cannot be null in bootstrap row`);
            }
            out[col.name] = value;
            continue;
        }

        if (col.pk) {
            throw new Error(`Missing primary key "${table}.${col.name}" in bootstrap row`);
        }
        if (!col.notNull) {
            out[col.name] = null;
        } else if (col.kind === 'bool') {
            out[col.name] = false;
        } else if (col.kind === 'int') {
            out[col.name] = 0;
        } else if (col.kind === 'id') {
            out[col.name] = '0';
        } else {
            out[col.name] = '';
        }
    }

    return out;
}

/**
 * Import a decoded `BootstrapEnvelope` into the local database inside ONE write transaction.
 *
 * - If `!opts.replaceExisting` and local `sync_state.bootstrap_done === 1`, returns early without
 *   touching any mirror table or `sync_state` cursor (idempotent / non-destructive).
 * - If `opts.replaceExisting` is true, deletes all rows from the 10 whitelisted mirror tables first
 *   (inside the same transaction, so a later failure rolls the deletes back too).
 * - Upserts `envelope.tables` rows for the 10 mirror tables only; unknown table keys are ignored with
 *   a single `console.warn`.
 * - Updates `sync_state` (`id = 1`): `device_id`, `epoch` (strictly from envelope), `last_changes_key`,
 *   `last_batch_seq` (strictly from envelope — never LIST), `bootstrap_done = 1`, `last_pull_at`,
 *   `updated_at`. Existing `max_issued_seq` is preserved.
 */
export async function importBootstrapEnvelope(
    driver: SqliteDriver,
    envelope: BootstrapEnvelope,
    opts: ImportBootstrapOptions
): Promise<void> {
    if (!opts || !validateDeviceId(opts.deviceId)) {
        throw new Error(
            `Invalid deviceId for bootstrap import (must match [A-Za-z0-9_-]+, non-empty, no ":" or "/"): ${String(opts?.deviceId)}`
        );
    }
    validateBootstrapEnvelope(envelope as unknown);

    await driver.withTransaction(async (tx) => {
        const stateRows = await tx.query<Record<string, unknown>>(
            'SELECT "bootstrap_done", "max_issued_seq" FROM "sync_state" WHERE "id" = 1'
        );
        const rawDone = stateRows[0]?.['bootstrap_done'];
        const bootstrapDone = typeof rawDone === 'number' ? rawDone : Number(rawDone ?? 0);

        if (!opts.replaceExisting && bootstrapDone === 1) {
            return;
        }

        const unknownTables = Object.keys(envelope.tables).filter(name => !isMirrorTable(name));
        if (unknownTables.length > 0) {
            console.warn('[bootstrap] Ignoring unknown non-mirror table keys in bootstrap envelope: ' + unknownTables.join(', '));
        }

        if (opts.replaceExisting) {
            for (const table of MIRROR_TABLE_NAMES) {
                await tx.run(`DELETE FROM ${quoteIdentifier(table)}`);
            }
        }

        for (const table of MIRROR_TABLE_NAMES) {
            const rows = envelope.tables[table];
            if (rows === undefined) {
                continue;
            }
            if (!Array.isArray(rows)) {
                throw new Error(`Invalid bootstrap envelope tables["${table}"]: expected an array of RowData rows`);
            }
            if (rows.length === 0) {
                continue;
            }

            const sql = upsertRowSql(table);
            for (const row of rows) {
                const normalized = normalizeFullRow(table, row);
                await tx.run(sql, encodeRowDataToParams(table, normalized));
            }
        }

        const nowSec = nowUnixSec();
        await tx.run('INSERT OR IGNORE INTO "sync_state" ("id") VALUES (1)');
        await tx.run(
            'UPDATE "sync_state" SET "device_id" = ?, "epoch" = ?, "last_changes_key" = ?, "last_batch_seq" = ?, ' +
            '"bootstrap_done" = 1, "last_pull_at" = ?, "updated_at" = ? WHERE "id" = 1',
            [opts.deviceId, envelope.epoch, envelope.lastChangesKey, envelope.batchSeq, nowSec, nowSec]
        );
    });
}

/**
 * Convenience end-to-end bootstrap flow:
 * `fetchManifest(s3)` -> `fetchAndDecodeBootstrap(s3, manifest)` -> `importBootstrapEnvelope(driver, env, opts)`.
 * Resolves to the imported `BootstrapEnvelope` so callers can inspect `epoch` / `batchSeq` / `lastChangesKey`.
 */
export async function fetchAndImportBootstrap(
    driver: SqliteDriver,
    s3: BootstrapS3,
    opts: ImportBootstrapOptions
): Promise<BootstrapEnvelope> {
    const manifest = await fetchManifest(s3);
    const envelope = await fetchAndDecodeBootstrap(s3, manifest);
    await importBootstrapEnvelope(driver, envelope, opts);
    return envelope;
}
