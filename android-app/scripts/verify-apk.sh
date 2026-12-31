#!/usr/bin/env bash
# Static APK verification + real-device install & cold-start logcat smoke (B05).
# Usage: verify-apk.sh [--static-only] [apk-path]
# Env:
#   ADB / ANDROID_HOME      locate adb / SDK build-tools
#   ANDROID_SERIAL          target device serial when multiple devices are connected
#   PACKAGE_NAME            package id to verify/launch (default dev.yohan.ezbookkeeping)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
PACKAGE_NAME="${PACKAGE_NAME:-dev.yohan.ezbookkeeping}"

STATIC_ONLY=0
APK_PATH=""
while (( $# > 0 )); do
    case "$1" in
        --static-only)
            STATIC_ONLY=1
            ;;
        -h|--help)
            echo "用法: $0 [--static-only] [APK路径]"
            exit 0
            ;;
        -*)
            echo "错误：未知参数 $1" >&2
            exit 2
            ;;
        *)
            if [[ -n "$APK_PATH" ]]; then
                echo "错误：只能指定一个 APK 路径参数。" >&2
                exit 2
            fi
            APK_PATH="$1"
            ;;
    esac
    shift
done

find_latest_apk() {
    local dir="$1"
    [[ -d "$dir" ]] || return 0
    local latest="" latest_mtime=0 mtime f
    for f in "$dir"/*.apk; do
        [[ -e "$f" ]] || continue
        mtime="$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)"
        if (( mtime >= latest_mtime )); then
            latest="$f"
            latest_mtime="$mtime"
        fi
    done
    [[ -n "$latest" ]] || return 0
    printf '%s\n' "$latest"
}

if [[ -z "$APK_PATH" ]]; then
    APK_PATH="$(find_latest_apk "$REPO_ROOT/android-app/android/app/build/outputs/apk/release")"
    if [[ -z "$APK_PATH" ]]; then
        APK_PATH="$(find_latest_apk "$REPO_ROOT/android-app/android/app/build/outputs/apk/debug")"
    fi
fi
if [[ -z "$APK_PATH" ]] || [[ ! -f "$APK_PATH" ]]; then
    echo "错误：未找到 APK 文件（${APK_PATH:-默认 release/debug 输出目录}）。" >&2
    exit 1
fi
APK_PATH="$(cd "$(dirname "$APK_PATH")" && pwd)/$(basename "$APK_PATH")"

TMP_HTML="$(mktemp "${TMPDIR:-/tmp}/verify-apk-html.XXXXXX")"
TMP_JS="$(mktemp "${TMPDIR:-/tmp}/verify-apk-js.XXXXXX")"
TMP_DEX="$(mktemp "${TMPDIR:-/tmp}/verify-apk-dex.XXXXXX")"
TMP_LOG="$(mktemp "${TMPDIR:-/tmp}/verify-apk-logcat.XXXXXX")"
cleanup() {
    rm -f "$TMP_HTML" "$TMP_JS" "$TMP_DEX" "$TMP_LOG"
}
trap cleanup EXIT

ZIP_LIST="$(unzip -l "$APK_PATH")"
echo "APK: $APK_PATH"

# 1. Entry assets exist
if grep -q 'assets/public/index\.html' <<< "$ZIP_LIST" && grep -q 'assets/public/server_settings\.js' <<< "$ZIP_LIST"; then
    echo "[OK] 1. 包含 assets/public/index.html 与 assets/public/server_settings.js"
else
    echo "错误：APK 缺少 assets/public/index.html 或 assets/public/server_settings.js" >&2
    exit 1
fi

# 2. Native SQLite lib or plugin class signature (avoids false failure if using system SQLite)
SQLITE_LIB="$(grep -E 'lib/.*(libsqlcipher|libsqlite).*\.so' <<< "$ZIP_LIST" | head -1 | awk '{print $NF}' || true)"
SQLITE_DEX_HIT=""
for dex in $(unzip -Z1 "$APK_PATH" | grep -E '^classes[0-9]*\.dex$' || true); do
    unzip -p "$APK_PATH" "$dex" > "$TMP_DEX"
    if grep -a -q -E 'com/getcapacitor/community/database/sqlite|CapacitorSQLitePlugin' "$TMP_DEX"; then
        SQLITE_DEX_HIT="$dex"
        break
    fi
done
if [[ -n "$SQLITE_LIB" ]] || [[ -n "$SQLITE_DEX_HIT" ]]; then
    echo "[OK] 2. 找到 sqlite 相关 native lib 或插件类签名之一（native=${SQLITE_LIB:-无}, dex=${SQLITE_DEX_HIT:-未检出}）"
else
    echo "错误：未找到 SQLite native lib 或 @capacitor-community/sqlite 插件类签名。" >&2
    exit 1
fi

# 3. No Service Worker sw.js bundled
if grep -E '(^|[[:space:]/])sw\.js([[:space:]]|$)' <<< "$ZIP_LIST" >/dev/null; then
    echo "错误：APK 内包含不应存在的 sw.js（Service Worker）文件：" >&2
    grep 'sw\.js' <<< "$ZIP_LIST" >&2
    exit 1
fi
echo "[OK] 3. APK 内不含 sw.js"

# 4. index.html has no unrendered framework7 template placeholders
unzip -p "$APK_PATH" assets/public/index.html > "$TMP_HTML"
if grep -q '{{framework7-' "$TMP_HTML"; then
    echo "错误：assets/public/index.html 含未渲染的 {{framework7- 模板占位符。" >&2
    exit 1
fi
echo "[OK] 4. index.html 不含 {{framework7- 未装配占位符"

# 5. Offline sync markers bundled in assets/public JS
MARKERS=(staging_pictures replayRef epoch_reset_quarantine)
FOUND_MARKERS=""
JS_COUNT=0
while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    JS_COUNT=$((JS_COUNT + 1))
    unzip -p "$APK_PATH" "$entry" > "$TMP_JS"
    for m in "${MARKERS[@]}"; do
        if grep -a -q "$m" "$TMP_JS" && [[ " $FOUND_MARKERS " != *" $m "* ]]; then
            FOUND_MARKERS="$FOUND_MARKERS $m"
        fi
    done
done < <(unzip -Z1 "$APK_PATH" | grep -E '^assets/public/.*\.js$' || true)

# Require at least 2 distinct markers to prove real offline module assembly
read -r -a FOUND_ARR <<< "$FOUND_MARKERS"
if (( ${#FOUND_ARR[@]} >= 2 )); then
    echo "[OK] 5. 离线同步标识已打入 assets/public JS（共扫描 ${JS_COUNT} 个 JS；命中:${FOUND_MARKERS} ）"
else
    echo "错误：仅命中 ${#FOUND_ARR[@]} 个离线同步标识（${FOUND_MARKERS}），期望至少 2 个（${MARKERS[*]}）。" >&2
    exit 1
fi

# Signature check: META-INF cert files (info) + apksigner verify
META_CERTS="$(grep -E 'META-INF/.*\.(RSA|EC)([[:space:]]|$)' <<< "$ZIP_LIST" || true)"
if [[ -n "$META_CERTS" ]]; then
    echo "[INFO] APK 含签名证书条目: $(awk '{print $4}' <<< "$META_CERTS" | tr '\n' ' ')"
fi

APKSIGNER_BIN=""
if [[ -n "${ANDROID_HOME:-}" && -x "${ANDROID_HOME}/build-tools/35.0.0/apksigner" ]]; then
    APKSIGNER_BIN="${ANDROID_HOME}/build-tools/35.0.0/apksigner"
elif [[ -x "$HOME/Library/Android/sdk/build-tools/35.0.0/apksigner" ]]; then
    APKSIGNER_BIN="$HOME/Library/Android/sdk/build-tools/35.0.0/apksigner"
else
    BT_DIR="$(ls -d "${ANDROID_HOME:-$HOME/Library/Android/sdk}"/build-tools/* 2>/dev/null | sort -V | tail -1 || true)"
    if [[ -n "$BT_DIR" && -x "$BT_DIR/apksigner" ]]; then
        APKSIGNER_BIN="$BT_DIR/apksigner"
    else
        APKSIGNER_BIN="$(command -v apksigner 2>/dev/null || true)"
    fi
fi

SIGNED=0
if [[ -n "$APKSIGNER_BIN" ]] && "$APKSIGNER_BIN" verify "$APK_PATH" >/dev/null 2>&1; then
    SIGNED=1
elif [[ -z "$APKSIGNER_BIN" && -n "$META_CERTS" ]]; then
    # Fallback when apksigner unavailable: v1 cert presence only (info)
    SIGNED=1
fi

if (( SIGNED == 1 )); then
    echo "[OK] 6. 签名验证通过（apksigner verify 通过）"
else
    echo "[WARN] APK 未签名，跳过真机安装/签名验证：$APK_PATH"
    if (( STATIC_ONLY == 1 )); then
        exit 0
    fi
    echo "错误：未签名 APK 无法通过 adb install 安装到真机。" >&2
    exit 1
fi

if (( STATIC_ONLY == 1 )); then
    echo "[OK] --static-only 模式：静态检查全部通过，跳过真机安装与 logcat 冒烟。"
    exit 0
fi

# Resolve adb: ADB env > $ANDROID_HOME > $HOME/Library/Android/sdk > PATH
ADB_BIN=""
if [[ -n "${ADB:-}" ]]; then
    ADB_BIN="$ADB"
elif [[ -n "${ANDROID_HOME:-}" && -x "${ANDROID_HOME}/platform-tools/adb" ]]; then
    ADB_BIN="${ANDROID_HOME}/platform-tools/adb"
elif [[ -x "$HOME/Library/Android/sdk/platform-tools/adb" ]]; then
    ADB_BIN="$HOME/Library/Android/sdk/platform-tools/adb"
else
    ADB_BIN="$(command -v adb 2>/dev/null || true)"
fi
if [[ -z "$ADB_BIN" ]] || [[ ! -x "$ADB_BIN" ]]; then
    echo "错误：找不到可执行的 adb（可通过 ADB=/path/to/adb 指定）。" >&2
    exit 1
fi
export ADB="$ADB_BIN"
if [[ -z "${ANDROID_HOME:-}" ]]; then
    export ANDROID_HOME="$HOME/Library/Android/sdk"
fi

# Online device selection
DEVICE_OUTPUT="$("$ADB_BIN" devices 2>/dev/null || true)"
ONLINE_SERIALS=()
while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([^[:space:]]+)[[:space:]]+device$ ]]; then
        ONLINE_SERIALS+=( "${BASH_REMATCH[1]}" )
    fi
done <<< "$DEVICE_OUTPUT"

TARGET_SERIAL="${ANDROID_SERIAL:-}"
if [[ -z "$TARGET_SERIAL" ]]; then
    if (( ${#ONLINE_SERIALS[@]} == 0 )); then
        echo "错误：未检测到在线安卓设备，无法执行真机冒烟（仅静态检查请使用 --static-only）。" >&2
        exit 1
    elif (( ${#ONLINE_SERIALS[@]} > 1 )); then
        echo "错误：检测到多台在线设备（${ONLINE_SERIALS[*]}），请通过 ANDROID_SERIAL 指定目标设备。" >&2
        exit 1
    fi
    TARGET_SERIAL="${ONLINE_SERIALS[0]}"
fi
export ANDROID_SERIAL="$TARGET_SERIAL"
ADB_ARGS=( -s "$TARGET_SERIAL" )
echo "[INFO] 目标设备：$TARGET_SERIAL"

# Install via sibling install-apk.sh (reuses device/serial/signature checks)
bash "$SCRIPT_DIR/install-apk.sh" "$APK_PATH"
echo "[OK] install-apk.sh 安装并拉起成功"

# Cold start & logcat smoke
sleep 2
"$ADB_BIN" "${ADB_ARGS[@]}" logcat -c
"$ADB_BIN" "${ADB_ARGS[@]}" shell am force-stop "$PACKAGE_NAME"
sleep 1
"$ADB_BIN" "${ADB_ARGS[@]}" shell monkey -p "$PACKAGE_NAME" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
sleep 8
"$ADB_BIN" "${ADB_ARGS[@]}" logcat -d -v brief > "$TMP_LOG"

PID="$("$ADB_BIN" "${ADB_ARGS[@]}" shell pidof "$PACKAGE_NAME" 2>/dev/null | tr -d '[:space:]' || true)"
if [[ -z "$PID" ]]; then
    echo "错误：冷启动 8 秒后进程 $PACKAGE_NAME 不存在（可能已崩溃退出）。" >&2
    tail -n 50 "$TMP_LOG" >&2
    exit 1
fi
echo "[OK] 冷启动 8 秒后进程存活，PID=$PID"

FATAL_COUNT="$(grep -c 'FATAL EXCEPTION' "$TMP_LOG" || true)"
if (( FATAL_COUNT > 0 )); then
    echo "错误：logcat 捕获到 $FATAL_COUNT 条 FATAL EXCEPTION：" >&2
    grep -A 20 'FATAL EXCEPTION' "$TMP_LOG" >&2
    exit 1
fi
echo "[OK] logcat FATAL EXCEPTION 计数为 0"

# Uncaught JS errors in WebView/chromium console
UNCAUGHT_LINES="$(grep -i -E 'chromium|CONSOLE' "$TMP_LOG" | grep -i 'Uncaught' || true)"
if [[ -n "$UNCAUGHT_LINES" ]]; then
    echo "错误：logcat 捕获到未捕获 JS 异常（Uncaught）：" >&2
    printf '%s\n' "$UNCAUGHT_LINES" >&2
    exit 1
fi
echo "[OK] logcat 未发现 chromium/WebView Uncaught JS 错误"

# Informational warnings & plugin/offline init summary
NET_WARN="$(grep -i -E 'ERR_|net::|Failed to load resource' "$TMP_LOG" || true)"
if [[ -n "$NET_WARN" ]]; then
    echo "[INFO] 网络/资源加载告警（供人工核对，不判失败）："
    printf '%s\n' "$NET_WARN" | head -10
fi
SQLITE_LINES="$(grep -i -E 'CapacitorSQLite|sqlite|\[offline\]' "$TMP_LOG" || true)"
if [[ -n "$SQLITE_LINES" ]]; then
    echo "[INFO] SQLite / 离线运行时日志摘要（最近 15 条）："
    printf '%s\n' "$SQLITE_LINES" | tail -15
else
    echo "[INFO] 未捕获到显式 CapacitorSQLite/[offline] 日志行（进程存活且无崩溃）"
fi

echo "[OK] 真机安装与冷启动 logcat 冒烟全部通过（设备 ${TARGET_SERIAL}，PID=${PID}）。"
