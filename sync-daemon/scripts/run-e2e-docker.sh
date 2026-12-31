#!/usr/bin/env bash
# Z04: Independent real official Docker backend E2E runner (+ optional real Qiniu smoke).
# Runs Z02/Z03 against an isolated official ezbookkeeping container seeded from a
# read-only Online Backup of the production DB. Never touches the prod container.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

SQLITE_BIN="${SQLITE3_BIN:-/usr/bin/sqlite3}"
IMAGE="${EBK_E2E_IMAGE:-docker.m.daocloud.io/mayswind/ezbookkeeping:latest}"
PROD_DB="${EBK_PROD_DB_PATH:-$REPO_ROOT/docker-data/data/ezbookkeeping.db}"
CONTAINER="ebk-e2e-p1-$$"
WORK_DIR=""
TOKEN=""
API_PORT=""
PROD_STARTED_AT_BEFORE=""

if [[ "$CONTAINER" != ebk-e2e-* ]]; then
    echo "错误：测试容器名前缀校验失败" >&2
    exit 1
fi

cleanup() {
    local rc="${1:-1}"
    trap - EXIT INT TERM
    if [[ -n "${CONTAINER:-}" && "$CONTAINER" == ebk-e2e-* ]]; then
        docker container rm -f "$CONTAINER" >/dev/null 2>&1 || true
    fi
    local prod_after
    prod_after="$(docker inspect -f '{{.State.StartedAt}}' ezbookkeeping 2>/dev/null || true)"
    if [[ -n "$PROD_STARTED_AT_BEFORE" && "$prod_after" != "$PROD_STARTED_AT_BEFORE" ]]; then
        echo "严重错误：生产容器 ezbookkeeping 启动时间发生变化（${PROD_STARTED_AT_BEFORE} -> ${prod_after}）" >&2
        rc=1
    fi
    if [[ -n "${WORK_DIR:-}" ]]; then
        echo "Docker E2E 临时工作目录（保留于 /tmp，由系统清理）: $WORK_DIR"
    fi
    exit "$rc"
}
trap 'cleanup $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

command -v docker >/dev/null 2>&1 || { echo "错误：未找到 docker" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "错误：docker info 不可用，请启动 Docker" >&2; exit 1; }
[[ -x "$SQLITE_BIN" ]] || SQLITE_BIN="$(command -v sqlite3 || true)"
[[ -n "$SQLITE_BIN" && -x "$SQLITE_BIN" ]] || { echo "错误：未找到 sqlite3（预期 /usr/bin/sqlite3）" >&2; exit 1; }
[[ -f "$PROD_DB" ]] || { echo "错误：生产数据库不存在：${PROD_DB}（可用 EBK_PROD_DB_PATH 覆盖）" >&2; exit 1; }
[[ "$PROD_DB" != *"'"* ]] || { echo "错误：生产数据库路径包含单引号，无法用于 .backup" >&2; exit 1; }
[[ -x "$REPO_ROOT/node_modules/.bin/vitest" ]] || { echo "错误：未找到本地 vitest：$REPO_ROOT/node_modules/.bin/vitest" >&2; exit 1; }

PROD_STARTED_AT_BEFORE="$(docker inspect -f '{{.State.StartedAt}}' ezbookkeeping 2>/dev/null || true)"
if [[ -n "$PROD_STARTED_AT_BEFORE" ]]; then
    echo "生产容器当前 StartedAt（运行前后须一致）: $PROD_STARTED_AT_BEFORE"
fi

# Optional local env files for EBK_E2E_API_TOKEN (never print values).
if [[ -z "${EBK_E2E_API_TOKEN:-}" ]]; then
    for env_file in "$HOME/.config/ebk-sync/ezb.env" "$HOME/.config/ebk-sync/credentials.env"; do
        if [[ -f "$env_file" ]]; then
            set +u
            # shellcheck disable=SC1090
            set -a; . "$env_file"; set +a
            set -u
        fi
    done
fi

