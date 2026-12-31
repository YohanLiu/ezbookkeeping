/**
 * Local SQLite DDL (10 mirror tables + 6 locally-added tables from plan §7.2) and
 * stepwise `PRAGMA user_version` migrator.
 *
 * Exported symbols:
 * - `CURRENT_USER_VERSION` / `CURRENT_SCHEMA_VERSION` (`1`)
 * - `LOCAL_ADDED_TABLE_NAMES` (the 6 non-mirror table names created by v1)
 * - `LOCAL_DDL_STATEMENTS` (CREATE TABLE / CREATE INDEX statements for the 6 local tables)
 * - `Migration` interface (`{ version: number; name: string; up: (tx: SqliteTx) => Promise<void> }`)
 * - `MIGRATIONS` (ordered append-only migration list, v1 builds everything)
 * - `openAndMigrate(driver)` (atomic migration inside `driver.withTransaction` + singleton `sync_state` init)
 */

import { buildCreateMirrorTableSql, buildMirrorIndexSqls, MIRROR_TABLE_NAMES } from './columns.ts';
import type { SqliteDriver, SqliteTx } from './driver.ts';

export const CURRENT_USER_VERSION = 1;
export const CURRENT_SCHEMA_VERSION = CURRENT_USER_VERSION;

export const LOCAL_ADDED_TABLE_NAMES = [
    'sync_state',
    'outbox',
    'id_map',
    'deferred_replay',
    'offline_picture_cache',
    'conflict_copy'
] as const;

// Local added tables DDL (plan §7.2 + task A02 column sets).
//
// Notes on compatibility across downstream tasks:
// - `sync_state` has BOTH `last_pull_at` (A19/A21 UPDATE it) and `last_push_at` (plan §7.2).
// - `outbox` includes `epoch` and `updated_at` (task line 364 and A06/A09/A17/A18/A21 use them)
//   plus every plan §7.2 column. `client_session_id` gets a NON-UNIQUE index.
// - `outbox.created_at`/`updated_at`, `deferred_replay.created_at`, `offline_picture_cache.created_at`
//   have `DEFAULT (strftime('%s', 'now'))` so INSERTs omitting timestamps (e.g. A19 deferred insert
//   and A18 picture-cache upsert) succeed and get real Unix-second timestamps.
// - `deferred_replay` stores row pointers only (`table_name`, `record_id`, `replay_ref`, `batch_key`,
//   `batch_seq`); A19 re-GETs the historical `batch_key` envelope to fetch full row data (no `data` column).
// - `conflict_copy` (P2 feature) carries both plan §7.2 columns (`type`, `loser_device`, `detected_at`)
//   and task line 364 columns (`source`, `note`, `created_at`) with `id TEXT PRIMARY KEY` (no AUTOINCREMENT).
const LOCAL_TABLE_DDL: readonly string[] = [
    `CREATE TABLE IF NOT EXISTS "sync_state" (
  "id" INTEGER PRIMARY KEY CHECK (id = 1),
  "device_id" TEXT NOT NULL DEFAULT '',
  "epoch" INTEGER NOT NULL DEFAULT 1,
  "bootstrap_done" INTEGER NOT NULL DEFAULT 0,
  "last_changes_key" TEXT,
  "last_batch_seq" INTEGER NOT NULL DEFAULT 0,
  "max_issued_seq" INTEGER NOT NULL DEFAULT 0,
  "last_pull_at" INTEGER,
  "last_push_at" INTEGER,
  "updated_at" INTEGER
)`,
    `CREATE TABLE IF NOT EXISTS "outbox" (
  "seq" INTEGER PRIMARY KEY,
  "epoch" INTEGER NOT NULL DEFAULT 1,
  "op" TEXT NOT NULL DEFAULT '',
  "local_id" TEXT NOT NULL DEFAULT '',
  "related_local_id" TEXT,
  "client_session_id" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "pushed_once" INTEGER NOT NULL DEFAULT 0,
  "payload" TEXT NOT NULL,
  "payload_hash" TEXT NOT NULL DEFAULT '',
  "offline_pictures_json" TEXT,
  "req_time_sec" INTEGER NOT NULL DEFAULT 0,
  "server_id" TEXT,
  "related_server_id" TEXT,
  "last_error" TEXT,
  "retry_count" INTEGER NOT NULL DEFAULT 0,
  "pending_confirm" INTEGER NOT NULL DEFAULT 0,
  "created_at" INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  "updated_at" INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
)`,
    'CREATE INDEX IF NOT EXISTS "idx_outbox_status" ON "outbox" (status)',
    'CREATE INDEX IF NOT EXISTS "idx_outbox_pending_confirm" ON "outbox" (pending_confirm) WHERE pending_confirm = 1',
    'CREATE INDEX IF NOT EXISTS "idx_outbox_client_session_id" ON "outbox" (client_session_id)',
    'CREATE INDEX IF NOT EXISTS "idx_outbox_local_id" ON "outbox" (local_id)',
    `CREATE TABLE IF NOT EXISTS "id_map" (
  "local_id" TEXT PRIMARY KEY,
  "server_id" TEXT NOT NULL,
  "related_local_id" TEXT,
  "related_server_id" TEXT,
  "server_transaction_time" INTEGER,
  "related_server_transaction_time" INTEGER,
  "acked_at" INTEGER
)`,
    `CREATE TABLE IF NOT EXISTS "deferred_replay" (
  "table_name" TEXT NOT NULL,
  "record_id" TEXT NOT NULL,
  "batch_key" TEXT NOT NULL DEFAULT '',
  "batch_seq" INTEGER NOT NULL DEFAULT 0,
  "replay_ref" TEXT NOT NULL DEFAULT '',
  "created_at" INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  PRIMARY KEY (table_name, record_id)
)`,
    `CREATE TABLE IF NOT EXISTS "offline_picture_cache" (
  "picture_id" TEXT PRIMARY KEY,
  "local_file_uri" TEXT NOT NULL DEFAULT '',
  "created_at" INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
)`,
    `CREATE TABLE IF NOT EXISTS "conflict_copy" (
  "id" TEXT PRIMARY KEY,
  "source" TEXT,
  "type" TEXT,
  "payload" TEXT,
  "note" TEXT,
  "loser_device" TEXT,
  "created_at" INTEGER DEFAULT (strftime('%s', 'now')),
  "detected_at" INTEGER
)`
];

