/**
 * Cross-end sync protocol types & constants (task A01, contract §2.2).
 *
 * Field names are pinned and shared with sync-daemon (Go):
 * - Outer envelope fields use camelCase.
 * - `RowData` keys use snake_case SQLite / XORM column names.
 * - ID columns (`kind = 'id'`) are decimal strings; `clientSessionId` is a UUID string.
 */

export const SCHEMA_VERSION = 1;
export const PROTOCOL_V = 1;
export const DEFAULT_ROOT_PREFIX = 'ebk-sync/v1';

/** Exact 10 logical mirror table names shared by TS and Go. */
export type MirrorTableName =
    | 'account'
    | 'transaction_category'
    | 'transaction_tag'
    | 'transaction_tag_group'
    | 'transaction_template'
    | 'transaction'
    | 'transaction_tag_index'
    | 'transaction_notes'
    | 'transaction_picture_info'
    | 'user';

/** All 10 mirror table names in canonical order. */
export const MIRROR_TABLE_NAMES: readonly MirrorTableName[] = [
    'account',
    'transaction_category',
    'transaction_tag',
    'transaction_tag_group',
    'transaction_template',
    'transaction',
    'transaction_tag_index',
    'transaction_notes',
    'transaction_picture_info',
    'user',
];

/** Flat DB row keyed by snake_case column names. */
export type RowData = Record<string, unknown>;

export type ChangeOrigin = 'replay' | 'hold';

/** Origin/replay tag attached by daemon (Go `protocol.RowTag`, json tags `origin`/`replayRef`). */
export interface RowTag {
    origin: ChangeOrigin;
    replayRef: string;
}

/**
 * Staging picture reference carried inside `OutboxEnvelope.offlinePictures`.
 * MUST contain exactly these 4 fields (never `localPath` or `uploaded`).
 */
export interface OfflinePictureRef {
    key: string;
    sha256: string;
    ext: string;
    clientSessionId: string;
}

/** Local persisted form of a staging picture (stored in `outbox.offline_pictures_json`). */
export interface OfflinePictureLocalItem extends OfflinePictureRef {
    localPath: string;
    uploaded: boolean;
}

/**
 * Outbox envelope (`outbox/<deviceId>/<seq:12>.json`).
 * `payload` mirrors `TransactionCreateRequest` with `pictureIds: []` and `time` in Unix seconds;
 * outer `clientSessionId` equals `payload.clientSessionId` (both non-empty).
 */
export interface OutboxEnvelope {
    v: number;
    epoch: number;
    deviceId: string;
    seq: number;
    localId: string;
    relatedLocalId: string | null;
    clientSessionId: string;
    /** Unix seconds; stable across re-pushes of the same row. */
    createdAt: number;
    /** `sha256Hex(canonicalJson(payload))` as lowercase hex. */
    payloadHash: string;
    offlinePictures?: OfflinePictureRef[];
    payload: Record<string, unknown>;
}

export type AckStatus = 'success' | 'failed';

export type AckErrorCode =
    | 'before_balance_modification'
    | 'server_rejected'
    | 'picture_upload_rejected'
    | 'confirmed_not_created'
    | 'auth_error';

export const ACK_ERROR_CODES: readonly AckErrorCode[] = [
    'before_balance_modification',
    'server_rejected',
    'picture_upload_rejected',
    'confirmed_not_created',
    'auth_error',
];

export interface AckError {
    code: AckErrorCode;
    errorCode: number;
    message: string;
}

/** Fields common to both success and failed ack envelopes. */
export interface AckEnvelopeBase {
    v: number;
    epoch: number;
    deviceId: string;
    seq: number;
    localId: string;
    relatedLocalId: string | null;
}

/** Successful ack: `serverId` and full server rows populated, `error` null. */
export interface AckSuccessEnvelope extends AckEnvelopeBase {
    status: 'success';
    serverId: string;
    relatedServerId: string | null;
    /** Server row `transaction_time` (Unix ms), not POST `time` seconds. */
    serverTransactionTime: number;
    relatedServerTransactionTime: number | null;
    serverTagIndexIds?: string[];
    serverTransaction: RowData;
    relatedServerTransaction: RowData | null;
    serverTagIndexes: RowData[];
    serverNotes: RowData | null;
    serverPictureInfos: RowData[];
    /** Unix seconds. */
    replayedAt?: number;
    error?: null;
}

