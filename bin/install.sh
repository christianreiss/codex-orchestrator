#!/usr/bin/env bash
#
# Iris installer — empty Docker host to a working console.
#
# Replaces bin/setup.sh (correct, but it could not provision a database and
# demanded a Go toolchain) and bin/setup-quick.sh (prettier, but it wrote an
# setting the API rejects and never built any wrapper signing
# material, so its stacks were locked behind /setup forever).
#
# Three properties are load-bearing:
#
#  - **Every step is re-runnable.** Steps record themselves in a state file and
#    skip when their work is already done, and each one re-derives its own
#    preconditions instead of trusting the step before it. An installer that
#    cannot survive being interrupted is not one anybody can recover a
#    half-finished install with.
#  - **Machine-drivable.** `--json` puts one object per step on stdout while the
#    human UI goes to stderr, so an agent and a person can both read the same
#    run. `--non-interactive` never prompts: missing input is one error naming
#    everything that is missing, not a question loop.
#  - **No host Go toolchain is required.** Docker, Python 3, flock, GNU coreutils,
#    tar, openssl and curl support installation and its private rollback bundle.
#    The wrapper matrix still has to be compiled here — each installation bakes
#    its own signing key into the binaries — but it compiles in a container when
#    the host has no Go.
#
# `bin/setup.sh` remains as a shim that execs this script.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
INSTANCE_ROOT="$ROOT_DIR"
# shellcheck source=bin/lib/instance-compose.sh
source "$ROOT_DIR/bin/lib/instance-compose.sh"
source "$ROOT_DIR/bin/lib/owner-cutover.sh"
declare -a INSTANCE_PROFILES=()

# ─── presentation ────────────────────────────────────────────────────────────
# Everything human goes to stderr so `--json` stdout stays parseable on its own.

USE_COLOR=0
if [[ -t 2 && -z "${NO_COLOR:-}" && "${TERM:-}" != "dumb" ]]; then USE_COLOR=1; fi

if (( USE_COLOR )); then
  C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'
  C_DIM=$'\033[2m'; C_BOLD=$'\033[1m'; C_CYAN=$'\033[36m'; C_OFF=$'\033[0m'
  G_OK="✓"; G_FAIL="✗"; G_RUN="▸"; G_TODO="○"; G_SKIP="—"
  B_TL="┌"; B_TR="┐"; B_BL="└"; B_BR="┘"; B_H="─"; B_V="│"
else
  C_OK=""; C_WARN=""; C_ERR=""; C_DIM=""; C_BOLD=""; C_CYAN=""; C_OFF=""
  G_OK="OK"; G_FAIL="XX"; G_RUN=">"; G_TODO="."; G_SKIP="-"
  B_TL="+"; B_TR="+"; B_BL="+"; B_BR="+"; B_H="-"; B_V="|"
fi

ui()    { printf '%s\n' "$*" >&2; }
info()  { printf '  %s%s%s %s\n' "$C_DIM" "$G_RUN" "$C_OFF" "$*" >&2; }
good()  { printf '  %s%s%s %s\n' "$C_OK" "$G_OK" "$C_OFF" "$*" >&2; }
warn()  { printf '  %s%s%s %s\n' "$C_WARN" "!" "$C_OFF" "$*" >&2; }
fail()  { printf '  %s%s%s %s\n' "$C_ERR" "$G_FAIL" "$C_OFF" "$*" >&2; }

fatal() {
  fail "$*"
  emit_json "$CURRENT_STEP" "false" "$*"
  exit 1
}

hr() {
  local width=64 line=""
  for ((i = 0; i < width; i++)); do line+="$B_H"; done
  printf '%s\n' "$line" >&2
}

banner() {
  (( JSON_MODE )) && return 0
  ui ""
  ui "${C_CYAN}${C_BOLD}  Iris${C_OFF} ${C_DIM}installer${C_OFF}"
  ui ""
}

step_header() {
  local index="$1" total="$2" title="$3"
  ui ""
  printf '%s%s[%d/%d]%s %s%s%s\n' "$C_BOLD" "$C_CYAN" "$index" "$total" "$C_OFF" "$C_BOLD" "$title" "$C_OFF" >&2
}

# ─── JSON output ─────────────────────────────────────────────────────────────

json_escape() {
  local s="$1" out="" i ch
  for ((i = 0; i < ${#s}; i++)); do
    ch="${s:i:1}"
    case "$ch" in
      '"')  out+='\"' ;;
      '\')  out+='\\' ;;
      $'\n') out+='\n' ;;
      $'\r') out+='\r' ;;
      $'\t') out+='\t' ;;
      *)    out+="$ch" ;;
    esac
  done
  printf '%s' "$out"
}

emit_json() {
  (( JSON_MODE )) || return 0
  local step="$1" ok="$2" detail="$3"
  printf '{"step":"%s","ok":%s,"detail":"%s"}\n' \
    "$(json_escape "$step")" "$ok" "$(json_escape "$detail")"
}

step_done() {
  local detail="$*"
  good "$detail"
  emit_json "$CURRENT_STEP" "true" "$detail"
  mark_step_done "$CURRENT_STEP"
}

step_skipped() {
  local detail="$*"
  printf '  %s%s %s%s\n' "$C_DIM" "$G_SKIP" "$detail" "$C_OFF" >&2
  emit_json "$CURRENT_STEP" "true" "$detail"
}

# ─── options ─────────────────────────────────────────────────────────────────

SUBCOMMAND="install"
JSON_MODE=0
NON_INTERACTIVE=0
DRY_RUN=0
CURRENT_STEP="startup"

ONLY_STEP=""
FROM_STEP=""
declare -a FORCE_STEPS=()

ARG_DATA_ROOT=""
ARG_URL=""
ARG_TLS=""            # acme | file | selfsigned | none
ARG_DOMAIN=""
ARG_ACME_EMAIL=""
ARG_TLS_CERT=""
ARG_TLS_KEY=""
ARG_TLS_SANS=""
ARG_PROXY_CIDRS=""
ARG_ADMIN_NAME=""
ARG_ADMIN_USER=""
ARG_ADMIN_EMAIL=""
ARG_ADMIN_PASS_FILE=""
ARG_DB_PASS_FILE=""
SKIP_OWNER=0
SKIP_PUBLIC_READY=0
SKIP_BUILD=0
ARG_TRAFFIC_ACTION=""
ARG_BROWSER_ACTION=""

ALL_STEPS=(prereqs secrets urls dataroot tls wrappers datatier schema signer apptier owner verify)

usage() {
  cat <<'EOF'
Usage: bin/install.sh [subcommand] [options]

Takes an empty Docker host to a working Iris console: secrets,
data directories, TLS, the wrapper fleet, the database schema, the first owner,
and a verified /readyz. Every step is re-runnable; interrupting it and running
it again resumes.

Subcommands
  install            Run the install (default).
  doctor             Diagnose an existing install; each failure names its fix.
  verify             Re-run the readiness checks only.
  print-env          Print the resolved configuration (secrets masked).
  reset-owner-password
                     Set a new password for an owner who cannot sign in, on
                     the server itself (no email needed). Stops the API for a
                     moment, removes that owner's passkeys and sessions, and
                     starts it again. Takes --admin-user (required when there
                     are several owners) and --admin-pass-file; prompts for the
                     password otherwise.
  api-traffic on|off|status
                     Turn all API traffic on or off on the server itself, or
                     print whether it is On or Off. The way back when API
                     traffic was turned off and no console session is left:
                     sign-in answers 503 too. `on` and `off` stop the API for a
                     moment and start it again; `status` changes nothing.
  browser on|off|status
                     Install and start the fleet's browser beside the API, stop
                     it again, or print its state. `on` loads about 1.6 GB, needs
                     about 1 GB of memory (4 GB at most) and first proves that
                     Chromium's sandbox works on this server. `off` keeps the
                     profile with its logins. Agents see the browser only after
                     you switch it on in the console under Browser.

Options
  --json                     One JSON object per step on stdout; the human UI
                             stays on stderr. Pair with --non-interactive.
  --non-interactive          Never prompt. Missing required values produce one
                             error listing all of them.
  --dry-run                  Print what each step would do; change nothing.
  --from STEP                Start at STEP, re-running it and everything after.
  --only STEP                Run exactly one step.
  --force STEP               Re-run STEP even if it is recorded done, and let it
                             replace artifacts it would otherwise refuse to
                             touch. Repeatable.

  --data-root PATH           Where persistent data lives. Defaults to
                             /var/docker_data/<domain of --url>.
  --url URL                  Public HTTPS URL hosts will use (PUBLIC_BASE_URL).
  --runner-url URL           Deprecated and ignored (accepted so existing scripts
                             keep working).
  --tls MODE                 acme | file | selfsigned | none. Required with
                             --non-interactive: there is no safe default.
                             `none` means a reverse proxy you run terminates TLS.
  --domain DOMAIN            Domain for the bundled proxy; defaults from --url.
  --acme-email EMAIL         Contact address for ACME (--tls acme).
  --tls-cert PATH            Certificate to install (--tls file).
  --tls-key PATH             Private key to install (--tls file).
  --tls-sans LIST            Extra SANs for --tls selfsigned.
  --proxy-cidrs LIST         Networks your reverse proxy calls from. Enables
                             TRUST_X_FORWARDED so X-Forwarded-* and any
                             X-MTLS-* headers it sets are believed.

  --admin-name NAME          First owner's display name.
  --admin-user USERNAME      First owner's username.
  --admin-email EMAIL        First owner's email.
  --admin-pass-file PATH     File holding the owner's password (min 12 chars).
                             A file, never a flag value: arguments are visible
                             in the process list.
  --db-pass-file PATH        File holding a chosen MySQL password. Omit and one
                             is generated.
  --skip-owner               Stop before creating the first owner.

  --no-build                 Do not rebuild images.
  --skip-public-ready        Do not require the public URL to answer /readyz.
                             For staged rollouts where DNS is not cut over yet.
  -h, --help                 This text.

Steps, in order
  prereqs secrets urls dataroot tls wrappers datatier schema signer apptier
  owner verify

Examples
  bin/install.sh
  bin/install.sh --json --non-interactive \
      --url https://codex.example.com --tls acme --acme-email ops@example.com \
      --admin-name "Ada" --admin-user ada --admin-email ada@example.com \
      --admin-pass-file /run/secrets/owner-password
  bin/install.sh doctor
  bin/install.sh reset-owner-password --admin-user ada
  bin/install.sh api-traffic on
  bin/install.sh browser on
  bin/install.sh --from wrappers --force wrappers
EOF
}

die_usage() { printf '%s\n' "$*" >&2; printf 'Run bin/install.sh --help\n' >&2; exit 2; }

need_value() {
  local flag="$1" next="${2-}"
  [[ -n "$next" && "$next" != -* ]] || die_usage "$flag requires a value"
  printf '%s' "$next"
}