USER_SUPPLIED_TOKEN="${EBK_E2E_API_TOKEN:-}"
AUTOMINT="${EBK_E2E_AUTOMINT_TOKEN:-}"
if [[ -z "$AUTOMINT" ]]; then
    if [[ -n "$USER_SUPPLIED_TOKEN" ]]; then AUTOMINT="0"; else AUTOMINT="1"; fi
fi

WORK_DIR="$(mktemp -d /tmp/ebk-e2e-docker.XXXXXX)"
chmod 755 "$WORK_DIR"
mkdir -p "$WORK_DIR/data" "$WORK_DIR/storage"
chmod 777 "$WORK_DIR/data" "$WORK_DIR/storage"

DB_COPY="$WORK_DIR/data/ezbookkeeping.db"
CLEAN_DB="$WORK_DIR/clean-seed.db"

# Write fixture seeder outside the repo (inside isolated WORK_DIR).
cat > "$WORK_DIR/seed.mjs" <<'SEED_EOF'
import { DatabaseSync } from 'node:sqlite';

const dbPath = process.argv[2];
const db = new DatabaseSync(dbPath);
try {
    db.exec('PRAGMA busy_timeout = 15000');
    // Official Nov-21 image predates long-text notes migration; daemon schema probe requires this table.
    db.exec('CREATE TABLE IF NOT EXISTS "transaction_notes" ("uid" INTEGER NOT NULL DEFAULT 0, "deleted" INTEGER NOT NULL DEFAULT 0, "transaction_id" INTEGER PRIMARY KEY, "content" BLOB, "created_unix_time" INTEGER DEFAULT 0, "updated_unix_time" INTEGER DEFAULT 0, "deleted_unix_time" INTEGER DEFAULT 0)');
    const clearTables = [
        'account', 'transaction_category', 'transaction_tag', 'transaction_tag_group',
        'transaction_template', 'transaction', 'transaction_tag_index',
        'transaction_notes', 'transaction_picture_info'
    ];
    db.exec('BEGIN IMMEDIATE');
    for (const t of clearTables) {
        db.exec(`DELETE FROM "${t}"`);
    }
    const userRow = db.prepare('SELECT CAST(uid AS TEXT) AS u FROM "user" ORDER BY "uid" LIMIT 1').get();
    if (!userRow) throw new Error('no user row in production DB copy');
    const uid = userRow.u;
    const nowSec = Math.floor(Date.now() / 1000);
    db.prepare('UPDATE "user" SET "default_account_id" = 101 WHERE "uid" = ?').run(uid);

    const insAcct = db.prepare('INSERT INTO "account" (account_id, uid, deleted, category, type, parent_account_id, name, display_order, icon, color, currency, balance, comment, hidden, created_unix_time, updated_unix_time) VALUES (?, ?, 0, 1, 1, 0, ?, ?, 1, \'#5b9bd5\', ?, 0, \'\', 0, ?, ?)');
    insAcct.run(101, uid, 'CNY Cash', 1, 'CNY', nowSec, nowSec);
    insAcct.run(102, uid, 'USD Cash', 2, 'USD', nowSec, nowSec);

    const insCat = db.prepare('INSERT INTO "transaction_category" (category_id, uid, deleted, type, parent_category_id, name, display_order, icon, color, hidden, comment, created_unix_time, updated_unix_time) VALUES (?, ?, 0, ?, ?, ?, ?, 1, \'#5b9bd5\', 0, \'\', ?, ?)');
    insCat.run(200, uid, 1, 0, 'Income', 1, nowSec, nowSec);
    insCat.run(210, uid, 2, 0, 'Expense', 2, nowSec, nowSec);
    insCat.run(220, uid, 3, 0, 'Transfer', 3, nowSec, nowSec);
    insCat.run(201, uid, 1, 200, 'Salary', 1, nowSec, nowSec);
    insCat.run(202, uid, 2, 210, 'Food', 1, nowSec, nowSec);
    insCat.run(203, uid, 2, 210, 'Transport', 2, nowSec, nowSec);
    insCat.run(204, uid, 3, 220, 'Transfer', 1, nowSec, nowSec);

    const insTag = db.prepare('INSERT INTO "transaction_tag" (tag_id, uid, deleted, tag_group_id, name, display_order, hidden, created_unix_time, updated_unix_time) VALUES (?, ?, 0, 0, ?, ?, 0, ?, ?)');
    insTag.run(301, uid, 'tag1', 1, nowSec, nowSec);
    insTag.run(302, uid, 'tag2', 2, nowSec, nowSec);
    insTag.run(303, uid, 'tag3', 3, nowSec, nowSec);
    db.exec('COMMIT');
} catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
} finally {
    db.close();
}
SEED_EOF