/**
 * Failed ack: `serverId` null or omitted; server fields omitted/null/empty when present;
 * `error` carries `{code, errorCode, message}` (frontend persists `JSON.stringify(error)` to `outbox.last_error`).
 */
export interface AckFailedEnvelope extends AckEnvelopeBase {
    status: 'failed';
    serverId?: string | null;
    relatedServerId?: string | null;
    serverTransactionTime?: number | null;
    relatedServerTransactionTime?: number | null;
    serverTagIndexIds?: string[];
    serverTransaction?: RowData | null;
    relatedServerTransaction?: RowData | null;
    serverTagIndexes?: RowData[];
    serverNotes?: RowData | null;
    serverPictureInfos?: RowData[];
    replayedAt?: number;
    error?: AckError | null;
}

/** Ack envelope (`acks/<deviceId>/<seq:12>.json`); narrow by `ack.status`. */
export type AckEnvelope = AckSuccessEnvelope | AckFailedEnvelope;

/**
 * Confirm envelope (`confirm/<deviceId>/<tsMs:13>-<rand4>.json`).
 * Empty arrays are omitted; never PUT when both `ackedSeqs` and `ignoredSeqs` are empty/absent.
 */
export interface ConfirmEnvelope {
    v: number;
    epoch: number;
    deviceId: string;
    /** Unix seconds. */
    createdAt: number;
    ackedSeqs?: number[];
    ignoredSeqs?: number[];
}

export type ChangeOp = 'upsert' | 'delete';

/** Row entry in a `ChangeEnvelope` (`recordId` is the decimal PK string of the table). */
export interface ChangeRow {
    table: string;
    recordId: string;
    op: ChangeOp;
    /** Full `RowData` on `upsert`; omitted on `delete`. */
    data?: RowData;
    origin?: ChangeOrigin;
    replayRef?: string;
}

/** Changes batch (`changes/<batchSeq:12>-<tsMs:13>.json`); key's first 12 digits equal `batchSeq`. */
export interface ChangeEnvelope {
    v: number;
    epoch: number;
    batchSeq: number;
    rows: ChangeRow[];
}

/** Bootstrap full snapshot (`snapshot/bootstrap-<tsMs:13>.json.gz`, gzip-compressed JSON). */
export interface BootstrapEnvelope {
    v: number;
    epoch: number;
    batchSeq: number;
    /** Cursor relative key of `batchSeq`; may be `""` when no changes batch exists yet. */
    lastChangesKey: string;
    /** Unix seconds. */
    createdAt: number;
    tables: Record<string, RowData[]>;
}

/** Protocol manifest (`manifest.json`). */
export interface Manifest {
    v: number;
    uid: string;
    epoch: number;
    schemaVersion: number;
    bootstrapKey: string;
    /** Unix seconds. */
    updatedAt: number;
}

/** Per-device replayed high-water mark (`device_state/<deviceId>.json`). */
export interface DeviceStateFile {
    v: number;
    epoch: number;
    deviceId: string;
    maxReplayedSeq: number;
    /** Unix seconds. */
    updatedAt: number;
}

/** Daemon high-water state (`daemon_state.json`). */
export interface DaemonStateFile {
    v: number;
    epoch: number;
    lastIssuedBatchSeq: number;
    lastChangesKey: string;
    /** Unix seconds. */
    updatedAt: number;
}

export type InboxCommandType =
    | 'bind_tx'
    | 'replay_once'
    | 'return_failed'
    | 'bind_pic'
    | 'retry_pic_upload'
    | 'abandon_pic_and_fail';

/** Human inbox command JSON (`inbox/<unixMs>-<id>.json`, §2.2). */
export interface InboxCommand {
    id: string;
    type: InboxCommandType;
    deviceId: string;
    seq: number;
    serverId?: string;
    pictureId?: string;
    stagingKey?: string;
    createdAt: number;
}
