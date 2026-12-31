#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$(dirname "$SCRIPT_DIR")")"

KEYSTORE_PROPERTIES_FILE="${EBK_KEYSTORE_PROPERTIES:-${HOME}/.config/ebk-sync/android-keystore.properties}"
if [ ! -f "$KEYSTORE_PROPERTIES_FILE" ]; then
    cat >&2 <<EOF
提示：未找到 keystore 属性文件：$KEYSTORE_PROPERTIES_FILE
如需签名 release APK，请在仓库外创建该文件（权限 600），内容模板如下：
  storeFile=/absolute/path/to/your-release.keystore
  storePassword=<keystore密码>
  keyAlias=<key别名>
  keyPassword=<key密码>
或通过环境变量 EBK_KEYSTORE_PROPERTIES 指定其路径。
EOF
fi

bash "$SCRIPT_DIR/build-assets.sh"

export JAVA_HOME="${EBK_JAVA_HOME:-$(/usr/libexec/java_home -v 21)}"
export PATH="$JAVA_HOME/bin:$PATH"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"

echo "sdk.dir=$ANDROID_HOME" > "$REPO_ROOT/android-app/android/local.properties"

cd "$REPO_ROOT/android-app"
npx --no-install cap sync android

cd "$REPO_ROOT/android-app/android"
./gradlew --no-daemon assembleRelease

RELEASE_DIR="$REPO_ROOT/android-app/android/app/build/outputs/apk/release"
APK_PATH=""
for candidate in "$RELEASE_DIR/app-release.apk" "$RELEASE_DIR/app-release-unsigned.apk"; do
    if [ -f "$candidate" ]; then
        APK_PATH="$candidate"
        break
    fi
done

if [ -z "$APK_PATH" ]; then
    echo "Error: release APK not found in $RELEASE_DIR" >&2
    exit 1
fi

echo "APK built: $APK_PATH"
shasum -a 256 "$APK_PATH"
