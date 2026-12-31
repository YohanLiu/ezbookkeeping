import { createHash, createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HttpTransport } from '../../platform/ports.ts';
import type { AckS3 } from '../pullAcks.ts';
import type { BucketListGetS3 } from '../seqRecovery.ts';
import type { BootstrapS3 } from '../bootstrap.ts';
import {
    buildCanonicalRequest,
    createSigV4Headers,
    deriveSigningKey,
    encodeCanonicalPath,
    encodeCanonicalQuery,
    hmacSha256,
    rfc3986Encode,
    sha256HexWebCrypto,
    signS3Request
} from '../sigv4.ts';
import { S3Error, isS3StatusError } from '../s3Types.ts';
import type { S3Client } from '../s3Types.ts';
import {
    createS3Client,
    decodeXmlEntities,
    parseListBucketResultXml
} from '../s3Client.ts';

// ---------------------------------------------------------------------------
// Test constants & helpers (Node crypto reference implementation is independent
// from the WebCrypto implementation under test).
// ---------------------------------------------------------------------------

const AK = 'AKIAIOSFODNN7EXAMPLE';
const SK = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const REGION = 'cn-south-1';
const BUCKET = 'test-bucket';
const FIXED_NOW = new Date('2024-01-02T03:04:05Z');

interface RecordedRequest {
    url: string;
    method: string;
    /** Lowercased header keys for case-insensitive assertions. */
    headers: Record<string, string>;
    /** Headers exactly as passed to `transport` by the client. */
    sentHeaders: Record<string, string>;
    body: Uint8Array;
}

type Handler = (req: RecordedRequest, callIndex: number) => Response | Promise<Response>;

function extractBodyBytes(body: BodyInit | null | undefined): Uint8Array {
    if (body === undefined || body === null) {
        return new Uint8Array(0);
    }
    if (typeof body === 'string') {
        return new TextEncoder().encode(body);
    }
    if (body instanceof Uint8Array) {
        const copy = new Uint8Array(body.byteLength);
        copy.set(body);
        return copy;
    }
    if (body instanceof ArrayBuffer) {
        return new Uint8Array(body);
    }
    throw new Error(`Test transport received unsupported body type: ${Object.prototype.toString.call(body)}`);
}

function createRecordingTransport(handler: Handler): { calls: RecordedRequest[]; transport: HttpTransport } {
    const calls: RecordedRequest[] = [];
    const transport: HttpTransport = async (url, init) => {
        const headers: Record<string, string> = {};
        const sentHeaders: Record<string, string> = {};
        const rawHeaders = init?.headers;
        if (rawHeaders instanceof Headers) {
            rawHeaders.forEach((value, key) => {
                headers[key.toLowerCase()] = value;
                sentHeaders[key] = value;
            });
        } else if (Array.isArray(rawHeaders)) {
            for (const [key, value] of rawHeaders) {
                headers[key.toLowerCase()] = String(value);
                sentHeaders[key] = String(value);
            }
        } else if (rawHeaders) {
            for (const [key, value] of Object.entries(rawHeaders)) {
                headers[key.toLowerCase()] = String(value);
                sentHeaders[key] = String(value);
            }
        }
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = extractBodyBytes(init?.body);
        const record: RecordedRequest = { url, method, headers, sentHeaders, body };
        const callIndex = calls.length;
        calls.push(record);
        return handler(record, callIndex);
    };
    return { calls, transport };
}

function makeS3(transport: HttpTransport, overrides: Partial<Parameters<typeof createS3Client>[0]> = {}): S3Client {
    return createS3Client({
        endpoint: 'http://127.0.0.1:9000',
        region: REGION,
        bucket: BUCKET,
        accessKey: AK,
        secretKey: SK,
        transport,
        now: () => FIXED_NOW,
        ...overrides
    });
}

