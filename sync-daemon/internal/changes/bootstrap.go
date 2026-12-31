package changes

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
)

// SnapshotProvider loads a production snapshot. Callers pass an already
// flock-protected loader; ExportBootstrap invokes it exactly once per run.
type SnapshotProvider func(ctx context.Context) (snapshot.Snapshot, error)

// ExportBootstrap exports a same-source snapshot bootstrap (D16 / §8.4.1).
// The caller must already hold flock. The exact sequence is:
//  1. Drain pending_batch via FlushPendingBatch (at most 3 attempts; any PUT
//     error aborts without exporting or touching manifest.json).
//  2. Call loadSnap exactly once into sBoot (nil snapshot is an error).
//  3. Compute tags via tagsFn(sBoot) (if non-nil) and PublishChanges on that
//     same sBoot, then read published batch cursor from store.
//  4. Serialize BootstrapEnvelope from sBoot.ToTablesMap(), gzip it, and PUT
//     snapshot/bootstrap-<tsMs>.json.gz with Content-Type application/gzip.
//     If this PUT fails, return the error: manifest.json is NOT modified and
//     already-committed snapshot_row_hash / published cursors are NOT rolled
//     back (next export is idempotent and converges).
//  5. Only after bootstrap PUT succeeds, read manifest.json directly (standard
//     encoding/json, independent of C12 helpers), update only bootstrapKey and
//     updatedAt (preserving epoch/uid/schemaVersion; create default if absent),
//     and PUT manifest.json.
//
// Old bootstrap objects are intentionally NOT deleted: a phone may still be
// downloading the previous manifest.bootstrapKey, and deleting it would cause
// 404 retry failures. Cleanup is left to infrequent manual ops.
func ExportBootstrap(ctx context.Context, deps PublisherDeps, uid string, tagsFn func(snap snapshot.Snapshot) map[string]protocol.RowTag, loadSnap SnapshotProvider) (bootstrapKey string, err error) {
	// 1. Drain outbox (pending_batch) before aligning snapshot cursors.
	for attempt := 0; ; attempt++ {
		pb, err := deps.Store.GetPendingBatch(ctx)
		if err != nil {
			return "", fmt.Errorf("changes: get pending_batch: %w", err)
		}
		if pb == nil {
			break
		}
		if attempt >= 3 {
			return "", fmt.Errorf("changes: pending batch still unflushed after 3 attempts")
		}
		if _, err := FlushPendingBatch(ctx, deps); err != nil {
			return "", fmt.Errorf("changes: flush pending batch: %w", err)
		}
	}

	// 2. Single snapshot read shared by diff publish and bootstrap tables.
	sBoot, err := loadSnap(ctx)
	if err != nil {
		return "", fmt.Errorf("load snapshot for bootstrap: %w", err)
	}
	if sBoot == nil {
		return "", errors.New("changes: load snapshot returned nil snapshot")
	}

	// 3. Publish diff from the exact same sBoot, then read published cursor.
	var tags map[string]protocol.RowTag
	if tagsFn != nil {
		tags = tagsFn(sBoot)
	}
	if _, _, err := PublishChanges(ctx, deps, sBoot, tags); err != nil {
		return "", fmt.Errorf("changes: publish bootstrap batch: %w", err)
	}
	_, publishedSeq, lastChangesKey, err := deps.Store.GetBatchCursors(ctx)
	if err != nil {
		return "", fmt.Errorf("changes: get batch cursors: %w", err)
	}

	// 4. Serialize and gzip BootstrapEnvelope from the same sBoot.
	now := time.Now()
	if deps.Now != nil {
		now = deps.Now()
	}
	env := protocol.BootstrapEnvelope{
		V:              protocol.ProtocolV,
		Epoch:          deps.Epoch,
		BatchSeq:       publishedSeq,
		LastChangesKey: lastChangesKey,
		CreatedAt:      now.Unix(),
		Tables:         sBoot.ToTablesMap(),
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return "", fmt.Errorf("changes: marshal bootstrap envelope: %w", err)
	}
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	if _, err := gz.Write(raw); err != nil {
		return "", fmt.Errorf("changes: gzip bootstrap write: %w", err)
	}
	if err := gz.Close(); err != nil {
		return "", fmt.Errorf("changes: gzip bootstrap close: %w", err)
	}
	relBootstrapKey := s3.BootstrapKey(now.UnixMilli())
	if _, err := deps.S3.PutObject(ctx, relBootstrapKey, buf.Bytes(), "application/gzip"); err != nil {
		return "", fmt.Errorf("changes: put bootstrap object: %w", err)
	}

	// 5. Update manifest.bootstrapKey only after bootstrap object is durable.
	m := protocol.Manifest{
		V:             protocol.ProtocolV,
		UID:           uid,
		Epoch:         deps.Epoch,
		SchemaVersion: 1,
	}
	mBytes, err := deps.S3.GetObject(ctx, s3.ManifestKey())
	if err != nil {
		if !errors.Is(err, s3.ErrNotFound) {
			return "", fmt.Errorf("changes: get manifest.json: %w", err)
		}
	} else if err := json.Unmarshal(mBytes, &m); err != nil {
		return "", fmt.Errorf("changes: parse manifest.json: %w", err)
	}
	m.BootstrapKey = relBootstrapKey
	m.UpdatedAt = now.Unix()
	out, err := json.Marshal(m)
	if err != nil {
		return "", fmt.Errorf("changes: marshal manifest.json: %w", err)
	}
	if _, err := deps.S3.PutObject(ctx, s3.ManifestKey(), out, "application/json"); err != nil {
		return "", fmt.Errorf("changes: put manifest.json: %w", err)
	}
	return relBootstrapKey, nil
}