parse_args() {
  case "${1-}" in
    install|doctor|verify|print-env|reset-owner-password) SUBCOMMAND="$1"; shift ;;
    api-traffic)
      SUBCOMMAND="$1"; shift
      case "${1-}" in
        on|off|status) ARG_TRAFFIC_ACTION="$1"; shift ;;
        *) die_usage "api-traffic needs one of: on, off, status" ;;
      esac
      ;;
    browser)
      SUBCOMMAND="$1"; shift
      case "${1-}" in
        on|off|status) ARG_BROWSER_ACTION="$1"; shift ;;
        *) die_usage "browser needs one of: on, off, status" ;;
      esac
      ;;
  esac

  while (( $# )); do
    case "$1" in
      --json) JSON_MODE=1 ;;
      --non-interactive) NON_INTERACTIVE=1 ;;
      --dry-run) DRY_RUN=1 ;;
      --from) FROM_STEP="$(need_value "$1" "${2-}")"; shift ;;
      --only) ONLY_STEP="$(need_value "$1" "${2-}")"; shift ;;
      --force) FORCE_STEPS+=("$(need_value "$1" "${2-}")"); shift ;;
      --data-root) ARG_DATA_ROOT="$(need_value "$1" "${2-}")"; shift ;;
      --url) ARG_URL="$(need_value "$1" "${2-}")"; shift ;;
      --runner-url) need_value "$1" "${2-}" >/dev/null; shift ;; # deprecated no-op
      --tls) ARG_TLS="$(need_value "$1" "${2-}")"; shift ;;
      --domain) ARG_DOMAIN="$(need_value "$1" "${2-}")"; shift ;;
      --acme-email) ARG_ACME_EMAIL="$(need_value "$1" "${2-}")"; shift ;;
      --tls-cert) ARG_TLS_CERT="$(need_value "$1" "${2-}")"; shift ;;
      --tls-key) ARG_TLS_KEY="$(need_value "$1" "${2-}")"; shift ;;
      --tls-sans) ARG_TLS_SANS="$(need_value "$1" "${2-}")"; shift ;;
      --proxy-cidrs) ARG_PROXY_CIDRS="$(need_value "$1" "${2-}")"; shift ;;
      --admin-name) ARG_ADMIN_NAME="$(need_value "$1" "${2-}")"; shift ;;
      --admin-user) ARG_ADMIN_USER="$(need_value "$1" "${2-}")"; shift ;;
      --admin-email) ARG_ADMIN_EMAIL="$(need_value "$1" "${2-}")"; shift ;;
      --admin-pass-file) ARG_ADMIN_PASS_FILE="$(need_value "$1" "${2-}")"; shift ;;
      --db-pass-file) ARG_DB_PASS_FILE="$(need_value "$1" "${2-}")"; shift ;;
      --skip-owner) SKIP_OWNER=1 ;;
      --no-build) SKIP_BUILD=1 ;;
      --skip-public-ready) SKIP_PUBLIC_READY=1 ;;
      -h|--help) usage; exit 0 ;;
      *) die_usage "unknown option: $1" ;;
    esac
    shift
  done

  # A password on the command line is readable by every process on the box.
  [[ -n "$ARG_ADMIN_PASS_FILE" && ! -r "$ARG_ADMIN_PASS_FILE" ]] &&
    die_usage "--admin-pass-file is not readable: $ARG_ADMIN_PASS_FILE"
  [[ -n "$ARG_DB_PASS_FILE" && ! -r "$ARG_DB_PASS_FILE" ]] &&
    die_usage "--db-pass-file is not readable: $ARG_DB_PASS_FILE"

  local step
  for step in ${ONLY_STEP:+$ONLY_STEP} ${FROM_STEP:+$FROM_STEP} ${FORCE_STEPS[@]+"${FORCE_STEPS[@]}"}; do
    known_step "$step" || die_usage "unknown step: $step (see --help)"
  done
  return 0
}

known_step() {
  local candidate="$1" step
  for step in "${ALL_STEPS[@]}"; do [[ "$step" == "$candidate" ]] && return 0; done
  return 1
}

forced() {
  local candidate="$1" step
  for step in ${FORCE_STEPS[@]+"${FORCE_STEPS[@]}"}; do
    [[ "$step" == "$candidate" ]] && return 0
  done
  return 1
}

# ─── prompts ─────────────────────────────────────────────────────────────────
# Collected while running so `--non-interactive` can report every missing value
# at once instead of failing on the first one.

declare -a MISSING_INPUTS=()

ask() {
  local var="$1" question="$2" default_value="${3:-}" override="${4-}"
  if [[ -n "$override" ]]; then printf -v "$var" '%s' "$override"; return 0; fi
  if (( NON_INTERACTIVE )); then
    if [[ -z "$default_value" ]]; then
      MISSING_INPUTS+=("$question")
      printf -v "$var" '%s' ""
      return 0
    fi
    printf -v "$var" '%s' "$default_value"
    return 0
  fi
  local suffix="" answer
  [[ -n "$default_value" ]] && suffix=" [${default_value}]"
  read -rp "$(printf '  %s?%s %s%s ' "$C_CYAN" "$C_OFF" "$question" "$suffix")" answer </dev/tty || answer=""
  printf -v "$var" '%s' "${answer:-$default_value}"
}

ask_yes_no() {
  local question="$1" default_choice="${2:-y}" answer hint
  if (( NON_INTERACTIVE )); then [[ "${default_choice,,}" == "y" ]]; return; fi
  case "${default_choice,,}" in y) hint="[Y/n]" ;; n) hint="[y/N]" ;; *) hint="[y/n]" ;; esac
  while true; do
    read -rp "$(printf '  %s?%s %s %s ' "$C_CYAN" "$C_OFF" "$question" "$hint")" answer </dev/tty || answer="$default_choice"
    answer="${answer:-$default_choice}"
    case "${answer,,}" in y|yes) return 0 ;; n|no) return 1 ;; *) ui "  please answer y or n" ;; esac
  done
}

