package ezapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type recordedRequest struct {
	Method      string
	Path        string
	Auth        string
	Offset      string
	ContentType string
	Body        []byte
}

type requestLog struct {
	mu   sync.Mutex
	rows []recordedRequest
}

func (l *requestLog) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body []byte
		if r.Body != nil {
			// For multipart endpoints the handler needs the body, so restore it after reading.
			b, _ := io.ReadAll(r.Body)
			body = b
			r.Body = io.NopCloser(bytes.NewReader(b))
		}
		l.mu.Lock()
		l.rows = append(l.rows, recordedRequest{
			Method:      r.Method,
			Path:        r.URL.Path,
			Auth:        r.Header.Get("Authorization"),
			Offset:      r.Header.Get("X-Timezone-Offset"),
			ContentType: r.Header.Get("Content-Type"),
			Body:        body,
		})
		l.mu.Unlock()
		next.ServeHTTP(w, r)
	})
}

func (l *requestLog) get() []recordedRequest {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]recordedRequest, len(l.rows))
	copy(out, l.rows)
	return out
}

func assertAllAuthAndOffset(t *testing.T, rows []recordedRequest, wantToken, wantOffset string) {
	t.Helper()
	for i, r := range rows {
		if wantToken != "" {
			if wantAuth := "Bearer " + wantToken; r.Auth != wantAuth {
				t.Errorf("request[%d] Authorization = %q, want %q", i, r.Auth, wantAuth)
			}
		}
		if r.Offset != wantOffset {
			t.Errorf("request[%d] X-Timezone-Offset = %q, want %q", i, r.Offset, wantOffset)
		}
	}
}

