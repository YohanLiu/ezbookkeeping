package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
	"sort"
	"strings"
	"testing"
)

func mustMarshal(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("json.Marshal(%T) failed: %v", v, err)
	}
	return b
}

func mustMarshalMap(t *testing.T, v any) map[string]any {
	t.Helper()
	b := mustMarshal(t, v)
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("json.Unmarshal into map for %T failed: %v (json=%s)", v, err, b)
	}
	return m
}

func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func assertExactKeys(t *testing.T, m map[string]any, want ...string) {
	t.Helper()
	got := sortedKeys(m)
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("keys mismatch:\n got: %v\nwant: %v", got, want)
	}
}

func strPtr(s string) *string { return &s }

func int64Ptr(v int64) *int64 { return &v }

func TestConstants(t *testing.T) {
	if ProtocolV != 1 || SchemaVersion != 1 {
		t.Fatalf("ProtocolV=%d SchemaVersion=%d, want 1,1", ProtocolV, SchemaVersion)
	}
	if DefaultRootPrefix != "ebk-sync/v1" {
		t.Fatalf("DefaultRootPrefix = %q", DefaultRootPrefix)
	}
	if DefaultEpoch != 1 || InitialEpoch != 1 {
		t.Fatalf("DefaultEpoch=%d InitialEpoch=%d, want 1", DefaultEpoch, InitialEpoch)
	}

	codes := map[string]string{
		CodeBeforeBalanceModification: "before_balance_modification",
		CodeServerRejected:            "server_rejected",
		CodePictureUploadRejected:     "picture_upload_rejected",
		CodeConfirmedNotCreated:       "confirmed_not_created",
		CodeAuthError:                 "auth_error",
	}
	if len(codes) != 5 {
		t.Fatalf("expected 5 distinct error code constants, got %d", len(codes))
	}
	for got, want := range codes {
		if got != want {
			t.Errorf("error code constant = %q, want %q", got, want)
		}
	}

	statuses := map[string]string{
		StatusPending:   "pending",
		StatusPushed:    "pushed",
		StatusAcked:     "acked",
		StatusSuccess:   "success",
		StatusFailed:    "failed",
		StatusAbandoned: "abandoned",
		StatePosting:    "posting",
		StateUnknown:    "unknown",
	}
	if len(statuses) != 8 {
		t.Fatalf("expected 8 distinct status/state constants, got %d", len(statuses))
	}
	for got, want := range statuses {
		if got != want {
			t.Errorf("status/state constant = %q, want %q", got, want)
		}
	}

	if StagePictureUpload != "picture_upload" || StageTransaction != "transaction" {
		t.Errorf("stage constants mismatch: %q %q", StagePictureUpload, StageTransaction)
	}
	if OpUpsert != "upsert" || OpDelete != "delete" {
		t.Errorf("change op constants mismatch: %q %q", OpUpsert, OpDelete)
	}
	// Plan §7.2 and A06 write "add_transaction" / "add_transfer" into outbox.op (not "add").
	if OutboxOpAddTransaction != "add_transaction" || OutboxOpAddTransfer != "add_transfer" {
		t.Errorf("outbox op constants mismatch: %q %q", OutboxOpAddTransaction, OutboxOpAddTransfer)
	}
	if OpAddTransaction != OutboxOpAddTransaction || OpAddTransfer != OutboxOpAddTransfer {
		t.Errorf("OpAdd* aliases must match OutboxOpAdd*: %q %q", OpAddTransaction, OpAddTransfer)
	}
	if OriginReplay != "replay" || OriginHold != "hold" {
		t.Errorf("origin constants mismatch: %q %q", OriginReplay, OriginHold)
	}

	actions := map[string]string{
		ActionBindTx:            "bind_tx",
		ActionReplayOnce:        "replay_once",
		ActionReturnFailed:      "return_failed",
		ActionBindPic:           "bind_pic",
		ActionRetryPicUpload:    "retry_pic_upload",
		ActionAbandonPicAndFail: "abandon_pic_and_fail",
	}
	if len(actions) != 6 {
		t.Fatalf("expected 6 distinct inbox action constants, got %d", len(actions))
	}
	for got, want := range actions {
		if got != want {
			t.Errorf("inbox action constant = %q, want %q", got, want)
		}
	}

	tables := []string{
		TableAccount, TableTransactionCategory, TableTransactionTag, TableTransactionTagGroup,
		TableTransactionTemplate, TableTransaction, TableTransactionTagIndex, TableTransactionNotes,
		TableTransactionPictureInfo, TableUser,
	}
	wantTables := []string{
		"account", "transaction_category", "transaction_tag", "transaction_tag_group",
		"transaction_template", "transaction", "transaction_tag_index", "transaction_notes",
		"transaction_picture_info", "user",
	}
	if !reflect.DeepEqual(tables, wantTables) {
		t.Errorf("mirror table constants = %v, want %v", tables, wantTables)
	}
}

