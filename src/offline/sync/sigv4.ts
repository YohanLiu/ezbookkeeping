/**
 * AWS Signature Version 4 for S3 via WebCrypto (`crypto.subtle` HMAC-SHA256) — task A15.
 *
 * Cross-end conventions match Go `sync-daemon/internal/s3/sigv4.go` byte-for-byte:
 * - RFC 3986 percent-encoding with UPPERCASE hex and ONLY unreserved bytes (`A-Za-z0-9-._~`)
 *   left literal (`!'()*` are percent-encoded, space is `%20` never `+`, `/` encoded in query
 *   keys/values and preserved as path separator).
 * - Canonical URI path is already RFC 3986-encoded segment-by-segment (pass raw paths through
 *   `encodeCanonicalPath` first; `buildCanonicalRequest` / `createSigV4Headers` do NOT double-encode
 *   `canonicalPath` / `canonicalUri`).
 * - Canonical query sorts by encoded key, then encoded value (`key=value` joined by `&`).
 * - Signed headers default to `host`, non-blank `content-type` / `content-md5`, and every `x-amz-*`
 *   header present (`host`, `x-amz-content-sha256`, `x-amz-date` always present when signed here).
 * - Header values have leading/trailing whitespace stripped and internal whitespace runs collapsed
 *   to a single space (AWS `Strings.Fields` normalization).
 *
 * Runtime requirement: WebCrypto `crypto.subtle` needs a secure context (`https://localhost` Capacitor
 * WebView, or `http://localhost` / HTTPS). Without `crypto.subtle` all async helpers reject/throw a clear Error.
 */

export type QueryParams = Record<string, string | string[]> | Array<[string, string]>;

export interface BuildCanonicalRequestInput {
    method: string;
    /** Already RFC 3986-encoded canonical URI path (leading `/`; use `encodeCanonicalPath` for raw paths). */
    canonicalPath: string;
    queryParams?: QueryParams;
    headers?: Record<string, string>;
    payloadSha256Hex: string;
    /** Optional explicit signed header list (normalized to lowercase and sorted). */
    signedHeaders?: string[];
}

export interface SigV4SignInput {
    accessKey: string;
    secretKey: string;
    region: string;
    /** Defaults to `'s3'`. */
    service?: string;
    method: string;
    /** Already RFC 3986-encoded canonical URI path (use `encodeCanonicalPath` on raw paths). */
    canonicalUri: string;
    queryParams?: QueryParams;
    /** Extra request headers (e.g. `Content-Type`); `host` may be supplied here or via `host` field. */
    headers?: Record<string, string>;
    /** Explicit host header value (including non-default `:port`), e.g. from `new URL(url).host`. */
    host?: string;
    /** Exact payload bytes sent on the wire (string encoded as UTF-8); defaults to empty bytes. */
    body?: Uint8Array | string;
    /** Clock injection for deterministic signatures; defaults to `new Date()`. */
    now?: Date;
}

const SIGV4_ALGORITHM = 'AWS4-HMAC-SHA256';
const SIGV4_TERMINATOR = 'aws4_request';
const DEFAULT_S3_SERVICE = 's3';
const DEFAULT_S3_REGION = 'us-east-1';
const UPPER_HEX = '0123456789ABCDEF';
const XML_SAFE_TEXT_ENCODER = new TextEncoder();

function getSubtleCrypto(): SubtleCrypto {
    const cryptoObj = globalThis.crypto;
    if (!cryptoObj || !cryptoObj.subtle) {
        throw new Error(
            'AWS SigV4 requires WebCrypto crypto.subtle, which is only available in a secure context ' +
            '(use the https://localhost WebView origin or localhost / https:// endpoint origin).'
        );
    }
    return cryptoObj.subtle;
}

/** Copy bytes into a fresh `Uint8Array` backed by a fresh `ArrayBuffer` (satisfies TS 5.7+/6 `BufferSource`). */
function copyBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(bytes.byteLength);
    out.set(bytes);
    return out;
}

function toUtf8Bytes(value: string): Uint8Array<ArrayBuffer> {
    return XML_SAFE_TEXT_ENCODER.encode(value);
}

/** Lowercase hex string of raw bytes. */
export function bytesToHex(u8: Uint8Array): string {
    let out = '';
    for (let i = 0; i < u8.length; i++) {
        out += (u8[i] ?? 0).toString(16).padStart(2, '0');
    }
    return out;
}

/** HMAC-SHA256 via WebCrypto `crypto.subtle` (`importKey` → `sign`). */
export async function hmacSha256(key: Uint8Array, data: string | Uint8Array): Promise<Uint8Array> {
    const subtle = getSubtleCrypto();
    const cryptoKey = await subtle.importKey(
        'raw',
        copyBufferSource(key),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const dataBytes = typeof data === 'string' ? toUtf8Bytes(data) : copyBufferSource(data);
    const signature = await subtle.sign('HMAC', cryptoKey, dataBytes);
    return new Uint8Array(signature);
}

/** SHA-256 via WebCrypto `crypto.subtle.digest`, returning lowercase hex. */
export async function sha256HexWebCrypto(data: Uint8Array | string): Promise<string> {
    const subtle = getSubtleCrypto();
    const bytes = typeof data === 'string' ? toUtf8Bytes(data) : copyBufferSource(data);
    const digest = await subtle.digest('SHA-256', bytes);
    return bytesToHex(new Uint8Array(digest));
}

function isUnreservedByte(c: number): boolean {
    return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) ||
        c === 0x2d || c === 0x5f || c === 0x2e || c === 0x7e;
}