func TestClassifyDirectMatrix(t *testing.T) {
	cases := []struct {
		name            string
		status          int
		body            string
		transportErr    error
		timeout         bool
		wantOutcome     Outcome
		wantMainID      string
		wantRelatedID   string
		wantSeqID       string
		wantTimeSec     int64
		wantPicID       string
		wantOriginalURL string
		wantErrCode     int
		wantErrMsg      string
		wantAuth        bool
	}{
		{
			name:        "200 success big ids over 2^53 preserved",
			status:      200,
			body:        `{"success":true,"result":{"id":"9007199254740993","timeSequenceId":"1700000000123","time":1700000000,"type":2}}`,
			wantOutcome: OutcomeSuccess, wantMainID: "9007199254740993", wantSeqID: "1700000000123", wantTimeSec: 1700000000,
		},
		{
			name:        "200 success numeric ids tolerated",
			status:      200,
			body:        `{"success":true,"result":{"id":12345,"timeSequenceId":1700000000123,"time":"1700000000"}}`,
			wantOutcome: OutcomeSuccess, wantMainID: "12345", wantSeqID: "1700000000123", wantTimeSec: 1700000000,
		},
		{
			name:        "200 result object without success field",
			status:      200,
			body:        `{"result":{"id":"777","timeSequenceId":"1700000000999","time":1700000000}}`,
			wantOutcome: OutcomeSuccess, wantMainID: "777", wantSeqID: "1700000000999", wantTimeSec: 1700000000,
		},
		{
			name:        "200 success true boolean result (remove_unused)",
			status:      200,
			body:        `{"success":true,"result":true}`,
			wantOutcome: OutcomeSuccess,
		},
		{
			name:        "200 success picture response PictureID separate from MainServerID",
			status:      200,
			body:        `{"success":true,"result":{"pictureId":"123456789012345678","originalUrl":""}}`,
			wantOutcome: OutcomeSuccess, wantPicID: "123456789012345678", wantOriginalURL: "", wantMainID: "",
		},
		{
			name:        "200 success originalUrl non-empty",
			status:      200,
			body:        `{"success":true,"result":{"pictureId":"42","originalUrl":"http://127.0.0.1:18081/pictures/42.png"}}`,
			wantOutcome: OutcomeSuccess, wantPicID: "42", wantOriginalURL: "http://127.0.0.1:18081/pictures/42.png",
		},
		{
			name:        "200 success relatedTransaction defensive parse",
			status:      200,
			body:        `{"success":true,"result":{"id":"10","relatedTransaction":{"id":"11"}}}`,
			wantOutcome: OutcomeSuccess, wantMainID: "10", wantRelatedID: "11",
		},
		{
			name:        "200 success relatedId fallback",
			status:      200,
			body:        `{"success":true,"result":{"id":"10","relatedId":"12"}}`,
			wantOutcome: OutcomeSuccess, wantMainID: "10", wantRelatedID: "12",
		},
		{
			name:        "200 success false with errorCode -> Unknown",
			status:      200,
			body:        `{"success":false,"errorCode":200005,"errorMessage":"some error"}`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "200 success false auth code -> Unknown AuthError false on HTTP 200",
			status:      200,
			body:        `{"success":false,"errorCode":202001,"errorMessage":"unauthorized access"}`,
			wantOutcome: OutcomeUnknown, wantAuth: false,
		},
		{
			name:        "200 result present but success false -> Unknown",
			status:      200,
			body:        `{"success":false,"result":{"id":"999"}}`,
			wantOutcome: OutcomeUnknown, wantMainID: "",
		},
		{
			name:        "201 success true -> Unknown (only HTTP 200 is success)",
			status:      201,
			body:        `{"success":true,"result":{"id":"1"}}`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 before balance errorCode",
			status:      400,
			body:        `{"success":false,"errorCode":205028,"errorMessage":"cannot add transaction before balance modification transaction","path":"/api/v1/transactions/add.json"}`,
			wantOutcome: OutcomeFailed, wantErrCode: 205028, wantErrMsg: "cannot add transaction before balance modification transaction",
		},
		{
			name:        "400 too much transaction in one second",
			status:      400,
			body:        `{"success":false,"errorCode":205007,"errorMessage":"too much transaction in one second"}`,
			wantOutcome: OutcomeFailed, wantErrCode: 205007, wantErrMsg: "too much transaction in one second",
		},
		{
			name:        "400 before balance with message fallback key",
			status:      400,
			body:        `{"success":false,"errorCode":205028,"message":"fallback message"}`,
			wantOutcome: OutcomeFailed, wantErrCode: 205028, wantErrMsg: "fallback message",
		},
		{
			name:        "400 errorCode as JSON string rejected -> Unknown",
			status:      400,
			body:        `{"success":false,"errorCode":"205028","errorMessage":"string code"}`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 errorCode non-integer float rejected -> Unknown",
			status:      400,
			body:        `{"success":false,"errorCode":205028.5,"errorMessage":"fractional code"}`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 errorCode exponential integer accepted",
			status:      400,
			body:        `{"success":false,"errorCode":2.05028e5,"errorMessage":"sci"}`,
			wantOutcome: OutcomeFailed, wantErrCode: 205028, wantErrMsg: "sci",
		},
		{
			name:        "400 JSON without errorCode -> Unknown",
			status:      400,
			body:        `{"success":false,"errorMessage":"missing code"}`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 text/html body -> Unknown",
			status:      400,
			body:        `<html><body>Bad Request</body></html>`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 plain text body -> Unknown",
			status:      400,
			body:        `bad request`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 empty body -> Unknown",
			status:      400,
			body:        ``,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 JSON array top-level -> Unknown",
			status:      400,
			body:        `[{"errorCode":205028}]`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 JSON null top-level -> Unknown",
			status:      400,
			body:        `null`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 JSON string top-level -> Unknown",
			status:      400,
			body:        `"ok"`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "400 trailing garbage after JSON -> Unknown",
			status:      400,
			body:        `{"success":false,"errorCode":205028} trailing`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "401 JSON unauthorized -> Failed AuthError",
			status:      401,
			body:        `{"success":false,"errorCode":202001,"errorMessage":"unauthorized access"}`,
			wantOutcome: OutcomeFailed, wantErrCode: 202001, wantErrMsg: "unauthorized access", wantAuth: true,
		},
		{
			name:        "403 JSON api token not enabled -> Failed AuthError",
			status:      403,
			body:        `{"success":false,"errorCode":202015,"errorMessage":"api token is not enabled"}`,
			wantOutcome: OutcomeFailed, wantErrCode: 202015, wantErrMsg: "api token is not enabled", wantAuth: true,
		},
		{
			name:        "401 bare HTML -> Unknown per D20 but AuthError=true documented nuance",
			status:      401,
			body:        `<html>401 Unauthorized</html>`,
			wantOutcome: OutcomeUnknown, wantAuth: true,
		},
		{
			name:        "403 empty body -> Unknown but AuthError=true",
			status:      403,
			body:        ``,
			wantOutcome: OutcomeUnknown, wantAuth: true,
		},
		{
			name:        "400 ErrInvalidToken 202007 (HTTP 400 upstream) -> Failed AuthError",
			status:      400,
			body:        `{"success":false,"errorCode":202007,"errorMessage":"token is invalid"}`,
			wantOutcome: OutcomeFailed, wantErrCode: 202007, wantErrMsg: "token is invalid", wantAuth: true,
		},
		{
			name:        "500 JSON ErrOperationFailed -> Unknown never Failed",
			status:      500,
			body:        `{"success":false,"errorCode":200001,"errorMessage":"operation failed","path":"/api/v1/transactions/add.json"}`,
			wantOutcome: OutcomeUnknown, wantErrCode: 0,
		},
		{
			name:        "500 JSON ErrTooMuch code -> still Unknown because HTTP 500",
			status:      500,
			body:        `{"success":false,"errorCode":205007,"errorMessage":"too much"}`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:        "502 HTML -> Unknown",
			status:      502,
			body:        `<html>502 Bad Gateway</html>`,
			wantOutcome: OutcomeUnknown,
		},
		{
			name:         "transportErr connection refused",
			status:       0,
			body:         "",
			transportErr: errors.New("dial tcp 127.0.0.1:1: connect: connection refused"),
			wantOutcome:  OutcomeUnknown,
		},
		{
			name:         "transportErr EOF even with HTTP 200 status",
			status:       200,
			body:         `{"success":true`,
			transportErr: io.ErrUnexpectedEOF,
			wantOutcome:  OutcomeUnknown,
		},
		{
			name:        "timeout true with nil transportErr -> Unknown",
			status:      0,
			body:        "",
			timeout:     true,
			wantOutcome: OutcomeUnknown,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			bodyBytes := []byte(tc.body)
			res := Classify(tc.status, bodyBytes, tc.transportErr, tc.timeout)

			if res.Outcome != tc.wantOutcome {
				t.Fatalf("Outcome = %q, want %q (res=%+v)", res.Outcome, tc.wantOutcome, res)
			}
			if res.StatusCode != tc.status {
				t.Errorf("StatusCode = %d, want %d", res.StatusCode, tc.status)
			}
			if res.MainServerID != tc.wantMainID {
				t.Errorf("MainServerID = %q, want %q", res.MainServerID, tc.wantMainID)
			}
			if res.RelatedServerID != tc.wantRelatedID {
				t.Errorf("RelatedServerID = %q, want %q", res.RelatedServerID, tc.wantRelatedID)
			}
			if res.TimeSequenceID != tc.wantSeqID {
				t.Errorf("TimeSequenceID = %q, want %q", res.TimeSequenceID, tc.wantSeqID)
			}
			if res.ServerTimeSec != tc.wantTimeSec {
				t.Errorf("ServerTimeSec = %d, want %d", res.ServerTimeSec, tc.wantTimeSec)
			}
			if res.PictureID != tc.wantPicID {
				t.Errorf("PictureID = %q, want %q", res.PictureID, tc.wantPicID)
			}
			if res.OriginalURL != tc.wantOriginalURL {
				t.Errorf("OriginalURL = %q, want %q", res.OriginalURL, tc.wantOriginalURL)
			}
			if res.ErrorCode != tc.wantErrCode {
				t.Errorf("ErrorCode = %d, want %d", res.ErrorCode, tc.wantErrCode)
			}
			if res.ErrorMessage != tc.wantErrMsg {
				t.Errorf("ErrorMessage = %q, want %q", res.ErrorMessage, tc.wantErrMsg)
			}
			if res.AuthError != tc.wantAuth {
				t.Errorf("AuthError = %v, want %v", res.AuthError, tc.wantAuth)
			}
			if !bytes.Equal(res.RawBody, bodyBytes) {
				t.Errorf("RawBody = %q, want %q", res.RawBody, bodyBytes)
			}
			if tc.transportErr != nil && !errors.Is(res.Err, tc.transportErr) {
				t.Errorf("Err = %v, want transportErr %v", res.Err, tc.transportErr)
			}

			// RawBody must be a copy, not aliasing caller's slice.
			if len(bodyBytes) > 0 {
				bodyBytes[0] = 'X'
				if res.RawBody[0] == 'X' {
					t.Errorf("RawBody aliases caller buffer")
				}
			}
		})
	}
}

