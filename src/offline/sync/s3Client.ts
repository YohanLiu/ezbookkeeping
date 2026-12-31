/**
 * SigV4 S3 client for offline sync (task A15).
 *
 * - Implements exact §2.3 `S3Client`; ALL public `key` / `prefix` / `startAfter` and returned `item.key`
 *   values are RELATIVE keys WITHOUT `rootPrefix` (default `rootPrefix` = `'ebk-sync/v1'`).
 * - Default `rootPrefix` applies ONLY when `config.rootPrefix === undefined`; `rootPrefix: ''` (or `'/'`)
 *   means bucket root (no prefix prepended / stripped).
 * - Path-style (default): `<endpoint basePath>/<bucket>/<encoded full key>`; LIST path is exactly
 *   `<basePath>/<bucket>` (no trailing slash after bucket). Virtual-host (`usePathStyle: false`):
 *   host `<bucket>.<endpoint host>` and path `<basePath>/<encoded full key>` (LIST `<basePath>` or `/`).
 * - Signs via WebCrypto `crypto.subtle` (`sigv4.ts`); signs `host` (URL host incl. non-default port),
 *   `content-type` (PUT, default `application/octet-stream`), `x-amz-content-sha256`, `x-amz-date`.
 *   `If-Match` / `If-None-Match` headers are sent unsigned (S3 allows this; canonical recomputation uses
 *   the exact `SignedHeaders` list in `Authorization`). The returned/sent headers object also contains
 *   lowercase `host` (browser `fetch` ignores the forbidden `Host` header and sends the same URL host).
 * - Never issues `HEAD` or `POST` (never calls HeadBucket / CreateBucket).
 * - `putObject` non-2xx (including 412 precondition failure on `If-Match`/`If-None-Match`) rejects with
 *   `S3Error` (`status`, `code`, `snippet`); network errors propagate unchanged from `transport`.
 */

import { createSigV4Headers, encodeCanonicalPath, encodeCanonicalQuery, rfc3986Encode } from './sigv4.ts';
import type { QueryParams } from './sigv4.ts';
import { DEFAULT_ROOT_PREFIX, S3Error, isS3StatusError } from './s3Types.ts';
import type { S3Client, S3ClientConfig } from './s3Types.ts';
import type { HttpTransport } from '../platform/ports.ts';

export { S3Error, isS3StatusError };
export { DEFAULT_ROOT_PREFIX } from './s3Types.ts';

const DEFAULT_PUT_CONTENT_TYPE = 'application/octet-stream';

export interface ParsedListBucketResult {
    /** Raw bucket-level `<Key>` strings (XML entities decoded; NOT stripped of `rootPrefix` and NOT trimmed). */
    keys: string[];
    isTruncated: boolean;
    nextContinuationToken: string;
    nextMarker: string;
}

const XML_NAMED_ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'"
};

/**
 * Decode XML entities in a SINGLE pass (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&#<dec>;`, `&#x<hex>;`).
 * Single-pass replacement ensures `&amp;lt;` decodes to literal text `&lt;` and never to `<`.
 */
export function decodeXmlEntities(text: string): string {
    return text.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
        if (entity.startsWith('#')) {
            const isHex = entity[1] === 'x' || entity[1] === 'X';
            const digits = isHex ? entity.slice(2) : entity.slice(1);
            const codePoint = Number.parseInt(digits, isHex ? 16 : 10);
            if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
                return match;
            }
            try {
                return String.fromCodePoint(codePoint);
            } catch {
                return match;
            }
        }
        return XML_NAMED_ENTITIES[entity] ?? match;
    });
}

function extractFirstTag(xml: string, tagName: string): string | null {
    const re = new RegExp(
        `<(?:[A-Za-z0-9_.-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${tagName}\\s*>`,
        ''
    );
    const match = re.exec(xml);
    return match ? (match[1] ?? '') : null;
}

/**
 * Lightweight S3 `ListBucketResult` XML parser with ZERO `DOMParser` dependency (identical in Node & WebView).
 * Handles optional XML namespace prefixes (`<s3:Contents>` etc.) and decodes entities on `<Key>`, tokens and
 * markers. `<Key>` inner text is NOT whitespace-trimmed (S3 keys may legitimately start/end with spaces).
 */
