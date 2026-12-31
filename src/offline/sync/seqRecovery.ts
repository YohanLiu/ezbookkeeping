/**
 * Outbox `seq` high-water recovery and 情形 B (fresh-install) outbox rebuild (A21).
 *
 * Plan references: §8.4.2 (D18 / F2 seq 高水位规则, 情形 B 全新安装恢复桶内未确认任务).
 *
 * Invariants:
 * - All keys passed to `s3` are RELATIVE keys (`device_state/<dev>.json`, `outbox/<dev>/<seq:12>.json`),
 *   matching `protocol/codec.ts` and `S3Client`.
 * - New outbox seq allocation after recovery is `max_issued_seq + 1` (see A06), and
 *   `recoverMaxIssuedSeq` sets `max_issued_seq = H + 100` so the next allocated seq is
 *   `H + 101 > H` for every historical/known `seq` in `H`.
 * - `rebuildOutboxFromBucket` NEVER inserts fake `X1` temporary rows into the local
 *   `"transaction"` mirror table (so local balance sums Σ are never double-counted).
 */

import type { SqliteDriver } from '../db/driver.ts';
import { deviceStateKey, outboxPrefix, parseOutboxKey, validateDeviceId } from '../protocol/codec.ts';
import type { OfflinePictureRef, OutboxEnvelope } from '../protocol/types.ts';

/** Minimal structural `getObject` contract shared with `S3Client` / `BootstrapS3`. */
export interface BucketListGetS3 {
    getObject(key: string, opts?: { ifNoneMatch?: string }): Promise<{ body: Uint8Array; etag?: string; notModified?: boolean } | null>;
    listObjects(prefix: string, opts?: { startAfter?: string }): Promise<{ key: string }[]>;
}

/** Minimal GET-only structural view (`Pick` of `BucketListGetS3`). */
export type S3Getter = Pick<BucketListGetS3, 'getObject'>;
/** Minimal LIST-only structural view (`Pick` of `BucketListGetS3`). */
export type S3ListGetter = Pick<BucketListGetS3, 'listObjects'>;

const UTF8_DECODER = new TextDecoder('utf-8');
const NON_NEGATIVE_DIGITS_RE = /^\d+$/;
const SEQ_SAFETY_MARGIN = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nowUnixSec(): number {
    return Math.floor(Date.now() / 1000);
}

function toNonNegativeSafeInt(value: unknown): number {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    }
    if (typeof value === 'bigint') {
        const max = BigInt(Number.MAX_SAFE_INTEGER);
        return value >= 0n && value <= max ? Number(value) : 0;
    }
    if (typeof value === 'string' && NON_NEGATIVE_DIGITS_RE.test(value)) {
        const n = Number(value);
        return Number.isSafeInteger(n) && n >= 0 ? n : 0;
    }
    return 0;
}

function assertValidDeviceId(deviceId: string): void {
    if (!validateDeviceId(deviceId)) {
        throw new Error(
            `Invalid deviceId for seq recovery (must match [A-Za-z0-9_-]+, non-empty, no ":" or "/"): ${String(deviceId)}`
        );
    }
}

async function readDeviceMaxReplayedSeq(s3: S3Getter, deviceId: string): Promise<number> {
    const key = deviceStateKey(deviceId);
    const res = await s3.getObject(key);
    if (!res || !res.body) {
        return 0;
    }

    try {
        const parsed: unknown = JSON.parse(UTF8_DECODER.decode(res.body)) as unknown;
        if (!isRecord(parsed)) {
            console.warn(`[seqRecovery] device_state at ${key} is not a JSON object; treating maxReplayedSeq as 0`);
            return 0;
        }
        const raw = parsed['maxReplayedSeq'];
        const parsedSeq = toNonNegativeSafeInt(raw);
        if (parsedSeq === 0 && raw !== 0 && raw !== '0' && raw !== undefined && raw !== null) {
            console.warn(`[seqRecovery] Invalid maxReplayedSeq in ${key} (${String(raw)}); treating as 0`);
        }
        return parsedSeq;
    } catch (err) {
        console.warn(`[seqRecovery] Failed to parse device_state JSON at ${key}; treating maxReplayedSeq as 0:`, err);
        return 0;
    }
}

