package s3

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

const (
	// DefaultRootPrefix is the default bucket root prefix applied by Client.
	DefaultRootPrefix = "ebk-sync/v1"
	// DefaultHTTPTimeout is the default timeout on the internal http.Client.
	DefaultHTTPTimeout = 60 * time.Second
)

// ErrNotFound is returned (wrapped) by GetObject when S3 responds with HTTP 404.
// Test with errors.Is(err, ErrNotFound).
var ErrNotFound = errors.New("s3: object not found")

// HTTPError describes a non-2xx S3 response (except statuses handled specially,
// such as GetObject 404 -> ErrNotFound and DeleteObject 404 -> nil).
// Snippet is a short whitespace-collapsed body excerpt with credentials redacted.
type HTTPError struct {
	Op         string
	StatusCode int
	Snippet    string
}

func (e *HTTPError) Error() string {
	if e.Snippet == "" {
		return fmt.Sprintf("s3: %s failed with HTTP status %d", e.Op, e.StatusCode)
	}
	return fmt.Sprintf("s3: %s failed with HTTP status %d: %s", e.Op, e.StatusCode, e.Snippet)
}

// ObjectInfo describes one S3 object returned by ListObjects. Key is always a
// relative key with <rootPrefix>/ stripped; Size is in bytes.
type ObjectInfo struct {
	Key  string `xml:"Key"`
	Size int64  `xml:"Size"`
	ETag string `xml:"ETag"`
}

// API is the minimal S3 interface used by daemon business logic and fakes.
// All keys (and prefixes and startAfterRel) are RELATIVE keys without rootPrefix.
type API interface {
	PutObject(ctx context.Context, relKey string, body []byte, contentType string) (etag string, err error)
	GetObject(ctx context.Context, relKey string) (body []byte, err error)
	DeleteObject(ctx context.Context, relKey string) error
	ListObjects(ctx context.Context, relPrefix string, startAfterRel string) ([]ObjectInfo, error)
}

var _ API = (*Client)(nil)

// Config configures NewClient.
type Config struct {
	// Endpoint may be a URL ("https://s3.example.com" or with a base path such as
	// "https://host/s3/") or a bare domain ("s3.example.com", defaulting to https,
	// or http for bare loopback hosts). Must not contain query, fragment or userinfo.
	Endpoint string
	Region   string // default "us-east-1" if empty
	Bucket   string // S3 bucket (space) name, required
	// Credentials (required, non-empty).
	AccessKey    string
	SecretKey    string
	SessionToken string // optional STS token; sent as signed x-amz-security-token

	// RootPrefix is prepended as <RootPrefix>/<relKey> inside Client.
	// Default "ebk-sync/v1"; leading/trailing '/' are trimmed.
	RootPrefix string

	// UsePathStyle defaults to true in NewClient. Because Go bools default to
	// false, to mirror an external config bool (e.g. YAML usePathStyle defaulting
	// to true) do:
	//   c, err := s3.NewClient(cfgS3)  // cfgS3.UsePathStyle left false
	//   c.UsePathStyle = cfgYAML.UsePathStyle
	// or pass VirtualHostStyle: true / VirtualHostStyle: !cfgYAML.UsePathStyle here.
	UsePathStyle        bool
	VirtualHostStyle    bool // when true, overrides UsePathStyle to false
	UseMarkerPagination bool // use "marker" instead of "continuation-token" on pages >= 2

	Service string // default "s3"

	// HTTPClient is optional; when nil a fresh &http.Client{Timeout: Timeout} is
	// created (Timeout defaults to 60s).
	HTTPClient *http.Client
	Timeout    time.Duration
	// Now is an optional clock for deterministic signatures/tests (default time.Now).
	Now func() time.Time
}

// Client is a small SigV4 S3 HTTP client. It never issues HeadBucket, CreateBucket,
// POST or HEAD requests. Construct with NewClient or NewClientWithHTTP.
type Client struct {
	Endpoint     string
	Region       string
	Bucket       string
	AccessKey    string
	SecretKey    string
	SessionToken string

	RootPrefix          string
	UsePathStyle        bool
	UseMarkerPagination bool
	Service             string
	HTTPClient          *http.Client
	Now                 func() time.Time
}

