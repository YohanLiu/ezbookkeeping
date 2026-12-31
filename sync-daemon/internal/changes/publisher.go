package changes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"strings"
	"time"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/s3"
	"sync-daemon/internal/snapshot"
	"sync-daemon/internal/state"
)

// PublisherDeps holds the dependencies of FlushPendingBatch and PublishChanges.
type PublisherDeps struct {
	Store *state.Store
	S3    s3.API
	Epoch int64
	// Now supplies the current wall clock; nil falls back to time.Now.
	Now func() time.Time
}

// ErrPendingBatchNotFlushed is returned by PublishChanges when a previously
// issued batch is still sitting in pending_batch (not yet committed as
// published). Call FlushPendingBatch first so an unflushed batch is never
// overwritten.
var ErrPendingBatchNotFlushed = errors.New("pending batch exists and has not been flushed; call FlushPendingBatch first")

// c10now returns deps.Now() when non-nil, otherwise time.Now().
func c10now(deps PublisherDeps) time.Time {
	if deps.Now != nil {
		return deps.Now()
	}
	return time.Now()
}

// c10selfCheckChangesKey verifies that relKey is a strict changes/<12>-<13>.json
// key whose 12-digit numeric filename prefix equals expectedBatchSeq.
func c10selfCheckChangesKey(relKey string, expectedBatchSeq int64) error {
	if expectedBatchSeq <= 0 {
		return fmt.Errorf("changes key self-check failed: non-positive batchSeq %d", expectedBatchSeq)
	}
	parsedSeq, ok := s3.ParseChangesKey(relKey)
	if !ok || parsedSeq != expectedBatchSeq {
		return fmt.Errorf("changes key self-check failed for batchSeq %d: %s", expectedBatchSeq, relKey)
	}
	fileName, found := strings.CutPrefix(relKey, "changes/")
	if !found {
		return fmt.Errorf("changes key self-check failed for batchSeq %d: missing changes/ prefix in %s", expectedBatchSeq, relKey)
	}
	prefix, _, found := strings.Cut(fileName, "-")
	if !found || len(prefix) != 12 {
		return fmt.Errorf("changes key self-check failed for batchSeq %d: expected 12-digit filename prefix in %s", expectedBatchSeq, relKey)
	}
	return nil
}

// FlushPendingBatch re-uploads an unflushed pending_batch row using its exact
// stored ObjectKey and raw EnvelopeBytes (never re-serialized, so the sha256 of
// the payload is byte-identical to the first attempt) and, only after the PUT
// succeeds, commits its frozen hash deltas and published cursors and deletes
// pending_batch in one local transaction.
//
// Returns (false, nil) when there is no pending batch. On PUT failure returns
// (false, err) without updating fingerprints, published cursors, or deleting
// pending_batch.
func FlushPendingBatch(ctx context.Context, deps PublisherDeps) (flushed bool, err error) {
	pb, err := deps.Store.GetPendingBatch(ctx)
	if err != nil {
		return false, err
	}
	if pb == nil {
		return false, nil
	}

	if _, putErr := deps.S3.PutObject(ctx, pb.ObjectKey, pb.EnvelopeBytes, "application/json"); putErr != nil {
		return false, putErr
	}

	applied, cErr := deps.Store.CommitPendingBatchPublishedTx(ctx, pb.BatchSeq)
	if cErr != nil {
		return false, cErr
	}
	return applied, nil
}

