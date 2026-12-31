package ezapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// API routes are relative to axios baseURL getBasePath()+"/api" (src/consts/api.ts:1,
	// src/lib/services.ts:249). Client.BaseURL is the server origin without "/api"
	// (e.g. http://127.0.0.1:18081), so full URLs are
	// {BaseURL}/api/v1/... as verified below.
	AddTransactionPath      = "/api/v1/transactions/add.json"                   // POST: cmd/webserver.go:271,323,404, src/lib/services.ts:699 ('v1/transactions/add.json')
	UploadPicturePath       = "/api/v1/transaction/pictures/upload.json"        // POST: cmd/webserver.go:425, src/lib/services.ts:812
	RemoveUnusedPicturePath = "/api/v1/transaction/pictures/remove_unused.json" // POST: cmd/webserver.go:426, src/lib/services.ts:820

	defaultHTTPTimeout = 60 * time.Second
)

// API is the exact 3-method write client surface (P05 / C08 / C09).
// Implementations MUST NOT automatically retry unknown-outcome requests.
type API interface {
	AddTransaction(ctx context.Context, finalPayload []byte, utcOffsetMinutes int) Result
	UploadPicture(ctx context.Context, ext string, data []byte, clientSessionID string) Result
	RemoveUnusedPicture(ctx context.Context, pictureIDs []string) Result
}

var _ API = (*Client)(nil)

// Client is the HTTP client for ezbookkeeping backend write APIs.
//
// Concurrency: methods do not mutate Client fields or the shared HTTPClient struct
// (when Transport override or default timeout is needed, a shallow copy of HTTPClient
// is made), so a Client may be used from multiple goroutines as long as callers do not
// concurrently reassign exported struct fields.
type Client struct {
	BaseURL          string // e.g. "http://127.0.0.1:18081" (trailing '/' trimmed by NewClient and before requests)
	APIToken         string // Bearer token; Authorization header set when non-empty
	HTTPClient       *http.Client
	Transport        http.RoundTripper // optional RoundTripper override (for tests / proxies)
	UtcOffsetMinutes int               // minutes offset for X-Timezone-Offset on UploadPicture / RemoveUnusedPicture (default 0; AddTransaction uses its utcOffsetMinutes argument)
}

// NewClient constructs a Client with default HTTP timeout 60s and UtcOffsetMinutes=0
// (deterministic for tests; set UtcOffsetMinutes explicitly if local offset is desired).
func NewClient(baseURL, apiToken string) *Client {
	return &Client{
		BaseURL:          strings.TrimRight(baseURL, "/"),
		APIToken:         apiToken,
		HTTPClient:       &http.Client{Timeout: defaultHTTPTimeout},
		UtcOffsetMinutes: 0,
	}
}

// httpClient returns a non-nil *http.Client honoring Transport and timeout defaults
// without mutating a shared c.HTTPClient:
//   - nil HTTPClient -> &http.Client{Transport: c.Transport (or nil=DefaultTransport), Timeout: 60s}
//   - non-nil HTTPClient with Transport set or Timeout<=0 -> shallow copy with c.Transport
//     applied (when non-nil) and Timeout defaulted to 60s when <=0.
func (c *Client) httpClient() *http.Client {
	if c.HTTPClient == nil {
		return &http.Client{Transport: c.Transport, Timeout: defaultHTTPTimeout}
	}
	if c.Transport == nil && c.HTTPClient.Timeout > 0 {
		return c.HTTPClient
	}
	hc := *c.HTTPClient
	if c.Transport != nil {
		hc.Transport = c.Transport
	}
	if hc.Timeout <= 0 {
		hc.Timeout = defaultHTTPTimeout
	}
	return &hc
}

func (c *Client) baseURL() string {
	return strings.TrimRight(c.BaseURL, "/")
}

// AddTransaction POSTs finalPayload byte-for-byte to {BaseURL}/api/v1/transactions/add.json
// with Content-Type: application/json, Authorization: Bearer <APIToken> (when APIToken!="")
// and X-Timezone-Offset: strconv.Itoa(utcOffsetMinutes).
//
// It never mutates finalPayload, never adds query parameters, and NEVER sets
// disableDuplicateSubmissionCheck or any dedup-bypass parameter (P05 red line).
func (c *Client) AddTransaction(ctx context.Context, finalPayload []byte, utcOffsetMinutes int) Result {
	return c.post(ctx, c.baseURL()+AddTransactionPath, "application/json", finalPayload, utcOffsetMinutes)
}

