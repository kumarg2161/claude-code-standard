#!/usr/bin/env bash
# Hook: PreToolUse -> Bash
# Blocks dangerous bash commands before they execute.
#
# Design notes:
#   - Fails CLOSED. If jq is missing or input is unparseable, the call is denied.
#   - Never emits permissionDecision:"allow". Staying silent (exit 0, no output)
#     lets the command fall through to your normal permissions rules in
#     settings.json. Emitting "allow" would BYPASS those rules.
#   - Splits compound commands on && || ; | and newlines, then checks each
#     segment. The old ^-anchored rules were bypassed by "echo hi && sudo rm -rf /".
#   - Threat model: catches realistic accidents, not a determined adversary.
#     Any model that wants around this can base64-encode a payload. Tune for
#     low false positives, not for airtightness.

set -uo pipefail

LOG="${CLAUDE_HOOK_LOG:-$HOME/.claude/hook-audit.log}"
COMMAND=""

_log() {
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || return 0
  printf '%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "${COMMAND//$'\n'/ }" >>"$LOG" 2>/dev/null || true
}

# Emit a decision and exit. Exit 2 blocks unconditionally on every CLI version;
# the JSON carries the human-readable reason on versions that parse it.
_decide() { # $1=deny|ask  $2=reason
  # bash 3.2 (macOS /bin/bash) has no ${var^^}; that expansion aborted the hook with
  # exit 0, i.e. it failed OPEN on every deny. Use tr.
  _log "$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')" "$2"
  jq -nc --arg r "$2" --arg d "$1" \
    '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:$d,permissionDecisionReason:$r}}'
  printf 'BLOCKED: %s\n' "$2" >&2
  [ "$1" = "deny" ] && exit 2
  exit 0
}
deny() { _decide deny "$1"; }
ask()  { _decide ask  "$1"; }

command -v jq >/dev/null 2>&1 || {
  printf 'BLOCKED: pre-bash-guard.sh requires jq and it is not installed (apt install jq).\n' >&2
  exit 2
}

INPUT=$(cat)
COMMAND=$(printf '%s' "$INPUT" | jq -r '.tool_input.command // empty' 2>/dev/null)
[ -z "$COMMAND" ] && exit 0

low() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
has() { printf '%s' "$2" | grep -qEi -- "$1"; }

LC=$(low "$COMMAND")

# ---------------------------------------------------------------- whole-command
# Piping anything into a shell. Word-boundaried so "ls | shuf" and
# "npm test || shellcheck" are not false positives.
has '\|[[:space:]]*(sudo[[:space:]]+)?(ba|z|k|da|c)?sh([[:space:]]|$)' "$LC" &&
  deny "Piping into a shell is not allowed. Download, inspect, then run."

# Dumping the environment and filtering for secrets. Checked whole-command
# because "env | grep -i secret" splits into two innocent-looking segments.
has '^(env|printenv|set)([[:space:]]|$)' "$LC" && has '(secret|token|key|pass|cred)' "$LC" &&
  deny "Dumping environment secrets is not allowed."

# Reading credentials out of band. Your settings.json Read(...) denies do NOT
# cover this: `cat ~/.aws/credentials` is a Bash call, not a Read call.
SECRET_PATHS='(\.ssh/|\.aws/|\.gnupg/|\.kube/|\.docker/config|\.npmrc|\.netrc|\.pypirc|/secrets?/|\.env($|[^a-z])|\.pem($|[^a-z])|\.p12($|[^a-z])|\.pfx($|[^a-z])|credentials|terraform\.tfstate|id_rsa|id_ed25519|id_ecdsa|keystore|mnemonic|seed[-_.]?phrase)'
READERS='^(cat|bat|less|more|head|tail|strings|xxd|od|hexdump|base64|nl|awk|sed|cp|scp|rsync|tar|zip|openssl)([[:space:]]|$)'

# Deleting installed or generated folders inside the project is routine: every target must be one, by a plain path.
only_build_output() {
  local w n=0 ok='^(\./)?([A-Za-z0-9_@-][A-Za-z0-9_@.-]*/)*(node_modules|dist|coverage)/?$'
  set -f
  for w in ${1#rm}; do
    case "$w" in -*) continue ;; esac
    if [[ "$w" == *..* ]] || ! [[ "$w" =~ $ok ]]; then set +f; return 1; fi
    n=$((n+1))
  done
  set +f
  [ "$n" -gt 0 ]
}

