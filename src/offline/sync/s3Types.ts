/**
 * S3 client types and relative key helpers (task A15, contract §2.1 and §2.3).
 *
 * Key invariant: EVERY `key` / `prefix` / `startAfter` passed to `S3Client` methods and EVERY `item.key`
 * returned by `listObjects` is a RELATIVE key WITHOUT `rootPrefix` (default `rootPrefix` = `'ebk-sync/v1'`).
 * The client prepends `<rootPrefix>/` internally on requests and strips `<rootPrefix>/` from LIST results.
 *
 * Error contract:
 * - Non-2xx HTTP responses throw `S3Error` with `.status` (HTTP status), `.code` (XML `<Code>` when present)
 *   and `.snippet` (short redacted body excerpt when present).
 * - In particular `putObject` with `If-Match` / `If-None-Match` on precondition failure (HTTP 412) throws
 *   `S3Error` with `status === 412` (check via `err instanceof S3Error`, `isS3StatusError(err, 412)`, or
 *   `err.status === 412`); network/transport failures reject with the original non-S3Error exception.
 * - `S3Error` and `isS3StatusError` are exported from BOTH `./s3Types.ts` and `./s3Client.ts` (same class).
 */

import type { HttpTransport } from '../platform/ports.ts';

export type { HttpTransport } from '../platform/ports.ts';
export { DEFAULT_ROOT_PREFIX } from '../protocol/types.ts';

// Relative key builders / prefixes (§2.1) re-exported for S3 callers' convenience.
export {
    MANIFEST_KEY,
    DAEMON_STATE_KEY,
    manifestKey,
    daemonStateKey,
    deviceStateKey,
    deviceStatePrefix,
    outboxKey,
    relOutboxKey,
    outboxPrefix,
    ackKey,
    ackPrefix,
    confirmKey,
    confirmPrefix,
    changesKey,
    changesPrefix,
    bootstrapKey,
    bootstrapPrefix,
    stagingPictureKey,
    stagingPicturePrefix
} from '../protocol/codec.ts';

/** Exact §2.3 S3 client interface (all keys are relative keys WITHOUT `rootPrefix`). */
export interface S3Client {
    putObject(
        key: string,
        body: Uint8Array | string,
        opts?: { contentType?: string; ifMatch?: string; ifNoneMatch?: string }
    ): Promise<{ status: number; etag?: string }>;
    getObject(
        key: string,
        opts?: { ifNoneMatch?: string }
    ): Promise<{ body: Uint8Array; etag?: string; notModified?: boolean } | null>;
    deleteObject(key: string): Promise<void>;
    listObjects(prefix: string, opts?: { startAfter?: string }): Promise<{ key: string }[]>;
}

/** Configuration for `createS3Client` (A15). */
export interface S3ClientConfig {
    /** S3 endpoint URL, e.g. `'https://s3.cn-south-1.qiniucs.com'` (trailing `/` or base path allowed). */
    endpoint: string;
    /** Signing region, e.g. `'cn-south-1'` (falls back to `'us-east-1'` when empty). */
    region: string;
    /** S3 space / bucket name. */
    bucket: string;
    accessKey: string;
    secretKey: string;
    /**
     * Bucket root prefix prepended to every relative key (leading/trailing `/` trimmed).
     * Defaults to `'ebk-sync/v1'` when omitted (`undefined`). Pass `''` explicitly to use bucket root.
     */
    rootPrefix?: string;
    /** Path-style URLs (`https://host/bucket/key`) by default (`true`); `false` uses virtual-host style. */
    usePathStyle?: boolean;
    /** Injected HTTP transport (defaults to `fetch` bound to `globalThis`). */
    transport?: HttpTransport;
    /** Optional clock injection for deterministic `x-amz-date` / signatures in tests (default `() => new Date()`). */
    now?: () => Date;
}

/** Error thrown for non-2xx S3 responses (other than statuses handled specially by a method). */
export class S3Error extends Error {
    status: number;
    code?: string;
    snippet?: string;

    constructor(status: number, message?: string, code?: string, snippet?: string) {
        super(message ?? `S3 request failed with HTTP status ${status}`);
        this.name = 'S3Error';
        this.status = status;
        if (code !== undefined && code !== '') {
            this.code = code;
        }
        if (snippet !== undefined && snippet !== '') {
            this.snippet = snippet;
        }
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/** Type guard checking whether an error is an S3 HTTP status error with the given `status` (e.g. `412`). */
export function isS3StatusError(err: unknown, status: number): boolean {
    if (err instanceof S3Error) {
        return err.status === status;
    }
    return typeof err === 'object' && err !== null && (err as Record<string, unknown>)['status'] === status;
}
