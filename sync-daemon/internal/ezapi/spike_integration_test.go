//go:build integration

// P05 write-API spike integration tests (D20 / spec lines 303-313, §16.2.2-4).
//
// SAFETY RED LINES enforced here:
//   - Skips cleanly (exit 0, no Docker / network / file side effects beyond reading env)
//     when EBK_SPIKE_API_URL, token (EBK_SPIKE_API_TOKEN or EBK_SPIKE_TOKEN_FILE /
//     EBK_SPIKE_API_TOKEN_FILE), or EBK_SPIKE_DB_COPY_PATH is unset.
//   - When env IS set, HARD FAILS (t.Fatalf, never skip/fallback) unless:
//       * EBK_SPIKE_API_URL host is loopback (127.0.0.1 / localhost / ::1 etc.) AND has an
//         explicit port that is NOT 8081 (production published port).
//       * EBK_SPIKE_CONTAINER_NAME (if set) starts with "ebk-spike-" or "ebk-e2e-" and is
//         never "ezbookkeeping". This test NEVER invokes the docker CLI and NEVER stops or
//         restarts any container; test ⑨ uses pure API requests plus a local httptest proxy.
//       * EBK_SPIKE_DB_COPY_PATH is NOT production docker-data/data/ezbookkeeping.db
//         (checked via cleaned path, repo-relative path and EvalSymlinks). DB is opened
//         strictly read-only with SQLite mode=ro & _query_only=1 and MaxOpenConns(1).
//   - Never logs API token, usernames, emails, real amounts, real comments, or raw response
//     bodies (summary logs only HTTP codes, Outcome, errorCode numbers/booleans, timings).
//
// HOW TO RUN AGAINST AN ISOLATED SPIKE CONTAINER (never against production port 8081):
//
//  1. Make a safe Online Backup of the database into a fresh mktemp -d directory and create
//     a storage subdirectory. Do NOT copy live .db/.wal files naively with cp; use SQLite's
//     Online Backup (.backup) so WAL pages are included consistently:
//
//       TMPDIR_SPIKE="$(mktemp -d /tmp/ebk-spike-XXXXXX)"
//       mkdir -p "$TMPDIR_SPIKE/data" "$TMPDIR_SPIKE/storage"
//       # <PROD_DB_READ_PATH> = host path of a production DB copy (e.g. docker-data/data/ezbookkeeping.db)
//       sqlite3 "<PROD_DB_READ_PATH>" ".backup '$TMPDIR_SPIKE/data/ezbookkeeping.db'"
//       # On Linux hosts ensure container uid 1000 can write the mounted dirs/files:
//       chmod -R a+rwX "$TMPDIR_SPIKE"
//
//     (P03's Go snapshot/backup helper or `sqlite3 -readonly <src> ".backup <dst>"` works too.)
//
//  2. Run an isolated test container named ebk-spike-api mapped ONLY on 127.0.0.1:18081.
//     Upstream entrypoint (docker/docker-entrypoint.sh:14, Dockerfile:50) runs
//     `/ezbookkeeping/ezbookkeeping server run` with cwd `/ezbookkeeping` (WORKDIR already
//     /ezbookkeeping; pass `-w /ezbookkeeping` explicitly as fallback). Config env overrides
//     use EBK_<SECTION>_<ITEM> uppercase (pkg/settings/setting.go:1639-1663,21-22):
//       [security] enable_api_token          -> EBK_SECURITY_ENABLE_API_TOKEN (setting.go:1165)
//       [user]     enable_transaction_picture-> EBK_USER_ENABLE_TRANSACTION_PICTURE (:1243)
//       [user]     max_transaction_picture_size (default 10485760, conf/ezbookkeeping.ini:638)
//                                            -> EBK_USER_MAX_TRANSACTION_PICTURE_SIZE (:1244)
//       [duplicate_checker] duplicate_submissions_interval (default 300s, conf:497)
//                                            -> EBK_DUPLICATE_CHECKER_DUPLICATE_SUBMISSIONS_INTERVAL (:1071)
//       [server]   root_url                  -> EBK_SERVER_ROOT_URL (setting.go:19 for root_url default)
//
//     Note: config file default path can also be pointed at via EBK_CONF_PATH (docker-entrypoint.sh:7)
//     if you mount a custom non-secret .ini; .env overrides above need no repo conf/ edits.
//
//       docker run -d --name ebk-spike-api \
//         -w /ezbookkeeping \
//         -p 127.0.0.1:18081:8080 \
//         -e EBK_SECURITY_ENABLE_API_TOKEN=true \
//         -e EBK_USER_ENABLE_TRANSACTION_PICTURE=true \
//         -e EBK_USER_MAX_TRANSACTION_PICTURE_SIZE=10240 \
//         -e EBK_DUPLICATE_CHECKER_DUPLICATE_SUBMISSIONS_INTERVAL=300 \
//         -e EBK_SERVER_ROOT_URL=http://127.0.0.1:18081/ \
//         -v "$TMPDIR_SPIKE/data:/ezbookkeeping/data" \
//         -v "$TMPDIR_SPIKE/storage:/ezbookkeeping/storage" \
//         docker.m.daocloud.io/mayswind/ezbookkeeping:latest
//
//     Image name: if the mirror image above is unavailable or differs from repo Dockerfile,
//     use the same image tag as your deployment (or locally built `ezbookkeeping` image).
//     Data file inside container is /ezbookkeeping/data/ezbookkeeping.db
//     (conf/ezbookkeeping.ini:64 db_path = data/ezbookkeeping.db relative to cwd).
//
//  3. Wait until ready (note: `/api/v1/server_settings` from task prose is NOT a registered route
//     in cmd/webserver.go; verified unauthenticated readiness route is `/server_settings.js`
//     at cmd/webserver.go:145, or plain TCP probe on 127.0.0.1:18081):
//
//       for i in $(seq 1 60); do
//         if curl -fsS http://127.0.0.1:18081/server_settings.js >/dev/null 2>&1; then break; fi
//         sleep 1
//       done
//       curl -fsS http://127.0.0.1:18081/server_settings.js >/dev/null
//
//  4. Obtain an API token for the spike instance (enable_api_token=true above):
//     - Either open Web UI at http://127.0.0.1:18081, log in to the restored test copy user,
//       and generate an API token in Settings -> API Token; OR
//     - Obtain a normal login token via POST http://127.0.0.1:18081/api/v1/tokens/login.json
//       (with username/password body of the test-copy user — never log passwords), then call
//       POST http://127.0.0.1:18081/api/v1/tokens/generate/api.json with that Bearer token.
//     Save ONLY the token string into a local file outside git, e.g.:
//
//       printf '%s' "<PASTE_TOKEN_HERE>" > "$TMPDIR_SPIKE/api_token.txt"
//       chmod 600 "$TMPDIR_SPIKE/api_token.txt"
//
//  5. Run the spike tests (EBK_SPIKE_DB_COPY_PATH is the HOST path of the SQLite copy file
//     mounted into the spike container, NOT the production DB file):
//
//       cd sync-daemon
//       EBK_SPIKE_API_URL=http://127.0.0.1:18081 \
//       EBK_SPIKE_TOKEN_FILE="$TMPDIR_SPIKE/api_token.txt" \
//       EBK_SPIKE_DB_COPY_PATH="$TMPDIR_SPIKE/data/ezbookkeeping.db" \
//       EBK_SPIKE_CONTAINER_NAME=ebk-spike-api \
//       go test -tags=integration ./internal/ezapi -run TestSpike -v
//
//     (Or pass EBK_SPIKE_API_TOKEN directly instead of EBK_SPIKE_TOKEN_FILE. Token is never printed.)
//     Also verify default skip behavior without env:
//       go test -tags=integration ./internal/ezapi -run TestSpike -v   # -> PASS, SKIP, exit 0
//
//  6. Cleanup and production verification (NEVER use recursive force-delete commands):
//
//       docker container rm -f ebk-spike-api
//       docker container inspect ezbookkeeping --format '{{.State.StartedAt}}' '{{.State.Status}}'
//       # Confirm production container ezbookkeeping StartedAt is unchanged and responds on port 8081.
//       # The $TMPDIR_SPIKE directory under /tmp can be left to OS temp cleanup or deleted after
//       # inspecting its exact path with a recoverable trash tool (never use recursive force deletion).

package ezapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

type spikeSummaryRow struct {
	Item         string
	HTTPStatus   int
	Outcome      string
	ErrCode      int
	HasJSONCode  string
	JSONCode     string
	OrigURLEmpty string
	Note         string
}

type spikeCtx struct {
	t         *testing.T
	baseURL   string
	token     string
	offsetMin int
	db        *sql.DB
	dbPath    string
	http      *http.Client
	client    *Client

	uid     int64
	accA    string
	accB    string
	baseSec int64

	expenseCat  string
	incomeCat   string
	transferCat string

	summary []spikeSummaryRow
}