func TestStructTagsAreOuterCamelCaseAndVFirst(t *testing.T) {
	versionedTypes := []any{
		OutboxEnvelope{}, AckEnvelope{}, ConfirmEnvelope{}, ChangeEnvelope{},
		BootstrapEnvelope{}, Manifest{}, DeviceStateFile{}, DaemonStateFile{},
	}
	for _, v := range versionedTypes {
		rt := reflect.TypeOf(v)
		f0 := rt.Field(0)
		if f0.Name != "V" || f0.Type.Kind() != reflect.Int || f0.Tag.Get("json") != "v" {
			t.Errorf("%s first field = %s (%s, tag %q), want V int `json:\"v\"`", rt.Name(), f0.Name, f0.Type, f0.Tag.Get("json"))
		}
	}

	allTypes := append(versionedTypes,
		OfflinePictureRef{}, AckError{}, ChangeRow{}, RowTag{}, InboxCommand{},
	)
	for _, v := range allTypes {
		rt := reflect.TypeOf(v)
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			tag := f.Tag.Get("json")
			name := strings.Split(tag, ",")[0]
			if name == "" || name == "-" {
				t.Errorf("%s.%s missing json field name in tag %q", rt.Name(), f.Name, tag)
			}
			if strings.Contains(name, "_") {
				t.Errorf("%s.%s json tag %q contains underscore (outer fields must be camelCase)", rt.Name(), f.Name, tag)
			}
			if len(name) > 0 && name[0] >= 'A' && name[0] <= 'Z' {
				t.Errorf("%s.%s json tag %q is PascalCase", rt.Name(), f.Name, tag)
			}
		}
	}

	// OfflinePictureRef must have exactly 4 fields and no omitempty on any of them.
	picType := reflect.TypeOf(OfflinePictureRef{})
	if picType.NumField() != 4 {
		t.Fatalf("OfflinePictureRef has %d fields, want exactly 4", picType.NumField())
	}
	wantPicTags := []string{"key", "sha256", "ext", "clientSessionId"}
	for i, want := range wantPicTags {
		if got := picType.Field(i).Tag.Get("json"); got != want {
			t.Errorf("OfflinePictureRef field %d tag = %q, want %q (no omitempty)", i, got, want)
		}
	}

	// Keys without omitempty that the contract pins:
	noOmitCheck := map[reflect.Type][]string{
		reflect.TypeOf(OutboxEnvelope{}): {"relatedLocalId", "payload", "v"},
		reflect.TypeOf(AckEnvelope{}):    {"serverId", "error", "relatedLocalId", "v"},
		reflect.TypeOf(InboxCommand{}):   {"createdAt", "deviceId", "seq", "id", "type"},
	}
	for rt, fields := range noOmitCheck {
		for _, fname := range fields {
			found := false
			for i := 0; i < rt.NumField(); i++ {
				tag := rt.Field(i).Tag.Get("json")
				parts := strings.Split(tag, ",")
				if parts[0] == fname {
					found = true
					if len(parts) != 1 {
						t.Errorf("%s field %s tag %q must not have options like omitempty", rt.Name(), fname, tag)
					}
				}
			}
			if !found {
				t.Errorf("%s missing json field %q", rt.Name(), fname)
			}
		}
	}
}

func TestOutboxEnvelopeMarshalShape(t *testing.T) {
	env := OutboxEnvelope{
		V:              ProtocolV,
		Epoch:          1,
		DeviceID:       "dev-1",
		Seq:            7,
		LocalID:        "-1",
		RelatedLocalID: nil,
		// Deliberately non-UUID check string so camelCase assertions are about outer keys only:
		ClientSessionID: "cs-outer",
		CreatedAt:       1700000000,
		PayloadHash:     strings.Repeat("ab", 32),
		OfflinePictures: []OfflinePictureRef{{
			Key:             "staging_pictures/dev-1/pic-1.jpg",
			Sha256:          strings.Repeat("00", 32),
			Ext:             "jpg",
			ClientSessionID: "cs-pic",
		}},
		Payload: map[string]any{
			"type":            float64(3),
			"sourceAccountId": "42",
			"pictureIds":      []any{},
			"clientSessionId": "cs-outer",
			"time":            float64(1700000000),
		},
	}

	b := mustMarshal(t, env)
	s := string(b)
	for _, want := range []string{`"clientSessionId"`, `"relatedLocalId"`, `"payloadHash"`, `"offlinePictures"`, `"relatedLocalId":null`, `"v":1`} {
		if !strings.Contains(s, want) {
			t.Errorf("OutboxEnvelope JSON missing %s: %s", want, s)
		}
	}
	// Check outer keys for PascalCase or snake_case (nested RowData snake_case is not allowed here
	// since OutboxEnvelope payload is TransactionCreateRequest with camelCase keys).
	m := mustMarshalMap(t, env)
	assertExactKeys(t, m, "v", "epoch", "deviceId", "seq", "localId", "relatedLocalId", "clientSessionId", "createdAt", "payloadHash", "offlinePictures", "payload")
	if _, ok := m["ClientSessionId"]; ok {
		t.Error("OutboxEnvelope JSON contains PascalCase ClientSessionId")
	}
	if _, ok := m["client_session_id"]; ok {
		t.Error("OutboxEnvelope JSON contains snake_case outer client_session_id")
	}
	if _, ok := m["related_local_id"]; ok {
		t.Error("OutboxEnvelope JSON contains snake_case outer related_local_id")
	}
	for k := range m {
		if strings.Contains(k, "_") {
			t.Errorf("OutboxEnvelope outer key %q contains underscore", k)
		}
	}

	pics, ok := m["offlinePictures"].([]any)
	if !ok || len(pics) != 1 {
		t.Fatalf("offlinePictures = %#v, want 1-element array", m["offlinePictures"])
	}
	picObj, ok := pics[0].(map[string]any)
	if !ok {
		t.Fatalf("offlinePictures[0] not object: %T", pics[0])
	}
	assertExactKeys(t, picObj, "key", "sha256", "ext", "clientSessionId")

	// Nil OfflinePictures omitted; RelatedLocalID pointer serialized as string when set.
	env.RelatedLocalID = strPtr("-2")
	env.OfflinePictures = nil
	m2 := mustMarshalMap(t, env)
	if _, ok := m2["offlinePictures"]; ok {
		t.Errorf("offlinePictures must be omitted when nil: %v", sortedKeys(m2))
	}
	if m2["relatedLocalId"] != "-2" {
		t.Errorf("relatedLocalId = %#v, want \"-2\"", m2["relatedLocalId"])
	}
}