/**
 * Generic high-water `seq` recovery:
 * `H = max(local sync_state.max_issued_seq, device_state.maxReplayedSeq (404 -> 0),
 * max outbox seq in bucket for this device (none -> 0), ...opts.extraLocalSeqs, 0)`,
 * persists `newMax = H + 100` to `sync_state.max_issued_seq` (`id = 1`) and returns `newMax`.
 *
 * After this call the next locally allocated `seq` (`max_issued_seq + 1`) is `H + 101`, strictly `> H`.
 */
export async function recoverMaxIssuedSeq(
    driver: SqliteDriver,
    s3: BucketListGetS3,
    opts: { deviceId: string; extraLocalSeqs?: number[] }
): Promise<number> {
    assertValidDeviceId(opts.deviceId);

    const deviceMax = await readDeviceMaxReplayedSeq(s3, opts.deviceId);

    const prefix = outboxPrefix(opts.deviceId);
    const listed = await s3.listObjects(prefix);
    let bucketMax = 0;
    for (const item of listed) {
        const parsed = parseOutboxKey(item.key);
        if (parsed && parsed.deviceId === opts.deviceId && parsed.seq > bucketMax) {
            bucketMax = parsed.seq;
        }
    }

    const stateRows = await driver.query<Record<string, unknown>>(
        'SELECT "max_issued_seq" FROM "sync_state" WHERE "id" = 1'
    );
    const localMax = toNonNegativeSafeInt(stateRows[0]?.['max_issued_seq']);

    let highWater = Math.max(0, localMax, deviceMax, bucketMax);
    for (const n of opts.extraLocalSeqs ?? []) {
        if (Number.isSafeInteger(n) && n >= 0 && n > highWater) {
            highWater = n;
        }
    }

    const newMax = highWater + SEQ_SAFETY_MARGIN;
    const nowSec = nowUnixSec();
    await driver.withTransaction(async (tx) => {
        await tx.run('INSERT OR IGNORE INTO "sync_state" ("id") VALUES (1)');
        await tx.run(
            'UPDATE "sync_state" SET "max_issued_seq" = ?, "updated_at" = ? WHERE "id" = 1',
            [newMax, nowSec]
        );
    });

    return newMax;
}