func TestAddTransactionHTTP(t *testing.T) {
	const token = "unit-test-api-token-0123456789"
	const offsetArg = 480
	const clientOffset = -120

	newClientForServer := func(srv *httptest.Server) *Client {
		c := NewClient(srv.URL+"/", token) // trailing slash must be trimmed
		c.UtcOffsetMinutes = clientOffset
		return c
	}

	t.Run("200 success headers and verbatim payload", func(t *testing.T) {
		var log requestLog
		srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"9007199254740993","timeSequenceId":"1700000000123","time":1700000000,"type":4}}`))
		})))
		defer srv.Close()

		c := newClientForServer(srv)
		payload := []byte(`{"type":4,"categoryId":"5","time":1700000000,"sourceAccountId":"101","destinationAccountId":"102","sourceAmount":123,"clientSessionId":"cs-1"}`)
		res := c.AddTransaction(context.Background(), payload, offsetArg)

		if res.Outcome != OutcomeSuccess || res.MainServerID != "9007199254740993" || res.TimeSequenceID != "1700000000123" || res.ServerTimeSec != 1700000000 {
			t.Fatalf("unexpected result: %+v", res)
		}
		rows := log.get()
		if len(rows) != 1 {
			t.Fatalf("expected 1 request, got %d", len(rows))
		}
		assertAllAuthAndOffset(t, rows, token, strconv.Itoa(offsetArg))
		r := rows[0]
		if r.Method != http.MethodPost || r.Path != AddTransactionPath {
			t.Errorf("method/path = %s %s, want POST %s", r.Method, r.Path, AddTransactionPath)
		}
		if r.ContentType != "application/json" {
			t.Errorf("Content-Type = %q", r.ContentType)
		}
		if !bytes.Equal(r.Body, payload) {
			t.Errorf("payload mutated: got %s want %s", r.Body, payload)
		}
	})

	cases := []struct {
		name        string
		status      int
		contentType string
		body        string
		wantOutcome Outcome
		wantErrCode int
		wantAuth    bool
	}{
		{"200 success false -> unknown", 200, "application/json", `{"success":false,"errorCode":200005,"errorMessage":"bad request"}`, OutcomeUnknown, 0, false},
		{"400 before balance -> failed", 400, "application/json", `{"success":false,"errorCode":205028,"errorMessage":"before balance"}`, OutcomeFailed, ErrCodeBeforeBalanceModification, false},
		{"400 too much in one second -> failed", 400, "application/json", `{"success":false,"errorCode":205007,"errorMessage":"too much"}`, OutcomeFailed, ErrCodeTooMuchTransactionInOneSecond, false},
		{"400 text/html -> unknown", 400, "text/html", `<html><body>Bad Request</body></html>`, OutcomeUnknown, 0, false},
		{"401 JSON -> failed AuthError", 401, "application/json", `{"success":false,"errorCode":202001,"errorMessage":"unauthorized access"}`, OutcomeFailed, ErrCodeUnauthorizedAccess, true},
		{"403 JSON -> failed AuthError", 403, "application/json", `{"success":false,"errorCode":202015,"errorMessage":"api token is not enabled"}`, OutcomeFailed, ErrCodeAPITokenNotEnabled, true},
		{"401 HTML bare -> unknown AuthError (documented nuance)", 401, "text/html", `<html>401</html>`, OutcomeUnknown, 0, true},
		{"400 ErrInvalidToken 202007 -> failed AuthError", 400, "application/json", `{"success":false,"errorCode":202007,"errorMessage":"token is invalid"}`, OutcomeFailed, ErrCodeInvalidToken, true},
		{"500 ErrOperationFailed JSON -> unknown never failed", 500, "application/json", `{"success":false,"errorCode":200001,"errorMessage":"operation failed"}`, OutcomeUnknown, 0, false},
		{"502 HTML -> unknown", 502, "text/html", `<html>Bad Gateway</html>`, OutcomeUnknown, 0, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var log requestLog
			srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})))
			defer srv.Close()

			c := newClientForServer(srv)
			res := c.AddTransaction(context.Background(), []byte(`{"type":3,"time":1700000000}`), offsetArg)

			if res.Outcome != tc.wantOutcome {
				t.Fatalf("Outcome = %q, want %q", res.Outcome, tc.wantOutcome)
			}
			if res.StatusCode != tc.status {
				t.Errorf("StatusCode = %d, want %d", res.StatusCode, tc.status)
			}
			if res.ErrorCode != tc.wantErrCode {
				t.Errorf("ErrorCode = %d, want %d", res.ErrorCode, tc.wantErrCode)
			}
			if res.AuthError != tc.wantAuth {
				t.Errorf("AuthError = %v, want %v", res.AuthError, tc.wantAuth)
			}
			rows := log.get()
			if len(rows) != 1 {
				t.Fatalf("expected 1 request, got %d", len(rows))
			}
			assertAllAuthAndOffset(t, rows, token, strconv.Itoa(offsetArg))
		})
	}

	t.Run("handler sleeps 150ms client timeout 50ms -> unknown", func(t *testing.T) {
		var log requestLog
		srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(150 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"1"}}`))
		})))
		defer srv.Close()

		c := &Client{
			BaseURL:          srv.URL,
			APIToken:         token,
			HTTPClient:       &http.Client{Timeout: 50 * time.Millisecond},
			UtcOffsetMinutes: clientOffset,
		}
		start := time.Now()
		res := c.AddTransaction(context.Background(), []byte(`{"type":3}`), offsetArg)
		elapsed := time.Since(start)

		if res.Outcome != OutcomeUnknown {
			t.Fatalf("Outcome = %q, want unknown", res.Outcome)
		}
		if res.Err == nil {
			t.Fatal("expected non-nil Err on timeout")
		}
		if !isTimeoutError(res.Err) {
			t.Errorf("isTimeoutError(%v) = false, want true", res.Err)
		}
		if elapsed >= 500*time.Millisecond {
			t.Errorf("timeout took too long: %v", elapsed)
		}
		assertAllAuthAndOffset(t, log.get(), token, strconv.Itoa(offsetArg))
	})

	t.Run("context deadline exceeded with default 60s client -> unknown", func(t *testing.T) {
		var log requestLog
		srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(120 * time.Millisecond)
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"1"}}`))
		})))
		defer srv.Close()

		c := newClientForServer(srv)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()

		res := c.AddTransaction(ctx, []byte(`{"type":3}`), offsetArg)
		if res.Outcome != OutcomeUnknown || res.Err == nil || !isTimeoutError(res.Err) {
			t.Fatalf("expected timeout unknown with Err, got %+v", res)
		}
		assertAllAuthAndOffset(t, log.get(), token, strconv.Itoa(offsetArg))
	})

	t.Run("mid-response connection close partial body -> unknown", func(t *testing.T) {
		var log requestLog
		headerSeen := make(chan bool, 1)
		srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				headerSeen <- false
				return
			}
			conn, buf, err := hj.Hijack()
			if err != nil {
				headerSeen <- false
				return
			}
			_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"success\":true")
			_ = buf.Flush()
			_ = conn.Close()
			headerSeen <- true
		})))
		defer srv.Close()

		c := newClientForServer(srv)
		res := c.AddTransaction(context.Background(), []byte(`{"type":3}`), offsetArg)

		if saw := <-headerSeen; !saw {
			t.Fatal("hijacker not supported")
		}
		if res.Outcome != OutcomeUnknown {
			t.Fatalf("Outcome = %q, want unknown", res.Outcome)
		}
		if res.Err == nil {
			t.Fatal("expected non-nil Err from truncated response body")
		}
		assertAllAuthAndOffset(t, log.get(), token, strconv.Itoa(offsetArg))
	})

	t.Run("immediate connection close without response -> unknown", func(t *testing.T) {
		var log requestLog
		srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hj := w.(http.Hijacker)
			conn, _, err := hj.Hijack()
			if err == nil {
				_ = conn.Close()
			}
		})))
		defer srv.Close()

		c := newClientForServer(srv)
		res := c.AddTransaction(context.Background(), []byte(`{"type":3}`), offsetArg)
		if res.Outcome != OutcomeUnknown || res.Err == nil {
			t.Fatalf("expected unknown with Err on immediate close, got %+v", res)
		}
		assertAllAuthAndOffset(t, log.get(), token, strconv.Itoa(offsetArg))
	})

	t.Run("connection refused -> unknown", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		addr := ln.Addr().String()
		_ = ln.Close()

		c := NewClient("http://"+addr, token)
		res := c.AddTransaction(context.Background(), []byte(`{"type":3}`), offsetArg)
		if res.Outcome != OutcomeUnknown || res.Err == nil {
			t.Fatalf("expected unknown with Err on connection refused, got %+v", res)
		}
	})

	t.Run("struct literal client nil HTTPClient does not panic and defaults timeout to 60s", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"5"}}`))
		}))
		defer srv.Close()

		c := &Client{BaseURL: srv.URL, APIToken: token}
		hc := c.httpClient()
		if hc == nil || hc.Timeout != 60*time.Second {
			t.Fatalf("expected default 60s timeout, got %+v", hc)
		}
		res := c.AddTransaction(context.Background(), []byte(`{"type":3}`), 0)
		if res.Outcome != OutcomeSuccess || res.MainServerID != "5" {
			t.Fatalf("unexpected result: %+v", res)
		}
	})
}