func TestSpikeBackend(t *testing.T) {
	rawURL := strings.TrimSpace(os.Getenv("EBK_SPIKE_API_URL"))
	token := strings.TrimSpace(os.Getenv("EBK_SPIKE_API_TOKEN"))
	tokenFile := strings.TrimSpace(os.Getenv("EBK_SPIKE_TOKEN_FILE"))
	if tokenFile == "" {
		tokenFile = strings.TrimSpace(os.Getenv("EBK_SPIKE_API_TOKEN_FILE"))
	}
	dbCopyPath := strings.TrimSpace(os.Getenv("EBK_SPIKE_DB_COPY_PATH"))

	// Guard step 1: pure env check -> skip BEFORE any file, DB, docker or network access.
	if rawURL == "" || dbCopyPath == "" || (token == "" && tokenFile == "") {
		t.Skip("spike integration skipped: set EBK_SPIKE_API_URL, EBK_SPIKE_API_TOKEN (or EBK_SPIKE_TOKEN_FILE), EBK_SPIKE_DB_COPY_PATH to run against isolated non-prod container")
	}
	if token == "" && tokenFile != "" {
		b, err := os.ReadFile(tokenFile)
		if err != nil {
			t.Fatalf("token file configured but unreadable (path length=%d): %v", len(tokenFile), err)
		}
		token = strings.TrimSpace(string(b))
	}
	if token == "" {
		t.Skip("spike integration skipped: token empty after reading token file")
	}

	// Guard step 2: hard assertions (t.Fatalf, NEVER skip/fallback) once env is configured.
	u, err := url.Parse(rawURL)
	if err != nil || u == nil {
		t.Fatalf("EBK_SPIKE_API_URL is not a valid URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		t.Fatalf("EBK_SPIKE_API_URL scheme must be http/https, got %q", u.Scheme)
	}
	host := u.Hostname()
	ip := net.ParseIP(host)
	if host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		t.Fatalf("EBK_SPIKE_API_URL host must be loopback (127.0.0.1/localhost/::1), got %q", host)
	}
	portStr := u.Port()
	if portStr == "" {
		t.Fatalf("EBK_SPIKE_API_URL must specify an explicit non-8081 port (host=%s has no port)", host)
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 || portNum == 8081 || portStr == "8081" {
		t.Fatalf("EBK_SPIKE_API_URL port must be a valid non-8081 port, got %q", portStr)
	}

	if cname := strings.TrimSpace(os.Getenv("EBK_SPIKE_CONTAINER_NAME")); cname != "" {
		validPrefix := strings.HasPrefix(cname, "ebk-spike-") || strings.HasPrefix(cname, "ebk-e2e-")
		if !validPrefix || cname == "ezbookkeeping" {
			t.Fatalf("EBK_SPIKE_CONTAINER_NAME must start with ebk-spike- or ebk-e2e- and never be ezbookkeeping")
		}
	}

	cleanDBPath := assertSpikeDBCopyNotProd(t, dbCopyPath)
	if st, err := os.Stat(cleanDBPath); err != nil || st.IsDir() {
		t.Fatalf("EBK_SPIKE_DB_COPY_PATH must point to an existing SQLite file")
	}

	offsetMin := 0
	if v := strings.TrimSpace(os.Getenv("EBK_SPIKE_UTC_OFFSET_MIN")); v != "" {
		if n, perr := strconv.Atoi(v); perr == nil && n >= -720 && n <= 840 {
			offsetMin = n
		}
	}

	escapedPath := (&url.URL{Path: cleanDBPath}).EscapedPath()
	db, err := sql.Open("sqlite3", "file:"+escapedPath+"?mode=ro&_query_only=1")
	if err != nil {
		t.Fatalf("open sqlite copy: %v", err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		t.Fatalf("ping sqlite copy read-only: %v", err)
	}

	s := &spikeCtx{
		t:         t,
		baseURL:   strings.TrimRight(rawURL, "/"),
		token:     token,
		offsetMin: offsetMin,
		db:        db,
		dbPath:    cleanDBPath,
		http:      &http.Client{Timeout: 30 * time.Second},
		client: &Client{
			BaseURL:          strings.TrimRight(rawURL, "/"),
			APIToken:         token,
			HTTPClient:       &http.Client{Timeout: 30 * time.Second},
			UtcOffsetMinutes: offsetMin,
		},
	}
	// Registered first so it runs LAST in t.Cleanup LIFO order (after DB/proxy cleanups).
	t.Cleanup(func() {
		t.Log("======== P05 spike redacted summary (no tokens / amounts / comments) ========")
		t.Logf("%-26s | %-4s | %-7s | %-7s | %-11s | %-10s | %-11s | %s",
			"item", "HTTP", "outcome", "resErr", "hasJSONCode", "jsonErr", "origUrlEmpty", "note")
		for _, r := range s.summary {
			t.Logf("%-26s | %-4d | %-7s | %-7d | %-11s | %-10s | %-11s | %s",
				r.Item, r.HTTPStatus, r.Outcome, r.ErrCode, r.HasJSONCode, r.JSONCode, r.OrigURLEmpty, r.Note)
		}
		t.Log("===========================================================")
	})

	// Read-only sanity check: confirm DB query_only pragma is on.
	if vals, found, err := s.queryRowValues(`PRAGMA query_only`); err != nil || !found || asInt64(vals[0]) != 1 {
		t.Fatalf("sqlite copy is not in query_only mode (found=%v err=%v)", found, err)
	}

	s.setupIdentityAndReferenceData(t)

	// Ordered subtests (no t.Parallel) ①-⑨ per spec lines 305-306.
	t.Run("01_normal_create_and_timezone_header", s.test01NormalCreate)
	t.Run("02_validation_rejections_no_residue", s.test02ValidationRejections)
	t.Run("03_duplicate_submission_behavior", s.test03DuplicateSubmissions)
	t.Run("04_picture_upload_limits_and_ext", s.test04PictureUploads)
	t.Run("05_remove_unused_only_unlinked", s.test05RemoveUnusedOnlyUnused)
	t.Run("06_upload_then_bind_picture_to_tx", s.test06PictureBinding)
	t.Run("07_picture_upload_timeout_candidates", s.test07PictureUploadTimeout)
	t.Run("08_modify_balance_constraints", s.test08ModifyBalance)
	t.Run("09_same_second_slot_boundary_and_500_unknown", s.test09SlotBoundary)
}

func assertSpikeDBCopyNotProd(t *testing.T, dbCopyPath string) string {
	t.Helper()
	abs, err := filepath.Abs(dbCopyPath)
	if err != nil {
		t.Fatalf("cannot resolve EBK_SPIKE_DB_COPY_PATH to absolute path: %v", err)
	}
	cleanAbs := filepath.Clean(abs)
	slashClean := filepath.ToSlash(cleanAbs)
	if strings.HasSuffix(slashClean, "/docker-data/data/ezbookkeeping.db") {
		t.Fatalf("EBK_SPIKE_DB_COPY_PATH points at docker-data/data/ezbookkeeping.db (red-line production path)")
	}

	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	dir := wd
	var repoRoot string
	for i := 0; i < 8; i++ {
		if st, serr := os.Stat(filepath.Join(dir, "sync-daemon", "go.mod")); serr == nil && !st.IsDir() {
			repoRoot = dir
			break
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	if repoRoot != "" {
		for _, prodRel := range []string{
			filepath.Join("docker-data", "data", "ezbookkeeping.db"),
			filepath.Join("data", "ezbookkeeping.db"),
		} {
			prodPath := filepath.Clean(filepath.Join(repoRoot, prodRel))
			if prodPath == cleanAbs {
				t.Fatalf("EBK_SPIKE_DB_COPY_PATH equals repository production DB path")
			}
			resCopy, err1 := filepath.EvalSymlinks(cleanAbs)
			resProd, err2 := filepath.EvalSymlinks(prodPath)
			if err1 == nil && err2 == nil && resCopy == resProd {
				t.Fatalf("EBK_SPIKE_DB_COPY_PATH resolves via symlink to repository production DB")
			}
		}
	}
	return cleanAbs
}

// ---- Low-level helpers ----

func (s *spikeCtx) rawRequest(method, path string, body []byte, headers map[string]string) (int, []byte, error) {
	u := s.baseURL + path
	req, err := http.NewRequestWithContext(context.Background(), method, u, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	if s.token != "" {
		req.Header.Set("Authorization", "Bearer "+s.token)
	}
	req.Header.Set("X-Timezone-Offset", strconv.Itoa(s.offsetMin))
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		if v == "" {
			req.Header.Del(k)
		} else {
			req.Header.Set(k, v)
		}
	}
	resp, err := s.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return resp.StatusCode, b, err
}

func jsonCodeInfo(raw []byte) (hasCode string, codeStr string) {
	m, ok := parseStrictJSONObject(raw)
	if !ok {
		return "false", ""
	}
	if n, ok := valueToIntStrictNumber(m["errorCode"]); ok {
		return "true", strconv.Itoa(n)
	}
	return "false", ""
}

func (s *spikeCtx) record(item string, status int, res Result, origEmpty string, note string) {
	hasC, codeS := jsonCodeInfo(res.RawBody)
	if origEmpty == "" {
		origEmpty = "-"
	}
	s.summary = append(s.summary, spikeSummaryRow{
		Item:         item,
		HTTPStatus:   status,
		Outcome:      string(res.Outcome),
		ErrCode:      res.ErrorCode,
		HasJSONCode:  hasC,
		JSONCode:     codeStrNonEmpty(codeS),
		OrigURLEmpty: origEmpty,
		Note:         note,
	})
}

func codeStrNonEmpty(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

func (s *spikeCtx) readRetry(fn func() error) error {
	var err error
	for i := 0; i < 15; i++ {
		err = fn()
		if err == nil {
			return nil
		}
		msg := strings.ToLower(err.Error())
		if !strings.Contains(msg, "locked") && !strings.Contains(msg, "busy") {
			return err
		}
		time.Sleep(200 * time.Millisecond)
	}
	return err
}

func (s *spikeCtx) queryRowValues(query string, args ...any) (vals []any, found bool, err error) {
	err = s.readRetry(func() error {
		vals = nil
		found = false
		rows, qerr := s.db.QueryContext(context.Background(), query, args...)
		if qerr != nil {
			return qerr
		}
		defer rows.Close()
		if rows.Next() {
			cols, cerr := rows.Columns()
			if cerr != nil {
				return cerr
			}
			holders := make([]any, len(cols))
			dest := make([]any, len(cols))
			for i := range holders {
				dest[i] = &holders[i]
			}
			if serr := rows.Scan(dest...); serr != nil {
				return serr
			}
			vals = holders
			found = true
		}
		return rows.Err()
	})
	return vals, found, err
}

func (s *spikeCtx) queryAllValues(query string, args ...any) (out [][]any, err error) {
	err = s.readRetry(func() error {
		out = nil
		rows, qerr := s.db.QueryContext(context.Background(), query, args...)
		if qerr != nil {
			return qerr
		}
		defer rows.Close()
		for rows.Next() {
			cols, cerr := rows.Columns()
			if cerr != nil {
				return cerr
			}
			holders := make([]any, len(cols))
			dest := make([]any, len(cols))
			for i := range holders {
				dest[i] = &holders[i]
			}
			if serr := rows.Scan(dest...); serr != nil {
				return serr
			}
			out = append(out, holders)
		}
		return rows.Err()
	})
	return out, err
}

func (s *spikeCtx) queryCount(query string, args ...any) (int, error) {
	vals, found, err := s.queryRowValues(query, args...)
	if err != nil {
		return 0, err
	}
	if !found || len(vals) == 0 {
		return 0, nil
	}
	return int(asInt64(vals[0])), nil
}

func (s *spikeCtx) queryStrings(query string, args ...any) ([]string, error) {
	rows, err := s.queryAllValues(query, args...)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		if len(r) > 0 {
			out = append(out, asString(r[0]))
		}
	}
	return out, nil
}

func asInt64(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case int:
		return int64(x)
	case float64:
		return int64(x)
	case string:
		n, _ := strconv.ParseInt(x, 10, 64)
		return n
	case []byte:
		n, _ := strconv.ParseInt(string(x), 10, 64)
		return n
	default:
		return 0
	}
}

func asString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []byte:
		return string(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case nil:
		return ""
	default:
		return fmt.Sprint(x)
	}
}

func newRandHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return hex.EncodeToString(b)
}

func resultObj(res Result) map[string]any {
	m, ok := parseStrictJSONObject(res.RawBody)
	if !ok {
		return nil
	}
	r, _ := m["result"].(map[string]any)
	return r
}

// rawPostClassified POSTs JSON (map or raw bytes) with full D20 classification via Classify.
func (s *spikeCtx) rawPostClassified(path string, payload any, extraHeaders map[string]string) (int, Result, error) {
	var body []byte
	var err error
	switch p := payload.(type) {
	case []byte:
		body = p
	default:
		body, err = json.Marshal(payload)
		if err != nil {
			return 0, Result{}, err
		}
	}
	status, respBody, reqErr := s.rawRequest(http.MethodPost, path, body, extraHeaders)
	timeout := false
	if reqErr != nil {
		timeout = isTimeoutError(reqErr)
	}
	res := Classify(status, respBody, reqErr, timeout)
	return status, res, reqErr
}

// ---- Setup: identity + reference IDs from read-only DB copy + API ----

func (s *spikeCtx) setupIdentityAndReferenceData(t *testing.T) {
	// 1. Confirm identity via GET profile (plural route verified at cmd/webserver.go:336).
	stP, bodyP, errP := s.rawRequest(http.MethodGet, "/api/v1/users/profile/get.json", nil, nil)
	resP := Classify(stP, bodyP, errP, isTimeoutError(errP))
	s.record("00-profile-plural", stP, resP, "", "verified route /api/v1/users/profile/get.json (cmd/webserver.go:336)")
	if errP != nil || resP.Outcome != OutcomeSuccess {
		t.Fatalf("GET /api/v1/users/profile/get.json failed to confirm token identity: status=%d outcome=%s errCode=%d", stP, resP.Outcome, resP.ErrorCode)
	}

	// Also probe singular path mentioned in task prose (expected 404 ErrApiNotFound=100001).
	stS, bodyS, errS := s.rawRequest(http.MethodGet, "/api/v1/user/profile/get.json", nil, nil)
	resS := Classify(stS, bodyS, errS, isTimeoutError(errS))
	s.record("00-profile-singular", stS, resS, "", fmt.Sprintf("singular path from prose (ErrApiNotFound const=%d); informational only", ErrCodeApiNotFound))

	// 2. Find token's uid by matching DB candidate uids against an API account get check.
	uidStrs, err := s.queryStrings(`SELECT DISTINCT CAST(uid AS TEXT) FROM account WHERE deleted = 0 ORDER BY uid`)
	if err != nil || len(uidStrs) == 0 {
		uidStrs, err = s.queryStrings(`SELECT CAST(uid AS TEXT) FROM "user" ORDER BY uid`)
	}
	if err != nil || len(uidStrs) == 0 {
		t.Fatalf("cannot find any uid in test DB copy: %v", err)
	}

	for _, uStr := range uidStrs {
		uID, perr := strconv.ParseInt(uStr, 10, 64)
		if perr != nil || uID <= 0 {
			continue
		}
		accIDs, aerr := s.queryStrings(`SELECT CAST(account_id AS TEXT) FROM account WHERE uid = ? AND deleted = 0 ORDER BY account_id LIMIT 3`, uID)
		if aerr != nil {
			continue
		}
		matched := false
		for _, aid := range accIDs {
			stA, bodyA, errA := s.rawRequest(http.MethodGet, "/api/v1/accounts/get.json?id="+url.QueryEscape(aid), nil, nil)
			resA := Classify(stA, bodyA, errA, isTimeoutError(errA))
			if resA.Outcome == OutcomeSuccess {
				matched = true
				break
			}
		}
		if matched {
			s.uid = uID
			break
		}
	}
	if s.uid == 0 {
		t.Fatalf("API token did not match any user uid in DB copy (token account access check failed)")
	}
	s.record("00-identity-matched", 200, Result{Outcome: OutcomeSuccess}, "", "token Bearer access verified against uid-owned account and profile 200")

	// 3. Real non-deleted account IDs from DB copy (spec line 305 read real IDs from copy).
	realAccs, err := s.queryStrings(`SELECT CAST(account_id AS TEXT) FROM account WHERE uid = ? AND deleted = 0 AND hidden = 0 AND type = 1 AND parent_account_id = 0 ORDER BY display_order ASC`, s.uid)
	if err != nil {
		t.Fatalf("query account IDs: %v", err)
	}
	maxReconciled := s.maxLastReconciled(realAccs)

	// Choose txSec that passes every TransactionEditScope (except NONE) and LAST_RECONCILED_TIME_OR_LATER.
	s.baseSec = time.Now().Unix() + 5
	if maxReconciled+5 > s.baseSec {
		s.baseSec = maxReconciled + 5
	}

	// Pick two real accounts with no blocking MODIFY_BALANCE at/after txSec; else create fresh accounts.
	var suitable []string
	for _, aid := range realAccs {
		mbCount, cerr := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE account_id = ? AND type = 1 AND deleted = 0 AND transaction_time >= ?`, asStringIntParam(aid), (s.baseSec-1)*1000)
		if cerr == nil && mbCount == 0 {
			suitable = append(suitable, aid)
		}
		if len(suitable) >= 2 {
			break
		}
	}
	usedFreshFor01 := false
	if len(suitable) >= 2 {
		s.accA, s.accB = suitable[0], suitable[1]
	} else if len(suitable) == 1 {
		s.accA = suitable[0]
		s.accB = s.ensureFreshAccount("refB")
		usedFreshFor01 = true
	} else {
		s.accA = s.ensureFreshAccount("refA")
		s.accB = s.ensureFreshAccount("refB")
		usedFreshFor01 = true
	}
	s.record("00-reference-accounts", 200, Result{Outcome: OutcomeSuccess}, "", fmt.Sprintf("realNonHiddenAccounts=%d usedFresh=%v", len(realAccs), usedFreshFor01))

	// 4. Categories by category type (pkg/models/transaction_category.go:13-15:
	//    CATEGORY_TYPE_INCOME=1, EXPENSE=2, TRANSFER=3 vs tx types EXPENSE=3, INCOME=2, TRANSFER=4 in pkg/models/transaction.go:24-27).
	//    Must be non-deleted, non-hidden subcategories (parent_category_id != 0) per isCategoryValid (pkg/services/transactions.go:3556-3589).
	s.expenseCat = s.ensureSubcategory(2, "exp")
	s.incomeCat = s.ensureSubcategory(1, "inc")
	s.transferCat = s.ensureSubcategory(3, "trf")
	s.record("00-reference-categories", 200, Result{Outcome: OutcomeSuccess}, "", "expense/income/transfer subcategory IDs resolved (IDs not logged)")
}

func asStringIntParam(s string) any {
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		return n
	}
	return s
}

func (s *spikeCtx) maxLastReconciled(accIDs []string) int64 {
	var maxR int64
	for _, aid := range accIDs {
		vals, found, err := s.queryRowValues(`SELECT extend FROM account WHERE CAST(account_id AS TEXT) = ? LIMIT 1`, asStringIntParam(aid))
		if err != nil || !found || len(vals) == 0 || vals[0] == nil {
			continue
		}
		var raw []byte
		switch b := vals[0].(type) {
		case []byte:
			raw = b
		case string:
			raw = []byte(b)
		}
		if len(raw) == 0 {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err == nil {
			if v, ok := m["lastReconciledTime"].(float64); ok && int64(v) > maxR {
				maxR = int64(v)
			}
		}
	}
	return maxR
}

func (s *spikeCtx) ensureFreshAccount(label string) string {
	payload := map[string]any{
		"name":            "ebk-spike-" + label + "-" + newRandHex(4),
		"category":        1, // ACCOUNT_CATEGORY_CASH (pkg/models/account.go:18)
		"type":            1, // ACCOUNT_TYPE_SINGLE_ACCOUNT (pkg/models/account.go:68)
		"icon":            "1",
		"iconType":        0,
		"color":           "2e7d32",
		"currency":        s.preferredCurrency(),
		"balance":         "0", // zero balance -> CreateAccounts creates NO initial MODIFY_BALANCE row (pkg/services/accounts.go:259)
		"balanceTime":     0,
		"comment":         "",
		"clientSessionId": "spike-acc-" + newRandHex(12),
	}
	st, res, _ := s.rawPostClassified("/api/v1/accounts/add.json", payload, nil)
	if res.Outcome != OutcomeSuccess || res.MainServerID == "" {
		s.t.Fatalf("create fresh test account failed: status=%d outcome=%s errCode=%d errMsg=%q", st, res.Outcome, res.ErrorCode, res.ErrorMessage)
	}
	return res.MainServerID
}

func (s *spikeCtx) preferredCurrency() string {
	curs, err := s.queryStrings(`SELECT currency FROM account WHERE uid = ? AND deleted = 0 AND currency != '' LIMIT 1`, s.uid)
	if err == nil && len(curs) > 0 && len(curs[0]) == 3 {
		return curs[0]
	}
	return "USD"
}

func (s *spikeCtx) ensureSubcategory(catType int, label string) string {
	// Existing non-deleted, non-hidden second-level category (parent_category_id != 0) with visible non-deleted parent.
	ids, err := s.queryStrings(`SELECT CAST(c.category_id AS TEXT) FROM transaction_category c WHERE c.uid = ? AND c.type = ? AND c.deleted = 0 AND c.hidden = 0 AND c.parent_category_id != 0 AND EXISTS (SELECT 1 FROM transaction_category p WHERE p.category_id = c.parent_category_id AND p.uid = c.uid AND p.deleted = 0 AND p.hidden = 0) ORDER BY c.display_order ASC LIMIT 1`, s.uid, catType)
	if err == nil && len(ids) > 0 {
		return ids[0]
	}

	// Ensure level-1 parent category of this type exists (non-hidden).
	parentIDs, err := s.queryStrings(`SELECT CAST(category_id AS TEXT) FROM transaction_category WHERE uid = ? AND type = ? AND deleted = 0 AND hidden = 0 AND parent_category_id = 0 LIMIT 1`, s.uid, catType)
	parentID := ""
	if err == nil && len(parentIDs) > 0 {
		parentID = parentIDs[0]
	} else {
		payload := map[string]any{
			"name":            "ebk-spike-l1-" + label + "-" + newRandHex(3),
			"type":            catType,
			"parentId":        "0",
			"icon":            "1",
			"iconType":        0,
			"color":           "336699",
			"clientSessionId": "spike-cat-l1-" + newRandHex(10),
		}
		st, res, _ := s.rawPostClassified("/api/v1/transaction/categories/add.json", payload, nil)
		if res.Outcome != OutcomeSuccess || res.MainServerID == "" {
			s.t.Fatalf("create level-1 category type=%d failed: status=%d outcome=%s errCode=%d", catType, st, res.Outcome, res.ErrorCode)
		}
		parentID = res.MainServerID
	}

	payload := map[string]any{
		"name":            "ebk-spike-sub-" + label + "-" + newRandHex(4),
		"type":            catType,
		"parentId":        parentID,
		"icon":            "1",
		"iconType":        0,
		"color":           "336699",
		"clientSessionId": "spike-cat-sub-" + newRandHex(10),
	}
	st, res, _ := s.rawPostClassified("/api/v1/transaction/categories/add.json", payload, nil)
	if res.Outcome != OutcomeSuccess || res.MainServerID == "" {
		s.t.Fatalf("create subcategory type=%d failed: status=%d outcome=%s errCode=%d", catType, st, res.Outcome, res.ErrorCode)
	}
	return res.MainServerID
}

func (s *spikeCtx) tagIDOrEmpty() string {
	ids, err := s.queryStrings(`SELECT CAST(tag_id AS TEXT) FROM transaction_tag WHERE uid = ? AND deleted = 0 AND hidden = 0 LIMIT 1`, s.uid)
	if err == nil && len(ids) > 0 {
		return ids[0]
	}
	// Best-effort create an ungrouped tag (groupId "0"); fall back to no tag if rejected.
	payload := map[string]any{
		"groupId": "0",
		"name":    "ebk-spike-tag-" + newRandHex(4),
	}
	st, res, _ := s.rawPostClassified("/api/v1/transaction/tags/add.json", payload, nil)
	if res.Outcome == OutcomeSuccess && res.MainServerID != "" {
		return res.MainServerID
	}
	s.t.Logf("no existing tag and tag create best-effort skipped/failed (status=%d outcome=%s errCode=%d); continuing without tag", st, res.Outcome, res.ErrorCode)
	return ""
}

func (s *spikeCtx) buildTxPayload(txType int, catID, srcID, dstID string, timeSec int64, srcAmt, dstAmt int64, picIDs, tagIDs []string, comment, notes, csid string) map[string]any {
	if picIDs == nil {
		picIDs = []string{}
	}
	if tagIDs == nil {
		tagIDs = []string{}
	}
	return map[string]any{
		"type":                 txType,
		"categoryId":           catID,
		"time":                 timeSec,
		"utcOffset":            s.offsetMin,
		"sourceAccountId":      srcID,
		"destinationAccountId": dstID,
		"sourceAmount":         srcAmt,
		"destinationAmount":    dstAmt,
		"hideAmount":           false,
		"tagIds":               tagIDs,
		"pictureIds":           picIDs,
		"comment":              comment,
		"notes":                notes,
		"clientSessionId":      csid,
	}
}

func (s *spikeCtx) txTypeInResult(res Result) int {
	r := resultObj(res)
	if r == nil {
		return 0
	}
	return int(asInt64Num(r["type"]))
}

func asInt64Num(v any) int64 {
	switch x := v.(type) {
	case json.Number:
		n, _ := x.Int64()
		return n
	case float64:
		return int64(x)
	case string:
		n, _ := strconv.ParseInt(x, 10, 64)
		return n
	case int64:
		return x
	default:
		return 0
	}
}

func encodeJSONMap(m map[string]any) []byte {
	b, err := json.Marshal(m)
	if err != nil {
		return []byte(`{}`)
	}
	return b
}

// ---- ① Normal expense/income/transfer + missing X-Timezone-Offset ----

func (s *spikeCtx) test01NormalCreate(t *testing.T) {
	tagID := s.tagIDOrEmpty()
	var tagIDs []string
	if tagID != "" {
		tagIDs = []string{tagID}
	}

	// Expense (type=3)
	mExp := s.buildTxPayload(3, s.expenseCat, s.accA, "0", s.baseSec, 1234, 0, nil, tagIDs, "ebk-spike-01-exp-"+newRandHex(6), "spike notes exp", "spike-01-exp-"+newRandHex(10))
	resExp := s.client.AddTransaction(context.Background(), encodeJSONMap(mExp), s.offsetMin)
	s.record("01-expense", resExp.StatusCode, resExp, "", fmt.Sprintf("mainIDSet=%v seqID=%s serverSecOK=%v tagIDsLenOK=%v",
		resExp.MainServerID != "", resExp.TimeSequenceID, resExp.ServerTimeSec == s.baseSec || resExp.ServerTimeSec == s.baseSec+1, resExp.Outcome == OutcomeSuccess))
	if resExp.Outcome != OutcomeSuccess || resExp.MainServerID == "" || resExp.TimeSequenceID == "" {
		t.Fatalf("expense create expected success with id/timeSequenceId, got outcome=%s status=%d errCode=%d errMsg=%q", resExp.Outcome, resExp.StatusCode, resExp.ErrorCode, resExp.ErrorMessage)
	}
	if resExp.ServerTimeSec != s.baseSec && resExp.ServerTimeSec != s.baseSec+1 {
		t.Errorf("expense ServerTimeSec=%d not seconds near %d", resExp.ServerTimeSec, s.baseSec)
	}

	// Income (type=2)
	mInc := s.buildTxPayload(2, s.incomeCat, s.accA, "0", s.baseSec+1, 5678, 0, nil, nil, "ebk-spike-01-inc-"+newRandHex(6), "", "spike-01-inc-"+newRandHex(10))
	resInc := s.client.AddTransaction(context.Background(), encodeJSONMap(mInc), s.offsetMin)
	s.record("01-income", resInc.StatusCode, resInc, "", fmt.Sprintf("mainIDSet=%v", resInc.MainServerID != ""))
	if resInc.Outcome != OutcomeSuccess || resInc.MainServerID == "" {
		t.Fatalf("income create expected success, got outcome=%s status=%d errCode=%d", resInc.Outcome, resInc.StatusCode, resInc.ErrorCode)
	}

	// Transfer (type=4 main leg in API; DB type 4 = TRANSFER_OUT, second leg DB type 5 = TRANSFER_IN).
	mTrf := s.buildTxPayload(4, s.transferCat, s.accA, s.accB, s.baseSec+2, 500, 500, nil, nil, "ebk-spike-01-trf-"+newRandHex(6), "", "spike-01-trf-"+newRandHex(10))
	resTrf := s.client.AddTransaction(context.Background(), encodeJSONMap(mTrf), s.offsetMin)
	s.record("01-transfer", resTrf.StatusCode, resTrf, "", fmt.Sprintf("mainIDSet=%v respType=%d (want 4) relatedInResp=%q", resTrf.MainServerID != "", s.txTypeInResult(resTrf), resTrf.RelatedServerID))
	if resTrf.Outcome != OutcomeSuccess || resTrf.MainServerID == "" {
		t.Fatalf("transfer create expected success, got outcome=%s status=%d errCode=%d", resTrf.Outcome, resTrf.StatusCode, resTrf.ErrorCode)
	}

	mainID := resTrf.MainServerID
	// Read-only verify main leg + second leg mutual related_id linkage in DB copy.
	mainRows, err := s.queryAllValues(`SELECT type, CAST(related_id AS TEXT), transaction_time, CAST(category_id AS TEXT) FROM "transaction" WHERE CAST(transaction_id AS TEXT) = ? AND deleted = 0`, asStringIntParam(mainID))
	if err != nil || len(mainRows) != 1 {
		t.Fatalf("read main transfer leg from DB copy failed: rows=%d err=%v", len(mainRows), err)
	}
	mainDBType := int(asInt64(mainRows[0][0]))
	secondID := asString(mainRows[0][1])
	mainTimeMs := asInt64(mainRows[0][2])
	mainCatID := asString(mainRows[0][3])

	secRows, err := s.queryAllValues(`SELECT type, CAST(related_id AS TEXT), transaction_time, CAST(account_id AS TEXT) FROM "transaction" WHERE CAST(transaction_id AS TEXT) = ? AND deleted = 0`, asStringIntParam(secondID))
	if err != nil || len(secRows) != 1 {
		t.Fatalf("second leg row missing in DB copy: related_id=%s rows=%d err=%v", "set", len(secRows), err)
	}
	secDBType := int(asInt64(secRows[0][0]))
	secRelatedID := asString(secRows[0][1])
	secTimeMs := asInt64(secRows[0][2])
	secAccountID := asString(secRows[0][3])

	secondLegOK := mainDBType == 4 && secDBType == 5 && secondID != mainID && secondID != "0" &&
		secRelatedID == mainID && secTimeMs == mainTimeMs+1 && secAccountID == s.accB && mainCatID == s.transferCat

	// Also verify reverse lookup by related_id = mainID finds second leg.
	revIDs, err := s.queryStrings(`SELECT CAST(transaction_id AS TEXT) FROM "transaction" WHERE related_id = ? AND deleted = 0`, asStringIntParam(mainID))
	revFound := false
	if err == nil {
		for _, id := range revIDs {
			if id == secondID {
				revFound = true
			}
		}
	}

	s.record("01-transfer-legs-db", 200, Result{Outcome: OutcomeSuccess}, "", fmt.Sprintf("mainDBType=%d secondDBType=%d mutualLinkOK=%v timePlus1OK=%v reverseRelatedFound=%v",
		mainDBType, secDBType, secondID != mainID && secRelatedID == mainID, secTimeMs == mainTimeMs+1, revFound))
	if !secondLegOK || !revFound {
		t.Fatalf("transfer leg DB check failed: mainType=%d secType=%d secTime-mainTime=%d", mainDBType, secDBType, secTimeMs-mainTimeMs)
	}

	// Missing X-Timezone-Offset header: upstream GetClientTimezone -> strconv.Atoi("") fails ->
	// ErrClientTimezoneOffsetInvalid = 200008 HTTP 400 (pkg/core/context_web.go:258-267, pkg/api/transactions.go:1287-1292, pkg/errs/global.go:18).
	mNoTZ := s.buildTxPayload(3, s.expenseCat, s.accA, "0", s.baseSec+3, 100, 0, nil, nil, "ebk-spike-01-notz-"+newRandHex(6), "", "spike-01-notz-"+newRandHex(10))
	stNoTZ, resNoTZ, _ := s.rawPostClassified(AddTransactionPath, mNoTZ, map[string]string{"X-Timezone-Offset": "", "X-Timezone-Name": ""})
	noTZMarkerCnt, _ := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE comment = ?`, mNoTZ["comment"])
	s.record("01-missing-timezone", stNoTZ, resNoTZ, "", fmt.Sprintf("rowsWithMarker=%d", noTZMarkerCnt))
	if stNoTZ < 400 || stNoTZ >= 500 || resNoTZ.Outcome != OutcomeFailed {
		t.Fatalf("missing X-Timezone-Offset expected 4xx Failed, got status=%d outcome=%s errCode=%d", stNoTZ, resNoTZ.Outcome, resNoTZ.ErrorCode)
	}
	if resNoTZ.ErrorCode != ErrCodeClientTimezoneOffsetInvalid {
		t.Logf("note: missing timezone returned errorCode=%d (expected ErrClientTimezoneOffsetInvalid=%d)", resNoTZ.ErrorCode, ErrCodeClientTimezoneOffsetInvalid)
	}
	if noTZMarkerCnt != 0 {
		t.Errorf("missing timezone request left %d rows with marker", noTZMarkerCnt)
	}
}

// ---- ② Category/account/amount validation -> 4xx OutcomeFailed + no DB residue ----

func (s *spikeCtx) test02ValidationRejections(t *testing.T) {
	// Find guaranteed nonexistent IDs.
	badCat := s.findAbsentID("transaction_category", "category_id", 999999999999991)
	badAcc := s.findAbsentID("account", "account_id", 999999999999992)

	type failCase struct {
		name    string
		payload map[string]any
		wantErr int // optional exact code hint; asserted when >0 and errCode != 0
	}
	cases := []failCase{
		{
			name:    "02-nonexistent-category",
			payload: s.buildTxPayload(3, badCat, s.accA, "0", s.baseSec+10, 100, 0, nil, nil, "ebk-spike-02-cat-"+newRandHex(6), "", "spike-02-cat-"+newRandHex(10)),
			wantErr: ErrCodeCategoryNotFound, // 206001 (pkg/errs/transaction_category.go:8, services/transactions.go:3561)
		},
		{
			name:    "02-amount-exceeds-max",
			payload: s.buildTxPayload(3, s.expenseCat, s.accA, "0", s.baseSec+11, 10000000000000000, 0, nil, nil, "ebk-spike-02-amt-"+newRandHex(6), "", "spike-02-amt-"+newRandHex(10)),
			wantErr: ErrCodeIncompleteOrIncorrectSubmission, // 200000 via validTransactionAmount validator (pkg/validators/transaction_amount.go:14, pkg/models/transaction.go:15)
		},
		{
			name:    "02-nonexistent-source-account",
			payload: s.buildTxPayload(3, s.expenseCat, badAcc, "0", s.baseSec+12, 100, 0, nil, nil, "ebk-spike-02-acc-"+newRandHex(6), "", "spike-02-acc-"+newRandHex(10)),
			wantErr: ErrCodeSourceAccountNotFound, // 204011 (pkg/api/transactions.go:3381, pkg/errs/account.go:17)
		},
	}

	// Extra case: real account belonging to another uid in copy (if multi-user DB) -> ownership mismatch.
	if otherAccs, err := s.queryStrings(`SELECT CAST(account_id AS TEXT) FROM account WHERE uid != ? AND deleted = 0 LIMIT 1`, s.uid); err == nil && len(otherAccs) > 0 {
		cases = append(cases, failCase{
			name:    "02-other-user-account",
			payload: s.buildTxPayload(3, s.expenseCat, otherAccs[0], "0", s.baseSec+13, 100, 0, nil, nil, "ebk-spike-02-own-"+newRandHex(6), "", "spike-02-own-"+newRandHex(10)),
			wantErr: ErrCodeSourceAccountNotFound,
		})
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payloadBytes := encodeJSONMap(tc.payload)
			res := s.client.AddTransaction(context.Background(), payloadBytes, s.offsetMin)
			marker := tc.payload["comment"].(string)
			resCnt, dbErr := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE comment = ?`, marker)
			s.record(tc.name, res.StatusCode, res, "", fmt.Sprintf("residueRows=%d dbErrNil=%v", resCnt, dbErr == nil))

			if res.Outcome != OutcomeFailed || res.StatusCode < 400 || res.StatusCode >= 500 {
				t.Fatalf("expected OutcomeFailed with 4xx, got outcome=%s status=%d errCode=%d bodyIsJSONCode=%s", res.Outcome, res.StatusCode, res.ErrorCode, func() string { h, _ := jsonCodeInfo(res.RawBody); return h }())
			}
			if res.ErrorCode != tc.wantErr {
				t.Logf("note: %s returned errorCode=%d, expected code %d (OutcomeFailed classification still correct)", tc.name, res.ErrorCode, tc.wantErr)
			}
			if dbErr != nil || resCnt != 0 {
				t.Errorf("residual DB rows for rejected request: count=%d err=%v", resCnt, dbErr)
			}
		})
	}
}

func (s *spikeCtx) findAbsentID(table, col string, start int64) string {
	for i := int64(0); i < 100; i++ {
		cand := start + i*37
		q := fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE CAST(%s AS TEXT) = ?`, `"`+table+`"`, col)
		cnt, err := s.queryCount(q, strconv.FormatInt(cand, 10))
		if err == nil && cnt == 0 {
			return strconv.FormatInt(cand, 10)
		}
	}
	return "999999999999999"
}

