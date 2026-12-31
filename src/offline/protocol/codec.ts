/**
 * Canonical JSON, SHA-256, row identity / replay-ref codecs, and §2.1 relative key helpers (A01).
 *
 * Cross-end invariants (TS ↔ Go):
 * - `canonicalJson` sorts object keys with JS default `.sort()`, emits no whitespace, keeps array order,
 *   serializes strings via `JSON.stringify` (never escapes `<`, `>`, `&` or non-ASCII UTF-8), and prints
 *   finite numbers via `String(n)` (safe integers have no `.0`; `NaN`/`Infinity` throw `TypeError`).
 *   Unsupported values (`undefined` at top level or inside arrays, `function`, `symbol`, `bigint`) throw
 *   `TypeError`; `undefined`-valued object properties are omitted; circular references throw `TypeError`.
 * - All bucket keys in this file are RELATIVE keys (they never include `rootPrefix`). Clients prepend
 *   `<rootPrefix>/` on the wire and strip `<rootPrefix>/` from LIST results before calling these parsers.
 */

// ---------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------

/**
 * Serialize a JSON-compatible value deterministically (canonical JSON).
 *
 * Deterministic unsupported-input policy:
 * - `undefined` object values are omitted (same as `JSON.stringify`).
 * - `undefined` array elements (including sparse holes), top-level `undefined`, `function`, `symbol`,
 *   and `bigint` values throw `TypeError`.
 * - Non-finite numbers (`NaN`, `Infinity`, `-Infinity`) and circular references throw `TypeError`.
 */
export function canonicalJson(v: unknown): string {
    return serializeCanonical(v, new Set<object>());
}

function serializeCanonical(v: unknown, ancestors: Set<object>): string {
    if (v === null) {
        return 'null';
    }
    switch (typeof v) {
        case 'boolean':
            return v ? 'true' : 'false';
        case 'number':
            if (!Number.isFinite(v)) {
                throw new TypeError('canonicalJson: non-finite number is not supported');
            }
            return String(v);
        case 'string':
            return JSON.stringify(v);
        case 'object': {
            if (ancestors.has(v)) {
                throw new TypeError('canonicalJson: circular reference is not supported');
            }
            ancestors.add(v);
            try {
                if (Array.isArray(v)) {
                    const items: string[] = [];
                    for (let i = 0; i < v.length; i++) {
                        items.push(serializeCanonical(v[i], ancestors));
                    }
                    return '[' + items.join(',') + ']';
                }
                const obj = v as Record<string, unknown>;
                const keys = Object.keys(obj).sort();
                const parts: string[] = [];
                for (const key of keys) {
                    const value = obj[key];
                    if (value === undefined) {
                        continue;
                    }
                    parts.push(JSON.stringify(key) + ':' + serializeCanonical(value, ancestors));
                }
                return '{' + parts.join(',') + '}';
            } finally {
                ancestors.delete(v);
            }
        }
        default:
            throw new TypeError('canonicalJson: unsupported value type ' + typeof v);
    }
}

// ---------------------------------------------------------------------------
// SHA-256 (pure synchronous + WebCrypto async)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure synchronous SHA-256 returning lowercase hex.
 * No Node `crypto` dependency and no async work, so it is safe inside synchronous SQLite transactions
 * and in browser / Capacitor WebView. Strings are UTF-8 encoded via `TextEncoder`.
 */
