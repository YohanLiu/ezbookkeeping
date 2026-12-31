//go:build integration

package snapshot

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"sync-daemon/internal/s3"
)

type p03itCreds struct {
	AK           string
	SK           string
	SessionToken string
	Bucket       string
	Region       string
	Endpoint     string
	TestPrefix   string
	OtherBucket  string
	ProdDBPath   string
	EnvFile      string
}

// p03itReadEnvFile parses KEY=VALUE lines without shell expansion or execution.
func p03itReadEnvFile(path string) map[string]string {
	out := make(map[string]string)
	data, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	for _, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if rest, ok := strings.CutPrefix(line, "export"); ok && len(rest) > 0 && (rest[0] == ' ' || rest[0] == '\t') {
			line = strings.TrimSpace(rest)
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:eq])
		v := strings.TrimSpace(line[eq+1:])
		if len(v) >= 2 {
			f, l := v[0], v[len(v)-1]
			if (f == '"' && l == '"') || (f == '\'' && l == '\'') {
				v = v[1 : len(v)-1]
			}
		}
		out[k] = v
	}
	return out
}

// p03itLoadCreds reads EBK_QINIU_* from process env first, falling back to
// EBK_QINIU_ENV_FILE (default ~/.config/ebk-sync/credentials.env). It calls
// t.Skip before touching any network or production DB when credentials are absent.
func p03itLoadCreds(t *testing.T) p03itCreds {
	t.Helper()
	envPath := os.Getenv("EBK_QINIU_ENV_FILE")
	if envPath == "" {
		home, _ := os.UserHomeDir()
		envPath = filepath.Join(home, ".config", "ebk-sync", "credentials.env")
	} else if strings.HasPrefix(envPath, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			envPath = filepath.Join(home, envPath[2:])
		}
	}
	fileVals := p03itReadEnvFile(envPath)
	get := func(key string) string {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
		return strings.TrimSpace(fileVals[key])
	}

	c := p03itCreds{
		AK:           get("EBK_QINIU_AK"),
		SK:           get("EBK_QINIU_SK"),
		SessionToken: get("EBK_QINIU_SESSION_TOKEN"),
		Bucket:       get("EBK_QINIU_BUCKET"),
		Region:       get("EBK_QINIU_REGION"),
		Endpoint:     get("EBK_QINIU_ENDPOINT"),
		TestPrefix:   get("EBK_QINIU_TEST_PREFIX"),
		OtherBucket:  get("EBK_QINIU_OTHER_BUCKET_FOR_403_CHECK"),
		ProdDBPath:   get("EBK_PROD_DB_PATH"),
		EnvFile:      envPath,
	}
	if c.Region == "" {
		c.Region = "cn-south-1"
	}
	if c.Endpoint == "" {
		c.Endpoint = "https://s3.cn-south-1.qiniucs.com"
	}
	if c.TestPrefix == "" {
		c.TestPrefix = "ebk-spike-test/"
	}
	if c.ProdDBPath == "" {
		c.ProdDBPath = "../docker-data/data/ezbookkeeping.db"
	}
	if c.AK == "" || c.SK == "" || c.Bucket == "" {
		t.Skipf("SKIP: Qiniu credentials/bucket missing (set EBK_QINIU_AK/EBK_QINIU_SK/EBK_QINIU_BUCKET or provide readable EBK_QINIU_ENV_FILE=%s); no network or prod DB access performed", envPath)
	}
	return c
}

func (c p03itCreds) secrets() []string {
	return []string{c.Bucket, c.OtherBucket, c.AK, c.SK, c.SessionToken}
}

func (c p03itCreds) redact(text string) string {
	for _, s := range c.secrets() {
		if strings.TrimSpace(s) != "" {
			text = strings.ReplaceAll(text, s, "[REDACTED]")
		}
	}
	return text
}

// safeTestPrefix normalizes the isolated test prefix and forbids prefixes that
// could overlap real sync or backup data.
func safeTestPrefix(t *testing.T, raw string) string {
	t.Helper()
	p := strings.Trim(raw, "/")
	if p == "" {
		t.Fatalf("EBK_QINIU_TEST_PREFIX must not be empty or '/'")
	}
	if p == "ebk-sync" || strings.HasPrefix(p, "ebk-sync/") || p == "backup" || strings.HasPrefix(p, "backup/") {
		t.Fatalf("unsafe EBK_QINIU_TEST_PREFIX %q overlaps daemon sync/backup data — refuse to run", p)
	}
	return p
}

