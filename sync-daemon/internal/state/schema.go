package state

// CurrentSchemaVersion is the latest PRAGMA user_version written by this package.
const CurrentSchemaVersion = 1

// SchemaMigrations holds ordered migration steps. SchemaMigrations[i] upgrades
// PRAGMA user_version from i to i+1. All statements in one step run inside a
// single transaction which also bumps PRAGMA user_version.
//
// Schema sources:
//   - Task C01 lines 900–905 (exact column types, NOT NULL and defaults, PKs).
//   - Plan §9.1 cross-check (plans/2026-12-android-offline-sync.md lines 978–986):
//     every plan §9.1 column is present below. Extra columns beyond plan §9.1 come
//     from task C01 / downstream specs:
//   - replay_ledger: code, error_code, error_message (used by C07/C08/C09/C12).
//   - in_flight: staging_key (current picture's staging key for C07/C09/C15),
//     created_at (C01 line 901); stage also keeps plan §9.1's
//     DEFAULT 'transaction' on top of NOT NULL.
//     Multi-picture context for stage='picture_upload' (offlinePictures list,
//     original payload, completed pictureIDs, current stagingKey) is stored
//     in payload_json per plan §9.1 line 981 and C07, while per-picture
//     idempotency lives in uploaded_picture_map, so no separate
//     staging_keys_json / picture_uploads_json column exists.
//   - uploaded_picture_map: client_session_id (C01 line 905, C04 UploadedPicture).
var SchemaMigrations = [][]string{
	// Step 0 -> 1: initial 6 daemon-owned tables and ordinary indexes.
	{
		`CREATE TABLE IF NOT EXISTS replay_ledger (
			device_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			local_id TEXT,
			related_local_id TEXT,
			status TEXT NOT NULL,
			code TEXT,
			error_code INTEGER,
			error_message TEXT,
			payload_hash TEXT,
			server_id TEXT,
			related_server_id TEXT,
			row_ids_json TEXT NOT NULL DEFAULT '{}',
			ack_body TEXT NOT NULL,
			uploaded_picture_ids TEXT NOT NULL DEFAULT '[]',
			replayed_at INTEGER NOT NULL,
			confirmed INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (device_id, seq)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_replay_ledger_status_confirmed ON replay_ledger (status, confirmed)`,
		`CREATE INDEX IF NOT EXISTS idx_replay_ledger_server_id ON replay_ledger (server_id)`,

		`CREATE TABLE IF NOT EXISTS in_flight (
			device_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			local_id TEXT,
			related_local_id TEXT,
			stage TEXT NOT NULL DEFAULT 'transaction',
			state TEXT NOT NULL,
			staging_key TEXT,
			client_session_id TEXT,
			req_time_sec INTEGER,
			known_server_id TEXT,
			submitted_at INTEGER NOT NULL,
			payload_json TEXT NOT NULL,
			payload_hash TEXT,
			candidate_json TEXT,
			last_error TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY (device_id, seq)
		)`,

		`CREATE TABLE IF NOT EXISTS snapshot_row_hash (
			table_name TEXT NOT NULL,
			record_id TEXT NOT NULL,
			row_hash TEXT NOT NULL,
			PRIMARY KEY (table_name, record_id)
		)`,

		`CREATE TABLE IF NOT EXISTS pending_batch (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			batch_seq INTEGER NOT NULL,
			object_key TEXT NOT NULL,
			envelope_bytes BLOB NOT NULL,
			hash_delta_json TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,

		`CREATE TABLE IF NOT EXISTS daemon_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		)`,

		`CREATE TABLE IF NOT EXISTS uploaded_picture_map (
			staging_key TEXT PRIMARY KEY,
			server_picture_id TEXT NOT NULL,
			sha256 TEXT NOT NULL,
			client_session_id TEXT,
			uploaded_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_uploaded_picture_map_server_picture_id ON uploaded_picture_map (server_picture_id)`,
	},
}

func init() {
	if len(SchemaMigrations) != CurrentSchemaVersion {
		panic("state: SchemaMigrations length does not match CurrentSchemaVersion")
	}
}