function refRfc3986(value: string): string {
    const bytes = Buffer.from(value, 'utf8');
    let out = '';
    for (const byte of bytes) {
        const isUnreserved = (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) ||
            (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x5f || byte === 0x2e || byte === 0x7e;
        if (isUnreserved) {
            out += String.fromCharCode(byte);
        } else {
            out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
        }
    }
    return out;
}

/** Recompute canonical query directly from the raw query substring of a wire URL. */
function refCanonicalQueryFromRawUrl(rawUrl: string): { canonicalPath: string; canonicalQuery: string; urlHost: string } {
    const u = new URL(rawUrl);
    const hashIdx = rawUrl.indexOf('#');
    const clean = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const originIdx = clean.indexOf('://');
    if (originIdx < 0) {
        throw new Error(`Unexpected non-absolute URL in test: ${rawUrl}`);
    }
    const afterAuthoritySlash = clean.indexOf('/', originIdx + 3);
    const rest = afterAuthoritySlash >= 0 ? clean.slice(afterAuthoritySlash) : '/';
    const qIdx = rest.indexOf('?');
    const canonicalPath = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
    const rawQuery = qIdx >= 0 ? rest.slice(qIdx + 1) : '';

    const pairs: Array<[string, string]> = [];
    if (rawQuery !== '') {
        for (const part of rawQuery.split('&')) {
            if (part === '') {
                continue;
            }
            const eq = part.indexOf('=');
            const rawK = eq >= 0 ? part.slice(0, eq) : part;
            const rawV = eq >= 0 ? part.slice(eq + 1) : '';
            pairs.push([refRfc3986(decodeURIComponent(rawK)), refRfc3986(decodeURIComponent(rawV))]);
        }
    }
    pairs.sort((a, b) => {
        if (a[0] !== b[0]) {
            return a[0] < b[0] ? -1 : 1;
        }
        if (a[1] !== b[1]) {
            return a[1] < b[1] ? -1 : 1;
        }
        return 0;
    });

    return {
        canonicalPath: canonicalPath === '' ? '/' : canonicalPath,
        canonicalQuery: pairs.map(([k, v]) => `${k}=${v}`).join('&'),
        urlHost: u.host
    };
}

interface VerifiedSig {
    signature: string;
    signedHeaders: string;
    canonicalPath: string;
    canonicalQuery: string;
    canonicalRequest: string;
    amzDate: string;
}

/** Independently verify SigV4 from wire URL/method/headers/body using Node `crypto` HMAC & SHA-256. */
function verifyWireSigV4(call: RecordedRequest): VerifiedSig {
    const auth = call.headers['authorization'];
    expect(auth).toBeDefined();
    if (!auth) {
        throw new Error('Missing Authorization header');
    }
    expect(auth.startsWith('AWS4-HMAC-SHA256 ')).toBe(true);

    const match = /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
    expect(match, `Malformed Authorization: ${auth}`).not.toBeNull();
    if (!match) {
        throw new Error('Malformed Authorization');
    }
    const credential = match[1] ?? '';
    const signedHeaders = match[2] ?? '';
    const signatureHex = match[3] ?? '';

    const credParts = credential.split('/');
    expect(credParts.length).toBe(5);
    expect(credParts[0]).toBe(AK);
    expect(credParts[2]).toBe(REGION);
    expect(credParts[3]).toBe('s3');
    expect(credParts[4]).toBe('aws4_request');

    const amzDate = call.headers['x-amz-date'] ?? '';
    expect(amzDate).toMatch(/^\d{8}T\d{6}Z$/);
    expect(amzDate.slice(0, 8)).toBe(credParts[1]);

    const bodyHash = createHash('sha256').update(call.body).digest('hex');
    expect(call.headers['x-amz-content-sha256']).toBe(bodyHash);

    const names = signedHeaders.split(';');
    expect(names.length).toBeGreaterThan(0);
    expect([...names].sort().join(';')).toBe(signedHeaders);
    expect(names).toContain('host');
    expect(names).toContain('x-amz-content-sha256');
    expect(names).toContain('x-amz-date');

    const { canonicalPath, canonicalQuery, urlHost } = refCanonicalQueryFromRawUrl(call.url);
    expect(call.headers['host']).toBe(urlHost);

    let canonicalHeaders = '';
    for (const name of names) {
        const rawValue = call.headers[name];
        expect(rawValue, `Missing signed header ${name}`).toBeDefined();
        const value = (rawValue ?? '').trim().replace(/\s+/g, ' ');
        canonicalHeaders += `${name}:${value}\n`;
    }

    const canonicalRequest = [
        call.method,
        canonicalPath,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        bodyHash
    ].join('\n');

    const scope = credParts.slice(1).join('/');
    const crHash = createHash('sha256').update(canonicalRequest, 'utf8').digest('hex');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, crHash].join('\n');

    const hmac = (key: Buffer, data: string | Buffer): Buffer => createHmac('sha256', key).update(data).digest();
    const kDate = hmac(Buffer.from('AWS4' + SK, 'utf8'), credParts[1] ?? '');
    const kRegion = hmac(kDate, REGION);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const expectedSignature = hmac(kSigning, stringToSign).toString('hex');

    expect(signatureHex).toBe(expectedSignature);

    return { signature: signatureHex, signedHeaders, canonicalPath, canonicalQuery, canonicalRequest, amzDate };
}

async function expectS3Error(promise: Promise<unknown>, status: number): Promise<S3Error> {
    let thrown: unknown;
    let rejected = false;
    try {
        await promise;
    } catch (err) {
        rejected = true;
        thrown = err;
    }
    expect(rejected, `Expected rejection with S3Error status ${status}`).toBe(true);
    expect(thrown).toBeInstanceOf(S3Error);
    const s3Err = thrown as S3Error;
    expect(s3Err.status).toBe(status);
    expect(isS3StatusError(s3Err, status)).toBe(true);
    expect(isS3StatusError(s3Err, status + 1)).toBe(false);
    return s3Err;
}

function xmlListResult(opts: {
    keys: string[];
    isTruncated: boolean;
    nextToken?: string;
    nextMarker?: string;
    prefixed?: boolean;
}): string {
    const prefix = opts.prefixed ? 's3:' : '';
    const tag = (name: string): string => `${prefix}${name}`;
    const escape = (s: string): string => s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const contents = opts.keys.map(k =>
        `<${tag('Contents')}><${tag('Key')}>${escape(k)}</${tag('Key')}><${tag('Size')}>1</${tag('Size')}></${tag('Contents')}>`
    ).join('');
    const nextToken = opts.nextToken !== undefined
        ? `<${tag('NextContinuationToken')}>${escape(opts.nextToken)}</${tag('NextContinuationToken')}>`
        : '';
    const nextMarker = opts.nextMarker !== undefined
        ? `<${tag('NextMarker')}>${escape(opts.nextMarker)}</${tag('NextMarker')}>`
        : '';
    return `<?xml version="1.0" encoding="UTF-8"?>` +
        `<${tag('ListBucketResult')} xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<${tag('IsTruncated')}>${opts.isTruncated ? 'true' : 'false'}</${tag('IsTruncated')}>` +
        `${nextToken}${nextMarker}${contents}</${tag('ListBucketResult')}>`;
}

function rawQuerySegment(url: string, paramName: string): string | undefined {
    const qIdx = url.indexOf('?');
    if (qIdx < 0) {
        return undefined;
    }
    const segments = url.slice(qIdx + 1).split('&');
    return segments.find(seg => seg.startsWith(`${paramName}=`) || seg === paramName);
}

