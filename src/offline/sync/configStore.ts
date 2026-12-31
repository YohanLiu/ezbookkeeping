/**
 * Offline device configuration persistence and QR / pasted-JSON parsing (U01).
 *
 * Storage split (security invariant):
 * - Non-sensitive metadata (`OfflineDeviceConfig`) lives in `platform.keyValueStore` under
 *   `ebk_offline_device_config_v1` (JSON string with `v: 1`). AK/SK are NEVER written there.
 * - `accessKey` / `secretKey` live ONLY in `platform.secureStore` under `ebk_s3_access_key` and
 *   `ebk_s3_secret_key` respectively.
 */

import { validateDeviceId } from '../protocol/codec.ts';
import type { Platform } from '../platform/ports.ts';

export const OFFLINE_DEVICE_CONFIG_KEY = 'ebk_offline_device_config_v1';
export const OFFLINE_S3_ACCESS_KEY_SECRET = 'ebk_s3_access_key';
export const OFFLINE_S3_SECRET_KEY_SECRET = 'ebk_s3_secret_key';

export interface OfflineDeviceConfig {
    v: 1;
    s3Endpoint: string;
    s3Region: string;
    bucket: string;
    rootPrefix?: string;
    deviceId: string;
    uid?: string;
    macBaseUrl?: string;
}

export type OfflineDeviceConfigWithSecrets = OfflineDeviceConfig & {
    accessKey: string;
    secretKey: string;
};

type PlatformPort = Pick<Platform, 'keyValueStore' | 'secureStore'>;
type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Generates a fresh device ID of the form `dev-<8 lowercase hex chars>`. */
export function generateOfflineDeviceId(): string {
    const bytes = new Uint8Array(4);
    globalThis.crypto.getRandomValues(bytes);
    let hex = '';
    for (const b of bytes) {
        hex += b.toString(16).padStart(2, '0');
    }
    return `dev-${hex}`;
}