ask_secret() {
  local var="$1" question="$2" first second
  if (( NON_INTERACTIVE )); then MISSING_INPUTS+=("$question"); printf -v "$var" '%s' ""; return 0; fi
  while true; do
    read -rsp "$(printf '  %s?%s %s ' "$C_CYAN" "$C_OFF" "$question")" first </dev/tty; printf '\n' >&2
    read -rsp "$(printf '  %s?%s confirm: ' "$C_CYAN" "$C_OFF")" second </dev/tty; printf '\n' >&2
    if [[ "$first" != "$second" ]]; then ui "  they do not match"; continue; fi
    if (( ${#first} < 12 )); then ui "  the API requires at least 12 characters"; continue; fi
    printf -v "$var" '%s' "$first"
    return 0
  done
}

require_inputs() {
  (( ${#MISSING_INPUTS[@]} )) || return 0
  fail "missing required values in --non-interactive mode:"
  local item
  for item in "${MISSING_INPUTS[@]}"; do printf '      - %s\n' "$item" >&2; done
  emit_json "$CURRENT_STEP" "false" "missing ${#MISSING_INPUTS[@]} required value(s)"
  exit 2
}

# Keeps `--dry-run` narration honest: "would create" while planning, "created"
# while doing. A dry run that reports past-tense work is worse than no dry run.
say() {
  local hypothetical="$1" verb="$2"
  if (( DRY_RUN )); then printf '%s %s' "$hypothetical" "$verb"
  else printf '%sd' "${verb%e}e"; fi
}

mask() {
  local s="${1-}"
  if (( ${#s} == 0 )); then printf '(empty)'
  elif (( ${#s} <= 8 )); then printf '********'
  else printf '%s…%s' "${s:0:3}" "${s: -3}"; fi
}

# ─── env file ────────────────────────────────────────────────────────────────

ENV_PATH=""

env_get() { instance_env_get "$1"; }

# Writes a value so that `env_get` and Docker Compose both read back exactly it.
# Compose expands `$` and cuts at ` #` unless the value is in single quotes, and
# neither reader has an escape the other one knows.
ENV_QUOTED=""
env_quote() {
  local key="$1" value="$2"
  if [[ "$value" != *[$'\n\r']* ]]; then
    if [[ "$value" != *[[:space:]\$\#\"]* && "$value" != \'* ]]; then
      ENV_QUOTED="$value"; return 0
    elif [[ "$value" != *\'* && "$value" != *\\ ]]; then
      ENV_QUOTED="'$value'"; return 0
    fi
  fi
  fatal "$key cannot be stored in $ENV_PATH: use one line, and do not combine ' or a final \\ with spaces, \$, # or \""
}

env_set() {
  local key="$1" tmp
  (( DRY_RUN )) && { info "would set $key"; return 0; }
  env_quote "$key" "$2"
  tmp="$(mktemp)"
  # Through the environment: `awk -v` would interpret backslashes.
  ENV_SET_KEY="$key" ENV_SET_VALUE="$ENV_QUOTED" awk '
    BEGIN { done=0; k=ENVIRON["ENV_SET_KEY"]; v=ENVIRON["ENV_SET_VALUE"]; re="^[ \t]*#?[ \t]*" k "=" }
    $0 ~ re { if (!done) { print k "=" v; done=1; next } }
    { print }
    END { if (!done) print k "=" v }
  ' "$ENV_PATH" > "$tmp"
  mv "$tmp" "$ENV_PATH"
  chmod 600 "$ENV_PATH" 2>/dev/null || true
}

# `.env` holds the database root password, the secretbox key and the runner
# shared secret. The old installer relaxed this to 0644 whenever the `www-data`
# user was absent — which is every Fedora, Arch and RHEL box — so the floor is
# now unconditional and nothing widens it.
lock_env_perms() {
  (( DRY_RUN )) && return 0
  chmod 600 "$ENV_PATH" 2>/dev/null || true
}

random_secret() {
  local length="${1:-24}"
  openssl rand -base64 $((length * 2)) | tr -dc 'A-Za-z0-9' | head -c "$length"
}

generate_uuid() {
  if command -v uuidgen >/dev/null 2>&1; then uuidgen | tr '[:upper:]' '[:lower:]'; return; fi
  if [[ -r /proc/sys/kernel/random/uuid ]]; then cat /proc/sys/kernel/random/uuid; return; fi
  # Last resort: not RFC-4122 shaped, but INSTALLATION_ID is only ever compared
  # for equality, never parsed.
  openssl rand -hex 16
}

# ─── state ───────────────────────────────────────────────────────────────────
# Lives under DATA_ROOT so it survives a checkout being moved or rebuilt, and so
# two data roots on one machine keep separate progress.

STATE_FILE=""

state_path() {
  [[ -n "${DATA_ROOT_RESOLVED:-}" ]] || return 1
  printf '%s/.install-state' "$DATA_ROOT_RESOLVED"
}

mark_step_done() {
  local step="$1"
  (( DRY_RUN )) && return 0
  STATE_FILE="$(state_path 2>/dev/null || true)"
  [[ -n "$STATE_FILE" ]] || return 0
  mkdir -p "$(dirname "$STATE_FILE")" 2>/dev/null || return 0
  grep -qxF "$step" "$STATE_FILE" 2>/dev/null || printf '%s\n' "$step" >> "$STATE_FILE"
}

step_is_done() {
  local step="$1"
  STATE_FILE="$(state_path 2>/dev/null || true)"
  [[ -n "$STATE_FILE" && -f "$STATE_FILE" ]] || return 1
  grep -qxF "$step" "$STATE_FILE" 2>/dev/null
}

# ─── docker ──────────────────────────────────────────────────────────────────

USE_CADDY=0

compose() { instance_compose "$@"; }

detect_compose() {
  docker compose version >/dev/null 2>&1
}

require_cmd() { command -v "$1" >/dev/null 2>&1; }

# ─── readiness ───────────────────────────────────────────────────────────────

API_LOCAL="http://127.0.0.1:8488"

# fetch_url URL [ATTEMPTS] [any]
#
# Retries until a 2xx. With `any`, the last attempt's body is returned whatever
# its status: /readyz answers 503 with the failing checks in the body, and `-f`
# threw exactly that diagnosis away. Only a connection failure returns non-zero.
fetch_url() {
  local url="$1" attempts="${2:-1}" keep="${3:-}" ca=() body code
  if [[ -n "${DATA_ROOT_RESOLVED:-}" && -f "${DATA_ROOT_RESOLVED}/caddy/tls/ca.crt" && "$url" == https://* ]]; then
    ca=(--cacert "${DATA_ROOT_RESOLVED}/caddy/tls/ca.crt")
  fi
  local i
  for ((i = 1; i <= attempts; i++)); do
    if body="$(curl -sS --max-time 8 "${ca[@]}" -w $'\n%{http_code}' "$url" 2>/dev/null)"; then
      code="${body##*$'\n'}"; body="${body%$'\n'*}"
      if [[ "$code" == 2?? ]] || { [[ "$keep" == "any" ]] && (( i == attempts )); }; then
        printf '%s' "$body"
        return 0
      fi
    fi
    (( i < attempts )) && sleep 2
  done
  return 1
}

# Reads one readiness check out of a /readyz body. The API container already
# ships Node, so no JSON parser is needed on the host — but `doctor` has to work
# when that container is down, so callers must handle a non-zero return rather
# than assuming this can always answer.
readyz_check_ok() {
  local body="$1" id="$2"
  printf '%s' "$body" | compose exec -T -e CHECK_ID="$id" api node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c));
    process.stdin.on("end", () => {
      try {
        const checks = JSON.parse(raw).checks;
        if (!Array.isArray(checks)) process.exit(2);
        const hit = checks.find((c) => c.id === process.env.CHECK_ID);
        process.exit(hit && hit.ok === true ? 0 : 1);
      } catch { process.exit(2); }
    });
  ' >/dev/null 2>&1
}

readyz_failures() {
  local body="$1" out
  if out="$(printf '%s' "$body" | compose exec -T api node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c));
    process.stdin.on("end", () => {
      try {
        const value = JSON.parse(raw);
        if (typeof value.ok !== "boolean" || !Array.isArray(value.checks) ||
            value.checks.some(c => typeof c.id !== "string" || typeof c.ok !== "boolean")) process.exit(2);
        for (const c of value.checks) {
          if (c.ok === false) console.log(`${c.id}\t${c.detail ?? ""}`);
        }
        if (!value.ok && !value.checks.some(c => c.ok === false)) console.log("readyz\tnot ready");
      } catch { process.exit(2); }
    });
  ' 2>/dev/null)"; then
    [[ -n "$out" ]] && printf '%s\n' "$out"
    return 0
  fi
  printf 'readyz\treadiness response could not be validated; check the API container and /readyz\n'
  return 0
}

readyz_overall_ok() {
  printf '%s' "$1" | compose exec -T api node -e '
    let raw = "";
    process.stdin.on("data", c => raw += c);
    process.stdin.on("end", () => {
      try {
        const value = JSON.parse(raw);
        process.exit(value.ok === true && Array.isArray(value.checks) &&
          value.checks.every(c => typeof c.id === "string" && (c.ok === true || c.critical === false)) ? 0 : 1);
      } catch { process.exit(2); }
    });
  ' >/dev/null 2>&1
}

# report_readyz_failures BODY [fail|warn]: one line per failing check plus its
# fix. Returns 0 when something failed.
report_readyz_failures() {
  local body="$1" level="${2:-fail}" id detail found=1
  while IFS=$'\t' read -r id detail; do
    [[ -z "$id" ]] && continue
    "$level" "$id — ${detail:-failing}"
    printf '        fix: %s\n' "$(remedy_for "$id")" >&2
    found=0
  done < <(readyz_failures "$body")
  return "$found"
}

# What to do about each failing readiness check. A diagnosis without a next
# command is just a nicer way of saying "broken".
# Whether the one-time first-owner claim has been taken.
#
# `/readyz` does not carry this — it reports infrastructure, and owner state
# lives on `/admin/setup/status`. That endpoint is deliberately public *only*
# while the installation is unclaimed and 401s afterwards, so an unreadable
# response is itself the answer: somebody already owns this install.
owner_exists() {
  local body
  if ! body="$(fetch_url "$API_LOCAL/admin/setup/status" 1)"; then
    return 0
  fi
  ! printf '%s' "$body" | grep -q '"owner_created":false'
}

remedy_for() {
  case "$1" in
    database)        printf 'MySQL is unreachable. `docker compose logs mysql`, then `bin/install.sh --from datatier`.' ;;
    migrations)      printf 'Schema is missing or behind. `bin/install.sh --only schema`.' ;;
    runner)          printf 'Auth runner is down. `docker compose logs auth-runner`; it needs build-time internet access.' ;;
    signer)          printf 'No active wrapper signing key. `bin/install.sh --only signer`.' ;;
    wrappers)        printf 'Wrapper matrix incomplete or signed for another installation. `bin/install.sh --only wrappers --force wrappers`.' ;;
    public_base_url) printf 'PUBLIC_BASE_URL is unset or not a valid http(s) URL. `bin/install.sh --only urls`.' ;;
    forwarded_headers) printf 'Your reverse proxy is not trusted, or writes X-Forwarded-For entries that are no address. `bin/install.sh --only tls --tls none --proxy-cidrs <proxy network>`, then `bin/orchestrator start`.' ;;
    *)               printf 'See `docker compose logs api`.' ;;
  esac
}

# ─── steps ───────────────────────────────────────────────────────────────────

DATA_ROOT_RESOLVED=""
PUBLIC_HOST_RESOLVED=""
WRAPPER_KEY_DIR=""
WRAPPER_PRIVATE_KEY=""
WRAPPER_PUBLIC_KEY=""

step_prereqs() {
  local missing=()
  require_cmd docker || missing+=("docker")
  require_cmd curl || missing+=("curl")
  require_cmd openssl || missing+=("openssl")
  require_cmd awk || missing+=("awk")
  local command
  for command in python3 flock tar du df realpath sha256sum; do
    require_cmd "$command" || missing+=("$command")
  done

  if (( ${#missing[@]} )); then
    fatal "missing required commands: ${missing[*]}"
  fi

  if ! docker info >/dev/null 2>&1; then
    fatal "the Docker daemon is not reachable; start Docker and re-run"
  fi
  if ! detect_compose; then
    fatal "Docker Compose v2 is required (install the compose plugin; the legacy docker-compose binary will not do)"
  fi

  # media-worker, auth-login, chat-runner and chat-sandbox are limited to 2 CPUs, and Docker refuses a
  # limit above the host's count: say so now, not after the image builds.
  local cpus mem_kb
  cpus="$(nproc 2>/dev/null || true)"
  if [[ "$cpus" =~ ^[0-9]+$ ]] && (( cpus < 2 )); then
    fatal "this host has $cpus CPU and the stack needs at least 2: Docker refuses the 2-CPU limit of media-worker and auth-login on it"
  fi
  mem_kb="$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null || true)"
  if [[ "$mem_kb" =~ ^[0-9]+$ ]] && (( mem_kb < 3 * 1024 * 1024 )); then
    warn "this host has $(( mem_kb / 1024 )) MB of memory; building the API image needs about 3 GB free, so the build may fail"
  fi

  # Wrapper compilation can use a container when host Go/make is absent.
  # Python remains required for rollback configuration validation.
  if require_cmd go && require_cmd make && require_cmd python3; then
    good "host Go toolchain present — wrapper builds will skip the container"
  else
    info "no host Go toolchain — wrapper builds will use a container"
  fi

  step_done "docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo present), compose v2"
}

step_secrets() {
  local created=0
  if [[ ! -f "$ENV_PATH" ]]; then
    [[ -f "$ROOT_DIR/.env.example" ]] || fatal "template missing at $ROOT_DIR/.env.example"
    (( DRY_RUN )) || { cp "$ROOT_DIR/.env.example" "$ENV_PATH"; chmod 600 "$ENV_PATH"; }
    created=1
    info "$(say would 'create') $ENV_PATH from .env.example"
  else
    info "using existing $ENV_PATH"
  fi

  # The API refuses to boot without this and nothing generates it at runtime:
  # the container is read-only, so it could not persist a key even if it tried.
  if [[ -z "$(env_get AUTH_ENCRYPTION_KEY || true)" ]]; then
    env_set AUTH_ENCRYPTION_KEY "$(openssl rand -base64 32 | tr -d '\n')"
    info "$(say would 'generate') AUTH_ENCRYPTION_KEY — back this up; canonical auth cannot be decrypted without it"
  fi

  [[ -z "$(env_get INSTALLATION_ID || true)" ]] && env_set INSTALLATION_ID "$(generate_uuid)"

  local db_user db_pass db_root
  db_user="$(env_get DB_USERNAME || true)"
  db_pass="$(env_get DB_PASSWORD || true)"
  db_root="$(env_get DB_ROOT_PASSWORD || true)"
  # The shipped placeholders are only replaced on a file this run created;
  # a value someone deliberately set is never rotated out from under them.
  [[ -z "$db_user" || ( $created == 1 && "$db_user" == "codex" ) ]] &&
    env_set DB_USERNAME "codex$(random_secret 6 | tr '[:upper:]' '[:lower:]')"
  if [[ -n "$ARG_DB_PASS_FILE" ]]; then
    env_set DB_PASSWORD "$(< "$ARG_DB_PASS_FILE")"
  elif [[ -z "$db_pass" || ( $created == 1 && "$db_pass" == "codex-pass" ) ]]; then
    env_set DB_PASSWORD "$(random_secret 24)"
  fi
  [[ -z "$db_root" || ( $created == 1 && "$db_root" == "root-pass" ) ]] &&
    env_set DB_ROOT_PASSWORD "$(random_secret 24)"
  [[ -z "$(env_get DB_DATABASE || true)" ]] && env_set DB_DATABASE codex_auth

  # The API and the runner authenticate to each other with this. Two different
  # values is a stack that builds fine and fails every verification.
  local api_secret runner_secret shared
  api_secret="$(env_get AUTH_RUNNER_SHARED_SECRET || true)"
  runner_secret="$(env_get RUNNER_SHARED_SECRET || true)"
  if [[ -n "$api_secret" && -n "$runner_secret" && "$api_secret" != "$runner_secret" ]]; then
    fatal "AUTH_RUNNER_SHARED_SECRET and RUNNER_SHARED_SECRET differ; make them identical and re-run"
  fi
  shared="${api_secret:-$runner_secret}"
  [[ -z "$shared" ]] && shared="$(random_secret 48)"
  env_set AUTH_RUNNER_SHARED_SECRET "$shared"
  env_set RUNNER_SHARED_SECRET "$shared"

  # The API and the auth-login sidecar (console sign-in) authenticate with this.
  # One key, mapped into both containers by docker-compose.yml, so there is no
  # second copy to keep identical. `scripts/deploy.sh` backfills it the same way
  # for installs that predate the sidecar.
  [[ -z "$(env_get AUTH_LOGIN_SHARED_SECRET || true)" ]] &&
    env_set AUTH_LOGIN_SHARED_SECRET "$(random_secret 48)"

  lock_env_perms
  step_done "secrets present, $ENV_PATH mode 0600"
}

step_dataroot() {
  local current domain default_root="/var/docker_data/codex-orchestrator" chosen
  # Derived from the public host, which is why `urls` runs first. The global
  # covers --dry-run (env_set writes nothing); the env file covers --only.
  domain="${ARG_DOMAIN:-${PUBLIC_HOST_RESOLVED:-$(env_get CADDY_DOMAIN || true)}}"
  [[ -n "$domain" && "$domain" != *example.com* ]] && default_root="/var/docker_data/$domain"
  current="$(env_get DATA_ROOT || true)"
  # .env.example ships a placeholder root; only a real one outranks the default.
  [[ -n "$current" && "$current" != *example.com* ]] && default_root="$current"
  ask chosen "Where should persistent data live?" "$default_root" "$ARG_DATA_ROOT"
  require_inputs
  [[ "$chosen" != /* ]] && chosen="$ROOT_DIR/${chosen#./}"

  if (( ! DRY_RUN )); then
    mkdir -p "$chosen"/{store,store/transfers,store/agent-chat,store/chat,store/advisor,store/slop,store/board-exports,mysql_data,caddy/tls} ||
      fatal "cannot create data directories under $chosen (try sudo, or pick a writable path)"
    # Deliberately not `chmod -R` over the whole store: the wrapper signing key
    # lives under it at mode 0600, and a recursive widen would quietly publish
    # this installation's private key to every local user. Directories only.
    find "$chosen/store" "$chosen/caddy" \
      -type d -not -path "*/wrapper/v2/keys*" -not -path "*/agent-chat*" -not -path "*/store/chat*" -not -path "*/advisor*" -not -path "*/slop*" -not -path "*/board-exports*" -exec chmod 775 {} + 2>/dev/null || true
    # Private runtime files are written by the API and media worker (uid 10001).
    # Keep the rest of the store root-owned and preserve existing media modes.
    local runtime_path foreign="" quoted
    # Fail harmlessly when the path already belongs to the container user.
    mkdir -p "$chosen/store/slop/runs" 2>/dev/null || true
    (umask 077; : >> "$chosen/store/.control-plane-owner.lock") 2>/dev/null || true
    for runtime_path in "$chosen"/store/{slop/runs,slop,transfers,agent-chat,chat,advisor,board-exports,.control-plane-owner.lock}; do
      [[ ! -d "$runtime_path" ]] || chmod 700 "$runtime_path" 2>/dev/null || true
      chown 10001:10001 "$runtime_path" 2>/dev/null && continue
      # Without root, slop/runs cannot be looked up once slop itself is right.
      [[ "$runtime_path" == */slop/runs ]] && continue
      [[ "$(stat -c '%u:%g' "$runtime_path" 2>/dev/null)" == 10001:10001 ]] && continue
      printf -v quoted '%q' "$runtime_path"
      foreign+=" $quoted"
    done
  fi
  # Recorded before a possible stop, so the next run offers the same path.
  env_set DATA_ROOT "$chosen"
  [[ -z "${foreign:-}" ]] ||
    fatal "the containers run as uid 10001 and need to own their data; only root can give them away. Run this, then repeat the same command:
        sudo chown -R 10001:10001$foreign"
  DATA_ROOT_RESOLVED="$chosen"
  step_done "$chosen"
}

step_urls() {
  local public_url host default_url
  default_url="$(env_get PUBLIC_BASE_URL || true)"
  [[ -z "$default_url" || "$default_url" == *example.com* ]] && default_url=""
  ask public_url "Public HTTPS URL hosts will use" "$default_url" "$ARG_URL"
  require_inputs
  [[ -n "$public_url" ]] || fatal "a public base URL is required; hosts bake it into their wrapper config"

  public_url="${public_url%/}"
  env_set PUBLIC_BASE_URL "$public_url"
  env_set CODEX_SYNC_BASE_URL "$public_url"

  host="${public_url#*://}"; host="${host%%/*}"; host="${host%%:*}"
  [[ -n "$host" ]] && env_set CADDY_DOMAIN "$host"
  PUBLIC_HOST_RESOLVED="$host"

  # Passkey registration derives its relying-party origin from the request, and
  # enabling proxy trust in the next step changes which host that resolves to.
  # An RP id fixed to something else silently breaks enrollment.
  local rp_id
  rp_id="$(env_get ADMIN_WEBAUTHN_RP_ID || true)"
  if [[ -n "$rp_id" && "$rp_id" != "$host" ]]; then
    warn "ADMIN_WEBAUTHN_RP_ID is '$rp_id' but the public host is '$host' — passkey enrollment will fail until they agree"
  fi

  step_done "$public_url"
}

step_tls() {
  local mode
  if [[ -n "$ARG_TLS" ]]; then
    mode="$ARG_TLS"
  elif (( NON_INTERACTIVE )); then
    # cmd_install queued the missing --tls with every other missing value;
    # this reports the lot. Defaulting to `none` silently dropped the bundled
    # proxy from a box whose operator expected HTTPS.
    require_inputs
    fatal "--tls is required with --non-interactive (acme, file, selfsigned or none)"
  else
    ui ""
    ui "    1) acme        bundled Caddy gets certificates from Let's Encrypt (needs public :80/:443)"
    ui "    2) file        bundled Caddy uses a certificate and key you supply"
    ui "    3) selfsigned  bundled Caddy uses a generated CA — development only"
    ui "    4) none        a reverse proxy you already run terminates TLS"
    local pick
    ask pick "How should HTTPS be terminated? [1-4]" "1"
    case "$pick" in 1) mode=acme ;; 2) mode=file ;; 3) mode=selfsigned ;; 4) mode=none ;; *) mode="$pick" ;; esac
  fi

  local domain tls_dir="${DATA_ROOT_RESOLVED}/caddy/tls"
  domain="$(env_get CADDY_DOMAIN || true)"
  [[ -n "$ARG_DOMAIN" ]] && { domain="$ARG_DOMAIN"; env_set CADDY_DOMAIN "$domain"; }
  env_set CADDY_TLS_DIR "$tls_dir"

  case "$mode" in
    acme)
      USE_CADDY=1
      local email
      ask email "Contact address for ACME" "$(env_get CADDY_ACME_EMAIL || true)" "$ARG_ACME_EMAIL"
      require_inputs
      env_set CADDY_ACME_EMAIL "$email"
      env_set CADDY_TLS_FRAGMENT /etc/caddy/tls-acme.caddy
      info "ACME needs :80 and :443 on $domain to reach this host"
      ;;
    file)
      USE_CADDY=1
      [[ -n "$ARG_TLS_CERT" && -n "$ARG_TLS_KEY" ]] || {
        ask ARG_TLS_CERT "Path to the certificate" "" "$ARG_TLS_CERT"
        ask ARG_TLS_KEY "Path to the private key" "" "$ARG_TLS_KEY"
        require_inputs
      }
      [[ -r "$ARG_TLS_CERT" ]] || fatal "certificate not readable: $ARG_TLS_CERT"
      [[ -r "$ARG_TLS_KEY" ]] || fatal "private key not readable: $ARG_TLS_KEY"
      if (( ! DRY_RUN )); then
        install -m 644 "$ARG_TLS_CERT" "$tls_dir/tls.crt"
        install -m 600 "$ARG_TLS_KEY" "$tls_dir/tls.key"
      fi
      env_set CADDY_TLS_FRAGMENT /etc/caddy/tls-custom.caddy
      env_set CADDY_TLS_CERT_FILE /etc/caddy/tls/tls.crt
      env_set CADDY_TLS_KEY_FILE /etc/caddy/tls/tls.key
      ;;
    selfsigned)
      USE_CADDY=1
      if (( ! DRY_RUN )); then generate_self_signed "$tls_dir" "$domain"; fi
      env_set CADDY_TLS_FRAGMENT /etc/caddy/tls-custom.caddy
      env_set CADDY_TLS_CERT_FILE /etc/caddy/tls/server.crt
      env_set CADDY_TLS_KEY_FILE /etc/caddy/tls/server.key
      warn "self-signed: trust $tls_dir/ca.crt on every client, or hosts will refuse to sync"
      ;;
    none)
      USE_CADDY=0
      info "bundled proxy disabled; the API listens on 127.0.0.1:8488 for your proxy"
      ;;
    *) fatal "unknown TLS mode: $mode (expected acme, file, selfsigned or none)" ;;
  esac

  # Persist the proxy choice so start/update and resumed setup agree. Keep
  # unrelated profiles when TLS is changed to an external proxy.
  local profile configured profiles_csv=""
  local -a configured_profiles=() retained_profiles=()
  configured="$(env_get COMPOSE_PROFILES || printf '%s' "${COMPOSE_PROFILES:-}")"
  IFS=',' read -r -a configured_profiles <<< "$configured"
  for profile in "${configured_profiles[@]}"; do
    [[ -z "$profile" || "$profile" == caddy ]] || profiles_csv+="${profiles_csv:+,}$profile"
  done
  (( ! USE_CADDY )) || profiles_csv+="${profiles_csv:+,}caddy"
  env_set COMPOSE_PROFILES "$profiles_csv"
  for profile in "${INSTANCE_PROFILES[@]}"; do
    [[ "$profile" == caddy ]] || retained_profiles+=("$profile")
  done
  INSTANCE_PROFILES=("${retained_profiles[@]}")

  configure_proxy_trust "$mode"
  step_done "TLS mode: $mode"
}

# `X-Forwarded-*` and the `X-MTLS-*` claims a proxy that terminates mTLS may
# forward are only believable from the proxy itself — a direct caller can type
# the same bytes. Both are gated on this allowlist, and both stay off until it
# is set, which is why the bundled-proxy path fills it in automatically.
configure_proxy_trust() {
  local mode="$1" cidrs=""
  if [[ -n "$ARG_PROXY_CIDRS" ]]; then
    cidrs="$ARG_PROXY_CIDRS"
  elif [[ "$mode" != "none" ]]; then
    cidrs="$(env_get CODEX_AUTH_SUBNET || true)"
    [[ -z "$cidrs" ]] && cidrs="172.30.250.0/24"
  elif (( ! NON_INTERACTIVE )); then
    local existing
    existing="$(env_get TRUSTED_PROXY_CIDRS || true)"
    ask cidrs "Networks your reverse proxy calls from (blank to trust no forwarded headers)" "$existing"
  fi

  if [[ -n "$cidrs" ]]; then
    env_set TRUST_X_FORWARDED 1
    env_set TRUSTED_PROXY_CIDRS "$cidrs"
    info "trusting forwarded headers from $cidrs"
  else
    env_set TRUST_X_FORWARDED 0
    env_set TRUSTED_PROXY_CIDRS ""
    warn "no trusted proxy networks: X-Forwarded-* and X-MTLS-* headers will be ignored, and client IPs will read as the proxy's"
  fi
}

# The generator lives in bin/lib/selfsigned-tls.sh so an operator can run the
# same repair outside the installer. It always reuses an existing ca.key, so a
# re-run never invalidates the CA that clients already trust: a CA certificate
# missing keyUsage (which Python 3.13+ strict verification rejects) is re-signed
# from the same key and subject, and the leaf is reissued under it.
generate_self_signed() {
  local dir="$1" cn="$2" sans="${ARG_TLS_SANS:-localhost,127.0.0.1}"
  mkdir -p "$dir"
  if forced tls; then
    info "reissuing the self-signed server certificate (existing CA key is kept)"
    FORCE_LEAF=1 bash "$ROOT_DIR/bin/lib/selfsigned-tls.sh" issue "$dir" "$cn" "$sans"
  elif [[ -f "$dir/server.crt" && -f "$dir/server.key" ]] &&
    bash "$ROOT_DIR/bin/lib/selfsigned-tls.sh" check "$dir" 2>/dev/null; then
    info "reusing the existing self-signed certificate (--force tls to reissue it)"
  else
    bash "$ROOT_DIR/bin/lib/selfsigned-tls.sh" issue "$dir" "$cn" "$sans"
  fi
}

# Steps reachable via `--only` cannot assume `step_dataroot` ran in this
# invocation. Without this, an unresolved data root silently becomes `/` and the
# step tries to write to `/store`.
require_data_root() {
  [[ -n "${DATA_ROOT_RESOLVED:-}" ]] ||
    fatal "no data root resolved. Pass --data-root, or run the full install once so it is recorded in $ENV_PATH."
}

wrapper_key_paths() {
  require_data_root
  WRAPPER_KEY_DIR="$DATA_ROOT_RESOLVED/store/wrapper/v2/keys"
  WRAPPER_PRIVATE_KEY="$WRAPPER_KEY_DIR/installation-signing.ed25519"
  WRAPPER_PUBLIC_KEY="$WRAPPER_KEY_DIR/installation-signing.ed25519.pub"
}

# Splitting on `=` and trimming, rather than counting fields around `?=`: the
# inherited version indexed a field that only exists with one exact spelling of
# the assignment, so `VERSION ?= 0.7.7` yielded nothing and the build died
# claiming the Makefile had no VERSION at all.
wrapper_version() {
  awk -F'=' '
    /^VERSION[[:space:]]*\?=/ {
      sub(/^[[:space:]]+/, "", $2); sub(/[[:space:]]+$/, "", $2)
      print $2; exit
    }' "$ROOT_DIR/wrappers/Makefile"
}

step_wrappers() {
  wrapper_key_paths
  (( DRY_RUN )) && { info "would build the cxx release matrix"; step_skipped "dry run"; return 0; }
  local previous_api
  previous_api="$(compose ps -a -q api)" || fatal "could not inspect the existing API before wrapper publication"
  if [[ -n "$previous_api" && ! -f "$WRAPPER_PUBLIC_KEY" ]]; then
    fatal "an API already exists; use scripts/deploy.sh for a quiescent wrapper upgrade instead of generating a new signing identity"
  fi
  mkdir -p "$WRAPPER_KEY_DIR"; chmod 700 "$WRAPPER_KEY_DIR" 2>/dev/null || true

  # Each installation signs its own wrapper binaries, so the keypair has to
  # exist before anything is compiled — the public key is baked into the build.
  if [[ -f "$WRAPPER_PRIVATE_KEY" && ! -f "$WRAPPER_PUBLIC_KEY" ]]; then
    fatal "private wrapper key exists without its public key in $WRAPPER_KEY_DIR; restore the pair before re-running"
  fi
  if [[ ! -f "$WRAPPER_PUBLIC_KEY" ]]; then
    openssl genpkey -algorithm Ed25519 -outform PEM -out "$WRAPPER_PRIVATE_KEY"
    openssl pkey -in "$WRAPPER_PRIVATE_KEY" -pubout -outform PEM -out "$WRAPPER_PUBLIC_KEY"
    chmod 600 "$WRAPPER_PRIVATE_KEY"; chmod 644 "$WRAPPER_PUBLIC_KEY"
    info "generated this installation's wrapper signing keypair"
  elif [[ -f "$WRAPPER_PRIVATE_KEY" ]]; then
    local derived existing
    derived="$(openssl pkey -in "$WRAPPER_PRIVATE_KEY" -pubout -outform DER | openssl base64 -A)"
    existing="$(openssl pkey -pubin -in "$WRAPPER_PUBLIC_KEY" -outform DER | openssl base64 -A)"
    [[ "$derived" == "$existing" ]] || fatal "wrapper private and public keys do not match in $WRAPPER_KEY_DIR"
  fi

  local version publish_root present=0 complete=1 key_b64 platform manifest binary
  version="$(wrapper_version)"
  [[ -n "$version" ]] || fatal "could not read VERSION from wrappers/Makefile"
  publish_root="$DATA_ROOT_RESOLVED/store/wrapper/v2/bin"
  key_b64="$(base64 -w0 "$WRAPPER_PUBLIC_KEY" 2>/dev/null || base64 "$WRAPPER_PUBLIC_KEY" | tr -d '\n')"

  for platform in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64 freebsd-amd64; do
    manifest="$publish_root/cxx/$platform/manifest.json"
    binary="$publish_root/cxx/$platform/v${version}/cxx"
    [[ -e "$manifest" || -e "$binary" ]] && present=1
    if [[ ! -f "$manifest" || ! -x "$binary" ]]; then complete=0; continue; fi
    grep -q "\"current\"[[:space:]]*:[[:space:]]*\"${version}\"" "$manifest" || complete=0
    grep -aFq "$key_b64" "$binary" || grep -aFq "$(cat "$WRAPPER_PUBLIC_KEY")" "$binary" || complete=0
  done

  python3 "$ROOT_DIR/wrappers/scripts/publish-pfsense-ports.py" "${publish_root%/bin}/ports/pfsense" --if-enabled >&2 ||
    fatal "pfSense package preflight failed; see docs/pfsense-codex-pilot.md to seed retained archives"

  if (( complete )); then
    publish_readable "$publish_root"
    step_done "five platforms present at v$version, signed by this installation"
    return 0
  fi

  if [[ -n "$previous_api" ]]; then
    fatal "an API already exists and the wrapper matrix needs rebuilding; use scripts/deploy.sh so publication follows writer quiescence"
  fi

  # Establish that a rebuild is actually possible BEFORE touching anything.
  #
  # `step_signer` deletes the plaintext private key once the database holds an
  # encrypted copy, which is correct and also means the matrix stops being
  # rebuildable in place from that moment on. Replacing the signing key is a
  # coupled fleet operation — every deployed binary embeds one public key — so
  # it belongs to the documented rotation runbook, not to a `--force` flag.
  if [[ ! -f "$WRAPPER_PRIVATE_KEY" ]]; then
    fatal "the wrapper matrix under $publish_root is incomplete, but this installation's plaintext signing key is gone (it was imported into the database and removed, as intended). Restore $WRAPPER_PRIVATE_KEY from backup to rebuild in place, or follow the key-rotation runbook in docs/wrapper-v2-architecture.md — rotating without rolling the fleet in the same window takes every host offline."
  fi

  # Half a matrix is worse than none: hosts would download a binary this
  # installation cannot sign for. Refusing is right, but the previous installer
  # left no way forward at all, so one partial state bricked every re-run.
  if (( present )) && ! forced wrappers; then
    fatal "wrapper artifacts under $publish_root are incomplete, mixed, or signed for another installation. Re-run with --force wrappers to set them aside and rebuild, or restore the matching matrix."
  fi
  if (( present )); then
    local backup="$publish_root.superseded.$(date -u +%Y%m%dT%H%M%SZ)"
    mv "$publish_root" "$backup"
    warn "moved the previous matrix to $backup"
  fi

  local stage; stage="$(mktemp -d)"
  build_wrapper_matrix "$version" "$stage" "$publish_root"
  rm -rf "$stage"
  publish_readable "$publish_root"
  step_done "built and published cxx v$version for five platforms"
}

# `publish-release.py` creates each version directory at mode 0700, which the API
# cannot read: the service drops every capability, so container-root has no
# CAP_DAC_OVERRIDE and cannot traverse a directory owned by the installing user.
# The symptom is a `wrappers` readiness check reporting "artifact missing or
# checksum mismatch" for a file that plainly exists on the host.
#
# `a+rX` adds read everywhere and traverse on directories only, leaving the
# binary's own execute bit alone. Scoped to the published store on purpose: the
# signing keys are a sibling directory at 0700/0600 and must stay that way. The
# previous installer widened the whole store tree with a recursive `chmod 775`,
# which fixed this by accident and published the private signing key along with
# it.
publish_readable() {
  chmod -R a+rX "$1" 2>/dev/null || true
}

# Host toolchain when it exists, container otherwise. The container path is what
# lets the README's "all you need is Docker" claim be true.
build_wrapper_matrix() {
  local version="$1" stage="$2" publish_root="$3" commit
  commit="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"

  if require_cmd go && require_cmd make && require_cmd python3; then
    info "building on the host toolchain"
    make -C wrappers release VERSION="$version" COMMIT="$commit" \
      OUTROOT="$stage" PUBLIC_KEY_FILE="$WRAPPER_PUBLIC_KEY" >&2
    make -C wrappers publish-release VERSION="$version" \
      OUTROOT="$stage" PUBLISH_ROOT="$publish_root" >&2
    return 0
  fi

  info "building in a container (no host Go toolchain)"
  # Create the publish root before mounting it. Docker creates a missing
  # bind-mount source itself, as root — and the build runs as the invoking user,
  # which then cannot write into its own output directory.
  mkdir -p "$publish_root" || fatal "cannot create $publish_root"

  local image="codex-orchestrator/wrapper-build:$version"
  docker build -q -f "$ROOT_DIR/wrappers/Dockerfile.build" -t "$image" "$ROOT_DIR/wrappers" >&2 ||
    fatal "could not build the wrapper toolchain image"

  # Four separate mounts because the inputs genuinely live in four places: the
  # source tree, a staging temp dir, the published store, and the signing key —
  # which sits under DATA_ROOT, *outside* the repo. Mounting the key directory
  # explicitly rather than rewriting its path into /src matters: a path that
  # does not resolve makes the Makefile's `base64` fail silently, and the build
  # falls back to the tracked CI public key. That produces binaries that
  # look fine and trust the wrong installation.
  #
  # Running as the invoking user keeps the published binaries owned by whoever
  # ran the installer instead of root.
  docker run --rm \
    --user "$(id -u):$(id -g)" \
    -v "$ROOT_DIR:/src" \
    -v "$stage:/stage" \
    -v "$publish_root:/publish" \
    -v "$WRAPPER_KEY_DIR:/keys:ro" \
    -w /src/wrappers \
    "$image" \
    make release publish-release \
      VERSION="$version" COMMIT="$commit" \
      OUTROOT=/stage PUBLISH_ROOT=/publish \
      PUBLIC_KEY_FILE="/keys/$(basename "$WRAPPER_PUBLIC_KEY")" >&2 ||
    fatal "wrapper build failed inside the container"
}

step_datatier() {
  (( DRY_RUN )) && { step_skipped "would start mysql and auth-runner"; return 0; }
  if (( ! SKIP_BUILD )); then
    info "building images"
    compose build --pull >&2 || fatal "image build failed"
  fi
  # MySQL and the runner come up before the API, because the API fails closed on
  # a pending migration and the schema does not exist yet. Starting all three at
  # once is what made the old installer crash-loop on a fresh database.
  info "starting mysql and auth-runner"
  local up=(up -d)
  compose up --help 2>/dev/null | grep -q -- '--wait' && up+=(--wait --wait-timeout 180)
  compose "${up[@]}" mysql auth-runner >&2 || fatal "mysql or auth-runner did not become healthy; check \`docker compose logs\`"
  step_done "mysql and auth-runner healthy"
}

step_schema() {
  (( DRY_RUN )) && { step_skipped "would run migrate.js --init-schema"; return 0; }
  instance_compose_init
  owner_cutover_prepare || fatal "writer quiescence failed; inspect previous-container recovery status"
  owner_cutover_phase changing
  info "provisioning the schema"
  # Creates the baseline only when the database has no application tables, then
  # migrates on top. Safe on every re-run and against an existing installation.
  local output
  if ! output="$(compose run --rm -T api node migrate.js --init-schema 2>&1)"; then
    printf '%s\n' "$output" >&2
    fatal "schema provisioning failed"
  fi
  printf '%s\n' "$output" | sed 's/^/      /' >&2
  step_done "schema present and migrations applied"
}

step_apptier() {
  (( DRY_RUN )) && { step_skipped "would start api, media-worker, slop-worker, auth-login, chat-runner, chat-sandbox, chat-voice and configured caddy"; return 0; }
  if [[ -z "$OWNER_CUTOVER_DIR" ]]; then
    instance_compose_init
    owner_cutover_prepare || fatal "writer quiescence failed"
  fi
  local services=(api media-worker slop-worker) up=(up -d)
  (( USE_CADDY )) && services+=(caddy)
  compose up --help 2>/dev/null | grep -q -- '--wait' && up+=(--wait --wait-timeout "$INSTANCE_API_WAIT_TIMEOUT")
  [[ -z "$OWNER_CUTOVER_DIR" ]] || owner_cutover_phase replacement-started
  info "starting ${services[*]}"
  compose "${up[@]}" "${services[@]}" >&2 ||
    fatal "the API or a worker did not become healthy; check \`docker compose logs api media-worker slop-worker\`"
  # Optional: without auth-login only "Sign in here" on the Accounts page is
  # missing, without chat-runner only the chat, without chat-sandbox only its
  # files and programs, without chat-voice only speaking.
  local login="" optional_up=(up -d)
  [[ " ${up[*]} " != *" --wait "* ]] || optional_up+=(--wait --wait-timeout 120)
  info "starting auth-login"
  if compose "${optional_up[@]}" auth-login >&2; then login=", console sign-in ready"
  else warn "auth-login did not become healthy; signing in to a provider from the console stays unavailable. \`docker compose logs auth-login\`"; fi
  info "starting chat-runner"
  compose "${optional_up[@]}" chat-runner >&2 ||
    warn "chat-runner did not become healthy; the chat cannot answer until it does. \`docker compose logs chat-runner\`"
  info "starting chat-sandbox"
  compose "${optional_up[@]}" chat-sandbox >&2 ||
    warn "chat-sandbox did not become healthy; the chat reads only images, PDF and text and runs no programs until it does. \`docker compose logs chat-sandbox\`"
  info "starting chat-voice"
  compose "${optional_up[@]}" chat-voice >&2 ||
    warn "chat-voice did not become healthy; the chat can neither listen nor speak until it does. \`docker compose logs chat-voice\`"
  # Provider usage deadlines run inside the API owner.
  step_done "api healthy$login"
}

step_signer() {
  wrapper_key_paths
  (( DRY_RUN )) && { step_skipped "would import the signing key"; return 0; }
  if [[ -f "$WRAPPER_PRIVATE_KEY" ]]; then
    if [[ -z "$OWNER_CUTOVER_DIR" ]]; then
      instance_compose_init
      owner_cutover_prepare || fatal "writer quiescence failed"
    fi
    owner_cutover_phase changing
    info "importing the signing key into encrypted database storage"
    # As the invoking user, not the image's root. The key is mode 0600 and owned
    # by whoever ran the installer, and the api service drops every capability —
    # so container-root has no CAP_DAC_OVERRIDE and cannot read it. The
    # alternative, widening the key so root can read it, hands this
    # installation's signing identity to every local account.
    compose run --rm -T --user "$(id -u):$(id -g)" api node setup-signing-key.js \
      /app/storage/wrapper/v2/keys/installation-signing.ed25519 \
      /app/storage/wrapper/v2/keys/installation-signing.ed25519.pub >&2 ||
      fatal "signing-key import failed"
    # Only after encrypted read-back and a signature round-trip succeeded.
    rm -f -- "$WRAPPER_PRIVATE_KEY"
    step_done "signing key imported; plaintext copy removed"
  else
    step_done "signing key already imported"
  fi
}

step_owner() {
  if (( SKIP_OWNER )); then step_skipped "skipped (--skip-owner)"; return 0; fi
  (( DRY_RUN )) && { step_skipped "would create the first owner"; return 0; }

  local status
  status="$(fetch_url "$API_LOCAL/readyz" 30 any || true)"
  [[ -n "$status" ]] || fatal "the API is not answering on $API_LOCAL; run \`bin/install.sh --only apptier\` first"
  # The claim needs only the database; anything else failing is reported here
  # and gated by `verify`, not by the owner step.
  report_readyz_failures "$status" warn || true

  # The claim is open only while no admin exists, and it closes permanently on
  # the first success.
  if owner_exists; then
    step_done "an owner already exists"
    return 0
  fi

  local name username email password
  ask name "Owner's full name" "" "$ARG_ADMIN_NAME"
  # Same rules the server applies (admin-users.ts), checked here so a typo is
  # one re-ask rather than a failed POST. Flag values cannot be re-asked.
  while true; do
    ask username "Owner's username (lowercase letters, digits, . _ -)" "" "$ARG_ADMIN_USER"
    username="${username,,}"
    [[ -z "$username" || "$username" =~ ^[a-z0-9._-]{3,64}$ ]] && break
    (( NON_INTERACTIVE )) || [[ -n "$ARG_ADMIN_USER" ]] &&
      fatal "invalid owner username '$username': 3-64 characters of a-z, 0-9, . _ -"
    warn "3-64 characters of a-z, 0-9, . _ -"
  done
  while true; do
    ask email "Owner's email" "" "$ARG_ADMIN_EMAIL"
    [[ -z "$email" || "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] && break
    (( NON_INTERACTIVE )) || [[ -n "$ARG_ADMIN_EMAIL" ]] &&
      fatal "invalid owner email '$email'"
    warn "that does not look like an email address"
  done
  if [[ -n "$ARG_ADMIN_PASS_FILE" ]]; then
    password="$(< "$ARG_ADMIN_PASS_FILE")"
    password="${password%$'\n'}"
  else
    ask_secret password "Owner's password (min 12 characters)"
  fi
  require_inputs
  (( ${#password} >= 12 )) || fatal "the API requires an admin password of at least 12 characters"

  # The body goes in on stdin: a password in argv is readable from the process
  # list by every user on the box.
  local body response code message
  body="$(printf '{"name":"%s","username":"%s","email":"%s","password":"%s"}' \
    "$(json_escape "$name")" "$(json_escape "$username")" \
    "$(json_escape "$email")" "$(json_escape "$password")")"
  response="$(printf '%s' "$body" | curl -sS -w $'\n%{http_code}' \
    -X POST "$API_LOCAL/admin/setup/owner" \
    -H 'Content-Type: application/json' --data-binary @- 2>/dev/null || true)"
  password=""; body=""

  code="${response##*$'\n'}"
  if [[ "$code" != 2?? ]]; then
    # The API's own error message says what to change; fall back to the logs.
    message="$(printf '%s' "${response%$'\n'*}" | sed -n 's/.*"message":"\([^"]*\)".*/\1/p' | head -n 1)"
    fatal "owner creation failed (HTTP ${code:-no response})${message:+: $message}; see \`docker compose logs api\`"
  fi
  step_done "owner '$username' created"
}

step_verify() {
  (( DRY_RUN )) && { step_skipped "would verify readiness"; return 0; }
  run_checks
}

# ─── verification ────────────────────────────────────────────────────────────

run_checks() {
  local failed=0 public_url ready health
  public_url="$(env_get PUBLIC_BASE_URL || true)"

  health="$(fetch_url "$API_LOCAL/healthz" 30 || true)"
  if [[ -n "$health" ]]; then good "API liveness"; else fail "API liveness — the container is not answering"; failed=1; fi

  ready="$(fetch_url "$API_LOCAL/readyz" 30 any || true)"
  if [[ -z "$ready" ]]; then
    fail "readiness — /readyz is unreachable; \`docker compose logs api\`"
    failed=1
  else
    if report_readyz_failures "$ready" fail; then
      failed=1
    else
      good "all critical readiness checks"
    fi
    if ! owner_exists; then
      warn "no owner yet — the console will hold at /admin/setup until one exists"
    fi
  fi

  if (( SKIP_PUBLIC_READY )); then
    info "public readiness bypassed (--skip-public-ready)"
  elif [[ -n "$public_url" ]]; then
    local public_ready
    public_ready="$(fetch_url "${public_url%/}/readyz" 30 || true)"
    if readyz_overall_ok "$public_ready"; then
      good "public readiness at $public_url"
    elif [[ "$public_ready" == *'"checks"'* ]]; then
      # Reaches this API, which is not ready: the local checks above say why.
      fail "public readiness — $public_url reaches the API, but it reports not ready"
      failed=1
    else
      # Nothing, or some other server's error page (a proxy 502 is a body too).
      fail "public readiness — $public_url/readyz did not answer from this API (DNS, firewall, or proxy)"
      failed=1
    fi
  fi

  if (( failed )); then
    ui ""
    printf '%s%sINCOMPLETE%s\n' "$C_ERR" "$C_BOLD" "$C_OFF" >&2
    emit_json "verify" "false" "one or more checks failed"
    return 1
  fi

  ui ""
  printf '%s%sREADY%s  %s/admin\n' "$C_OK" "$C_BOLD" "$C_OFF" "${public_url%/}" >&2
  emit_json "verify" "true" "ready at ${public_url%/}/admin"
  return 0
}

# ─── doctor ──────────────────────────────────────────────────────────────────

# The API names its own failing checks; the other containers are only visible
# from here. auth-login, chat-runner, chat-sandbox and chat-voice are optional, so their absence is a warning.
check_containers() {
  local services service id state level broken=0
  services="$(compose config --services 2>/dev/null)" || { fail "docker compose cannot read the configuration"; return 1; }
  for service in $services; do
    [[ "$service" != api ]] || continue
    id="$(compose ps --all -q "$service" 2>/dev/null | head -n 1)"
    state=missing
    [[ -z "$id" ]] ||
      state="$(docker inspect --format '{{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}}' "$id" 2>/dev/null || echo unknown)"
    case "$state" in "running healthy"|running) good "container $service"; continue ;; esac
    level=fail
    if [[ "$service" == auth-login || "$service" == chat-runner || "$service" == chat-sandbox || "$service" == chat-voice ]]; then level=warn; else broken=1; fi
    "$level" "container $service is $state — \`docker compose logs $service\`, then \`bin/orchestrator start\`"
  done
  return "$broken"
}

cmd_doctor() {
  banner
  ui "  Diagnosis"
  hr
  local failed=0

  if docker info >/dev/null 2>&1; then good "docker daemon"; else fail "docker daemon unreachable — start Docker"; failed=1; fi
  if detect_compose; then good "compose v2"; else fail "compose v2 missing — install the Docker Compose plugin"; failed=1; fi
  if [[ -f "$ENV_PATH" ]]; then
    good "env file $ENV_PATH"
    local perms; perms="$(stat -c '%a' "$ENV_PATH" 2>/dev/null || echo '?')"
    [[ "$perms" == "600" ]] || warn "$ENV_PATH is mode $perms; it holds the database root password and the secretbox key"
  else
    fail "no env file at $ENV_PATH — run \`bin/install.sh\`"
    failed=1
  fi

  DATA_ROOT_RESOLVED="$(env_get DATA_ROOT || true)"
  if [[ -n "$DATA_ROOT_RESOLVED" && -d "$DATA_ROOT_RESOLVED" ]]; then
    good "data root $DATA_ROOT_RESOLVED"
  else
    fail "data root missing or unset — run \`bin/install.sh --only dataroot\`"
    failed=1
  fi

  [[ -z "$(env_get AUTH_ENCRYPTION_KEY || true)" ]] &&
    { fail "AUTH_ENCRYPTION_KEY is unset — the API cannot boot; \`bin/install.sh --only secrets\`"; failed=1; }

  # docker-compose.yml falls back to the same published values.
  local pair secret
  for pair in DB_PASSWORD:codex-pass DB_ROOT_PASSWORD:root-pass; do
    secret="$(env_get "${pair%%:*}" || true)"
    [[ -n "$secret" && "$secret" != "${pair#*:}" ]] ||
      warn "${pair%%:*} is the published default; change it in MySQL (ALTER USER) and in $ENV_PATH"
  done

  if docker info >/dev/null 2>&1; then check_containers || failed=1; fi

  # Without the bundled proxy the API listens on 127.0.0.1 for one of yours, so
  # unless that proxy is trusted every client arrives with the same address:
  # IP binding cannot tell hosts apart, and sign-in limits count per account only.
  if (( ! USE_CADDY )) && [[ "$(env_get TRUST_X_FORWARDED || true)" != 1 || -z "$(env_get TRUSTED_PROXY_CIDRS || true)" ]]; then
    warn "no trusted proxy networks: behind your reverse proxy every client shares its address"
    printf '        fix: %s\n' "$(remedy_for forwarded_headers)" >&2
  fi

  # Everything above works with the stack down. Everything below needs the API,
  # and being down is exactly when someone runs doctor — so a missing API is one
  # clear line, not a crash inside `compose exec`.
  local ready
  ready="$(fetch_url "$API_LOCAL/readyz" 1 any || true)"
  if [[ -z "$ready" ]]; then
    fail "API unreachable on $API_LOCAL — \`docker compose ps\` and \`docker compose logs api\`"
    ui ""
    printf '%s%sINCOMPLETE%s\n' "$C_ERR" "$C_BOLD" "$C_OFF" >&2
    return 1
  fi

  if report_readyz_failures "$ready" fail; then
    failed=1
  else
    good "all critical readiness checks"
  fi

  # The container's /app/storage is a bind mount whose source compose
  # interpolates from its own environment. If that resolves somewhere other than
  # the data root the wrapper matrix was published into, the `wrappers` check
  # fails with nothing visibly wrong — so name the mismatch directly.
  local mounted
  mounted="$(compose exec -T api sh -c 'ls /app/storage/wrapper/v2/bin/cxx 2>/dev/null | tr "\n" " "' 2>/dev/null || true)"
  if [[ -z "${mounted// /}" ]]; then
    fail "the container sees no wrapper artifacts under /app/storage"
    printf '        fix: the DATA_ROOT compose interpolates does not match %s. Check the shell env and ./.env, not just ENV_FILE.\n' "$DATA_ROOT_RESOLVED" >&2
    failed=1
  else
    good "container storage maps to the published matrix (${mounted% })"
  fi

  # The API logs this once per start, when a request first shows it.
  if compose logs --no-color api 2>/dev/null |
    grep -qF -e 'Forwarded headers arrive from a peer that TRUSTED_PROXY_CIDRS does not list' -e 'X-Forwarded-For entry that is not an IP address'; then
    warn "the API ignored forwarded headers since it started (see \`docker compose logs api\`)"
    printf '        fix: %s\n' "$(remedy_for forwarded_headers)" >&2
  fi

  owner_exists ||
    warn "no owner — visit /admin/setup or run \`bin/install.sh --only owner\`"

  ui ""
  if (( failed )); then
    printf '%s%sINCOMPLETE%s\n' "$C_ERR" "$C_BOLD" "$C_OFF" >&2
    return 1
  fi
  printf '%s%sHEALTHY%s\n' "$C_OK" "$C_BOLD" "$C_OFF" >&2
  return 0
}

cmd_print_env() {
  [[ -f "$ENV_PATH" ]] || { printf 'no env file at %s\n' "$ENV_PATH" >&2; exit 1; }
  local key
  for key in APP_ENV PUBLIC_BASE_URL CODEX_SYNC_BASE_URL DATA_ROOT CADDY_DOMAIN \
             CADDY_TLS_FRAGMENT TRUST_X_FORWARDED \
             TRUSTED_PROXY_CIDRS DB_DATABASE DB_USERNAME INSTALLATION_ID; do
    printf '%-24s %s\n' "$key" "$(env_get "$key" || printf '(unset)')"
  done
  for key in DB_PASSWORD DB_ROOT_PASSWORD AUTH_ENCRYPTION_KEY AUTH_RUNNER_SHARED_SECRET AUTH_LOGIN_SHARED_SECRET; do
    printf '%-24s %s\n' "$key" "$(mask "$(env_get "$key" || true)")"
  done
}

# ─── driver ──────────────────────────────────────────────────────────────────

should_run() {
  local step="$1"
  [[ -n "$ONLY_STEP" ]] && { [[ "$step" == "$ONLY_STEP" ]]; return; }
  if [[ -n "$FROM_STEP" ]]; then
    local seen=0 candidate
    for candidate in "${ALL_STEPS[@]}"; do
      [[ "$candidate" == "$FROM_STEP" ]] && seen=1
      [[ "$candidate" == "$step" ]] && { (( seen )); return; }
    done
    return 1
  fi
  return 0
}

step_title() {
  case "$1" in
    prereqs)  printf 'Prerequisites' ;;
    secrets)  printf 'Configuration and secrets' ;;
    dataroot) printf 'Data root' ;;
    urls)     printf 'Public URL' ;;
    tls)      printf 'TLS' ;;
    wrappers) printf 'Wrapper fleet' ;;
    datatier) printf 'Database and auth runner' ;;
    schema)   printf 'Schema' ;;
    apptier)  printf 'API' ;;
    signer)   printf 'Signing key' ;;
    owner)    printf 'First owner' ;;
    verify)   printf 'Verification' ;;
  esac
}