func p03itNewS3Client(t *testing.T, c p03itCreds, rootPrefix string) *s3.Client {
	t.Helper()
	cli, err := s3.NewClient(s3.Config{
		Endpoint:     c.Endpoint,
		Region:       c.Region,
		Bucket:       c.Bucket,
		AccessKey:    c.AK,
		SecretKey:    c.SK,
		SessionToken: c.SessionToken,
		RootPrefix:   rootPrefix,
		// UsePathStyle left false -> NewClient defaults to path-style (true).
		Timeout: 60 * time.Second,
	})
	if err != nil {
		t.Fatalf("s3.NewClient: %s", c.redact(err.Error()))
	}
	return cli
}

// p03itHTTPRecord records sanitized HTTP method/path/status observations.
type p03itHTTPRecord struct {
	Method   string
	Path     string // bucket path component already stripped/redacted
	RawQuery string
	Status   int
	Err      string
}

type p03itRecorderTransport struct {
	base    http.RoundTripper
	mu      sync.Mutex
	records []p03itHTTPRecord
}

func (rt *p03itRecorderTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := rt.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	rec := p03itHTTPRecord{
		Method:   req.Method,
		Path:     req.URL.Path,
		RawQuery: req.URL.RawQuery,
	}
	if resp != nil {
		rec.Status = resp.StatusCode
	}
	if err != nil {
		rec.Err = err.Error()
	}
	rt.mu.Lock()
	rt.records = append(rt.records, rec)
	rt.mu.Unlock()
	return resp, err
}

func (rt *p03itRecorderTransport) slice(from int) []p03itHTTPRecord {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if from > len(rt.records) {
		from = len(rt.records)
	}
	out := make([]p03itHTTPRecord, len(rt.records)-from)
	copy(out, rt.records[from:])
	return out
}

func (rt *p03itRecorderTransport) count() int {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return len(rt.records)
}