// NewClient validates cfg and returns a *Client with path-style, rootPrefix
// "ebk-sync/v1", region (if omitted) "us-east-1", service "s3" and a 60s http.Client.
func NewClient(cfg Config) (*Client, error) {
	u, err := normalizeEndpointURL(cfg.Endpoint)
	if err != nil {
		return nil, err
	}
	u.Path = strings.TrimRight(u.Path, "/")
	if u.Path == "" {
		u.RawPath = ""
	} else {
		u.RawPath = encodePath(u.Path)
	}

	if cfg.Bucket == "" || strings.TrimSpace(cfg.Bucket) != cfg.Bucket || strings.Contains(cfg.Bucket, "/") {
		return nil, errors.New("s3: bucket must be non-empty, trimmed and contain no '/'")
	}
	if cfg.AccessKey == "" || cfg.SecretKey == "" {
		return nil, errors.New("s3: access key and secret key are required")
	}

	root := strings.Trim(cfg.RootPrefix, "/")
	if root == "" {
		root = DefaultRootPrefix
	}
	region := cfg.Region
	if region == "" {
		region = defaultS3Region
	}
	service := cfg.Service
	if service == "" {
		service = defaultS3Service
	}
	usePathStyle := true
	if cfg.VirtualHostStyle {
		usePathStyle = false
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultHTTPTimeout
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: timeout}
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}

	return &Client{
		Endpoint:            u.String(),
		Region:              region,
		Bucket:              cfg.Bucket,
		AccessKey:           cfg.AccessKey,
		SecretKey:           cfg.SecretKey,
		SessionToken:        cfg.SessionToken,
		RootPrefix:          root,
		UsePathStyle:        usePathStyle,
		UseMarkerPagination: cfg.UseMarkerPagination,
		Service:             service,
		HTTPClient:          hc,
		Now:                 now,
	}, nil
}

// NewClientWithHTTP is like NewClient but uses the supplied *http.Client when non-nil.
func NewClientWithHTTP(cfg Config, httpClient *http.Client) (*Client, error) {
	c, err := NewClient(cfg)
	if err != nil {
		return nil, err
	}
	if httpClient != nil {
		c.HTTPClient = httpClient
	}
	return c, nil
}

func normalizeEndpointURL(raw string) (*url.URL, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("s3: endpoint is required")
	}
	if !strings.Contains(s, "://") {
		scheme := "https"
		hostPart := s
		if i := strings.IndexByte(hostPart, '/'); i >= 0 {
			hostPart = hostPart[:i]
		}
		lowerHost := strings.ToLower(hostPart)
		if strings.HasPrefix(lowerHost, "localhost:") || lowerHost == "localhost" ||
			strings.HasPrefix(lowerHost, "127.") || strings.HasPrefix(lowerHost, "[::1]") {
			scheme = "http"
		}
		s = scheme + "://" + s
	}
	u, err := url.Parse(s)
	if err != nil {
		return nil, errors.New("s3: invalid endpoint URL")
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("s3: endpoint must have http(s) scheme and a host")
	}
	if u.User != nil {
		return nil, errors.New("s3: endpoint must not contain userinfo")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("s3: endpoint must not contain query or fragment")
	}
	return u, nil
}

func (c *Client) rootPrefix() string {
	return strings.Trim(c.RootPrefix, "/")
}

// fullKey maps a relative key to the bucket-level object key <rootPrefix>/<relKey>.
func (c *Client) fullKey(relKey string) string {
	rp := c.rootPrefix()
	rel := strings.TrimLeft(relKey, "/")
	if rp == "" {
		return rel
	}
	if rel == "" {
		return rp
	}
	return rp + "/" + rel
}

// listPrefix maps a relative list prefix to the bucket-level S3 prefix query.
// Empty or "/" relPrefix lists under <rootPrefix>/.
func (c *Client) listPrefix(relPrefix string) string {
	rp := c.rootPrefix()
	if relPrefix == "" || relPrefix == "/" {
		if rp == "" {
			return ""
		}
		return rp + "/"
	}
	rel := strings.TrimLeft(relPrefix, "/")
	if rp == "" {
		return rel
	}
	return rp + "/" + rel
}

