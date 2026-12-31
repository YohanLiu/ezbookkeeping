/**
 * Pull acks for this device from object storage and apply them in numeric `seq` order (task A18, §7.3 / D24).
 *
 * - Uses minimal structural `AckS3` so `S3Client` (A15) satisfies it without importing `s3Client.ts`.
 * - `listObjects(ackPrefix(deviceId))` is assumed to be fully paginated by the S3 client.
 * - Filters keys ending in `.json` that strictly parse via `parseAckKey` for `opts.deviceId`, sorts by
 *   numeric `seq` ascending, GETs each object (`null` = already deleted -> skipped without counting), parses
 *   JSON, and calls `applySingleAck`.
 * - Per-item isolation: EVERY item's `getObject` + decode + `JSON.parse` + `applySingleAck` is wrapped in its
 *   own `try/catch`; a single bad JSON object or failing re-key logs `console.warn` and never blocks larger seqs.
 * - Top-level `listObjects` failures are network/prefix-level failures and are intentionally allowed to reject
 *   (the caller's sync loop retries the whole round later).
 */

import type { SqliteDriver } from '../db/driver.ts';
import { ackPrefix, parseAckKey } from '../protocol/codec.ts';
import type { AckEnvelope } from '../protocol/types.ts';
import { applySingleAck } from './applyAck.ts';

export interface AckS3 {
    listObjects(prefix: string, opts?: { startAfter?: string }): Promise<{ key: string }[]>;
    getObject(key: string): Promise<{ body: Uint8Array } | null>;
}

export interface PullAcksSummary {
    rekeyed: number;
    skipped: number;
    failedMarked: number;
    ignored: number;
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

export async function pullAcks(
    driver: SqliteDriver,
    s3: AckS3,
    opts: { deviceId: string; onBalanceChanged?: () => void }
): Promise<PullAcksSummary> {
    const prefix = ackPrefix(opts.deviceId);
    const listed = await s3.listObjects(prefix);

    const candidates: { key: string; seq: number }[] = [];
    for (const item of listed) {
        const relKey = item?.key;
        if (typeof relKey !== 'string' || !relKey.endsWith('.json')) {
            continue;
        }
        if (!relKey.startsWith(prefix)) {
            continue;
        }
        const parsedKey = parseAckKey(relKey);
        if (!parsedKey || parsedKey.deviceId !== opts.deviceId) {
            continue;
        }
        candidates.push({ key: relKey, seq: parsedKey.seq });
    }

    // Numeric seq ascending (never rely on LIST / array order).
    candidates.sort((a, b) => a.seq - b.seq);

    const summary: PullAcksSummary = {
        rekeyed: 0,
        skipped: 0,
        failedMarked: 0,
        ignored: 0
    };

    for (const candidate of candidates) {
        try {
            const obj = await s3.getObject(candidate.key);
            if (!obj || !obj.body) {
                // Deleted between LIST and GET (e.g. confirmed & cleaned by daemon) — skip silently.
                continue;
            }
            const text = UTF8_DECODER.decode(obj.body);
            const parsed: unknown = JSON.parse(text);
            const outcome = await applySingleAck(driver, parsed as AckEnvelope, {
                onBalanceChanged: opts.onBalanceChanged
            });
            summary[outcome] = summary[outcome] + 1;
        } catch (err) {
            console.warn(`[pullAcks] Skipping ack key=${candidate.key} due to error:`, err);
        }
    }

    return summary;
}