export function sha256HexSync(input: Uint8Array | string): string {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const h = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);

    const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 0x80;

    const bitLenHi = Math.floor(bytes.length / 0x20000000) >>> 0;
    const bitLenLo = (bytes.length << 3) >>> 0;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLength - 8, bitLenHi, false);
    view.setUint32(paddedLength - 4, bitLenLo, false);

    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const w15 = w[i - 15]!;
            const w2 = w[i - 2]!;
            const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
            const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
            w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
        }

        let a = h[0]!;
        let b = h[1]!;
        let c = h[2]!;
        let d = h[3]!;
        let e = h[4]!;
        let f = h[5]!;
        let g = h[6]!;
        let hh = h[7]!;

        for (let i = 0; i < 64; i++) {
            const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const temp1 = (hh + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
            const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (s0 + maj) >>> 0;

            hh = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }

        h[0] = (h[0]! + a) >>> 0;
        h[1] = (h[1]! + b) >>> 0;
        h[2] = (h[2]! + c) >>> 0;
        h[3] = (h[3]! + d) >>> 0;
        h[4] = (h[4]! + e) >>> 0;
        h[5] = (h[5]! + f) >>> 0;
        h[6] = (h[6]! + g) >>> 0;
        h[7] = (h[7]! + hh) >>> 0;
    }

    let hex = '';
    for (let i = 0; i < 8; i++) {
        hex += (h[i]! >>> 0).toString(16).padStart(8, '0');
    }
    return hex;
}

/** Async SHA-256 via WebCrypto `crypto.subtle.digest('SHA-256', ...)`, returning lowercase hex. */
export async function sha256Hex(input: Uint8Array | string): Promise<string> {
    const bytes = typeof input === 'string'
        ? new TextEncoder().encode(input)
        : new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const view = new DataView(digest);
    let hex = '';
    for (let i = 0; i < view.byteLength; i++) {
        hex += view.getUint8(i).toString(16).padStart(2, '0');
    }
    return hex;
}

// ---------------------------------------------------------------------------
// Row identity & replay references
// ---------------------------------------------------------------------------

export const ROW_IDENTITY_SEPARATOR = '\u0000';

export interface RowIdentity {
    table: string;
    recordId: string;
}

/** Row identity key `table + '\u0000' + recordId` (matches Go `snapshot.RowKey` / `RowKey(table, recordID)`). */
export function rowIdentityKey(table: string, recordId: string): string {
    return table + ROW_IDENTITY_SEPARATOR + recordId;
}

/**
 * Inverse of `rowIdentityKey`: splits at the FIRST `\u0000` so `recordId` may itself contain `\u0000`.
 * Returns `null` when the separator is missing or `table` is empty.
 */
export function parseRowIdentityKey(key: string): RowIdentity | null {
    if (typeof key !== 'string') {
        return null;
    }
    const idx = key.indexOf(ROW_IDENTITY_SEPARATOR);
    if (idx <= 0) {
        return null;
    }
    return {
        table: key.slice(0, idx),
        recordId: key.slice(idx + 1),
    };
}

/** Alias of `rowIdentityKey` (Go naming alignment). */
export const rowKey = rowIdentityKey;
/** Alias of `parseRowIdentityKey` (Go naming alignment). */
export const parseRowKey = parseRowIdentityKey;

export interface ParsedReplayRef {
    dev: string;
    seq: number;
    hold: boolean;
}

const REPLAY_SEQ_RE = /^[1-9]\d*$/;

/**
 * Parse `<dev>:<seq>` or `hold:<dev>:<seq>`.
 * - `dev` must be non-empty and contain no `:`.
 * - `seq` must be canonical decimal digits with value > 0 and a safe integer (`Number.isSafeInteger`).
 * Returns `{ dev, seq, hold }` or `null` for any malformed input.
 */
export function parseReplayRef(ref: string): ParsedReplayRef | null {
    if (typeof ref !== 'string' || ref.length === 0) {
        return null;
    }
    const hold = ref.startsWith('hold:');
    const body = hold ? ref.slice(5) : ref;
    const sep = body.indexOf(':');
    if (sep <= 0 || sep !== body.lastIndexOf(':')) {
        return null;
    }
    const dev = body.slice(0, sep);
    const seqStr = body.slice(sep + 1);
    if (!REPLAY_SEQ_RE.test(seqStr)) {
        return null;
    }
    const seq = Number(seqStr);
    if (!Number.isSafeInteger(seq) || seq <= 0) {
        return null;
    }
    return { dev, seq, hold };
}

// ---------------------------------------------------------------------------
// §2.1 Relative key builders (all return relative keys WITHOUT `rootPrefix`)
// ---------------------------------------------------------------------------