cmd_install() {
  banner
  local total="${#ALL_STEPS[@]}" index=0 step

  # Queued before any step runs so the first require_inputs names it alongside
  # every other missing value, instead of failing on it three steps later.
  if (( NON_INTERACTIVE )) && [[ -z "$ARG_TLS" ]] && should_run tls; then
    MISSING_INPUTS+=("TLS mode (--tls acme|file|selfsigned|none)")
  fi

  # Steps 1-5 write configuration and re-derive their own state cheaply, so they
  # always run: they are how a re-run picks up a changed URL or TLS choice.
  # Later steps do expensive or destructive work and honour the state file.
  for step in "${ALL_STEPS[@]}"; do
    # `index=$((…))`, never `((index++))`: post-increment evaluates to the old
    # value, so the first one returns 0 and `set -e` kills the run.
    index=$((index + 1))
    CURRENT_STEP="$step"
    should_run "$step" || continue

    if step_is_done "$step" && ! forced "$step" && [[ -z "$ONLY_STEP" && -z "$FROM_STEP" ]]; then
      case "$step" in
        wrappers|schema|signer|owner)
          step_header "$index" "$total" "$(step_title "$step")"
          step_skipped "already done (--force $step to repeat)"
          continue
          ;;
      esac
    fi

    step_header "$index" "$total" "$(step_title "$step")"
    "step_${step}"
  done

  if [[ -n "$OWNER_CUTOVER_DIR" && "$ONLY_STEP" == signer ]]; then
    owner_cutover_resume_previous
  elif [[ -n "$OWNER_CUTOVER_DIR" && "$ONLY_STEP" == schema ]]; then
    warn "schema changed with the API stopped; complete signer/apptier before admitting work (bundle: $OWNER_CUTOVER_DIR)"
  fi

  if (( DRY_RUN )); then
    ui ""
    ui "  dry run: nothing was changed"
    return 0
  fi

  ui ""
  hr
  ui "  Next, open ${C_BOLD}$(env_get PUBLIC_BASE_URL || printf 'your base URL')/admin/setup${C_OFF}"
  ui "  The setup wizard continues after the owner step: engines, credentials,"
  ui "  fleet defaults, first host."
  hr
}