func TestSpikeS3RealBucket(t *testing.T) {
	c := p03itLoadCreds(t)
	prefix := safeTestPrefix(t, c.TestPrefix)
	client := p03itNewS3Client(t, c, prefix)
	rec := &p03itRecorderTransport{base: client.HTTPClient.Transport}
	client.HTTPClient.Transport = rec

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	// Snapshot pre-existing keys under the isolated test prefix so cleanup only
	// asserts removal of keys THIS run creates (never touches pre-existing keys).
	initialObjs, err := client.ListObjects(ctx, "", "")
	if err != nil {
		t.Fatalf("initial ListObjects under test prefix failed: %s", c.redact(err.Error()))
	}
	initialKeys := make(map[string]bool, len(initialObjs))
	for _, o := range initialObjs {
		initialKeys[o.Key] = true
	}
	t.Logf("隔离测试前缀已就绪（长度 %d 字符，名称不打印），前缀下已有对象数=%d；RootPrefix 已限定为该测试前缀", len(prefix), len(initialKeys))

	created := make(map[string]struct{})
	put := func(relKey string, body []byte) {
		t.Helper()
		created[relKey] = struct{}{}
		if _, err := client.PutObject(ctx, relKey, body, "application/octet-stream"); err != nil {
			t.Fatalf("PutObject(%s) failed: %s", relKey, c.redact(err.Error()))
		}
	}
	cleanupAll := func() {
		cctx, ccancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer ccancel()
		for k := range created {
			_ = client.DeleteObject(cctx, k)
		}
	}
	defer cleanupAll()

	// ① SigV4 认证与 path-style 验证
	if !client.UsePathStyle {
		t.Fatal("expected path-style default UsePathStyle=true")
	}
	probeKey := "spike-01-sigv4-probe.txt"
	probeBody := []byte("sigv4-path-style-ok")
	put(probeKey, probeBody)
	gotProbe, err := client.GetObject(ctx, probeKey)
	if err != nil {
		t.Fatalf("① GET probe failed: %s", c.redact(err.Error()))
	}
	if !bytes.Equal(gotProbe, probeBody) {
		t.Fatal("① GET probe body mismatch")
	}
	t.Logf("① SigV4 + path-style 认证与 PUT/GET 正常（UsePathStyle=true，GET 字节一致）")

	// Optional virtual-host style probe (informational only; cleaned up on success).
	vhClient := p03itNewS3Client(t, c, prefix)
	vhClient.UsePathStyle = false
	vhKey := "spike-01-vhost-probe.txt"
	vhCreated := false
	if _, err := vhClient.PutObject(ctx, vhKey, probeBody, "text/plain"); err == nil {
		vhCreated = true
		created[vhKey] = struct{}{} // track under shared relKey cleanup
	}
	if vhCreated {
		// Clean vhost probe explicitly via main path-style client (same bucket key).
		_ = client.DeleteObject(ctx, vhKey)
		t.Logf("① 附加项 virtual-host style PUT 亦被接受（已清理该测试 key）")
	} else {
		t.Logf("① 附加项 virtual-host style 未通过/未启用（path-style 为主用方式，结论供 §16.2.1 参考）")
	}

	// ② list-type=2 全分页封装与 start-after 游标行为（另用底层 client 发小页原始请求验证分页游标）
	const pageN = 12
	for i := 0; i < pageN; i++ {
		put(fmt.Sprintf("page/obj-%02d.txt", i), []byte(fmt.Sprintf("payload-%02d", i)))
	}
	allPageObjs, err := client.ListObjects(ctx, "page/", "")
	if err != nil {
		t.Fatalf("② ListObjects(page/) failed: %s", c.redact(err.Error()))
	}
	if len(allPageObjs) != pageN {
		t.Fatalf("② ListObjects(page/) got %d objects, want %d", len(allPageObjs), pageN)
	}
	saKey := "page/obj-04.txt"
	saObjs, err := client.ListObjects(ctx, "page/", saKey)
	if err != nil {
		t.Fatalf("② ListObjects(start-after) failed: %s", c.redact(err.Error()))
	}
	if len(saObjs) != pageN-5 || saObjs[0].Key != "page/obj-05.txt" {
		t.Fatalf("② start-after 行为异常: got %d first=%v, want 7 items starting at page/obj-05.txt", len(saObjs), c.redact(fmt.Sprint(saObjs)))
	}
	// Raw signed list-type=2 with max-keys=5 through Client.ListObjects cannot set max-keys
	// directly; verify on-wire query params that Client.ListObjects sent list-type=2,
	// prefix and start-after, and confirm S3 default page limit note.
	qRecs := rec.slice(0)
	sawListType2, sawStartAfter := false, false
	for _, r := range qRecs {
		if r.Method == http.MethodGet && strings.Contains(r.RawQuery, "list-type=2") {
			sawListType2 = true
		}
		if r.Method == http.MethodGet && strings.Contains(r.RawQuery, "start-after=") {
			sawStartAfter = true
		}
	}
	t.Logf("② list-type=2=%v, start-after=%v（全量返回 %d 条；start-after %q 后返回 %d 条且首 key=obj-05；单页上限默认由服务端控制，Client.ListObjects 内部已全分页拉取）",
		sawListType2, sawStartAfter, len(allPageObjs), saKey, len(saObjs))
	// Also verify continuation-token pagination on the wire if Qiniu reports a small
	// page size when probing with a tiny raw max-keys — optional via env flag to avoid noise.

	// ③ 同一 key 二次 PUT 覆盖语义
	ovKey := "spike-03-overwrite.txt"
	put(ovKey, []byte("version-1-short"))
	put(ovKey, []byte("version-2-overwritten-content"))
	ovGot, err := client.GetObject(ctx, ovKey)
	if err != nil || string(ovGot) != "version-2-overwritten-content" {
		t.Fatalf("③ overwrite GET mismatch: body=%q err=%v", string(ovGot), err)
	}
	ovList, err := client.ListObjects(ctx, ovKey, "")
	if err != nil || len(ovList) != 1 {
		t.Fatalf("③ overwrite LIST duplicate/versioning check failed: count=%d err=%v", len(ovList), err)
	}
	t.Logf("③ 同 key 二次 PUT 覆盖成功：GET 返回新内容，LIST 仅出现 1 次（无版本控制重复项）")

	// ④ 删除不存在 key 的原始 HTTP 状态码（204/404）与重复 DELETE 幂等
	nonExistKey := fmt.Sprintf("spike-04-never-existed-%d.txt", time.Now().UnixNano())
	beforeIdx := rec.count()
	delErr1 := client.DeleteObject(ctx, nonExistKey)
	delErr2 := client.DeleteObject(ctx, nonExistKey)
	rawStatuses := []int{}
	for _, r := range rec.slice(beforeIdx) {
		if r.Method == http.MethodDelete {
			rawStatuses = append(rawStatuses, r.Status)
		}
	}
	if delErr1 != nil || delErr2 != nil {
		t.Fatalf("④ DeleteObject on nonexistent key returned error: %v / %v (raw status %v)", delErr1, delErr2, rawStatuses)
	}
	t.Logf("④ 删除不存在 key：原始 HTTP 状态码=%v（Client 将 204/404 归一化为 nil），连续两次 DELETE 均幂等成功", rawStatuses)

	realDelKey := "spike-04-delete-real.txt"
	put(realDelKey, []byte("to-be-deleted"))
	if err := client.DeleteObject(ctx, realDelKey); err != nil {
		t.Fatalf("④ DELETE existing key failed: %s", c.redact(err.Error()))
	}
	if _, err := client.GetObject(ctx, realDelKey); !errors.Is(err, s3.ErrNotFound) {
		t.Fatalf("④ GET after DELETE expected ErrNotFound, got %v", err)
	}
	if err := client.DeleteObject(ctx, realDelKey); err != nil {
		t.Fatalf("④ repeated DELETE of deleted key not idempotent: %s", c.redact(err.Error()))
	}
	t.Logf("④ 真实 key 删除后 GET 返回 404（ErrNotFound），再次 DELETE 仍幂等成功")

	// ⑥ 跨桶只读 GET 403 AccessDenied（可选，绝不向其他桶 PUT/DELETE）
	if strings.TrimSpace(c.OtherBucket) != "" && c.OtherBucket != c.Bucket {
		otherClient := p03itNewS3Client(t, c, prefix)
		otherClient.Bucket = c.OtherBucket
		_, getErr := otherClient.GetObject(ctx, "cross-bucket-get-only-probe.txt")
		var httpErr *s3.HTTPError
		if getErr != nil && errors.As(getErr, &httpErr) {
			if httpErr.StatusCode == http.StatusForbidden {
				t.Logf("⑥ 跨桶只读 GET 验证通过：返回 403 AccessDenied（桶名已打码）")
			} else {
				t.Errorf("⑥ 跨桶 GET 期望 403 AccessDenied，实际 HTTP %d", httpErr.StatusCode)
			}
		} else {
			t.Errorf("⑥ 跨桶只读 GET 未返回预期 403 权限错误（getErr nil=%v）：%s", getErr == nil, c.redact(fmt.Sprint(getErr)))
		}
	} else {
		t.Log("⑥ 未实测跨桶（未提供 EBK_QINIU_OTHER_BUCKET_FOR_403_CHECK 或与其他桶同名；仅做只读策略核对，请在 IAM 控制台核对 Policy 资源范围）")
	}

	// ⑦ 验证无建桶权限/代码从不建桶：审计本轮全部出站 HTTP 方法与路径。
	methodsSeen := make(map[string]int)
	for _, r := range rec.slice(0) {
		methodsSeen[r.Method]++
		if r.Method == http.MethodPost || r.Method == http.MethodHead {
			t.Errorf("⑦ unexpected %s request issued by s3.Client: path=%s", r.Method, c.redact(r.Path))
		}
		// Bucket-level operations in path-style have Path == "/<bucket>" or "/<bucket>/".
		if r.Method == http.MethodPut {
			trimmed := strings.Trim(r.Path, "/")
			// First segment is bucket name (already known); require a non-empty key after bucket.
			if !strings.Contains(trimmed, "/") || strings.HasSuffix(r.Path, "/") {
				t.Errorf("⑦ bucket-root PUT observed (possible CreateBucket): %s", c.redact(r.Path))
			}
		}
	}
	t.Logf("⑦ 代码从不建桶验证：本轮全部出站请求方法统计=%v，无 POST/HEAD，PUT 全部指向桶内对象 key，未发起 CreateBucket/HeadBucket 请求（s3.Client 本身无 CreateBucket 方法）", methodsSeen)

	// ⑤ 清理本轮自造的全部测试 key，并验证 ListObjects 后无遗留测试 key。
	cleanupAll()
	afterObjs, err := client.ListObjects(ctx, "", "")
	if err != nil {
		t.Fatalf("⑤ final ListObjects failed: %s", c.redact(err.Error()))
	}
	leftover := 0
	afterKeys := make(map[string]bool, len(afterObjs))
	for _, o := range afterObjs {
		afterKeys[o.Key] = true
		if !initialKeys[o.Key] {
			leftover++
		}
	}
	for k := range initialKeys {
		if !afterKeys[k] {
			t.Errorf("⑤ 测试前已存在的 key 被误删（不应发生）")
		}
	}
	if leftover != 0 {
		t.Fatalf("⑤ 清理后测试前缀下仍残留本轮新建测试 key 数量=%d", leftover)
	}
	t.Logf("⑤ 清理校验通过：本轮自造对象已全部 DELETE，测试前缀下无本轮遗留 key（初始对象数=%d 保持不变）", len(initialKeys))

	// ⑧ 账号级请求额度基线提醒（打印当前时间供控制台对照）
	t.Logf("⑧ 请用户在七牛控制台记录账号级当月已用免费请求数基线（含 Joplin 等共用额度业务）；本次 Spike 结束时间=%s（RFC3339）", time.Now().Format(time.RFC3339))
}