func TestRowTagAndChangeRowMarshal(t *testing.T) {
	tag := RowTag{Origin: OriginHold, ReplayRef: "hold:dev1:12"}
	b := mustMarshal(t, tag)
	if string(b) != `{"origin":"hold","replayRef":"hold:dev1:12"}` {
		t.Errorf("RowTag JSON = %s", b)
	}
	var tagBack RowTag
	if err := json.Unmarshal(b, &tagBack); err != nil || tagBack != tag {
		t.Fatalf("RowTag roundtrip got %+v err=%v", tagBack, err)
	}

	delRow := ChangeRow{
		Table:    TableTransaction,
		RecordID: "-5",
		Op:       OpDelete,
		Data:     nil,
	}
	db := mustMarshal(t, delRow)
	ds := string(db)
	if strings.Contains(ds, `"data"`) {
		t.Errorf("delete ChangeRow must not contain \"data\": %s", ds)
	}
	if strings.Contains(ds, `"origin"`) || strings.Contains(ds, `"replayRef"`) {
		t.Errorf("untagged ChangeRow must not contain origin/replayRef: %s", ds)
	}
	dm := mustMarshalMap(t, delRow)
	assertExactKeys(t, dm, "table", "recordId", "op")
	if dm["op"] != "delete" || dm["recordId"] != "-5" || dm["table"] != "transaction" {
		t.Errorf("unexpected delete ChangeRow map: %v", dm)
	}

	// Non-nil empty Data map with omitempty is also omitted (safe for delete rows).
	delRow.Data = map[string]any{}
	if s := string(mustMarshal(t, delRow)); strings.Contains(s, `"data"`) {
		t.Errorf("delete ChangeRow with empty map Data must omit data: %s", s)
	}

	upRow := ChangeRow{
		Table:     TableTransaction,
		RecordID:  "9007199254740993",
		Op:        OpUpsert,
		Data:      RowData{"transaction_id": "9007199254740993", "account_id": "42", "amount": float64(1234), "comment": nil, "deleted": false},
		Origin:    OriginReplay,
		ReplayRef: "dev1:12",
	}
	um := mustMarshalMap(t, upRow)
	assertExactKeys(t, um, "table", "recordId", "op", "data", "origin", "replayRef")
	dataObj, ok := um["data"].(map[string]any)
	if !ok {
		t.Fatalf("data is not object: %T", um["data"])
	}
	// RowData inner keys MUST stay snake_case and ID columns stay decimal strings.
	if dataObj["transaction_id"] != "9007199254740993" || dataObj["account_id"] != "42" {
		t.Errorf("RowData inner keys/values altered: %v", dataObj)
	}
	if um["origin"] != "replay" || um["replayRef"] != "dev1:12" {
		t.Errorf("origin/replayRef mismatch: %v", um)
	}
}