func (c *Client) stripRoot(fullKey string) string {
	rp := c.rootPrefix()
	if rp == "" {
		return fullKey
	}
	return strings.TrimPrefix(fullKey, rp+"/")
}

func (c *Client) newRequest(ctx context.Context, method, fullKey string, isList bool, query url.Values, body []byte, contentType string) (*http.Request, error) {
	u, err := normalizeEndpointURL(c.Endpoint)
	if err != nil {
		return nil, err
	}
	if c.Bucket == "" {
		return nil, errors.New("s3: bucket is required")
	}
	scheme, host := u.Scheme, u.Host
	basePath := strings.TrimRight(u.Path, "/")

	var path string
	if c.UsePathStyle {
		path = basePath + "/" + c.Bucket
		if !isList {
			path += "/" + fullKey
		}
	} else {
		host = c.Bucket + "." + host
		if isList {
			path = basePath
			if path == "" {
				path = "/"
			}
		} else {
			path = basePath + "/" + fullKey
		}
	}

	encodedPath := encodePath(path)
	uOut := &url.URL{
		Scheme:   scheme,
		Host:     host,
		Path:     path,
		RawPath:  encodedPath,
		RawQuery: encodeQueryValues(query),
	}
	if uOut.Path == "" {
		uOut.Path = "/"
	}

	req, err := http.NewRequestWithContext(ctx, method, uOut.String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	now := time.Now()
	if c.Now != nil {
		now = c.Now()
	}
	if err := signRequestV4(req, body, c.AccessKey, c.SecretKey, c.SessionToken, c.Region, c.Service, now); err != nil {
		return nil, err
	}
	return req, nil
}

func (c *Client) httpClient() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: DefaultHTTPTimeout}
}

func (c *Client) redactSecrets(s string) string {
	for _, secret := range []string{c.SecretKey, c.SessionToken, c.AccessKey} {
		if secret != "" {
			s = strings.ReplaceAll(s, secret, "***")
		}
	}
	return s
}

func (c *Client) statusError(op string, resp *http.Response) error {
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	snippet := normalizeHeaderValue(string(raw))
	runes := []rune(snippet)
	if len(runes) > 256 {
		snippet = string(runes[:256]) + "..."
	} else {
		snippet = string(runes)
	}
	snippet = c.redactSecrets(snippet)
	return &HTTPError{Op: op, StatusCode: resp.StatusCode, Snippet: snippet}
}