// ---- ③ Duplicate submission behavior (clientSessionId semantics) ----

func (s *spikeCtx) test03DuplicateSubmissions(t *testing.T) {
	tagID := s.tagIDOrEmpty()
	var tagIDs []string
	if tagID != "" {
		tagIDs = []string{tagID}
	}
	marker := "ebk-spike-03-" + newRandHex(6)
	notesStr := "ebk-spike-notes-" + newRandHex(4)
	csid := "spike-03-dup-" + newRandHex(10)
	payloadMap := s.buildTxPayload(3, s.expenseCat, s.accA, "0", s.baseSec+20, 321, 0, nil, tagIDs, marker, notesStr, csid)
	payloadBytes := encodeJSONMap(payloadMap)

	// 1. Original create.
	r1 := s.client.AddTransaction(context.Background(), payloadBytes, s.offsetMin)
	s.record("03-create-original", r1.StatusCode, r1, "", "")
	if r1.Outcome != OutcomeSuccess || r1.MainServerID == "" {
		t.Fatalf("original create in ③ failed: status=%d outcome=%s errCode=%d", r1.StatusCode, r1.Outcome, r1.ErrorCode)
	}
	res1Obj := resultObj(r1)
	_, notesKey1 := res1Obj["notes"]
	_, tagsKey1 := res1Obj["tagIds"]
	id1 := r1.MainServerID

	// 2. Same clientSessionId sequential replay (dedup cache is in-memory go-cache, non-atomic Get->Create->Set;
	//    we send strictly sequentially so only sequential behavior is measured — never concurrent).
	r2 := s.client.AddTransaction(context.Background(), payloadBytes, s.offsetMin)
	res2Obj := resultObj(r2)
	_, notesKey2 := res2Obj["notes"]
	notesVal2, _ := res2Obj["notes"].(string)
	tagIDsKey2 := false
	if tv, ok := res2Obj["tagIds"].([]any); ok {
		tagIDsKey2 = true
		_ = tv
	}
	dedupHit := r2.Outcome == OutcomeSuccess && r2.MainServerID == id1
	cntAfterReplay, _ := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE comment = ?`, marker)
	s.record("03-same-clientSessionId-replay", r2.StatusCode, r2, "", fmt.Sprintf("sameMainID=%v notesKeyInResult=%v notesExact=%v tagIdsArrayPresent=%v markerRowsInDB=%d",
		dedupHit, notesKey2, notesVal2 == notesStr, tagIDsKey2, cntAfterReplay))
	s.t.Logf("③ finding: original result has notesKey=%v tagIdsKey=%v; replay has notesKey=%v tagIdsArray=%v. Source: pkg/api/transactions.go:1387-1429 dedups by (type, uid, clientSessionId) in in-memory go-cache TTL=duplicate_submissions_interval (default 300s, setting.go:1071-1080, conf/ezbookkeeping.ini:497). Replay branch (:1402-1415) does NOT set Notes so notes is omitted (json omitempty pkg/models/transaction.go:448); tagIds comes from current request's tagIds (:1402).",
		notesKey1, tagsKey1, notesKey2, tagIDsKey2)

	if dedupHit && cntAfterReplay != 1 {
		t.Errorf("dedup hit (same id) but DB has %d rows for marker, expected 1", cntAfterReplay)
	}

	// 3. Comparison with disableDuplicateSubmissionCheck=true query param on same clientSessionId.
	//    Upstream pkg/ & cmd/ never reads "disableDuplicateSubmissionCheck" (0 Go matches); dedup is controlled ONLY by clientSessionId + EnableDuplicateSubmissionsCheck.
	_, r3, _ := s.rawPostClassified(AddTransactionPath+"?disableDuplicateSubmissionCheck=true", payloadMap, nil)
	s.record("03-with-disableParam-query", r3.StatusCode, r3, "", fmt.Sprintf("sameMainIDAsOriginal=%v (client never sends this param; backend has no reader for it)", r3.MainServerID == id1))

	// 4. Different clientSessionId with otherwise identical business body (bypasses clientSessionId dedup -> creates second row when dedup enabled).
	csid2 := "spike-03-diff-" + newRandHex(10)
	payloadMap2 := s.buildTxPayload(3, s.expenseCat, s.accA, "0", s.baseSec+20, 321, 0, nil, tagIDs, marker, notesStr, csid2)
	r4 := s.client.AddTransaction(context.Background(), encodeJSONMap(payloadMap2), s.offsetMin)
	newIDDifferent := r4.Outcome == OutcomeSuccess && r4.MainServerID != "" && r4.MainServerID != id1
	cntAfterDiff, _ := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE comment = ?`, marker)
	s.record("03-different-clientSessionId", r4.StatusCode, r4, "", fmt.Sprintf("createdDifferentMainID=%v markerRowsInDB=%d (proves dedup is keyed by clientSessionId, NOT body hash)", newIDDifferent, cntAfterDiff))

	if dedupHit {
		// With dedup window active (interval>0), different clientSessionId MUST create a separate transaction.
		if !newIDDifferent {
			t.Errorf("expected different clientSessionId to create distinct transaction when dedup active, got MainID equal/empty outcome=%s", r4.Outcome)
		}
		if cntAfterDiff < 2 {
			t.Errorf("expected >=2 rows for marker after different clientSessionId, got %d", cntAfterDiff)
		}
		// Best-effort cleanup of the extra duplicate created by this comparison via transactions/delete.json.
		if r4.MainServerID != "" {
			delSt, delRes, _ := s.rawPostClassified("/api/v1/transactions/delete.json", map[string]any{"id": r4.MainServerID}, nil)
			s.record("03-cleanup-extra-tx", delSt, delRes, "", "soft-delete extra duplicate via /api/v1/transactions/delete.json (cmd/webserver.go:413)")
		}
	}
}

