package status

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
)

// StatusReport is a read-only snapshot of daemon state for --status and the
// loopback verification page. It never contains S3 keys, API tokens or ack bodies.
type StatusReport struct {
	GeneratedAt     int64
	InFlight        []InFlightSummary
	RecentLedger    []LedgerSummary
	HasPendingBatch bool
	PendingBatchSeq int64
	PendingBatchKey string
	Meta            map[string]string
}

// TxCandidateView is a display-friendly candidate main-leg row for templates/text.
type TxCandidateView struct {
	ServerID   string
	TimeText   string
	AccountID  string
	Amount     string
	CategoryID string
	Comment    string
	Notes      string
}

// PicCandidateView is a display-friendly unassociated picture candidate row.
type PicCandidateView struct {
	PictureID string
	TimeText  string
}

// InFlightSummary summarizes one in_flight row without dumping raw JSON blobs.
type InFlightSummary struct {
	DeviceID        string
	Seq             int64
	LocalID         string
	RelatedLocalID  string
	Stage           string
	State           string
	StagingKey      string
	ClientSessionID string
	ReqTimeSec      int64
	KnownServerID   string
	SubmittedAt     int64
	LastError       string
	ReqTimeText     string
	SubmittedText   string
	Payload         map[string]any
	CandidatesRaw   []map[string]any
	TxCandidates    []TxCandidateView
	PicCandidates   []PicCandidateView
}

// LedgerSummary summarizes one replay_ledger row (never includes full ack_body).
type LedgerSummary struct {
	DeviceID     string
	Seq          int64
	LocalID      string
	Status       string
	Code         string
	ServerID     string
	ErrorMessage string
	ReplayedAt   int64
	ReplayedText string
	Confirmed    bool
}

func formatUnixSec(sec int64) string {
	if sec <= 0 {
		return "-"
	}
	return time.Unix(sec, 0).Local().Format("2006-01-02 15:04:05")
}

func anyString(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case float64:
		if t == float64(int64(t)) {
			return strconv.FormatInt(int64(t), 10)
		}
		return strconv.FormatFloat(t, 'f', -1, 64)
	case json.Number:
		return t.String()
	case int64:
		return strconv.FormatInt(t, 10)
	case int:
		return strconv.Itoa(t)
	default:
		return fmt.Sprintf("%v", t)
	}
}

func anyFloatString(v any) string {
	switch t := v.(type) {
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64)
	default:
		return anyString(t)
	}
}

func buildInFlightViews(inf *InFlightSummary, candidateJSON string) {
	inf.ReqTimeText = formatUnixSec(inf.ReqTimeSec)
	inf.SubmittedText = formatUnixSec(inf.SubmittedAt)
	if strings.TrimSpace(candidateJSON) != "" {
		var obj struct {
			Candidates []map[string]any `json:"candidates"`
		}
		if err := json.Unmarshal([]byte(candidateJSON), &obj); err == nil {
			inf.CandidatesRaw = obj.Candidates
		}
	}
	for _, c := range inf.CandidatesRaw {
		// Transaction candidates carry serverId; picture candidates carry pictureId.
		if sid := anyString(c["serverId"]); sid != "" {
			timeSec := int64(0)
			switch t := c["transactionTime"].(type) {
			case float64:
				timeSec = int64(t / 1000)
			}
			if timeSec == 0 {
				switch t := c["timeSec"].(type) {
				case float64:
					timeSec = int64(t)
				}
			}
			inf.TxCandidates = append(inf.TxCandidates, TxCandidateView{
				ServerID:   sid,
				TimeText:   formatUnixSec(timeSec),
				AccountID:  anyString(c["accountId"]),
				Amount:     anyFloatString(c["amount"]),
				CategoryID: anyString(c["categoryId"]),
				Comment:    anyString(c["comment"]),
				Notes:      anyString(c["notes"]),
			})
		}
		if pid := anyString(c["pictureId"]); pid != "" {
			created := int64(0)
			switch t := c["createdUnixTime"].(type) {
			case float64:
				created = int64(t)
			}
			inf.PicCandidates = append(inf.PicCandidates, PicCandidateView{
				PictureID: pid,
				TimeText:  formatUnixSec(created),
			})
		}
	}
}

func truncateRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

// BuildStatusReport runs SELECT-only queries against db (works both on a store's
// store.DB() handle and on a ?mode=ro read-only connection). It never writes.
func BuildStatusReport(ctx context.Context, db *sql.DB) (*StatusReport, error) {
	if db == nil {
		return nil, errors.New("status: BuildStatusReport: nil *sql.DB")
	}
	rep := &StatusReport{
		GeneratedAt: time.Now().Unix(),
		Meta:        map[string]string{},
	}

	rows, err := db.QueryContext(ctx, `SELECT device_id, seq,
		COALESCE(local_id, ''), COALESCE(related_local_id, ''), stage, state,
		COALESCE(staging_key, ''), COALESCE(client_session_id, ''),
		COALESCE(req_time_sec, 0), COALESCE(known_server_id, ''),
		submitted_at, COALESCE(last_error, ''), payload_json, COALESCE(candidate_json, '')
		FROM in_flight ORDER BY device_id ASC, seq ASC`)
	if err != nil {
		return nil, fmt.Errorf("status: query in_flight: %w", err)
	}
	for rows.Next() {
		var inf InFlightSummary
		var payloadJSON, candJSON string
		if err := rows.Scan(&inf.DeviceID, &inf.Seq, &inf.LocalID, &inf.RelatedLocalID,
			&inf.Stage, &inf.State, &inf.StagingKey, &inf.ClientSessionID,
			&inf.ReqTimeSec, &inf.KnownServerID, &inf.SubmittedAt, &inf.LastError,
			&payloadJSON, &candJSON); err != nil {
			rows.Close()
			return nil, fmt.Errorf("status: scan in_flight: %w", err)
		}
		if strings.TrimSpace(payloadJSON) != "" {
			_ = json.Unmarshal([]byte(payloadJSON), &inf.Payload)
		}
		buildInFlightViews(&inf, candJSON)
		rep.InFlight = append(rep.InFlight, inf)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("status: iterate in_flight: %w", err)
	}
	rows.Close()

	lrows, err := db.QueryContext(ctx, `SELECT device_id, seq,
		COALESCE(local_id, ''), status, COALESCE(code, ''), COALESCE(server_id, ''),
		COALESCE(error_message, ''), replayed_at, confirmed
		FROM replay_ledger ORDER BY replayed_at DESC, device_id ASC, seq DESC LIMIT 20`)
	if err != nil {
		return nil, fmt.Errorf("status: query replay_ledger: %w", err)
	}
	for lrows.Next() {
		var l LedgerSummary
		var confirmedInt int64
		if err := lrows.Scan(&l.DeviceID, &l.Seq, &l.LocalID, &l.Status, &l.Code,
			&l.ServerID, &l.ErrorMessage, &l.ReplayedAt, &confirmedInt); err != nil {
			lrows.Close()
			return nil, fmt.Errorf("status: scan replay_ledger: %w", err)
		}
		l.Confirmed = confirmedInt != 0
		l.ErrorMessage = truncateRunes(l.ErrorMessage, 200)
		l.ReplayedText = formatUnixSec(l.ReplayedAt)
		rep.RecentLedger = append(rep.RecentLedger, l)
	}
	if err := lrows.Err(); err != nil {
		lrows.Close()
		return nil, fmt.Errorf("status: iterate replay_ledger: %w", err)
	}
	lrows.Close()

	err = db.QueryRowContext(ctx, `SELECT batch_seq, COALESCE(object_key, '') FROM pending_batch WHERE id = 1`).Scan(&rep.PendingBatchSeq, &rep.PendingBatchKey)
	if err == nil {
		rep.HasPendingBatch = true
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("status: query pending_batch: %w", err)
	}

	mrows, err := db.QueryContext(ctx, `SELECT key, value FROM daemon_meta`)
	if err != nil {
		return nil, fmt.Errorf("status: query daemon_meta: %w", err)
	}
	for mrows.Next() {
		var k, v string
		if err := mrows.Scan(&k, &v); err != nil {
			mrows.Close()
			return nil, fmt.Errorf("status: scan daemon_meta: %w", err)
		}
		lk := strings.ToLower(k)
		if strings.Contains(lk, "secret") || strings.Contains(lk, "token") || strings.Contains(lk, "password") || strings.Contains(lk, "credential") {
			continue
		}
		rep.Meta[k] = truncateRunes(v, 120)
	}
	if err := mrows.Err(); err != nil {
		mrows.Close()
		return nil, fmt.Errorf("status: iterate daemon_meta: %w", err)
	}
	mrows.Close()

	return rep, nil
}