# A plain curl to one server on this machine sends nothing out. Anything not recognised here is refused: no
# variables or substitutions, only the flags listed, and exactly one address, which must be local.
only_local() {
  case "$COMMAND" in *'$'*|*'`'*|*\\$'\n'*) return 1 ;; esac
  local words w skip=0 urls=0 first=1
  local url='^(https?://)?(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?([/?][^@]*)?$'
  words=$(printf '%s' "$1" | sed -E "s/[0-9]?>&[0-9]//g; s/[0-9]?>>?[[:space:]]*[^[:space:]]+//g;
    s#[\"']((https?://)?(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?([/?][^\"' ]*)?)[\"']#\1#g; s/'[^']*'/Q/g; s/\"[^\"]*\"/Q/g")
  set -f
  for w in $words; do
    if [ "$first" = 1 ]; then first=0; [ "$w" = curl ] || { set +f; return 1; }; continue; fi
    if [ "$skip" = 1 ]; then skip=0; continue; fi
    case "$w" in
      -X|--request|-H|--header|-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|-m|--max-time|--retry) skip=1 ;;
      --silent|--show-error|--fail|--include|--verbose|--head) ;;
      -*)
        if [[ "$w" =~ ^-[sSfivI]*[XHdm]$ ]]; then skip=1
        elif ! [[ "$w" =~ ^-([sSfivI]+|[sSfivI]*X[A-Z]+)$ ]]; then set +f; return 1; fi ;;
      *) if [[ "$w" =~ $url ]]; then urls=$((urls+1)); else set +f; return 1; fi ;;
    esac
  done
  set +f
  [ "$urls" = 1 ]
}

# $1 = scanner mode, $2 = what was scanned, rest = arguments for history mode.
scan_or_deny() {
  local mode="$1" what="$2" out
  shift 2
  local scan="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}/hooks/scan-secrets.sh"
  [ -x "$scan" ] || return 0
  out=$(cd "${TARGET:-.}" 2>/dev/null; "$scan" "$mode" "$@" 2>&1) && return 0
  deny "Potential secret in $what (if a line is a false positive, add 'pragma: allowlist secret' to it):${out:+ $out}"
}

# --------------------------------------------------------------- per segment
SEGMENTS=$(printf '%s' "$COMMAND" | sed -E 's/(\&\&|\|\||;|\|)/\n/g')

# Where a later git command runs: after `cd dir`, or with `git -C dir`.
CD_DIR=""
FORCED=$(printf '%s' "$SEGMENTS" | grep -E '(^|[[:space:]])git[[:space:]].*(add|stage)[[:space:]].*(-[a-zA-Z]*f([[:space:]]|$|[a-zA-Z])|--force)' | sed -E 's/^.*[[:space:]](add|stage)[[:space:]]+//' | tr ' ' '\n' | grep -v '^-' | tr -d "\"'" | tr '\n' ' ')

