/**
 * PUSH confirm envelopes to object storage (task A20, plan D24 / D25 and §8.2).
 *
 * Hard invariants:
 * - Requires `sync_state.bootstrap_done === 1`; otherwise returns `sent:false` without touching S3.
 * - Reads `outbox WHERE pending_confirm = 1 AND epoch = ?` (current `sync_state.epoch` only).
 * - `ackedSeqs` = rows with `status IN ('acked', 'failed')`; `ignoredSeqs` = `status = 'abandoned'`
 *   (both sorted numerically ascending). Intermediate statuses (e.g. `pending`/`pushed`) are ignored.
 * - NEVER PUTs an empty confirm: when there are no candidate rows or both arrays end up empty,
 *   returns `{sent:false, ackedSeqs:[], ignoredSeqs:[]}` with zero `putObject` calls.
 * - Envelope omits empty `ackedSeqs` / `ignoredSeqs` arrays and is serialized via `canonicalJson`.
 * - Key is the relative `confirm/<deviceId>/<13位ms>-<rand4>.json` via `confirmKey` (no `rootPrefix`).
 * - Local `pending_confirm` cleanup runs ONLY after `putObject` resolves with HTTP 2xx, in ONE local
 *   transaction, and only for rows whose `status` still matches the `reportedStatus` snapshot taken
 *   before the PUT (`WHERE seq = ? AND pending_confirm = 1 AND status = ?`). Rows whose status changed
 *   in flight keep `pending_confirm = 1` for the next round.
 * - PUT rejection or non-2xx status rejects `pushConfirm` and leaves ALL `pending_confirm` flags at 1
 *   (caller / sync engine catches and records `lastError`).
 */

import type { SqliteDriver } from '../db/driver.ts';
import { canonicalJson, confirmKey } from '../protocol/codec.ts';
import type { ConfirmEnvelope } from '../protocol/types.ts';

/** Minimal structural S3 dependency so `S3Client` (A15) satisfies it directly. */
export interface ConfirmS3 {
    putObject(
        key: string,
        body: Uint8Array,
        opts?: { contentType?: string }
    ): Promise<{ status: number; etag?: string }>;
}

export interface PushConfirmOptions {
    deviceId: string;
    /** Optional clock override returning Unix milliseconds (used for `createdAt` and key `<tsMs>`). */
    nowMs?: () => number;
}

export interface PushConfirmResult {
    sent: boolean;
    ackedSeqs: number[];
    ignoredSeqs: number[];
}

interface SyncStateRow {
    epoch: number;
    bootstrap_done: number;
}

interface PendingConfirmRow {
    seq: number;
    status: string;
}

const SELECT_SYNC_STATE_SQL = 'SELECT "epoch", "bootstrap_done" FROM "sync_state" WHERE "id" = 1';
const SELECT_PENDING_CONFIRM_SQL =
    'SELECT "seq", "status" FROM "outbox" WHERE "pending_confirm" = 1 AND "epoch" = ?';
const CLEAR_PENDING_CONFIRM_SQL =
    'UPDATE "outbox" SET "pending_confirm" = 0, "updated_at" = ? ' +
    'WHERE "seq" = ? AND "pending_confirm" = 1 AND "status" = ?';

const RAND4_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UTF8_ENCODER = new TextEncoder();

function randomRand4(): string {
    const cryptoObj: Crypto | undefined = globalThis.crypto;
    const bytes = new Uint8Array(4);
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
        cryptoObj.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }
    let out = '';
    for (const byte of bytes) {
        out += RAND4_ALPHABET[byte % RAND4_ALPHABET.length];
    }
    return out;
}

export async function pushConfirm(
    driver: SqliteDriver,
    s3: ConfirmS3,
    opts: PushConfirmOptions
): Promise<PushConfirmResult> {
    const stateRows = await driver.query<SyncStateRow>(SELECT_SYNC_STATE_SQL);
    const state = stateRows[0];
    if (!state || Number(state.bootstrap_done) !== 1) {
        return { sent: false, ackedSeqs: [], ignoredSeqs: [] };
    }

    const epoch = Number(state.epoch);
    const rows = await driver.query<PendingConfirmRow>(SELECT_PENDING_CONFIRM_SQL, [epoch]);

    const ackedSeqs: number[] = [];
    const ignoredSeqs: number[] = [];
    const reportedStatus = new Map<number, string>();

    for (const row of rows) {
        const seq = Number(row.seq);
        if (row.status === 'acked' || row.status === 'failed') {
            ackedSeqs.push(seq);
            reportedStatus.set(seq, row.status);
        } else if (row.status === 'abandoned') {
            ignoredSeqs.push(seq);
            reportedStatus.set(seq, row.status);
        }
    }

    ackedSeqs.sort((a, b) => a - b);
    ignoredSeqs.sort((a, b) => a - b);

    if (rows.length === 0 || (ackedSeqs.length === 0 && ignoredSeqs.length === 0)) {
        return { sent: false, ackedSeqs: [], ignoredSeqs: [] };
    }

    const nowMs = opts.nowMs?.() ?? Date.now();
    const createdAt = Math.floor(nowMs / 1000);
    const envelope: ConfirmEnvelope = {
        v: 1,
        epoch,
        deviceId: opts.deviceId,
        createdAt
    };
    if (ackedSeqs.length > 0) {
        envelope.ackedSeqs = ackedSeqs;
    }
    if (ignoredSeqs.length > 0) {
        envelope.ignoredSeqs = ignoredSeqs;
    }

    const key = confirmKey(opts.deviceId, nowMs, randomRand4());
    const body = UTF8_ENCODER.encode(canonicalJson(envelope));

    const res = await s3.putObject(key, body, { contentType: 'application/json' });
    if (res && typeof res.status === 'number' && (res.status < 200 || res.status >= 300)) {
        throw new Error(`PUT ${key} returned non-2xx HTTP status ${res.status}`);
    }

    await driver.withTransaction(async (tx) => {
        for (const [seq, status] of reportedStatus) {
            await tx.run(CLEAR_PENDING_CONFIRM_SQL, [createdAt, seq, status]);
        }
    });

    return { sent: true, ackedSeqs, ignoredSeqs };
}