function requireNonEmptyString(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${label} 不能为空`);
    }
    return value.trim();
}

/**
 * Validates a full device config (including secrets). Throws a Chinese error message on invalid input.
 */
export function validateOfflineDeviceConfig(cfg: unknown): asserts cfg is OfflineDeviceConfigWithSecrets {
    if (!isRecord(cfg)) {
        throw new Error('设备配置必须是 JSON 对象');
    }
    requireNonEmptyString(cfg['s3Endpoint'], 'S3 端点地址 (s3Endpoint)');
    requireNonEmptyString(cfg['s3Region'], 'S3 地域 (s3Region)');
    requireNonEmptyString(cfg['bucket'], 'S3 存储桶 (bucket)');
    requireNonEmptyString(cfg['accessKey'], 'S3 AccessKey (accessKey)');
    requireNonEmptyString(cfg['secretKey'], 'S3 SecretKey (secretKey)');

    const deviceId = cfg['deviceId'];
    if (typeof deviceId !== 'string' || deviceId.trim() === '' || !validateDeviceId(deviceId)) {
        throw new Error('设备 ID (deviceId) 非法：不能为空且只能包含字母、数字、下划线或短横线，不能包含冒号(:)');
    }
}

function toNonSecretConfig(cfg: OfflineDeviceConfigWithSecrets): OfflineDeviceConfig {
    const nonSecret: OfflineDeviceConfig = {
        v: 1,
        s3Endpoint: cfg.s3Endpoint,
        s3Region: cfg.s3Region,
        bucket: cfg.bucket,
        deviceId: cfg.deviceId
    };
    if (cfg.rootPrefix !== undefined) {
        nonSecret.rootPrefix = cfg.rootPrefix;
    }
    if (cfg.uid !== undefined && cfg.uid !== '') {
        nonSecret.uid = cfg.uid;
    }
    if (cfg.macBaseUrl !== undefined && cfg.macBaseUrl !== '') {
        nonSecret.macBaseUrl = cfg.macBaseUrl;
    }
    return nonSecret;
}

/**
 * Persists non-sensitive config to `keyValueStore` and AK/SK to `secureStore`.
 * Validates ALL required fields (and deviceId legality) before writing anything.
 */
export async function saveOfflineDeviceConfig(
    platform: PlatformPort,
    cfg: OfflineDeviceConfigWithSecrets
): Promise<void> {
    validateOfflineDeviceConfig(cfg);
    const normalized: OfflineDeviceConfigWithSecrets = {
        ...toNonSecretConfig(cfg),
        accessKey: cfg.accessKey.trim(),
        secretKey: cfg.secretKey.trim()
    };
    // Defensive copy restricted to known non-secret keys only.
    const nonSecretJson = JSON.stringify(toNonSecretConfig(normalized));
    await platform.keyValueStore.setItem(OFFLINE_DEVICE_CONFIG_KEY, nonSecretJson);
    await platform.secureStore.setSecret(OFFLINE_S3_ACCESS_KEY_SECRET, normalized.accessKey);
    await platform.secureStore.setSecret(OFFLINE_S3_SECRET_KEY_SECRET, normalized.secretKey);
}

function readNonSecretConfig(raw: unknown): OfflineDeviceConfig | null {
    if (!isRecord(raw)) {
        return null;
    }
    try {
        const deviceId = raw['deviceId'];
        const s3Endpoint = raw['s3Endpoint'];
        const s3Region = raw['s3Region'];
        const bucket = raw['bucket'];
        if (typeof deviceId !== 'string' || !validateDeviceId(deviceId) ||
            typeof s3Endpoint !== 'string' || s3Endpoint.trim() === '' ||
            typeof s3Region !== 'string' || s3Region.trim() === '' ||
            typeof bucket !== 'string' || bucket.trim() === '') {
            return null;
        }
        const cfg: OfflineDeviceConfig = {
            v: 1,
            s3Endpoint,
            s3Region,
            bucket,
            deviceId
        };
        if (typeof raw['rootPrefix'] === 'string') {
            cfg.rootPrefix = raw['rootPrefix'];
        }
        if (typeof raw['uid'] === 'string' && raw['uid'] !== '') {
            cfg.uid = raw['uid'];
        }
        if (typeof raw['macBaseUrl'] === 'string' && raw['macBaseUrl'] !== '') {
            cfg.macBaseUrl = raw['macBaseUrl'];
        }
        return cfg;
    } catch {
        return null;
    }
}

/**
 * Loads persisted config (joining KV metadata with secure-store secrets).
 * Returns `null` when any required field or secret is missing, or when stored JSON is corrupt.
 */
export async function loadOfflineDeviceConfig(
    platform: PlatformPort
): Promise<OfflineDeviceConfigWithSecrets | null> {
    const rawText = await platform.keyValueStore.getItem(OFFLINE_DEVICE_CONFIG_KEY);
    if (rawText === null || rawText.trim() === '') {
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText) as unknown;
    } catch {
        return null;
    }
    const nonSecret = readNonSecretConfig(parsed);
    if (!nonSecret) {
        return null;
    }
    const accessKey = await platform.secureStore.getSecret(OFFLINE_S3_ACCESS_KEY_SECRET);
    const secretKey = await platform.secureStore.getSecret(OFFLINE_S3_SECRET_KEY_SECRET);
    if (typeof accessKey !== 'string' || accessKey.trim() === '' ||
        typeof secretKey !== 'string' || secretKey.trim() === '') {
        return null;
    }
    return { ...nonSecret, accessKey, secretKey };
}

/** Removes both non-sensitive metadata and stored secrets. */
export async function clearOfflineDeviceConfig(platform: PlatformPort): Promise<void> {
    await platform.keyValueStore.removeItem(OFFLINE_DEVICE_CONFIG_KEY);
    await platform.secureStore.removeSecret(OFFLINE_S3_ACCESS_KEY_SECRET);
    await platform.secureStore.removeSecret(OFFLINE_S3_SECRET_KEY_SECRET);
}

function pickFirstString(records: RawRecord[], keys: readonly string[]): string | undefined {
    for (const rec of records) {
        for (const key of keys) {
            const value = rec[key];
            if (typeof value === 'string' && value.trim() !== '') {
                return value;
            }
        }
    }
    return undefined;
}

/**
 * Pure parser for pasted / QR config JSON (no side effects, never persists).
 *
 * Accepts flat camelCase/snake_case fields, or nested under `s3` / `config` / `data` / `s3Config`.
 * `deviceId` is optional here: when omitted a fresh `dev-<8 hex>` ID is generated and included in the
 * returned normalized object. Throws Chinese `Error` messages on malformed JSON or invalid fields.
 */
export function parseOfflineConfigJSON(text: string): OfflineDeviceConfigWithSecrets {
    if (typeof text !== 'string' || text.trim() === '') {
        throw new Error('配置内容为空，请粘贴或扫描完整的配置 JSON');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text) as unknown;
    } catch {
        throw new Error('配置 JSON 格式非法，无法解析');
    }
    if (!isRecord(parsed)) {
        throw new Error('配置 JSON 必须是对象格式');
    }
    const records: RawRecord[] = [parsed];
    for (const key of ['s3', 'config', 'data', 's3Config', 'offlineConfig']) {
        const nested = parsed[key];
        if (isRecord(nested)) {
            records.push(nested);
        }
    }

    const rawDeviceId = pickFirstString(records, ['deviceId', 'device_id']);
    const deviceId = rawDeviceId === undefined ? generateOfflineDeviceId() : rawDeviceId;

    const candidate = {
        v: 1 as const,
        s3Endpoint: pickFirstString(records, ['s3Endpoint', 's3_endpoint', 'endpoint']) ?? '',
        s3Region: pickFirstString(records, ['s3Region', 's3_region', 'region']) ?? '',
        bucket: pickFirstString(records, ['bucket']) ?? '',
        deviceId,
        accessKey: pickFirstString(records, ['accessKey', 'access_key', 'accessKeyId', 'access_key_id']) ?? '',
        secretKey: pickFirstString(records, ['secretKey', 'secret_key']) ?? ''
    } as OfflineDeviceConfigWithSecrets;

    const rootPrefix = pickFirstString(records, ['rootPrefix', 'root_prefix']);
    if (rootPrefix !== undefined) {
        candidate.rootPrefix = rootPrefix;
    }
    const uid = pickFirstString(records, ['uid', 'userId', 'user_id']);
    if (uid !== undefined) {
        candidate.uid = uid;
    }
    const macBaseUrl = pickFirstString(records, ['macBaseUrl', 'mac_base_url']);
    if (macBaseUrl !== undefined) {
        candidate.macBaseUrl = macBaseUrl;
    }

    validateOfflineDeviceConfig(candidate);
    return {
        ...toNonSecretConfig(candidate),
        accessKey: candidate.accessKey.trim(),
        secretKey: candidate.secretKey.trim()
    };
}

/**
 * Serializes a full config to compact JSON (debug / offline self-check parity with daemon QR JSON).
 * Warning: output contains AK/SK in plaintext — never store this string in `keyValueStore`.
 */
export function buildConfigQrPayloadJSON(cfg: OfflineDeviceConfigWithSecrets): string {
    const full: OfflineDeviceConfigWithSecrets = {
        ...toNonSecretConfig(cfg),
        accessKey: cfg.accessKey,
        secretKey: cfg.secretKey
    };
    validateOfflineDeviceConfig(full);
    return JSON.stringify(full);
}