func TestConfirmEnvelopeOmitsEmptySlices(t *testing.T) {
	cases := []struct {
		name        string
		acked       []int64
		ignored     []int64
		wantAcked   bool
		wantIgnored bool
		wantEmpty   bool
	}{
		{"nil both", nil, nil, false, false, true},
		{"empty non-nil both", []int64{}, []int64{}, false, false, true},
		{"acked only", []int64{3, 9}, nil, true, false, false},
		{"ignored only", nil, []int64{11}, false, true, false},
		{"both non-empty", []int64{3}, []int64{4}, true, true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := ConfirmEnvelope{V: ProtocolV, Epoch: 2, DeviceID: "dev-1", CreatedAt: 1700000000, AckedSeqs: tc.acked, IgnoredSeqs: tc.ignored}
			b := mustMarshal(t, c)
			s := string(b)
			if strings.Contains(s, "ackedSeqs") != tc.wantAcked {
				t.Errorf("ackedSeqs presence mismatch in %s", s)
			}
			if strings.Contains(s, "ignoredSeqs") != tc.wantIgnored {
				t.Errorf("ignoredSeqs presence mismatch in %s", s)
			}
			if !strings.Contains(s, `"v":1`) {
				t.Errorf("missing \"v\":1 in %s", s)
			}
			m := mustMarshalMap(t, c)
			if tc.wantAcked {
				arr, ok := m["ackedSeqs"].([]any)
				if !ok || len(arr) == 0 {
					t.Errorf("ackedSeqs not non-empty array: %v", m["ackedSeqs"])
				}
			}
			if c.IsEmpty() != tc.wantEmpty {
				t.Errorf("IsEmpty() = %v, want %v", c.IsEmpty(), tc.wantEmpty)
			}

			var back ConfirmEnvelope
			if err := json.Unmarshal(b, &back); err != nil {
				t.Fatalf("unmarshal ConfirmEnvelope: %v", err)
			}
			if back.V != c.V || back.Epoch != c.Epoch || back.DeviceID != c.DeviceID || back.CreatedAt != c.CreatedAt {
				t.Errorf("scalar roundtrip mismatch: %+v vs %+v", back, c)
			}
			if tc.wantAcked && !reflect.DeepEqual(back.AckedSeqs, tc.acked) {
				t.Errorf("AckedSeqs roundtrip = %v, want %v", back.AckedSeqs, tc.acked)
			}
		})
	}
}

func TestAllVersionedEnvelopesMarshalV1(t *testing.T) {
	nowSec := int64(1700000000)
	txTime := int64(1700000000123)
	envs := []any{
		OutboxEnvelope{V: 1, Epoch: 1, DeviceID: "d", Seq: 1, LocalID: "-1", CreatedAt: nowSec, PayloadHash: "h", Payload: map[string]any{"pictureIds": []any{}}},
		NewSuccessAck(SuccessAckParams{Epoch: 1, DeviceID: "d", Seq: 1, LocalID: "-1", ServerID: "101", ServerTransactionTime: txTime, ServerTransaction: RowData{"transaction_id": "101"}}),
		ConfirmEnvelope{V: 1, Epoch: 1, DeviceID: "d", CreatedAt: nowSec, AckedSeqs: []int64{1}},
		ChangeEnvelope{V: 1, Epoch: 1, BatchSeq: 5, Rows: []ChangeRow{{Table: TableTransaction, RecordID: "101", Op: OpUpsert, Data: RowData{"transaction_id": "101"}}}},
		BootstrapEnvelope{V: 1, Epoch: 1, BatchSeq: 5, LastChangesKey: "changes/000000000005-1700000000000.json", CreatedAt: nowSec, Tables: map[string][]map[string]any{TableTransaction: {{"transaction_id": "101"}}}},
		Manifest{V: 1, UID: "9007199254740993", Epoch: 1, SchemaVersion: 1, BootstrapKey: "snapshot/bootstrap-1700000000000.json.gz", UpdatedAt: nowSec},
		DeviceStateFile{V: 1, Epoch: 1, DeviceID: "d", MaxReplayedSeq: 42, UpdatedAt: nowSec},
		DaemonStateFile{V: 1, Epoch: 1, LastIssuedBatchSeq: 5, LastChangesKey: "changes/x.json", UpdatedAt: nowSec},
	}
	for _, env := range envs {
		b := mustMarshal(t, env)
		if !strings.Contains(string(b), `"v":1`) {
			t.Errorf("%T JSON missing \"v\":1: %s", env, b)
		}
		if !strings.HasPrefix(string(b), `{"v":1`) {
			t.Errorf("%T JSON should start with {\"v\":1 (V first field): %s", env, b)
		}
	}
}

func TestInboxCommandRoundTrip(t *testing.T) {
	full := InboxCommand{
		ID:         "cmd-001",
		Type:       ActionBindPic,
		DeviceID:   "dev-1",
		Seq:        42,
		ServerID:   "9007199254740993",
		PictureID:  "9007199254740994",
		StagingKey: "staging_pictures/dev-1/abc.jpg",
		CreatedAt:  1700000000123, // Unix ms
	}
	b := mustMarshal(t, full)
	var got InboxCommand
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatalf("unmarshal InboxCommand: %v", err)
	}
	if !reflect.DeepEqual(got, full) {
		t.Fatalf("InboxCommand roundtrip mismatch:\n got: %+v\nwant: %+v", got, full)
	}

	m := mustMarshalMap(t, full)
	assertExactKeys(t, m, "id", "type", "deviceId", "seq", "serverId", "pictureId", "stagingKey", "createdAt")
	if m["createdAt"] != float64(1700000000123) || m["seq"] != float64(42) || m["deviceId"] != "dev-1" {
		t.Errorf("unexpected InboxCommand JSON values: %v", m)
	}

	// Minimal command omits optional string fields and still roundtrips losslessly.
	minimal := InboxCommand{ID: "c2", Type: ActionReplayOnce, DeviceID: "dev-2", Seq: 7, CreatedAt: 1700000001000}
	mb := mustMarshal(t, minimal)
	ms := string(mb)
	for _, absent := range []string{"serverId", "pictureId", "stagingKey"} {
		if strings.Contains(ms, `"`+absent+`"`) {
			t.Errorf("minimal InboxCommand must omit %q: %s", absent, ms)
		}
	}
	var minBack InboxCommand
	if err := json.Unmarshal(mb, &minBack); err != nil || !reflect.DeepEqual(minBack, minimal) {
		t.Fatalf("minimal InboxCommand roundtrip failed: %+v err=%v", minBack, err)
	}

	// TS A01 InboxCommand field-name parity: decode a hand-written TS-shaped JSON.
	tsJSON := `{"id":"ts-1","type":"bind_tx","deviceId":"dev9","seq":88,"serverId":"555","createdAt":1700000123456}`
	var fromTS InboxCommand
	if err := json.Unmarshal([]byte(tsJSON), &fromTS); err != nil {
		t.Fatalf("unmarshal TS InboxCommand: %v", err)
	}
	if fromTS.Type != ActionBindTx || fromTS.ServerID != "555" || fromTS.Seq != 88 || fromTS.CreatedAt != 1700000123456 {
		t.Errorf("TS InboxCommand decoded incorrectly: %+v", fromTS)
	}
}