type roundTripperStub struct {
	fn func(*http.Request) (*http.Response, error)
}

func (s *roundTripperStub) RoundTrip(r *http.Request) (*http.Response, error) {
	return s.fn(r)
}

func TestTransportInjection(t *testing.T) {
	t.Run("Transport set with nil HTTPClient", func(t *testing.T) {
		var seen []*http.Request
		rt := &roundTripperStub{fn: func(r *http.Request) (*http.Response, error) {
			seen = append(seen, r)
			return &http.Response{
				StatusCode: 200,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"success":true,"result":{"id":"88"}}`)),
			}, nil
		}}

		c := &Client{BaseURL: "http://127.0.0.1:18081/", APIToken: "tok-transport", Transport: rt, UtcOffsetMinutes: 45}
		res := c.AddTransaction(context.Background(), []byte(`{"x":1}`), 99)
		if res.Outcome != OutcomeSuccess || res.MainServerID != "88" {
			t.Fatalf("unexpected result: %+v", res)
		}
		if len(seen) != 1 {
			t.Fatalf("Transport called %d times, want 1", len(seen))
		}
		r := seen[0]
		if r.URL.String() != "http://127.0.0.1:18081"+AddTransactionPath {
			t.Errorf("URL = %s", r.URL.String())
		}
		if r.Header.Get("Authorization") != "Bearer tok-transport" || r.Header.Get("X-Timezone-Offset") != "99" {
			t.Errorf("headers = %v", r.Header)
		}
	})

	t.Run("HTTPClient and Transport both set: Transport applied on copy, original unmutated, timeout preserved", func(t *testing.T) {
		orig := &http.Client{Timeout: 50 * time.Millisecond}
		rt := &roundTripperStub{fn: func(r *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: 200,
				Header:     http.Header{},
				Body:       io.NopCloser(strings.NewReader(`{"success":true,"result":true}`)),
			}, nil
		}}
		c := &Client{BaseURL: "http://127.0.0.1:18081", APIToken: "tok", HTTPClient: orig, Transport: rt}
		hc := c.httpClient()
		if hc == orig {
			t.Fatal("expected a copy when overriding Transport")
		}
		if hc.Transport != rt || hc.Timeout != 50*time.Millisecond {
			t.Errorf("copy fields wrong: transport match=%v timeout=%v", hc.Transport == rt, hc.Timeout)
		}
		if orig.Transport != nil {
			t.Error("original HTTPClient.Transport was mutated")
		}
		if res := c.RemoveUnusedPicture(context.Background(), []string{"1"}); res.Outcome != OutcomeSuccess {
			t.Errorf("unexpected outcome: %+v", res)
		}
	})
}

func TestUploadPictureHTTP(t *testing.T) {
	const token = "pic-upload-token"
	const offset = 330

	type multipartInfo struct {
		contentType string
		auth        string
		offset      string
		fileCount   int
		filenames   []string
		fileData    [][]byte
		sessionVals []string
		err         error
	}

	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 1, 2, 3, 4}

	cases := []struct {
		ext       string
		wantExt   string
		sessionID string
	}{
		{"png", "png", "cs-pic-1"},
		{".png", "png", "cs-pic-2"},
		{"PNG", "png", "cs-pic-3"},
		{"jpg", "jpg", "cs-pic-4"},
		{".JPG", "jpg", "cs-pic-5"},
		{"", "jpg", "cs-pic-6"},
		{".jpeg", "jpeg", ""},
	}

	for _, tc := range cases {
		t.Run("ext="+tc.ext, func(t *testing.T) {
			ch := make(chan multipartInfo, 1)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				info := multipartInfo{
					contentType: r.Header.Get("Content-Type"),
					auth:        r.Header.Get("Authorization"),
					offset:      r.Header.Get("X-Timezone-Offset"),
				}
				if err := r.ParseMultipartForm(8 << 20); err != nil {
					info.err = err
					ch <- info
					w.WriteHeader(400)
					return
				}
				files := r.MultipartForm.File["picture"]
				info.fileCount = len(files)
				for _, fh := range files {
					info.filenames = append(info.filenames, fh.Filename)
					f, err := fh.Open()
					if err == nil {
						b, _ := io.ReadAll(f)
						_ = f.Close()
						info.fileData = append(info.fileData, b)
					}
				}
				info.sessionVals = append([]string(nil), r.MultipartForm.Value["clientSessionId"]...)
				ch <- info

				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"success":true,"result":{"pictureId":"123456789012345678","originalUrl":""}}`))
			}))
			defer srv.Close()

			c := NewClient(srv.URL, token)
			c.UtcOffsetMinutes = offset
			res := c.UploadPicture(context.Background(), tc.ext, pngBytes, tc.sessionID)

			info := <-ch
			if info.err != nil {
				t.Fatalf("ParseMultipartForm failed: %v", info.err)
			}
			if !strings.HasPrefix(info.contentType, "multipart/form-data; boundary=") {
				t.Errorf("Content-Type = %q, want multipart/form-data with boundary", info.contentType)
			}
			if info.auth != "Bearer "+token {
				t.Errorf("Authorization = %q", info.auth)
			}
			if info.offset != strconv.Itoa(offset) {
				t.Errorf("X-Timezone-Offset = %q, want %d", info.offset, offset)
			}
			if info.fileCount != 1 {
				t.Fatalf("picture file count = %d, want 1 (files keys only 'picture')", info.fileCount)
			}
			wantName := "picture." + tc.wantExt
			if info.filenames[0] != wantName {
				t.Errorf("filename = %q, want %q", info.filenames[0], wantName)
			}
			if !strings.HasSuffix(info.filenames[0], "."+tc.wantExt) {
				t.Errorf("filename %q lacks .%s extension", info.filenames[0], tc.wantExt)
			}
			if len(info.fileData) != 1 || !bytes.Equal(info.fileData[0], pngBytes) {
				t.Errorf("uploaded file bytes mismatch: %q", info.fileData)
			}
			if len(info.sessionVals) != 1 || info.sessionVals[0] != tc.sessionID {
				t.Errorf("clientSessionId values = %q, want [%q]", info.sessionVals, tc.sessionID)
			}

			if res.Outcome != OutcomeSuccess {
				t.Fatalf("Outcome = %q, want success (%+v)", res.Outcome, res)
			}
			if res.PictureID != "123456789012345678" {
				t.Errorf("PictureID = %q, want 123456789012345678", res.PictureID)
			}
			if res.MainServerID != "" {
				t.Errorf("MainServerID = %q, want empty for UploadPicture", res.MainServerID)
			}
			if res.OriginalURL != "" {
				t.Errorf("OriginalURL = %q, want empty string", res.OriginalURL)
			}
		})
	}

	t.Run("oversized picture 400 JSON -> failed", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = r.ParseMultipartForm(8 << 20)
			if r.MultipartForm != nil {
				// Touch header directly to ensure multipart parsed; close via request context cleanup.
				for _, fhs := range r.MultipartForm.File {
					for _, fh := range fhs {
						_ = fh.Header
					}
				}
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"success":false,"errorCode":211006,"errorMessage":"exceed the maximum size of transaction picture file"}`))
		}))
		defer srv.Close()

		c := NewClient(srv.URL, token)
		c.UtcOffsetMinutes = offset
		res := c.UploadPicture(context.Background(), "png", pngBytes, "cs-oversize")
		if res.Outcome != OutcomeFailed || res.ErrorCode != ErrCodeExceedMaxTransactionPictureSize {
			t.Fatalf("unexpected result: %+v", res)
		}
	})
}

func TestRemoveUnusedPictureHTTP(t *testing.T) {
	const token = "pic-remove-token"
	const offset = -240

	t.Run("two IDs send 2 sequential JSON posts with string id", func(t *testing.T) {
		var log requestLog
		var idsMu sync.Mutex
		var gotIDs []string
		var bodyMaps []map[string]any

		srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			var m map[string]any
			dec := json.NewDecoder(bytes.NewReader(b))
			dec.UseNumber()
			_ = dec.Decode(&m)
			idsMu.Lock()
			bodyMaps = append(bodyMaps, m)
			if s, ok := m["id"].(string); ok {
				gotIDs = append(gotIDs, s)
			} else {
				gotIDs = append(gotIDs, "<non-string>")
			}
			idsMu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"success":true,"result":true}`))
		})))
		defer srv.Close()

		c := NewClient(srv.URL, token)
		c.UtcOffsetMinutes = offset
		res := c.RemoveUnusedPicture(context.Background(), []string{"111", "222"})

		if res.Outcome != OutcomeSuccess || res.StatusCode != 200 {
			t.Fatalf("Outcome = %q Status = %d, want success 200", res.Outcome, res.StatusCode)
		}
		rows := log.get()
		if len(rows) != 2 {
			t.Fatalf("expected 2 HTTP requests, got %d", len(rows))
		}
		assertAllAuthAndOffset(t, rows, token, strconv.Itoa(offset))
		for i, r := range rows {
			if r.Method != http.MethodPost || r.Path != RemoveUnusedPicturePath {
				t.Errorf("req[%d] %s %s", i, r.Method, r.Path)
			}
			if r.ContentType != "application/json" {
				t.Errorf("req[%d] Content-Type = %q", i, r.ContentType)
			}
			if len(bodyMaps[i]) != 1 {
				t.Errorf("req[%d] body keys = %v, want only 'id' (no pictureIds array)", i, bodyMaps[i])
			}
			if _, isString := bodyMaps[i]["id"].(string); !isString {
				t.Errorf("req[%d] id type = %T, want JSON string", i, bodyMaps[i]["id"])
			}
			if _, hasArray := bodyMaps[i]["pictureIds"]; hasArray {
				t.Errorf("req[%d] unexpectedly has pictureIds key", i)
			}
		}
		if gotIDs[0] != "111" || gotIDs[1] != "222" {
			t.Errorf("gotIDs = %v, want [111 222]", gotIDs)
		}
	})

	t.Run("empty slice or nil or blank strings -> success with 0 HTTP calls", func(t *testing.T) {
		var count atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			count.Add(1)
			_, _ = w.Write([]byte(`{"success":true,"result":true}`))
		}))
		defer srv.Close()

		c := NewClient(srv.URL, token)
		for _, ids := range [][]string{nil, {}, {"", "  "}} {
			res := c.RemoveUnusedPicture(context.Background(), ids)
			if res.Outcome != OutcomeSuccess || res.StatusCode != 200 {
				t.Errorf("ids=%v: got %+v", ids, res)
			}
		}
		if got := count.Load(); got != 0 {
			t.Errorf("HTTP calls = %d, want 0", got)
		}
	})

	t.Run("stops on first failure and returns it", func(t *testing.T) {
		var log requestLog
		srv := httptest.NewServer(log.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(string(b), `"222"`) {
				w.WriteHeader(400)
				_, _ = w.Write([]byte(`{"success":false,"errorCode":211001,"errorMessage":"transaction picture not found"}`))
				return
			}
			_, _ = w.Write([]byte(`{"success":true,"result":true}`))
		})))
		defer srv.Close()

		c := NewClient(srv.URL, token)
		c.UtcOffsetMinutes = offset
		res := c.RemoveUnusedPicture(context.Background(), []string{"111", "222", "333"})

		if res.Outcome != OutcomeFailed || res.ErrorCode != ErrCodeTransactionPictureNotFound {
			t.Fatalf("got %+v, want failed 211001", res)
		}
		rows := log.get()
		if len(rows) != 2 {
			t.Fatalf("expected stop after 2 requests, got %d (333 must not be sent)", len(rows))
		}
		assertAllAuthAndOffset(t, rows, token, strconv.Itoa(offset))
	})

	t.Run("stops on 500 unknown and returns unknown", func(t *testing.T) {
		var count atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			n := count.Add(1)
			w.Header().Set("Content-Type", "application/json")
			if n == 2 {
				w.WriteHeader(500)
				_, _ = w.Write([]byte(`{"success":false,"errorCode":200001,"errorMessage":"operation failed"}`))
				return
			}
			_, _ = w.Write([]byte(`{"success":true,"result":true}`))
		}))
		defer srv.Close()

		c := NewClient(srv.URL, token)
		c.UtcOffsetMinutes = offset
		res := c.RemoveUnusedPicture(context.Background(), []string{"a", "b", "c"})
		if res.Outcome != OutcomeUnknown {
			t.Fatalf("Outcome = %q, want unknown", res.Outcome)
		}
		if count.Load() != 2 {
			t.Errorf("HTTP calls = %d, want 2 (stop on non-success, never auto-retry 500)", count.Load())
		}
	})
}

