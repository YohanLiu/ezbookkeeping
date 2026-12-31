// Package protocol defines the cross-end (TypeScript client <-> Go sync-daemon) and
// cross-package JSON envelopes and constants of the offline-sync protocol (contract §2.2,
// mirrored by src/offline/protocol/types.ts).
//
// Encoding rules (§2.2):
//   - Outer envelope fields are camelCase (json tags below; never snake_case / PascalCase).
//   - RowData objects (ChangeRow.Data, AckEnvelope.Server* rows, BootstrapEnvelope.Tables)
//     are keyed by snake_case SQLite / XORM column names; callers supply those keys inside maps.
//   - Payload on OutboxEnvelope is a TransactionCreateRequest API object (camelCase keys such as
//     type, categoryId, sourceAccountId, time, pictureIds, clientSessionId), NOT a RowData.
//   - ID-valued strings (serverId, recordId, Manifest.UID, ID columns inside RowData, etc.) are
//     decimal strings to avoid JS Number (>2^53) precision loss.
//
// Timestamp unit conventions (all int64 unless noted):
//   - OutboxEnvelope.CreatedAt: Unix SECONDS; must be persisted from outbox.created_at so
//     re-pushing the same outbox row produces byte-identical envelopes (A04). Payload["time"]
//     is also Unix SECONDS (business transaction time, unchanged across retries).
//   - AckEnvelope.ServerTransactionTime / RelatedServerTransactionTime: Unix MILLISECONDS
//     (server row transaction_time, not POST time seconds).
//   - AckEnvelope.ReplayedAt: Unix SECONDS.
//   - ConfirmEnvelope.CreatedAt: Unix SECONDS (its object key uses a 13-digit Unix ms tsMs prefix).
//   - BootstrapEnvelope.CreatedAt: Unix SECONDS.
//   - Manifest.UpdatedAt, DeviceStateFile.UpdatedAt, DaemonStateFile.UpdatedAt: Unix SECONDS.
//   - InboxCommand.CreatedAt: Unix MILLISECONDS, matching the inbox/<unixMs>-<id>.json filename
//     timestamp (§2.2). Consumers must not depend on CreatedAt for ordering (inbox files are
//     ordered by filename). Note: C15 EnqueueCommand prose mentions Unix seconds for filling a
//     zero CreatedAt; prefer time.Now().UnixMilli() to keep field and filename units aligned.
package protocol

// Protocol version, schema version, and bucket root prefix defaults.
const (
	ProtocolV         = 1
	SchemaVersion     = 1
	DefaultRootPrefix = "ebk-sync/v1"

	// DefaultEpoch is the initial manifest / sync epoch (manifest epoch starts at 1 and only
	// increments on disaster rebuild, never resets).
	DefaultEpoch int64 = 1
	// InitialEpoch is an alias of DefaultEpoch (epoch = 1 on a fresh bucket).
	InitialEpoch int64 = DefaultEpoch
)

// Ack / replay_ledger error code strings (error.code in §2.2 and replay_ledger.code).
const (
	CodeBeforeBalanceModification = "before_balance_modification"
	CodeServerRejected            = "server_rejected"
	CodePictureUploadRejected     = "picture_upload_rejected"
	CodeConfirmedNotCreated       = "confirmed_not_created"
	CodeAuthError                 = "auth_error"
)

// Status constants.
//
// Mobile local outbox.status values (plan §7.2):
//
//	pending -> pushed -> (acked | failed), and failed -> abandoned.
//
// AckEnvelope.Status and replay_ledger.status values:
//
//	StatusSuccess ("success") and StatusFailed ("failed") (ledger status is never "acked").
const (
	// Mobile local SQLite outbox.status values:
	StatusPending   = "pending"
	StatusPushed    = "pushed"
	StatusAcked     = "acked"
	StatusFailed    = "failed" // shared by mobile outbox, AckEnvelope.Status, and replay_ledger.status
	StatusAbandoned = "abandoned"

	// StatusSuccess is AckEnvelope.Status == "success" and replay_ledger.status == 'success'.
	// (Mobile local outbox uses StatusAcked = "acked" after applying a success ack.)
	StatusSuccess = "success"
)

// in_flight.state values (crash / outcome state of an in-flight replay).
const (
	StatePosting = "posting"
	StateUnknown = "unknown"
)

// in_flight.stage values (which POST stage the in-flight row is guarding).
const (
	StagePictureUpload = "picture_upload"
	StageTransaction   = "transaction"
)

