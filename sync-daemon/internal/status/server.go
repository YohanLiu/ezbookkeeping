package status

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	qrcode "github.com/skip2/go-qrcode"

	"sync-daemon/internal/protocol"
	"sync-daemon/internal/state"
)

const maxCommandBodyBytes = 64 << 10 // 64 KiB

type txRowView struct {
	InFlightSummary
	RadioGroup string
}

type picRowView struct {
	InFlightSummary
	RadioGroup string
}

type failedFileView struct {
	Name   string
	Detail string
}

type pageData struct {
	Report      *StatusReport
	ReportTime  string
	TxRows      []txRowView
	PicRows     []picRowView
	FailedDir   string
	FailedFiles []failedFileView
}

var statusPageTemplate = template.Must(template.New("status-page").Parse(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>离线同步核查状态</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:1.2rem;line-height:1.45;color:#222}
.banner{background:#fff3cd;border:1px solid #e0a800;padding:.6rem .8rem;font-weight:bold;margin-bottom:.8rem}
section{border:1px solid #ccc;border-radius:6px;padding:.8rem;margin-bottom:1rem}
table{border-collapse:collapse;width:100%;margin:.5rem 0;font-size:.9rem}
th,td{border:1px solid #ddd;padding:.35rem .5rem;text-align:left;vertical-align:top}
th{background:#f5f5f5}
.row{border-bottom:1px solid #eee;padding:.6rem 0;margin-bottom:.6rem}
button{margin:.25rem .35rem .25rem 0;padding:.35rem .65rem;cursor:pointer}
.muted{color:#666;font-size:.85rem}
code{background:#f4f4f4;padding:0 .2rem}
</style>
</head>
<body>
<h1>同步 daemon 未决核查</h1>
<div class="banner">本页只写命令到本地队列，由持锁主循环串行执行</div>
<p><a href="/qr">查看导入二维码</a> ｜ 报告生成时间：{{.ReportTime}}</p>

<section id="tx-unknown">
<h2>交易创建未决核查（transaction unknown）</h2>
{{if not .TxRows}}<p class="muted">当前没有交易创建阶段的未决记录。</p>{{end}}
{{range .TxRows}}
{{$dev := .DeviceID}}{{$seq := .Seq}}{{$group := .RadioGroup}}
<div class="row">
  <div><strong>设备 {{$dev}}</strong> ｜ <span class="seq">seq: {{$seq}}</span> ｜ local_id: <code>{{.LocalID}}</code> ｜ state: <strong>{{.State}}</strong></div>
  <div>业务时间 req_time_sec: {{.ReqTimeSec}}（{{.ReqTimeText}}） ｜ 提交墙钟时间 submitted_at: {{.SubmittedAt}}（{{.SubmittedText}}）</div>
  {{if .LastError}}<div>错误摘要: {{.LastError}}</div>{{end}}
  <form method="post" action="/command" class="cmd-form" data-radio-group="{{$group}}" data-radio-target="serverId">
    <input type="hidden" name="deviceId" value="{{$dev}}">
    <input type="hidden" name="seq" value="{{$seq}}">
    <input type="hidden" name="serverId" value="">
    {{if .TxCandidates}}
    <table>
      <thead><tr><th>选择</th><th>候选主腿 serverId</th><th>时间</th><th>账户</th><th>金额</th><th>分类</th><th>comment</th><th>notes</th></tr></thead>
      <tbody>
      {{range .TxCandidates}}
      <tr>
        <td><input type="radio" name="{{$group}}" value="{{.ServerID}}"></td>
        <td><code>{{.ServerID}}</code></td>
        <td>{{.TimeText}}</td>
        <td>{{.AccountID}}</td>
        <td>{{.Amount}}</td>
        <td>{{.CategoryID}}</td>
        <td>{{.Comment}}</td>
        <td>{{.Notes}}</td>
      </tr>
      {{end}}
      </tbody>
    </table>
    {{else}}<p class="muted">暂无快照匹配候选，可复查重放或确认未创建。</p>{{end}}
    <div>
      <button type="submit" name="type" value="bind_tx">绑定所选已入账</button>
      <button type="submit" name="type" value="replay_once">新快照复查后重放一次</button>
      <button type="submit" name="type" value="return_failed">确认未创建并标失败</button>
    </div>
  </form>
</div>
{{end}}
</section>

<section id="pic-unknown">
<h2>图片上传阶段未决核查（picture_upload unknown）</h2>
{{if not .PicRows}}<p class="muted">当前没有图片上传阶段的未决记录。</p>{{end}}
{{range .PicRows}}
{{$dev := .DeviceID}}{{$seq := .Seq}}{{$group := .RadioGroup}}
<div class="row">
  <div><strong>设备 {{$dev}}</strong> ｜ <span class="seq">seq: {{$seq}}</span> ｜ local_id: <code>{{.LocalID}}</code> ｜ state: <strong>{{.State}}</strong></div>
  <div>staging_key: <code>{{.StagingKey}}</code> ｜ client_session_id: <code>{{.ClientSessionID}}</code></div>
  {{if .LastError}}<div>错误摘要: {{.LastError}}</div>{{end}}
  <form method="post" action="/command" class="cmd-form" data-radio-group="{{$group}}" data-radio-target="pictureId">
    <input type="hidden" name="deviceId" value="{{$dev}}">
    <input type="hidden" name="seq" value="{{$seq}}">
    <input type="hidden" name="stagingKey" value="{{.StagingKey}}">
    <input type="hidden" name="pictureId" value="">
    {{if .PicCandidates}}
    <table>
      <thead><tr><th>选择</th><th>pictureId</th><th>创建时间</th></tr></thead>
      <tbody>
      {{range .PicCandidates}}
      <tr>
        <td><input type="radio" name="{{$group}}" value="{{.PictureID}}"></td>
        <td><code>{{.PictureID}}</code></td>
        <td>{{.TimeText}}</td>
      </tr>
      {{end}}
      </tbody>
    </table>
    {{else}}<p class="muted">暂无 transaction_id=0 的近期图片候选。</p>{{end}}
    <div>
      <button type="submit" name="type" value="bind_pic">绑定所选图片</button>
      <button type="submit" name="type" value="retry_pic_upload">确认未上传并重试上传</button>
      <button type="submit" name="type" value="abandon_pic_and_fail">放弃整笔标失败</button>
    </div>
  </form>
</div>
{{end}}
</section>

<section id="batch-ledger">
<h2>批次与近期回放账本</h2>
{{if .Report.HasPendingBatch}}
<p>pending_batch: <strong>存在</strong>（batch_seq={{.Report.PendingBatchSeq}}，object_key=<code>{{.Report.PendingBatchKey}}</code>）</p>
{{else}}
<p>pending_batch: 无（batch_seq 无挂起批次）</p>
{{end}}
<table>
  <thead><tr><th>device_id</th><th>seq</th><th>local_id</th><th>status</th><th>code</th><th>server_id</th><th>confirmed</th><th>replayed_at</th><th>错误摘要</th></tr></thead>
  <tbody>
  {{range .Report.RecentLedger}}
  <tr><td>{{.DeviceID}}</td><td>{{.Seq}}</td><td>{{.LocalID}}</td><td>{{.Status}}</td><td>{{.Code}}</td><td>{{.ServerID}}</td><td>{{.Confirmed}}</td><td>{{.ReplayedText}}</td><td>{{.ErrorMessage}}</td></tr>
  {{end}}
  </tbody>
</table>
</section>

<section id="failed-commands">
<h2>最近失败命令提示（{{.FailedDir}}）</h2>
{{if not .FailedFiles}}<p class="muted">无失败命令文件。</p>{{else}}
<ul>
  {{range .FailedFiles}}<li><code>{{.Name}}</code>{{if .Detail}} — {{.Detail}}{{end}}</li>{{end}}
</ul>
{{end}}
</section>

<script>
document.addEventListener('submit', function (ev) {
  var f = ev.target;
  if (!f.classList || !f.classList.contains('cmd-form')) return;
  var group = f.getAttribute('data-radio-group');
  var target = f.getAttribute('data-radio-target');
  if (!group || !target) return;
  var checked = f.querySelector('input[type="radio"]:checked');
  var hidden = f.querySelector('input[name="' + target + '"]');
  if (checked && hidden) hidden.value = checked.value;
});
</script>
</body>
</html>`))

var qrPageTemplate = template.Must(template.New("qr-page").Parse(`<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>导入配置二维码</title></head>
<body>
<p><a href="/">返回状态页</a></p>
<img src="/qr.png" alt="配置二维码">
<p style="color:#b00020;font-weight:bold">二维码含桶读写密钥，仅限本机本人查看，切勿截图外传或提交到仓库</p>
</body>
</html>`))

// NewStatusHandler builds the loopback verification HTTP handler. POST /command
// ONLY enqueues an inbox command file via EnqueueCommand; it never writes state.db
// and never calls the ezbookkeeping API.
func NewStatusHandler(store *state.Store, inboxDir string, extraFailedDir string, qrPayloadFunc func() ([]byte, error), afterEnqueue func()) http.Handler {
	if strings.TrimSpace(extraFailedDir) == "" && inboxDir != "" {
		extraFailedDir = filepath.Join(inboxDir, "failed")
	}
	mux := http.NewServeMux()

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if store == nil || store.DB() == nil {
			http.Error(w, "store unavailable", http.StatusServiceUnavailable)
			return
		}
		rep, err := BuildStatusReport(r.Context(), store.DB())
		if err != nil {
			http.Error(w, "failed to build status report", http.StatusInternalServerError)
			return
		}
		data := pageData{Report: rep, ReportTime: formatUnixSec(rep.GeneratedAt)}
		for _, inf := range rep.InFlight {
			switch inf.Stage {
			case protocol.StageTransaction:
				data.TxRows = append(data.TxRows, txRowView{
					InFlightSummary: inf,
					RadioGroup:      fmt.Sprintf("bind-%s-%d", inf.DeviceID, inf.Seq),
				})
			case protocol.StagePictureUpload:
				data.PicRows = append(data.PicRows, picRowView{
					InFlightSummary: inf,
					RadioGroup:      fmt.Sprintf("pic-%s-%d", inf.DeviceID, inf.Seq),
				})
			}
		}
		data.FailedDir = extraFailedDir
		data.FailedFiles = listFailedFiles(extraFailedDir, 30)

		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		if err := statusPageTemplate.Execute(w, data); err != nil {
			return
		}
	})

	mux.HandleFunc("/command", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxCommandBodyBytes)
		if err := r.ParseForm(); err != nil {
			http.Error(w, "invalid form body", http.StatusBadRequest)
			return
		}
		seq, err := strconv.ParseInt(strings.TrimSpace(r.FormValue("seq")), 10, 64)
		if err != nil {
			http.Error(w, "invalid seq", http.StatusBadRequest)
			return
		}
		cmd := protocol.InboxCommand{
			ID:         strings.TrimSpace(r.FormValue("id")),
			Type:       r.FormValue("type"),
			DeviceID:   r.FormValue("deviceId"),
			Seq:        seq,
			ServerID:   r.FormValue("serverId"),
			PictureID:  r.FormValue("pictureId"),
			StagingKey: r.FormValue("stagingKey"),
			CreatedAt:  time.Now().UnixMilli(),
		}
		if cmd.DeviceID == "" {
			cmd.DeviceID = r.FormValue("device_id")
		}
		// Reject path-traversal or otherwise unsafe explicit IDs at HTTP boundary (400).
		if cmd.ID != "" && !safeIDRe.MatchString(cmd.ID) {
			http.Error(w, "invalid id", http.StatusBadRequest)
			return
		}
		// Radio fallback when JS is disabled: pull chosen value from radio group fields.
		if cmd.Type == protocol.ActionBindTx && strings.TrimSpace(cmd.ServerID) == "" {
			cmd.ServerID = firstFormValueWithPrefix(r, "bind-")
		}
		if cmd.Type == protocol.ActionBindPic && strings.TrimSpace(cmd.PictureID) == "" {
			cmd.PictureID = firstFormValueWithPrefix(r, "pic-")
		}
		filename, err := EnqueueCommand(inboxDir, cmd)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if afterEnqueue != nil {
			go func(fn func()) {
				defer func() { _ = recover() }()
				fn()
			}(afterEnqueue)
		}
		if strings.Contains(r.Header.Get("Accept"), "application/json") {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(map[string]any{"queued": true, "file": filename})
			return
		}
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})

	mux.HandleFunc("/qr", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_ = qrPageTemplate.Execute(w, nil)
	})

	mux.HandleFunc("/qr.png", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if qrPayloadFunc == nil {
			http.Error(w, "qr payload unavailable", http.StatusServiceUnavailable)
			return
		}
		payload, err := qrPayloadFunc()
		if err != nil || len(payload) == 0 {
			http.Error(w, "qr payload unavailable", http.StatusInternalServerError)
			return
		}
		pngBytes, err := qrcode.Encode(string(payload), qrcode.Medium, 360)
		if err != nil {
			http.Error(w, "failed to encode qr code", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(pngBytes)
	})

	return mux
}

func firstFormValueWithPrefix(r *http.Request, prefix string) string {
	for k, vals := range r.PostForm {
		if strings.HasPrefix(k, prefix) && len(vals) > 0 {
			return vals[0]
		}
	}
	return ""
}

func listFailedFiles(dir string, limit int) []failedFileView {
	if strings.TrimSpace(dir) == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	out := make([]failedFileView, 0, limit)
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") || e.IsDir() {
			continue
		}
		fv := failedFileView{Name: name}
		if strings.HasSuffix(name, ".err.txt") {
			if data, rErr := os.ReadFile(filepath.Join(dir, name)); rErr == nil {
				fv.Detail = truncateRunes(string(data), 200)
			}
		}
		out = append(out, fv)
		if len(out) >= limit {
			break
		}
	}
	return out
}

// isLoopbackListenHost validates that a listen host (from net.SplitHostPort) is
// strictly loopback: 127.0.0.0/8, ::1 or localhost. Wildcards (0.0.0.0, ::, ""),
// LAN IPs and non-loopback names are rejected.
func isLoopbackListenHost(ctx context.Context, host string) bool {
	host = strings.TrimSpace(host)
	if host == "" {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return false
	}
	for _, ip := range ips {
		if !ip.IsLoopback() {
			return false
		}
	}
	return true
}

// StartStatusServer listens on listenAddr (must be loopback) and serves handler
// until ctx is canceled, then gracefully shuts down. Returns an error immediately
// if listenAddr is invalid, non-loopback, or cannot be bound.
func StartStatusServer(ctx context.Context, listenAddr string, handler http.Handler) error {
	host, _, err := net.SplitHostPort(listenAddr)
	if err != nil {
		return fmt.Errorf("status: invalid listenAddr %q: %w", listenAddr, err)
	}
	if !isLoopbackListenHost(ctx, host) {
		return fmt.Errorf("status: refusing non-loopback listen address %q (host %q is not loopback)", listenAddr, host)
	}
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return fmt.Errorf("status: listen on %q: %w", listenAddr, err)
	}
	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
	}

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- srv.Serve(ln)
	}()

	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		err := <-serveErr
		if err == nil || errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case err := <-serveErr:
		if err == nil || errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