func TestExtractModifyBalanceBlockers(t *testing.T) {
	const sec int64 = 1700000000
	const baseMs = sec * 1000

	cases := []struct {
		name  string
		rows  []RowDataLite
		txSec int64
		src   string
		dest  string
		want  bool
	}{
		{
			name:  "modify.time == tx.time is blocked",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "A", TransactionTime: baseMs}},
			txSec: sec, src: "A", want: true,
		},
		{
			name:  "modify.time 1ms before tx.time (boundary -1ms) is allowed",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "A", TransactionTime: baseMs - 1}},
			txSec: sec, src: "A", want: false,
		},
		{
			name:  "modify.time < tx.time (same second earlier ms and earlier second) allowed",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "A", TransactionTime: baseMs - 1000}},
			txSec: sec, src: "A", want: false,
		},
		{
			name:  "soft-deleted modify at same time not counted",
			rows:  []RowDataLite{{Type: 1, Deleted: true, AccountID: "A", TransactionTime: baseMs}},
			txSec: sec, src: "A", want: false,
		},
		{
			name:  "target account modify blocks transfer",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "B", TransactionTime: baseMs + 500}},
			txSec: sec, src: "A", dest: "B", want: true,
		},
		{
			name:  "source account modify blocks transfer via source",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "A", TransactionTime: baseMs + 999}},
			txSec: sec, src: "A", dest: "B", want: true,
		},
		{
			name:  "non-modify Type 3 expense later on same account never blocks",
			rows:  []RowDataLite{{Type: 3, Deleted: false, AccountID: "A", TransactionTime: baseMs + 99999}},
			txSec: sec, src: "A", want: false,
		},
		{
			name:  "Type 2 and Type 4 never block",
			rows:  []RowDataLite{{Type: 2, Deleted: false, AccountID: "A", TransactionTime: baseMs + 1}, {Type: 4, Deleted: false, AccountID: "B", TransactionTime: baseMs + 1}},
			txSec: sec, src: "A", dest: "B", want: false,
		},
		{
			name:  "empty destAccountID must not match empty row AccountID",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "", TransactionTime: baseMs}},
			txSec: sec, src: "A", dest: "", want: false,
		},
		{
			name:  "empty sourceAccountID must not match empty row AccountID",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "", TransactionTime: baseMs}},
			txSec: sec, src: "", dest: "", want: false,
		},
		{
			name:  "unrelated third account modify does not block",
			rows:  []RowDataLite{{Type: 1, Deleted: false, AccountID: "C", TransactionTime: baseMs + 10}},
			txSec: sec, src: "A", dest: "B", want: false,
		},
		{
			name: "mix of deleted, non-modify and one matching live modify -> true",
			rows: []RowDataLite{
				{Type: 1, Deleted: true, AccountID: "A", TransactionTime: baseMs + 10},
				{Type: 3, Deleted: false, AccountID: "B", TransactionTime: baseMs + 10},
				{Type: 1, Deleted: false, AccountID: "B", TransactionTime: baseMs},
			},
			txSec: sec, src: "A", dest: "B", want: true,
		},
		{
			name:  "nil rows -> false",
			rows:  nil,
			txSec: sec, src: "A", want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ExtractModifyBalanceBlockers(tc.rows, tc.txSec, tc.src, tc.dest)
			if got != tc.want {
				t.Errorf("ExtractModifyBalanceBlockers(...) = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestErrorCodeConstantsAndPredicates(t *testing.T) {
	// Formula from pkg/errs/error.go:74: Category*100000 + SubCategory*1000 + Index.
	const catNormal = 2
	const catSystem = 1
	const subGlobal, subToken, subAccount, subTransaction, subCategory, subPicture = 0, 2, 4, 5, 6, 11

	expected := map[string]struct {
		got  int
		want int
	}{
		"ErrCodeIncompleteOrIncorrectSubmission":          {ErrCodeIncompleteOrIncorrectSubmission, catNormal*100000 + subGlobal*1000 + 0},
		"ErrCodeOperationFailed":                          {ErrCodeOperationFailed, catNormal*100000 + subGlobal*1000 + 1},
		"ErrCodeClientTimezoneOffsetInvalid":              {ErrCodeClientTimezoneOffsetInvalid, catNormal*100000 + subGlobal*1000 + 8},
		"ErrCodeExceedMaxUploadFileSize":                  {ErrCodeExceedMaxUploadFileSize, catNormal*100000 + subGlobal*1000 + 17},
		"ErrCodeRepeatedRequest":                          {ErrCodeRepeatedRequest, catNormal*100000 + subGlobal*1000 + 19},
		"ErrCodeApiNotFound":                              {ErrCodeApiNotFound, catSystem*100000 + 0*1000 + 1},
		"ErrCodeImageTypeNotSupported":                    {ErrCodeImageTypeNotSupported, catSystem*100000 + 0*1000 + 6},
		"ErrCodeUnauthorizedAccess":                       {ErrCodeUnauthorizedAccess, catNormal*100000 + subToken*1000 + 1},
		"ErrCodeCurrentTokenExpired":                      {ErrCodeCurrentTokenExpired, catNormal*100000 + subToken*1000 + 3},
		"ErrCodeInvalidToken":                             {ErrCodeInvalidToken, catNormal*100000 + subToken*1000 + 7},
		"ErrCodeAPITokenNotEnabled":                       {ErrCodeAPITokenNotEnabled, catNormal*100000 + subToken*1000 + 15},
		"ErrCodeTooMuchTransactionInOneSecond":            {ErrCodeTooMuchTransactionInOneSecond, catNormal*100000 + subTransaction*1000 + 7},
		"ErrCodeBalanceModificationCannotAddWhenNotEmpty": {ErrCodeBalanceModificationCannotAddWhenNotEmpty, catNormal*100000 + subTransaction*1000 + 10},
		"ErrCodeBeforeBalanceModification":                {ErrCodeBeforeBalanceModification, catNormal*100000 + subTransaction*1000 + 28},
		"ErrCodeAmountInvalid":                            {ErrCodeAmountInvalid, catNormal*100000 + subTransaction*1000 + 45},
		"ErrCodeAccountNotFound":                          {ErrCodeAccountNotFound, catNormal*100000 + subAccount*1000 + 1},
		"ErrCodeSourceAccountNotFound":                    {ErrCodeSourceAccountNotFound, catNormal*100000 + subAccount*1000 + 11},
		"ErrCodeCategoryNotFound":                         {ErrCodeCategoryNotFound, catNormal*100000 + subCategory*1000 + 1},
		"ErrCodeTransactionPictureNotFound":               {ErrCodeTransactionPictureNotFound, catNormal*100000 + subPicture*1000 + 1},
		"ErrCodeNoTransactionPicture":                     {ErrCodeNoTransactionPicture, catNormal*100000 + subPicture*1000 + 2},
		"ErrCodeExceedMaxTransactionPictureSize":          {ErrCodeExceedMaxTransactionPictureSize, catNormal*100000 + subPicture*1000 + 6},
	}

	for name, pair := range expected {
		if pair.got != pair.want {
			t.Errorf("%s = %d, want %d", name, pair.got, pair.want)
		}
	}

	if !IsBeforeBalanceModificationErrCode(ErrCodeBeforeBalanceModification) {
		t.Error("IsBeforeBalanceModificationErrCode(205028) should be true")
	}
	if IsBeforeBalanceModificationErrCode(205010) || IsBeforeBalanceModificationErrCode(205007) {
		t.Error("IsBeforeBalanceModificationErrCode returned true for non-before-balance code")
	}

	for _, tc := range []struct {
		code int
		want bool
	}{
		{201001, false}, {201999, false}, {202000, true}, {202001, true}, {202007, true}, {202099, true}, {202100, false}, {203000, false},
	} {
		if got := IsAuthErrorCode(tc.code); got != tc.want {
			t.Errorf("IsAuthErrorCode(%d) = %v, want %v", tc.code, got, tc.want)
		}
	}
}