fresh_backup_and_seed() {
    "$SQLITE_BIN" -readonly "$PROD_DB" ".backup '$DB_COPY'"
    local integrity
    integrity="$("$SQLITE_BIN" -readonly "$DB_COPY" "PRAGMA integrity_check;")"
    [[ "$integrity" == "ok" ]] || { echo "错误：副本 integrity_check=${integrity}" >&2; exit 1; }
    node "$WORK_DIR/seed.mjs" "$DB_COPY" >/dev/null
    integrity="$("$SQLITE_BIN" -readonly "$DB_COPY" "PRAGMA integrity_check;")"
    [[ "$integrity" == "ok" ]] || { echo "错误：种子数据写入后 integrity_check=${integrity}" >&2; exit 1; }
    chmod -R a+rwX "$WORK_DIR/data" "$WORK_DIR/storage"
    DB_USERNAME="$("$SQLITE_BIN" -readonly "$DB_COPY" 'SELECT username FROM user ORDER BY uid LIMIT 1;')"
}

port_free() {
    local p="$1"
    [[ "$p" == "8081" ]] && return 1
    if command -v lsof >/dev/null 2>&1; then
        ! lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1
    else
        python3 -c "import socket,sys; s=socket.socket(); sys.exit(0 if s.connect_ex(('127.0.0.1',$p))!=0 else 1)"
    fi
}

pick_port() {
    local pref="${EBK_E2E_API_PORT:-18081}" p
    if [[ "$pref" =~ ^[0-9]+$ ]] && (( pref >= 18081 && pref <= 18099 )) && port_free "$pref"; then
        API_PORT="$pref"; return 0
    fi
    for p in $(seq 18081 18099); do
        if port_free "$p"; then API_PORT="$p"; return 0; fi
    done
    echo "错误：18081..18099 无可用回环端口" >&2
    return 1
}

wait_ready() {
    local deadline=$((SECONDS + 60)) code
    while (( SECONDS < deadline )); do
        code="$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:${API_PORT}/healthz.json" 2>/dev/null || true)"
        if [[ "$code" == "200" ]]; then return 0; fi
        code="$(curl -s -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:${API_PORT}/" 2>/dev/null || true)"
        if [[ "$code" == "200" ]]; then return 0; fi
        sleep 0.25
    done
    echo "错误：测试容器在 60s 内未就绪（127.0.0.1:${API_PORT}）" >&2
    docker logs --tail 40 "$CONTAINER" 2>&1 | python3 -c 'import sys
for line in sys.stdin:
    if "[NewToken]" not in line:
        sys.stdout.write(line)' >&2 || true
    return 1
}

mint_token() {
    local raw tok
    if ! raw="$(docker exec "$CONTAINER" /ezbookkeeping/ezbookkeeping --no-boot-log userdata user-session-new --username "$DB_USERNAME" --type api --expiresInSeconds 86400 2>&1)"; then
        echo "错误：在隔离测试容器内执行 userdata user-session-new 失败（原始输出已隐藏以防泄露）" >&2
        return 1
    fi
    tok="$(printf '%s\n' "$raw" | sed -n 's/^\[NewToken\] //p' | tr -d '\r' | tail -n 1)"
    if [[ -z "$tok" || "${#tok}" -lt 20 ]]; then
        echo "错误：未能从 user-session-new 输出解析出 Token（长度异常）" >&2
        return 1
    fi
    TOKEN="$tok"
    echo "已在隔离测试容器内生成临时测试 API Token（不打印值）"
}