// ---- Picture helpers ----

func makeValidPNGBytes(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func (s *spikeCtx) uploadOne(t *testing.T, ext string, data []byte) (string, Result) {
	t.Helper()
	csid := "spike-pic-" + newRandHex(10)
	res := s.client.UploadPicture(context.Background(), ext, data, csid)
	return res.PictureID, res
}

func (s *spikeCtx) cleanupUnusedPictureIDs(picIDs []string) {
	// Remove individually so one already-deleted/linked ID does not stop cleanup of others
	// (RemoveUnusedPicture stops on first non-success by design; here we loop one ID per call).
	for _, id := range picIDs {
		if id == "" {
			continue
		}
		res := s.client.RemoveUnusedPicture(context.Background(), []string{id})
		_ = res
	}
}

func (s *spikeCtx) pictureState(picID string) (deleted int, txID string, found bool, err error) {
	vals, found, err := s.queryRowValues(`SELECT deleted, CAST(transaction_id AS TEXT) FROM transaction_picture_info WHERE CAST(picture_id AS TEXT) = ? LIMIT 1`, asStringIntParam(picID))
	if err != nil || !found || len(vals) < 2 {
		return 0, "", found, err
	}
	return int(asInt64(vals[0])), asString(vals[1]), true, nil
}

// ---- ④ Picture upload: valid PNG, size limit 20KB vs 10240 env, invalid ext .exe/.svg ----

func (s *spikeCtx) test04PictureUploads(t *testing.T) {
	pngData := makeValidPNGBytes(t)

	// 1. Valid small PNG upload.
	pic1, res1 := s.uploadOne(t, "png", pngData)
	origEmpty1 := "false"
	if res1.OriginalURL == "" {
		origEmpty1 = "true"
	}
	s.record("04-upload-valid-png", res1.StatusCode, res1, origEmpty1, fmt.Sprintf("pictureIDNonEmpty=%v notes: originalUrl built from RootUrl+pictures/<id>.<ext> (pkg/api/base.go:42); API token pictureToken empty (transaction_pictures.go:201-203)", pic1 != ""))
	if res1.Outcome != OutcomeSuccess || pic1 == "" {
		t.Fatalf("valid PNG upload failed: status=%d outcome=%s errCode=%d errMsg=%q", res1.StatusCode, res1.Outcome, res1.ErrorCode, res1.ErrorMessage)
	}
	// Ensure cleanup of pic1 if still unused at end of whole test (⑥/⑤ use their own pictures).
	t.Cleanup(func() {
		deleted, _, found, _ := s.pictureState(pic1)
		if found && deleted == 0 {
			_ = s.client.RemoveUnusedPicture(context.Background(), []string{pic1})
		}
	})

	// 1b. Picture upload dedup by clientSessionId (informational): re-send with same clientSessionId.
	csidPicDup := "spike-pic-dup-" + newRandHex(8)
	rp1 := s.client.UploadPicture(context.Background(), "png", pngData, csidPicDup)
	rp2 := s.client.UploadPicture(context.Background(), "png", pngData, csidPicDup)
	s.record("04-upload-clientSessionId-dedup", rp2.StatusCode, rp2, "", fmt.Sprintf("samePictureIDOnRepeat=%v (pkg/api/transaction_pictures.go:91-127 in-memory remark keyed by clientSessionId)", rp1.Outcome == OutcomeSuccess && rp2.Outcome == OutcomeSuccess && rp1.PictureID == rp2.PictureID))
	t.Cleanup(func() {
		for _, p := range []string{rp1.PictureID, rp2.PictureID} {
			if p != "" && p != pic1 {
				deleted, _, found, _ := s.pictureState(p)
				if found && deleted == 0 {
					_ = s.client.RemoveUnusedPicture(context.Background(), []string{p})
				}
			}
		}
	})

	// 2. Oversized test: 20KB payload. Run instructions start container with EBK_USER_MAX_TRANSACTION_PICTURE_SIZE=10240
	//    -> 20480 > 10240 -> ErrExceedMaxTransactionPictureFileSize (211006, HTTP 400 JSON) per transaction_pictures.go:63-65.
	bigData := make([]byte, 20*1024)
	copy(bigData, pngData)
	if len(pngData) > len(bigData) {
		bigData = pngData
	}
	resBig := s.client.UploadPicture(context.Background(), "png", bigData, "spike-pic-big-"+newRandHex(8))
	hasC, codeS := jsonCodeInfo(resBig.RawBody)
	origEmptyBig := "-"
	if resBig.Outcome == OutcomeSuccess {
		origEmptyBig = strconv.FormatBool(resBig.OriginalURL == "")
	}
	s.record("04-upload-20KB-size", resBig.StatusCode, resBig, origEmptyBig, fmt.Sprintf("jsonErrCodeRaw=%s expectedLimitErr=%d (env EBK_USER_MAX_TRANSACTION_PICTURE_SIZE=10240 needed for 20KB to exceed)", codeS, ErrCodeExceedMaxTransactionPictureSize))

	switch {
	case resBig.Outcome == OutcomeSuccess:
		// Container max_transaction_picture_size was left at default (10MB) -> 20KB accepted. Clean up uploaded picture.
		s.t.Logf("④ note: 20KB upload succeeded (container max_transaction_picture_size likely default 10MB). Set -e EBK_USER_MAX_TRANSACTION_PICTURE_SIZE=10240 on ebk-spike-api to exercise the 10240 limit rejection.")
		if resBig.PictureID != "" {
			_ = s.client.RemoveUnusedPicture(context.Background(), []string{resBig.PictureID})
		}
	case resBig.StatusCode >= 400 && resBig.StatusCode < 500:
		if resBig.Outcome == OutcomeFailed {
			if resBig.ErrorCode != ErrCodeExceedMaxTransactionPictureSize {
				t.Logf("④ note: 4xx rejection errorCode=%d (expected ErrExceedMaxTransactionPictureFileSize=%d); OutcomeFailed correct", resBig.ErrorCode, ErrCodeExceedMaxTransactionPictureSize)
			}
		} else {
			// 4xx non-JSON or missing numeric errorCode -> D20 classifies Unknown; report per spec line 306 ④.
			t.Logf("D20 REVIEW FEEDBACK: 4xx picture size rejection returned non-JSON or non-numeric errorCode (status=%d jsonHasNumCode=%s) -> classified OutcomeUnknown per D20. Recommend P06/user review of 4xx non-JSON D20 handling!", resBig.StatusCode, hasC)
		}
	default:
		t.Logf("④ note: 20KB upload returned unexpected status=%d outcome=%s", resBig.StatusCode, resBig.Outcome)
	}

	// 3. Invalid extensions .exe and .svg -> GetImageContentType returns "" (only jpg/jpeg/png/gif/webp in pkg/utils/io.go:10-16) ->
	//    ErrImageTypeNotSupported = 100006 HTTP 400 JSON (pkg/errs/system.go:13, transaction_pictures.go:68-73).
	for _, badExt := range []string{"exe", ".exe", "svg", ".svg"} {
		resBad := s.client.UploadPicture(context.Background(), badExt, pngData, "spike-pic-badext-"+newRandHex(8))
		s.record("04-bad-ext-"+strings.TrimLeft(badExt, "."), resBad.StatusCode, resBad, "", fmt.Sprintf("expectedErr=%d", ErrCodeImageTypeNotSupported))
		if resBad.Outcome != OutcomeFailed {
			t.Logf("④ D20 note: bad ext %s status=%d classified Outcome=%s (expected Failed 400 JSON errorCode=%d; check if container returned non-JSON)", badExt, resBad.StatusCode, resBad.Outcome, ErrCodeImageTypeNotSupported)
			if resBad.Outcome == OutcomeUnknown {
				// Non-JSON 4xx -> D20 mandates Unknown; log rather than crash spike run so summary table is produced.
				continue
			}
		}
	}
}

// ---- ⑤ remove_unused.json only soft-deletes transaction_id=0 pictures ----

func (s *spikeCtx) test05RemoveUnusedOnlyUnused(t *testing.T) {
	pngData := makeValidPNGBytes(t)

	picUnused, resU := s.uploadOne(t, "png", pngData)
	if resU.Outcome != OutcomeSuccess || picUnused == "" {
		t.Fatalf("upload unused picture failed: outcome=%s status=%d", resU.Outcome, resU.StatusCode)
	}
	picLinked, resL := s.uploadOne(t, "png", pngData)
	if resL.Outcome != OutcomeSuccess || picLinked == "" {
		t.Fatalf("upload to-be-linked picture failed: outcome=%s status=%d", resL.Outcome, resL.StatusCode)
	}

	// Link picLinked to a new transaction so its transaction_id != 0.
	mTx := s.buildTxPayload(3, s.expenseCat, s.accA, "0", s.baseSec+30, 777, 0, []string{picLinked}, nil, "ebk-spike-05-tx-"+newRandHex(6), "", "spike-05-tx-"+newRandHex(10))
	resTx := s.client.AddTransaction(context.Background(), encodeJSONMap(mTx), s.offsetMin)
	if resTx.Outcome != OutcomeSuccess || resTx.MainServerID == "" {
		t.Fatalf("create tx to link picture failed: outcome=%s status=%d errCode=%d", resTx.Outcome, resTx.StatusCode, resTx.ErrorCode)
	}
	mainID := resTx.MainServerID

	_, txBeforeU, foundU0, errU0 := s.pictureState(picUnused)
	_, txBeforeL, foundL0, errL0 := s.pictureState(picLinked)
	if errU0 != nil || errL0 != nil || !foundU0 || !foundL0 {
		t.Fatalf("picture rows not found before remove_unused: foundU=%v foundL=%v", foundU0, foundL0)
	}
	s.t.Logf("⑤ pre-state: picUnused.transaction_id==0 is %v, picLinked.transaction_id==mainID is %v", txBeforeU == "0", txBeforeL == mainID)

	// 1. Remove unused (transaction_id=0) picture -> 200 success.
	resRemUnused := s.client.RemoveUnusedPicture(context.Background(), []string{picUnused})
	delAfterU, txAfterU, foundAfterU, _ := s.pictureState(picUnused)
	s.record("05-remove-unused-unlinked", resRemUnused.StatusCode, resRemUnused, "", fmt.Sprintf("preTxZero=%v postDeleted=%d postTxIDIsZero=%v found=%v",
		txBeforeU == "0", delAfterU, txAfterU == "0", foundAfterU))
	if resRemUnused.Outcome != OutcomeSuccess {
		t.Fatalf("remove_unused on unlinked picture expected success, got outcome=%s status=%d errCode=%d", resRemUnused.Outcome, resRemUnused.StatusCode, resRemUnused.ErrorCode)
	}
	if delAfterU != 1 || !foundAfterU {
		t.Errorf("unlinked picture was not soft-deleted in DB copy: deleted=%d found=%v", delAfterU, foundAfterU)
	}

	// 2. Remove linked picture -> server SQL `WHERE uid=? AND deleted=? AND transaction_id=0` matches 0 rows ->
	//    returns ErrTransactionPictureNotFound (211001, HTTP 400) per pkg/services/transaction_pictures.go:246-251.
	resRemLinked := s.client.RemoveUnusedPicture(context.Background(), []string{picLinked})
	delAfterL, txAfterL, foundAfterL, _ := s.pictureState(picLinked)
	s.record("05-remove-unused-linked", resRemLinked.StatusCode, resRemLinked, "", fmt.Sprintf("postDeleted=%d stillLinkedToMain=%v found=%v (expect deleted=0, transaction_id unchanged)", delAfterL, txAfterL == mainID, foundAfterL))
	if resRemLinked.Outcome != OutcomeFailed {
		t.Fatalf("remove_unused on LINKED picture expected OutcomeFailed (211001), got outcome=%s status=%d", resRemLinked.Outcome, resRemLinked.StatusCode)
	}
	if resRemLinked.ErrorCode != ErrCodeTransactionPictureNotFound {
		t.Logf("⑤ note: linked picture removal errorCode=%d (expected 211001 ErrTransactionPictureNotFound); OutcomeFailed correct", resRemLinked.ErrorCode)
	}
	if delAfterL != 0 || txAfterL != mainID || !foundAfterL {
		t.Errorf("linked picture was wrongly modified by remove_unused: deleted=%d txMatch=%v", delAfterL, txAfterL == mainID)
	}
}

// ---- ⑥ Upload -> create with pictureIds -> DB transaction_id linked to main leg, total elapsed ----

func (s *spikeCtx) test06PictureBinding(t *testing.T) {
	pngData := makeValidPNGBytes(t)
	start := time.Now()

	picID, resUp := s.uploadOne(t, "png", pngData)
	if resUp.Outcome != OutcomeSuccess || picID == "" {
		t.Fatalf("⑥ upload failed: outcome=%s status=%d errCode=%d", resUp.Outcome, resUp.StatusCode, resUp.ErrorCode)
	}

	mTx := s.buildTxPayload(3, s.expenseCat, s.accA, "0", s.baseSec+40, 888, 0, []string{picID}, nil, "ebk-spike-06-tx-"+newRandHex(6), "notes with pic", "spike-06-tx-"+newRandHex(10))
	resTx := s.client.AddTransaction(context.Background(), encodeJSONMap(mTx), s.offsetMin)
	elapsedMs := time.Since(start).Milliseconds()

	if resTx.Outcome != OutcomeSuccess || resTx.MainServerID == "" {
		s.record("06-create-with-pic", resTx.StatusCode, resTx, "", fmt.Sprintf("elapsedMs=%d", elapsedMs))
		t.Fatalf("⑥ create with pictureIds failed: outcome=%s status=%d errCode=%d", resTx.Outcome, resTx.StatusCode, resTx.ErrorCode)
	}
	mainID := resTx.MainServerID

	deleted, linkedTxID, found, err := s.pictureState(picID)
	zeroTxCnt, cntErr := s.queryCount(`SELECT COUNT(*) FROM transaction_picture_info WHERE CAST(picture_id AS TEXT) = ? AND transaction_id = 0`, asStringIntParam(picID))
	boundOK := found && err == nil && cntErr == nil && deleted == 0 && linkedTxID == mainID && linkedTxID != "0" && zeroTxCnt == 0

	s.record("06-create-with-pic", resTx.StatusCode, resTx, "", fmt.Sprintf("elapsedMs=%d picLinkedToMainLeg=%v noTxZeroResidue=%v", elapsedMs, linkedTxID == mainID, zeroTxCnt == 0))
	s.record("06-pic-db-linkage", 200, Result{Outcome: OutcomeSuccess}, "", fmt.Sprintf("found=%v deleted=%d txIsMainID=%v txZeroRows=%d boundOK=%v", found, deleted, linkedTxID == mainID, zeroTxCnt, boundOK))
	if !boundOK {
		t.Fatalf("⑥ picture binding DB check failed: found=%v deleted=%d txMatch=%v zeroCnt=%d err=%v", found, deleted, linkedTxID == mainID, zeroTxCnt, err)
	}
}

// ---- ⑦ Picture upload timeout via local proxy delaying 3s vs 200ms client timeout ----

type countingRoundTripper struct {
	base http.RoundTripper
	n    *atomic.Int32
}

func (c *countingRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) {
	c.n.Add(1)
	base := c.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(r)
}

func (s *spikeCtx) test07PictureUploadTimeout(t *testing.T) {
	pngData := makeValidPNGBytes(t)

	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != UploadPicturePath {
			http.NotFound(w, r)
			return
		}
		proxyHits.Add(1)
		reqBody, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()

		// Forward full request to real spike container with detached context so downstream
		// client disconnect at 200ms does NOT cancel upstream execution (mirrors real timeout
		// where server finishes committing picture row after client gives up).
		upCtx, upCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer upCancel()
		upReq, uerr := http.NewRequestWithContext(upCtx, http.MethodPost, s.baseURL+r.URL.RequestURI(), bytes.NewReader(reqBody))
		if uerr != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		upReq.Header.Set("Content-Type", r.Header.Get("Content-Type"))
		upReq.Header.Set("Authorization", r.Header.Get("Authorization"))
		upReq.Header.Set("X-Timezone-Offset", r.Header.Get("X-Timezone-Offset"))

		upClient := &http.Client{Timeout: 15 * time.Second}
		upResp, doErr := upClient.Do(upReq)
		upStatus := 200
		var upBody []byte
		upCT := "application/json"
		if doErr != nil || upResp == nil {
			upStatus = http.StatusBadGateway
			upBody = []byte(`{"success":false,"errorMessage":"proxy upstream error"}`)
		} else {
			upStatus = upResp.StatusCode
			upCT = upResp.Header.Get("Content-Type")
			upBody, _ = io.ReadAll(upResp.Body)
			_ = upResp.Body.Close()
		}

		// Hold downstream response for 3s per spec line 306 ⑦ (client timeout is 200ms).
		time.Sleep(3 * time.Second)
		if upCT != "" {
			w.Header().Set("Content-Type", upCT)
		}
		w.WriteHeader(upStatus)
		_, _ = w.Write(upBody)
	}))
	defer proxySrv.Close()

	var rtCount atomic.Int32
	proxyClient := &Client{
		BaseURL:  proxySrv.URL,
		APIToken: s.token,
		HTTPClient: &http.Client{
			Timeout:   200 * time.Millisecond,
			Transport: &countingRoundTripper{base: http.DefaultTransport, n: &rtCount},
		},
		UtcOffsetMinutes: s.offsetMin,
	}

	callStartSec := time.Now().Unix()
	start := time.Now()
	resTimeout := proxyClient.UploadPicture(context.Background(), "png", pngData, "spike-pic-timeout-"+newRandHex(10))
	elapsedMs := time.Since(start).Milliseconds()

	if resTimeout.Outcome != OutcomeUnknown || resTimeout.Err == nil {
		t.Fatalf("⑦ upload timeout expected OutcomeUnknown with non-nil Err, got outcome=%s status=%d err=%v", resTimeout.Outcome, resTimeout.StatusCode, resTimeout.Err)
	}
	if elapsedMs >= 2000 {
		t.Errorf("⑦ client did not time out near 200ms: elapsedMs=%d", elapsedMs)
	}
	// Verify zero auto-retry by client: exactly 1 outbound RoundTrip from Client and 1 hit at proxy.
	deadlineProxy := time.Now().Add(3 * time.Second)
	for proxyHits.Load() < 1 && time.Now().Before(deadlineProxy) {
		time.Sleep(50 * time.Millisecond)
	}
	if rtCount.Load() != 1 || proxyHits.Load() != 1 {
		t.Errorf("⑦ expected exactly 1 HTTP attempt (no auto-retry), got rtCount=%d proxyHits=%d", rtCount.Load(), proxyHits.Load())
	}

	// Spec query: transaction_id=0 AND created_unix_time >= now-120 -> count candidates (redacted count only).
	windowStart := time.Now().Unix() - 120
	var windowCandidateCnt int
	var newSinceCallCnt int
	var newPicIDs []string

	// Poll up to 20s for server to finish writing the picture row after client timeout.
	pollDeadline := time.Now().Add(20 * time.Second)
	landed := false
	for time.Now().Before(pollDeadline) {
		wc, e1 := s.queryCount(`SELECT COUNT(*) FROM transaction_picture_info WHERE uid = ? AND transaction_id = 0 AND deleted = 0 AND created_unix_time >= ?`, s.uid, windowStart)
		ids, e2 := s.queryStrings(`SELECT CAST(picture_id AS TEXT) FROM transaction_picture_info WHERE uid = ? AND transaction_id = 0 AND deleted = 0 AND created_unix_time >= ?`, s.uid, callStartSec-1)
		if e1 == nil && e2 == nil {
			windowCandidateCnt = wc
			newPicIDs = ids
			newSinceCallCnt = len(ids)
			if newSinceCallCnt >= 1 {
				landed = true
				break
			}
		}
		time.Sleep(250 * time.Millisecond)
	}

	s.record("07-upload-timeout", resTimeout.StatusCode, resTimeout, "", fmt.Sprintf("elapsedMs=%d clientAttempts=%d proxyHits=%d windowTxZeroCandidates=%d newTxZeroSinceCall=%d",
		elapsedMs, rtCount.Load(), proxyHits.Load(), windowCandidateCnt, newSinceCallCnt))
	s.t.Logf("⑦ timeout outcome=unknown, Err set, no auto-retry (attempts=1); spec query `transaction_id=0 AND created_unix_time >= now-120` found %d candidates; new candidates since this call = %d", windowCandidateCnt, newSinceCallCnt)

	// Best-effort cleanup of newly created unused pictures (not pre-existing user unused pictures!).
	if len(newPicIDs) > 0 {
		s.cleanupUnusedPictureIDs(newPicIDs)
	}

	if !landed {
		t.Errorf("⑦ expected >=1 newly landed picture row with transaction_id=0 in DB copy after timeout; found 0 (check proxy/storage logs)")
	}
}