func TestUnmarshalRejectsWrongTypes(t *testing.T) {
	cases := []struct {
		name  string
		input string
		dst   any
	}{
		{"OutboxEnvelope string seq", `{"v":1,"seq":"123"}`, &OutboxEnvelope{}},
		{"AckEnvelope string seq", `{"v":1,"seq":"123"}`, &AckEnvelope{}},
		{"InboxCommand string seq", `{"id":"x","seq":"123"}`, &InboxCommand{}},
		{"OutboxEnvelope string epoch", `{"v":1,"epoch":"1","seq":123}`, &OutboxEnvelope{}},
		{"ConfirmEnvelope string seq in ackedSeqs", `{"v":1,"ackedSeqs":["123"]}`, &ConfirmEnvelope{}},
		{"ChangeEnvelope string batchSeq", `{"v":1,"batchSeq":"10"}`, &ChangeEnvelope{}},
		{"ChangeEnvelope string v", `{"v":"1"}`, &ChangeEnvelope{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := json.Unmarshal([]byte(tc.input), tc.dst)
			if err == nil {
				t.Fatalf("expected type error for %s, got nil", tc.input)
			}
			var ute *json.UnmarshalTypeError
			if !errors.As(err, &ute) {
				t.Fatalf("expected *json.UnmarshalTypeError, got %T: %v", err, err)
			}
		})
	}
}