export function parseListBucketResultXml(xml: string): ParsedListBucketResult {
    const keys: string[] = [];
    const contentsRe = /<(?:[A-Za-z0-9_.-]+:)?Contents(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?Contents\s*>/g;
    for (const blockMatch of xml.matchAll(contentsRe)) {
        const block = blockMatch[1] ?? '';
        const rawKey = extractFirstTag(block, 'Key');
        if (rawKey !== null) {
            keys.push(decodeXmlEntities(rawKey));
        }
    }

    const truncatedText = (extractFirstTag(xml, 'IsTruncated') ?? '').trim().toLowerCase();
    const nextContRaw = extractFirstTag(xml, 'NextContinuationToken');
    const nextMarkerRaw = extractFirstTag(xml, 'NextMarker');

    return {
        keys,
        isTruncated: truncatedText === 'true' || truncatedText === '1',
        nextContinuationToken: nextContRaw === null ? '' : decodeXmlEntities(nextContRaw),
        nextMarker: nextMarkerRaw === null ? '' : decodeXmlEntities(nextMarkerRaw)
    };
}

function copyUint8(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(bytes.byteLength);
    out.set(bytes);
    return out;
}

function getResponseHeader(res: Response, name: string): string | null {
    const rawHeaders: unknown = res.headers;
    if (rawHeaders && typeof (rawHeaders as Headers).get === 'function') {
        const direct = (rawHeaders as Headers).get(name);
        if (direct !== null && direct !== undefined) {
            return String(direct);
        }
        if (name.toLowerCase() === 'etag') {
            const alt = (rawHeaders as Headers).get('ETag');
            if (alt !== null && alt !== undefined) {
                return String(alt);
            }
        }
    }
    if (rawHeaders && typeof rawHeaders === 'object') {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
            if (k.toLowerCase() === lower && v !== undefined && v !== null) {
                return String(v);
            }
        }
    }
    return null;
}

async function readResponseText(res: Response): Promise<string> {
    if (typeof res.text === 'function') {
        return res.text();
    }
    if (typeof res.arrayBuffer === 'function') {
        return new TextDecoder().decode(await res.arrayBuffer());
    }
    return '';
}

function is2xx(status: number): boolean {
    return status >= 200 && status < 300;
}

interface RequestTarget {
    url: string;
    host: string;
    canonicalUri: string;
    queryParams?: QueryParams;
}

/** SigV4 S3 client implementation of `S3Client`. Prefer `createS3Client(config)`. */
export class S3ClientImpl implements S3Client {
    private readonly config: S3ClientConfig;
    private readonly rootPrefix: string;
    private readonly usePathStyle: boolean;
    private readonly transport: HttpTransport;
    private readonly now: () => Date;
    private readonly endpointScheme: string;
    private readonly endpointHost: string;
    private readonly basePath: string;

    constructor(config: S3ClientConfig) {
        this.config = config;
        const rawEndpoint = config.endpoint.trim();
        let parsed: URL;
        try {
            parsed = new URL(rawEndpoint);
        } catch {
            throw new Error(`S3Client: invalid endpoint URL: ${rawEndpoint}`);
        }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
            throw new Error(`S3Client: endpoint must have http(s) scheme and a host: ${rawEndpoint}`);
        }
        if (parsed.search || parsed.hash) {
            throw new Error(`S3Client: endpoint must not contain query or fragment: ${rawEndpoint}`);
        }
        if (!config.bucket || config.bucket.includes('/')) {
            throw new Error('S3Client: bucket must be non-empty and contain no "/"');
        }
        if (!config.accessKey || !config.secretKey) {
            throw new Error('S3Client: accessKey and secretKey are required');
        }