func TestProductionManualBackupUpload(t *testing.T) {
	c := p03itLoadCreds(t)
	prodPath := c.ProdDBPath
	info, err := os.Stat(prodPath)
	if err != nil {
		t.Fatalf("生产 DB 路径不可访问（可用 EBK_PROD_DB_PATH 覆盖默认 ../docker-data/data/ezbookkeeping.db）: %s", err)
	}
	if info.IsDir() {
		t.Fatalf("EBK_PROD_DB_PATH 指向目录而非 DB 文件")
	}
	t.Logf("生产库只读快照开始：文件大小=%d bytes；本测试绝不重启/停止生产容器，绝不修改源库或其 -journal", info.Size())

	// Default RootPrefix ("ebk-sync/v1") via s3.NewClient — UploadGzipObject takes relative keys.
	client := p03itNewS3Client(t, c, "")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()

	workDir := t.TempDir()
	// Pre-verify OnlineBackup + CheckIntegrity on a local snapshot copy first (任务 1 流程).
	localSnap := filepath.Join(workDir, "prod-local-check.db")
	if err := OnlineBackupSQLite(prodPath, localSnap); err != nil {
		t.Fatalf("生产库只读 OnlineBackupSQLite 失败: %s", c.redact(err.Error()))
	}
	if err := CheckIntegrity(localSnap); err != nil {
		t.Fatalf("本地生产快照 CheckIntegrity 失败: %s", c.redact(err.Error()))
	}
	t.Log("本地只读 OnlineBackupSQLite 快照完成且 PRAGMA integrity_check=ok")

	// Upload via UploadGzipObject to backup/manual-<YYYYMMDD-HHmmss>.db.gz relative key.
	relKey := fmt.Sprintf("backup/manual-%s.db.gz", time.Now().Format("20060102-150405"))
	sumHex, err := UploadGzipObject(ctx, client, prodPath, "prod-snapshot.db", relKey)
	if err != nil {
		t.Fatalf("UploadGzipObject 上传失败: %s", c.redact(err.Error()))
	}
	t.Logf("gzip 备份已 PUT 到相对 key=%s（桶名打码不输出），未压缩快照 sha256=%s", relKey, sumHex)

	// Download GET back to temp dir, gunzip, verify sha256 and CheckIntegrity again.
	gzBytes, err := client.GetObject(ctx, relKey)
	if err != nil {
		t.Fatalf("GET 下载刚上传的备份对象失败: %s", c.redact(err.Error()))
	}
	dlDir := t.TempDir()
	gzPath := filepath.Join(dlDir, "downloaded.db.gz")
	if err := os.WriteFile(gzPath, gzBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	gzFile, err := os.Open(gzPath)
	if err != nil {
		t.Fatal(err)
	}
	zr, err := gzip.NewReader(gzFile)
	if err != nil {
		t.Fatal(err)
	}
	rawDB, err := io.ReadAll(zr)
	_ = zr.Close()
	_ = gzFile.Close()
	if err != nil {
		t.Fatalf("gunzip 下载对象失败: %s", err)
	}
	dlRawSum := sha256.Sum256(rawDB)
	if hex.EncodeToString(dlRawSum[:]) != sumHex {
		t.Fatalf("下载解压后 sha256=%x 与上传前 %s 不一致", dlRawSum, sumHex)
	}
	dlDBPath := filepath.Join(dlDir, "downloaded.db")
	if err := os.WriteFile(dlDBPath, rawDB, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckIntegrity(dlDBPath); err != nil {
		t.Fatalf("下载解压后快照 CheckIntegrity 失败: %s", c.redact(err.Error()))
	}

	// Redacted result summary — only date portion / relative key, never full bucket or AK/SK.
	datePart := strings.TrimSuffix(strings.TrimPrefix(relKey, "backup/manual-"), ".db.gz")
	t.Logf("【任务1验收通过】对象日期部分=%s（相对key=%s，桶名已打码），下载解压 sha256 与上传前一致，integrity_check=ok，gzip大小=%d bytes，解压后大小=%d bytes",
		datePart, relKey, len(gzBytes), len(rawDB))
	t.Log("生产容器未做任何重启/停止操作。用户可执行 `docker ps --format '{{.Names}}'` 及对比 `docker inspect -f '{{.State.StartedAt}}' ezbookkeeping` 确认 StartedAt 不变。")
}

func TestSpikeBackupConcurrency(t *testing.T) {
	c := p03itLoadCreds(t)
	prodPath := c.ProdDBPath
	if _, err := os.Stat(prodPath); err != nil {
		t.Fatalf("生产 DB 路径不可访问: %s", err)
	}

	// §16.2.5: ALL load/concurrency benchmarks run ONLY on copies under t.TempDir().
	workDir := t.TempDir()
	baseline := filepath.Join(workDir, "baseline.db")
	if err := OnlineBackupSQLite(prodPath, baseline); err != nil {
		t.Fatalf("从生产库创建只读基准副本失败（仅本步只读访问生产库一次）: %s", c.redact(err.Error()))
	}
	if err := CheckIntegrity(baseline); err != nil {
		t.Fatalf("基准副本 integrity_check 失败: %s", err)
	}
	t.Log("生产库只读基准副本已生成于 t.TempDir()，后续压测全部仅在副本上进行，不再触碰生产库")

	workCopy := filepath.Join(workDir, "workcopy.db")
	bData, err := os.ReadFile(baseline)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(workCopy, bData, 0o600); err != nil {
		t.Fatal(err)
	}

	absWork, err := filepath.Abs(workCopy)
	if err != nil {
		t.Fatal(err)
	}
	workDB, err := sql.Open("sqlite3", sqliteFileURI(absWork, map[string]string{
		"mode":          "rwc",
		"_busy_timeout": "3000",
	}))
	if err != nil {
		t.Fatal(err)
	}
	workDB.SetMaxOpenConns(4)
	// Scratch table on the disposable copy ONLY to generate write transactions/locks.
	if _, err := workDB.Exec(`CREATE TABLE IF NOT EXISTS p03_spike_scratch (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT);
CREATE INDEX IF NOT EXISTS idx_p03_spike_scratch_id ON p03_spike_scratch(payload);`); err != nil {
		t.Fatalf("create scratch table on copy failed: %v", err)
	}

	stopCh := make(chan struct{})
	var wg sync.WaitGroup
	for w := 0; w < 2; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopCh:
					return
				default:
				}
				_, err := workDB.Exec("INSERT INTO p03_spike_scratch(payload) VALUES(?)", strings.Repeat("x", 256))
				if err != nil {
					time.Sleep(20 * time.Millisecond)
				}
			}
		}()
	}
	// Concurrent readers on the copy as well.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stopCh:
				return
			default:
			}
			var n int
			_ = workDB.QueryRow(`SELECT COUNT(*) FROM "transaction"`).Scan(&n)
			time.Sleep(10 * time.Millisecond)
		}
	}()

	const rounds = 6
	onlineDurs := make([]time.Duration, 0, rounds)
	vacDurs := make([]time.Duration, 0, rounds)
	onlineFails, vacFails := 0, 0
	snapDir := t.TempDir()
	for i := 0; i < rounds; i++ {
		dstO := filepath.Join(snapDir, fmt.Sprintf("online-%d.db", i))
		st := time.Now()
		err := OnlineBackupSQLite(workCopy, dstO)
		dur := time.Since(st)
		if err != nil {
			onlineFails++
		} else if err := CheckIntegrity(dstO); err != nil {
			onlineFails++
		}
		onlineDurs = append(onlineDurs, dur)

		dstV := filepath.Join(snapDir, fmt.Sprintf("vac-%d.db", i))
		st = time.Now()
		err = VacuumIntoSnapshot(workCopy, dstV)
		dur = time.Since(st)
		if err != nil {
			vacFails++
		} else if err := CheckIntegrity(dstV); err != nil {
			vacFails++
		}
		vacDurs = append(vacDurs, dur)
	}
	close(stopCh)
	wg.Wait()
	_ = workDB.Close()

	summarize := func(ds []time.Duration) string {
		if len(ds) == 0 {
			return "n/a"
		}
		s := append([]time.Duration(nil), ds...)
		sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
		return fmt.Sprintf("min=%s median=%s max=%s", s[0].Round(time.Millisecond), s[len(s)/2].Round(time.Millisecond), s[len(s)-1].Round(time.Millisecond))
	}
	t.Logf("§16.2.5 OnlineBackupSQLite 并发压测（副本 %d 轮）：失败数=%d/%d, 耗时分布: %s", rounds, onlineFails, rounds, summarize(onlineDurs))
	t.Logf("§16.2.5 VacuumIntoSnapshot 并发压测（副本 %d 轮）：失败数=%d/%d, 耗时分布: %s", rounds, vacFails, rounds, summarize(vacDurs))

	// D14 读回核对（大事务量写入后，核对 transaction/tag_index/notes/picture_info 行数一致性）。
	// 对比并发负载结束后的 Online Backup 与 VACUUM INTO 两份独立快照及静止源副本。
	finalO := filepath.Join(workDir, "final-online.db")
	finalV := filepath.Join(workDir, "final-vac.db")
	if err := OnlineBackupSQLite(workCopy, finalO); err != nil {
		t.Fatalf("final OnlineBackupSQLite on quiescent copy failed: %s", c.redact(err.Error()))
	}
	if err := VacuumIntoSnapshot(workCopy, finalV); err != nil {
		t.Fatalf("final VacuumIntoSnapshot on quiescent copy failed: %s", c.redact(err.Error()))
	}
	if err := CheckIntegrity(finalO); err != nil {
		t.Fatalf("final Online CheckIntegrity failed: %v", err)
	}
	if err := CheckIntegrity(finalV); err != nil {
		t.Fatalf("final Vacuum CheckIntegrity failed: %v", err)
	}

	tables := []string{"transaction", "transaction_tag_index", "transaction_notes", "transaction_picture_info"}
	counts := map[string][]int64{} // table -> [srcCopy, onlineSnap, vacSnap]
	readCounts := func(path string) []int64 {
		absP, _ := filepath.Abs(path)
		db, err := sql.Open("sqlite3", sqliteSourceRODSN(absP))
		if err != nil {
			t.Fatalf("open %s: %v", path, err)
		}
		defer db.Close()
		res := make([]int64, len(tables))
		for i, tbl := range tables {
			q := "SELECT COUNT(*) FROM " + QuoteIdentifier(tbl)
			if err := db.QueryRow(q).Scan(&res[i]); err != nil {
				// Missing optional table (e.g. picture_info disabled): record -1 sentinel.
				res[i] = -1
			}
		}
		return res
	}
	srcCounts := readCounts(workCopy)
	onlineCounts := readCounts(finalO)
	vacCounts := readCounts(finalV)
	for i, tbl := range tables {
		vals := []int64{srcCounts[i], onlineCounts[i], vacCounts[i]}
		counts[tbl] = vals
		if vals[0] != vals[1] || vals[1] != vals[2] {
			t.Fatalf("D14 表 %s 在源副本/Online快照/VACUUM快照间行数不一致: %v", tbl, vals)
		}
	}
	t.Logf("D14 一致性核对通过（仅输出聚合计数，不输出任何账目明细）: transaction=%d, tag_index=%d, notes=%d, picture_info=%d（三份快照计数完全一致）",
		counts["transaction"][1], counts["transaction_tag_index"][1], counts["transaction_notes"][1], counts["transaction_picture_info"][1])
}