func TestAckEnvelopeSuccessShape(t *testing.T) {
	txTime := int64(1700000000123)
	txRow := RowData{
		"transaction_id":   "9007199254740993",
		"account_id":       "42",
		"amount":           float64(1234),
		"transaction_time": float64(1700000000123),
		"deleted":          false,
		"comment":          nil,
	}

	t.Run("non-transfer single leg with empty slices", func(t *testing.T) {
		ack := NewSuccessAck(SuccessAckParams{
			Epoch:                 1,
			DeviceID:              "dev1",
			Seq:                   12,
			LocalID:               "-1",
			RelatedLocalID:        nil,
			ServerID:              "9007199254740993",
			RelatedServerID:       nil,
			ServerTransactionTime: txTime,
			ServerTransaction:     txRow,
			// Leave slice fields nil on purpose to verify constructor normalizes them to [].
			ReplayedAt: 1700000001,
		})
		b := mustMarshal(t, ack)
		s := string(b)
		if !strings.Contains(s, `"error":null`) {
			t.Errorf("success ack must contain \"error\":null: %s", s)
		}
		if !strings.Contains(s, `"serverId":"9007199254740993"`) {
			t.Errorf("success ack must contain string serverId: %s", s)
		}

		m := mustMarshalMap(t, ack)
		assertExactKeys(t, m, "v", "epoch", "deviceId", "seq", "localId", "relatedLocalId", "status",
			"serverId", "relatedServerId", "serverTransactionTime", "relatedServerTransactionTime",
			"serverTagIndexIds", "serverTransaction", "relatedServerTransaction", "serverTagIndexes",
			"serverNotes", "serverPictureInfos", "replayedAt", "error")

		if m["status"] != "success" || m["v"] != float64(1) || m["seq"] != float64(12) {
			t.Errorf("unexpected header fields: %v", m)
		}
		if m["error"] != nil {
			t.Errorf("error must be nil, got %#v", m["error"])
		}
		if m["relatedLocalId"] != nil || m["relatedServerId"] != nil || m["relatedServerTransaction"] != nil ||
			m["relatedServerTransactionTime"] != nil || m["serverNotes"] != nil {
			t.Errorf("nullable related/serverNotes fields should be null: %v", m)
		}
		if m["serverTransactionTime"] != float64(txTime) || m["replayedAt"] != float64(1700000001) {
			t.Errorf("time fields wrong: %v", m)
		}
		for _, arrKey := range []string{"serverTagIndexIds", "serverTagIndexes", "serverPictureInfos"} {
			arr, ok := m[arrKey].([]any)
			if !ok || len(arr) != 0 {
				t.Errorf("%s must be JSON array [] (not null), got %#v", arrKey, m[arrKey])
			}
		}
		st, ok := m["serverTransaction"].(map[string]any)
		if !ok || st["transaction_id"] != "9007199254740993" {
			t.Errorf("serverTransaction must be flat RowData object, got %#v", m["serverTransaction"])
		}

		// Unmarshal back into AckEnvelope and verify field-for-field roundtrip.
		var back AckEnvelope
		if err := json.Unmarshal(b, &back); err != nil {
			t.Fatalf("unmarshal success AckEnvelope: %v", err)
		}
		if !reflect.DeepEqual(back, ack) {
			t.Errorf("success AckEnvelope roundtrip mismatch:\n got: %+v\nwant: %+v", back, ack)
		}
	})

	t.Run("transfer with related leg tags notes pictures", func(t *testing.T) {
		notesRow := RowData{"transaction_id": "9007199254740993", "content": "中文🙂\n\x00", "uid": "7"}
		relRow := RowData{"transaction_id": "9007199254740994", "type": float64(5), "amount": float64(900)}
		picRow := RowData{"picture_id": "777", "picture_extension": "jpg", "transaction_id": "9007199254740993"}
		tagRow1 := RowData{"tag_index_id": "11", "tag_id": "5", "transaction_id": "9007199254740993"}
		tagRow2 := RowData{"tag_index_id": "12", "tag_id": "6", "transaction_id": "9007199254740993"}

		ack := NewSuccessAck(SuccessAckParams{
			Epoch:                        3,
			DeviceID:                     "dev1",
			Seq:                          13,
			LocalID:                      "-3",
			RelatedLocalID:               strPtr("-4"),
			ServerID:                     "9007199254740993",
			RelatedServerID:              strPtr("9007199254740994"),
			ServerTransactionTime:        txTime,
			RelatedServerTransactionTime: int64Ptr(txTime + 1),
			ServerTagIndexIDs:            []string{"11", "12"},
			ServerTransaction:            txRow,
			RelatedServerTransaction:     relRow,
			ServerTagIndexes:             []map[string]any{tagRow1, tagRow2},
			ServerNotes:                  notesRow,
			ServerPictureInfos:           []map[string]any{picRow},
			ReplayedAt:                   1700000005,
		})
		b := mustMarshal(t, ack)
		m := mustMarshalMap(t, ack)
		if m["relatedServerId"] != "9007199254740994" || m["relatedLocalId"] != "-4" {
			t.Errorf("transfer related IDs wrong: %v", m)
		}
		if m["relatedServerTransactionTime"] != float64(txTime+1) {
			t.Errorf("relatedServerTransactionTime = %v", m["relatedServerTransactionTime"])
		}
		if tags := m["serverTagIndexIds"].([]any); !reflect.DeepEqual(tags, []any{"11", "12"}) {
			t.Errorf("serverTagIndexIds = %v", tags)
		}
		if sn := m["serverNotes"].(map[string]any); sn["content"] != "中文🙂\n\x00" {
			t.Errorf("serverNotes content must preserve UTF-8/NUL: %#v", sn)
		}
		// Re-marshal must be byte-identical (ack_body in replay_ledger is persisted and reused verbatim by D15).
		b2 := mustMarshal(t, backOrFatal(t, b))
		if !bytes.Equal(b, b2) {
			t.Errorf("success ack re-marshal not byte-identical:\n %s\n %s", b, b2)
		}
	})
}

func backOrFatal(t *testing.T, b []byte) AckEnvelope {
	t.Helper()
	var a AckEnvelope
	if err := json.Unmarshal(b, &a); err != nil {
		t.Fatalf("unmarshal AckEnvelope: %v", err)
	}
	return a
}