export const LOCAL_DDL_STATEMENTS: readonly string[] = LOCAL_TABLE_DDL;

async function migrateToV1(tx: SqliteTx): Promise<void> {
    for (const table of MIRROR_TABLE_NAMES) {
        await tx.run(buildCreateMirrorTableSql(table));
        for (const indexSql of buildMirrorIndexSqls(table)) {
            await tx.run(indexSql);
        }
    }

    for (const ddl of LOCAL_TABLE_DDL) {
        await tx.run(ddl);
    }
}

export interface Migration {
    version: number;
    name: string;
    up: (tx: SqliteTx) => Promise<void>;
}

/** Append-only ordered migrations; add future schema versions as new entries with version 2, 3, ... */
export const MIGRATIONS: readonly Migration[] = [
    {
        version: 1,
        name: 'initial_offline_mirror_and_sync_tables',
        up: migrateToV1
    }
];

const INIT_SYNC_STATE_SQL =
    'INSERT OR IGNORE INTO "sync_state" ("id", "device_id", "epoch", "bootstrap_done", "last_batch_seq", "max_issued_seq") ' +
    "VALUES (1, '', 1, 0, 0, 0)";

interface UserVersionRow {
    user_version?: number | string;
}

/**
 * Opens and migrates the local database up to `CURRENT_USER_VERSION`.
 *
 * Runs entirely inside a single `driver.withTransaction` block (so callers/drivers
 * serialize it with all other write transactions and each migration step is atomic):
 * 1. Reads `PRAGMA user_version`.
 * 2. Applies each pending migration from `MIGRATIONS` in ascending `version` order and
 *    advances `PRAGMA user_version` after each step.
 * 3. Ensures `sync_state` has its singleton row (`id = 1`, `device_id = ''`, `epoch = 1`,
 *    `bootstrap_done = 0`) via `INSERT OR IGNORE` (never overwrites existing state on re-run).
 */
export async function openAndMigrate(driver: SqliteDriver): Promise<void> {
    await driver.withTransaction(async (tx) => {
        const rows = await tx.query<UserVersionRow>('PRAGMA user_version');
        const rawVersion = rows[0]?.user_version ?? 0;
        const currentVersion = Number(rawVersion);
        if (!Number.isInteger(currentVersion) || currentVersion < 0) {
            throw new Error(`Invalid PRAGMA user_version value: ${String(rawVersion)}`);
        }
        if (currentVersion > CURRENT_USER_VERSION) {
            throw new Error(`Local database user_version ${currentVersion} is newer than supported ${CURRENT_USER_VERSION}`);
        }

        const ordered = [...MIGRATIONS].sort((a, b) => a.version - b.version);
        let version = currentVersion;
        for (const migration of ordered) {
            if (!Number.isInteger(migration.version) || migration.version < 1) {
                throw new Error(`Invalid migration version: ${String(migration.version)}`);
            }
            if (migration.version <= version) {
                continue;
            }
            await migration.up(tx);
            // SQLite does not allow bound parameters on PRAGMA assignments; version is validated as an integer above.
            await tx.run(`PRAGMA user_version = ${migration.version}`);
            version = migration.version;
        }

        if (version < CURRENT_USER_VERSION) {
            throw new Error(`Missing migration steps up to current version ${CURRENT_USER_VERSION} (reached ${version})`);
        }

        await tx.run(INIT_SYNC_STATE_SQL);
    });
}