        this.endpointScheme = parsed.protocol;
        this.endpointHost = parsed.host;
        this.basePath = parsed.pathname.replace(/\/+$/g, '');
        this.rootPrefix = (config.rootPrefix ?? DEFAULT_ROOT_PREFIX).replace(/^\/+|\/+$/g, '');
        this.usePathStyle = config.usePathStyle ?? true;
        this.transport = config.transport ?? ((url, init) => globalThis.fetch(url, init));
        this.now = config.now ?? (() => new Date());
    }

    /** Map a relative key to its bucket-level object key `<rootPrefix>/<relKey>`. */
    private fullKey(relKey: string): string {
        const rel = relKey.replace(/^\/+/, '');
        if (this.rootPrefix === '') {
            return rel;
        }
        if (rel === '') {
            return this.rootPrefix;
        }
        return `${this.rootPrefix}/${rel}`;
    }

    /** Map a relative LIST prefix to the bucket-level `prefix` query value (matches Go P02). */
    private listPrefix(relPrefix: string): string {
        if (relPrefix === '' || relPrefix === '/') {
            return this.rootPrefix === '' ? '' : `${this.rootPrefix}/`;
        }
        const rel = relPrefix.replace(/^\/+/, '');
        return this.rootPrefix === '' ? rel : `${this.rootPrefix}/${rel}`;
    }

    private stripRoot(bucketKey: string): string {
        if (this.rootPrefix === '') {
            return bucketKey;
        }
        const prefix = `${this.rootPrefix}/`;
        return bucketKey.startsWith(prefix) ? bucketKey.slice(prefix.length) : bucketKey;
    }

    private buildTarget(isList: boolean, fullKey: string, queryParams?: QueryParams): RequestTarget {
        const encodedBucket = rfc3986Encode(this.config.bucket);
        const encodedFullKey = fullKey === ''
            ? ''
            : fullKey.split('/').map(segment => rfc3986Encode(segment)).join('/');
        const queryString = encodeCanonicalQuery(queryParams);

        let host = this.endpointHost;
        let canonicalUri: string;
        if (this.usePathStyle) {
            canonicalUri = isList
                ? `${this.basePath}/${encodedBucket}`
                : `${this.basePath}/${encodedBucket}/${encodedFullKey}`;
        } else {
            host = `${this.config.bucket}.${this.endpointHost}`;
            canonicalUri = isList
                ? (this.basePath === '' ? '/' : this.basePath)
                : `${this.basePath}/${encodedFullKey}`;
        }

        return {
            url: `${this.endpointScheme}//${host}${canonicalUri}${queryString !== '' ? `?${queryString}` : ''}`,
            host,
            canonicalUri,
            queryParams
        };
    }

    private signRequest(
        method: string,
        target: RequestTarget,
        extraHeaders: Record<string, string>,
        body: Uint8Array
    ): Promise<Record<string, string>> {
        return createSigV4Headers({
            accessKey: this.config.accessKey,
            secretKey: this.config.secretKey,
            region: this.config.region,
            method,
            canonicalUri: target.canonicalUri,
            queryParams: target.queryParams,
            headers: extraHeaders,
            host: target.host,
            body,
            now: this.now()
        });
    }

    private async statusError(op: string, res: Response): Promise<S3Error> {
        let rawText = '';
        try {
            rawText = (await readResponseText(res)).slice(0, 8192);
        } catch {
            rawText = '';
        }

        const rawCode = extractFirstTag(rawText, 'Code');
        const code = rawCode !== null ? decodeXmlEntities(rawCode).trim() : '';
        const rawMessage = extractFirstTag(rawText, 'Message');
        const detail = rawMessage !== null ? decodeXmlEntities(rawMessage).trim() : '';

        let snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 256);
        for (const secret of [this.config.secretKey, this.config.accessKey]) {
            if (secret !== '') {
                snippet = snippet.split(secret).join('***');
            }
        }

        let message = `S3 ${op} failed with HTTP status ${res.status}`;
        if (code !== '') {
            message += ` (${code})`;
        }
        if (detail !== '') {
            message += `: ${detail}`;
        } else if (snippet !== '') {
            message += `: ${snippet}`;
        }

        return new S3Error(res.status, message, code !== '' ? code : undefined, snippet !== '' ? snippet : undefined);
    }

    async putObject(
        key: string,
        body: Uint8Array | string,
        opts?: { contentType?: string; ifMatch?: string; ifNoneMatch?: string }
    ): Promise<{ status: number; etag?: string }> {
        const bodyBytes = typeof body === 'string' ? new TextEncoder().encode(body) : copyUint8(body);
        const extraHeaders: Record<string, string> = {
            'Content-Type': opts?.contentType ?? DEFAULT_PUT_CONTENT_TYPE
        };
        if (opts?.ifMatch !== undefined) {
            extraHeaders['If-Match'] = opts.ifMatch;
        }
        if (opts?.ifNoneMatch !== undefined) {
            extraHeaders['If-None-Match'] = opts.ifNoneMatch;
        }

        const target = this.buildTarget(false, this.fullKey(key));
        const headers = await this.signRequest('PUT', target, extraHeaders, bodyBytes);
        const init: RequestInit = {
            method: 'PUT',
            headers,
            body: bodyBytes
        };
        const res = await this.transport(target.url, init);

        if (!is2xx(res.status)) {
            throw await this.statusError('PutObject', res);
        }
        const etag = getResponseHeader(res, 'etag');
        const result: { status: number; etag?: string } = { status: res.status };
        if (etag !== null) {
            result.etag = etag;
        }
        return result;
    }

    async getObject(
        key: string,
        opts?: { ifNoneMatch?: string }
    ): Promise<{ body: Uint8Array; etag?: string; notModified?: boolean } | null> {
        const extraHeaders: Record<string, string> = {};
        if (opts?.ifNoneMatch !== undefined) {
            extraHeaders['If-None-Match'] = opts.ifNoneMatch;
        }

        const target = this.buildTarget(false, this.fullKey(key));
        const headers = await this.signRequest('GET', target, extraHeaders, new Uint8Array(0));
        const init: RequestInit = {
            method: 'GET',
            headers
        };
        const res = await this.transport(target.url, init);

        if (res.status === 404) {
            return null;
        }
        const etag = getResponseHeader(res, 'etag');
        if (res.status === 304) {
            const result: { body: Uint8Array; etag?: string; notModified?: boolean } = {
                body: new Uint8Array(0),
                notModified: true
            };
            const effectiveEtag = etag ?? opts?.ifNoneMatch;
            if (effectiveEtag !== undefined) {
                result.etag = effectiveEtag;
            }
            return result;
        }
        if (!is2xx(res.status)) {
            throw await this.statusError('GetObject', res);
        }

        const body = new Uint8Array(await res.arrayBuffer());
        const result: { body: Uint8Array; etag?: string; notModified?: boolean } = { body };
        if (etag !== null) {
            result.etag = etag;
        }
        return result;
    }

    async deleteObject(key: string): Promise<void> {
        const target = this.buildTarget(false, this.fullKey(key));
        const headers = await this.signRequest('DELETE', target, {}, new Uint8Array(0));
        const init: RequestInit = {
            method: 'DELETE',
            headers
        };
        const res = await this.transport(target.url, init);

        if (!is2xx(res.status) && res.status !== 404) {
            throw await this.statusError('DeleteObject', res);
        }
    }

    /**
     * List ALL pages under `<rootPrefix>/<prefix>` (empty/`'/'` prefix lists `<rootPrefix>/`) and return
     * `{ key }[]` with `<rootPrefix>/` stripped, sorted lexically (matching Go P02).
     *
     * - `opts.startAfter` is a relative key converted to `<rootPrefix>/<startAfter>` and sent ONLY on page 1.
     * - Pagination follows `NextContinuationToken` via `continuation-token`, falling back to `NextMarker`
     *   sent via `marker` when `NextContinuationToken` is absent (matches Go P02 `marker` mode).
     * - Guards against truncated responses missing a cursor or repeating a cursor (throws instead of looping).
     */
    async listObjects(prefix: string, opts?: { startAfter?: string }): Promise<{ key: string }[]> {
        const listPrefix = this.listPrefix(prefix);
        let cursor = '';
        let markerMode = false;
        const usedCursors = new Set<string>();
        const all: { key: string }[] = [];

        for (let page = 0; ; page++) {
            const queryPairs: Array<[string, string]> = [
                ['list-type', '2'],
                ['prefix', listPrefix]
            ];
            if (page === 0) {
                if (opts?.startAfter) {
                    queryPairs.push(['start-after', this.fullKey(opts.startAfter)]);
                }
            } else if (markerMode) {
                queryPairs.push(['marker', cursor]);
            } else {
                queryPairs.push(['continuation-token', cursor]);
            }

            const target = this.buildTarget(true, '', queryPairs);
            const headers = await this.signRequest('GET', target, {}, new Uint8Array(0));
            const init: RequestInit = {
                method: 'GET',
                headers
            };
            const res = await this.transport(target.url, init);

            if (!is2xx(res.status)) {
                throw await this.statusError('ListObjects', res);
            }

            const xml = await readResponseText(res);
            const parsed = parseListBucketResultXml(xml);
            for (const key of parsed.keys) {
                all.push({ key: this.stripRoot(key) });
            }

            if (!parsed.isTruncated) {
                break;
            }

            let next = parsed.nextContinuationToken;
            let nextIsMarker = false;
            if (next === '' && parsed.nextMarker !== '') {
                next = parsed.nextMarker;
                nextIsMarker = true;
            }
            if (next === '') {
                throw new Error('S3 ListObjects: truncated response has neither NextContinuationToken nor NextMarker');
            }
            if (usedCursors.has(next)) {
                throw new Error('S3 ListObjects: pagination cursor did not advance (repeated token/marker)');
            }
            usedCursors.add(next);
            cursor = next;
            if (nextIsMarker) {
                markerMode = true;
            }
        }

        all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return all;
    }
}

/** Create an `S3Client` implementing §2.3 with SigV4 signing, full LIST pagination and relative keys. */
export function createS3Client(config: S3ClientConfig): S3Client {
    return new S3ClientImpl(config);
}

// Re-exported for callers that also build canonical paths/queries themselves.
export { encodeCanonicalPath, encodeCanonicalQuery };