/** Strict RFC 3986 percent-encoding (UTF-8 bytes, uppercase hex, no `+` for space). */
export function rfc3986Encode(value: string): string {
    const bytes = toUtf8Bytes(value);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i] ?? 0;
        if (isUnreservedByte(c)) {
            out += String.fromCharCode(c);
        } else {
            out += '%' + UPPER_HEX.charAt(c >>> 4) + UPPER_HEX.charAt(c & 0x0f);
        }
    }
    return out;
}

/**
 * Encode a raw path segment-by-segment (strict RFC 3986 per segment), preserving `/` separators,
 * leading/trailing slashes and dot segments. Empty path becomes `'/'`.
 */
export function encodeCanonicalPath(rawPath: string): string {
    let path = rawPath === '' ? '/' : rawPath;
    if (!path.startsWith('/')) {
        path = '/' + path;
    }
    return path.split('/').map(rfc3986Encode).join('/');
}

function toQueryPairs(queryParams?: QueryParams): Array<[string, string]> {
    if (queryParams === undefined) {
        return [];
    }
    if (Array.isArray(queryParams)) {
        return queryParams.map(pair => [String(pair[0]), String(pair[1])]);
    }
    const pairs: Array<[string, string]> = [];
    for (const [key, rawValue] of Object.entries(queryParams)) {
        if (Array.isArray(rawValue)) {
            if (rawValue.length === 0) {
                pairs.push([key, '']);
            } else {
                for (const value of rawValue) {
                    pairs.push([key, String(value)]);
                }
            }
        } else {
            pairs.push([key, String(rawValue)]);
        }
    }
    return pairs;
}

/**
 * Build canonical query string: strict RFC 3986 encode key & value, sort by encoded key then encoded
 * value, join as `key=value` with `&` (empty value still `key=`). Spaces are `%20`, `/` is `%2F`.
 */
export function encodeCanonicalQuery(queryParams?: QueryParams): string {
    const encoded = toQueryPairs(queryParams).map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)] as [string, string]);
    encoded.sort((a, b) => {
        if (a[0] < b[0]) {
            return -1;
        }
        if (a[0] > b[0]) {
            return 1;
        }
        if (a[1] < b[1]) {
            return -1;
        }
        if (a[1] > b[1]) {
            return 1;
        }
        return 0;
    });
    return encoded.map(([k, v]) => `${k}=${v}`).join('&');
}

function normalizeHeaderValue(value: string): string {
    return value.trim().replace(/\s+/g, ' ');
}

function toLowerHeaderMap(headers?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) {
        return out;
    }
    for (const [name, value] of Object.entries(headers)) {
        if (value !== undefined) {
            out[name.toLowerCase()] = normalizeHeaderValue(String(value));
        }
    }
    return out;
}

function defaultSignedHeaderNames(lowerHeaders: Record<string, string>): string[] {
    const names = new Set<string>(['host']);
    for (const name of Object.keys(lowerHeaders)) {
        if (name.startsWith('x-amz-')) {
            names.add(name);
        } else if ((name === 'content-type' || name === 'content-md5') && (lowerHeaders[name] ?? '').trim() !== '') {
            names.add(name);
        }
    }
    return Array.from(names).sort();
}

function normalizeCanonicalUri(canonicalPath: string): string {
    const path = canonicalPath === '' ? '/' : canonicalPath;
    return path.startsWith('/') ? path : '/' + path;
}

/**
 * Pure SigV4 canonical request builder. `canonicalPath` must already be RFC 3986-encoded (it is not
 * re-encoded here); `queryParams` are RFC 3986-encoded and sorted per SigV4 rules. Header signature covers
 * `host`, non-blank `content-type`/`content-md5` and all `x-amz-*` headers unless `signedHeaders` is given.
 */
export function buildCanonicalRequest(input: BuildCanonicalRequestInput): { canonicalRequest: string; signedHeaders: string } {
    const lowerHeaders = toLowerHeaderMap(input.headers);
    const names = input.signedHeaders
        ? Array.from(new Set(input.signedHeaders.map(n => n.trim().toLowerCase()).filter(Boolean))).sort()
        : defaultSignedHeaderNames(lowerHeaders);

    let canonicalHeaders = '';
    for (const name of names) {
        canonicalHeaders += `${name}:${lowerHeaders[name] ?? ''}\n`;
    }
    const signedHeaders = names.join(';');
    const canonicalRequest = [
        input.method,
        normalizeCanonicalUri(input.canonicalPath),
        encodeCanonicalQuery(input.queryParams),
        canonicalHeaders,
        signedHeaders,
        input.payloadSha256Hex
    ].join('\n');

    return { canonicalRequest, signedHeaders };
}

