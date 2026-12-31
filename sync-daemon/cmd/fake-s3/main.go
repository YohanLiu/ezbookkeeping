// Command fake-s3 is a minimal in-memory S3 HTTP server for offline-sync E2E tests.
// It binds loopback only, serves path-style requests for a single pre-configured
// bucket (it never creates buckets), forces small pagination pages to exercise
// multi-page LIST, verifies AWS SigV4 signatures, and exposes loopback-only test
// control endpoints under /__control/.
package main

import (
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultAddr       = "127.0.0.1:0"
	defaultPageSize   = 2
	defaultBucket     = "test-bucket"
	defaultAccessKey  = "test-ak"
	defaultSecretKey  = "test-sk"
	productionPort    = 8081
	s3Namespace       = "http://s3.amazonaws.com/doc/2006-03-01/"
	continuationToken = "key:"
	maxBodyBytes      = 512 << 20 // 512 MiB safety cap for test uploads
)

type objectEntry struct {
	data        []byte
	etag        string
	contentType string
	modTime     time.Time
}

type fakeS3Server struct {
	mu          sync.RWMutex
	objects     map[string]objectEntry
	bucket      string
	pageSize    int
	accessKey   string
	secretKey   string
	disableAuth bool
}

type listContentsXML struct {
	Key          string `xml:"Key"`
	LastModified string `xml:"LastModified"`
	ETag         string `xml:"ETag"`
	Size         int    `xml:"Size"`
	StorageClass string `xml:"StorageClass"`
}

type listBucketResultXML struct {
	XMLName               xml.Name          `xml:"ListBucketResult"`
	Xmlns                 string            `xml:"xmlns,attr"`
	Name                  string            `xml:"Name"`
	Prefix                string            `xml:"Prefix"`
	StartAfter            string            `xml:"StartAfter,omitempty"`
	NextContinuationToken string            `xml:"NextContinuationToken,omitempty"`
	NextMarker            string            `xml:"NextMarker,omitempty"`
	MaxKeys               int               `xml:"MaxKeys"`
	KeyCount              int               `xml:"KeyCount"`
	IsTruncated           bool              `xml:"IsTruncated"`
	Contents              []listContentsXML `xml:"Contents"`
}

type s3ErrorXML struct {
	XMLName xml.Name `xml:"Error"`
	Code    string   `xml:"Code"`
	Message string   `xml:"Message"`
	Key     string   `xml:"Key,omitempty"`
}