// PublishChanges publishes a new changes batch computed from the caller-taken
// snapshot (snap is passed in by value of the Snapshot map — PublishChanges
// never loads a snapshot itself, keeping diff and bootstrap snapshot-sourced by
// construction) and tags.
//
// Order of operations (transactional outbox):
//  1. If pending_batch is non-empty, fail immediately with ErrPendingBatchNotFlushed
//     and zero S3 PUTs (neither changes/ nor daemon_state.json).
//  2. Diff against committed snapshot_row_hash fingerprints. Empty diff ->
//     (false, 0, nil) with zero S3 PUTs and no pending_batch.
//  3. Allocate newBatchSeq = last_issued_batch_seq + 1, build relKey
//     (self-checked 12-digit prefix == newBatchSeq) and json.Marshal the frozen
//     ChangeEnvelope once.
//  4. CreatePendingBatchTx FIRST (commits pending_batch and advances
//     last_issued_batch_seq locally without touching snapshot_row_hash or
//     published cursors). On local failure, nothing is written to S3.
//  5. PUT exact envelopeBytes to relKey. On PUT failure returns
//     (false, newBatchSeq, err): pending_batch stays, snapshot_row_hash and
//     last_published_batch_seq / last_changes_key remain at their old values.
//  6. Only after PUT success, CommitPendingBatchPublishedTx applies frozen hash
//     deltas, advances last_published_batch_seq / last_changes_key and deletes
//     pending_batch. Returns (true, newBatchSeq, nil).
//
// After a successful changes PUT and commit, daemon_state.json is updated on a
// best-effort basis (PUT failure only logs a warning and never fails the batch).
func PublishChanges(ctx context.Context, deps PublisherDeps, snap snapshot.Snapshot, tags map[string]protocol.RowTag) (published bool, batchSeq int64, err error) {
	// 1. Refuse to overwrite an unflushed pending batch.
	pb, err := deps.Store.GetPendingBatch(ctx)
	if err != nil {
		return false, 0, err
	}
	if pb != nil {
		return false, 0, ErrPendingBatchNotFlushed
	}

	// 2. Compute diff against committed fingerprints; never publish empty batches.
	prevHashes, err := deps.Store.LoadAllRowHashes(ctx)
	if err != nil {
		return false, 0, err
	}
	rows, deltas := BuildChangeRows(snap, prevHashes, tags)
	if len(rows) == 0 {
		return false, 0, nil
	}

	// 3. Allocate next batch sequence and freeze envelope bytes.
	issued, _, _, err := deps.Store.GetBatchCursors(ctx)
	if err != nil {
		return false, 0, err
	}
	if issued < 0 {
		issued = 0
	}
	if issued == math.MaxInt64 {
		return false, 0, fmt.Errorf("changes: last_issued_batch_seq overflow (%d)", issued)
	}
	newBatchSeq := issued + 1

	now := c10now(deps)
	tsMs := now.UnixMilli()
	relKey := s3.ChangesKey(newBatchSeq, tsMs)
	if err := c10selfCheckChangesKey(relKey, newBatchSeq); err != nil {
		return false, 0, err
	}

	env := protocol.ChangeEnvelope{
		V:        protocol.ProtocolV,
		Epoch:    deps.Epoch,
		BatchSeq: newBatchSeq,
		Rows:     rows,
	}
	envelopeBytes, err := json.Marshal(env)
	if err != nil {
		return false, 0, err
	}

	// 4. Local transactional outbox commit BEFORE any S3 PUT.
	if err := deps.Store.CreatePendingBatchTx(ctx, state.PendingBatch{
		BatchSeq:      newBatchSeq,
		ObjectKey:     relKey,
		EnvelopeBytes: envelopeBytes,
		HashDeltas:    deltas,
		CreatedAt:     now.Unix(),
	}); err != nil {
		return false, 0, err
	}

	// 5. PUT frozen envelope bytes after pending_batch is durable.
	if _, putErr := deps.S3.PutObject(ctx, relKey, envelopeBytes, "application/json"); putErr != nil {
		return false, newBatchSeq, putErr
	}

	// 6. Commit fingerprints and published cursor only after PUT succeeded.
	applied, cErr := deps.Store.CommitPendingBatchPublishedTx(ctx, newBatchSeq)
	if cErr != nil {
		return false, newBatchSeq, cErr
	}
	if !applied {
		return false, newBatchSeq, fmt.Errorf("pending batch %d disappeared before commit", newBatchSeq)
	}

	c10putDaemonStateBestEffort(ctx, deps, newBatchSeq, relKey, now)
	return true, newBatchSeq, nil
}

// c10putDaemonStateBestEffort writes the daemon_state.json high-water mirror.
// Called only on the committed-success path; errors are warn-logged only.
func c10putDaemonStateBestEffort(ctx context.Context, deps PublisherDeps, lastIssuedSeq int64, lastChangesKey string, now time.Time) {
	ds := protocol.DaemonStateFile{
		V:                  protocol.ProtocolV,
		Epoch:              deps.Epoch,
		LastIssuedBatchSeq: lastIssuedSeq,
		LastChangesKey:     lastChangesKey,
		UpdatedAt:          now.Unix(),
	}
	b, err := json.Marshal(ds)
	if err != nil {
		log.Printf("changes: warn: marshal daemon_state.json failed: %v", err)
		return
	}
	if _, err := deps.S3.PutObject(ctx, s3.DaemonStateKey(), b, "application/json"); err != nil {
		log.Printf("changes: warn: put daemon_state.json failed: %v", err)
	}
}
