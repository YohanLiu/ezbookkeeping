package s3

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	testBucket = "example-bucket"
	testAK     = "AKIAIOSFODNN7EXAMPLE"
	testSK     = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"
	testRegion = "cn-south-1"
)

// ---- Independent test-only SigV4 reference implementation (stdlib only) ----

func testHMAC(key []byte, data string) []byte {
	h := hmac.New(sha256.New, key)
	_, _ = h.Write([]byte(data))
	return h.Sum(nil)
}

func testRFC3986(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			_, _ = fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func testCanonicalQuery(raw string) string {
	if raw == "" {
		return ""
	}
	type kv struct{ k, v string }
	var items []kv
	for _, part := range strings.Split(raw, "&") {
		if part == "" {
			continue
		}
		rk, rv, _ := strings.Cut(part, "=")
		k, err1 := url.QueryUnescape(rk)
		v, err2 := url.QueryUnescape(rv)
		if err1 != nil || err2 != nil {
			continue
		}
		items = append(items, kv{testRFC3986(k), testRFC3986(v)})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].k != items[j].k {
			return items[i].k < items[j].k
		}
		return items[i].v < items[j].v
	})
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.k + "=" + it.v
	}
	return strings.Join(out, "&")
}

// verifyWireSigV4 independently validates an HTTP request received by a server
// using r.RequestURI's raw wire path/query, r.Host and actual received body.
func verifyWireSigV4(r *http.Request, body []byte, ak, sk, region, service string) error {
	auth := r.Header.Get("Authorization")
	const prefix = "AWS4-HMAC-SHA256 "
	if !strings.HasPrefix(auth, prefix) {
		return fmt.Errorf("bad Authorization scheme: %q", auth)
	}
	fields := strings.Split(strings.TrimPrefix(auth, prefix), ", ")
	if len(fields) != 3 {
		return fmt.Errorf("expected 3 Authorization fields, got %d", len(fields))
	}
	credField, ok1 := strings.CutPrefix(fields[0], "Credential=")
	shField, ok2 := strings.CutPrefix(fields[1], "SignedHeaders=")
	sigHex, ok3 := strings.CutPrefix(fields[2], "Signature=")
	if !ok1 || !ok2 || !ok3 {
		return fmt.Errorf("malformed Authorization fields: %v", fields)
	}
	credParts := strings.Split(credField, "/")
	if len(credParts) != 5 {
		return fmt.Errorf("malformed credential scope: %q", credField)
	}
	if credParts[0] != ak {
		return fmt.Errorf("credential access key mismatch")
	}
	if credParts[2] != region || credParts[3] != service || credParts[4] != "aws4_request" {
		return fmt.Errorf("credential scope mismatch: %q", credField)
	}

	amzDate := r.Header.Get("x-amz-date")
	if len(amzDate) != 16 || amzDate[8] != 'T' || !strings.HasSuffix(amzDate, "Z") || amzDate[:8] != credParts[1] {
		return fmt.Errorf("bad x-amz-date %q vs scope date %q", amzDate, credParts[1])
	}

	payloadHash := r.Header.Get("x-amz-content-sha256")
	actualBodySum := sha256.Sum256(body)
	if payloadHash != hex.EncodeToString(actualBodySum[:]) {
		return fmt.Errorf("x-amz-content-sha256 does not match received body")
	}

	names := strings.Split(shField, ";")
	if !sort.StringsAreSorted(names) {
		return fmt.Errorf("SignedHeaders not sorted: %q", shField)
	}
	sawHost, sawDate, sawHash := false, false, false
	var ch strings.Builder
	for _, name := range names {
		if name == "host" {
			sawHost = true
		}
		if name == "x-amz-date" {
			sawDate = true
		}
		if name == "x-amz-content-sha256" {
			sawHash = true
		}
		var v string
		if name == "host" {
			v = r.Host
		} else {
			v = strings.Join(r.Header.Values(name), ",")
		}
		v = strings.Join(strings.Fields(v), " ")
		ch.WriteString(name + ":" + v + "\n")
	}
	if !sawHost || !sawDate || !sawHash {
		return fmt.Errorf("SignedHeaders missing required s3 headers: %q", shField)
	}
	if r.Header.Get("x-amz-security-token") != "" {
		found := false
		for _, n := range names {
			if n == "x-amz-security-token" {
				found = true
			}
		}
		if !found {
			return fmt.Errorf("x-amz-security-token sent but not signed")
		}
	}

	rawPath, rawQuery, _ := strings.Cut(r.RequestURI, "?")
	if rawPath == "" || !strings.HasPrefix(rawPath, "/") {
		return fmt.Errorf("bad raw path in RequestURI %q", r.RequestURI)
	}
	for i := 0; i < len(rawPath); i++ {
		if rawPath[i] <= 0x20 || rawPath[i] >= 0x7f {
			return fmt.Errorf("wire path contains unencoded byte at %d in %q", i, rawPath)
		}
	}

	canonicalRequest := strings.Join([]string{
		r.Method,
		rawPath,
		testCanonicalQuery(rawQuery),
		ch.String(),
		shField,
		payloadHash,
	}, "\n")

	scope := strings.Join(credParts[1:], "/")
	crSum := sha256.Sum256([]byte(canonicalRequest))
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		hex.EncodeToString(crSum[:]),
	}, "\n")

	kDate := testHMAC([]byte("AWS4"+sk), credParts[1])
	kRegion := testHMAC(kDate, credParts[2])
	kService := testHMAC(kRegion, credParts[3])
	kSigning := testHMAC(kService, "aws4_request")
	expectedSig := hex.EncodeToString(testHMAC(kSigning, stringToSign))
	if !hmac.Equal([]byte(expectedSig), []byte(sigHex)) {
		return fmt.Errorf("signature mismatch: canonicalRequest=%q", canonicalRequest)
	}
	return nil
}

func guardNoHeadOrCreate(t *testing.T, w http.ResponseWriter, r *http.Request) bool {
	t.Helper()
	if r.Method == http.MethodHead || r.Method == http.MethodPost {
		t.Errorf("forbidden request received: %s %s", r.Method, r.RequestURI)
		http.Error(w, "forbidden", http.StatusMethodNotAllowed)
		return false
	}
	return true
}

func assertLoopbackServer(t *testing.T, srv *httptest.Server) {
	t.Helper()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse server URL: %v", err)
	}
	host, portStr, err := net.SplitHostPort(u.Host)
	if err != nil {
		t.Fatalf("split server host port: %v", err)
	}
	ip := net.ParseIP(host)
	port, _ := strconv.Atoi(portStr)
	if ip == nil || !ip.IsLoopback() || port == 8081 {
		t.Fatalf("refusing non-loopback or production-port test server: %s", u.Host)
	}
}

