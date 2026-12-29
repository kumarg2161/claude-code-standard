#!/usr/bin/env bash
# Shared secret scanner. Used by two hooks:
#   PreToolUse Bash(git commit*) -> scan-secrets.sh staged    (before the commit)
#   ...when the command also stages -> scan-secrets.sh pending
#   PreToolUse Bash(git push*)    -> scan-secrets.sh history HEAD --not --remotes
#   Stop                          -> scan-secrets.sh worktree  (safety net)
#
# Usage: scan-secrets.sh [staged|pending|worktree|history <rev-list arguments>]
#   pending: lines added since HEAD, staged or not, plus untracked files (what `git add -A && git commit` would take).
#   history: every line any commit in the range added, so a secret removed later is still found (used before a push).
# Exit 0 = clean. Exit 1 = findings printed to stdout as "path:line: rule".
#
# Suppress a known-false positive by putting this on the line:
#   pragma: allowlist secret

set -uo pipefail
MODE="${1:-worktree}"
MAX_BYTES=${SCAN_MAX_BYTES:-1000000}

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$ROOT" || exit 0

# v1 used `git diff --name-only HEAD`, which sees zero untracked files — the
# single most likely place a new secret lands. Include them here.
RANGE=("${2:-}"); [ "$#" -gt 2 ] && RANGE=("${@:2}")
if [ "$MODE" = "history" ]; then
  FILES=$(git -c core.quotePath=false log --format= --name-only --diff-filter=ACMR "${RANGE[@]}" -- 2>/dev/null | sort -u) || exit 1
elif [ "$MODE" = "staged" ]; then
  FILES=$(git diff --cached --name-only --diff-filter=ACMR 2>/dev/null)
else
  FILES=$( { git diff --name-only --diff-filter=ACMR HEAD 2>/dev/null
             git ls-files --others --exclude-standard 2>/dev/null; } | sort -u)
fi
# pending mode lists its own files further down: an ignored file added with -f is in none of the lists above
[ -z "$FILES" ] && [ "$MODE" != "pending" ] && exit 0

# name : case-flag (i = case-insensitive) : soft-flag (1 = apply the placeholder
# filter) : pattern.  High-confidence token shapes are NOT placeholder-filtered:
# a line reading AKIAIOSFODNN7EXAMPLE should still be flagged, because "example"
# appearing somewhere on the line is not evidence the key is fake.
RULES=(
  'AWS access key id::0:(^|[^A-Z0-9])(AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}([^A-Z0-9]|$)'
  'GitHub token::0:(gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{20,})'
  'Anthropic API key::0:sk-ant-[A-Za-z0-9_-]{20,}'
  'OpenAI API key::0:(^|[^A-Za-z0-9_-])sk-(proj-)?[A-Za-z0-9_-]{20,}'
  'Slack token::0:xox[baprse]-[A-Za-z0-9-]{10,}'
  'Stripe live key::0:(sk|rk)_live_[A-Za-z0-9]{16,}'
  'Google API key::0:AIza[A-Za-z0-9_-]{35}'
  'Private key block::0:-----BEGIN [A-Z ]*PRIVATE KEY-----'
  'JSON Web Token::0:eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
  'Hex private key::0:(^|[^0-9a-fA-Fx])0x[0-9a-fA-F]{64}([^0-9a-fA-F]|$)'
  'Bearer token:i:1:bearer[[:space:]]+[A-Za-z0-9_.=-]{25,}'
  'Hardcoded credential:i:1:[a-z_]*(passwd|password|pass|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)[a-z_]*[[:space:]]*[:=][[:space:]]*["'"'"']?[^"'"'"'[:space:]$<{,;)]{10,}'
)

# In source code `passwordHash: user.passwordHash` is an expression, not a secret, so only a quoted literal counts there.
# Config files (.env, yaml, shell, ...) hold secrets unquoted and keep the rule above.
SOURCE_CREDENTIAL='[a-z_]*(passwd|password|pass|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)[a-z_]*[[:space:]]*[:=][[:space:]]*["'"'"'`][^"'"'"'`[:space:]$<{]{10,}["'"'"'`]'

# Values that look like a credential but are not one. Applied only to the two
# soft rules above.
PLACEHOLDER='(process\.env|os\.environ|ENV\[|\$\{|\$\(|<[a-z_]+>|xxx+|\*\*\*|changeme|placeholder|your[-_]|dummy|redacted|deadbeef|0000000000|password123|hunter2)'

TMP=$(mktemp -d "${TMPDIR:-/tmp}/ccs-scan.XXXXXX") || exit 1
trap 'rm -f "$TMP/text" "$TMP/where"; rmdir "$TMP"' EXIT
: >"$TMP/text"; : >"$TMP/where"