func TestAckEnvelopeFailedShape(t *testing.T) {
	codes := []string{
		CodeBeforeBalanceModification,
		CodeServerRejected,
		CodePictureUploadRejected,
		CodeConfirmedNotCreated,
		CodeAuthError,
	}
	for _, code := range codes {
		t.Run(code, func(t *testing.T) {
			ack := NewFailedAck(2, "dev1", 13, "-2", nil, code, 123456, "message for "+code)
			ack.ReplayedAt = 1700000002
			b := mustMarshal(t, ack)
			s := string(b)
			if !strings.Contains(s, `"status":"failed"`) || !strings.Contains(s, `"serverId":null`) {
				t.Errorf("failed ack must have status failed and serverId:null: %s", s)
			}
			if !strings.Contains(s, `"error":{"code":"`+code+`"`) {
				t.Errorf("failed ack error object malformed: %s", s)
			}

			m := mustMarshalMap(t, ack)
			// TS AckFailedEnvelope compatibility: serverId present as null; arrays present as [];
			// nullable maps/related fields present as null (all allowed by AckFailedEnvelope optional types).
			assertExactKeys(t, m, "v", "epoch", "deviceId", "seq", "localId", "relatedLocalId", "status",
				"serverId", "relatedServerId", "serverTransactionTime", "relatedServerTransactionTime",
				"serverTagIndexIds", "serverTransaction", "relatedServerTransaction", "serverTagIndexes",
				"serverNotes", "serverPictureInfos", "replayedAt", "error")

			if v, exists := m["serverId"]; !exists || v != nil {
				t.Errorf("serverId must exist and be null on failed ack, got %#v (exists=%v)", v, exists)
			}
			if v := m["relatedLocalId"]; v != nil {
				t.Errorf("relatedLocalId must be null when input nil, got %#v", v)
			}
			for _, nullKey := range []string{"relatedServerId", "serverTransactionTime", "relatedServerTransactionTime", "serverTransaction", "relatedServerTransaction", "serverNotes"} {
				if v, exists := m[nullKey]; !exists || v != nil {
					t.Errorf("%s must be present null on NewFailedAck, got %#v exists=%v", nullKey, v, exists)
				}
			}
			for _, arrKey := range []string{"serverTagIndexIds", "serverTagIndexes", "serverPictureInfos"} {
				arr, ok := m[arrKey].([]any)
				if !ok || len(arr) != 0 {
					t.Errorf("%s must be empty JSON array on NewFailedAck, got %#v", arrKey, m[arrKey])
				}
			}
			errObj, ok := m["error"].(map[string]any)
			if !ok {
				t.Fatalf("error must be an object, got %#v", m["error"])
			}
			assertExactKeys(t, errObj, "code", "errorCode", "message")
			if errObj["code"] != code || errObj["errorCode"] != float64(123456) || errObj["message"] != "message for "+code {
				t.Errorf("error object values wrong: %v", errObj)
			}

			// Roundtrip via struct and via A18 pattern (`ack.status !== 'success'`, `ack.error`).
			back := backOrFatal(t, b)
			if back.Status != StatusFailed || back.ServerID != nil || back.Error == nil {
				t.Fatalf("decoded failed ack invalid: %+v", back)
			}
			if back.Error.Code != code || back.Error.ErrorCode != 123456 || back.Error.Message != "message for "+code {
				t.Errorf("decoded AckError mismatch: %+v", back.Error)
			}
			if !reflect.DeepEqual(back, ack) {
				t.Errorf("failed AckEnvelope roundtrip mismatch:\n got: %+v\nwant: %+v", back, ack)
			}
		})
	}

	// Non-nil relatedLocalID is preserved on failed acks (transfer main leg failure).
	ack := NewFailedAck(1, "dev1", 14, "-3", strPtr("-4"), CodeBeforeBalanceModification, 0, "before balance modification")
	m := mustMarshalMap(t, ack)
	if m["relatedLocalId"] != "-4" {
		t.Errorf("failed ack relatedLocalId = %#v, want \"-4\"", m["relatedLocalId"])
	}
}

func TestAckEnvelopeTSFixturesDecode(t *testing.T) {
	// Shapes taken verbatim from src/offline/protocol/__tests__/codec.test.ts (A01).
	tsSuccess := `{"v":1,"epoch":1,"deviceId":"dev1","seq":12,"status":"success","localId":"-1","relatedLocalId":null,"serverId":"101","relatedServerId":null,"serverTransactionTime":1700000000123,"relatedServerTransactionTime":null,"serverTagIndexIds":["1"],"serverTransaction":{"transaction_id":"101","amount":1234,"deleted":false,"comment":null},"relatedServerTransaction":null,"serverTagIndexes":[],"serverNotes":null,"serverPictureInfos":[],"replayedAt":1700000001,"error":null}`
	tsFailed := `{"v":1,"epoch":1,"deviceId":"dev1","seq":13,"status":"failed","localId":"-2","relatedLocalId":null,"serverId":null,"error":{"code":"server_rejected","errorCode":123,"message":"bad"}}`

	var succ AckEnvelope
	if err := json.Unmarshal([]byte(tsSuccess), &succ); err != nil {
		t.Fatalf("unmarshal TS success ack: %v", err)
	}
	if succ.Status != StatusSuccess || succ.ServerID == nil || *succ.ServerID != "101" || succ.Error != nil ||
		succ.ServerTransaction["transaction_id"] != "101" || len(succ.ServerTagIndexIDs) != 1 || succ.ServerTagIndexIDs[0] != "1" {
		t.Errorf("TS success ack fields decoded wrong: %+v", succ)
	}

	var fail AckEnvelope
	if err := json.Unmarshal([]byte(tsFailed), &fail); err != nil {
		t.Fatalf("unmarshal TS failed ack: %v", err)
	}
	if fail.Status != StatusFailed || fail.ServerID != nil || fail.Error == nil ||
		fail.Error.Code != CodeServerRejected || fail.Error.ErrorCode != 123 || fail.Error.Message != "bad" {
		t.Errorf("TS failed ack fields decoded wrong: %+v", fail)
	}
}