func TestSigV4KnownVectors(t *testing.T) {
	t.Run("published derive signing key vector", func(t *testing.T) {
		got := hex.EncodeToString(deriveSigningKey(
			"wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215", "us-east-1", "iam"))
		const want = "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d"
		if got != want {
			t.Fatalf("derived key mismatch:\n got %s\nwant %s", got, want)
		}
	})

	t.Run("AWS official get-vanilla signature", func(t *testing.T) {
		cr := "GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n" +
			"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
		scope, sig := signatureFor(cr, "20150830T123600Z", "20150830", "us-east-1", "service", testSK)
		if scope != "20150830/us-east-1/service/aws4_request" {
			t.Fatalf("unexpected scope %q", scope)
		}
		const wantSig = "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
		if sig != wantSig {
			t.Fatalf("get-vanilla signature mismatch:\n got %s\nwant %s", sig, wantSig)
		}
	})

	t.Run("S3 PUT unicode path special query and explicit content type", func(t *testing.T) {
		u := &url.URL{
			Scheme:   "https",
			Host:     "example-bucket.s3.cn-south-1.qiniucs.com",
			Path:     "/example-bucket/ebk-sync/v1/changes/中 +.txt",
			RawQuery: "prefix=ebk-sync%2Fv1%2Fa%2B%2Fb%3D%20z&list-type=2", // unsorted input
		}
		req := &http.Request{Method: http.MethodPut, URL: u, Header: make(http.Header), Host: u.Host}
		req.Header.Set("Content-Type", "application/json")
		now := time.Date(2026, 12, 30, 12, 30, 45, 0, time.UTC)
		if err := signRequestV4(req, []byte(`{"hello":"world"}`), testAK, testSK, "", testRegion, "s3", now); err != nil {
			t.Fatalf("signRequestV4: %v", err)
		}

		const wantPath = "/example-bucket/ebk-sync/v1/changes/%E4%B8%AD%20%2B.txt"
		const wantQuery = "list-type=2&prefix=ebk-sync%2Fv1%2Fa%2B%2Fb%3D%20z"
		const wantPayloadHash = "93a23971a914e5eacbf0a8d25154cda309c3c1c72fbb9914d47c60f3cb681588"
		const wantAuth = "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261230/cn-south-1/s3/aws4_request, " +
			"SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, " +
			"Signature=cffbe1a22710851b3c1a5cd86b72ef560394d6648c5d72eae0e4000f505c0716"

		if got := req.URL.EscapedPath(); got != wantPath {
			t.Errorf("EscapedPath:\n got %q\nwant %q", got, wantPath)
		}
		if got := req.Header.Get("x-amz-content-sha256"); got != wantPayloadHash {
			t.Errorf("payload hash: got %q want %q", got, wantPayloadHash)
		}
		if got := req.URL.RawQuery; got != wantQuery {
			t.Errorf("RawQuery:\n got %q\nwant %q", got, wantQuery)
		}
		if got := req.Header.Get("x-amz-date"); got != "20261230T123045Z" {
			t.Errorf("x-amz-date: got %q", got)
		}
		if got := req.Header.Get("Authorization"); got != wantAuth {
			t.Errorf("Authorization:\n got %s\nwant %s", got, wantAuth)
		}
		// Cross-check with independent verifier logic on a simulated wire request.
		req.RequestURI = req.URL.RequestURI()
		if err := verifyWireSigV4(req, []byte(`{"hello":"world"}`), testAK, testSK, testRegion, "s3"); err != nil {
			t.Fatalf("independent verify failed: %v", err)
		}
	})

	t.Run("empty body GET hash and session token", func(t *testing.T) {
		req := &http.Request{
			Method: http.MethodGet,
			URL:    &url.URL{Scheme: "https", Host: "s3.example.test", Path: "/b/k"},
			Header: make(http.Header),
		}
		now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.FixedZone("plus8", 8*3600))
		if err := signRequestV4(req, nil, testAK, testSK, "tok-123", "us-east-1", "s3", now); err != nil {
			t.Fatal(err)
		}
		if got := req.Header.Get("x-amz-content-sha256"); got != "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" {
			t.Fatalf("empty GET sha256: %q", got)
		}
		// UTC conversion from +8h midnight-ish: 2026-01-01 19:04:05Z.
		if got := req.Header.Get("x-amz-date"); got != "20260101T190405Z" {
			t.Fatalf("UTC x-amz-date conversion: %q", got)
		}
		if got := req.Header.Get("x-amz-security-token"); got != "tok-123" {
			t.Fatalf("session token header: %q", got)
		}
		if !strings.Contains(req.Header.Get("Authorization"), "x-amz-security-token") {
			t.Fatalf("session token not in SignedHeaders: %q", req.Header.Get("Authorization"))
		}
	})
}

