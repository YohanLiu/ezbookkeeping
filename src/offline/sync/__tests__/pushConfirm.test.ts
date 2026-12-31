import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../../db/driver.ts';
import { createTestDriverWithSchema } from '../../__tests__/helpers/node-sqlite.ts';
import type { ConfirmEnvelope } from '../../protocol/types.ts';
import { pushConfirm } from '../pushConfirm.ts';
import type { ConfirmS3 } from '../pushConfirm.ts';

const DEVICE_ID = 'phone-test-1';
const NOW_MS = 1_767_225_600_123;

interface OutboxStateRow {
    seq: number;
    status: string;
    pending_confirm: number;
}

const drivers: SqliteDriver[] = [];

async function makeDriver(bootstrapDone = 1, epoch = 1): Promise<SqliteDriver> {
    const driver = await createTestDriverWithSchema();
    drivers.push(driver);
    await driver.run('UPDATE "sync_state" SET "bootstrap_done" = ?, "epoch" = ? WHERE "id" = 1', [
        bootstrapDone,
        epoch
    ]);
    return driver;
}

async function insertOutboxRow(
    driver: SqliteDriver,
    seq: number,
    status: string,
    pendingConfirm: number,
    epoch = 1
): Promise<void> {
    await driver.run(
        'INSERT INTO "outbox" ("seq", "epoch", "local_id", "status", "payload", "pending_confirm") ' +
            'VALUES (?, ?, ?, ?, ?, ?)',
        [seq, epoch, `local-${seq}`, status, '{}', pendingConfirm]
    );
}

async function readOutboxState(driver: SqliteDriver): Promise<OutboxStateRow[]> {
    return driver.query<OutboxStateRow>(
        'SELECT "seq", "status", "pending_confirm" FROM "outbox" ORDER BY "seq"'
    );
}

function decodeEnvelope(body: Uint8Array | string): ConfirmEnvelope {
    const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
    return JSON.parse(text) as ConfirmEnvelope;
}

function makeRecordingS3(impl?: (key: string) => Promise<{ status: number; etag?: string }>): {
    s3: ConfirmS3;
    calls: { key: string; body: Uint8Array; opts?: { contentType?: string } }[];
} {
    const calls: { key: string; body: Uint8Array; opts?: { contentType?: string } }[] = [];
    return {
        calls,
        s3: {
            putObject: vi.fn(async (key: string, body: Uint8Array, opts?: { contentType?: string }) => {
                calls.push({ key, body, opts });
                if (impl) {
                    return impl(key);
                }
                return { status: 200, etag: '"etag"' };
            })
        }
    };
}

afterEach(async () => {
    while (drivers.length > 0) {
        const d = drivers.pop();
        await d?.close?.();
    }
});