// ChangeRow.Op values (§2.2 changes envelope row operation).
const (
	OpUpsert = "upsert"
	OpDelete = "delete"
)

// Local SQLite outbox.op values written by A06 (create.ts) and plan §7.2 (`op TEXT`):
//
//	type === 4 (transfer) -> "add_transfer"; otherwise -> "add_transaction".
//
// These are the local outbox column values, distinct from ChangeRow.Op ("upsert"/"delete").
const (
	OutboxOpAddTransaction = "add_transaction"
	OutboxOpAddTransfer    = "add_transfer"

	// OpAddTransaction and OpAddTransfer are aliases of OutboxOpAddTransaction / OutboxOpAddTransfer
	// so callers referencing OpAddTransaction get the exact A06 value ("add_transaction", not "add").
	OpAddTransaction = OutboxOpAddTransaction
	OpAddTransfer    = OutboxOpAddTransfer
)

// ChangeRow.Origin / RowTag.Origin values (§2.2 D19 tags).
const (
	OriginReplay = "replay"
	OriginHold   = "hold"
)

// InboxCommand.Type values (§2.2 human inbox commands; shared by C14/C15 and replay).
const (
	ActionBindTx            = "bind_tx"
	ActionReplayOnce        = "replay_once"
	ActionReturnFailed      = "return_failed"
	ActionBindPic           = "bind_pic"
	ActionRetryPicUpload    = "retry_pic_upload"
	ActionAbandonPicAndFail = "abandon_pic_and_fail"
)

// Mirror table names (§2.2 / A01 MirrorTableName; snake_case SQLite table names).
const (
	TableAccount                = "account"
	TableTransactionCategory    = "transaction_category"
	TableTransactionTag         = "transaction_tag"
	TableTransactionTagGroup    = "transaction_tag_group"
	TableTransactionTemplate    = "transaction_template"
	TableTransaction            = "transaction"
	TableTransactionTagIndex    = "transaction_tag_index"
	TableTransactionNotes       = "transaction_notes"
	TableTransactionPictureInfo = "transaction_picture_info"
	TableUser                   = "user"
)

// RowData is a flat database row keyed by snake_case SQLite/XORM column names.
// It is a type alias for map[string]any, so map[string]any and RowData are interchangeable.
// Value encoding (§2.2): kind='id' -> decimal string; kind='bool' -> bool; kind='int' -> number;
// kind='text'/'blobText' -> UTF-8 string (or nil for SQL NULL).
type RowData = map[string]any

// OfflinePictureRef is a staging picture reference in OutboxEnvelope.offlinePictures.
// It MUST contain exactly these 4 fields (never localPath or uploaded).
type OfflinePictureRef struct {
	Key             string `json:"key"`
	Sha256          string `json:"sha256"`
	Ext             string `json:"ext"`
	ClientSessionID string `json:"clientSessionId"`
}

// OutboxEnvelope is the bucket outbox object `outbox/<deviceId>/<seq:12>.json` (§2.2).
type OutboxEnvelope struct {
	V        int    `json:"v"`
	Epoch    int64  `json:"epoch"`
	DeviceID string `json:"deviceId"`
	Seq      int64  `json:"seq"`
	LocalID  string `json:"localId"`
	// RelatedLocalID is the transfer second-leg negative local ID, or nil -> JSON `null` (non-transfer).
	// No omitempty: §2.2 requires explicit `"relatedLocalId":null` when nil.
	RelatedLocalID  *string `json:"relatedLocalId"`
	ClientSessionID string  `json:"clientSessionId"`
	// CreatedAt is Unix seconds, persisted from outbox.created_at (stable across re-pushes).
	CreatedAt int64 `json:"createdAt"`
	// PayloadHash is lowercase hex sha256Hex(canonicalJson(payload)) of the original payload
	// (with pictureIds: []), unchanged by daemon picture-ID substitution.
	PayloadHash string `json:"payloadHash"`
	// OfflinePictures omits the key entirely when empty/nil (matches TS `offlinePictures?`).
	OfflinePictures []OfflinePictureRef `json:"offlinePictures,omitempty"`
	// Payload is the TransactionCreateRequest-shaped object (camelCase API keys, time in Unix
	// seconds, pictureIds always [] on the client, clientSessionId == outer ClientSessionID).
	Payload map[string]any `json:"payload"`
}

// AckError is the `error` object of a failed AckEnvelope (§2.2).
// Clients persist `JSON.stringify(error)` into outbox.last_error.
type AckError struct {
	Code      string `json:"code"`
	ErrorCode int64  `json:"errorCode"`
	Message   string `json:"message"`
}