// UploadPicture POSTs multipart/form-data to {BaseURL}/api/v1/transaction/pictures/upload.json.
//   - File field name is "picture" with filename "picture.<cleanExt>" (ext strips leading dots,
//     lowercased; empty ext defaults to "jpg"). Verified:
//     src/lib/services.ts:812-814 posts formData key "picture" + "clientSessionId";
//     pkg/api/transaction_pictures.go:51 reads form.File["picture"], :68-72 extracts extension
//     via utils.GetFileNameExtension (dot stripped, pkg/utils/io.go:119-127) and checks
//     GetImageContentType (allowed: jpg, jpeg, png, gif, webp — pkg/utils/io.go:10-16), :84 reads
//     form.Value["clientSessionId"].
//   - clientSessionId form field is ALWAYS written (even when empty string) via multipart Writer.
//   - X-Timezone-Offset uses c.UtcOffsetMinutes; Authorization: Bearer <APIToken> when non-empty.
//   - Content-Type uses writer.FormDataContentType() AFTER writer.Close() (proper boundary).
func (c *Client) UploadPicture(ctx context.Context, ext string, data []byte, clientSessionID string) Result {
	cleanExt := cleanPictureExt(ext)

	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)

	fw, err := writer.CreateFormFile("picture", "picture."+cleanExt)
	if err != nil {
		return Classify(0, nil, err, false)
	}
	if _, err := fw.Write(data); err != nil {
		return Classify(0, nil, err, false)
	}
	if err := writer.WriteField("clientSessionId", clientSessionID); err != nil {
		return Classify(0, nil, err, false)
	}
	if err := writer.Close(); err != nil {
		return Classify(0, nil, err, false)
	}

	return c.post(ctx, c.baseURL()+UploadPicturePath, writer.FormDataContentType(), buf.Bytes(), c.UtcOffsetMinutes)
}

// RemoveUnusedPicture POSTs {"id":"<pictureID>"} (id is a JSON STRING per
// TransactionPictureUnusedDeleteRequest `json:"id,string" binding:"required,min=1"`,
// pkg/models/transaction_picture_info.go:24-26 — NOT {pictureIds:[...]}) once per non-empty ID
// to {BaseURL}/api/v1/transaction/pictures/remove_unused.json (src/lib/services.ts:819-821).
//
// Upstream deletes only rows matching uid AND deleted=false AND transaction_id=0 and otherwise
// returns 400 ErrTransactionPictureNotFound (211001) (pkg/services/transaction_pictures.go:246-251).
//
// Aggregation policy:
//   - Empty pictureIDs (or all empty strings): zero HTTP calls, returns Result{Outcome: OutcomeSuccess, StatusCode: 200}.
//   - Stops on FIRST non-success Result (OutcomeFailed / OutcomeUnknown) and returns it immediately,
//     so the caller learns cleanup had an issue and can retry remaining IDs later (note: IDs already
//     soft-deleted in earlier calls would return 211001 on a blind re-send, so callers should pass only
//     IDs still known to be unused).
//   - If all succeed, returns the LAST successful Result (Outcome=OutcomeSuccess, StatusCode=200, RawBody
//     of last response). Requests are strictly sequential (never parallel).
func (c *Client) RemoveUnusedPicture(ctx context.Context, pictureIDs []string) Result {
	last := Result{Outcome: OutcomeSuccess, StatusCode: http.StatusOK}
	sent := 0

	for _, id := range pictureIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		body, err := json.Marshal(map[string]string{"id": id})
		if err != nil {
			return Classify(0, nil, err, false)
		}
		res := c.post(ctx, c.baseURL()+RemoveUnusedPicturePath, "application/json", body, c.UtcOffsetMinutes)
		sent++
		if res.Outcome != OutcomeSuccess {
			return res
		}
		last = res
	}

	if sent == 0 {
		return Result{Outcome: OutcomeSuccess, StatusCode: http.StatusOK}
	}
	return last
}

func (c *Client) post(ctx context.Context, url string, contentType string, body []byte, utcOffsetMinutes int) Result {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return Classify(0, nil, err, isTimeoutError(err))
	}
	req.Header.Set("Content-Type", contentType)
	if c.APIToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIToken)
	}
	req.Header.Set("X-Timezone-Offset", strconv.Itoa(utcOffsetMinutes))

	resp, err := c.httpClient().Do(req)
	if err != nil {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		return Classify(0, nil, err, isTimeoutError(err))
	}
	defer resp.Body.Close()

	respBody, readErr := io.ReadAll(resp.Body)
	if readErr != nil {
		return Classify(resp.StatusCode, respBody, readErr, isTimeoutError(readErr))
	}

	return Classify(resp.StatusCode, respBody, nil, false)
}

func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return true
	}
	return false
}

func cleanPictureExt(ext string) string {
	e := strings.ToLower(strings.TrimSpace(ext))
	e = strings.TrimLeft(e, ".")
	for i := 0; i < len(e); i++ {
		b := e[i]
		if (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') {
			continue
		}
		return "jpg"
	}
	if e == "" {
		return "jpg"
	}
	return e
}