function callAt(calls: RecordedRequest[], index: number): RecordedRequest {
    const call = calls[index];
    if (!call) {
        throw new Error(`Expected recorded call #${index + 1}, only ${calls.length} recorded`);
    }
    return call;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// ① 3-page LIST, entity decoding, rootPrefix stripping, token URL encoding
// ---------------------------------------------------------------------------

describe('A15 S3Client listObjects pagination & XML parsing', () => {
    it('① loads 3 pages (6 objects) as relative entity-decoded keys, fetches exactly 3 times with RFC3986 continuation-token', async () => {
        const token1 = 't+1/=';
        const token2 = 't+2 & x=中';

        // Page 1 raw XML exercises &amp;, &lt;, &gt;, &quot;, numeric hex entity, spaces, Chinese.
        // Page 2 uses s3: namespace prefixes and &amp;lt; (must decode ONCE to literal "&lt;").
        const pages = [
            '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
            '<IsTruncated>true</IsTruncated><NextContinuationToken>t+1/=</NextContinuationToken>' +
            '<Contents><Key>ebk-sync/v1/changes/000000000001-中文 &amp; a b.json</Key></Contents>' +
            '<Contents><Key>ebk-sync/v1/changes/&lt;tag&gt; &quot;q&quot; &#x4E2D;.json</Key></Contents>' +
            '</ListBucketResult>',
            '<s3:ListBucketResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/">' +
            '<s3:IsTruncated>true</s3:IsTruncated><s3:NextContinuationToken>t+2 &amp; x=中</s3:NextContinuationToken>' +
            '<s3:Contents><s3:Key>ebk-sync/v1/changes/literal &amp;lt; plus+sign.json</s3:Key></s3:Contents>' +
            '<s3:Contents><s3:Key>ebk-sync/v1/changes/中文 spaces here.json</s3:Key></s3:Contents>' +
            '</s3:ListBucketResult>',
            '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
            '<IsTruncated>false</IsTruncated>' +
            '<Contents><Key>ebk-sync/v1/changes/&#20013;-decimal-&amp;.json</Key></Contents>' +
            '<Contents><Key>ebk-sync/v1/changes/zzz-final &#x4E2D;.json</Key></Contents>' +
            '</ListBucketResult>'
        ];

        const { calls, transport } = createRecordingTransport((_req, idx) => {
            const xml = pages[idx];
            if (xml === undefined) {
                throw new Error(`Unexpected extra page request #${idx + 1}`);
            }
            return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml' } });
        });
        const s3 = makeS3(transport);

        const result = await s3.listObjects('changes/');

        expect(calls.length).toBe(3);
        expect(result.length).toBe(6);

        const expectedRelativeKeys = [
            'changes/000000000001-中文 & a b.json',
            'changes/<tag> "q" 中.json',
            'changes/literal &lt; plus+sign.json',
            'changes/中文 spaces here.json',
            'changes/中-decimal-&.json',
            'changes/zzz-final 中.json'
        ].sort();

        const returnedKeys = result.map(item => item.key);
        expect(returnedKeys).toEqual(expectedRelativeKeys);
        for (const key of returnedKeys) {
            expect(key.startsWith('ebk-sync/v1')).toBe(false);
            expect(key.startsWith('changes/')).toBe(true);
        }

        // Page 1 query: list-type=2 & prefixed `prefix`, no continuation-token.
        const u1 = new URL(callAt(calls, 0).url);
        expect(u1.pathname).toBe(`/test-bucket`);
        expect(u1.searchParams.get('list-type')).toBe('2');
        expect(u1.searchParams.get('prefix')).toBe('ebk-sync/v1/changes/');
        expect(u1.searchParams.has('continuation-token')).toBe(false);
        expect(rawQuerySegment(callAt(calls, 0).url, 'continuation-token')).toBeUndefined();

        // Page 2 continuation-token roundtrips and is strictly RFC3986 percent-encoded on the wire.
        const u2 = new URL(callAt(calls, 1).url);
        expect(u2.searchParams.get('list-type')).toBe('2');
        expect(u2.searchParams.get('continuation-token')).toBe(token1);
        const seg2 = rawQuerySegment(callAt(calls, 1).url, 'continuation-token');
        expect(seg2).toBe(`continuation-token=${rfc3986Encode(token1)}`);
        expect(seg2).toBe('continuation-token=t%2B1%2F%3D');

        // Page 3 continuation-token contains `+`, space, `&`, `=` and Chinese -> all encoded (never raw `+`, space or `&`).
        const u3 = new URL(callAt(calls, 2).url);
        expect(u3.searchParams.get('continuation-token')).toBe(token2);
        const seg3 = rawQuerySegment(callAt(calls, 2).url, 'continuation-token');
        expect(seg3).toBe(`continuation-token=${rfc3986Encode(token2)}`);
        expect(seg3).toBe('continuation-token=t%2B2%20%26%20x%3D%E4%B8%AD');
        expect(seg3).not.toContain('+');
        expect(seg3).not.toContain(' ');
        expect(seg3).not.toContain('中');
        expect(seg3?.slice('continuation-token='.length)).not.toContain('&');

        // Every page request itself is a valid SigV4-signed GET.
        for (const call of calls) {
            expect(call.method).toBe('GET');
            verifyWireSigV4(call);
        }
    });

    it('② sends start-after (full prefixed key) ONLY on page 1, never on pages 2 and 3', async () => {
        const pages = [
            xmlListResult({
                keys: ['ebk-sync/v1/changes/000000000101-1700000000000.json'],
                isTruncated: true,
                nextToken: 'next 1+token'
            }),
            xmlListResult({
                keys: ['ebk-sync/v1/changes/000000000102-1700000000000.json'],
                isTruncated: true,
                nextToken: 'next 2+token'
            }),
            xmlListResult({
                keys: ['ebk-sync/v1/changes/000000000103-1700000000000.json'],
                isTruncated: false
            })
        ];
        const { calls, transport } = createRecordingTransport((_req, idx) => {
            const xml = pages[idx];
            if (!xml) {
                throw new Error('Too many pages requested');
            }
            return new Response(xml, { status: 200 });
        });
        const s3 = makeS3(transport);

        const startAfterRel = 'changes/000000000100-1700000000000.json';
        const result = await s3.listObjects('changes/', { startAfter: startAfterRel });

        expect(result.map(i => i.key)).toEqual([
            'changes/000000000101-1700000000000.json',
            'changes/000000000102-1700000000000.json',
            'changes/000000000103-1700000000000.json'
        ]);
        expect(calls.length).toBe(3);

        const q1 = new URL(callAt(calls, 0).url).searchParams;
        expect(q1.get('start-after')).toBe(`ebk-sync/v1/${startAfterRel}`);
        expect(q1.get('list-type')).toBe('2');
        expect(callAt(calls, 0).url).toContain(`start-after=${refRfc3986(`ebk-sync/v1/${startAfterRel}`)}`);
        expect(q1.has('continuation-token')).toBe(false);

        for (const pageIdx of [1, 2]) {
            const callUrl = callAt(calls, pageIdx).url;
            expect(callUrl.includes('start-after')).toBe(false);
            const q = new URL(callUrl).searchParams;
            expect(q.has('start-after')).toBe(false);
            expect(q.has('continuation-token')).toBe(true);
            expect(q.get('list-type')).toBe('2');
            expect(q.get('prefix')).toBe('ebk-sync/v1/changes/');
        }
    });

    it('handles marker fallback via NextMarker when NextContinuationToken is absent, and empty prefix under root', async () => {
        const nextMarker = 'mark/9+8= &x';
        const { calls, transport } = createRecordingTransport((_req, idx) => {
            if (idx === 0) {
                return new Response(xmlListResult({
                    keys: ['ebk-sync/v1/a.json'],
                    isTruncated: true,
                    nextMarker
                }), { status: 200 });
            }
            return new Response(xmlListResult({
                keys: ['ebk-sync/v1/b.json'],
                isTruncated: false
            }), { status: 200 });
        });
        const s3 = makeS3(transport);

        const result = await s3.listObjects('', {});
        expect(result.map(i => i.key)).toEqual(['a.json', 'b.json']);
        expect(calls.length).toBe(2);

        const u1 = new URL(callAt(calls, 0).url);
        expect(u1.pathname).toBe('/test-bucket');
        expect(u1.searchParams.get('prefix')).toBe('ebk-sync/v1/');

        const u2 = new URL(callAt(calls, 1).url);
        expect(u2.searchParams.get('marker')).toBe(nextMarker);
        expect(u2.searchParams.has('continuation-token')).toBe(false);
        expect(u2.searchParams.has('start-after')).toBe(false);
        expect(rawQuerySegment(callAt(calls, 1).url, 'marker')).toBe(`marker=${refRfc3986(nextMarker)}`);
    });

    it('throws instead of looping on non-advancing or missing pagination cursors', async () => {
        const repeating = createRecordingTransport(() => new Response(
            xmlListResult({ keys: ['ebk-sync/v1/a'], isTruncated: true, nextToken: 'same' }),
            { status: 200 }
        ));
        const s3Repeating = makeS3(repeating.transport);
        await expect(s3Repeating.listObjects('')).rejects.toThrow(/cursor|advance|token/i);
        expect(repeating.calls.length).toBe(2); // second identical cursor detected -> stop, no infinite loop

        const missing = createRecordingTransport(() => new Response(
            xmlListResult({ keys: ['ebk-sync/v1/a'], isTruncated: true }),
            { status: 200 }
        ));
        const s3Missing = makeS3(missing.transport);
        await expect(s3Missing.listObjects('')).rejects.toThrow(/NextContinuationToken|NextMarker|cursor/i);
        expect(missing.calls.length).toBe(1);
    });

    it('throws S3Error with status and XML summary on non-2xx LIST response', async () => {
        const { transport } = createRecordingTransport(() => new Response(
            '<Error><Code>AccessDenied</Code><Message>Access Denied &amp; forbidden</Message></Error>',
            { status: 403, headers: { 'Content-Type': 'application/xml' } }
        ));
        const s3 = makeS3(transport);
        const err = await expectS3Error(s3.listObjects('changes/'), 403);
        expect(err.code).toBe('AccessDenied');
        expect(err.message).toContain('403');
        expect(err.message).toContain('Access Denied & forbidden');
        expect(err.snippet).toBeDefined();
    });

    it('XML entity decoding is single-pass, supports decimal/hex/named entities and preserves key whitespace', () => {
        expect(decodeXmlEntities('&amp;lt;&lt;&gt;&quot;&apos;&#65;&#x4E2D;')).toBe('&lt;<>"\'A中');
        const parsed = parseListBucketResultXml(
            '<ListBucketResult><IsTruncated> TRUE </IsTruncated><NextContinuationToken> tok&amp;1 </NextContinuationToken>' +
            '<Contents><Key>  lead and trail  </Key></Contents><Contents><Key>&amp;lt;.json</Key></Contents></ListBucketResult>'
        );
        expect(parsed.isTruncated).toBe(true);
        expect(parsed.nextContinuationToken).toBe(' tok&1 ');
        expect(parsed.keys).toEqual(['  lead and trail  ', '&lt;.json']);
    });
});

// ---------------------------------------------------------------------------
// ③ getObject 404 / 304 / 200 & conditional headers
// ---------------------------------------------------------------------------

describe('A15 S3Client getObject', () => {
    it('③ returns null on 404, {notModified:true} + empty body on 304 with If-None-Match sent, exact bytes on 200', async () => {
        const payloadBytes = new Uint8Array([0, 1, 2, 10, 13, 127, 128, 254, 255]);
        const { calls, transport } = createRecordingTransport((_req, idx) => {
            if (idx === 0) {
                return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
            }
            if (idx === 1) {
                return new Response(null, { status: 304, headers: { ETag: '"etag123"' } });
            }
            if (idx === 2) {
                // 304 without ETag header falls back to opts.ifNoneMatch.
                return new Response(null, { status: 304 });
            }
            return new Response(payloadBytes, { status: 200, headers: { ETag: '"v1-etag"' } });
        });
        const s3 = makeS3(transport);

        const missing = await s3.getObject('outbox/dev1/missing.json');
        expect(missing).toBeNull();

        const notMod = await s3.getObject('manifest.json', { ifNoneMatch: '"etag123"' });
        expect(notMod).not.toBeNull();
        if (!notMod) {
            throw new Error('Expected 304 result object');
        }
        expect(notMod.notModified).toBe(true);
        expect(notMod.body).toBeInstanceOf(Uint8Array);
        expect(notMod.body.byteLength).toBe(0);
        expect(notMod.etag).toBe('"etag123"');
        expect(callAt(calls, 1).headers['if-none-match']).toBe('"etag123"');

        const notModFallback = await s3.getObject('manifest.json', { ifNoneMatch: 'W/"weak-tag"' });
        expect(notModFallback?.notModified).toBe(true);
        expect(notModFallback?.etag).toBe('W/"weak-tag"');
        expect(callAt(calls, 2).headers['if-none-match']).toBe('W/"weak-tag"');

        const found = await s3.getObject('manifest.json');
        expect(found).not.toBeNull();
        if (!found) {
            throw new Error('Expected 200 result object');
        }
        expect(found.body).toBeInstanceOf(Uint8Array);
        expect(Array.from(found.body)).toEqual(Array.from(payloadBytes));
        expect(found.etag).toBe('"v1-etag"');
        expect(found.notModified).toBeUndefined();
        expect(callAt(calls, 3).headers['if-none-match']).toBeUndefined();

        for (const call of calls) {
            expect(call.method).toBe('GET');
            expect(call.headers['x-amz-content-sha256']).toBe(
                'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
            );
            verifyWireSigV4(call);
        }
    });

    it('throws S3Error with XML code/message on unexpected GET status (e.g. 403, 500)', async () => {
        const { transport } = createRecordingTransport(() => new Response(
            '<Error><Code>SignatureDoesNotMatch</Code><Message>bad sig</Message></Error>',
            { status: 403 }
        ));
        const s3 = makeS3(transport);
        const err = await expectS3Error(s3.getObject('manifest.json'), 403);
        expect(err.code).toBe('SignatureDoesNotMatch');
        expect(err.snippet).toContain('SignatureDoesNotMatch');
    });
});

// ---------------------------------------------------------------------------
// ④ deleteObject idempotency & putObject conditional 412 S3Error
// ---------------------------------------------------------------------------

describe('A15 S3Client deleteObject & putObject status handling', () => {
    it('④ deleteObject resolves on 204, 200 and 404; throws S3Error with status 500 on 500', async () => {
        const statuses = [204, 200, 404, 500];
        const { calls, transport } = createRecordingTransport((_req, idx) => {
            const status = statuses[idx] ?? 500;
            if (status === 500) {
                return new Response('<Error><Code>InternalError</Code><Message>backend down</Message></Error>', { status });
            }
            return new Response(null, { status });
        });
        const s3 = makeS3(transport);

        await expect(s3.deleteObject('outbox/dev1/000000000001.json')).resolves.toBeUndefined(); // 204
        await expect(s3.deleteObject('outbox/dev1/000000000001.json')).resolves.toBeUndefined(); // 200
        await expect(s3.deleteObject('outbox/dev1/000000000001.json')).resolves.toBeUndefined(); // 404
        const err = await expectS3Error(s3.deleteObject('outbox/dev1/000000000001.json'), 500);
        expect(err.code).toBe('InternalError');
        expect(err.snippet).toContain('backend down');

        expect(calls.length).toBe(4);
        for (const call of calls) {
            expect(call.method).toBe('DELETE');
            expect(call.url).toContain('/test-bucket/ebk-sync/v1/outbox/dev1/000000000001.json');
            verifyWireSigV4(call);
        }
    });

    it('④ putObject 412 throws S3Error with status=412 (and XML code PreconditionFailed) for If-None-Match / If-Match', async () => {
        const { calls, transport } = createRecordingTransport(() => new Response(
            '<?xml version="1.0"?><Error><Code>PreconditionFailed</Code>' +
            '<Message>At least one of the pre-conditions you specified did not hold</Message></Error>',
            { status: 412, headers: { 'Content-Type': 'application/xml' } }
        ));
        const s3 = makeS3(transport);

        const err412NoneMatch = await expectS3Error(
            s3.putObject('manifest.json', '{"v":1}', { ifNoneMatch: '*', contentType: 'application/json' }),
            412
        );
        expect(err412NoneMatch.code).toBe('PreconditionFailed');
        expect(err412NoneMatch.message).toContain('412');
        expect(isS3StatusError(err412NoneMatch, 412)).toBe(true);

        const err412Match = await expectS3Error(
            s3.putObject('manifest.json', new Uint8Array([1, 2, 3]), { ifMatch: '"old-etag"' }),
            412
        );
        expect(err412Match.status).toBe(412);

        expect(calls.length).toBe(2);
        expect(callAt(calls, 0).method).toBe('PUT');
        expect(callAt(calls, 0).headers['if-none-match']).toBe('*');
        expect(callAt(calls, 0).headers['content-type']).toBe('application/json');
        expect(callAt(calls, 1).headers['if-match']).toBe('"old-etag"');

        for (const call of calls) {
            const verified = verifyWireSigV4(call);
            // Conditional headers are intentionally unsigned (S3 allows this).
            expect(verified.signedHeaders.split(';')).not.toContain('if-match');
            expect(verified.signedHeaders.split(';')).not.toContain('if-none-match');
            // Yet they ARE present on the wire in `sentHeaders`.
            expect(Object.keys(call.sentHeaders).some(k => k.toLowerCase() === 'if-none-match' || k.toLowerCase() === 'if-match')).toBe(true);
        }
    });

    it('putObject returns {status, etag} on 200/201, defaults Content-Type to application/octet-stream, sends custom contentType', async () => {
        const { calls, transport } = createRecordingTransport((_req, idx) => new Response(null, {
            status: idx === 0 ? 200 : 201,
            headers: { ETag: `"etag-${idx}"` }
        }));
        const s3 = makeS3(transport);

        const r1 = await s3.putObject('staging_pictures/dev1/u1.bin', new Uint8Array([7, 8, 9]));
        expect(r1).toEqual({ status: 200, etag: '"etag-0"' });
        expect(callAt(calls, 0).headers['content-type']).toBe('application/octet-stream');

        const jsonStr = '{"hello":"中文"}';
        const r2 = await s3.putObject('manifest.json', jsonStr, { contentType: 'application/json' });
        expect(r2).toEqual({ status: 201, etag: '"etag-1"' });
        expect(callAt(calls, 1).headers['content-type']).toBe('application/json');
        expect(new TextDecoder().decode(callAt(calls, 1).body)).toBe(jsonStr);
        expect(callAt(calls, 1).body.byteLength).toBe(new TextEncoder().encode(jsonStr).byteLength);

        for (const call of calls) {
            expect(call.headers['content-type']).toBeDefined();
            expect(verifyWireSigV4(call).signedHeaders).toBe('content-type;host;x-amz-content-sha256;x-amz-date');
        }
    });

    it('network/transport exceptions propagate unchanged (not wrapped in S3Error)', async () => {
        const networkErr = new TypeError('fetch failed: connection refused');
        const transport: HttpTransport = async () => {
            throw networkErr;
        };
        const s3 = makeS3(transport);
        await expect(s3.putObject('a', 'b')).rejects.toBe(networkErr);
        await expect(s3.getObject('a')).rejects.toBe(networkErr);
        await expect(s3.listObjects('')).rejects.toBe(networkErr);
        await expect(s3.deleteObject('a')).rejects.toBe(networkErr);
    });
});

// ---------------------------------------------------------------------------
// ⑤ SigV4 Authorization, x-amz-content-sha256 and independent Node crypto HMAC
// ---------------------------------------------------------------------------

describe('A15 SigV4 signing and S3Client signature verification', () => {
    it('⑤ putObject/getObject Authorization, x-amz-content-sha256 and signature match independent Node crypto HMAC chain', async () => {
        const relKey = "outbox/dev1/中文 +!'()*&=.json";
        const bodyBytes = new Uint8Array([0x00, 0xef, 0xbb, 0xbf, 0x41, 0x20, 0xff, 0x0a]);
        const { calls, transport } = createRecordingTransport((req) => {
            if (req.method === 'PUT') {
                return new Response(null, { status: 200, headers: { ETag: '"put1"' } });
            }
            return new Response(req.url.includes('present') ? 'ok-body' : '', {
                status: req.url.includes('present') ? 200 : 404
            });
        });
        const s3 = makeS3(transport);

        await s3.putObject(relKey, bodyBytes, { contentType: 'application/octet-stream' });
        await s3.getObject('present.json');
        await s3.getObject(relKey); // 404 GET

        expect(calls.length).toBe(3);
        const putCall = callAt(calls, 0);
        const putAuth = putCall.headers['authorization'] ?? '';
        expect(putAuth.startsWith(`AWS4-HMAC-SHA256 Credential=${AK}/20240102/${REGION}/s3/aws4_request`)).toBe(true);
        expect(putAuth).toContain('SignedHeaders=');
        expect(putCall.headers['x-amz-date']).toBe('20240102T030405Z');
        expect(putCall.headers['host']).toBe('127.0.0.1:9000');
        expect(putCall.headers['x-amz-content-sha256']).toBe(
            createHash('sha256').update(bodyBytes).digest('hex')
        );

        const putVerified = verifyWireSigV4(putCall);
        expect(putVerified.signedHeaders).toBe('content-type;host;x-amz-content-sha256;x-amz-date');
        expect(putVerified.canonicalQuery).toBe('');
        expect(putVerified.canonicalPath).toBe(
            '/test-bucket/ebk-sync/v1/outbox/dev1/' + refRfc3986("中文 +!'()*&=.json")
        );
        expect(putVerified.canonicalPath).toContain('%E4%B8%AD%E6%96%87%20%2B%21%27%28%29%2A%26%3D.json');

        for (const call of calls) {
            const verified = verifyWireSigV4(call);
            const expectedHash = createHash('sha256').update(call.body).digest('hex');
            expect(call.headers['x-amz-content-sha256']).toBe(expectedHash);
            expect(verified.amzDate).toBe('20240102T030405Z');
            expect(call.headers['authorization']).toContain(`Signature=${verified.signature}`);
        }

        // GET with empty body hashes the empty byte sequence, and signs host;x-amz-content-sha256;x-amz-date.
        const getVerified = verifyWireSigV4(callAt(calls, 1));
        expect(callAt(calls, 1).headers['x-amz-content-sha256']).toBe(
            'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
        );
        expect(getVerified.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date');
    });

    it('⑤ determinism: identical requests under fixed clock produce identical signatures; different time changes signature', async () => {
        const runOnce = async (date: Date): Promise<string> => {
            const { calls, transport } = createRecordingTransport(() => new Response(null, { status: 200 }));
            const s3 = makeS3(transport, { now: () => date });
            await s3.putObject('confirm/dev1/1700000000000-abcd.json', '{"v":1}', { contentType: 'application/json' });
            const call = callAt(calls, 0);
            verifyWireSigV4(call);
            return call.headers['authorization'] ?? '';
        };

        const d1 = new Date('2024-01-02T03:04:05Z');
        const d2 = new Date('2024-01-02T03:04:05Z');
        const d3 = new Date('2024-01-02T03:04:06Z');
        const a1 = await runOnce(d1);
        const a2 = await runOnce(d2);
        const a3 = await runOnce(d3);
        expect(a1).toBe(a2);
        expect(a1).not.toBe(a3);
    });

    it('matches Go P02 exact cross-language SigV4 vector (UTF-8 path, special query, content-type, header host)', async () => {
        const rawPath = '/example-bucket/ebk-sync/v1/changes/中 +.txt';
        const canonicalUri = encodeCanonicalPath(rawPath);
        expect(canonicalUri).toBe('/example-bucket/ebk-sync/v1/changes/%E4%B8%AD%20%2B.txt');

        const queryParams = { prefix: 'ebk-sync/v1/a+/b= z', 'list-type': '2' }; // intentionally unsorted
        expect(encodeCanonicalQuery(queryParams)).toBe('list-type=2&prefix=ebk-sync%2Fv1%2Fa%2B%2Fb%3D%20z');

        const headers = await createSigV4Headers({
            accessKey: AK,
            secretKey: SK,
            region: REGION,
            method: 'PUT',
            canonicalUri,
            queryParams,
            headers: { 'Content-Type': 'application/json' },
            host: 'example-bucket.s3.cn-south-1.qiniucs.com',
            body: new TextEncoder().encode('{"hello":"world"}'),
            now: new Date('2026-12-30T12:30:45Z')
        });

        expect(headers['x-amz-date']).toBe('20261230T123045Z');
        expect(headers['x-amz-content-sha256']).toBe(
            '93a23971a914e5eacbf0a8d25154cda309c3c1c72fbb9914d47c60f3cb681588'
        );
        expect(headers['Authorization']).toBe(
            'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261230/cn-south-1/s3/aws4_request, ' +
            'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, ' +
            'Signature=cffbe1a22710851b3c1a5cd86b72ef560394d6648c5d72eae0e4000f505c0716'
        );

        // Also verify `signS3Request` alias is the exact same function.
        expect(signS3Request).toBe(createSigV4Headers);

        // Cross-check this vector with the independent Node crypto verifier.
        const wireUrl = `https://example-bucket.s3.cn-south-1.qiniucs.com${canonicalUri}?list-type=2&prefix=ebk-sync%2Fv1%2Fa%2B%2Fb%3D%20z`;
        const lowerHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) {
            lowerHeaders[k.toLowerCase()] = v;
        }
        verifyWireSigV4({
            url: wireUrl,
            method: 'PUT',
            headers: lowerHeaders,
            sentHeaders: headers,
            body: new TextEncoder().encode('{"hello":"world"}')
        });
    });

    it('matches AWS published deriveSigningKey and get-vanilla vectors, and buildCanonicalRequest pure format', async () => {
        const derived = await deriveSigningKey(SK, '20120215', 'us-east-1', 'iam');
        expect(Buffer.from(derived).toString('hex')).toBe('f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');

        const payloadHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
        const { canonicalRequest, signedHeaders } = buildCanonicalRequest({
            method: 'GET',
            canonicalPath: '/',
            queryParams: {},
            headers: { host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z' },
            payloadSha256Hex: payloadHash
        });
        expect(signedHeaders).toBe('host;x-amz-date');
        expect(canonicalRequest).toBe(
            'GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n' + payloadHash
        );

        const stringToSign = [
            'AWS4-HMAC-SHA256',
            '20150830T123600Z',
            '20150830/us-east-1/service/aws4_request',
            await sha256HexWebCrypto(canonicalRequest)
        ].join('\n');
        const signingKey = await deriveSigningKey(SK, '20150830', 'us-east-1', 'service');
        const sigBytes = await hmacSha256(signingKey, stringToSign);
        expect(Buffer.from(sigBytes).toString('hex')).toBe(
            '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'
        );
    });

    it('hmacSha256 & bytesToHex work with Uint8Array and string inputs and subarray views', async () => {
        const backing = new Uint8Array([99, 99, 0x61, 0x62, 99]);
        const view = backing.subarray(2, 4); // 'ab' with non-zero byteOffset
        const viaView = await hmacSha256(view, 'data');
        const viaAb = await hmacSha256(new Uint8Array([0x61, 0x62]), new TextEncoder().encode('data'));
        expect(Buffer.from(viaView).toString('hex')).toBe(Buffer.from(viaAb).toString('hex'));
        expect(Buffer.from(viaView).toString('hex')).toBe(
            createHmac('sha256', Buffer.from('ab')).update('data').digest('hex')
        );
        const emptyHex = await sha256HexWebCrypto(new Uint8Array(0));
        expect(emptyHex).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    });
});

// ---------------------------------------------------------------------------
// ⑥ Method whitelist, rootPrefix defaults/overrides, URL styles, secure context
// ---------------------------------------------------------------------------

describe('A15 S3Client URL styles, rootPrefix rules, method whitelist and secure context', () => {
    it('⑥ across mixed operations transport only receives GET/PUT/DELETE — never HEAD or POST; default rootPrefix ebk-sync/v1', async () => {
        const { calls, transport } = createRecordingTransport((req, idx) => {
            if (req.method === 'PUT') {
                return new Response(null, { status: 200, headers: { ETag: '"e"' } });
            }
            if (req.method === 'DELETE') {
                return new Response(null, { status: idx % 2 === 0 ? 204 : 404 });
            }
            if (new URL(req.url).searchParams.get('list-type') === '2') {
                const u = new URL(req.url);
                const page2 = u.searchParams.has('continuation-token');
                return new Response(xmlListResult({
                    keys: page2
                        ? ['ebk-sync/v1/changes/b.json']
                        : ['ebk-sync/v1/manifest.json'],
                    isTruncated: !page2,
                    ...(page2 ? {} : { nextToken: 'tok-2' })
                }), { status: 200 });
            }
            return new Response('hello', { status: 200, headers: { ETag: '"g"' } });
        });
        const s3 = makeS3(transport); // rootPrefix omitted -> default 'ebk-sync/v1', usePathStyle omitted -> true

        await s3.putObject('manifest.json', '{"v":1}', { contentType: 'application/json' });
        await s3.getObject('manifest.json');
        await s3.listObjects('', { startAfter: 'manifest.json' });
        await s3.deleteObject('confirm/dev1/x.json');
        await s3.deleteObject('confirm/dev1/absent.json');

        expect(calls.length).toBe(6);
        for (const call of calls) {
            expect(['GET', 'PUT', 'DELETE']).toContain(call.method);
            expect(call.method).not.toBe('HEAD');
            expect(call.method).not.toBe('POST');
            verifyWireSigV4(call);
        }
        // Default rootPrefix applied on PUT/GET/DELETE paths and LIST prefix/start-after query.
        expect(new URL(callAt(calls, 0).url).pathname).toBe('/test-bucket/ebk-sync/v1/manifest.json');
        const listUrl = new URL(callAt(calls, 2).url);
        expect(listUrl.pathname).toBe('/test-bucket'); // no trailing slash after bucket for LIST
        expect(listUrl.searchParams.get('prefix')).toBe('ebk-sync/v1/');
        expect(listUrl.searchParams.get('start-after')).toBe('ebk-sync/v1/manifest.json');
    });

    it('supports custom rootPrefix "", "/" and "/custom-root/" with relative keys & startAfter', async () => {
        for (const [configuredRoot, expectedFullPrefix] of [
            ['', ''],
            ['/', ''],
            ['/custom-root/', 'custom-root']
        ] as const) {
            const { calls, transport } = createRecordingTransport((req) => {
                const isList = new URL(req.url).searchParams.get('list-type') === '2';
                if (isList) {
                    const p = expectedFullPrefix ? `${expectedFullPrefix}/` : '';
                    return new Response(xmlListResult({
                        keys: [`${p}outbox/dev1/a.json`],
                        isTruncated: false
                    }), { status: 200 });
                }
                return new Response('{}', { status: 200 });
            });
            const s3 = makeS3(transport, { rootPrefix: configuredRoot });

            await s3.putObject('outbox/dev1/a.json', '{}');
            await s3.getObject('outbox/dev1/a.json');
            const listed = await s3.listObjects('outbox/', { startAfter: 'outbox/dev1/a.json' });

            expect(listed).toEqual([{ key: 'outbox/dev1/a.json' }]);
            const expectedPutPath = expectedFullPrefix
                ? `/test-bucket/${expectedFullPrefix}/outbox/dev1/a.json`
                : '/test-bucket/outbox/dev1/a.json';
            expect(new URL(callAt(calls, 0).url).pathname).toBe(expectedPutPath);

            const listU = new URL(callAt(calls, 2).url);
            const expectedListPrefix = expectedFullPrefix ? `${expectedFullPrefix}/outbox/` : 'outbox/';
            expect(listU.searchParams.get('prefix')).toBe(expectedListPrefix);
            const expectedStartAfter = expectedFullPrefix
                ? `${expectedFullPrefix}/outbox/dev1/a.json`
                : 'outbox/dev1/a.json';
            expect(listU.searchParams.get('start-after')).toBe(expectedStartAfter);
        }
    });

    it('supports endpoint base path (percent-encoded once, trailing slash stripped) and virtual-host style with port host signing', async () => {
        // Path-style with base path containing space + trailing slash.
        const pathMock = createRecordingTransport((req) => {
            if (new URL(req.url).searchParams.get('list-type') === '2') {
                return new Response(xmlListResult({ keys: ['base/a b.json'], isTruncated: false }), { status: 200 });
            }
            return new Response('ok', { status: 200, headers: { ETag: '"e"' } });
        });
        const s3Path = makeS3(pathMock.transport, {
            endpoint: 'http://127.0.0.1:9000/s3%20base/',
            rootPrefix: 'base'
        });
        await s3Path.putObject('a b.json', 'x');
        await s3Path.getObject('a b.json');
        const listed = await s3Path.listObjects('');
        expect(listed).toEqual([{ key: 'a b.json' }]);

        expect(callAt(pathMock.calls, 0).url.startsWith('http://127.0.0.1:9000/s3%20base/test-bucket/base/a%20b.json')).toBe(true);
        expect(callAt(pathMock.calls, 0).url.includes('%2520')).toBe(false); // basePath %20 never double-encoded
        const listU = new URL(callAt(pathMock.calls, 2).url);
        expect(listU.pathname).toBe('/s3%20base/test-bucket'); // exact `<basePath>/<bucket>`, no trailing slash
        expect(callAt(pathMock.calls, 2).url).toContain('prefix=base%2F');
        for (const c of pathMock.calls) {
            verifyWireSigV4(c);
        }

        // Virtual-host style (`usePathStyle: false`).
        const vhMock = createRecordingTransport((req) => {
            if (new URL(req.url).searchParams.get('list-type') === '2') {
                return new Response(xmlListResult({
                    keys: ['ebk-sync/v1/changes/1.json'],
                    isTruncated: false
                }), { status: 200 });
            }
            return new Response('vh-body', { status: 200 });
        });
        const s3Vh = makeS3(vhMock.transport, {
            endpoint: 'http://s3.example.test:9000',
            usePathStyle: false
        });
        await s3Vh.putObject('changes/1.json', 'abc');
        await s3Vh.getObject('changes/1.json');
        await s3Vh.listObjects('changes/');

        const uPut = new URL(callAt(vhMock.calls, 0).url);
        expect(uPut.host).toBe('test-bucket.s3.example.test:9000');
        expect(uPut.pathname).toBe('/ebk-sync/v1/changes/1.json');
        expect(callAt(vhMock.calls, 0).headers['host']).toBe('test-bucket.s3.example.test:9000');

        const uList = new URL(callAt(vhMock.calls, 2).url);
        expect(uList.host).toBe('test-bucket.s3.example.test:9000');
        expect(uList.pathname).toBe('/');
        expect(uList.searchParams.get('prefix')).toBe('ebk-sync/v1/changes/');

        for (const c of vhMock.calls) {
            verifyWireSigV4(c);
        }
    });

    it('S3Client structurally satisfies AckS3 (A18), BucketListGetS3 (A21) and BootstrapS3 (A21)', async () => {
        const { transport } = createRecordingTransport(() => new Response(null, { status: 404 }));
        const s3: S3Client = makeS3(transport);

        const ackS3: AckS3 = s3;
        const bucketListGetS3: BucketListGetS3 = s3;
        const bootstrapS3: BootstrapS3 = s3;

        expect(ackS3).toBe(s3);
        expect(bucketListGetS3).toBe(s3);
        expect(bootstrapS3).toBe(s3);
        await expect(ackS3.getObject('a')).resolves.toBeNull();
        await expect(bucketListGetS3.getObject('a', { ifNoneMatch: '*' })).resolves.toBeNull();
        await expect(bootstrapS3.getObject('manifest.json')).resolves.toBeNull();
    });

    it('re-exports relative key helpers and S3Error consistently from s3Types.ts and s3Client.ts', async () => {
        const { manifestKey, outboxKey, changesKey, DEFAULT_ROOT_PREFIX } = await import('../s3Types.ts');
        expect(manifestKey()).toBe('manifest.json');
        expect(outboxKey('dev1', 12)).toBe('outbox/dev1/000000000012.json');
        expect(changesKey(1, 1700000000000)).toBe('changes/000000000001-1700000000000.json');
        expect(DEFAULT_ROOT_PREFIX).toBe('ebk-sync/v1');
        expect(isS3StatusError(new S3Error(412), 412)).toBe(true);
        expect(isS3StatusError(new Error('network'), 412)).toBe(false);
        expect(isS3StatusError(null, 412)).toBe(false);
    });

    it('throws clear error mentioning crypto.subtle and secure context when WebCrypto is unavailable', async () => {
        const { calls, transport } = createRecordingTransport(() => new Response('{}', { status: 200 }));
        const s3 = makeS3(transport);

        vi.stubGlobal('crypto', undefined);
        await expect(hmacSha256(new Uint8Array([1]), 'x')).rejects.toThrow(/crypto\.subtle.*secure context/i);
        await expect(sha256HexWebCrypto(new Uint8Array([1]))).rejects.toThrow(/crypto\.subtle.*secure context/i);
        await expect(s3.getObject('manifest.json')).rejects.toThrow(/crypto\.subtle.*secure context/i);
        await expect(s3.putObject('manifest.json', '{}')).rejects.toThrow(/crypto\.subtle.*secure context/i);
        await expect(s3.listObjects('')).rejects.toThrow(/crypto\.subtle.*secure context/i);
        expect(calls.length).toBe(0); // fails before any HTTP transport call

        vi.unstubAllGlobals();
        vi.stubGlobal('crypto', { subtle: undefined });
        await expect(s3.deleteObject('manifest.json')).rejects.toThrow(/crypto\.subtle/i);
        expect(calls.length).toBe(0);
    });
});