// AckEnvelope is the bucket ack object `acks/<deviceId>/<seq:12>.json` (§2.2).
// Prefer NewSuccessAck / NewFailedAck so slices serialize cleanly.
//
// JSON marshaling contract (no omitempty on server fields):
//   - Success (Status == StatusSuccess): emits `serverId` (string), `serverTransaction` (object),
//     `serverTagIndexIds` / `serverTagIndexes` / `serverPictureInfos` (arrays, `[]` when empty via
//     NewSuccessAck), nullable related fields as value or `null`, and `"error":null`.
//   - Failed (Status == StatusFailed): emits `"serverId":null`, nullable server fields as `null`
//     (or caller-supplied values), slice server fields as `[]` (via NewFailedAck) or `null` when
//     left nil on a literal, `"error":{"code":...,"errorCode":...,"message":...}`, and
//     `"relatedLocalId"` present (`null` or string). This satisfies both §2.2 line 173
//     ("serverId:null and server fields omitted, null, or empty arrays") and TS AckFailedEnvelope
//     (`serverTransaction?: RowData | null`, `serverTagIndexIds?: string[]`, etc.).
type AckEnvelope struct {
	V              int     `json:"v"`
	Epoch          int64   `json:"epoch"`
	DeviceID       string  `json:"deviceId"`
	Seq            int64   `json:"seq"`
	LocalID        string  `json:"localId"`
	RelatedLocalID *string `json:"relatedLocalId"`
	// Status is StatusSuccess ("success") or StatusFailed ("failed").
	Status string `json:"status"`

	ServerID                     *string          `json:"serverId"`
	RelatedServerID              *string          `json:"relatedServerId"`
	ServerTransactionTime        *int64           `json:"serverTransactionTime"`        // Unix ms (row transaction_time)
	RelatedServerTransactionTime *int64           `json:"relatedServerTransactionTime"` // Unix ms
	ServerTagIndexIDs            []string         `json:"serverTagIndexIds"`
	ServerTransaction            map[string]any   `json:"serverTransaction"`
	RelatedServerTransaction     map[string]any   `json:"relatedServerTransaction"`
	ServerTagIndexes             []map[string]any `json:"serverTagIndexes"`
	ServerNotes                  map[string]any   `json:"serverNotes"`
	ServerPictureInfos           []map[string]any `json:"serverPictureInfos"`

	// ReplayedAt is Unix seconds when replay/ack was recorded (0 if unset on a failed ack).
	ReplayedAt int64 `json:"replayedAt"`
	// Error is nil -> `"error":null` on success (no omitempty, matching §2.2 line 171).
	Error *AckError `json:"error"`
}

// SuccessAckParams holds the inputs for NewSuccessAck.
// All Server* fields match the fields returned by C06 BuildAckFields (AckReadback).
type SuccessAckParams struct {
	Epoch                        int64
	DeviceID                     string
	Seq                          int64
	LocalID                      string
	RelatedLocalID               *string
	ServerID                     string
	RelatedServerID              *string
	ServerTransactionTime        int64 // Unix ms
	RelatedServerTransactionTime *int64
	ServerTagIndexIDs            []string
	ServerTransaction            map[string]any // must be non-nil full main-leg RowData
	RelatedServerTransaction     map[string]any // nil for non-transfer -> null
	ServerTagIndexes             []map[string]any
	ServerNotes                  map[string]any // nil if no notes -> null
	ServerPictureInfos           []map[string]any
	ReplayedAt                   int64 // Unix seconds
}

