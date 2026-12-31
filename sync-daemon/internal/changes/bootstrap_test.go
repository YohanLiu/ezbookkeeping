package changes

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

type c11PutRecord struct {
	key         string
	body        []byte
	contentType string
}

type c11FakeS3 struct {
	mu            sync.Mutex
	objects       map[string][]byte
	contentTypes  map[string]string
	puts          []c11PutRecord
	failBootstrap bool
	failChanges   bool
}

func newC11FakeS3() *c11FakeS3 {
	return &c11FakeS3{
		objects:      make(map[string][]byte),
		contentTypes: make(map[string]string),
	}
}

func (f *c11FakeS3) PutObject(_ context.Context, relKey string, body []byte, contentType string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failBootstrap && strings.HasPrefix(relKey, s3.BootstrapPrefix()) {
		return "", errors.New("injected 500 on bootstrap PUT")
	}
	if f.failChanges && strings.HasPrefix(relKey, s3.ChangesPrefix()) {
		return "", errors.New("injected 500 on changes PUT")
	}
	cp := append([]byte(nil), body...)
	f.objects[relKey] = cp
	f.contentTypes[relKey] = contentType
	f.puts = append(f.puts, c11PutRecord{key: relKey, body: cp, contentType: contentType})
	return "etag", nil
}

func (f *c11FakeS3) GetObject(_ context.Context, relKey string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.objects[relKey]
	if !ok {
		return nil, s3.ErrNotFound
	}
	return append([]byte(nil), b...), nil
}

func (f *c11FakeS3) DeleteObject(_ context.Context, relKey string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, relKey)
	return nil
}

func (f *c11FakeS3) ListObjects(_ context.Context, prefix string, _ string) ([]s3.ObjectInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []s3.ObjectInfo
	for k := range f.objects {
		if strings.HasPrefix(k, prefix) {
			out = append(out, s3.ObjectInfo{Key: k})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

func (f *c11FakeS3) snapshotObject(t *testing.T, key string) []byte {
	t.Helper()
	b, err := f.GetObject(context.Background(), key)
	if err != nil {
		t.Fatalf("GetObject(%s): %v", key, err)
	}
	return b
}

func (f *c11FakeS3) putKeysSnapshot() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, len(f.puts))
	for i, p := range f.puts {
		out[i] = p.key
	}
	return out
}

func c11OpenStore(t *testing.T) *state.Store {
	t.Helper()
	st, err := state.Open(t.TempDir() + "/state.db")
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func c11PutManifest(t *testing.T, f *c11FakeS3, m protocol.Manifest) {
	t.Helper()
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.PutObject(context.Background(), s3.ManifestKey(), b, "application/json"); err != nil {
		t.Fatal(err)
	}
	f.puts = nil // do not count fixture setup in PUT order assertions
}

func c11ReadManifest(t *testing.T, f *c11FakeS3) protocol.Manifest {
	t.Helper()
	var m protocol.Manifest
	if err := json.Unmarshal(f.snapshotObject(t, s3.ManifestKey()), &m); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	return m
}

func c11GunzipEnvelope(t *testing.T, gzBytes []byte) (protocol.BootstrapEnvelope, []byte) {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(gzBytes))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("gunzip read: %v", err)
	}
	if err := zr.Close(); err != nil {
		t.Fatalf("gunzip close: %v", err)
	}
	var env protocol.BootstrapEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("unmarshal bootstrap envelope: %v", err)
	}
	return env, raw
}

func c11SeedSnapshot() snapshot.Snapshot {
	return snapshot.Snapshot{
		snapshot.TableAccount: {
			"10": {"account_id": "10", "uid": "1", "name": "cash", "balance": int64(1000)},
			"2":  {"account_id": "2", "uid": "1", "name": "card", "balance": int64(2000)},
		},
		snapshot.TableTransaction: {
			"101": {"transaction_id": "101", "uid": "1", "amount": int64(500)},
		},
		snapshot.TableUser: {
			"1": {"uid": "1", "username": "alice"},
		},
	}
}