function parseOutboxEnvelopeForDevice(rawText: string, deviceId: string, expectedSeq: number, nowSec: number): OutboxEnvelope | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText) as unknown;
    } catch (err) {
        console.warn(`[seqRecovery] Skipping outbox key seq=${expectedSeq}: invalid JSON envelope`, err);
        return null;
    }

    if (!isRecord(parsed)) {
        console.warn(`[seqRecovery] Skipping outbox seq=${expectedSeq}: envelope is not a JSON object`);
        return null;
    }
    if (parsed['deviceId'] !== deviceId) {
        console.warn(`[seqRecovery] Skipping outbox seq=${expectedSeq}: envelope deviceId mismatch`);
        return null;
    }
    const envSeq = parsed['seq'];
    if (typeof envSeq !== 'number' || !Number.isSafeInteger(envSeq) || envSeq <= 0) {
        console.warn(`[seqRecovery] Skipping outbox seq=${expectedSeq}: invalid envelope seq`);
        return null;
    }
    if (envSeq !== expectedSeq) {
        console.warn(`[seqRecovery] Skipping outbox key seq=${expectedSeq}: envelope seq=${envSeq} does not match key seq`);
        return null;
    }
    const payload = parsed['payload'];
    if (!isRecord(payload)) {
        console.warn(`[seqRecovery] Skipping outbox seq=${expectedSeq}: envelope payload is not an object`);
        return null;
    }

    const rawLocalId = parsed['localId'];
    if ((typeof rawLocalId !== 'string' && typeof rawLocalId !== 'number') || String(rawLocalId).length === 0) {
        console.warn(`[seqRecovery] Skipping outbox seq=${expectedSeq}: envelope localId is missing/empty`);
        return null;
    }

    const offlinePictures: OfflinePictureRef[] = [];
    const rawPics = parsed['offlinePictures'];
    if (Array.isArray(rawPics)) {
        for (const item of rawPics) {
            if (
                isRecord(item) &&
                typeof item['key'] === 'string' &&
                typeof item['sha256'] === 'string' &&
                typeof item['ext'] === 'string' &&
                typeof item['clientSessionId'] === 'string'
            ) {
                offlinePictures.push({
                    key: item['key'],
                    sha256: item['sha256'],
                    ext: item['ext'],
                    clientSessionId: item['clientSessionId']
                });
            }
        }
    }

    const envelope: OutboxEnvelope = {
        v: typeof parsed['v'] === 'number' ? parsed['v'] : 1,
        epoch: typeof parsed['epoch'] === 'number' ? parsed['epoch'] : 0,
        deviceId,
        seq: envSeq,
        localId: String(rawLocalId),
        relatedLocalId: parsed['relatedLocalId'] !== null && parsed['relatedLocalId'] !== undefined
            ? String(parsed['relatedLocalId'])
            : null,
        clientSessionId: typeof parsed['clientSessionId'] === 'string'
            ? parsed['clientSessionId']
            : String(payload['clientSessionId'] ?? ''),
        createdAt: typeof parsed['createdAt'] === 'number' && Number.isFinite(parsed['createdAt']) && parsed['createdAt'] > 0
            ? Math.floor(parsed['createdAt'])
            : nowSec,
        payloadHash: typeof parsed['payloadHash'] === 'string' ? parsed['payloadHash'] : '',
        payload
    };
    if (offlinePictures.length > 0) {
        envelope.offlinePictures = offlinePictures;
    }

    return envelope;
}

/**
 * 情形 B (fresh install recovery): rebuild local `outbox` rows for this device's still-present
 * bucket `outbox/<deviceId>/<seq>.json` envelopes.
 *
 * - Fetches and validates envelopes outside the transaction (deduped by `seq`), then applies all
 *   DB writes inside ONE `withTransaction`.
 * - Existing local `outbox.seq` rows are skipped and NEVER overwritten.
 * - Inserted rows use original `seq` and `local_id`, `epoch = opts.epoch` (current local epoch),
 *   `status = 'pushed'`, `pushed_once = 1`, `pending_confirm = 0`, `retry_count = 0`, `last_error = null`,
 *   `payload.pictureIds` forced to `[]`, `req_time_sec` from `payload.time` (Unix seconds).
 * - `offline_pictures_json` maps each `OfflinePictureRef` to a local `OfflinePictureLocalItem` shape
 *   `{ key, sha256, ext, clientSessionId, localPath: '', uploaded: true }` — note `uploaded` is the
 *   boolean `true` matching `OfflinePictureLocalItem.uploaded: boolean` in `protocol/types.ts`.
 * - Also raises `sync_state.max_issued_seq` via `MAX(max_issued_seq, maxSeenSeq)` (high-water only, never lowers).
 * - NEVER inserts into local `"transaction"` table (no fake `X1` temp rows -> local Σ unaffected).
 *
 * Returns the number of NEWLY inserted `outbox` rows.
 */