// NewSuccessAck builds an AckEnvelope with V=ProtocolV, Status=StatusSuccess, and Error=nil.
// Nil ServerTagIndexIDs, ServerTagIndexes, and ServerPictureInfos are normalized to non-nil
// empty slices so they marshal as `[]` (never `null`), satisfying AckSuccessEnvelope's required
// array fields. ServerID is always emitted as a string and nullable fields (RelatedServerID,
// RelatedServerTransaction, RelatedServerTransactionTime, ServerNotes) marshal as value or null.
// Callers must supply a non-nil ServerTransaction map (from C06 BuildAckFields).
func NewSuccessAck(p SuccessAckParams) AckEnvelope {
	serverID := p.ServerID
	serverTxTime := p.ServerTransactionTime
	return AckEnvelope{
		V:                            ProtocolV,
		Epoch:                        p.Epoch,
		DeviceID:                     p.DeviceID,
		Seq:                          p.Seq,
		LocalID:                      p.LocalID,
		RelatedLocalID:               p.RelatedLocalID,
		Status:                       StatusSuccess,
		ServerID:                     &serverID,
		RelatedServerID:              p.RelatedServerID,
		ServerTransactionTime:        &serverTxTime,
		RelatedServerTransactionTime: p.RelatedServerTransactionTime,
		ServerTagIndexIDs:            nonNilStrings(p.ServerTagIndexIDs),
		ServerTransaction:            p.ServerTransaction,
		RelatedServerTransaction:     p.RelatedServerTransaction,
		ServerTagIndexes:             nonNilRows(p.ServerTagIndexes),
		ServerNotes:                  p.ServerNotes,
		ServerPictureInfos:           nonNilRows(p.ServerPictureInfos),
		ReplayedAt:                   p.ReplayedAt,
		Error:                        nil,
	}
}