func TestListObjectsThreePagesPaginationAndEncoding(t *testing.T) {
	tokens := []string{
		"tok+1/part=2==",
		"token three: +/=%?&",
	}
	type seenReq struct {
		method     string
		path       string
		requestURI string
		query      url.Values
	}
	var mu sync.Mutex
	var seen []seenReq

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !guardNoHeadOrCreate(t, w, r) {
			return
		}
		body, _ := io.ReadAll(r.Body)
		if err := verifyWireSigV4(r, body, testAK, testSK, testRegion, "s3"); err != nil {
			t.Errorf("server SigV4 verify failed: %v", err)
			http.Error(w, "signature mismatch", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet || r.URL.Path != "/"+testBucket {
			t.Errorf("unexpected list request target: %s %s", r.Method, r.RequestURI)
			http.Error(w, "bad target", http.StatusBadRequest)
			return
		}

		mu.Lock()
		seen = append(seen, seenReq{
			method:     r.Method,
			path:       r.URL.Path,
			requestURI: r.RequestURI,
			query:      r.URL.Query(),
		})
		n := len(seen)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/xml")
		switch n {
		case 1:
			q := r.URL.Query()
			if got := q.Get("list-type"); got != "2" {
				t.Errorf("page1 list-type=%q", got)
			}
			if got := q.Get("prefix"); got != "custom-root/misc/" {
				t.Errorf("page1 prefix=%q", got)
			}
			if got := q.Get("start-after"); got != "custom-root/misc/start after.json" {
				t.Errorf("page1 start-after=%q", got)
			}
			if !strings.Contains(r.RequestURI, "start-after=custom-root%2Fmisc%2Fstart%20after.json") {
				t.Errorf("page1 raw start-after not RFC3986 encoded: %s", r.RequestURI)
			}
			if _, has := q["continuation-token"]; has {
				t.Errorf("page1 unexpectedly has continuation-token")
			}
			_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>example-bucket</Name><Prefix>custom-root/misc/</Prefix><IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok+1/part=2==</NextContinuationToken>
  <Contents><Key>custom-root/misc/alpha.txt</Key><Size>11</Size><ETag>"e1"</ETag></Contents>
  <Contents><Key>custom-root/misc/bravo.txt</Key><Size>22</Size></Contents>
</ListBucketResult>`)
		case 2:
			q := r.URL.Query()
			if got := q.Get("continuation-token"); got != tokens[0] {
				t.Errorf("page2 decoded token=%q want %q", got, tokens[0])
			}
			_, rawQuery, _ := strings.Cut(r.RequestURI, "?")
			if strings.Contains(rawQuery, "+") {
				t.Errorf("raw query contains literal '+' instead of %%2B: %s", rawQuery)
			}
			if !strings.Contains(r.RequestURI, "continuation-token=tok%2B1%2Fpart%3D2%3D%3D") {
				t.Errorf("page2 continuation-token encoding wrong: %s", r.RequestURI)
			}
			if _, has := q["start-after"]; has {
				t.Errorf("start-after must ONLY appear on first request, found on page 2: %s", r.RequestURI)
			}
			// Prefixed namespace XML to verify namespace-tolerant parsing.
			_, _ = io.WriteString(w, `<s3:ListBucketResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/">
  <s3:IsTruncated>true</s3:IsTruncated>
  <s3:NextContinuationToken>token three: +/=%?&amp;</s3:NextContinuationToken>
  <s3:Contents><s3:Key>custom-root/misc/charlie &amp; &lt;delta&gt;.txt</s3:Key><s3:Size>33</s3:Size></s3:Contents>
  <s3:Contents><s3:Key>custom-root/misc/delta+space here.txt</s3:Key><s3:Size>44</s3:Size></s3:Contents>
</s3:ListBucketResult>`)
		case 3:
			q := r.URL.Query()
			if got := q.Get("continuation-token"); got != tokens[1] {
				t.Errorf("page3 decoded token=%q want %q", got, tokens[1])
			}
			if !strings.Contains(r.RequestURI, "continuation-token="+testRFC3986(tokens[1])) {
				t.Errorf("page3 continuation-token not RFC3986 encoded: %s", r.RequestURI)
			}
			for _, esc := range []string{"%2B", "%2F", "%3D", "%20", "%26", "%3F"} {
				if !strings.Contains(r.RequestURI, esc) {
					t.Errorf("page3 RequestURI missing %s: %s", esc, r.RequestURI)
				}
			}
			if _, has := q["start-after"]; has {
				t.Errorf("start-after must NOT appear on page 3: %s", r.RequestURI)
			}
			_, _ = io.WriteString(w, `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>false</IsTruncated>
  <Contents><Key>custom-root/misc/中文-final.txt</Key><Size>55</Size></Contents>
</ListBucketResult>`)
		default:
			t.Errorf("unexpected extra list page request #%d: %s", n, r.RequestURI)
			_, _ = io.WriteString(w, `<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`)
		}
	}))
	defer srv.Close()
	assertLoopbackServer(t, srv)

	c, err := NewClient(Config{
		Endpoint:   srv.URL,
		Region:     testRegion,
		Bucket:     testBucket,
		AccessKey:  testAK,
		SecretKey:  testSK,
		RootPrefix: "custom-root/",
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	c.HTTPClient = srv.Client()

	var api API = c
	objs, err := api.ListObjects(context.Background(), "misc/", "misc/start after.json")
	if err != nil {
		t.Fatalf("ListObjects: %v", err)
	}

	want := []ObjectInfo{
		{Key: "misc/alpha.txt", Size: 11, ETag: `"e1"`},
		{Key: "misc/bravo.txt", Size: 22},
		{Key: "misc/charlie & <delta>.txt", Size: 33},
		{Key: "misc/delta+space here.txt", Size: 44},
		{Key: "misc/中文-final.txt", Size: 55},
	}
	if !reflect.DeepEqual(objs, want) {
		t.Fatalf("merged objects mismatch:\n got %#v\nwant %#v", objs, want)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 3 {
		t.Fatalf("expected exactly 3 GET page requests, got %d", len(seen))
	}
	for i, s := range seen {
		if s.method != http.MethodGet {
			t.Errorf("request %d method = %s", i, s.method)
		}
		if strings.HasPrefix(s.path, "/"+testBucket+"/") || s.path == "/" {
			t.Errorf("list request hit object/root path instead of bucket list path: %s", s.path)
		}
	}
}

func TestListObjectsRootPrefixHandlingAndPaginationEdgeCases(t *testing.T) {
	t.Run("empty and slash relPrefix list under root and strip root", func(t *testing.T) {
		var prefixes []string
		var mu sync.Mutex
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !guardNoHeadOrCreate(t, w, r) {
				return
			}
			if err := verifyWireSigV4(r, nil, testAK, testSK, testRegion, "s3"); err != nil {
				t.Errorf("sigv4: %v", err)
				http.Error(w, "forbidden", 403)
				return
			}
			mu.Lock()
			prefixes = append(prefixes, r.URL.Query().Get("prefix"))
			mu.Unlock()
			_, _ = io.WriteString(w, `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>ebk-sync/v1/manifest.json</Key><Size>9</Size></Contents></ListBucketResult>`)
		}))
		defer srv.Close()

		c, err := NewClient(Config{Endpoint: srv.URL, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK, Region: testRegion})
		if err != nil {
			t.Fatal(err)
		}
		if DefaultRootPrefix != "ebk-sync/v1" || c.RootPrefix != "ebk-sync/v1" {
			t.Fatalf("default RootPrefix = %q (DefaultRootPrefix=%q)", c.RootPrefix, DefaultRootPrefix)
		}
		for _, rp := range []string{"", "/"} {
			objs, err := c.ListObjects(context.Background(), rp, "")
			if err != nil {
				t.Fatal(err)
			}
			if len(objs) != 1 || objs[0].Key != "manifest.json" || objs[0].Size != 9 {
				t.Fatalf("root list objs = %#v", objs)
			}
		}
		mu.Lock()
		defer mu.Unlock()
		if !reflect.DeepEqual(prefixes, []string{"ebk-sync/v1/", "ebk-sync/v1/"}) {
			t.Fatalf("prefix query values = %q", prefixes)
		}
	})

	t.Run("marker pagination via config and NextMarker fallback", func(t *testing.T) {
		cases := []struct {
			name              string
			useMarkerConfig   bool
			page1NextContTok  string
			page1NextMarker   string
			wantPage2QueryKey string
			wantPage2Token    string
		}{
			{
				name:            "explicit marker mode uses NextContinuationToken value as marker",
				useMarkerConfig: true, page1NextContTok: "cont-1+2/=", page1NextMarker: "",
				wantPage2QueryKey: "marker", wantPage2Token: "cont-1+2/=",
			},
			{
				name:            "automatic fallback to NextMarker when continuation token missing",
				useMarkerConfig: false, page1NextContTok: "", page1NextMarker: "mark/9+8=",
				wantPage2QueryKey: "marker", wantPage2Token: "mark/9+8=",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				var mu sync.Mutex
				var queries []url.Values
				var rawURIs []string
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if !guardNoHeadOrCreate(t, w, r) {
						return
					}
					if err := verifyWireSigV4(r, nil, testAK, testSK, testRegion, "s3"); err != nil {
						t.Errorf("sigv4: %v", err)
						http.Error(w, "forbidden", 403)
						return
					}
					mu.Lock()
					queries = append(queries, r.URL.Query())
					rawURIs = append(rawURIs, r.RequestURI)
					n := len(queries)
					mu.Unlock()
					if n == 1 {
						_, _ = fmt.Fprintf(w, `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>%s</NextContinuationToken><NextMarker>%s</NextMarker><Contents><Key>ebk-sync/v1/a</Key><Size>1</Size></Contents></ListBucketResult>`, xmlEscape(tc.page1NextContTok), xmlEscape(tc.page1NextMarker))
						return
					}
					_, _ = io.WriteString(w, `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>ebk-sync/v1/b</Key><Size>2</Size></Contents></ListBucketResult>`)
				}))
				defer srv.Close()

				c, err := NewClient(Config{
					Endpoint: srv.URL, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK, Region: testRegion,
					UseMarkerPagination: tc.useMarkerConfig,
				})
				if err != nil {
					t.Fatal(err)
				}
				objs, err := c.ListObjects(context.Background(), "", "a")
				if err != nil {
					t.Fatalf("ListObjects: %v", err)
				}
				if len(objs) != 2 || objs[0].Key != "a" || objs[1].Key != "b" {
					t.Fatalf("objs = %#v", objs)
				}
				mu.Lock()
				defer mu.Unlock()
				if len(queries) != 2 {
					t.Fatalf("expected 2 requests, got %d", len(queries))
				}
				q2 := queries[1]
				if got := q2.Get(tc.wantPage2QueryKey); got != tc.wantPage2Token {
					t.Fatalf("page2 %s=%q want %q", tc.wantPage2QueryKey, got, tc.wantPage2Token)
				}
				if _, has := q2[tc.wantPage2QueryKey]; !has {
					t.Fatalf("page2 missing key %s", tc.wantPage2QueryKey)
				}
				otherKey := "marker"
				if tc.wantPage2QueryKey == "marker" {
					otherKey = "continuation-token"
				}
				if _, has := q2[otherKey]; has {
					t.Errorf("page2 unexpectedly has %s", otherKey)
				}
				if _, has := q2["start-after"]; has {
					t.Errorf("start-after must not appear on page 2")
				}
				if !strings.Contains(rawURIs[1], tc.wantPage2QueryKey+"="+testRFC3986(tc.wantPage2Token)) {
					t.Errorf("page2 raw query not RFC3986 encoded: %s", rawURIs[1])
				}
			})
		}
	})

	t.Run("truncated without advancing cursor errors instead of hanging", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				http.Error(w, "bad method", 405)
				return
			}
			_, _ = io.WriteString(w, `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>`)
		}))
		defer srv.Close()
		c, err := NewClient(Config{Endpoint: srv.URL, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, err = c.ListObjects(ctx, "", "")
		if err == nil || errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected non-advancing cursor error, got %v", err)
		}
	})

	t.Run("truncated with missing next token errors", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, `<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>`)
		}))
		defer srv.Close()
		c, _ := NewClient(Config{Endpoint: srv.URL, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK})
		if _, err := c.ListObjects(context.Background(), "", ""); err == nil {
			t.Fatal("expected error for truncated response without next token")
		}
	})

	t.Run("list non-2xx and invalid XML return errors", func(t *testing.T) {
		mode := "status"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if mode == "status" {
				w.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(w, `<Error><Code>AccessDenied</Code><Message>denied</Message></Error>`)
				return
			}
			_, _ = io.WriteString(w, `<ListBucketResult><unclosed>`)
		}))
		defer srv.Close()
		c, _ := NewClient(Config{Endpoint: srv.URL, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK})
		_, err := c.ListObjects(context.Background(), "x", "")
		var httpErr *HTTPError
		if !errors.As(err, &httpErr) || httpErr.StatusCode != http.StatusForbidden || !strings.Contains(err.Error(), "AccessDenied") {
			t.Fatalf("expected HTTPError 403 with snippet, got %v", err)
		}
		mode = "xml"
		if _, err := c.ListObjects(context.Background(), "x", ""); err == nil {
			t.Fatal("expected XML parse error")
		}
	})
}

func xmlEscape(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	return r.Replace(s)
}

type mockOnlyFourMethods struct{}

func (mockOnlyFourMethods) PutObject(ctx context.Context, relKey string, body []byte, contentType string) (string, error) {
	return "", nil
}
func (mockOnlyFourMethods) GetObject(ctx context.Context, relKey string) ([]byte, error) {
	return nil, nil
}
func (mockOnlyFourMethods) DeleteObject(ctx context.Context, relKey string) error { return nil }
func (mockOnlyFourMethods) ListObjects(ctx context.Context, relPrefix, startAfter string) ([]ObjectInfo, error) {
	return nil, nil
}

func TestAPIInterfaceHasExactFourMethods(t *testing.T) {
	// Compile-time proof that downstream 4-method fakes satisfy s3.API.
	var api API = mockOnlyFourMethods{}
	if api == nil {
		t.Fatal("nil API")
	}
}

func TestPutGetDeleteOverHTTPWithServerSideSigV4(t *testing.T) {
	type captured struct {
		method      string
		requestURI  string
		path        string
		contentType string
		hasCTHeader bool
	}
	var mu sync.Mutex
	objects := make(map[string][]byte)
	putCount := make(map[string]int)
	var allReqs []captured

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead || r.Method == http.MethodPost || (r.URL.Path == "/"+testBucket && r.Method != http.MethodGet) {
			t.Errorf("forbidden bucket-management or HEAD request: %s %s", r.Method, r.RequestURI)
			http.Error(w, "forbidden", http.StatusMethodNotAllowed)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if err := verifyWireSigV4(r, body, testAK, testSK, testRegion, "s3"); err != nil {
			t.Errorf("SigV4 verification failed for %s %s: %v", r.Method, r.RequestURI, err)
			http.Error(w, "bad signature", http.StatusForbidden)
			return
		}

		_, hasCT := r.Header["Content-Type"]
		mu.Lock()
		allReqs = append(allReqs, captured{
			method: r.Method, requestURI: r.RequestURI, path: r.URL.Path,
			contentType: r.Header.Get("Content-Type"), hasCTHeader: hasCT,
		})
		mu.Unlock()

		if strings.Contains(r.URL.Path, "/fault500") {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = fmt.Fprintf(w, `<Error><Message>server-exploded secret=%s</Message></Error>`, testSK)
			return
		}
		if strings.Contains(r.URL.Path, "/fault403") {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `<Error><Code>AccessDenied</Code></Error>`)
			return
		}

		switch r.Method {
		case http.MethodPut:
			mu.Lock()
			objects[r.URL.Path] = append([]byte(nil), body...)
			putCount[r.URL.Path]++
			mu.Unlock()
			w.Header().Set("ETag", `"etag-`+strconv.Itoa(len(body))+`"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			mu.Lock()
			data, ok := objects[r.URL.Path]
			mu.Unlock()
			if !ok {
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>`)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodDelete:
			mu.Lock()
			_, existed := objects[r.URL.Path]
			delete(objects, r.URL.Path)
			mu.Unlock()
			if !existed || strings.Contains(r.URL.Path, "force404") {
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code></Error>`)
				return
			}
			if strings.Contains(r.URL.Path, "return200") {
				w.WriteHeader(http.StatusOK)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			http.Error(w, "unsupported method", http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()
	assertLoopbackServer(t, srv)

	c, err := NewClient(Config{
		Endpoint: srv.URL, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK, Region: testRegion,
		Now: func() time.Time { return time.Date(2026, 12, 31, 8, 9, 10, 0, time.UTC) },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	c.HTTPClient = srv.Client()
	fresh, err := NewClient(Config{Endpoint: srv.URL, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK})
	if err != nil {
		t.Fatal(err)
	}
	if fresh.HTTPClient == nil || fresh.HTTPClient.Timeout != DefaultHTTPTimeout || DefaultHTTPTimeout != 60*time.Second {
		t.Fatalf("default HTTPClient timeout not 60s: %#v", fresh.HTTPClient)
	}

	var api API = c
	ctx := context.Background()
	relKey := "changes/test + 中文.json"
	fullPath := "/" + testBucket + "/" + DefaultRootPrefix + "/changes/test%20%2B%20%E4%B8%AD%E6%96%87.json"

	etag1, err := api.PutObject(ctx, relKey, []byte("first"), "application/json")
	if err != nil || etag1 != `"etag-5"` {
		t.Fatalf("first PUT etag=%q err=%v", etag1, err)
	}
	etag2, err := api.PutObject(ctx, relKey, []byte(`{"v":2}`), "application/json")
	if err != nil || etag2 != `"etag-7"` {
		t.Fatalf("second PUT etag=%q err=%v", etag2, err)
	}

	got, err := api.GetObject(ctx, relKey)
	if err != nil || !bytes.Equal(got, []byte(`{"v":2}`)) {
		t.Fatalf("GetObject after overwrite got %q err=%v", got, err)
	}

	// PUT without contentType must NOT send a Content-Type header at all.
	noCTKey := "manifest.json"
	if _, err := api.PutObject(ctx, noCTKey, []byte(`{"v":1}`), ""); err != nil {
		t.Fatalf("PUT without content-type: %v", err)
	}

	mu.Lock()
	// objects/putCount are keyed by decoded r.URL.Path.
	if got := putCount["/"+testBucket+"/"+DefaultRootPrefix+"/"+relKey]; got != 2 {
		t.Errorf("expected 2 PUTs recorded for key, got %d (all keys: %v)", got, mapKeys(putCount))
	}
	mu.Unlock()

	// Also verify raw wire PUT paths were percent-encoded exactly as signed.
	mu.Lock()
	var putURIs []string
	noCTSeen := false
	for _, req := range allReqs {
		if req.method == http.MethodPut {
			putURIs = append(putURIs, req.requestURI)
		}
		if req.method == http.MethodPut && strings.HasSuffix(req.requestURI, "/"+noCTKey) {
			noCTSeen = true
			if req.hasCTHeader || req.contentType != "" {
				t.Errorf("PUT with empty contentType sent Content-Type: %q", req.contentType)
			}
		}
	}
	mu.Unlock()
	wantPutURI := fullPath
	if len(putURIs) < 2 || putURIs[0] != wantPutURI || putURIs[1] != wantPutURI {
		t.Fatalf("PUT RequestURIs mismatch:\n got %v\nwant first two %s", putURIs, wantPutURI)
	}
	if !noCTSeen {
		t.Fatal("PUT without content-type not observed by server")
	}

	// DELETE 204, DELETE 200, DELETE 404 (missing + forced 404) all nil.
	if err := api.DeleteObject(ctx, relKey); err != nil {
		t.Fatalf("DELETE existing: %v", err)
	}
	if err := api.DeleteObject(ctx, relKey); err != nil {
		t.Fatalf("DELETE missing (404): %v", err)
	}
	if err := api.DeleteObject(ctx, "dir/force404-item"); err != nil {
		t.Fatalf("DELETE forced 404: %v", err)
	}
	if err := api.DeleteObject(ctx, "dir/return200-item"); err != nil {
		t.Fatalf("DELETE 200: %v", err)
	}

	// GET 404 -> ErrNotFound via errors.Is.
	_, err = api.GetObject(ctx, "does/not/exist.json")
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("GET 404 error should match ErrNotFound, got %v", err)
	}
	_, err = api.GetObject(ctx, relKey)
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("GET after DELETE should match ErrNotFound, got %v", err)
	}

	// Other non-2xx statuses return errors with status and short snippet, no secrets.
	_, err = api.GetObject(ctx, "dir/fault500.json")
	if err == nil || errors.Is(err, ErrNotFound) || !strings.Contains(err.Error(), "500") || !strings.Contains(err.Error(), "server-exploded") {
		t.Fatalf("GET 500 error mismatch: %v", err)
	}
	if strings.Contains(err.Error(), testSK) {
		t.Fatalf("GET 500 error leaked secret key: %v", err)
	}
	if _, err := api.PutObject(ctx, "dir/fault500.json", []byte("x"), "text/plain"); err == nil || !strings.Contains(err.Error(), "500") {
		t.Fatalf("PUT 500 expected error, got %v", err)
	}
	if err := api.DeleteObject(ctx, "dir/fault403.json"); err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatalf("DELETE 403 expected error, got %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	for _, req := range allReqs {
		if req.method == http.MethodHead || req.method == http.MethodPost {
			t.Errorf("forbidden method observed in log: %s", req.method)
		}
		if req.path == "/"+testBucket || req.path == "/" {
			t.Errorf("bare bucket root request observed: %s %s", req.method, req.requestURI)
		}
	}
}

func mapKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

type rewriteToServerTransport struct {
	base    *http.Transport
	dialURL *url.URL
}

func (rt *rewriteToServerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Host = rt.dialURL.Host
	clone.URL.Scheme = rt.dialURL.Scheme
	return rt.base.RoundTrip(clone)
}

func TestPathStyleBasePathAndVirtualHostStyle(t *testing.T) {
	type rec struct {
		method     string
		host       string
		rawPath    string
		rawQuery   string
		requestURI string
	}
	var mu sync.Mutex
	var recs []rec

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead || r.Method == http.MethodPost {
			t.Errorf("forbidden method %s %s", r.Method, r.RequestURI)
			http.Error(w, "no", 405)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if err := verifyWireSigV4(r, body, testAK, testSK, testRegion, "s3"); err != nil {
			t.Errorf("SigV4 failed: %v", err)
			http.Error(w, "sig", 403)
			return
		}
		rawPath, rawQuery, _ := strings.Cut(r.RequestURI, "?")
		mu.Lock()
		recs = append(recs, rec{method: r.Method, host: r.Host, rawPath: rawPath, rawQuery: rawQuery, requestURI: r.RequestURI})
		mu.Unlock()

		switch {
		case r.Method == http.MethodPut:
			w.Header().Set("ETag", `"v1"`)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.Contains(r.RequestURI, "list-type=2"):
			w.Header().Set("Content-Type", "application/xml")
			_, _ = io.WriteString(w, `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>root/vhost-a.json</Key><Size>3</Size></Contents></ListBucketResult>`)
		case r.Method == http.MethodGet:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(body)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()
	srvURL, _ := url.Parse(srv.URL)

	t.Run("path style with endpoint base path", func(t *testing.T) {
		mu.Lock()
		recs = nil
		mu.Unlock()
		c, err := NewClient(Config{
			Endpoint: srv.URL + "/s3base/", Bucket: testBucket,
			AccessKey: testAK, SecretKey: testSK, Region: testRegion,
			RootPrefix: "root/",
		})
		if err != nil {
			t.Fatal(err)
		}
		c.HTTPClient = srv.Client()
		if _, err := c.PutObject(context.Background(), "k/a b+c", []byte("data"), ""); err != nil {
			t.Fatalf("PutObject: %v", err)
		}
		mu.Lock()
		defer mu.Unlock()
		if len(recs) != 1 || recs[0].rawPath != "/s3base/example-bucket/root/k/a%20b%2Bc" {
			t.Fatalf("unexpected path-style records: %+v", recs)
		}
	})

	t.Run("virtual-host style with endpoint base path via transport rewrite", func(t *testing.T) {
		mu.Lock()
		recs = nil
		mu.Unlock()
		baseTr := &http.Transport{Proxy: nil}
		t.Cleanup(baseTr.CloseIdleConnections)
		hc := &http.Client{
			Transport: &rewriteToServerTransport{base: baseTr, dialURL: srvURL},
			Timeout:   5 * time.Second,
		}
		c, err := NewClientWithHTTP(Config{
			Endpoint: "http://s3.example.test/s3base/", Bucket: testBucket,
			AccessKey: testAK, SecretKey: testSK, Region: testRegion,
			RootPrefix: "root", VirtualHostStyle: true,
		}, hc)
		if err != nil {
			t.Fatal(err)
		}
		if c.UsePathStyle {
			t.Fatal("VirtualHostStyle should set client.UsePathStyle=false")
		}
		ctx := context.Background()
		if _, err := c.PutObject(ctx, "hello x", []byte("hi"), "text/plain"); err != nil {
			t.Fatalf("vhost PutObject: %v", err)
		}
		objs, err := c.ListObjects(ctx, "vhost", "")
		if err != nil || len(objs) != 1 || objs[0].Key != "vhost-a.json" {
			t.Fatalf("vhost ListObjects objs=%#v err=%v", objs, err)
		}

		mu.Lock()
		if len(recs) != 2 {
			mu.Unlock()
			t.Fatalf("expected 2 vhost requests, got %d", len(recs))
		}
		const wantHost = "example-bucket.s3.example.test"
		if recs[0].host != wantHost || recs[0].rawPath != "/s3base/root/hello%20x" {
			t.Errorf("vhost object request mismatch: %+v", recs[0])
		}
		if strings.Contains(recs[0].rawPath, testBucket) {
			t.Errorf("virtual-host path must not contain bucket name: %s", recs[0].rawPath)
		}
		if recs[1].host != wantHost || recs[1].rawPath != "/s3base" {
			t.Errorf("vhost list request mismatch: %+v", recs[1])
		}
		q, _ := url.ParseQuery(recs[1].rawQuery)
		if q.Get("prefix") != "root/vhost" || q.Get("list-type") != "2" {
			t.Errorf("vhost list query: %v", q)
		}
		recs = nil
		mu.Unlock()

		// Also verify post-construction field override from default path-style.
		c2, err := NewClient(Config{
			Endpoint: "http://s3.example.test", Bucket: testBucket,
			AccessKey: testAK, SecretKey: testSK, Region: testRegion, RootPrefix: "root",
		})
		if err != nil {
			t.Fatal(err)
		}
		if !c2.UsePathStyle {
			t.Fatal("UsePathStyle must default to true")
		}
		c2.HTTPClient = hc
		c2.UsePathStyle = false
		if _, err := c2.PutObject(ctx, "field-override", []byte("ok"), ""); err != nil {
			t.Fatalf("c2.UsePathStyle=false PutObject: %v", err)
		}
		mu.Lock()
		defer mu.Unlock()
		if len(recs) != 1 || recs[0].host != wantHost || recs[0].rawPath != "/root/field-override" {
			t.Fatalf("field-override vhost request mismatch: %+v", recs)
		}
	})
}

func TestEndpointNormalizationAndConfigValidation(t *testing.T) {
	valid := func(endpoint string) Config {
		return Config{Endpoint: endpoint, Bucket: testBucket, AccessKey: testAK, SecretKey: testSK}
	}
	cases := []struct {
		in   string
		want string
	}{
		{"s3.example.com", "https://s3.example.com"},
		{"s3.example.com/base/", "https://s3.example.com/base"},
		{"https://s3.example.com/s3/root/", "https://s3.example.com/s3/root"},
		{"http://127.0.0.1:9000/base/", "http://127.0.0.1:9000/base"},
		{"127.0.0.1:9000", "http://127.0.0.1:9000"},
		{"localhost:9000/base/", "http://localhost:9000/base"},
	}
	for _, tc := range cases {
		c, err := NewClient(valid(tc.in))
		if err != nil {
			t.Errorf("NewClient(%q) unexpected error: %v", tc.in, err)
			continue
		}
		if c.Endpoint != tc.want {
			t.Errorf("NewClient(%q).Endpoint = %q, want %q", tc.in, c.Endpoint, tc.want)
		}
	}

	badCfgs := []Config{
		{Endpoint: "", Bucket: testBucket, AccessKey: testAK, SecretKey: testSK},
		{Endpoint: "ftp://s3.example.com", Bucket: testBucket, AccessKey: testAK, SecretKey: testSK},
		{Endpoint: "https://s3.example.com?x=1", Bucket: testBucket, AccessKey: testAK, SecretKey: testSK},
		{Endpoint: "https://user:pass@s3.example.com", Bucket: testBucket, AccessKey: testAK, SecretKey: testSK},
		{Endpoint: "https://s3.example.com", Bucket: "", AccessKey: testAK, SecretKey: testSK},
		{Endpoint: "https://s3.example.com", Bucket: "bad/bucket", AccessKey: testAK, SecretKey: testSK},
		{Endpoint: "https://s3.example.com", Bucket: testBucket, AccessKey: "", SecretKey: testSK},
		{Endpoint: "https://s3.example.com", Bucket: testBucket, AccessKey: testAK, SecretKey: ""},
	}
	for i, cfg := range badCfgs {
		if _, err := NewClient(cfg); err == nil {
			t.Errorf("badCfgs[%d] expected error, got nil", i)
		}
	}
}

func TestKeyConstructorsAreRelativeAndExact(t *testing.T) {
	type kv struct {
		got  string
		want string
	}
	pairs := []kv{
		{ManifestKey(), "manifest.json"},
		{DaemonStateKey(), "daemon_state.json"},
		{DeviceStateKey("dev-test-1"), "device_state/dev-test-1.json"},
		{DeviceStatePrefix(), "device_state/"},
		{OutboxKey("dev-test-1", 42), "outbox/dev-test-1/000000000042.json"},
		{OutboxPrefix("dev-test-1"), "outbox/dev-test-1/"},
		{AckKey("dev-test-1", 42), "acks/dev-test-1/000000000042.json"},
		{AckPrefix("dev-test-1"), "acks/dev-test-1/"},
		{AcksPrefix(), "acks/"},
		{ConfirmKey("dev-test-1", 1700000000123, "a1Z9"), "confirm/dev-test-1/1700000000123-a1Z9.json"},
		{ConfirmPrefix(), "confirm/"},
		{ConfirmDevicePrefix("dev-test-1"), "confirm/dev-test-1/"},
		{ChangesKey(7, 1700000000123), "changes/000000000007-1700000000123.json"},
		{ChangesPrefix(), "changes/"},
		{BootstrapKey(1700000000123), "snapshot/bootstrap-1700000000123.json.gz"},
		{BootstrapPrefix(), "snapshot/"},
		{StagingPictureKey("dev-test-1", "uuid-1", ".jpg"), "staging_pictures/dev-test-1/uuid-1.jpg"},
		{StagingPictureKey("dev-test-1", "uuid-1", "jpg"), "staging_pictures/dev-test-1/uuid-1.jpg"},
		{StagingPicturePrefix("dev-test-1"), "staging_pictures/dev-test-1/"},
		{StagingPicturesPrefix(), "staging_pictures/"},
	}
	for i, p := range pairs {
		if p.got != p.want {
			t.Errorf("pair %d: got %q want %q", i, p.got, p.want)
		}
		if strings.Contains(p.got, DefaultRootPrefix) {
			t.Errorf("constructor included rootPrefix: %q", p.got)
		}
	}
}

func TestValidateDeviceID(t *testing.T) {
	valid := []string{"a", "dev-test-1", "A_B-0", "_", "-", "0", strings.Repeat("x", 64)}
	for _, d := range valid {
		if !ValidateDeviceID(d) {
			t.Errorf("expected valid device ID %q", d)
		}
	}
	invalid := []string{"", "dev:1", ":dev", "dev/1", "/dev", "dev/", "dev 1", " dev", "dev ", "dev.1", "dev\n", "dev\t", "设备", "dev;1", "dev+1", ".."}
	for _, d := range invalid {
		if ValidateDeviceID(d) {
			t.Errorf("expected invalid device ID %q", d)
		}
	}
}

func TestParseOutboxAndAckKeysStrict(t *testing.T) {
	dev, seq, ok := ParseOutboxKey("outbox/dev-test-1/000000000001.json")
	if !ok || dev != "dev-test-1" || seq != 1 {
		t.Fatalf("ParseOutboxKey valid failed: %q %d %v", dev, seq, ok)
	}
	dev, seq, ok = ParseOutboxKey("outbox/A_b-2/999999999999.json")
	if !ok || dev != "A_b-2" || seq != 999999999999 {
		t.Fatalf("ParseOutboxKey max 12-digit failed: %q %d %v", dev, seq, ok)
	}

	badOutbox := []string{
		"outbox/dev/00000000001.json",              // 11 digits
		"outbox/dev/0000000000001.json",            // 13 digits
		"outbox/dev/00000000000a.json",             // non-digit
		"outbox/dev/-00000000001.json",             // negative
		"outbox/dev/+00000000001.json",             // plus sign
		"outbox/dev/000000000000.json",             // zero seq
		"outbox/dev/000000000001",                  // missing .json
		"outbox/dev/000000000001.JSON",             // uppercase suffix
		"outbox/dev/000000000001.json.bak",         // trailing suffix
		"outbox/dev/000000000001.json/x",           // extra path segment after filename
		"outbox/dev/sub/000000000001.json",         // extra directory level
		"outbox/dev//000000000001.json",            // double slash
		"outbox//000000000001.json",                // empty dev
		"/outbox/dev/000000000001.json",            // leading slash
		"outbox/dev/000000000001.json/",            // trailing slash
		"outbox/dev:1/000000000001.json",           // ':' in device ID
		"outbox/dev 1/000000000001.json",           // space in device ID
		"outboxs/dev/000000000001.json",            // wrong prefix
		"ebk-sync/v1/outbox/dev/000000000001.json", // rootPrefix embedded
		"outbox/dev/000000000001.json?x=1",         // query not part of relative key
		"",
	}
	for _, k := range badOutbox {
		if d, s, ok := ParseOutboxKey(k); ok {
			t.Errorf("ParseOutboxKey(%q) unexpectedly succeeded: %q %d", k, d, s)
		}
		if _, _, ok := ParseAckKey(strings.Replace(k, "outbox", "acks", 1)); strings.HasPrefix(k, "outbox/") && ok {
			t.Errorf("ParseAckKey unexpectedly accepted corresponding bad key from %q", k)
		}
	}

	ad, as, aok := ParseAckKey("acks/dev-test-1/000000000123.json")
	if !aok || ad != "dev-test-1" || as != 123 {
		t.Fatalf("ParseAckKey valid failed: %q %d %v", ad, as, aok)
	}
	if _, _, ok := ParseAckKey("outbox/dev-test-1/000000000123.json"); ok {
		t.Fatal("ParseAckKey accepted outbox prefix")
	}
}

func TestParseChangesAndOtherKeysStrict(t *testing.T) {
	const good = "changes/000000000012-1700000000123.json"
	bs, ok := ParseChangesKey(good)
	if !ok || bs != 12 {
		t.Fatalf("ParseChangesKey valid: bs=%d ok=%v", bs, ok)
	}
	fbs, ts, fok := ParseChangesKeyFull(good)
	if !fok || fbs != 12 || ts != 1700000000123 {
		t.Fatalf("ParseChangesKeyFull valid: %d %d %v", fbs, ts, fok)
	}
	if !VerifyChangesKeyBatchSeq(good, 12) || VerifyChangesKeyBatchSeq(good, 13) {
		t.Fatal("VerifyChangesKeyBatchSeq mismatch")
	}
	// Round trip from constructor.
	ck := ChangesKey(987654321, 1798765432101)
	cbs, cts, cok := ParseChangesKeyFull(ck)
	if !cok || cbs != 987654321 || cts != 1798765432101 {
		t.Fatalf("ChangesKey round-trip failed for %q", ck)
	}

	badChanges := []string{
		"changes/00000000011-1700000000123.json",   // 11-digit batchSeq
		"changes/0000000000123-1700000000123.json", // 13-digit batchSeq
		"changes/0000000000a1-1700000000123.json",  // non-digit batchSeq
		"changes/0000000000011700000000123.json",   // missing '-'
		"changes/000000000001_1700000000123.json",  // '_' instead of '-'
		"changes/000000000001-170000000012.json",   // 12-digit ts
		"changes/000000000001-17000000001234.json", // 14-digit ts
		"changes/000000000001-170000000012x.json",  // non-digit ts
		"changes/000000000001-1700000000123",       // missing .json
		"changes/000000000001-1700000000123.JSON",  // wrong case suffix
		"changes/000000000001-1700000000123.json.bak",
		"changes/sub/000000000001-1700000000123.json",         // extra path segment
		"changes/000000000001-1700000000123.json/extra",       // trailing path segment
		"/changes/000000000001-1700000000123.json",            // leading slash
		"changes//000000000001-1700000000123.json",            // double slash
		"outbox/000000000001-1700000000123.json",              // wrong prefix
		"ebk-sync/v1/changes/000000000001-1700000000123.json", // embedded rootPrefix
		"",
	}
	for _, k := range badChanges {
		if gotBS, ok := ParseChangesKey(k); ok {
			t.Errorf("ParseChangesKey(%q) unexpectedly succeeded with %d", k, gotBS)
		}
		if _, _, ok := ParseChangesKeyFull(k); ok {
			t.Errorf("ParseChangesKeyFull(%q) unexpectedly succeeded", k)
		}
		if VerifyChangesKeyBatchSeq(k, 0) || VerifyChangesKeyBatchSeq(k, 1) {
			t.Errorf("VerifyChangesKeyBatchSeq(%q) unexpectedly true", k)
		}
	}

	// Confirm and device_state parsers.
	d, ts, r4, ok := ParseConfirmKey("confirm/dev-test-1/1700000000123-aB09.json")
	if !ok || d != "dev-test-1" || ts != 1700000000123 || r4 != "aB09" {
		t.Fatalf("ParseConfirmKey valid failed: %q %d %q %v", d, ts, r4, ok)
	}
	for _, k := range []string{
		"confirm/dev:1/1700000000123-aB09.json",
		"confirm/dev/170000000012-aB09.json",
		"confirm/dev/1700000000123-abc.json",
		"confirm/dev/1700000000123-abc12.json",
		"confirm/dev/1700000000123-a_-9.json",
		"confirm/dev/1700000000123-aB09",
		"confirm/dev/x/1700000000123-aB09.json",
	} {
		if _, _, _, ok := ParseConfirmKey(k); ok {
			t.Errorf("ParseConfirmKey(%q) unexpectedly succeeded", k)
		}
	}

	if d, ok := ParseDeviceStateKey("device_state/dev-test-1.json"); !ok || d != "dev-test-1" {
		t.Fatalf("ParseDeviceStateKey valid failed: %q %v", d, ok)
	}
	for _, k := range []string{"device_state/.json", "device_state/a.b.json", "device_state/a/b.json", "device_state/a:b.json", "device_state/a.json.json", "device_state/a"} {
		if _, ok := ParseDeviceStateKey(k); ok {
			t.Errorf("ParseDeviceStateKey(%q) unexpectedly succeeded", k)
		}
	}
}