// RenderStatusText writes a terminal-friendly plain-text summary of r.
// Only summary fields are printed (never raw payload/ack JSON or credentials).
func RenderStatusText(w io.Writer, r *StatusReport) {
	if r == nil {
		fmt.Fprintln(w, "(no status report)")
		return
	}
	fmt.Fprintf(w, "Sync-daemon status report (generated %s)\n", formatUnixSec(r.GeneratedAt))
	if r.HasPendingBatch {
		fmt.Fprintf(w, "Pending batch: YES (batch_seq=%d, key=%s)\n", r.PendingBatchSeq, r.PendingBatchKey)
	} else {
		fmt.Fprintln(w, "Pending batch: none")
	}
	fmt.Fprintf(w, "\nIn-flight requests (%d):\n", len(r.InFlight))
	if len(r.InFlight) == 0 {
		fmt.Fprintln(w, "  (none)")
	}
	for _, inf := range r.InFlight {
		fmt.Fprintf(w, "  - device=%s seq=%d localId=%s stage=%s state=%s reqTime=%s submittedAt=%s",
			inf.DeviceID, inf.Seq, inf.LocalID, inf.Stage, inf.State, inf.ReqTimeText, inf.SubmittedText)
		if inf.StagingKey != "" {
			fmt.Fprintf(w, " stagingKey=%s", inf.StagingKey)
		}
		if inf.KnownServerID != "" {
			fmt.Fprintf(w, " knownServerId=%s", inf.KnownServerID)
		}
		if inf.LastError != "" {
			fmt.Fprintf(w, " lastError=%s", truncateRunes(inf.LastError, 200))
		}
		fmt.Fprintln(w)
		for _, tc := range inf.TxCandidates {
			fmt.Fprintf(w, "      candidate serverId=%s time=%s account=%s amount=%s category=%s comment=%s\n",
				tc.ServerID, tc.TimeText, tc.AccountID, tc.Amount, tc.CategoryID, tc.Comment)
		}
		for _, pc := range inf.PicCandidates {
			fmt.Fprintf(w, "      picture candidate pictureId=%s created=%s\n", pc.PictureID, pc.TimeText)
		}
	}

	fmt.Fprintf(w, "\nRecent ledger (up to 20, total shown %d):\n", len(r.RecentLedger))
	if len(r.RecentLedger) == 0 {
		fmt.Fprintln(w, "  (none)")
	}
	for _, l := range r.RecentLedger {
		fmt.Fprintf(w, "  - device=%s seq=%d localId=%s status=%s code=%s serverId=%s confirmed=%t replayedAt=%s",
			l.DeviceID, l.Seq, l.LocalID, l.Status, l.Code, l.ServerID, l.Confirmed, l.ReplayedText)
		if l.ErrorMessage != "" {
			fmt.Fprintf(w, " error=%s", l.ErrorMessage)
		}
		fmt.Fprintln(w)
	}
}