/** True iff `deviceId` is non-empty and contains only `[A-Za-z0-9_-]` (forbids `:` and `/`). */
export function validateDeviceId(deviceId: string): boolean {
    return typeof deviceId === 'string' && /^[A-Za-z0-9_-]+$/.test(deviceId);
}

function assertValidDeviceId(deviceId: string): void {
    if (!validateDeviceId(deviceId)) {
        throw new Error('Invalid deviceId (must match [A-Za-z0-9_-]+ and contain no ":" or "/"): ' + String(deviceId));
    }
}

function formatSeq12(value: number, name: string, allowZero: boolean): string {
    const min = allowZero ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < min || value > 999_999_999_999) {
        throw new RangeError(`${name} must be a safe integer in [${min}, 999999999999]: ${String(value)}`);
    }
    return String(value).padStart(12, '0');
}

function formatTsMs13(tsMs: number): string {
    if (!Number.isSafeInteger(tsMs) || tsMs < 1_000_000_000_000 || tsMs > 9_999_999_999_999) {
        throw new RangeError(`tsMs must be a 13-digit integer (Unix ms): ${String(tsMs)}`);
    }
    return String(tsMs);
}

function assertRand4(rand4: string): void {
    if (typeof rand4 !== 'string' || !/^[A-Za-z0-9]{4}$/.test(rand4)) {
        throw new Error('rand4 must be exactly 4 alphanumeric characters: ' + String(rand4));
    }
}

/** Fixed relative key of the protocol manifest: `'manifest.json'`. */
export const MANIFEST_KEY = 'manifest.json';
/** Fixed relative key of daemon high-water state: `'daemon_state.json'`. */
export const DAEMON_STATE_KEY = 'daemon_state.json';

/** Relative key of `manifest.json`. */
export function manifestKey(): string {
    return MANIFEST_KEY;
}

/** Relative key of `daemon_state.json`. */
export function daemonStateKey(): string {
    return DAEMON_STATE_KEY;
}

/** Relative key `device_state/<deviceId>.json`. */
export function deviceStateKey(deviceId: string): string {
    assertValidDeviceId(deviceId);
    return `device_state/${deviceId}.json`;
}

/** Relative prefix `'device_state/'`. */
export function deviceStatePrefix(): string {
    return 'device_state/';
}

/** Relative key `outbox/<deviceId>/<seq:12>.json` (`seq > 0`). */
export function outboxKey(deviceId: string, seq: number): string {
    assertValidDeviceId(deviceId);
    return `outbox/${deviceId}/${formatSeq12(seq, 'seq', false)}.json`;
}

/** Alias of `outboxKey` (same relative `outbox/<deviceId>/<seq:12>.json` key). */
export function relOutboxKey(deviceId: string, seq: number): string {
    return outboxKey(deviceId, seq);
}

/**
 * Relative prefix `outbox/` when `deviceId` is omitted, or `outbox/<deviceId>/` when provided.
 * Device prefixes end with `'/'` so LIST never mixes devices (`dev-1` vs `dev-10`).
 */
export function outboxPrefix(deviceId?: string): string {
    if (deviceId === undefined) {
        return 'outbox/';
    }
    assertValidDeviceId(deviceId);
    return `outbox/${deviceId}/`;
}

/** Relative key `acks/<deviceId>/<seq:12>.json` (`seq > 0`). */
export function ackKey(deviceId: string, seq: number): string {
    assertValidDeviceId(deviceId);
    return `acks/${deviceId}/${formatSeq12(seq, 'seq', false)}.json`;
}

/**
 * Relative prefix `acks/` when `deviceId` is omitted, or `acks/<deviceId>/` when provided
 * (device prefix ends with `'/'`).
 */
export function ackPrefix(deviceId?: string): string {
    if (deviceId === undefined) {
        return 'acks/';
    }
    assertValidDeviceId(deviceId);
    return `acks/${deviceId}/`;
}

/** Relative key `confirm/<deviceId>/<tsMs:13>-<rand4>.json`. */
export function confirmKey(deviceId: string, tsMs: number, rand4: string): string {
    assertValidDeviceId(deviceId);
    assertRand4(rand4);
    return `confirm/${deviceId}/${formatTsMs13(tsMs)}-${rand4}.json`;
}