// PutObject uploads body to <rootPrefix>/<relKey>. Content-Type is set ONLY when
// contentType != "", and signing covers exactly the headers sent. ETag is the
// raw ETag response header value (typically quoted).
func (c *Client) PutObject(ctx context.Context, relKey string, body []byte, contentType string) (string, error) {
	req, err := c.newRequest(ctx, http.MethodPut, c.fullKey(relKey), false, nil, body, contentType)
	if err != nil {
		return "", err
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return "", fmt.Errorf("s3: PutObject transport failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", c.statusError("PutObject", resp)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	return resp.Header.Get("ETag"), nil
}

// GetObject downloads <rootPrefix>/<relKey>. HTTP 404 returns an error matching
// errors.Is(err, ErrNotFound).
func (c *Client) GetObject(ctx context.Context, relKey string) ([]byte, error) {
	req, err := c.newRequest(ctx, http.MethodGet, c.fullKey(relKey), false, nil, nil, "")
	if err != nil {
		return nil, err
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return nil, fmt.Errorf("s3: GetObject transport failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		return nil, fmt.Errorf("%w: s3: GetObject status 404", ErrNotFound)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, c.statusError("GetObject", resp)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("s3: GetObject read body failed: %w", err)
	}
	return data, nil
}

// DeleteObject deletes <rootPrefix>/<relKey>. HTTP 200, 204 and 404 all return nil.
func (c *Client) DeleteObject(ctx context.Context, relKey string) error {
	req, err := c.newRequest(ctx, http.MethodDelete, c.fullKey(relKey), false, nil, nil, "")
	if err != nil {
		return err
	}
	resp, err := c.httpClient().Do(req)
	if err != nil {
		return fmt.Errorf("s3: DeleteObject transport failed: %w", err)
	}
	defer resp.Body.Close()

	if (resp.StatusCode >= 200 && resp.StatusCode < 300) || resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		return nil
	}
	return c.statusError("DeleteObject", resp)
}

type listBucketResultXML struct {
	IsTruncated           string       `xml:"IsTruncated"`
	NextContinuationToken string       `xml:"NextContinuationToken"`
	NextMarker            string       `xml:"NextMarker"`
	Contents              []ObjectInfo `xml:"Contents"`
}

func parseIsTruncated(s string) bool {
	t := strings.TrimSpace(s)
	return strings.EqualFold(t, "true") || t == "1"
}

// ListObjects lists ALL pages of <rootPrefix>/<relPrefix> (or <rootPrefix>/ when
// relPrefix is "" or "/") and returns relative keys with <rootPrefix>/ stripped,
// sorted by Key. startAfterRel, when non-empty, is converted to its bucket-level
// key and sent as start-after on the FIRST request only. Pagination uses
// continuation-token (URL-encoded per RFC 3986) until IsTruncated is false, with
// NextMarker/marker fallback support. Never calls HeadBucket or CreateBucket.
func (c *Client) ListObjects(ctx context.Context, relPrefix string, startAfterRel string) ([]ObjectInfo, error) {
	prefix := c.listPrefix(relPrefix)
	markerMode := c.UseMarkerPagination
	var cursor string // token/marker for pages >= 2
	usedCursors := make(map[string]struct{})

	all := make([]ObjectInfo, 0)
	for page := 0; ; page++ {
		q := make(url.Values, 4)
		q.Set("list-type", "2")
		q.Set("prefix", prefix)
		if page == 0 {
			if startAfterRel != "" {
				q.Set("start-after", c.fullKey(startAfterRel))
			}
		} else if markerMode {
			q.Set("marker", cursor)
		} else {
			q.Set("continuation-token", cursor)
		}

		req, err := c.newRequest(ctx, http.MethodGet, "", true, q, nil, "")
		if err != nil {
			return nil, err
		}
		resp, err := c.httpClient().Do(req)
		if err != nil {
			return nil, fmt.Errorf("s3: ListObjects transport failed: %w", err)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			err := c.statusError("ListObjects", resp)
			resp.Body.Close()
			return nil, err
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 128<<20))
		resp.Body.Close()
		if err != nil {
			return nil, fmt.Errorf("s3: ListObjects read body failed: %w", err)
		}

		// encoding/xml matches local element names regardless of the S3 default
		// namespace URI or namespace prefix on tags.
		var parsed listBucketResultXML
		if err := xml.Unmarshal(raw, &parsed); err != nil {
			return nil, fmt.Errorf("s3: ListObjects invalid XML: %w", err)
		}

		for _, obj := range parsed.Contents {
			all = append(all, ObjectInfo{
				Key:  c.stripRoot(obj.Key),
				Size: obj.Size,
				ETag: obj.ETag,
			})
		}

		if !parseIsTruncated(parsed.IsTruncated) {
			break
		}

		next := parsed.NextContinuationToken
		nextIsMarker := false
		if next == "" && parsed.NextMarker != "" {
			next = parsed.NextMarker
			nextIsMarker = true
		}
		if next == "" {
			return nil, errors.New("s3: ListObjects truncated response has neither NextContinuationToken nor NextMarker")
		}
		if _, seen := usedCursors[next]; seen {
			return nil, errors.New("s3: ListObjects pagination cursor did not advance")
		}
		usedCursors[next] = struct{}{}
		cursor = next
		if markerMode || nextIsMarker {
			markerMode = true
		}
	}

	sort.SliceStable(all, func(i, j int) bool { return all[i].Key < all[j].Key })
	return all, nil
}