func TestOtherEnvelopesRoundTripAndShape(t *testing.T) {
	t.Run("ChangeEnvelope", func(t *testing.T) {
		env := ChangeEnvelope{
			V:        ProtocolV,
			Epoch:    4,
			BatchSeq: 123,
			Rows: []ChangeRow{
				{Table: TableAccount, RecordID: "5", Op: OpUpsert, Data: RowData{"account_id": "5", "balance": float64(100), "deleted": false}},
				{Table: TableTransactionTagIndex, RecordID: "99", Op: OpDelete},
			},
		}
		b := mustMarshal(t, env)
		m := mustMarshalMap(t, env)
		assertExactKeys(t, m, "v", "epoch", "batchSeq", "rows")
		var back ChangeEnvelope
		if err := json.Unmarshal(b, &back); err != nil || !reflect.DeepEqual(back, env) {
			t.Fatalf("ChangeEnvelope roundtrip failed: %+v err=%v", back, err)
		}
	})

	t.Run("BootstrapEnvelope", func(t *testing.T) {
		env := BootstrapEnvelope{
			V:              ProtocolV,
			Epoch:          2,
			BatchSeq:       50,
			LastChangesKey: "", // empty string is still serialized (not omitted)
			CreatedAt:      1700000000,
			Tables: map[string][]map[string]any{
				TableTransactionNotes: {{"transaction_id": "1", "content": "hello\nworld🙂", "uid": "10"}},
				TableUser:             {{"uid": "10", "username": "u", "deleted": false}},
			},
		}
		b := mustMarshal(t, env)
		m := mustMarshalMap(t, env)
		assertExactKeys(t, m, "v", "epoch", "batchSeq", "lastChangesKey", "createdAt", "tables")
		if v, ok := m["lastChangesKey"]; !ok || v != "" {
			t.Errorf("lastChangesKey must be present as empty string: %#v", m["lastChangesKey"])
		}
		var back BootstrapEnvelope
		if err := json.Unmarshal(b, &back); err != nil || !reflect.DeepEqual(back, env) {
			t.Fatalf("BootstrapEnvelope roundtrip failed: %+v err=%v", back, err)
		}
	})

	t.Run("Manifest", func(t *testing.T) {
		env := Manifest{
			V:             ProtocolV,
			UID:           "9007199254740993", // decimal string > 2^53
			Epoch:         1,
			SchemaVersion: SchemaVersion,
			BootstrapKey:  "",
			UpdatedAt:     1700000000,
		}
		b := mustMarshal(t, env)
		s := string(b)
		if !strings.Contains(s, `"uid":"9007199254740993"`) {
			t.Errorf("Manifest.uid must be JSON string decimal, got: %s", s)
		}
		if !strings.Contains(s, `"schemaVersion":1`) || !strings.Contains(s, `"bootstrapKey":""`) {
			t.Errorf("Manifest schemaVersion/bootstrapKey shape wrong: %s", s)
		}
		m := mustMarshalMap(t, env)
		assertExactKeys(t, m, "v", "uid", "epoch", "schemaVersion", "bootstrapKey", "updatedAt")
		var back Manifest
		if err := json.Unmarshal(b, &back); err != nil || !reflect.DeepEqual(back, env) {
			t.Fatalf("Manifest roundtrip failed: %+v err=%v", back, err)
		}
	})

	t.Run("DeviceStateFile", func(t *testing.T) {
		env := DeviceStateFile{V: ProtocolV, Epoch: 3, DeviceID: "dev-9", MaxReplayedSeq: 1234, UpdatedAt: 1700000000}
		b := mustMarshal(t, env)
		m := mustMarshalMap(t, env)
		assertExactKeys(t, m, "v", "epoch", "deviceId", "maxReplayedSeq", "updatedAt")
		var back DeviceStateFile
		if err := json.Unmarshal(b, &back); err != nil || !reflect.DeepEqual(back, env) {
			t.Fatalf("DeviceStateFile roundtrip failed: %+v err=%v", back, err)
		}
	})

	t.Run("DaemonStateFile", func(t *testing.T) {
		env := DaemonStateFile{V: ProtocolV, Epoch: 3, LastIssuedBatchSeq: 77, LastChangesKey: "changes/000000000077-1700000000000.json", UpdatedAt: 1700000000}
		b := mustMarshal(t, env)
		m := mustMarshalMap(t, env)
		assertExactKeys(t, m, "v", "epoch", "lastIssuedBatchSeq", "lastChangesKey", "updatedAt")
		var back DaemonStateFile
		if err := json.Unmarshal(b, &back); err != nil || !reflect.DeepEqual(back, env) {
			t.Fatalf("DaemonStateFile roundtrip failed: %+v err=%v", back, err)
		}
	})
}

func TestRowDataAliasAndAckErrorDirect(t *testing.T) {
	var r RowData = map[string]any{"account_id": "1"}
	var m map[string]any = r // alias assignable both ways
	r = m
	if r["account_id"] != "1" {
		t.Fatalf("RowData alias assignment failed")
	}

	// Verify AckError marshals standalone with exact 3 keys (persisted into outbox.last_error).
	e := AckError{Code: CodeAuthError, ErrorCode: 401001, Message: "unauthorized"}
	b := mustMarshal(t, e)
	m = mustMarshalMap(t, e)
	assertExactKeys(t, m, "code", "errorCode", "message")
	if !strings.Contains(string(b), `"errorCode":401001`) {
		t.Errorf("errorCode must be JSON number, got %s", b)
	}
}
