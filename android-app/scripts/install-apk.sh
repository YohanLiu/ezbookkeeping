#!/usr/bin/env bash
# Install ezbookkeeping Android APK to a connected device and launch it (B04).
# Usage: install-apk.sh [apk-path]
# Env:
#   ADB / ANDROID_HOME      locate adb (ADB explicit path > $ANDROID_HOME/platform-tools/adb > PATH)
#   ANDROID_SERIAL / ANDROID_DEVICE   target device serial when multiple devices are connected
#   PACKAGE_NAME            package id to verify/launch (default dev.yohan.ezbookkeeping)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
PACKAGE_NAME="${PACKAGE_NAME:-dev.yohan.ezbookkeeping}"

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

APK_PATH="${1:-}"
if [[ -z "$APK_PATH" ]]; then
    APK_PATH="$(find_latest_apk "$REPO_ROOT/android-app/android/app/build/outputs/apk/release")"
    if [[ -z "$APK_PATH" ]]; then
        APK_PATH="$(find_latest_apk "$REPO_ROOT/android-app/android/app/build/outputs/apk/debug")"
    fi
fi

if [[ -z "$APK_PATH" ]]; then
    echo "错误：未找到 APK 文件，请先构建 APK 或通过参数指定 APK 路径。" >&2
    echo "默认搜索目录：android-app/android/app/build/outputs/apk/release/ 或 debug/。" >&2
    exit 1
fi
if [[ ! -f "$APK_PATH" ]]; then
    echo "错误：APK 文件不存在: $APK_PATH" >&2
    exit 1
fi
case "$APK_PATH" in
    *.apk|*.APK) ;;
    *)
        echo "错误：指定文件不是 .apk 安装包: $APK_PATH" >&2
        exit 1
        ;;
esac
if [[ ! -s "$APK_PATH" ]]; then
    echo "错误：APK 文件为空（0 字节）: $APK_PATH" >&2
    exit 1
fi
APK_PATH="$(cd "$(dirname "$APK_PATH")" && pwd)/$(basename "$APK_PATH")"

ADB_BIN=""
if [[ -n "${ADB:-}" ]]; then
    ADB_BIN="$ADB"
elif [[ -n "${ANDROID_HOME:-}" && -x "${ANDROID_HOME}/platform-tools/adb" ]]; then
    ADB_BIN="${ANDROID_HOME}/platform-tools/adb"
else
    ADB_BIN="$(command -v adb 2>/dev/null || true)"
fi

if [[ -z "$ADB_BIN" ]] || [[ ! -x "$ADB_BIN" ]]; then
    echo "错误：找不到可执行的 adb。" >&2
    echo "请安装 Android SDK Platform-Tools，并设置 ANDROID_HOME 或将 adb 加入 PATH（也可通过 ADB=/path/to/adb 指定）。" >&2
    exit 1
fi

# Enumerate online devices (state == "device") for deterministic target selection.
DEVICE_OUTPUT="$("$ADB_BIN" devices 2>/dev/null || true)"
ONLINE_SERIALS=()
while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([^[:space:]]+)[[:space:]]+device$ ]]; then
        ONLINE_SERIALS+=( "${BASH_REMATCH[1]}" )
    fi
done <<< "$DEVICE_OUTPUT"

TARGET_SERIAL="${ANDROID_SERIAL:-${ANDROID_DEVICE:-}}"
ADB_ARGS=()
if [[ -n "$TARGET_SERIAL" ]]; then
    ADB_ARGS=( -s "$TARGET_SERIAL" )
elif (( ${#ONLINE_SERIALS[@]} == 0 )); then
    echo "错误：未检测到在线的安卓设备（请连接手机、开启 USB 调试并在手机上允许调试授权）。" >&2
    echo "当前 adb devices 输出：" >&2
    printf '%s\n' "$DEVICE_OUTPUT" >&2
    exit 1
elif (( ${#ONLINE_SERIALS[@]} > 1 )); then
    echo "错误：检测到多台在线安卓设备（${ONLINE_SERIALS[*]}），请通过 ANDROID_SERIAL=<序列号> 指定目标设备后重试。" >&2
    exit 1
else
    TARGET_SERIAL="${ONLINE_SERIALS[0]}"
    ADB_ARGS=( -s "$TARGET_SERIAL" )
fi

if ! STATE_OUTPUT="$("$ADB_BIN" "${ADB_ARGS[@]}" get-state 2>&1)"; then
    echo "错误：目标设备 $TARGET_SERIAL 不在线或不可用（adb get-state 失败）。" >&2
    printf '%s\n' "$STATE_OUTPUT" >&2
    exit 1
fi
STATE_CLEAN="$(printf '%s' "$STATE_OUTPUT" | tr -d '[:space:]')"
if [[ "$STATE_CLEAN" != "device" ]]; then
    echo "错误：目标设备状态异常（get-state 返回: $STATE_OUTPUT）。" >&2
    exit 1
fi

echo "开始向设备 $TARGET_SERIAL 安装 APK: $APK_PATH"
set +e
INSTALL_OUTPUT="$("$ADB_BIN" "${ADB_ARGS[@]}" install -r "$APK_PATH" 2>&1)"
INSTALL_RC=$?
set -e
printf '%s\n' "$INSTALL_OUTPUT"

if [[ "$INSTALL_OUTPUT" == *"INSTALL_FAILED_UPDATE_INCOMPATIBLE"* ]]; then
    echo "手机已装签名不同的旧测试包，请先手动卸载旧包（注意会清本地未同步草稿）后重试" >&2
    exit 1
fi
if (( INSTALL_RC != 0 )) || [[ "$INSTALL_OUTPUT" != *"Success"* ]] || [[ "$INSTALL_OUTPUT" == *"Failure"* ]]; then
    echo "APK 安装失败，请根据上方 adb 输出排查。" >&2
    exit 1
fi

if ! PM_PATH_OUTPUT="$("$ADB_BIN" "${ADB_ARGS[@]}" shell pm path "$PACKAGE_NAME" 2>&1)"; then
    echo "错误：安装后未能在设备上找到包 $PACKAGE_NAME（pm path 失败）：$PM_PATH_OUTPUT" >&2
    exit 1
fi
echo "包路径校验：$PM_PATH_OUTPUT"

set +e
MONKEY_OUTPUT="$("$ADB_BIN" "${ADB_ARGS[@]}" shell monkey -p "$PACKAGE_NAME" -c android.intent.category.LAUNCHER 1 2>&1)"
MONKEY_RC=$?
set -e
printf '%s\n' "$MONKEY_OUTPUT"
if (( MONKEY_RC != 0 )) || [[ "$MONKEY_OUTPUT" == *"No activities found"* ]]; then
    echo "APK 已安装，但拉起应用失败（请手动点击应用图标启动）。" >&2
    exit 1
fi

echo "APK 安装成功并已拉起应用（${PACKAGE_NAME}，设备 ${TARGET_SERIAL}）。"