/**
 * Relative prefix `confirm/` when `deviceId` is omitted, or `confirm/<deviceId>/` when provided
 * (device prefix ends with `'/'`).
 */
export function confirmPrefix(deviceId?: string): string {
    if (deviceId === undefined) {
        return 'confirm/';
    }
    assertValidDeviceId(deviceId);
    return `confirm/${deviceId}/`;
}

/** Relative key `changes/<batchSeq:12>-<tsMs:13>.json` (`batchSeq >= 0`). */
export function changesKey(batchSeq: number, tsMs: number): string {
    return `changes/${formatSeq12(batchSeq, 'batchSeq', true)}-${formatTsMs13(tsMs)}.json`;
}

/** Relative prefix `'changes/'`. */
export function changesPrefix(): string {
    return 'changes/';
}

/** Relative key `snapshot/bootstrap-<tsMs:13>.json.gz` (`Content-Type: application/gzip`). */
export function bootstrapKey(tsMs: number): string {
    return `snapshot/bootstrap-${formatTsMs13(tsMs)}.json.gz`;
}

/** Relative prefix `'snapshot/'`. */
export function bootstrapPrefix(): string {
    return 'snapshot/';
}

/** Relative key `staging_pictures/<deviceId>/<uuid>.<ext>` (`ext` without leading dot). */
export function stagingPictureKey(deviceId: string, uuid: string, ext: string): string {
    assertValidDeviceId(deviceId);
    if (typeof uuid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(uuid)) {
        throw new Error('uuid must be non-empty [A-Za-z0-9_-]+: ' + String(uuid));
    }
    if (typeof ext !== 'string' || !/^[A-Za-z0-9]{1,16}$/.test(ext)) {
        throw new Error('ext must be 1-16 alphanumeric characters without leading dot: ' + String(ext));
    }
    return `staging_pictures/${deviceId}/${uuid}.${ext}`;
}

/**
 * Relative prefix `staging_pictures/` when `deviceId` is omitted, or `staging_pictures/<deviceId>/`
 * when provided (device prefix ends with `'/'`).
 */
export function stagingPicturePrefix(deviceId?: string): string {
    if (deviceId === undefined) {
        return 'staging_pictures/';
    }
    assertValidDeviceId(deviceId);
    return `staging_pictures/${deviceId}/`;
}

// ---------------------------------------------------------------------------
// §2.1 Strict parsers (operate on RELATIVE keys only; return `null` on mismatch)
// ---------------------------------------------------------------------------

const SEQ_KEY_PART = '(\\d{12})';
const TS_KEY_PART = '(\\d{13})';
const DEV_KEY_PART = '([A-Za-z0-9_-]+)';

const OUTBOX_KEY_RE = new RegExp(`^outbox/${DEV_KEY_PART}/${SEQ_KEY_PART}\\.json$`);
const ACK_KEY_RE = new RegExp(`^acks/${DEV_KEY_PART}/${SEQ_KEY_PART}\\.json$`);
const CONFIRM_KEY_RE = new RegExp(`^confirm/${DEV_KEY_PART}/${TS_KEY_PART}-([A-Za-z0-9]{4})\\.json$`);
const CHANGES_KEY_RE = new RegExp(`^changes/${SEQ_KEY_PART}-${TS_KEY_PART}\\.json$`);
const DEVICE_STATE_KEY_RE = new RegExp(`^device_state/${DEV_KEY_PART}\\.json$`);
const BOOTSTRAP_KEY_RE = new RegExp(`^snapshot/bootstrap-${TS_KEY_PART}\\.json\\.gz$`);
const STAGING_PICTURE_KEY_RE = new RegExp(`^staging_pictures/${DEV_KEY_PART}/([A-Za-z0-9_-]+)\\.([A-Za-z0-9]{1,16})$`);

export interface ParsedSeqKey {
    deviceId: string;
    seq: number;
}