func writeXML(w http.ResponseWriter, status int, v any) {
	raw, err := xml.Marshal(v)
	if err != nil {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code></Error>`)
		return
	}
	body := append([]byte(xml.Header), raw...)
	body = append(body, '\n')
	w.Header().Set("Content-Type", "application/xml")
	w.Header().Set("Content-Length", fmt.Sprint(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func writeS3Error(w http.ResponseWriter, status int, code, msg, key string) {
	writeXML(w, status, s3ErrorXML{Code: code, Message: msg, Key: key})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", fmt.Sprint(len(raw)))
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func isLoopbackHost(host string) bool {
	h := strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func (s *fakeS3Server) handleControl(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/__control/clear":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "use POST"})
			return
		}
		s.mu.Lock()
		s.objects = make(map[string]objectEntry)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "/__control/list":
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "use GET"})
			return
		}
		prefix := r.URL.Query().Get("prefix")
		s.mu.RLock()
		keys := make([]string, 0)
		for k := range s.objects {
			if strings.HasPrefix(k, prefix) {
				keys = append(keys, k)
			}
		}
		s.mu.RUnlock()
		sort.Strings(keys)
		writeJSON(w, http.StatusOK, map[string]any{"keys": keys, "count": len(keys)})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "unknown control endpoint"})
	}
}

func etagMatches(headerValue, etag string, exists bool) bool {
	headerValue = strings.TrimSpace(headerValue)
	if headerValue == "" {
		return false
	}
	if headerValue == "*" {
		return exists
	}
	for _, part := range strings.Split(headerValue, ",") {
		part = strings.TrimSpace(part)
		part = strings.TrimPrefix(part, "W/")
		if part == etag {
			return true
		}
	}
	return false
}

func (s *fakeS3Server) handleList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if lt := q.Get("list-type"); lt != "2" {
		writeS3Error(w, http.StatusBadRequest, "InvalidRequest", "only list-type=2 is supported", "")
		return
	}
	prefix := q.Get("prefix")
	startAfter := q.Get("start-after")
	cursorParam := q.Get("continuation-token")
	markerMode := false
	if cursorParam == "" && q.Get("marker") != "" {
		cursorParam = q.Get("marker")
		markerMode = true
	}
	afterKey := ""
	if cursorParam != "" {
		afterKey = strings.TrimPrefix(cursorParam, continuationToken)
	}

	s.mu.RLock()
	keys := make([]string, 0)
	meta := make(map[string]objectEntry)
	for k, entry := range s.objects {
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		if startAfter != "" && k <= startAfter {
			continue
		}
		if afterKey != "" && k <= afterKey {
			continue
		}
		keys = append(keys, k)
		meta[k] = entry
	}
	pageSize := s.pageSize
	s.mu.RUnlock()

	sort.Strings(keys)
	pageCount := len(keys)
	if pageCount > pageSize {
		pageCount = pageSize
	}
	truncated := pageCount < len(keys)

	contents := make([]listContentsXML, 0, pageCount)
	for _, k := range keys[:pageCount] {
		entry := meta[k]
		contents = append(contents, listContentsXML{
			Key:          k,
			LastModified: entry.modTime.UTC().Format(time.RFC3339),
			ETag:         entry.etag,
			Size:         len(entry.data),
			StorageClass: "STANDARD",
		})
	}

	res := listBucketResultXML{
		Xmlns:       s3Namespace,
		Name:        s.bucket,
		Prefix:      prefix,
		StartAfter:  startAfter,
		MaxKeys:     pageSize,
		KeyCount:    len(contents),
		IsTruncated: truncated,
		Contents:    contents,
	}
	if truncated && pageCount > 0 {
		lastKey := keys[pageCount-1]
		if markerMode {
			res.NextMarker = lastKey
		} else {
			res.NextContinuationToken = continuationToken + lastKey
		}
	}
	writeXML(w, http.StatusOK, res)
}

func (s *fakeS3Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/__control/") {
		s.handleControl(w, r)
		return
	}

	rootPath := "/" + s.bucket
	if r.URL.Path == rootPath || r.URL.Path == rootPath+"/" {
		if r.Method == http.MethodGet && r.URL.Query().Has("list-type") {
			s.handleList(w, r)
			return
		}
		writeS3Error(w, http.StatusBadRequest, "InvalidRequest", "bucket root only supports GET list-type=2 (buckets are never created)", "")
		return
	}

	objPrefix := rootPath + "/"
	if !strings.HasPrefix(r.URL.Path, objPrefix) {
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "the specified bucket does not exist", "")
		return
	}
	key := strings.TrimPrefix(r.URL.Path, objPrefix)
	if key == "" {
		writeS3Error(w, http.StatusBadRequest, "InvalidKey", "object key must not be empty", "")
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		writeS3Error(w, http.StatusBadRequest, "IncompleteBody", "failed to read request body", key)
		return
	}

	if !s.disableAuth {
		status, code, msg := verifySigV4(r, body, s.accessKey, s.secretKey)
		if status != 0 {
			writeS3Error(w, status, code, msg, key)
			return
		}
	}

	switch r.Method {
	case http.MethodPut:
		ifMatch := r.Header.Get("If-Match")
		ifNoneMatch := r.Header.Get("If-None-Match")
		s.mu.Lock()
		existing, exists := s.objects[key]
		if ifMatch != "" && (!exists || !etagMatches(ifMatch, existing.etag, exists)) {
			s.mu.Unlock()
			writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "If-Match precondition failed", key)
			return
		}
		if ifNoneMatch != "" && exists && etagMatches(ifNoneMatch, existing.etag, true) {
			s.mu.Unlock()
			writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "If-None-Match precondition failed", key)
			return
		}
		sum := md5.Sum(body)
		etag := `"` + hex.EncodeToString(sum[:]) + `"`
		contentType := r.Header.Get("Content-Type")
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		copied := append([]byte(nil), body...)
		s.objects[key] = objectEntry{
			data:        copied,
			etag:        etag,
			contentType: contentType,
			modTime:     time.Now(),
		}
		s.mu.Unlock()

		w.Header().Set("ETag", etag)
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		s.mu.RLock()
		entry, exists := s.objects[key]
		s.mu.RUnlock()
		if !exists {
			writeS3Error(w, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.", key)
			return
		}
		if inm := r.Header.Get("If-None-Match"); inm != "" && etagMatches(inm, entry.etag, true) {
			w.Header().Set("ETag", entry.etag)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", entry.contentType)
		w.Header().Set("ETag", entry.etag)
		w.Header().Set("Content-Length", fmt.Sprint(len(entry.data)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(entry.data)

	case http.MethodDelete:
		s.mu.Lock()
		delete(s.objects, key)
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)

	default:
		writeS3Error(w, http.StatusMethodNotAllowed, "MethodNotAllowed", "method not supported by fake-s3", key)
	}
}

// ---- AWS Signature Version 4 verification (stdlib only) ----

const upperHexChars = "0123456789ABCDEF"

func rfc3986Encode(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '.' || c == '_' || c == '~' {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(upperHexChars[c>>4])
			b.WriteByte(upperHexChars[c&0x0f])
		}
	}
	return b.String()
}

func canonicalQueryString(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	type kv struct{ k, v string }
	pairs := make([]kv, 0)
	for _, part := range strings.Split(rawQuery, "&") {
		if part == "" {
			continue
		}
		rawK, rawV, _ := strings.Cut(part, "=")
		k, err := url.QueryUnescape(rawK)
		if err != nil {
			k = rawK
		}
		v, err := url.QueryUnescape(rawV)
		if err != nil {
			v = rawV
		}
		pairs = append(pairs, kv{k: rfc3986Encode(k), v: rfc3986Encode(v)})
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	joined := make([]string, 0, len(pairs))
	for _, p := range pairs {
		joined = append(joined, p.k+"="+p.v)
	}
	return strings.Join(joined, "&")
}

func normalizeHeaderValue(v string) string {
	return strings.Join(strings.Fields(v), " ")
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key, data []byte) []byte {
	m := hmac.New(sha256.New, key)
	_, _ = m.Write(data)
	return m.Sum(nil)
}

func deriveSigningKey(secretKey, dateStamp, region, service string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secretKey), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte(service))
	return hmacSHA256(kService, []byte("aws4_request"))
}

// verifySigV4 returns (status, code, message) on failure; status == 0 means OK.
func verifySigV4(r *http.Request, body []byte, accessKey, secretKey string) (int, string, string) {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	const algoPrefix = "AWS4-HMAC-SHA256"
	if !strings.HasPrefix(auth, algoPrefix) {
		return http.StatusForbidden, "AccessDenied", "missing or unsupported Authorization header (expected AWS4-HMAC-SHA256)"
	}
	fields := strings.Split(strings.TrimSpace(strings.TrimPrefix(auth, algoPrefix)), ",")
	parsed := make(map[string]string, 3)
	for _, f := range fields {
		k, v, ok := strings.Cut(strings.TrimSpace(f), "=")
		if ok {
			parsed[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	credential, signedHeadersField, signatureHex := parsed["Credential"], parsed["SignedHeaders"], parsed["Signature"]
	if credential == "" || signedHeadersField == "" || signatureHex == "" {
		return http.StatusForbidden, "AccessDenied", "Authorization header missing Credential, SignedHeaders or Signature"
	}

	credParts := strings.Split(credential, "/")
	if len(credParts) != 5 || credParts[4] != "aws4_request" {
		return http.StatusForbidden, "AuthorizationHeaderMalformed", "malformed credential scope"
	}
	if accessKey != "" && credParts[0] != accessKey {
		return http.StatusForbidden, "InvalidAccessKeyId", "access key id does not match configured access key"
	}
	dateStamp, region, service := credParts[1], credParts[2], credParts[3]

	amzDate := strings.TrimSpace(r.Header.Get("x-amz-date"))
	if amzDate == "" || len(amzDate) < 8 || amzDate[:8] != dateStamp {
		return http.StatusForbidden, "AccessDenied", "x-amz-date missing or inconsistent with credential date"
	}

	payloadHash := sha256Hex(body)
	if hdrHash := strings.TrimSpace(r.Header.Get("x-amz-content-sha256")); hdrHash != "" && hdrHash != "UNSIGNED-PAYLOAD" {
		if !strings.EqualFold(hdrHash, payloadHash) {
			return http.StatusBadRequest, "XAmzContentSHA256Mismatch", "x-amz-content-sha256 does not match body bytes"
		}
	}

	canonicalURI := r.URL.EscapedPath()
	if canonicalURI == "" {
		canonicalURI = "/"
	}
	if !strings.HasPrefix(canonicalURI, "/") {
		canonicalURI = "/" + canonicalURI
	}

	var cb strings.Builder
	names := strings.Split(signedHeadersField, ";")
	for _, rawName := range names {
		name := strings.ToLower(strings.TrimSpace(rawName))
		if name == "" {
			continue
		}
		var val string
		if name == "host" {
			val = r.Host
			if val == "" {
				val = r.Header.Get("Host")
			}
		} else {
			val = strings.Join(r.Header.Values(name), ",")
		}
		cb.WriteString(name + ":" + normalizeHeaderValue(val) + "\n")
	}

	canonicalRequest := strings.Join([]string{
		r.Method,
		canonicalURI,
		canonicalQueryString(r.URL.RawQuery),
		cb.String(),
		signedHeadersField,
		payloadHash,
	}, "\n")

	scope := strings.Join(credParts[1:], "/")
	stringToSign := strings.Join([]string{
		algoPrefix,
		amzDate,
		scope,
		sha256Hex([]byte(canonicalRequest)),
	}, "\n")

	signingKey := deriveSigningKey(secretKey, dateStamp, region, service)
	expectedSig := hex.EncodeToString(hmacSHA256(signingKey, []byte(stringToSign)))
	if !hmac.Equal([]byte(strings.ToLower(signatureHex)), []byte(expectedSig)) {
		return http.StatusForbidden, "SignatureDoesNotMatch", "The request signature we calculated does not match the signature you provided"
	}
	return 0, "", ""
}

func main() {
	fs := flag.NewFlagSet("fake-s3", flag.ExitOnError)
	addrFlag := fs.String("addr", defaultAddr, "loopback listen address (host:port), port 0 for ephemeral")
	portFlag := fs.Int("port", 0, "optional port override (0 keeps --addr port unless explicitly set)")
	pageSizeFlag := fs.Int("page-size", defaultPageSize, "max keys per LIST page (default 2 to force multi-page LIST)")
	bucketFlag := fs.String("bucket", defaultBucket, "single bucket name served (never created dynamically)")
	accessKeyFlag := fs.String("access-key", defaultAccessKey, "expected SigV4 access key")
	secretKeyFlag := fs.String("secret-key", defaultSecretKey, "expected SigV4 secret key")
	disableAuthFlag := fs.Bool("disable-auth", false, "skip SigV4 verification (test-only)")
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(os.Args[1:]); err != nil {
		os.Exit(2)
	}

	portExplicit := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "port" {
			portExplicit = true
		}
	})

	host, portStr, err := net.SplitHostPort(*addrFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake-s3: invalid --addr %q: %v\n", *addrFlag, err)
		os.Exit(2)
	}
	if !isLoopbackHost(host) {
		fmt.Fprintf(os.Stderr, "fake-s3: refusing non-loopback bind host %q (only 127.0.0.1/localhost/::1 allowed)\n", host)
		os.Exit(2)
	}
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	if portExplicit {
		if *portFlag < 0 || *portFlag > 65535 {
			fmt.Fprintf(os.Stderr, "fake-s3: invalid --port %d\n", *portFlag)
			os.Exit(2)
		}
		portStr = fmt.Sprint(*portFlag)
	}
	if portStr == "8081" {
		fmt.Fprintf(os.Stderr, "fake-s3: refusing production port %d\n", productionPort)
		os.Exit(2)
	}
	if *pageSizeFlag < 1 {
		fmt.Fprintf(os.Stderr, "fake-s3: --page-size must be >= 1, got %d\n", *pageSizeFlag)
		os.Exit(2)
	}
	if *bucketFlag == "" || strings.Contains(*bucketFlag, "/") {
		fmt.Fprintf(os.Stderr, "fake-s3: invalid --bucket %q\n", *bucketFlag)
		os.Exit(2)
	}

	ln, err := net.Listen("tcp", net.JoinHostPort(host, portStr))
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake-s3: listen failed: %v\n", err)
		os.Exit(1)
	}
	actualHost, actualPortStr, err := net.SplitHostPort(ln.Addr().String())
	if err != nil || actualPortStr == "8081" {
		_ = ln.Close()
		fmt.Fprintln(os.Stderr, "fake-s3: refusing to run on unexpected or production listener address")
		os.Exit(1)
	}
	actualPort := 0
	_, _ = fmt.Sscan(actualPortStr, &actualPort)

	srv := &fakeS3Server{
		objects:     make(map[string]objectEntry),
		bucket:      *bucketFlag,
		pageSize:    *pageSizeFlag,
		accessKey:   *accessKeyFlag,
		secretKey:   *secretKeyFlag,
		disableAuth: *disableAuthFlag,
	}

	httpServer := &http.Server{
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}

	info := map[string]any{
		"port": actualPort,
		"url":  "http://" + net.JoinHostPort(actualHost, actualPortStr),
	}
	line, _ := json.Marshal(info)
	_, _ = os.Stdout.Write(append(line, '\n'))

	if err := httpServer.Serve(ln); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "fake-s3: serve error: %v\n", err)
		os.Exit(1)
	}
}