describe('pushConfirm (A20)', () => {
    it('① never PUTs when there are no pending_confirm=1 rows', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 1, 'pushed', 0);
        const { s3 } = makeRecordingS3();

        const res = await pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS });

        expect(res).toEqual({ sent: false, ackedSeqs: [], ignoredSeqs: [] });
        expect(s3.putObject).toHaveBeenCalledTimes(0);
    });

    it('never PUTs when bootstrap_done !== 1 or only other-epoch rows are pending', async () => {
        const driver = await makeDriver(0, 1);
        await insertOutboxRow(driver, 1, 'acked', 1);
        const { s3 } = makeRecordingS3();

        expect(await pushConfirm(driver, s3, { deviceId: DEVICE_ID })).toEqual({
            sent: false,
            ackedSeqs: [],
            ignoredSeqs: []
        });
        expect(s3.putObject).toHaveBeenCalledTimes(0);

        await driver.run(
            'UPDATE "sync_state" SET "bootstrap_done" = 1, "epoch" = 3 WHERE "id" = 1'
        );
        await insertOutboxRow(driver, 2, 'acked', 1, 2);
        expect(await pushConfirm(driver, s3, { deviceId: DEVICE_ID })).toEqual({
            sent: false,
            ackedSeqs: [],
            ignoredSeqs: []
        });
        expect(s3.putObject).toHaveBeenCalledTimes(0);
    });

    it('never PUTs when matching rows have only intermediate statuses (both arrays empty)', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 3, 'pushed', 1);
        const { s3 } = makeRecordingS3();

        const res = await pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS });
        expect(res.sent).toBe(false);
        expect(s3.putObject).toHaveBeenCalledTimes(0);
        expect((await readOutboxState(driver))[0]?.pending_confirm).toBe(1);
    });

    it('② acked+failed -> ackedSeqs (sorted), abandoned -> ignoredSeqs, excludes pushed', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 30, 'acked', 1);
        await insertOutboxRow(driver, 10, 'failed', 1);
        await insertOutboxRow(driver, 20, 'abandoned', 1);
        await insertOutboxRow(driver, 40, 'pushed', 0);
        await insertOutboxRow(driver, 50, 'pushed', 1); // pending_confirm=1 but intermediate status
        const { s3, calls } = makeRecordingS3();

        const res = await pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS });

        expect(res).toEqual({ sent: true, ackedSeqs: [10, 30], ignoredSeqs: [20] });
        expect(calls).toHaveLength(1);
        expect(calls[0]?.opts).toEqual({ contentType: 'application/json' });
        const envelope = decodeEnvelope(calls[0]!.body);
        expect(envelope.v).toBe(1);
        expect(envelope.epoch).toBe(1);
        expect(envelope.deviceId).toBe(DEVICE_ID);
        expect(envelope.createdAt).toBe(Math.floor(NOW_MS / 1000));
        expect(envelope.ackedSeqs).toEqual([10, 30]);
        expect(envelope.ignoredSeqs).toEqual([20]);
        expect(envelope.ackedSeqs).not.toContain(40);
        expect(envelope.ackedSeqs).not.toContain(50);
        expect(envelope.ignoredSeqs).not.toContain(50);

        const state = await readOutboxState(driver);
        expect(state.map((r) => [r.seq, r.pending_confirm])).toEqual([
            [10, 0],
            [20, 0],
            [30, 0],
            [40, 0],
            [50, 1]
        ]);
    });

    it('omits empty ackedSeqs or ignoredSeqs keys from the envelope JSON', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 7, 'abandoned', 1);
        const { s3, calls } = makeRecordingS3();

        const res = await pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS });
        expect(res).toEqual({ sent: true, ackedSeqs: [], ignoredSeqs: [7] });

        const rawText = new TextDecoder().decode(calls[0]?.body);
        expect(rawText).not.toContain('ackedSeqs');
        expect(rawText).toContain('"ignoredSeqs":[7]');
        const parsed = decodeEnvelope(calls[0]!.body);
        expect('ackedSeqs' in parsed).toBe(false);
    });

    it('③ rejects when putObject rejects and keeps all pending_confirm = 1', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 1, 'acked', 1);
        await insertOutboxRow(driver, 2, 'abandoned', 1);
        const putObject = vi.fn(async () => {
            throw new Error('network down');
        });
        const s3: ConfirmS3 = { putObject };

        await expect(
            pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS })
        ).rejects.toThrow('network down');
        expect(putObject).toHaveBeenCalledTimes(1);
        for (const row of await readOutboxState(driver)) {
            expect(row.pending_confirm).toBe(1);
        }
    });

    it('rejects on non-2xx resolved status and keeps all pending_confirm = 1', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 1, 'acked', 1);
        const { s3 } = makeRecordingS3(async () => ({ status: 503 }));

        await expect(
            pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS })
        ).rejects.toThrow(/503/);
        expect((await readOutboxState(driver))[0]?.pending_confirm).toBe(1);
    });

    it('④ status change in flight (failed -> pending) keeps pending_confirm=1 for that seq only', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 11, 'failed', 1);
        await insertOutboxRow(driver, 12, 'acked', 1);
        await insertOutboxRow(driver, 13, 'abandoned', 1);

        const { s3 } = makeRecordingS3(async () => {
            await driver.run('UPDATE "outbox" SET "status" = ? WHERE "seq" = ?', ['pending', 11]);
            return { status: 200 };
        });

        const res = await pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS });
        expect(res).toEqual({ sent: true, ackedSeqs: [11, 12], ignoredSeqs: [13] });

        const state = await readOutboxState(driver);
        expect(state.map((r) => [r.seq, r.status, r.pending_confirm])).toEqual([
            [11, 'pending', 1],
            [12, 'acked', 0],
            [13, 'abandoned', 0]
        ]);
    });

    it('⑤ two PUT keys match confirm/<dev>/<13 digits>-<4 alnum>.json and differ', async () => {
        const driver = await makeDriver();
        await insertOutboxRow(driver, 1, 'acked', 1);
        const { s3, calls } = makeRecordingS3();

        await pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS });
        // Second round: row 1 re-confirmed (e.g. ack redelivered), force same timestamp ms.
        await insertOutboxRow(driver, 2, 'failed', 1);
        await pushConfirm(driver, s3, { deviceId: DEVICE_ID, nowMs: () => NOW_MS });

        expect(calls).toHaveLength(2);
        const pattern = new RegExp(`^confirm/${DEVICE_ID}/\\d{13}-[A-Za-z0-9]{4}\\.json$`);
        for (const call of calls) {
            expect(call.key).toMatch(pattern);
            expect(call.key.endsWith('.json')).toBe(true);
        }
        expect(calls[0]?.key).not.toBe(calls[1]?.key);
    });
});