skipped() {
  case "$1" in
    *.lock|*.min.js|*.min.css|*.map|*.snap) return 0 ;;
    node_modules/*|dist/*|build/*|vendor/*|.next/*|target/*|coverage/*) return 0 ;;
    *.example|*.sample|*.template) return 0 ;;
  esac
  return 1
}

# Everything to check goes into one file, with "path<TAB>line" at the same position in a second one, so each rule
# runs once however many files changed.
added_lines() {
  if [ "$MODE" = "history" ]; then git -c core.quotePath=false log -p --format= -U0 --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --diff-filter=ACMR "${RANGE[@]}" --
  elif [ "$MODE" = "pending" ] && git rev-parse -q --verify HEAD >/dev/null; then
    # both: what is staged may differ from what is in the file now
    git -c core.quotePath=false diff --cached -U0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ --diff-filter=ACMR
    git -c core.quotePath=false diff HEAD -U0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ --diff-filter=ACMR
  else git -c core.quotePath=false diff --cached -U0 --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ --diff-filter=ACMR; fi
}

if [ "$MODE" != "worktree" ]; then
  # A commit is judged on the lines it adds, so an old line cannot block every later commit to its file.
  added_lines 2>/dev/null |
    awk -v text="$TMP/text" -v where="$TMP/where" -v max="$MAX_BYTES" '
      /^diff --git /{h=0; next}
      !h && /^\+\+\+ /{f=substr($0,7); sub(/\t$/,"",f); next}
      /^@@/{split($3,a,","); n=substr(a[1],2); h=1; next}
      h && /^\+/{size[f]+=length($0); if (size[f]<=max) {print substr($0,2) >> text; print f "\t" n >> where}; n++}'
fi
# Whole files: everything changed in worktree mode, and what is not tracked yet in pending mode.
# SCAN_FORCED: paths given to `git add -f`, which takes ignored files too.
if [ "$MODE" = "pending" ]; then
  FILES=$( { git ls-files --others --exclude-standard
             # shellcheck disable=SC2086
             [ -n "${SCAN_FORCED:-}" ] && (set -f; git ls-files --others -- $SCAN_FORCED); } 2>/dev/null | sort -u)
fi
if [ "$MODE" = "worktree" ] || [ "$MODE" = "pending" ]; then
  while IFS= read -r f; do
    [ -f "$f" ] && ! skipped "$f" || continue
    grep -Iq . "$f" 2>/dev/null || continue
    [ "$(wc -c <"$f")" -le "$MAX_BYTES" ] || continue
    awk -v f="$f" -v text="$TMP/text" -v where="$TMP/where" '{print >> text; print f "\t" FNR >> where}' "$f"
  done <<<"$FILES"
fi

FOUND=0
OUT=""
for rule in "${RULES[@]}" "Source credential:i:1:$SOURCE_CREDENTIAL"; do
  name="${rule%%:*}"; rest="${rule#*:}"
  icase="${rest%%:*}"; rest="${rest#*:}"
  soft="${rest%%:*}"; pat="${rest#*:}"
  # -e is required: several patterns begin with "-" and grep would otherwise parse them as options.
  if [ "$icase" = "i" ]; then gflags="-anEi"; else gflags="-anE"; fi
  hits=$(grep $gflags -e "$pat" "$TMP/text" 2>/dev/null | grep -av 'pragma: allowlist secret')
  [ "$soft" = "1" ] && hits=$(printf '%s\n' "$hits" | grep -avEi -e "$PLACEHOLDER")
  count=0
  while IFS= read -r hit; do
    [ -n "$hit" ] && [ "$count" -lt 10 ] || continue
    at=$(sed -n "${hit%%:*}p" "$TMP/where"); f="${at%$'\t'*}"; ln="${at##*$'\t'}"
    skipped "$f" && continue
    # The two name-based rules guess. They are not applied to tests, fixtures and notes, where such values are
    # expected. Source code gets the quoted-literal form; everything else (.env, yaml, shell) the loose one.
    if [ "$soft" = "1" ]; then
      case "/$f" in
        *.test.*|*.spec.*|*_test.go|*_test.py|*/test_*.py|*/__tests__/*|*/tests/*|*/test/*|*/fixtures/*|*.md) continue ;;
      esac
    fi
    case "$f" in
      *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.mts|*.cts|*.py|*.rb|*.go|*.rs|*.java|*.kt|*.swift|*.cs|*.php|*.scala|*.dart|*.vue|*.svelte) source=1 ;;
      *) source=0 ;;
    esac
    [ "$name" = "Hardcoded credential" ] && [ "$source" = 1 ] && continue
    [ "$name" = "Source credential" ] && [ "$source" = 0 ] && continue
    label="$name"; [ "$name" = "Source credential" ] && label="Hardcoded credential"
    OUT="${OUT}  $f:$ln  [$label]"$'\n'
    FOUND=1
    count=$((count+1))
  done <<<"$hits"
done

if [ "$FOUND" -eq 1 ]; then
  printf '%s' "$OUT"
  exit 1
fi
exit 0
