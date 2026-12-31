package s3

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

const (
	sigV4Algorithm   = "AWS4-HMAC-SHA256"
	sigV4Terminator  = "aws4_request"
	defaultS3Service = "s3"
	defaultS3Region  = "us-east-1"
)

const upperHex = "0123456789ABCDEF"

func isUnreservedByte(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
		c == '-' || c == '_' || c == '.' || c == '~'
}

// uriEncode implements strict RFC 3986 percent-encoding (uppercase hex, no '+'
// for space). When encodeSlash is false, '/' bytes are kept literal.
func uriEncode(s string, encodeSlash bool) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isUnreservedByte(c) || (c == '/' && !encodeSlash) {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(upperHex[c>>4])
			b.WriteByte(upperHex[c&0x0f])
		}
	}
	return b.String()
}

// encodePath encodes each path segment separately per RFC 3986 while keeping
// '/' separators (and leading/trailing empty segments) intact. It never
// collapses double slashes or dot segments.
func encodePath(path string) string {
	if path == "" {
		return "/"
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	parts := strings.Split(path, "/")
	for i := range parts {
		parts[i] = uriEncode(parts[i], true)
	}
	return strings.Join(parts, "/")
}

type queryPair struct {
	key   string
	value string
}

func sortAndJoinQueryPairs(pairs []queryPair) string {
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].key != pairs[j].key {
			return pairs[i].key < pairs[j].key
		}
		return pairs[i].value < pairs[j].value
	})
	encoded := make([]string, 0, len(pairs))
	for _, p := range pairs {
		encoded = append(encoded, p.key+"="+p.value)
	}
	return strings.Join(encoded, "&")
}

// encodeQueryValues RFC 3986-encodes and sorts query parameters by encoded key,
// then encoded value (unlike url.Values.Encode it encodes space as %20, never +).
func encodeQueryValues(values url.Values) string {
	pairs := make([]queryPair, 0, len(values))
	for k, vs := range values {
		ek := uriEncode(k, true)
		if len(vs) == 0 {
			pairs = append(pairs, queryPair{key: ek, value: ""})
			continue
		}
		for _, v := range vs {
			pairs = append(pairs, queryPair{key: ek, value: uriEncode(v, true)})
		}
	}
	return sortAndJoinQueryPairs(pairs)
}

// canonicalQueryString decodes an existing RawQuery and re-encodes it per AWS
// SigV4 canonical query rules (so sorting on the wire matches signing).
func canonicalQueryString(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	parts := strings.Split(rawQuery, "&")
	pairs := make([]queryPair, 0, len(parts))
	for _, part := range parts {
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
		pairs = append(pairs, queryPair{key: uriEncode(k, true), value: uriEncode(v, true)})
	}
	return sortAndJoinQueryPairs(pairs)
}

func normalizeHeaderValue(v string) string {
	return strings.Join(strings.Fields(v), " ")
}

// canonicalHeadersV4 signs host, explicit content-type/content-md5 (when
// non-empty) and every x-amz-* header actually set on req.
func canonicalHeadersV4(req *http.Request) (canonical string, signedList string) {
	type headerEntry struct {
		name  string
		value string
	}
	entries := []headerEntry{}
	host := req.Host
	if host == "" {
		host = req.URL.Host
	}
	if host == "" {
		host = req.Header.Get("Host")
	}
	entries = append(entries, headerEntry{name: "host", value: normalizeHeaderValue(host)})

	for k, values := range req.Header {
		lk := strings.ToLower(k)
		if lk == "host" || lk == "authorization" || lk == "content-length" || lk == "user-agent" || lk == "accept-encoding" {
			continue
		}
		if lk == "content-type" || lk == "content-md5" || strings.HasPrefix(lk, "x-amz-") {
			if len(values) == 0 {
				continue
			}
			joined := strings.Join(values, ",")
			if (lk == "content-type" || lk == "content-md5") && strings.TrimSpace(joined) == "" {
				continue
			}
			entries = append(entries, headerEntry{name: lk, value: normalizeHeaderValue(joined)})
		}
	}

	sort.Slice(entries, func(i, j int) bool { return entries[i].name < entries[j].name })
	var cb strings.Builder
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		cb.WriteString(e.name)
		cb.WriteByte(':')
		cb.WriteString(e.value)
		cb.WriteByte('\n')
		names = append(names, e.name)
	}
	return cb.String(), strings.Join(names, ";")
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key, data []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(data)
	return m.Sum(nil)
}

// deriveSigningKey computes the SigV4 HMAC-SHA256 chain:
// HMAC(HMAC(HMAC(HMAC("AWS4"+secret, date), region), service), "aws4_request").
func deriveSigningKey(secretKey, dateStamp, region, service string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secretKey), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte(service))
	return hmacSHA256(kService, []byte(sigV4Terminator))
}

func signatureFor(canonicalRequest, amzDate, dateStamp, region, service, secretKey string) (scope, signature string) {
	scope = strings.Join([]string{dateStamp, region, service, sigV4Terminator}, "/")
	stringToSign := strings.Join([]string{
		sigV4Algorithm,
		amzDate,
		scope,
		sha256Hex([]byte(canonicalRequest)),
	}, "\n")
	signature = hex.EncodeToString(hmacSHA256(deriveSigningKey(secretKey, dateStamp, region, service), []byte(stringToSign)))
	return scope, signature
}

// signRequestV4 mutates req in place to carry exact RFC 3986 RawPath/RawQuery,
// Host, x-amz-date, x-amz-content-sha256 and Authorization, and signs the exact
// bytes in payload (which must be the exact body bytes that will be sent).
func signRequestV4(req *http.Request, payload []byte, accessKey, secretKey, sessionToken, region, service string, now time.Time) error {
	if req == nil || req.URL == nil {
		return errors.New("s3: cannot sign nil request or URL")
	}
	if req.Header == nil {
		req.Header = make(http.Header)
	}
	if region == "" {
		region = defaultS3Region
	}
	if service == "" {
		service = defaultS3Service
	}

	utcNow := now.UTC()
	amzDate := utcNow.Format("20060102T150405Z")
	dateStamp := utcNow.Format("20060102")
	payloadHash := sha256Hex(payload)

	req.Header.Set("x-amz-content-sha256", payloadHash)
	req.Header.Set("x-amz-date", amzDate)
	if sessionToken != "" {
		req.Header.Set("x-amz-security-token", sessionToken)
	}

	p := req.URL.Path
	if p == "" {
		p = "/"
	} else if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	encodedPath := encodePath(p)
	req.URL.Path = p
	req.URL.RawPath = encodedPath
	req.URL.RawQuery = canonicalQueryString(req.URL.RawQuery)

	if req.Host == "" {
		req.Host = req.URL.Host
	}

	canonicalHeaders, signedHeaders := canonicalHeadersV4(req)
	canonicalURI := req.URL.EscapedPath()
	if canonicalURI == "" {
		canonicalURI = "/"
	}
	canonicalRequest := strings.Join([]string{
		req.Method,
		canonicalURI,
		req.URL.RawQuery,
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	}, "\n")

	scope, signature := signatureFor(canonicalRequest, amzDate, dateStamp, region, service, secretKey)
	authorization := sigV4Algorithm +
		" Credential=" + accessKey + "/" + scope +
		", SignedHeaders=" + signedHeaders +
		", Signature=" + signature
	req.Header.Set("Authorization", authorization)
	return nil
}