# Global API kill switch recovery. With API traffic off, every route except
# /admin/api/state answers 503, console sign-in included, so an operator whose
# session is gone cannot turn it back on from the console. Proof of authority is
# control of this server (Docker and the env file), as for reset-owner-password,
# and there is no HTTP route. `status` reads while the API runs. `on`/`off`
# write with the API stopped: the API caches the flag in its owner state, so a
# write behind its back would not take effect (see api/src/ops/api-traffic.ts).
api_traffic_json() {
  (( JSON_MODE )) || return 0
  printf '{"step":"%s","ok":true,"detail":"%s","api_traffic":"%s","changed":%s}\n' \
    "$CURRENT_STEP" "$(json_escape "$1")" "$2" "$3"
}

api_traffic_label() { [[ "$1" == on ]] && printf 'On' || printf 'Off'; }

cmd_api_traffic() {
  banner
  CURRENT_STEP="api-traffic"
  local action="$ARG_TRAFFIC_ACTION" output current label
  [[ -f "$ENV_PATH" ]] || fatal "no env file at $ENV_PATH; run this on the server of an installed instance"
  detect_compose || fatal "Docker Compose v2 is required"
  if (( DRY_RUN )) && [[ "$action" != status ]]; then
    ui "  dry run: would read the current state and, if it differs, stop the API, turn API traffic $(api_traffic_label "$action"), record it in the audit log like the console switch, and start the API again"
    return 0
  fi

  instance_compose_init
  # --no-deps: the tool needs only MySQL. `status` must not start services, and
  # an unhealthy auth-runner must not block the way back.
  if ! output="$(compose run --rm -T --no-deps api node api-traffic.js status 2>&1)"; then
    fatal "could not read the API traffic state: $(printf '%s\n' "$output" | tail -n 1)"
  fi
  current="$(printf '%s\n' "$output" | sed -n 's/.*"api_traffic"[[:space:]]*:[[:space:]]*"\(on\|off\)".*/\1/p' | tail -n 1)"
  [[ -n "$current" ]] || fatal "could not read the API traffic state: $(printf '%s\n' "$output" | tail -n 1)"
  label="API traffic: $(api_traffic_label "$current")"

  if [[ "$action" == status ]]; then
    (( JSON_MODE )) || printf '%s\n' "$label"
    api_traffic_json "$label" "$current" false
    return 0
  fi
  if [[ "$current" == "$action" ]]; then
    good "$label already; nothing changed"
    api_traffic_json "$label" "$current" false
    return 0
  fi

  owner_cutover_prepare || fatal "writer quiescence failed; inspect previous-container recovery status"
  owner_cutover_phase changing
  trap owner_cutover_resume_previous EXIT
  info "turning API traffic $(api_traffic_label "$action") with the API stopped"
  if ! output="$(compose run --rm -T --no-deps api node api-traffic.js "$action" 2>&1)"; then
    fatal "could not turn API traffic $(api_traffic_label "$action"): $(printf '%s\n' "$output" | tail -n 1)"
  fi
  trap - EXIT
  owner_cutover_resume_previous
  label="API traffic: $(api_traffic_label "$action")"
  info "waiting for the API"
  if [[ "$action" == on ]]; then
    fetch_url "$API_LOCAL/readyz" 60 any >/dev/null || warn "the API is not answering yet; \`docker compose logs api\`"
    good "$label: hosts, gateways, MCP and the console are answered again"
  else
    # Off answers every route with 503, /readyz included: any HTTP answer means it is up.
    local i code=000
    for ((i = 1; i <= 60; i++)); do
      code="$(curl -s -o /dev/null --max-time 8 -w '%{http_code}' "$API_LOCAL/healthz" 2>/dev/null || true)"
      [[ "$code" != 000 && -n "$code" ]] && break
      sleep 2
    done
    [[ "$code" != 000 && -n "$code" ]] || warn "the API is not answering yet; \`docker compose logs api\`"
    good "$label: every route except /admin/api/state answers 503, sign-in included; \`bin/install.sh api-traffic on\` turns it back on"
  fi
  api_traffic_json "$label" "$action" true
}