export async function rebuildOutboxFromBucket(
    driver: SqliteDriver,
    s3: BucketListGetS3,
    opts: { deviceId: string; epoch: number }
): Promise<number> {
    assertValidDeviceId(opts.deviceId);
    if (!Number.isInteger(opts.epoch) || opts.epoch < 0) {
        throw new Error(`Invalid epoch for rebuildOutboxFromBucket: ${String(opts.epoch)}`);
    }

    const listed = await s3.listObjects(outboxPrefix(opts.deviceId));
    const candidates: { key: string; seq: number }[] = [];
    for (const item of listed) {
        const parsed = parseOutboxKey(item.key);
        if (parsed && parsed.deviceId === opts.deviceId) {
            candidates.push({ key: item.key, seq: parsed.seq });
        }
    }
    candidates.sort((a, b) => (a.seq - b.seq) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    let maxSeenBucketSeq = 0;
    for (const cand of candidates) {
        if (cand.seq > maxSeenBucketSeq) {
            maxSeenBucketSeq = cand.seq;
        }
    }

    const nowSec = nowUnixSec();
    const bySeq = new Map<number, OutboxEnvelope>();
    for (const cand of candidates) {
        let res: Awaited<ReturnType<BucketListGetS3['getObject']>>;
        try {
            res = await s3.getObject(cand.key);
        } catch (err) {
            console.warn(`[seqRecovery] Failed to GET outbox object ${cand.key}; skipping this item:`, err);
            continue;
        }
        if (!res || !res.body) {
            continue;
        }

        const envelope = parseOutboxEnvelopeForDevice(UTF8_DECODER.decode(res.body), opts.deviceId, cand.seq, nowSec);
        if (envelope) {
            bySeq.set(envelope.seq, envelope);
        }
    }

    const orderedSeqs = Array.from(bySeq.keys()).sort((a, b) => a - b);

    return driver.withTransaction(async (tx) => {
        let insertedCount = 0;

        for (const seq of orderedSeqs) {
            const envelope = bySeq.get(seq);
            if (!envelope) {
                continue;
            }

            const existing = await tx.query<Record<string, unknown>>(
                'SELECT "seq" FROM "outbox" WHERE "seq" = ?',
                [seq]
            );
            if (existing.length > 0) {
                continue;
            }

            const payloadType = Number(envelope.payload['type']);
            const op = payloadType === 4 ? 'add_transfer' : 'add_transaction';
            const rawTime = Number(envelope.payload['time']);
            const reqTimeSec = Number.isInteger(rawTime) && rawTime >= 0 ? rawTime : 0;

            const payloadJson = JSON.stringify({ ...envelope.payload, pictureIds: [] });
            const offlinePicturesJson = envelope.offlinePictures && envelope.offlinePictures.length > 0
                ? JSON.stringify(envelope.offlinePictures.map(p => ({
                    key: p.key,
                    sha256: p.sha256,
                    ext: p.ext,
                    clientSessionId: p.clientSessionId,
                    localPath: '',
                    uploaded: true
                })))
                : null;
            const createdAt = envelope.createdAt > 0 ? envelope.createdAt : nowSec;

            await tx.run(
                'INSERT INTO "outbox" (' +
                '"seq", "epoch", "op", "local_id", "related_local_id", "client_session_id", "status", "pushed_once", ' +
                '"payload", "payload_hash", "req_time_sec", "offline_pictures_json", "last_error", "retry_count", ' +
                '"pending_confirm", "created_at", "updated_at"' +
                ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    envelope.seq,
                    opts.epoch,
                    op,
                    envelope.localId,
                    envelope.relatedLocalId,
                    envelope.clientSessionId,
                    'pushed',
                    1,
                    payloadJson,
                    envelope.payloadHash,
                    reqTimeSec,
                    offlinePicturesJson,
                    null,
                    0,
                    0,
                    createdAt,
                    nowSec
                ]
            );
            insertedCount++;
        }

        let maxFloor = maxSeenBucketSeq;
        for (const seq of orderedSeqs) {
            if (seq > maxFloor) {
                maxFloor = seq;
            }
        }
        if (maxFloor > 0) {
            await tx.run('INSERT OR IGNORE INTO "sync_state" ("id") VALUES (1)');
            await tx.run(
                'UPDATE "sync_state" SET "max_issued_seq" = MAX("max_issued_seq", ?), "updated_at" = ? WHERE "id" = 1',
                [maxFloor, nowSec]
            );
        }

        return insertedCount;
    });
}