/** Derive SigV4 signing key: HMAC(HMAC(HMAC(HMAC("AWS4"+secret, date), region), service), "aws4_request"). */
export async function deriveSigningKey(
    secretKey: string,
    dateStamp: string,
    region: string,
    service: string = DEFAULT_S3_SERVICE
): Promise<Uint8Array> {
    const kDate = await hmacSha256(toUtf8Bytes('AWS4' + secretKey), dateStamp);
    const kRegion = await hmacSha256(kDate, region);
    const kService = await hmacSha256(kRegion, service);
    return hmacSha256(kService, SIGV4_TERMINATOR);
}

function formatAmzDate(now: Date): string {
    // ISO: YYYY-MM-DDTHH:mm:ss.sssZ -> YYYYMMDDTHHMMSSZ (UTC).
    return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Compute SigV4 headers for an S3 request.
 *
 * Returns a fresh plain `Record<string, string>` to merge/pass as `RequestInit.headers` containing:
 * - `host` (lowercase key; value = `host` input or case-insensitive `headers['host']`, including `:port`)
 * - `x-amz-date`, `x-amz-content-sha256`
 * - `Authorization` (`AWS4-HMAC-SHA256 Credential=..., SignedHeaders=..., Signature=...`)
 * - all other `input.headers` (preserving their original casing, e.g. `Content-Type`, `If-Match`, `If-None-Match`;
 *   `If-Match`/`If-None-Match` are intentionally left unsigned per S3 convention while still sent).
 *
 * `host` is returned so tests / custom `HttpTransport` mocks can verify the signed host header; browser `fetch`
 * silently ignores the forbidden `Host` header and sends the exact same URL host value on the wire.
 *
 * `canonicalUri` must already be RFC 3986-encoded (e.g. from `encodeCanonicalPath` or `URL.pathname`).
 */
export async function createSigV4Headers(input: SigV4SignInput): Promise<Record<string, string>> {
    getSubtleCrypto(); // Fail fast with a clear secure-context error before hashing.

    let hostValue = input.host;
    let explicitAmzDate: string | undefined;
    for (const [k, v] of Object.entries(input.headers ?? {})) {
        const lk = k.toLowerCase();
        if (lk === 'host' && hostValue === undefined) {
            hostValue = v;
        } else if (lk === 'x-amz-date' && explicitAmzDate === undefined) {
            explicitAmzDate = v;
        }
    }
    if (hostValue === undefined || hostValue.trim() === '') {
        throw new Error('SigV4 signing requires host (pass `host` or `headers.host`)');
    }

    const service = input.service || DEFAULT_S3_SERVICE;
    const region = input.region || DEFAULT_S3_REGION;
    const amzDate = explicitAmzDate ? normalizeHeaderValue(explicitAmzDate) : formatAmzDate(input.now ?? new Date());
    const dateStamp = amzDate.slice(0, 8);
    const bodyBytes: Uint8Array = input.body === undefined
        ? new Uint8Array(0)
        : (typeof input.body === 'string' ? toUtf8Bytes(input.body) : input.body);
    const payloadHash = await sha256HexWebCrypto(bodyBytes);

    const canonicalHeadersInput: Record<string, string> = {};
    const resultHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers ?? {})) {
        const lk = k.toLowerCase();
        if (lk === 'host' || lk === 'authorization' || lk === 'x-amz-date' || lk === 'x-amz-content-sha256') {
            continue;
        }
        resultHeaders[k] = v;
        canonicalHeadersInput[lk] = v;
    }
    canonicalHeadersInput['host'] = hostValue;
    canonicalHeadersInput['x-amz-date'] = amzDate;
    canonicalHeadersInput['x-amz-content-sha256'] = payloadHash;

    const canonicalPath = normalizeCanonicalUri(input.canonicalUri);
    const { canonicalRequest, signedHeaders } = buildCanonicalRequest({
        method: input.method.toUpperCase(),
        canonicalPath,
        queryParams: input.queryParams,
        headers: canonicalHeadersInput,
        payloadSha256Hex: payloadHash
    });

    const scope = `${dateStamp}/${region}/${service}/${SIGV4_TERMINATOR}`;
    const canonicalRequestHash = await sha256HexWebCrypto(canonicalRequest);
    const stringToSign = [SIGV4_ALGORITHM, amzDate, scope, canonicalRequestHash].join('\n');
    const signingKey = await deriveSigningKey(input.secretKey, dateStamp, region, service);
    const signature = bytesToHex(await hmacSha256(signingKey, stringToSign));

    resultHeaders['host'] = hostValue;
    resultHeaders['x-amz-date'] = amzDate;
    resultHeaders['x-amz-content-sha256'] = payloadHash;
    resultHeaders['Authorization'] =
        `${SIGV4_ALGORITHM} Credential=${input.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return resultHeaders;
}

/** Alias of `createSigV4Headers` (S3 request signing naming). */
export const signS3Request = createSigV4Headers;
