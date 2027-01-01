#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ROOT="$DEFAULT_ROOT"
FORBIDDEN_FILE="${EBK_FORBIDDEN_FILE:-$HOME/.config/ebk-sync/forbidden-terms.txt}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --root)
            ROOT="${2:?--root requires a directory}"
            shift 2
            ;;
        --forbidden-file)
            FORBIDDEN_FILE="${2:?--forbidden-file requires a file path}"
            shift 2
            ;;
        *)
            echo "Unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

if [[ ! -d "$ROOT" ]]; then
    echo "ERROR: root directory does not exist" >&2
    exit 1
fi
ROOT="$(cd "$ROOT" && pwd)"

is_binary_ext() {
    local lower
    lower="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
    case "$lower" in
        *.png|*.jpg|*.jpeg|*.webp|*.gif|*.keystore|*.jks|*.gz|*.db|*.so|*.jar|*.dex|*.apk|*.pdf|*.woff|*.woff2|*.ttf|*.ico)
            return 0
            ;;
    esac
    return 1
}

IS_GIT=0
if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    IS_GIT=1
fi

CANDIDATES=()
if [[ "$IS_GIT" -eq 1 ]]; then
    while IFS= read -r rel; do
        case "$rel" in
            task/*|plans/*|reports/*|reviews/*|src/offline/*|sync-daemon/*|android-app/*|vite.config.ts|src/lib/services.ts|src/lib/userstate.ts|src/stores/overview.ts|src/MobileApp.vue)
                ;;
            *)
                continue
                ;;
        esac
        if is_binary_ext "$rel"; then
            continue
        fi
        if [[ -f "$ROOT/$rel" ]]; then
            CANDIDATES+=("$rel")
        fi
    done < <(git -C "$ROOT" ls-files --cached --others --exclude-standard | sort -u)
else
    while IFS= read -r full; do
        rel="${full#"$ROOT"/}"
        if is_binary_ext "$rel"; then
            continue
        fi
        CANDIDATES+=("$rel")
    done < <(find "$ROOT" -type f -not -path '*/.git/*' -not -path '*/node_modules/*' | sed "s|^$ROOT/||" | LC_ALL=C sort -u)
fi

failures=0

report_forbidden() {
    local rel="$1" lineno="$2" idx="$3"
    printf '%s:%s: 命中禁止词 #%s\n' "$rel" "$lineno" "$idx"
    failures=$((failures + 1))
}

report_rule() {
    local rel="$1" lineno="$2" name="$3"
    printf '%s:%s: 命中通用规则 %s\n' "$rel" "$lineno" "$name"
    failures=$((failures + 1))
}

TERMS=()
if [[ -f "$FORBIDDEN_FILE" ]]; then
    while IFS= read -r term || [[ -n "$term" ]]; do
        term="${term%$'\r'}"
        [[ -z "$term" ]] && continue
        [[ "$term" == \#* ]] && continue
        TERMS+=("$term")
    done < "$FORBIDDEN_FILE"
else
    echo "WARN: forbidden-terms list not found; skipping exact-term scan (continuing generic scan)"
fi

first_match_line() {
    # Print first "<lineno>:<content>" line from grep output without failing pipefail on no match.
    local pattern="$1" mode="$2" file="$3" out
    if [[ "$mode" == "F" ]]; then
        out="$(grep -Fn -e "$pattern" -- "$file" 2>/dev/null || true)"
    else
        out="$(grep -En "$pattern" -- "$file" 2>/dev/null || true)"
    fi
    printf '%s' "${out%%$'\n'*}"
}

for rel in ${CANDIDATES[@]+"${CANDIDATES[@]}"}; do
    full="$ROOT/$rel"
    [[ -f "$full" ]] || continue

    for i in ${!TERMS[@]+"${!TERMS[@]}"}; do
        term="${TERMS[$i]}"
        if grep -F -q -e "$term" -- "$full" 2>/dev/null; then
            m="$(first_match_line "$term" F "$full")"
            lineno="${m%%:*}"
            report_forbidden "$rel" "${lineno:-0}" "$((i + 1))"
        fi
    done

    m="$(first_match_line '-----BEGIN [A-Z ]*PRIVATE KEY-----' E "$full")"
    if [[ -n "$m" ]]; then
        report_rule "$rel" "${m%%:*}" "private-key-pem"
    fi

    # AKIA rule: AWS's canonical documentation placeholder AKIAIOSFODNN7EXAMPLE is not a real credential.
    akia_out="$(grep -En 'AKIA[0-9A-Z]{16}' -- "$full" 2>/dev/null || true)"
    while IFS= read -r line; do
        [[ -z "$line" ]] && continue
        body="${line#*:}"
        body="${body//AKIAIOSFODNN7EXAMPLE/}"
        if [[ "$body" =~ AKIA[0-9A-Z]{16} ]]; then
            report_rule "$rel" "${line%%:*}" "aws-access-key-id"
            break
        fi
    done <<< "$akia_out"

    m="$(first_match_line 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' E "$full")"
    if [[ -n "$m" ]]; then
        report_rule "$rel" "${m%%:*}" "jwt-token"
    fi

    ts_candidates="$( (grep -Eo '[A-Za-z0-9-]+\.ts\.net' -- "$full" 2>/dev/null || true) | (grep -Ev '^(example|xxx)\.ts\.net$' || true) )"
    if [[ -n "$ts_candidates" ]]; then
        ts_lines="$(grep -En '[A-Za-z0-9-]+\.ts\.net' -- "$full" 2>/dev/null || true)"
        while IFS= read -r line; do
            [[ -z "$line" ]] && continue
            body="${line#*:}"
            body="${body//example.ts.net/}"
            body="${body//xxx.ts.net/}"
            if [[ "$body" =~ [A-Za-z0-9-]+\.ts\.net ]]; then
                report_rule "$rel" "${line%%:*}" "tailscale-hostname"
                break
            fi
        done <<< "$ts_lines"
    fi
done

if [[ "$IS_GIT" -eq 1 ]]; then
    COMMON_DIR_RAW="$(git -C "$ROOT" rev-parse --git-common-dir)"
    COMMON_DIR="$(cd "$ROOT" && cd "$COMMON_DIR_RAW" && pwd)"
    EXCLUDE_FILE="$COMMON_DIR/info/exclude"

    declare -a IGNORE_PATHS=(
        "docker-data/data/ezbookkeeping.db"
        "docker-compose.yml"
        "sync-daemon/state.db"
        "sync-daemon/config.yaml"
        "android-app/www/index.html"
        "test.keystore"
    )
    pattern_for_path() {
        case "$1" in
            docker-data/*) printf '/docker-data/' ;;
            docker-compose.yml) printf '/docker-compose.yml' ;;
            sync-daemon/state.db) printf '/sync-daemon/state.db' ;;
            sync-daemon/config.yaml) printf '/sync-daemon/config.yaml' ;;
            android-app/www/*) printf '/android-app/www/' ;;
            *.keystore) printf '*.keystore' ;;
        esac
    }

    for p in "${IGNORE_PATHS[@]}"; do
        if ! git -C "$ROOT" check-ignore -q -- "$p"; then
            pat="$(pattern_for_path "$p")"
            if [[ -n "$pat" && -f "$EXCLUDE_FILE" ]] && ! grep -Fx -q -- "$pat" "$EXCLUDE_FILE"; then
                printf '\n%s\n' "$pat" >> "$EXCLUDE_FILE"
            elif [[ -n "$pat" && ! -f "$EXCLUDE_FILE" ]]; then
                mkdir -p "$(dirname "$EXCLUDE_FILE")"
                printf '%s\n' "$pat" > "$EXCLUDE_FILE"
            fi
        fi
        if ! git -C "$ROOT" check-ignore -q -- "$p"; then
            printf '%s: 未被 git ignore 覆盖（检查 .git/info/exclude）\n' "$p"
            failures=$((failures + 1))
        fi
    done

    status_out="$(git -C "$ROOT" status --short --untracked-files=all)"
    while IFS= read -r line; do
        [[ -z "$line" ]] && continue
        path="${line:3}"
        case "$path" in
            *docker-data*|*docker-compose.yml*|*backup/*|*.keystore|*credentials*|*state.db*)
                printf 'git status 出现禁止路径: %s\n' "$path"
                failures=$((failures + 1))
                ;;
        esac
    done <<< "$status_out"
fi

if [[ "$failures" -gt 0 ]]; then
    printf 'PRIVACY CHECK FAILED (%d findings, %d files scanned)\n' "$failures" "${#CANDIDATES[@]}"
    exit 1
fi

printf 'PRIVACY CHECK PASSED (%d files scanned)\n' "${#CANDIDATES[@]}"
exit 0