// NewFailedAck builds an AckEnvelope with V=ProtocolV, Status=StatusFailed, ServerID=nil
// (marshals as `"serverId":null`), nil map server fields (marshal as `null`), empty slice server
// fields (marshal as `[]`), and Error set to {code, errorCode, message}.
// `code` should be one of CodeBeforeBalanceModification, CodeServerRejected,
// CodePictureUploadRejected, CodeConfirmedNotCreated, CodeAuthError.
// `relatedLocalID` is taken from the original outbox envelope (nil -> `"relatedLocalId":null`).
// ReplayedAt defaults to 0; callers may set `ack.ReplayedAt = nowSec` before marshaling if desired.
func NewFailedAck(epoch int64, deviceID string, seq int64, localID string, relatedLocalID *string, code string, errorCode int64, message string) AckEnvelope {
	return AckEnvelope{
		V:                            ProtocolV,
		Epoch:                        epoch,
		DeviceID:                     deviceID,
		Seq:                          seq,
		LocalID:                      localID,
		RelatedLocalID:               relatedLocalID,
		Status:                       StatusFailed,
		ServerID:                     nil,
		RelatedServerID:              nil,
		ServerTransactionTime:        nil,
		RelatedServerTransactionTime: nil,
		ServerTagIndexIDs:            []string{},
		ServerTransaction:            nil,
		RelatedServerTransaction:     nil,
		ServerTagIndexes:             []map[string]any{},
		ServerNotes:                  nil,
		ServerPictureInfos:           []map[string]any{},
		ReplayedAt:                   0,
		Error: &AckError{
			Code:      code,
			ErrorCode: errorCode,
			Message:   message,
		},
	}
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func nonNilRows(s []map[string]any) []map[string]any {
	if s == nil {
		return []map[string]any{}
	}
	return s
}

// ConfirmEnvelope is the phone-to-daemon confirm object
// `confirm/<deviceId>/<tsMs:13>-<rand4>.json` (§2.2).
// Empty slices are omitted from JSON. Callers must never PUT a ConfirmEnvelope when
// IsEmpty() is true (both AckedSeqs and IgnoredSeqs empty/absent).
type ConfirmEnvelope struct {
	V        int    `json:"v"`
	Epoch    int64  `json:"epoch"`
	DeviceID string `json:"deviceId"`
	// CreatedAt is Unix seconds (the object key's <tsMs> prefix is Unix milliseconds).
	CreatedAt   int64   `json:"createdAt"`
	AckedSeqs   []int64 `json:"ackedSeqs,omitempty"`
	IgnoredSeqs []int64 `json:"ignoredSeqs,omitempty"`
}

// IsEmpty reports whether both AckedSeqs and IgnoredSeqs are empty (never PUT in that case).
func (c ConfirmEnvelope) IsEmpty() bool {
	return len(c.AckedSeqs) == 0 && len(c.IgnoredSeqs) == 0
}

// ChangeRow is one row entry in a ChangeEnvelope (§2.2).
// RecordID is the table primary key as a decimal string (e.g. transaction_id, picture_id,
// tag_index_id depending on Table).
type ChangeRow struct {
	Table    string `json:"table"`
	RecordID string `json:"recordId"`
	// Op is OpUpsert ("upsert") or OpDelete ("delete").
	Op string `json:"op"`
	// Data is the full RowData on upsert (snake_case keys inside map); omitted on delete
	// (nil or empty map).
	Data map[string]any `json:"data,omitempty"`
	// Origin is OriginReplay ("replay") or OriginHold ("hold"), omitted when untagged.
	Origin string `json:"origin,omitempty"`
	// ReplayRef is "<deviceId>:<seq>" (replay) or "hold:<deviceId>:<seq>" (hold), omitted when empty.
	ReplayRef string `json:"replayRef,omitempty"`
}

// ChangeEnvelope is a changes batch `changes/<batchSeq:12>-<tsMs:13>.json` (§2.2).
// BatchSeq must equal the 12-digit numeric prefix of its object key.
type ChangeEnvelope struct {
	V        int         `json:"v"`
	Epoch    int64       `json:"epoch"`
	BatchSeq int64       `json:"batchSeq"`
	Rows     []ChangeRow `json:"rows"`
}

// BootstrapEnvelope is the gzip-compressed JSON of `snapshot/bootstrap-<tsMs:13>.json.gz` (§2.2).
type BootstrapEnvelope struct {
	V        int   `json:"v"`
	Epoch    int64 `json:"epoch"`
	BatchSeq int64 `json:"batchSeq"`
	// LastChangesKey is the relative changes key cursor ("" when no changes batch exists yet).
	LastChangesKey string `json:"lastChangesKey"`
	// CreatedAt is Unix seconds.
	CreatedAt int64 `json:"createdAt"`
	// Tables maps table name -> slice of full RowData rows (snake_case keys inside each map).
	Tables map[string][]map[string]any `json:"tables"`
}

// Manifest is `manifest.json` (§2.2).
// UID is the server user uid as a decimal string (matches TS `uid: string`, C12 EnsureManifest's
// `uid string` parameter, and §2.2 kind='id' decimal-string rule — never a JSON number so JS
// never loses precision on large int64 uids). Callers converting an int64 uid should use
// strconv.FormatInt(uid, 10).
type Manifest struct {
	V             int    `json:"v"`
	UID           string `json:"uid"`
	Epoch         int64  `json:"epoch"`
	SchemaVersion int    `json:"schemaVersion"`
	BootstrapKey  string `json:"bootstrapKey"`
	// UpdatedAt is Unix seconds.
	UpdatedAt int64 `json:"updatedAt"`
}

// DeviceStateFile is `device_state/<deviceId>.json` (§2.2). MaxReplayedSeq is the highest ledger
// seq (success or failed) for this device.
type DeviceStateFile struct {
	V              int    `json:"v"`
	Epoch          int64  `json:"epoch"`
	DeviceID       string `json:"deviceId"`
	MaxReplayedSeq int64  `json:"maxReplayedSeq"`
	// UpdatedAt is Unix seconds.
	UpdatedAt int64 `json:"updatedAt"`
}

// DaemonStateFile is `daemon_state.json` (§2.2), the daemon high-water mirror.
type DaemonStateFile struct {
	V                  int    `json:"v"`
	Epoch              int64  `json:"epoch"`
	LastIssuedBatchSeq int64  `json:"lastIssuedBatchSeq"`
	LastChangesKey     string `json:"lastChangesKey"`
	// UpdatedAt is Unix seconds.
	UpdatedAt int64 `json:"updatedAt"`
}

// RowTag is the origin/replay tag attached by the daemon to changed rows (D19).
// Serialized inside ChangeRow via its Origin / ReplayRef fields; used as
// map[rowIdentityKey]protocol.RowTag between replay and changes.
type RowTag struct {
	Origin    string `json:"origin"`
	ReplayRef string `json:"replayRef"`
}

// InboxCommand is a human command file stored at `inbox/<unixMs>-<id>.json` (§2.2).
// Produced by C15 (status/commands.go) and consumed by C14 (daemon/inbox.go) -> replay/commands.go.
type InboxCommand struct {
	ID       string `json:"id"`
	Type     string `json:"type"` // one of ActionBindTx ... ActionAbandonPicAndFail
	DeviceID string `json:"deviceId"`
	Seq      int64  `json:"seq"`
	// ServerID is the target server transaction ID (decimal string), required for bind_tx.
	ServerID string `json:"serverId,omitempty"`
	// PictureID is the target server picture ID (decimal string), required for bind_pic.
	PictureID string `json:"pictureId,omitempty"`
	// StagingKey optionally overrides the staging key for bind_pic.
	StagingKey string `json:"stagingKey,omitempty"`
	// CreatedAt is Unix milliseconds (aligns with inbox/<unixMs>-<id>.json filename prefix).
	CreatedAt int64 `json:"createdAt"`
}