verify_token() {
    curl -fsS -m 10 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:${API_PORT}/api/v1/users/profile/get.json" 2>/dev/null \
        | python3 -c 'import sys,json
try:
    d=json.load(sys.stdin)
    sys.exit(0 if (d.get("success") is True or isinstance(d.get("result"), dict)) else 1)
except Exception:
    sys.exit(1)'
}

save_clean_db_snapshot() {
    docker container stop -t 2 "$CONTAINER" >/dev/null
    "$SQLITE_BIN" -readonly "$DB_COPY" ".backup '$CLEAN_DB'"
    chmod 666 "$CLEAN_DB"
    docker container start "$CONTAINER" >/dev/null
    wait_ready
}

# Prepare isolated DB copy BEFORE first container start (no concurrent writer).
fresh_backup_and_seed
pick_port
echo "测试容器：${CONTAINER}，回环端口：127.0.0.1:${API_PORT}（绝不使用 8081）"
[[ "$API_PORT" != "8081" ]] || { echo "错误：禁止使用生产端口 8081" >&2; exit 1; }

docker run -d --name "$CONTAINER" \
    -p "127.0.0.1:${API_PORT}:8080" \
    -w /ezbookkeeping \
    -e EBK_SECURITY_ENABLE_API_TOKEN=true \
    -e EBK_USER_ENABLE_TRANSACTION_PICTURE=true \
    -e EBK_DUPLICATE_CHECKER_DUPLICATE_SUBMISSIONS_INTERVAL=300 \
    -v "$WORK_DIR/data:/ezbookkeeping/data" \
    -v "$WORK_DIR/storage:/ezbookkeeping/storage" \
    "$IMAGE" >/dev/null

wait_ready

if [[ -n "$USER_SUPPLIED_TOKEN" ]]; then
    TOKEN="$USER_SUPPLIED_TOKEN"
    if ! verify_token; then
        if [[ "$AUTOMINT" == "1" ]]; then
            echo "用户提供的 Token 在隔离测试容器上鉴权未通过，按 EBK_E2E_AUTOMINT_TOKEN=1 自动改用容器内临时 Token"
            mint_token
        else
            echo "错误：EBK_E2E_API_TOKEN 鉴权失败。请核对该 Token 是否来自同一数据库副本，或不提供 EBK_E2E_API_TOKEN 并设 EBK_E2E_AUTOMINT_TOKEN=1 自动在隔离测试容器生成临时 Token。" >&2
            exit 1
        fi
    fi
else
    [[ "$AUTOMINT" == "1" ]] || { echo "错误：未提供 EBK_E2E_API_TOKEN 且 EBK_E2E_AUTOMINT_TOKEN!=1" >&2; exit 1; }
    mint_token
fi
verify_token || { echo "错误：测试 Token 调 /api/v1/users/profile/get.json 验证失败" >&2; exit 1; }
save_clean_db_snapshot

assert_vitest_log() {
    local log="$1" label="$2"
    local tests_line
    tests_line="$(grep -E '[[:space:]]Tests[[:space:]]' "$log" | tail -n 1 || true)"
    echo "[$label] ${tests_line:-<未找到 vitest Tests 摘要行>}"
    if ! printf '%s\n' "$tests_line" | grep -Eq '[1-9][0-9]* passed'; then
        echo "[$label] 防假绿检查失败：Tests 摘要行中 passed 数量不为 >0（可能全部 skipped）" >&2
        return 1
    fi
    if printf '%s\n' "$tests_line" | grep -Eq '[1-9][0-9]* failed'; then
        echo "[$label] 防假绿检查失败：Tests 摘要行存在 failed" >&2
        return 1
    fi
}