# ── the fleet's browser (docs/browser.md) ─────────────────────────────────────
# One optional container beside the API. Its profile in COMPOSE_PROFILES is what
# keeps it across start, update and deploy; its token is what lets the API use
# its host API. The console switch `browser_enabled` stays a separate decision:
# installed is not the same as offered to every agent.
browser_json() {
  (( JSON_MODE )) || return 0
  printf '{"step":"browser","ok":true,"detail":"%s","browser":"%s"}\n' "$(json_escape "$1")" "$2"
}

# stopped | starting | healthy | unhealthy | absent
browser_state() {
  local id state
  id="$(compose --profile browser ps -a -q browser 2>/dev/null | head -n 1)"
  [[ -n "$id" ]] || { printf 'absent'; return 0; }
  state="$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id" 2>/dev/null || true)"
  case "$state" in
    "running healthy") printf 'healthy' ;;
    "running starting") printf 'starting' ;;
    running*) printf 'unhealthy' ;;
    *) printf 'stopped' ;;
  esac
}

browser_profile() {
  local want="$1" profile csv=""
  local -a configured=()
  # A setup from before COMPOSE_PROFILES was recorded: writing it now would end
  # the search for its running Caddy, so record that one first.
  if ! env_get COMPOSE_PROFILES >/dev/null; then
    instance_adopt_caddy || fatal "could not read the running services"
    for profile in "${INSTANCE_PROFILES[@]}"; do
      [[ ",$csv," == *",$profile,"* ]] || csv+="${csv:+,}$profile"
    done
  fi
  IFS=',' read -r -a configured <<< "$(env_get COMPOSE_PROFILES || printf '%s' "${COMPOSE_PROFILES:-}")"
  for profile in "${configured[@]}"; do
    [[ -z "$profile" || "$profile" == browser ]] || csv+="${csv:+,}$profile"
  done
  [[ "$want" != on ]] || csv+="${csv:+,}browser"
  env_set COMPOSE_PROFILES "$csv"
}