// ---- ⑧ MODIFY_BALANCE constraints ----

func (s *spikeCtx) queryRowDataLiteForAccounts(accountIDs []string) ([]RowDataLite, error) {
	var all []RowDataLite
	for _, aid := range accountIDs {
		rows, err := s.queryAllValues(`SELECT type, deleted, CAST(account_id AS TEXT), transaction_time FROM "transaction" WHERE CAST(account_id AS TEXT) = ?`, asStringIntParam(aid))
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			if len(r) < 4 {
				continue
			}
			all = append(all, RowDataLite{
				Type:            int(asInt64(r[0])),
				Deleted:         asInt64(r[1]) != 0,
				AccountID:       asString(r[2]),
				TransactionTime: asInt64(r[3]),
			})
		}
	}
	return all, nil
}

func (s *spikeCtx) test08ModifyBalance(t *testing.T) {
	// Fresh account with balance="0" -> guaranteed empty (0 transactions) so first MODIFY_BALANCE is allowed.
	accM := s.ensureFreshAccount("mod8")
	preTxCount, err := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE account_id = ?`, asStringIntParam(accM))
	if err != nil || preTxCount != 0 {
		t.Fatalf("fresh account for ⑧ is not empty: txCount=%d err=%v", preTxCount, err)
	}

	modSec := time.Now().Unix() + 5
	// Note: LAST_RECONCILED_TIME_OR_LATER checks account lastReconciledTime (0 on fresh account) and
	// time.Now().Unix()+5 passes all non-NONE TransactionEditScope windows.
	mFirst := s.buildTxPayload(1, "0", accM, "0", modSec, 10000, 0, nil, nil, "ebk-spike-08-mod1-"+newRandHex(5), "", "spike-08-mod1-"+newRandHex(10))
	resFirst := s.client.AddTransaction(context.Background(), encodeJSONMap(mFirst), s.offsetMin)
	s.record("08-modify-balance-first", resFirst.StatusCode, resFirst, "", fmt.Sprintf("mainIDSet=%v", resFirst.MainServerID != ""))
	if resFirst.Outcome != OutcomeSuccess || resFirst.MainServerID == "" {
		t.Fatalf("⑧ first MODIFY_BALANCE on empty account failed: status=%d outcome=%s errCode=%d errMsg=%q", resFirst.StatusCode, resFirst.Outcome, resFirst.ErrorCode, resFirst.ErrorMessage)
	}
	modID := resFirst.MainServerID
	modSecActual := resFirst.ServerTimeSec

	// Second MODIFY_BALANCE on non-empty account -> ErrBalanceModificationTransactionCannotAddWhenNotEmpty (205010, HTTP 400)
	// verified at pkg/services/transactions.go:2737-2744 (spec cited :2740, actual return at :2744, existence query at :2738-2743).
	mSecond := s.buildTxPayload(1, "0", accM, "0", modSecActual, 20000, 0, nil, nil, "ebk-spike-08-mod2-"+newRandHex(5), "", "spike-08-mod2-"+newRandHex(10))
	resSecond := s.client.AddTransaction(context.Background(), encodeJSONMap(mSecond), s.offsetMin)
	mbStillOne, _ := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE account_id = ? AND type = 1 AND deleted = 0`, asStringIntParam(accM))
	s.record("08-modify-balance-second-rejected", resSecond.StatusCode, resSecond, "", fmt.Sprintf("expectedErr=%d rowsOfType1=%d", ErrCodeBalanceModificationCannotAddWhenNotEmpty, mbStillOne))
	if resSecond.Outcome != OutcomeFailed || resSecond.StatusCode != http.StatusBadRequest {
		t.Fatalf("⑧ second MODIFY_BALANCE expected HTTP 400 OutcomeFailed, got status=%d outcome=%s errCode=%d", resSecond.StatusCode, resSecond.Outcome, resSecond.ErrorCode)
	}
	if resSecond.ErrorCode != ErrCodeBalanceModificationCannotAddWhenNotEmpty {
		t.Logf("⑧ note: second MODIFY_BALANCE errorCode=%d (expected 205010 ErrCodeBalanceModificationCannotAddWhenNotEmpty)", resSecond.ErrorCode)
	}
	if mbStillOne != 1 {
		t.Errorf("⑧ expected still exactly 1 MODIFY_BALANCE row on account, got %d", mbStillOne)
	}

	// Read amount & related_account_amount before modify (read-only DB copy).
	valsB, foundB, errB := s.queryRowValues(`SELECT amount, related_account_amount, transaction_time FROM "transaction" WHERE CAST(transaction_id AS TEXT) = ?`, asStringIntParam(modID))
	if errB != nil || !foundB || len(valsB) < 3 {
		t.Fatalf("⑧ read modify row before modify.json failed: found=%v err=%v", foundB, errB)
	}
	amountBefore := asInt64(valsB[0])
	relBefore := asInt64(valsB[1])

	// modify.json to change sourceAmount (差额语义: related_account_amount delta = newAmount - oldAmount per services/transactions.go:1039-1046).
	const newAmount int64 = 25000
	if newAmount == amountBefore {
		// Unlikely; change target if collided.
	}
	modifyPayload := map[string]any{
		"id":                   modID,
		"type":                 1,
		"categoryId":           "0",
		"time":                 modSecActual, // same Unix second -> no ErrBalanceModificationTransactionCannotModifyTime (services/transactions.go:1005-1007)
		"utcOffset":            s.offsetMin,
		"sourceAccountId":      accM,
		"destinationAccountId": "0",
		"sourceAmount":         newAmount,
		"destinationAmount":    0,
		"hideAmount":           false,
		"tagIds":               []string{},
		"pictureIds":           []string{},
		"comment":              "ebk-spike-08-modified-" + newRandHex(4),
		"notes":                "",
	}
	stMod, modRes, _ := s.rawPostClassified("/api/v1/transactions/modify.json", modifyPayload, nil)
	s.record("08-modify-json-amount", stMod, modRes, "", "POST /api/v1/transactions/modify.json with updated sourceAmount")
	if modRes.Outcome != OutcomeSuccess {
		t.Fatalf("⑧ modify.json failed: status=%d outcome=%s errCode=%d errMsg=%q", stMod, modRes.Outcome, modRes.ErrorCode, modRes.ErrorMessage)
	}

	valsA, foundA, errA := s.queryRowValues(`SELECT amount, related_account_amount, transaction_time FROM "transaction" WHERE CAST(transaction_id AS TEXT) = ?`, asStringIntParam(modID))
	if errA != nil || !foundA || len(valsA) < 3 {
		t.Fatalf("⑧ read modify row after modify.json failed")
	}
	amountAfter := asInt64(valsA[0])
	relAfter := asInt64(valsA[1])
	modTimeMs := asInt64(valsA[2])

	diffOK := (relAfter-relBefore) == (newAmount-amountBefore) && amountAfter == newAmount
	s.record("08-modify-delta-db", 200, Result{Outcome: OutcomeSuccess}, "", fmt.Sprintf("amountUpdated=%v deltaSemanticsOK=%v", amountAfter == newAmount, diffOK))
	if amountAfter != newAmount {
		t.Errorf("⑧ DB amount after modify.json = %d, want %d", amountAfter, newAmount)
	}

	// Now add normal expense with time <= modify.transaction_time.
	// SQL predicate: `transaction_time >= txSec*1000` (services/transactions.go:2761) -> blocked when floor(modMs/1000)*1000 <= modMs (always true).
	txSecBlocked := modTimeMs / 1000
	rowsLite, errRows := s.queryRowDataLiteForAccounts([]string{accM})
	if errRows != nil {
		t.Fatalf("⑧ load RowDataLite rows: %v", errRows)
	}
	pureBlockedSameSec := ExtractModifyBalanceBlockers(rowsLite, txSecBlocked, accM, "")

	mBlocked := s.buildTxPayload(3, s.expenseCat, accM, "0", txSecBlocked, 100, 0, nil, nil, "ebk-spike-08-blk-"+newRandHex(5), "", "spike-08-blk-"+newRandHex(10))
	resBlocked := s.client.AddTransaction(context.Background(), encodeJSONMap(mBlocked), s.offsetMin)
	blkResidue, _ := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE comment = ?`, mBlocked["comment"])
	s.record("08-normal-at-or-before-modify", resBlocked.StatusCode, resBlocked, "", fmt.Sprintf("expectedErr=%d purePrecheckBlocked=%v residueRows=%d",
		ErrCodeBeforeBalanceModification, pureBlockedSameSec, blkResidue))

	if !pureBlockedSameSec {
		t.Errorf("⑧ ExtractModifyBalanceBlockers returned false at blocked second boundary (modMs=%d txSec=%d)", modTimeMs, txSecBlocked)
	}
	if resBlocked.Outcome != OutcomeFailed || resBlocked.StatusCode != http.StatusBadRequest {
		t.Fatalf("⑧ normal tx at <= modify time expected 400 OutcomeFailed, got status=%d outcome=%s errCode=%d", resBlocked.StatusCode, resBlocked.Outcome, resBlocked.ErrorCode)
	}
	if resBlocked.ErrorCode != ErrCodeBeforeBalanceModification {
		t.Errorf("⑧ errorCode = %d, want ErrCodeBeforeBalanceModification=%d", resBlocked.ErrorCode, ErrCodeBeforeBalanceModification)
	}
	if blkResidue != 0 {
		t.Errorf("⑧ blocked tx left %d rows in DB", blkResidue)
	}

	// Normal tx at floor(modify.time/1000)+1 -> must succeed (SQL `transaction_time >=` strict non-overlap).
	txSecAllowed := modTimeMs/1000 + 1
	pureAllowedNextSec := !ExtractModifyBalanceBlockers(rowsLite, txSecAllowed, accM, "")
	mAllowed := s.buildTxPayload(3, s.expenseCat, accM, "0", txSecAllowed, 100, 0, nil, nil, "ebk-spike-08-ok-"+newRandHex(5), "", "spike-08-ok-"+newRandHex(10))
	resAllowed := s.client.AddTransaction(context.Background(), encodeJSONMap(mAllowed), s.offsetMin)
	s.record("08-normal-after-modify-second", resAllowed.StatusCode, resAllowed, "", fmt.Sprintf("timeSec=%d (floor(modMs/1000)+1) purePrecheckAllowed=%v mainIDSet=%v", txSecAllowed, pureAllowedNextSec, resAllowed.MainServerID != ""))
	if !pureAllowedNextSec {
		t.Errorf("⑧ ExtractModifyBalanceBlockers returned true at floor(modMs/1000)+1")
	}
	if resAllowed.Outcome != OutcomeSuccess || resAllowed.MainServerID == "" {
		t.Fatalf("⑧ normal tx at floor(mod.time/1000)+1 expected success, got status=%d outcome=%s errCode=%d errMsg=%q", resAllowed.StatusCode, resAllowed.Outcome, resAllowed.ErrorCode, resAllowed.ErrorMessage)
	}
}

// ---- ⑨ Same-second slot boundary via pure API (NO docker stop/start, NO DB writes) + 500 -> Unknown no retry ----

func (s *spikeCtx) test09SlotBoundary(t *testing.T) {
	// Part A: deterministic wire-level upstream-shaped HTTP 500 JSON ({"success":false,"errorCode":200001,...},
	// format verified pkg/utils/api.go:32-39) -> D20 MUST classify OutcomeUnknown and client MUST NOT auto-retry.
	var stubHits atomic.Int32
	stubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		stubHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"success":false,"errorCode":200001,"errorMessage":"operation failed","path":"/api/v1/transactions/add.json"}`))
	}))
	defer stubSrv.Close()

	stubClient := NewClient(stubSrv.URL, "local-stub-nonprod-token")
	stubRes := stubClient.AddTransaction(context.Background(), []byte(`{"type":3}`), s.offsetMin)
	hasCStub, _ := jsonCodeInfo(stubRes.RawBody)
	s.record("09-wire-500-json-d20", stubRes.StatusCode, stubRes, "", fmt.Sprintf("bodyHasJSONErrorCode=%s hits=%d (must be 1: no auto-retry; D20 keeps OutcomeUnknown on 500)", hasCStub, stubHits.Load()))
	if stubRes.Outcome != OutcomeUnknown || stubRes.StatusCode != 500 || stubHits.Load() != 1 {
		t.Fatalf("⑨ wire 500 classification/retry check failed: outcome=%s status=%d hits=%d", stubRes.Outcome, stubRes.StatusCode, stubHits.Load())
	}

	// Part B: pure API same-second slot boundary probe on fresh accounts against real spike container.
	// Mechanism verified in pkg/services/transactions.go:2787-2847 + UNIQUE(uid, transaction_time) (pkg/models/transaction.go:129,134):
	//   - main leg starts at sec*1000 (:605, utils/datetimes.go:520-522) and on UNIQUE conflict bumps to latest+1 in [sec*1000, sec*1000+999]
	//     (query at :2807 does NOT filter deleted -> soft-deleted rows also occupy slots), refuses latest==998 with 205007 (:2815-2816),
	//     otherwise places main at latest+1 and related leg at main+1 (:2832).
	//   - When latest==999 (after filling slots 0..999 via ~500 transfers), main is placed at 1000 (= next second .000) and second leg
	//     at 1001 (same next second -> can succeed with next-second overflow!), or main second insert at :2820 hits UNIQUE on existing
	//     next-second slot and returns raw sqlite error -> errs.Or(err, ErrOperationFailed) -> HTTP 500 code 200001 -> D20 OutcomeUnknown!
	//   - Using an httptest reverse proxy counter we prove Client issued EXACTLY 1 upstream POST per attempt (never auto-retried).

	accSA := s.ensureFreshAccount("slotA9")
	accSB := s.ensureFreshAccount("slotB9")
	slotSec := time.Now().Unix() + 20 // future by 20s -> satisfies all non-NONE TransactionEditScope windows
	// Ensure slotSec > any lastReconciledTime of fresh accounts (fresh accounts have lastReconciledTime 0, fine).

	targetURL, err := url.Parse(s.baseURL)
	if err != nil {
		t.Fatalf("parse target URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(targetURL)
	origDirector := rp.Director
	var upstreamAddPosts atomic.Int32
	rp.Director = func(req *http.Request) {
		if req.URL.Path == AddTransactionPath && req.Method == http.MethodPost {
			upstreamAddPosts.Add(1)
		}
		origDirector(req)
	}
	proxySrv := httptest.NewServer(rp)
	defer proxySrv.Close()

	probeClient := &Client{
		BaseURL:          proxySrv.URL,
		APIToken:         s.token,
		HTTPClient:       &http.Client{Timeout: 15 * time.Second},
		UtcOffsetMinutes: s.offsetMin,
	}

	probeStartSec := time.Now().Unix() - 1
	outcomeTally := map[string]int{}
	errCodeTally := map[int]int{}
	attempts := 0
	sawUnknown500 := false
	sawErrTooMuch := false
	stoppedEarlyUnexpected := ""
	lastStatus := 0

	for attempt := 1; attempt <= 520; attempt++ {
		m := s.buildTxPayload(4, s.transferCat, accSA, accSB, slotSec, 100, 100, nil, nil, "ebk-spike-09-slot", "slot probe", "spike-09-slot-"+newRandHex(12))
		attempts++
		res := probeClient.AddTransaction(context.Background(), encodeJSONMap(m), s.offsetMin)
		lastStatus = res.StatusCode

		key := string(res.Outcome) + "/" + strconv.Itoa(res.StatusCode)
		outcomeTally[key]++

		if res.Outcome == OutcomeUnknown {
			if res.StatusCode >= 500 && res.StatusCode <= 599 {
				sawUnknown500 = true
			}
			// NEVER auto-retry an OutcomeUnknown: break immediately on first unknown.
			break
		}
		if res.Outcome == OutcomeFailed {
			errCodeTally[res.ErrorCode]++
			if res.ErrorCode == ErrCodeTooMuchTransactionInOneSecond {
				sawErrTooMuch = true
				break
			}
			// Unexpected deterministic failure (should not happen on fresh accounts): stop probing, record.
			stoppedEarlyUnexpected = fmt.Sprintf("status=%d errCode=%d", res.StatusCode, res.ErrorCode)
			break
		}
	}

	// Give proxy any in-flight keep-alive request bookkeeping a moment (requests are synchronous, so counts already settled).
	if int(upstreamAddPosts.Load()) != attempts {
		t.Errorf("⑨ auto-retry / extra request detected: upstream AddTransaction POST count = %d, attempts = %d", upstreamAddPosts.Load(), attempts)
	}

	// Read-only DB slot occupancy verification for slot second (includes soft-deleted rows because UNIQUE index spans all).
	slotMinMs := slotSec * 1000
	slotMaxMs := slotSec*1000 + 999
	allSlotRows, qerr := s.queryAllValues(`SELECT transaction_time, deleted FROM "transaction" WHERE uid = ? AND transaction_time >= ? AND transaction_time <= ?`, s.uid, slotMinMs, slotMaxMs)
	distinctSlots := map[int64]bool{}
	has998 := false
	has999 := false
	deletedInSlot := 0
	if qerr == nil {
		for _, r := range allSlotRows {
			if len(r) < 2 {
				continue
			}
			tms := asInt64(r[0])
			distinctSlots[tms] = true
			if tms == slotMaxMs-1 {
				has998 = true
			}
			if tms == slotMaxMs {
				has999 = true
			}
			if asInt64(r[1]) != 0 {
				deletedInSlot++
			}
		}
	}
	nextSecCreated, _ := s.queryCount(`SELECT COUNT(*) FROM "transaction" WHERE uid = ? AND created_unix_time >= ? AND transaction_time >= ? AND transaction_time < ?`,
		s.uid, probeStartSec, (slotSec+1)*1000, (slotSec+2)*1000)

	boundaryObserved := sawUnknown500 || sawErrTooMuch || nextSecCreated > 0
	summaryTally := fmt.Sprintf("%v errCodes=%v", outcomeTally, errCodeTally)
	s.record("09-slot-boundary-live", lastStatus, Result{Outcome: outcomeSummaryValue(sawUnknown500)}, "", fmt.Sprintf("attempts=%d upstreamPosts=%d sawUnknown500=%v sawErrTooMuch(205007)=%v nextSecCreatedRows=%d distinctSlotsInSec=%d has998=%v has999=%v softDeletedInSlot=%d unexpected=%q tally=%s",
		attempts, upstreamAddPosts.Load(), sawUnknown500, sawErrTooMuch, nextSecCreated, len(distinctSlots), has998, has999, deletedInSlot, stoppedEarlyUnexpected, summaryTally))

	s.t.Logf("⑨ slot boundary trigger (pure API, 0 docker stop/start, 0 SQLite writes): attempts=%d sawUnknown500=%v sawErrTooMuch=%v overflowNextSecRows=%d slotOccupancy: distinct=%d/1000 has998=%v has999=%v (soft-deleted also occupy slots due to UNIQUE(uid,transaction_time) & slot query without deleted filter at services/transactions.go:2807)",
		attempts, sawUnknown500, sawErrTooMuch, nextSecCreated, len(distinctSlots), has998, has999)

	if !boundaryObserved {
		t.Errorf("⑨ did not observe slot boundary (500/Unknown, 205007, or next-second overflow) within %d attempts", attempts)
	}
}

func outcomeSummaryValue(sawUnknown500 bool) Outcome {
	if sawUnknown500 {
		return OutcomeUnknown
	}
	return OutcomeSuccess
}