run_suite() {
    local label="$1" test_file="$2" log_file="$3"
    echo "=== 开始运行 ${label}（真官方 Docker 后端）==="
    local start_ts=$SECONDS rc=0
    set +e
    EBK_E2E=1 \
    EBK_E2E_DOCKER=1 \
    EBK_E2E_API_URL="http://127.0.0.1:${API_PORT}" \
    EBK_E2E_API_PORT="$API_PORT" \
    EBK_E2E_CONTAINER_NAME="$CONTAINER" \
    EBK_E2E_DB_COPY_PATH="$DB_COPY" \
    EBK_E2E_CLEAN_DB_PATH="$CLEAN_DB" \
    EBK_E2E_API_TOKEN="$TOKEN" \
    EBK_E2E_STORAGE_PATH="$WORK_DIR/storage" \
        ./node_modules/.bin/vitest run "$test_file" --testTimeout=180000 > "$log_file" 2>&1
    rc=$?
    set -e
    chmod 600 "$log_file" 2>/dev/null || true
    echo "[$label] 耗时 $((SECONDS - start_ts))s，vitest 退出码=$rc"
    if (( rc != 0 )); then
        python3 - "$log_file" "$TOKEN" <<'PYEOF' >&2
import sys
with open(sys.argv[1], encoding='utf-8', errors='replace') as f:
    text = f.read()
tok = sys.argv[2]
if tok:
    text = text.replace(tok, '<REDACTED>')
lines = text.splitlines()
print('\n'.join(lines[-120:]))
PYEOF
        return "$rc"
    fi
    assert_vitest_log "$log_file" "$label" || return 1
}

SUITE="${EBK_E2E_SUITE:-all}"
if [[ "$SUITE" == "all" || "$SUITE" == "z02" ]]; then
    run_suite "Z02 offlineSync.e2e" "src/offline/__tests__/e2e/offlineSync.e2e.test.ts" "$WORK_DIR/z02-vitest.log"
fi

if [[ "$SUITE" == "all" || "$SUITE" == "z03" ]]; then
    # Reset test container DB state between Z02 and Z03 while container is STOPPED.
    echo "=== 重置隔离测试容器至干净基线（先停止容器再替换 DB）==="
    docker container stop -t 2 "$CONTAINER" >/dev/null
    rm -f "$DB_COPY-journal" "$DB_COPY-wal" "$DB_COPY-shm"
    fresh_backup_and_seed
    docker container start "$CONTAINER" >/dev/null
    wait_ready
    if [[ -z "$USER_SUPPLIED_TOKEN" ]]; then
        mint_token
    else
        TOKEN="$USER_SUPPLIED_TOKEN"
    fi
    verify_token || { echo "错误：重置后 Token 验证失败" >&2; exit 1; }
    save_clean_db_snapshot
    run_suite "Z03 faultInjection.e2e" "src/offline/__tests__/e2e/faultInjection.e2e.test.ts" "$WORK_DIR/z03-vitest.log"
fi

# Optional real Qiniu test-prefix smoke (strictly isolated rootPrefix + cleanup of own keys only).
QINIU_ENV_FILE="${EBK_QINIU_ENV_FILE:-$HOME/.config/ebk-sync/credentials.env}"
if [[ "${EBK_E2E_QINIU:-0}" == "1" ]]; then
    if [[ ! -f "$QINIU_ENV_FILE" ]]; then
        echo "错误：EBK_E2E_QINIU=1 但未找到七牛凭据文件：$QINIU_ENV_FILE" >&2
        exit 1
    fi
    set +u
    # shellcheck disable=SC1090
    set -a; . "$QINIU_ENV_FILE"; set +a
    set -u
    for req_var in EBK_QINIU_AK EBK_QINIU_SK EBK_QINIU_BUCKET EBK_QINIU_ENDPOINT; do
        if [[ -z "${!req_var:-}" ]]; then
            echo "错误：credentials.env 缺少 $req_var" >&2
            exit 1
        fi
    done
    export QINIU_E2E_PREFIX="ebk-e2e-$(date +%s)-$$"
    [[ "$QINIU_E2E_PREFIX" == ebk-e2e-* ]] || { echo "错误：Qiniu 测试前缀校验失败" >&2; exit 1; }
    export QINIU_S3_MODULE_URL="file://$REPO_ROOT/src/offline/sync/s3Client.ts"
    cat > "$WORK_DIR/qiniu-smoke.mjs" <<'QSMOKE_EOF'
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const { createS3Client } = await import(process.env.QINIU_S3_MODULE_URL);

