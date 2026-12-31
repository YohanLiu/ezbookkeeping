#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$(dirname "$SCRIPT_DIR")")"
cd "$REPO_ROOT"

if [ ! -f "$REPO_ROOT/vite.config.ts" ]; then
    echo "Error: vite.config.ts not found in REPO_ROOT=$REPO_ROOT" >&2
    exit 1
fi

if [ ! -d "$REPO_ROOT/android-app/node_modules/@capacitor/core" ]; then
    echo "android-app Capacitor dependencies missing; running npm ci..."
    npm --prefix android-app ci --no-audit --no-fund
fi

WWW_DIR="$REPO_ROOT/android-app/www"
case "$WWW_DIR" in
    */android-app/www) ;;
    *)
        echo "Error: unsafe WWW_DIR path: $WWW_DIR" >&2
        exit 1
        ;;
esac
node -e 'const fs=require("fs");const p=process.argv[1];if(!p.endsWith("/android-app/www")){process.exit(1);}fs.rmSync(p,{recursive:true,force:true});fs.mkdirSync(p,{recursive:true});' "$WWW_DIR"

DIST_DIR="$REPO_ROOT/dist"
EBK_OFFLINE=1 NODE_ENV=production "$REPO_ROOT/node_modules/.bin/vite" build

if [ -e "$DIST_DIR/sw.js" ]; then
    echo "Error: $DIST_DIR/sw.js exists; offline build must disable service worker" >&2
    exit 1
fi
if [ ! -f "$DIST_DIR/mobile.html" ]; then
    echo "Error: $DIST_DIR/mobile.html missing after vite build" >&2
    exit 1
fi

cp "$DIST_DIR/mobile.html" "$WWW_DIR/index.html"
if grep -q '{{framework7-' "$WWW_DIR/index.html"; then
    echo "Error: unprocessed {{framework7- placeholder found in $WWW_DIR/index.html" >&2
    exit 1
fi

for dir in js css img fonts assets; do
    if [ -d "$DIST_DIR/$dir" ]; then
        cp -R "$DIST_DIR/$dir" "$WWW_DIR/"
    fi
done

for f in favicon.ico favicon.png touchicon.png robots.txt manifest.json; do
    if [ -f "$DIST_DIR/$f" ]; then
        cp "$DIST_DIR/$f" "$WWW_DIR/"
    fi
done

node -e '
const fs = require("fs");
const path = require("path");
const root = process.argv[1];
if (!root.endsWith("/android-app/www")) process.exit(1);
function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.isFile() && entry.name.endsWith(".gz")) fs.unlinkSync(p);
    }
}
walk(root);
' "$WWW_DIR"

case "${EBK_BUILD_PICTURES_ENABLED:-1}" in
    1) PICTURES_FLAG=1 ;;
    0) PICTURES_FLAG=0 ;;
    *)
        echo "Error: EBK_BUILD_PICTURES_ENABLED must be 0 or 1" >&2
        exit 1
        ;;
esac
printf 'window.EZBOOKKEEPING_SERVER_SETTINGS = {"t":1,"p":%s,"s":0,"c":0};\n' "$PICTURES_FLAG" > "$WWW_DIR/server_settings.js"

test ! -e "$WWW_DIR/sw.js"
node -e 'global.window={};require("./android-app/www/server_settings.js");if(typeof window.EZBOOKKEEPING_SERVER_SETTINGS!=="object")process.exit(1)'

ls -lh "$WWW_DIR/index.html"
echo "server_settings.js: $(cat "$WWW_DIR/server_settings.js")"