while IFS= read -r RAW; do
  case "$(printf '%s' "$RAW" | sed -E 's/^[[:space:]]+//')" in
    cd\ *) CD_DIR=$(printf '%s' "$RAW" | sed -E 's/^[[:space:]]*cd[[:space:]]+//; s/[[:space:]]+$//' | tr -d "\"'") ;;
  esac
  TARGET=$(printf '%s' "$RAW" | sed -nE 's/^.*git[[:space:]]+-C[[:space:]]+([^[:space:]]+).*$/\1/p' | tr -d "\"'")
  [ -n "$TARGET" ] || TARGET="$CD_DIR"
  [ -n "$TARGET" ] && [ ! -d "$TARGET" ] && TARGET=""
  seg=$(printf '%s' "$RAW" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
  [ -z "$seg" ] && continue
  # `git -C dir push`, `command git push` and `/usr/bin/git push` are the same command as `git push`.
  seg=$(printf '%s' "$seg" | sed -E 's#^(command[[:space:]]+|env[[:space:]]+)?([^[:space:]]*/)?git([[:space:]]+(-C|-c)[[:space:]]+[^[:space:]]+|[[:space:]]+--(git-dir|work-tree)=[^[:space:]]+|[[:space:]]+--no-pager)*([[:space:]]|$)#git\6#')
  s=$(low "$seg")

  # ---- privilege escalation
  has '^(sudo|doas|su)([[:space:]]|$)' "$s" &&
    deny "sudo/su is not allowed. Run privileged commands yourself."

  # ---- recursive delete (any form: -rf, -r -f, --recursive, -R)
  if has '^rm([[:space:]]|$)' "$s" && ! only_build_output "$seg"; then
    has '(^|[[:space:]])-[a-z]*[rR][a-z]*([[:space:]]|$)|--recursive' "$seg" &&
      deny "Recursive rm is not allowed. Delete directory trees yourself."
  fi
  has '^shred([[:space:]]|$)' "$s" && deny "shred is not allowed."
  has '^(find|fd)[[:space:]].*(-delete|-exec[[:space:]]+rm)' "$s" &&
    deny "find with -delete/-exec rm is not allowed."
  has '^dd[[:space:]].*of=/dev/' "$s" && deny "dd writing to a device is not allowed."
  has '^mkfs' "$s" && deny "mkfs is not allowed."
  has '^chmod[[:space:]].*(777|a\+rwx)' "$s" && deny "chmod 777 is not allowed."
  has '^truncate[[:space:]].*-s[[:space:]]*0' "$s" && deny "truncate -s 0 is not allowed."

  # ---- reading secrets
  if has "$READERS" "$s" && has "$SECRET_PATHS" "$(printf '%s' "$s" | sed -E 's/\.env\.(example|sample|template)([^a-z0-9_.-]|$)/\2/g')"; then
    deny "Reading credential/key material is not allowed. Report the path, not the contents."
  fi
  # Executing a script out of a temp dir: the second half of the
  # "curl -o /tmp/x && bash /tmp/x" pattern that pipe detection misses.
  has '^(ba|z|k|da)?sh([[:space:]]+-[a-z]+)*[[:space:]]+(/tmp/|/var/tmp/|/dev/shm/)' "$s" &&
    deny "Executing a script from a temp directory is not allowed."

  # ---- git, destructive
  has '^git[[:space:]]+push' "$s" && {
    has '(-f([[:space:]]|$)|--force|[[:space:]]\+[a-z0-9_./-]*:?)' "$seg" &&
      deny "Force push is not allowed (including --force-with-lease and + refspecs)."
    has '(^|[/[:space:]:+])(main|master|production|prod|release)([[:space:]]|$|:)' "$s" &&
      deny "Direct push to a protected branch is not allowed."
    has '--delete|:[[:space:]]*$' "$s" && deny "Deleting a remote branch is not allowed."
    # bare `git push` while sitting on a protected branch
    if [ "$s" = "git push" ] || has '^git[[:space:]]+push[[:space:]]+[a-z0-9_-]+([[:space:]]+head)?$' "$s"; then
      br=$(git symbolic-ref --short HEAD 2>/dev/null || true)
      case "$br" in
        main|master|production|prod|release)
          deny "Bare 'git push' while on '$br' would push to a protected branch." ;;
      esac
    fi
  }
  has '^git[[:space:]]+reset[[:space:]].*--hard' "$s" &&
    deny "git reset --hard discards uncommitted work. Do it yourself."
  has '^git[[:space:]]+clean[[:space:]].*-[a-z]*f' "$s" &&
    deny "git clean -f discards untracked work. Do it yourself."
  has '^git[[:space:]]+(filter-branch|filter-repo)' "$s" && deny "History rewriting is not allowed."
  has '^git[[:space:]]+branch[[:space:]]+-D' "$s" && ask "Force-deleting a branch."
  has '^git[[:space:]]+checkout[[:space:]]+--[[:space:]]*\.' "$s" &&
    deny "git checkout -- . discards all local changes."

  # ---- database, only in an execution context (not grep/cat/echo)
  if has '^(psql|mysql|mariadb|mongosh?|sqlite3|sqlcmd|clickhouse-client|redis-cli)([[:space:]]|$)' "$s" ||
     has '(^|[[:space:]])(prisma|sequelize|knex|alembic|typeorm)[[:space:]]+.*(migrate|db)' "$s"; then
    has '(drop[[:space:]]+(table|database|schema|collection)|truncate[[:space:]]+table|flushall|flushdb)' "$s" &&
      deny "Destructive database statement. Run it yourself after review."
    has 'delete[[:space:]]+from' "$s" && ! has 'where' "$s" &&
      deny "DELETE without a WHERE clause."
  fi

  # Commands that wipe or reshape whatever DATABASE_URL points at. Matched only where the segment runs the tool,
  # so a commit message or a grep that mentions them passes. A package.json script that wraps one is not seen.
  RUNS='^([a-z_][a-z0-9_]*=[^[:space:]]*[[:space:]]+)*((npx|bunx|pnpm|npm|yarn|bun)([[:space:]]+[^[:space:]]+)*[[:space:]]+)?([^[:space:]]*/)?'
  has "${RUNS}prisma[[:space:]].*(migrate[[:space:]]+reset|db[[:space:]]+push)" "$s" &&
    deny "prisma migrate reset / db push can destroy data. Run it yourself against the database you mean."
  has "${RUNS}drizzle-kit[[:space:]].*(push|drop)" "$s" &&
    deny "drizzle-kit push/drop can destroy data. Run it yourself against the database you mean."

  # ---- cloud / infra
  has '^terraform[[:space:]]+destroy' "$s" && deny "terraform destroy is not allowed."
  has '^terraform[[:space:]]+apply' "$s" && ask "terraform apply mutates real infrastructure."
  has '^aws[[:space:]]' "$s" && {
    has '(delete-|terminate-|deregister-|remove-|revoke-|detach-|disable-)' "$s" &&
      ask "Mutating AWS call."
    has '^aws[[:space:]]+s3[[:space:]]+(rm|rb)([[:space:]]|$)' "$s" &&
      deny "aws s3 rm/rb is not allowed."
  }
  has '^kubectl[[:space:]]+(delete|drain|cordon)' "$s" && ask "Mutating cluster call."
  has '^(docker|podman)[[:space:]]+(system[[:space:]]+prune|volume[[:space:]]+rm)' "$s" &&
    deny "Docker prune/volume rm destroys state."

  # ---- arbitrary package execution
  has '^(npx|bunx|uvx)([[:space:]]|$)|^(pnpm|yarn)[[:space:]]+dlx|^pipx[[:space:]]+run' "$s" &&
    ask "Executing a package that is not in your lockfile."

  # ---- outbound data transfer
  if has '^(curl|wget|http|httpie)([[:space:]]|$)' "$s" && ! only_local "$seg"; then
    has '(-X[[:space:]]*(POST|PUT|PATCH|DELETE)|--request[[:space:]]*(POST|PUT|PATCH|DELETE)|--data|--post-data|--post-file|(^|[[:space:]])-d([[:space:]]|=|'"'"'|")|(^|[[:space:]])-F([[:space:]]|=)|--form|(^|[[:space:]])-T([[:space:]]|=)|--upload-file)' "$seg" &&
      deny "Outbound data transfer is not allowed."
  fi

  # ---- secret scan before a commit is created (the actual moment of risk)
  # This hook runs before the command does, so a command that also stages is judged on everything it could take.
  if has '^git[[:space:]]+commit([[:space:]]|$)' "$s"; then
    mode=staged
    has '(^|[;&|])[[:space:]]*git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+(add|stage)([[:space:]]|$)' "$LC" && mode=pending
    # Without quoted text and option values, what is left is flags and paths.
    bare=$(printf '%s' "$seg" | sed -E "s/\"[^\"]*\"//g; s/'[^']*'//g; s/^git[[:space:]]+commit//; s/(^|[[:space:]])(-[a-zA-Z]*[mFCc]|--message|--file|--author|--date)([[:space:]]+|=)[^[:space:]-][^[:space:]]*/ \2 /g")
    printf '%s' "$bare" | grep -qE '(^|[[:space:]])(-[a-zA-Z]*a[a-zA-Z]*|--all)([[:space:]=]|$)' && mode=pending
    printf '%s' "$bare" | grep -qE '(^|[[:space:]])[^-[:space:]<>&0-9][^[:space:]]*' && mode=pending
    export SCAN_FORCED="$FORCED"
    scan_or_deny "$mode" "what this commit would take"
  fi

  if has '^git[[:space:]]+push([[:space:]]|$)' "$s" && git -C "${TARGET:-.}" rev-parse -q --verify HEAD >/dev/null 2>&1; then
    refs=HEAD
    set -f
    for w in $seg; do
      w="${w#+}"; w="${w%%:*}"; w="${w#refs/heads/}"
      [ -n "$w" ] && git -C "${TARGET:-.}" show-ref -q --verify "refs/heads/$w" 2>/dev/null && refs="$refs $w"
    done
    set +f
    # shellcheck disable=SC2086
    scan_or_deny history "commits not yet on a remote" $refs --not --remotes
  fi
done <<<"$SEGMENTS"

# No decision: fall through to your settings.json permissions rules.
exit 0