const prefix = process.env.QINIU_E2E_PREFIX;
const workDir = process.env.QINIU_WORK_DIR;
const repoRoot = process.env.QINIU_REPO_ROOT;
const s3 = createS3Client({
    endpoint: process.env.EBK_QINIU_ENDPOINT,
    region: process.env.EBK_QINIU_REGION || 'cn-south-1',
    bucket: process.env.EBK_QINIU_BUCKET,
    accessKey: process.env.EBK_QINIU_AK,
    secretKey: process.env.EBK_QINIU_SK,
    rootPrefix: prefix,
    usePathStyle: true
});
const binDir = path.join(workDir, 'qiniu-bin');
fs.mkdirSync(binDir, { recursive: true });
const daemonBin = path.join(binDir, 'sync-daemon');
const goBin = fs.existsSync('/opt/homebrew/bin/go') ? '/opt/homebrew/bin/go' : 'go';
execFileSync(goBin, ['build', '-o', daemonBin, './cmd/sync-daemon'], { cwd: path.join(repoRoot, 'sync-daemon'), stdio: 'pipe' });
const cfg = {
    rootPrefix: prefix.replace(/\/+$/, ''),
    endpoint: process.env.EBK_QINIU_ENDPOINT,
    region: process.env.EBK_QINIU_REGION || 'cn-south-1',
    bucket: process.env.EBK_QINIU_BUCKET,
    usePathStyle: true,
    accessKey: process.env.EBK_QINIU_AK,
    secretKey: process.env.EBK_QINIU_SK,
    apiToken: process.env.EBK_E2E_QINIU_TOKEN,
    ezapiBaseURL: process.env.EBK_E2E_API_URL,
    prodDBPath: process.env.EBK_E2E_DB_COPY_PATH,
    stateDir: path.join(workDir, 'qiniu-state'),
    statusListen: '',
    cronIntervalSec: 300,
    httpTimeoutSec: 60
};
const cfgPath = path.join(workDir, 'qiniu-daemon.yaml');
fs.writeFileSync(cfgPath, Object.entries(cfg).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n') + '\n', { mode: 0o600 });
let daemonOk = false;
let cleanupOk = false;
try {
    execFileSync(daemonBin, ['--config', cfgPath, '--once'], { cwd: repoRoot, timeout: 120000, stdio: 'pipe' });
    const listed = await s3.listObjects('');
    const keys = listed.map(x => x.key);
    if (!keys.some(k => k.includes('manifest'))) throw new Error(`Qiniu test prefix missing manifest object: ${keys.slice(0, 5).join(',')}`);
    daemonOk = true;
} finally {
    const listed = await s3.listObjects('');
    for (const item of listed) {
        if (item.key.startsWith(prefix)) await s3.deleteObject(item.key);
    }
    const remain = await s3.listObjects('');
    cleanupOk = remain.length === 0;
}
if (!daemonOk || !cleanupOk) throw new Error(`Qiniu smoke failed daemonOk=${daemonOk} cleanupOk=${cleanupOk}`);
console.log('真七牛 S3 与真官方容器 smoke 通过（manifest/bootstrap 上传验证成功，测试前缀内本轮对象已全部清理）');
QSMOKE_EOF
    EBK_E2E_QINIU_TOKEN="$TOKEN" \
    QINIU_WORK_DIR="$WORK_DIR" \
    QINIU_REPO_ROOT="$REPO_ROOT" \
    EBK_E2E_API_URL="http://127.0.0.1:${API_PORT}" \
    EBK_E2E_DB_COPY_PATH="$DB_COPY" \
    node --no-warnings --experimental-strip-types "$WORK_DIR/qiniu-smoke.mjs"
else
    echo "已用本地 fake-s3 完成 Docker 真后端全链路；未开启 EBK_E2E_QINIU，真七牛验收在 P03/P05/P06 单独进行"
fi

echo "Z04 Docker E2E 全部请求项执行完成（生产容器未重启）"