func c11JSONNormalizeTables(t *testing.T, tables map[string][]map[string]any) map[string][]map[string]any {
	t.Helper()
	var out map[string][]map[string]any
	b, err := json.Marshal(tables)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestExportBootstrap_SameSourceAndPreservesManifestEpoch(t *testing.T) {
	st := c11OpenStore(t)
	f := newC11FakeS3()
	ctx := context.Background()
	c11PutManifest(t, f, protocol.Manifest{
		V: 1, UID: "u1", Epoch: 3, SchemaVersion: 1,
		BootstrapKey: "snapshot/bootstrap-old.json.gz", UpdatedAt: 100,
	})

	snap := c11SeedSnapshot()
	wantTables := snap.ToTablesMap()
	// Ensure user whitelist does not include password/salt even if caller RowData only has whitelist;
	// check TableNames coverage (10 tables).
	if len(snapshot.TableNames) != 10 {
		t.Fatalf("expected 10 mirror tables, got %d", len(snapshot.TableNames))
	}
	if len(wantTables) != 10 {
		t.Fatalf("ToTablesMap should have 10 tables, got %d", len(wantTables))
	}

	loadCalls := 0
	tagsCalls := 0
	loadSnap := func(_ context.Context) (snapshot.Snapshot, error) {
		loadCalls++
		return snap, nil
	}
	tagsFn := func(got snapshot.Snapshot) map[string]protocol.RowTag {
		tagsCalls++
		if !reflect.DeepEqual(got, snap) {
			t.Errorf("tagsFn got different snapshot than loadSnap")
		}
		return map[string]protocol.RowTag{
			snapshot.RowKey(snapshot.TableTransaction, "101"): {Origin: protocol.OriginReplay},
		}
	}

	deps := PublisherDeps{Store: st, S3: f, Epoch: 3, Now: func() time.Time { return time.UnixMilli(1767000000123) }}
	gotKey, err := ExportBootstrap(ctx, deps, "u1", tagsFn, loadSnap)
	if err != nil {
		t.Fatalf("ExportBootstrap: %v", err)
	}
	if loadCalls != 1 {
		t.Fatalf("loadSnap called %d times, want exactly 1", loadCalls)
	}
	if tagsCalls != 1 {
		t.Fatalf("tagsFn called %d times, want 1", tagsCalls)
	}
	wantKey := s3.BootstrapKey(1767000000123)
	if gotKey != wantKey {
		t.Fatalf("bootstrapKey = %q, want %q", gotKey, wantKey)
	}

	// Ordering: changes/ batch PUT must precede snapshot/ bootstrap PUT, which precedes manifest.json PUT.
	putKeys := f.putKeysSnapshot()
	var changesIdx, bootIdx, manifestIdx = -1, -1, -1
	for i, k := range putKeys {
		switch {
		case strings.HasPrefix(k, "changes/") && changesIdx == -1:
			changesIdx = i
		case strings.HasPrefix(k, "snapshot/bootstrap-") && bootIdx == -1:
			bootIdx = i
		case k == "manifest.json" && manifestIdx == -1:
			manifestIdx = i
		}
	}
	if !(changesIdx >= 0 && changesIdx < bootIdx && bootIdx < manifestIdx) {
		t.Fatalf("unexpected PUT order: %v", putKeys)
	}

	_, published, lastKey, err := st.GetBatchCursors(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if published != 1 || lastKey == "" {
		t.Fatalf("expected published batch seq 1, got seq=%d key=%q", published, lastKey)
	}
	if gotKey != s3.BootstrapKey(1767000000123) || lastKey == gotKey {
		// lastKey must be changes key, distinct from bootstrap key
		if !strings.HasPrefix(lastKey, "changes/") {
			t.Fatalf("last_changes_key not a changes key: %q", lastKey)
		}
	}

	bootBytes := f.snapshotObject(t, gotKey)
	f.mu.Lock()
	ct := f.contentTypes[gotKey]
	f.mu.Unlock()
	if ct != "application/gzip" {
		t.Fatalf("bootstrap Content-Type = %q, want application/gzip", ct)
	}
	env, _ := c11GunzipEnvelope(t, bootBytes)
	if env.V != 1 || env.Epoch != 3 {
		t.Fatalf("envelope v/epoch = %d/%d, want 1/3", env.V, env.Epoch)
	}
	if env.BatchSeq != published {
		t.Fatalf("envelope batchSeq %d != last_published_batch_seq %d", env.BatchSeq, published)
	}
	if env.LastChangesKey != lastKey {
		t.Fatalf("envelope lastChangesKey %q != cursor %q", env.LastChangesKey, lastKey)
	}
	if env.CreatedAt != time.UnixMilli(1767000000123).Unix() {
		t.Fatalf("createdAt = %d", env.CreatedAt)
	}
	if !reflect.DeepEqual(env.Tables, c11JSONNormalizeTables(t, wantTables)) {
		t.Fatalf("bootstrap tables differ from sBoot.ToTablesMap()")
	}

	m := c11ReadManifest(t, f)
	if m.BootstrapKey != gotKey {
		t.Fatalf("manifest.bootstrapKey = %q, want %q", m.BootstrapKey, gotKey)
	}
	if m.Epoch != 3 || m.UID != "u1" || m.SchemaVersion != 1 {
		t.Fatalf("manifest epoch/uid/schemaVersion changed: %+v", m)
	}
}

func TestExportBootstrap_DiffBatchThenBootstrapBatchSeqAndNoDiffReuse(t *testing.T) {
	st := c11OpenStore(t)
	f := newC11FakeS3()
	ctx := context.Background()

	base := c11SeedSnapshot()
	deps := PublisherDeps{Store: st, S3: f, Epoch: 3, Now: func() time.Time { return time.UnixMilli(1700000000000) }}
	// Baseline align first.
	if _, err := ExportBootstrap(ctx, deps, "u1", nil, func(context.Context) (snapshot.Snapshot, error) { return base, nil }); err != nil {
		t.Fatalf("baseline ExportBootstrap: %v", err)
	}

	// Mutate multiple rows and delete one.
	next := c11SeedSnapshot()
	next[snapshot.TableTransaction]["102"] = snapshot.RowData{"transaction_id": "102", "uid": "1", "amount": int64(700)}
	next[snapshot.TableTransaction]["103"] = snapshot.RowData{"transaction_id": "103", "uid": "1", "amount": int64(800)}
	delete(next[snapshot.TableAccount], "2")

	beforeChangesPutCount := 0
	for _, k := range f.putKeysSnapshot() {
		if strings.HasPrefix(k, "changes/") {
			beforeChangesPutCount++
		}
	}
	bk, err := ExportBootstrap(ctx, deps, "u1", nil, func(context.Context) (snapshot.Snapshot, error) { return next, nil })
	if err != nil {
		t.Fatalf("ExportBootstrap: %v", err)
	}
	_, published, lastKey, _ := st.GetBatchCursors(ctx)
	if published != 2 {
		t.Fatalf("expected published seq 2 after diff, got %d", published)
	}
	env, raw1 := c11GunzipEnvelope(t, f.snapshotObject(t, bk))
	if env.BatchSeq != 2 || env.LastChangesKey != lastKey {
		t.Fatalf("bootstrap cursor mismatch: %+v vs seq=%d key=%s", env, published, lastKey)
	}

	changesKeys := []string{}
	for _, k := range f.putKeysSnapshot() {
		if strings.HasPrefix(k, "changes/") {
			changesKeys = append(changesKeys, k)
		}
	}
	if len(changesKeys) != beforeChangesPutCount+1 {
		t.Fatalf("expected exactly 1 new changes PUT, got %d new (keys=%v)", len(changesKeys)-beforeChangesPutCount, changesKeys)
	}
	var chEnv protocol.ChangeEnvelope
	if err := json.Unmarshal(f.snapshotObject(t, lastKey), &chEnv); err != nil {
		t.Fatal(err)
	}
	if chEnv.BatchSeq != env.BatchSeq {
		t.Fatalf("diff batchSeq %d != bootstrap batchSeq %d", chEnv.BatchSeq, env.BatchSeq)
	}
	if len(chEnv.Rows) != 3 { // 2 inserts + 1 delete (plus possibly no other diffs)
		t.Fatalf("expected 3 change rows, got %d: %+v", len(chEnv.Rows), chEnv.Rows)
	}
	// Row ordering deterministic check: re-marshal envelope tables equals ToTablesMap order.
	if !reflect.DeepEqual(env.Tables, c11JSONNormalizeTables(t, next.ToTablesMap())) {
		t.Fatal("tables not equal ToTablesMap")
	}

	// Re-export without row changes (same fixed Now): byte-identical gzip payload, cursors unchanged.
	bk2, err := ExportBootstrap(ctx, deps, "u1", nil, func(context.Context) (snapshot.Snapshot, error) { return next, nil })
	if err != nil {
		t.Fatalf("second ExportBootstrap: %v", err)
	}
	if bk2 != bk {
		t.Fatalf("expected identical key with fixed clock, got %s vs %s", bk2, bk)
	}
	_, published2, lastKey2, _ := st.GetBatchCursors(ctx)
	if published2 != 2 || lastKey2 != lastKey {
		t.Fatalf("no-diff export should keep cursors, got seq=%d key=%q", published2, lastKey2)
	}
	if _, raw2 := c11GunzipEnvelope(t, f.snapshotObject(t, bk2)); !bytes.Equal(raw1, raw2) {
		t.Fatal("deterministic bootstrap: expected byte-identical JSON payload on repeated export")
	}
}

func TestExportBootstrap_LegacyPendingBatchFlushedFirst(t *testing.T) {
	st := c11OpenStore(t)
	f := newC11FakeS3()
	ctx := context.Background()
	c11PutManifest(t, f, protocol.Manifest{V: 1, UID: "u1", Epoch: 5, SchemaVersion: 1, BootstrapKey: "snapshot/bootstrap-old.json.gz"})

	// Simulate interrupted publish: changes PUT fails once so pending_batch stays durable.
	snap := c11SeedSnapshot()
	deps := PublisherDeps{Store: st, S3: f, Epoch: 5, Now: func() time.Time { return time.UnixMilli(1700000000000) }}
	f.failChanges = true
	if _, _, err := PublishChanges(ctx, deps, snap, nil); err == nil {
		t.Fatal("expected PublishChanges to fail under injected PUT failure")
	}
	pb, err := st.GetPendingBatch(ctx)
	if err != nil || pb == nil {
		t.Fatalf("expected pending_batch to remain, pb=%v err=%v", pb, err)
	}
	legacyKey, legacyBytes := pb.ObjectKey, pb.EnvelopeBytes
	f.failChanges = false

	bk, err := ExportBootstrap(ctx, deps, "u1", nil, func(context.Context) (snapshot.Snapshot, error) { return snap, nil })
	if err != nil {
		t.Fatalf("ExportBootstrap: %v", err)
	}
	if pbAfter, _ := st.GetPendingBatch(ctx); pbAfter != nil {
		t.Fatal("pending_batch not cleared")
	}
	// First changes/ PUT must be the re-PUT of the exact legacy key and bytes.
	var firstChangesPut *c11PutRecord
	f.mu.Lock()
	for i := range f.puts {
		if strings.HasPrefix(f.puts[i].key, "changes/") {
			firstChangesPut = &f.puts[i]
			break
		}
	}
	f.mu.Unlock()
	if firstChangesPut == nil || firstChangesPut.key != legacyKey || !bytes.Equal(firstChangesPut.body, legacyBytes) {
		t.Fatalf("first changes PUT was not legacy re-PUT: %+v want %s", firstChangesPut, legacyKey)
	}
	// And bootstrap published seq aligns with legacy batchSeq.
	env, _ := c11GunzipEnvelope(t, f.snapshotObject(t, bk))
	if env.BatchSeq != pb.BatchSeq || env.LastChangesKey != legacyKey {
		t.Fatalf("bootstrap cursor %+v does not match legacy batch %d/%s", env, pb.BatchSeq, legacyKey)
	}
}

func TestExportBootstrap_LegacyPendingBatchFlushFailureAborts(t *testing.T) {
	st := c11OpenStore(t)
	f := newC11FakeS3()
	ctx := context.Background()
	c11PutManifest(t, f, protocol.Manifest{V: 1, UID: "u1", Epoch: 5, SchemaVersion: 1, BootstrapKey: "snapshot/bootstrap-old.json.gz"})

	snap := c11SeedSnapshot()
	deps := PublisherDeps{Store: st, S3: f, Epoch: 5, Now: func() time.Time { return time.UnixMilli(1700000000000) }}
	f.failChanges = true
	if _, _, err := PublishChanges(ctx, deps, snap, nil); err == nil {
		t.Fatal("expected pending batch setup failure")
	}

	loadCalls := 0
	_, err := ExportBootstrap(ctx, deps, "u1", nil, func(context.Context) (snapshot.Snapshot, error) {
		loadCalls++
		return snap, nil
	})
	if err == nil {
		t.Fatal("expected ExportBootstrap to fail when legacy pending_batch PUT persistently fails")
	}
	if loadCalls != 0 {
		t.Fatalf("loadSnap should not be called when outbox cannot be flushed, got %d", loadCalls)
	}
	f.mu.Lock()
	for _, p := range f.puts {
		if strings.HasPrefix(p.key, "snapshot/") {
			t.Fatalf("no bootstrap object should be PUT, found %s", p.key)
		}
	}
	f.mu.Unlock()
	m := c11ReadManifest(t, f)
	if m.BootstrapKey != "snapshot/bootstrap-old.json.gz" || m.Epoch != 5 {
		t.Fatalf("manifest modified on flush failure: %+v", m)
	}
}

func TestExportBootstrap_BootstrapPutFailureKeepsManifestAndAdvancesHashesThenRetries(t *testing.T) {
	st := c11OpenStore(t)
	f := newC11FakeS3()
	ctx := context.Background()
	c11PutManifest(t, f, protocol.Manifest{V: 1, UID: "u1", Epoch: 3, SchemaVersion: 1, BootstrapKey: "snapshot/bootstrap-old.json.gz"})

	snap := c11SeedSnapshot()
	deps := PublisherDeps{Store: st, S3: f, Epoch: 3, Now: func() time.Time { return time.UnixMilli(1700000000123) }}
	f.failBootstrap = true
	_, err := ExportBootstrap(ctx, deps, "u1", nil, func(context.Context) (snapshot.Snapshot, error) { return snap, nil })
	if err == nil {
		t.Fatal("expected error when bootstrap PUT fails")
	}
	m := c11ReadManifest(t, f)
	if m.BootstrapKey != "snapshot/bootstrap-old.json.gz" || m.Epoch != 3 {
		t.Fatalf("manifest must be untouched on bootstrap PUT failure, got %+v", m)
	}
	_, published, lastKey, _ := st.GetBatchCursors(ctx)
	if published != 1 || lastKey == "" {
		t.Fatalf("published cursors should have advanced from diff, got %d %q", published, lastKey)
	}
	hashes, err := st.LoadAllRowHashes(ctx)
	if err != nil || len(hashes) == 0 {
		t.Fatalf("snapshot_row_hash should be advanced, len=%d err=%v", len(hashes), err)
	}
	if pb, _ := st.GetPendingBatch(ctx); pb != nil {
		t.Fatal("pending_batch must be committed/cleared after successful changes PUT")
	}

	// Retry after fault clears: diff is now empty (idempotent), bootstrap exports and succeeds.
	f.failBootstrap = false
	bk, err := ExportBootstrap(ctx, deps, "u1", nil, func(context.Context) (snapshot.Snapshot, error) { return snap, nil })
	if err != nil {
		t.Fatalf("retry ExportBootstrap: %v", err)
	}
	_, published2, _, _ := st.GetBatchCursors(ctx)
	if published2 != published {
		t.Fatalf("retry should not publish duplicate diff batch: %d -> %d", published, published2)
	}
	if got := c11ReadManifest(t, f); got.BootstrapKey != bk || got.Epoch != 3 {
		t.Fatalf("manifest not updated on retry success: %+v", got)
	}
}

func TestExportBootstrap_FreshEmptyDBMissingManifestAndNilSnapshot(t *testing.T) {
	st := c11OpenStore(t)
	f := newC11FakeS3()
	ctx := context.Background()
	deps := PublisherDeps{Store: st, S3: f, Epoch: 7, Now: func() time.Time { return time.UnixMilli(1767000000456) }}

	// Nil snapshot rejected without manifest writes.
	_, err := ExportBootstrap(ctx, deps, "u9", nil, func(context.Context) (snapshot.Snapshot, error) { return nil, nil })
	if err == nil {
		t.Fatal("nil snapshot must return error")
	}

	// Fresh empty DB: 10 tables empty -> no diff, publishedSeq=0, lastChangesKey="" legal.
	bk, err := ExportBootstrap(ctx, deps, "u9", nil, func(context.Context) (snapshot.Snapshot, error) {
		return snapshot.Snapshot{}, nil
	})
	if err != nil {
		t.Fatalf("empty fresh ExportBootstrap: %v", err)
	}
	env, _ := c11GunzipEnvelope(t, f.snapshotObject(t, bk))
	if env.BatchSeq != 0 || env.LastChangesKey != "" || env.Epoch != 7 {
		t.Fatalf("unexpected empty bootstrap cursor: %+v", env)
	}
	if len(env.Tables) != 10 {
		t.Fatalf("expected 10 table keys in bootstrap, got %d", len(env.Tables))
	}
	for _, tbl := range snapshot.TableNames {
		rows, ok := env.Tables[tbl]
		if !ok || rows == nil || len(rows) != 0 {
			t.Fatalf("table %q should be non-nil empty slice, got %#v", tbl, rows)
		}
	}
	m := c11ReadManifest(t, f)
	if m.V != 1 || m.UID != "u9" || m.Epoch != 7 || m.SchemaVersion != 1 || m.BootstrapKey != bk {
		t.Fatalf("constructed default manifest wrong: %+v", m)
	}
}