# Directory, token and modes. Idempotent; the token of a running browser stays.
browser_prepare_store() {
  local root="$1" dir="$1/store/browser"
  mkdir -p "$dir/files" "$root/browser" || fatal "cannot create the browser folders under $root (try sudo)"
  if [[ ! -s "$dir/host-token" ]]; then
    (umask 077; openssl rand -hex 32 > "$dir/host-token.new") || fatal "cannot create the browser token"
    mv -f "$dir/host-token.new" "$dir/host-token"
  fi
  # The API (10001) owns them; the browser (10002) reads through the group.
  chown 10001:10001 "$dir" "$dir/files" "$dir/host-token" 2>/dev/null ||
    [[ "$(stat -c '%u:%g' "$dir/host-token")" == 10001:10001 ]] ||
    fatal "cannot give $dir to the API user; run this command with sudo"
  # files: passable, not listable, so a script cannot read what other agents upload.
  chmod 750 "$dir" && chmod 710 "$dir/files" && chmod 640 "$dir/host-token" || fatal "cannot set the modes of $dir"
}

cmd_browser() {
  banner
  CURRENT_STEP="browser"
  local action="$ARG_BROWSER_ACTION" root state output i
  [[ -f "$ENV_PATH" ]] || fatal "no env file at $ENV_PATH; run this on the server of an installed instance"
  detect_compose || fatal "Docker Compose v2 is required"
  instance_compose_init
  root="$(env_get DATA_ROOT || true)"
  [[ -n "$root" ]] || fatal "DATA_ROOT is not set in $ENV_PATH"
  state="$(browser_state)"

  if [[ "$action" == status ]]; then
    (( JSON_MODE )) || printf 'Browser: %s\n' "$state"
    browser_json "Browser: $state" "$state"
    return 0
  fi

  if [[ "$action" == off ]]; then
    if (( DRY_RUN )); then ui "  dry run: would stop and remove the browser container and keep its profile in $root/browser"; return 0; fi
    browser_profile off
    compose --profile browser rm --stop --force browser >/dev/null 2>&1 || fatal "could not stop the browser; \`docker compose --profile browser ps\`"
    good "browser stopped; its profile with the logins stays in $root/browser"
    browser_json "browser stopped" absent
    return 0
  fi

  if (( DRY_RUN )); then ui "  dry run: would create the token and folders under $root, load the browser image, test its sandbox and start it"; return 0; fi
  info "loading the browser image"
  compose --profile browser pull browser >&2 || fatal "could not load the browser image"
  # Chromium builds its sandbox from user namespaces. Ask the kernel through the
  # very profile the service runs with, before anything is changed for good.
  info "testing the browser sandbox"
  if ! output="$(compose --profile browser run --rm -T --no-deps --user 10002:10001 --entrypoint /usr/bin/unshare browser --user --map-root-user --pid --fork true 2>&1)"; then
    warn "$(printf '%s\n' "$output" | tail -n 1)"
    if [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" == 1 ]]; then
      warn "this system forbids unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=1, the default since Ubuntu 24.04)"
    fi
    fatal "Chromium's sandbox does not work here, so the browser was not started. Allow user namespaces for containers, or run the browser on a machine of its own (docs/browser.md)"
  fi
  browser_prepare_store "$root"
  browser_profile on
  info "starting the browser"
  compose --profile browser up -d --no-deps browser >&2 || fatal "could not start the browser; \`docker compose --profile browser logs browser\`"
  for ((i = 1; i <= 45; i++)); do
    state="$(browser_state)"
    [[ "$state" == healthy ]] && break
    sleep 2
  done
  [[ "$state" == healthy ]] || fatal "the browser did not become ready ($state); \`docker compose --profile browser logs browser\`"
  good "browser is running; switch it on for your agents in the console under Browser"
  browser_json "browser is running" healthy
}

# Owner password reset without email (D-1). Proof of ownership is control of
# this server: Docker and the env file. The tool runs in the API image with the
# API stopped, because the API owns the accounts in memory, and it is never
# reachable over HTTP. Whatever happens, the writers that were running come back.
cmd_reset_owner_password() {
  banner
  CURRENT_STEP="reset-owner-password"
  [[ -f "$ENV_PATH" ]] || fatal "no env file at $ENV_PATH; run this on the server of an installed instance"
  detect_compose || fatal "Docker Compose v2 is required"
  if (( DRY_RUN )); then
    ui "  dry run: would stop the API, set a new password for owner ${ARG_ADMIN_USER:-(the only owner)}, remove that owner's passkeys, sessions and open reset links, and start the API again"
    return 0
  fi

  local password output username
  if [[ -n "$ARG_ADMIN_PASS_FILE" ]]; then
    password="$(< "$ARG_ADMIN_PASS_FILE")"
    password="${password%$'\n'}"
  else
    ask_secret password "New owner password (min 12 characters)"
  fi
  require_inputs
  (( ${#password} >= 12 )) || fatal "the API requires an admin password of at least 12 characters"

  instance_compose_init
  # The tool needs only MySQL, started before anything stops. --no-deps: an
  # unhealthy auth-runner must not block the way back into the console.
  compose up -d --no-build --wait --wait-timeout 180 mysql >/dev/null || fatal "MySQL did not start; \`docker compose logs mysql\`"
  owner_cutover_prepare || fatal "writer quiescence failed; inspect previous-container recovery status"
  owner_cutover_phase changing
  trap owner_cutover_resume_previous EXIT
  local -a args=()
  [[ -n "$ARG_ADMIN_USER" ]] && args+=(--user "$ARG_ADMIN_USER")
  info "setting the new password with the API stopped"
  # The password goes in on stdin: argv is readable from the process list.
  if ! output="$(printf '%s\n' "$password" | compose run --rm -T --no-deps api node reset-owner-password.js "${args[@]}" 2>&1)"; then
    password=""
    fatal "password reset failed: $(printf '%s\n' "$output" | tail -n 1)"
  fi
  password=""
  trap - EXIT
  owner_cutover_resume_previous
  username="$(printf '%s\n' "$output" | sed -n 's/.*"username":"\([^"]*\)".*/\1/p' | tail -n 1)"
  info "waiting for the API"
  fetch_url "$API_LOCAL/readyz" 60 any >/dev/null || warn "the API is not answering yet; \`docker compose logs api\`"
  good "owner '${username:-?}' can sign in with the new password; their passkeys and sessions were removed"
  emit_json "$CURRENT_STEP" "true" "password reset for owner ${username:-?}"
}

main() {
  parse_args "$@"

  ENV_PATH="${ENV_FILE:-$ROOT_DIR/.env}"
  [[ "$ENV_PATH" != /* ]] && ENV_PATH="$ROOT_DIR/${ENV_PATH#./}"

  if detect_compose; then instance_adopt_caddy 2>/dev/null || true; fi
  case ",$(env_get COMPOSE_PROFILES || printf '%s' "${COMPOSE_PROFILES:-}")," in
    *,caddy,*) USE_CADDY=1 ;;
  esac
  [[ " ${INSTANCE_PROFILES[*]} " != *" caddy "* ]] || USE_CADDY=1
  # `--only`/`--from` can skip step_dataroot entirely, so seed the resolved root
  # from the env file and fall back to the flag. Leaving it empty makes every
  # path below it resolve against `/`.
  DATA_ROOT_RESOLVED="$(env_get DATA_ROOT 2>/dev/null || true)"
  if [[ -z "$DATA_ROOT_RESOLVED" && -n "$ARG_DATA_ROOT" ]]; then
    DATA_ROOT_RESOLVED="$ARG_DATA_ROOT"
    [[ "$DATA_ROOT_RESOLVED" != /* ]] && DATA_ROOT_RESOLVED="$ROOT_DIR/${DATA_ROOT_RESOLVED#./}"
  fi

  case "$SUBCOMMAND" in
    install)   cmd_install ;;
    doctor)    cmd_doctor ;;
    verify)    banner; run_checks ;;
    print-env) cmd_print_env ;;
    reset-owner-password) cmd_reset_owner_password ;;
    api-traffic) cmd_api_traffic ;;
    browser) cmd_browser ;;
  esac
}

main "$@"