function parseDeviceSeqKey(relKey: string, re: RegExp): ParsedSeqKey | null {
    if (typeof relKey !== 'string') {
        return null;
    }
    const m = re.exec(relKey);
    if (!m) {
        return null;
    }
    const deviceId = m[1]!;
    const seq = Number(m[2]!);
    if (!Number.isSafeInteger(seq) || seq <= 0) {
        return null;
    }
    return { deviceId, seq };
}

/** Strictly parse `outbox/<deviceId>/<seq:12>.json` (`seq > 0`); `null` on any mismatch. */
export function parseOutboxKey(relKey: string): ParsedSeqKey | null {
    return parseDeviceSeqKey(relKey, OUTBOX_KEY_RE);
}

/** Strictly parse `acks/<deviceId>/<seq:12>.json` (`seq > 0`); `null` on any mismatch. */
export function parseAckKey(relKey: string): ParsedSeqKey | null {
    return parseDeviceSeqKey(relKey, ACK_KEY_RE);
}

export interface ParsedConfirmKey {
    deviceId: string;
    tsMs: number;
    rand4: string;
}

/** Strictly parse `confirm/<deviceId>/<tsMs:13>-<rand4>.json`; `null` on any mismatch. */
export function parseConfirmKey(relKey: string): ParsedConfirmKey | null {
    if (typeof relKey !== 'string') {
        return null;
    }
    const m = CONFIRM_KEY_RE.exec(relKey);
    if (!m) {
        return null;
    }
    return {
        deviceId: m[1]!,
        tsMs: Number(m[2]!),
        rand4: m[3]!,
    };
}

export interface ParsedChangesKey {
    batchSeq: number;
    tsMs: number;
    /** Full relative key (equal to the input `relKey`, for direct use as cursor `lastChangesKey`). */
    key: string;
}

/**
 * Strictly parse `changes/<batchSeq:12>-<tsMs:13>.json` and return `{ batchSeq, tsMs, key }`.
 * `key` is the full relative key (per P02 contract) so callers can use it directly as `start-after` cursor.
 */
export function parseChangesKey(relKey: string): ParsedChangesKey | null {
    if (typeof relKey !== 'string') {
        return null;
    }
    const m = CHANGES_KEY_RE.exec(relKey);
    if (!m) {
        return null;
    }
    const batchSeq = Number(m[1]!);
    const tsMs = Number(m[2]!);
    if (!Number.isSafeInteger(batchSeq) || !Number.isSafeInteger(tsMs)) {
        return null;
    }
    return { batchSeq, tsMs, key: relKey };
}

/** Strictly parse `device_state/<deviceId>.json`; `null` on any mismatch. */
export function parseDeviceStateKey(relKey: string): { deviceId: string } | null {
    if (typeof relKey !== 'string') {
        return null;
    }
    const m = DEVICE_STATE_KEY_RE.exec(relKey);
    if (!m) {
        return null;
    }
    return { deviceId: m[1]! };
}

/** Strictly parse `snapshot/bootstrap-<tsMs:13>.json.gz`; `null` on any mismatch. */
export function parseBootstrapKey(relKey: string): { tsMs: number; key: string } | null {
    if (typeof relKey !== 'string') {
        return null;
    }
    const m = BOOTSTRAP_KEY_RE.exec(relKey);
    if (!m) {
        return null;
    }
    const tsMs = Number(m[1]!);
    if (!Number.isSafeInteger(tsMs)) {
        return null;
    }
    return { tsMs, key: relKey };
}

export interface ParsedStagingPictureKey {
    deviceId: string;
    uuid: string;
    ext: string;
}

/** Strictly parse `staging_pictures/<deviceId>/<uuid>.<ext>`; `null` on any mismatch. */
export function parseStagingPictureKey(relKey: string): ParsedStagingPictureKey | null {
    if (typeof relKey !== 'string') {
        return null;
    }
    const m = STAGING_PICTURE_KEY_RE.exec(relKey);
    if (!m) {
        return null;
    }
    return {
        deviceId: m[1]!,
        uuid: m[2]!,
        ext: m[3]!,
    };
}
