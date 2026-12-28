#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/.." && pwd)"
INSTANCE_ROOT="$repo_root"
# shellcheck source=bin/lib/instance-compose.sh
source "$repo_root/bin/lib/instance-compose.sh"
source "$repo_root/bin/lib/owner-cutover.sh"
source "$repo_root/bin/lib/advisor-deploy.sh"
# shellcheck source=bin/lib/stable.sh
source "$repo_root/bin/lib/stable.sh"
# shellcheck source=bin/lib/wrapper-check.sh
source "$repo_root/bin/lib/wrapper-check.sh"
declare -a INSTANCE_PROFILES=()
instance_env_path

original_args=("$@")
cleanup=1
builder_prune=1
pull_rebase=0
skip_git=0
no_wait=0
skip_wrappers=0
allow_untested_commit=0
require_tested=0
stable_url=""
wrappers_published=0
staged_wrapper_dir=""
staged_wrapper_root=""
wrapper_version=""
profiles=()
services=()

usage() {
  cat <<'EOF'
Usage: scripts/deploy.sh [options]

Build, restart, and verify the Iris Docker stack.

Options:
  --no-backup          Accepted for compatibility; deploys never create backups.
  --no-cleanup         Skip Docker image/builder pruning after deploy.
  --no-builder-prune   Prune only this installation's replaced images, not the
                       Docker host's build cache (bin/orchestrator update).
  --pull-rebase        Run git pull --rebase before deploying.
  --skip-git           Skip clean-worktree and git pull checks.
  --profile NAME       Enable a docker compose profile, e.g. caddy.
  --caddy              Shortcut for --profile caddy.
  --service NAME       Deploy only the named compose service. Repeatable.
  --no-wait            Do not pass docker compose up --wait.
  --skip-wrappers      Do not build/publish the cxx wrapper matrix.
  --require-tested-commit
                       Deploy only a commit that GitHub's branch stable
                       contains, i.e. one CI has passed (bin/orchestrator
                       update passes this).
  --stable-url URL     Read the branch stable from URL instead of GitHub.
  --allow-untested-commit
                       Skip the worktree check and --require-tested-commit.
  -h, --help           Show this help.

Committed code, at once:
  The deploy builds the commit this checkout holds as soon as it is pulled; it
  does not wait for CI, which checks the same commit on GitHub after the push
  (operator decision 2026-12-18). It refuses uncommitted changes and untracked
  files, which git does not hold and an image build would copy, also with
  --skip-git. --require-tested-commit adds the CI check: CI moves the branch
  stable to a commit once every check passed, and the deploy then refuses a
  commit stable does not contain and a stable it cannot read.

Wrappers:
  When the api is deployed, the cxx wrapper matrix is built in the
  wrappers/Dockerfile.build toolchain container and published whenever
  VERSION in wrappers/Makefile is not yet the served version. The binaries
  embed the active signing key from the database; the api is then recreated so
  hosts are offered the new version. Bump VERSION to ship wrapper changes.

Backups and rollback:
  None. Bareos backs up the host and git is the rollback: deploy an earlier
  commit. The deploy creates no database dumps, storage archives, credential
  copies or rollback image tags, and removes its cutover metadata on success.
  Once migration 0197 has run, a release below 0.9.250 needs the database
  restored from before the upgrade.
EOF
}

log() {
  printf '[deploy] %s\n' "$*"
}

# Migration 0197 drops tables and columns that releases up to 0.9.249 read when
# they start, so a database migrated past it cannot run them again. Reads
# `migrate.js --list --json` on stdin and says so once when 0197 is still
# pending on a database that has a ledger (not on a fresh install).
rollback_floor_notice() {
  if python3 -c '
import json, sys
try:
    states = json.load(sys.stdin)["states"]
except Exception:
    sys.exit(1)
ledger = any(s.get("status") != "pending" for s in states)
crosses = any(s.get("version") == "0197" and s.get("status") == "pending" for s in states)
sys.exit(0 if ledger and crosses else 1)
'; then
    log "this upgrade cannot be rolled back below 0.9.250 without restoring the database from before it (migration 0197 drops schema older releases read)"
  fi
}

fail() {
  printf '[deploy] ERROR: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --backup)
      fail "--backup was removed: Bareos backs up this host and git is the rollback"
      ;;
    --no-backup)
      ;;
    --no-cleanup)
      cleanup=0
      ;;
    --no-builder-prune)
      builder_prune=0
      ;;
    --pull-rebase)
      pull_rebase=1
      ;;
    --skip-git)
      skip_git=1
      ;;
    --profile)
      [[ $# -ge 2 ]] || fail "--profile requires a value"
      profiles+=("$2")
      shift
      ;;
    --caddy)
      profiles+=("caddy")
      ;;
    --service)
      [[ $# -ge 2 ]] || fail "--service requires a value"
      services+=("$2")
      shift
      ;;
    --no-wait)
      no_wait=1
      ;;
    --skip-wrappers)
      skip_wrappers=1
      ;;
    --allow-untested-commit)
      allow_untested_commit=1
      ;;
    --require-tested-commit)
      require_tested=1
      ;;
    --stable-url)
      [[ $# -ge 2 && -n "$2" ]] || fail "--stable-url requires a value"
      stable_url="$2"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1"
      ;;
  esac
  shift
done


cd "${repo_root}"

require_cmd git
require_cmd docker
require_cmd curl

if ! docker compose version >/dev/null 2>&1; then
  fail "docker compose v2 is required"
fi

if [[ "${skip_git}" -eq 0 ]]; then
  git rev-parse --git-dir >/dev/null 2>&1 || fail "not a git checkout: ${repo_root}"

  if ! git diff --quiet --ignore-submodules --; then
    fail "worktree has unstaged changes; commit/stash them or use --skip-git"
  fi
  if ! git diff --cached --quiet --ignore-submodules --; then
    fail "worktree has staged changes; commit/stash them or use --skip-git"
  fi

  before_rev="$(git rev-parse --short HEAD)"
  if [[ "${pull_rebase}" -eq 1 ]]; then
    upstream_ref="$(git rev-parse --abbrev-ref '@{upstream}')"
    log "pulling with rebase from ${upstream_ref}"
    git pull --rebase
  else
    log "checking upstream with fast-forward pull"
    git pull --ff-only
  fi
  after_rev="$(git rev-parse --short HEAD)"
  if [[ "${before_rev}" != "${after_rev}" ]]; then
    log "updated git revision ${before_rev} -> ${after_rev}"
    # bash reads a script while running it, but the pull replaced this file on
    # disk, so everything below would still be the previous revision's logic.
    # Restart as the pulled script; --skip-git keeps it from pulling again.
    if ! git diff --quiet "${before_rev}" "${after_rev}" -- scripts/deploy.sh; then
      log "scripts/deploy.sh changed; re-running the updated script"
      exec bash "${script_dir}/deploy.sh" "${original_args[@]}" --skip-git
    fi
  else
    log "git revision unchanged (${after_rev})"
  fi
else
  log "skipping git checks"
fi

# Runs after the pull and before anything is written, and also for --skip-git:
# bin/orchestrator update passes that flag, and --require-tested-commit.
require_tested_commit() {
  local head stable
  if [[ "${allow_untested_commit}" -eq 1 ]]; then
    log "WARNING: --allow-untested-commit: deploying the worktree as it is, without checking it or CI"
    return 0
  fi
  head="$(git rev-parse HEAD 2>/dev/null)" || fail "not a git checkout; --allow-untested-commit overrides this"
  # Untracked files count too: the image build copies them, and an untracked
  # migration would run against the database. Ignored files stay allowed.
  local changed
  changed="$(git status --porcelain --untracked-files=all --ignore-submodules)" \
    || fail "could not read the worktree state of ${head}; --allow-untested-commit overrides this"
  [[ -z "${changed}" ]] \
    || fail "the worktree has uncommitted changes or untracked files, which git does not hold: $(printf '%s\n' "${changed}" | cut -c4- | head -n 5 | paste -sd ' ' -); --allow-untested-commit overrides this"
  if [[ "${require_tested}" -eq 0 ]]; then
    log "deploying ${head} at once; CI checks it on GitHub after the push"
    return 0
  fi
  stable="$(stable_fetch "$(stable_source "${stable_url}")")" \
    || fail "could not fetch branch stable to check ${head}; --allow-untested-commit overrides this"
  git merge-base --is-ancestor "${head}" "${stable}" \
    || fail "${head} is not in stable (${stable}): CI has not passed for it. Wait for the run on GitHub main; --allow-untested-commit overrides this in an emergency"
  log "CI passed for ${head} (contained in stable)"
}
require_tested_commit

# The auth-login sidecar (console sign-in) and the API authenticate with this.
# Installs older than the sidecar have no value, so generate one into the env
# file, exactly as bin/install.sh does on a fresh install. It must happen before
# instance_compose_init, which snapshots the env file into the compose
# environment, and after the pull/re-exec above. The value is never printed.
ensure_login_secret() {
  local key=AUTH_LOGIN_SHARED_SECRET value tmp
  [[ -f "$ENV_PATH" ]] || return 0
  [[ -z "$(instance_env_get "$key" || true)" ]] || return 0
  require_cmd openssl
  value="$(openssl rand -hex 32)"
  [[ "${#value}" -eq 64 ]] || fail "could not generate ${key}"
  tmp="$(mktemp "${ENV_PATH}.XXXXXX")" || fail "cannot write next to ${ENV_PATH}"
  # The rewrite keeps the file's mode and owner; .env stays readable exactly
  # as before (0600 only if the original cannot be read back).
  chmod --reference="$ENV_PATH" "$tmp" 2>/dev/null || chmod 600 "$tmp"
  chown --reference="$ENV_PATH" "$tmp" 2>/dev/null || true
  awk -v k="$key" -v v="$value" '
    BEGIN { done=0; re="^[ \t]*#?[ \t]*" k "=" }
    $0 ~ re { if (!done) { print k "=" v; done=1; next } }
    { print }
    END { if (!done) print k "=" v }
  ' "$ENV_PATH" > "$tmp" || { rm -f -- "$tmp"; fail "could not add ${key} to ${ENV_PATH}"; }
  mv -- "$tmp" "$ENV_PATH"
  log "generated ${key} in ${ENV_PATH}"
}
ensure_login_secret

# Capture build provenance from the sources we actually build, after the pull.
INSTANCE_PROFILES=("${profiles[@]}")
instance_adopt_caddy || fail "could not discover existing Caddy containers"
instance_compose_init
compose=("${INSTANCE_COMPOSE[@]}")

deploy_started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"


deploys_api=1
if [[ "${#services[@]}" -gt 0 ]]; then
  deploys_api=0
  for service in "${services[@]}"; do
    [[ "${service}" == "api" ]] && deploys_api=1
  done
fi

# Preserve an already running advisor across normal API deployments, including
# installations where its profile was selected only on the original CLI call.
advisor_was_running=0
if [[ "$deploys_api" -eq 1 || " ${services[*]} " == *" advisor "* ]]; then
  existing_advisor="$("${compose[@]}" --profile '*' ps --status running -q advisor)"
  [[ -z "$existing_advisor" ]] || advisor_was_running=1
fi

# --- cxx wrapper matrix -------------------------------------------------------
# The api serves wrapper binaries from DATA_ROOT/store/wrapper/v2/bin and
# projects the served version into `versions` at boot. Publishing here, before
# the api is (re)started, is what makes a VERSION bump reach the fleet with no
# separate release step. bin/install.sh's wrappers step is not reusable for
# this: it is written for a first install and refuses a bump once the private
# key has been imported into the database.

wrapper_platforms=(linux-amd64 linux-arm64 darwin-amd64 darwin-arm64 freebsd-amd64)

read_wrapper_version() {
  awk '/^VERSION[[:space:]]*\?=/ { sub(/^VERSION[[:space:]]*\?=[[:space:]]*/, ""); sub(/^v/, ""); print; exit }' \
    "${repo_root}/wrappers/Makefile"
}

# The host path compose actually mounts at /app/storage, so .env and the
# compose default are honoured exactly as the running api sees them.
wrapper_publish_root() {
  "${compose[@]}" config --format json | python3 -c '
import json, sys
cfg = json.load(sys.stdin)
for vol in cfg.get("services", {}).get("api", {}).get("volumes", []):
    if isinstance(vol, dict) and vol.get("target") == "/app/storage" and vol.get("source"):
        print(vol["source"].rstrip("/") + "/wrapper/v2/bin")
        break
'
}

manifest_current() {
  python3 -c '
import json, sys
try:
    print(json.load(open(sys.argv[1])).get("current", ""))
except Exception:
    print("")
' "$1"
}

# Prints: current | installed (built, not current) | missing
wrapper_publish_state() {
  local root="$1" version="$2" plat all_current=1 all_built=1
  for plat in "${wrapper_platforms[@]}"; do
    [[ -x "${root}/cxx/${plat}/v${version}/cxx" ]] || all_built=0
    [[ "$(manifest_current "${root}/cxx/${plat}/manifest.json")" == "${version}" ]] || all_current=0
  done
  if (( all_built && all_current )); then
    echo current
  elif (( all_built )); then
    echo installed
  else
    echo missing
  fi
}

# The binaries must embed the key the server signs configs with. That key is
# the single active row in wrapper_signing_keys; a key file on disk, if one
# exists, must agree with it.
wrapper_signing_pem() {
  local out
  # shellcheck disable=SC2016 # Expand MYSQL_* inside the mysql container.
  out="$("${compose[@]}" exec -T mysql sh -lc \
    'MYSQL_PWD="$MYSQL_PASSWORD" mysql -N -B -u"$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT REPLACE(public_key, CHAR(10), \"|\") FROM wrapper_signing_keys WHERE active = 1"' \
    2>/dev/null)" || fail "could not read wrapper_signing_keys (is mysql up?)"
  local count
  count="$(printf '%s\n' "${out}" | grep -c 'BEGIN PUBLIC KEY' || true)"
  if [[ "${count}" -eq 0 ]]; then
    fail "no active wrapper signing key in the database; run bin/install.sh --only signer"
  fi
  if [[ "${count}" -gt 1 ]]; then
    fail "${count} active wrapper signing keys (rotation in progress); publish wrappers per docs/wrapper-v2-architecture.md or rerun with --skip-wrappers"
  fi
  printf '%s\n' "${out}" | tr '|' '\n' | sed '/^[[:space:]]*$/d'
}

pem_body() {
  grep -v -- '-----' | tr -d '[:space:]'
}

# Warn when wrapper sources moved on but VERSION did not: hosts keep the old
# binary until someone bumps it, which is easy to miss.
warn_unbumped_wrapper() {
  local root="$1" version="$2" arch binary commit
  case "$(uname -m)" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) return 0 ;;
  esac
  binary="${root}/cxx/linux-${arch}/v${version}/cxx"
  [[ "$(uname -s)" == "Linux" && -x "${binary}" ]] || return 0
  commit="$("${binary}" --version 2>/dev/null | sed -n 's/.*(commit \([0-9a-f]\{7,40\}\),.*/\1/p' | head -n1)"
  [[ -n "${commit}" ]] || return 0
  git -C "${repo_root}" cat-file -e "${commit}^{commit}" 2>/dev/null || return 0
  if ! git -C "${repo_root}" diff --quiet "${commit}" HEAD -- wrappers/cxx wrappers/Makefile; then
    log "WARNING: wrapper sources changed since ${commit}, but VERSION ${version} is already published."
    log "WARNING: hosts keep the old binary; bump VERSION in wrappers/Makefile to ship the changes."
  fi
}

publish_wrappers() {
  local version="$1" root="$2" state stage pem key_file key_b64 img commit plat body
  state="$(wrapper_publish_state "${root}" "${version}")"
  case "${state}" in
    current)
      log "wrappers current (cxx ${version})"
      warn_unbumped_wrapper "${root}" "${version}"
      return 0
      ;;
    installed)
      log "WARNING: cxx ${version} is published but not current in every manifest (manual rollback?); leaving wrappers untouched"
      return 0
      ;;
  esac

  require_cmd python3
  log "building cxx ${version} wrapper matrix"
  pem="$(wrapper_signing_pem)"
  body="$(printf '%s\n' "${pem}" | pem_body)"
  [[ -n "${body}" ]] || fail "active wrapper signing key is empty"
  key_file="${root%/bin}/keys/installation-signing.ed25519.pub"
  if [[ -f "${key_file}" && "$(pem_body < "${key_file}")" != "${body}" ]]; then
    fail "${key_file} does not match the active signing key in the database"
  fi

  stage="$(mktemp -d)"
  trap '[[ -z "${staged_wrapper_dir:-}" ]] || rm -rf -- "$staged_wrapper_dir"' EXIT
  staged_wrapper_dir="$stage"
  mkdir -p "${stage}/keys" "${stage}/out"
  ( umask 077; printf '%s\n' "${pem}" > "${stage}/keys/signing.pub" )
  chmod 0755 "${stage}" "${stage}/out"
  chmod 0644 "${stage}/keys/signing.pub"

  img="codex-orchestrator/wrapper-build:${version}"
  # --pull: the image pins GOTOOLCHAIN=local, so a stale cached Go builder
  # older than wrappers/cxx/go.mod fails instead of downloading a toolchain.
  docker build --pull -q -f "${repo_root}/wrappers/Dockerfile.build" -t "${img}" "${repo_root}/wrappers" >/dev/null \
    || fail "could not build the wrapper toolchain image"
  commit="$(git -C "${repo_root}" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  docker run --rm \
    --user "$(id -u):$(id -g)" \
    -e HOME=/tmp \
    -e GOTELEMETRY=off \
    -v "${repo_root}:/src" \
    -v "${stage}/out:/stage" \
    -v "${stage}/keys:/keys:ro" \
    -w /src/wrappers \
    "${img}" \
    make release VERSION="${version}" COMMIT="${commit}" OUTROOT=/stage PUBLIC_KEY_FILE=/keys/signing.pub \
    || fail "wrapper build failed"

  # An unreadable PUBLIC_KEY_FILE makes the Makefile fall back to the tracked
  # development key without an error, and that key is compiled into every
  # binary anyway. So look for the base64 value the build injects via ldflags:
  # only a build that actually read this key carries it.
  key_b64="$(base64 -w0 "${stage}/keys/signing.pub" 2>/dev/null || base64 "${stage}/keys/signing.pub" | tr -d '\n')"
  for plat in "${wrapper_platforms[@]}"; do
    grep -aFq "${key_b64}" "${stage}/out/cxx/${plat}/v${version}/cxx" \
      || fail "staged ${plat} binary does not embed the active signing key; refusing to publish"
  done

  wrapper_native_check "${stage}/out" "${version}" \
    || fail "the new cxx ${version} does not start on this machine; nothing was published and the running API was not stopped"

  staged_wrapper_root="$root"
  log "verifying cxx ${version} and served rollback history before API quiescence"
  python3 "${repo_root}/wrappers/scripts/publish-release.py" "$stage/out" "$root" "$version" \
    --prepare "$stage/verified-history.json" || fail "wrapper preflight verification failed; running API was not stopped"
  log "staged cxx ${version}; publication waits for quiescent cutover"
}

activate_wrappers() {
  [[ -n "$staged_wrapper_dir" ]] || return 0
  local active_pem
  active_pem="$(wrapper_signing_pem)"
  [[ "$(printf '%s\n' "$active_pem" | pem_body)" == "$(pem_body < "$staged_wrapper_dir/keys/signing.pub")" ]] || fail "active signing key changed during the build; rebuild before publishing"
  mkdir -p "$staged_wrapper_root"
  python3 "${repo_root}/wrappers/scripts/publish-release.py" "$staged_wrapper_dir/out" "$staged_wrapper_root" "$wrapper_version" \
    --prepared "$staged_wrapper_dir/verified-history.json" || fail "wrapper publication failed; inspect the cutover recovery instructions before starting an owner"
  chmod -R a+rX "$staged_wrapper_root"
  rm -rf -- "$staged_wrapper_dir"
  staged_wrapper_dir=""
  wrappers_published=1
  log "published cxx ${wrapper_version} to ${staged_wrapper_root}"
}

if [[ "${skip_wrappers}" -eq 1 ]]; then
  log "skipping wrappers (--skip-wrappers)"
elif [[ "${deploys_api}" -eq 0 ]]; then
  log "skipping wrappers (api not in --service list)"
else
  wrapper_version="$(read_wrapper_version)"
  [[ -n "${wrapper_version}" ]] || fail "could not read VERSION from wrappers/Makefile"
  wrapper_root="$(wrapper_publish_root)"
  [[ -n "${wrapper_root}" ]] || fail "could not resolve the api /app/storage mount from docker compose config"
  python3 "${repo_root}/wrappers/scripts/publish-pfsense-ports.py" "${wrapper_root%/bin}/ports/pfsense" --if-enabled \
    || fail "pfSense package preflight failed; running API and wrapper manifests were not changed"
  publish_wrappers "${wrapper_version}" "${wrapper_root}"
fi

# Existing stores deliberately stay root-owned. Only private runtime files
# need the API/worker uid, including upgrades that never rerun the installer:
# attachments of agent chat and Iris Chat, the advisor container's bootstrap credential, slop job
# blobs/run directories shared by the API and the slop worker, and the board
# exports (without it every export answers board_export_store_unwritable).
if [[ "${deploys_api}" -eq 1 || " ${services[*]} " == *" media-worker "* || " ${services[*]} " == *" slop-worker "* ]]; then
  chat_publish_root="$(wrapper_publish_root)"
  [[ "${chat_publish_root}" == */wrapper/v2/bin ]] || fail "could not resolve the chat store mount"
  for private_directory in agent-chat chat advisor slop slop/runs board-exports; do
    chat_directory="${chat_publish_root%/wrapper/v2/bin}/${private_directory}"
    mkdir -p "${chat_directory}" || fail "cannot create ${chat_directory}; run deploy with permission to prepare the store"
    if [[ "$(stat -c '%u:%g' "${chat_directory}")" != "10001:10001" ]]; then
      chown 10001:10001 "${chat_directory}" || fail "cannot set ownership of ${chat_directory}; run deploy with permission to chown it"
    fi
    if [[ "$(stat -c '%a' "${chat_directory}")" != "700" ]]; then
      chmod 700 "${chat_directory}" || fail "cannot make ${chat_directory} private"
    fi
  done
fi

build_args=(build)
if [[ "$advisor_was_running" -eq 1 ]]; then
  build_args=(--profile advisor build)
fi
if [[ "${#services[@]}" -gt 0 ]]; then
  build_args+=("${services[@]}")
  if [[ "$advisor_was_running" -eq 1 && " ${services[*]} " != *" advisor "* ]]; then
    build_args+=(advisor)
  fi
fi
log "building compose services"
"${compose[@]}" "${build_args[@]}"

# Migrate with the freshly built image, before any listener opens. The API also
# migrates on boot (RUN_MIGRATIONS_ON_BOOT), but doing it here keeps a slow
# ALTER out of the container's startup budget, which is sized for owner-state
# hydration, not for schema changes.
if [[ "${deploys_api}" -eq 1 ]]; then
  owner_cutover_prepare || fail "quiescent cutover failed; inspect previous-container recovery status"
  owner_cutover_phase changing
  activate_wrappers
  "${compose[@]}" run --rm -T api node migrate.js --list --json 2>/dev/null | rollback_floor_notice || true
  log "applying database migrations under exclusive database ownership"
  "${compose[@]}" run --rm -T api node migrate.js
else
  log "skipping database migrations (api not in --service list)"
fi

up_args=(up -d)
[[ "$deploys_api" -eq 0 ]] || up_args+=(--remove-orphans)
if [[ "${no_wait}" -eq 0 ]]; then
  up_help="$(docker compose up --help)"
  if grep -q -- '--wait-timeout' <<<"${up_help}"; then
    # Bounded: see INSTANCE_API_WAIT_TIMEOUT in bin/lib/instance-compose.sh.
    up_args+=(--wait --wait-timeout "${INSTANCE_API_WAIT_TIMEOUT}")
  elif grep -q -- '--wait' <<<"${up_help}"; then
    up_args+=(--wait)
  fi
fi
# The browser is optional and slow to load a new image: it is started on its own
# afterwards, so it can neither delay nor fail the release of the API.
browser_enabled=0
if [[ "${#services[@]}" -eq 0 ]]; then
  mapfile -t enabled_services < <("${compose[@]}" config --services)
  for service in "${enabled_services[@]}"; do
    [[ "$service" != browser ]] || browser_enabled=1
  done
  if [[ "$browser_enabled" -eq 1 ]]; then
    for service in "${enabled_services[@]}"; do
      [[ "$service" == browser ]] || up_args+=("$service")
    done
  fi
else
  up_args+=("${services[@]}")
fi
[[ -z "$OWNER_CUTOVER_DIR" ]] || owner_cutover_phase replacement-started
log "starting compose services"
"${compose[@]}" "${up_args[@]}"
if [[ "$advisor_was_running" -eq 1 ]]; then
  log "recreating advisor to load the current host CA bundle"
  advisor_deploy_refresh
fi
if [[ "$browser_enabled" -eq 1 ]]; then
  # Unchanged image and settings leave the container, its tabs and tasks alone.
  "${compose[@]}" up -d --no-deps browser \
    || log "WARNING: the browser did not start; the API is live without it. See: docker compose --profile browser logs browser"
fi
if [[ "$deploys_api" -eq 1 && "${#services[@]}" -gt 0 && " ${services[*]} " != *" media-worker "* ]] && grep -q '^media-worker' "$OWNER_CUTOVER_DIR/previous-images.tsv"; then
  "${compose[@]}" up -d --no-deps media-worker
fi



log "compose status"
"${compose[@]}" ps

log "checking database"
# shellcheck disable=SC2016 # Expand MYSQL_* inside the mysql container.
"${compose[@]}" exec -T mysql sh -lc \
  'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u"$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT 1;" >/dev/null'

if [[ "${deploys_api}" -eq 1 ]]; then
  log "verifying schema is fully migrated"
  "${compose[@]}" exec -T api node migrate.js --check
fi

if [[ "${wrappers_published}" -eq 1 ]]; then
  log "verifying the api serves cxx ${wrapper_version}"
  # shellcheck disable=SC2016 # Expand MYSQL_* inside the mysql container.
  served="$("${compose[@]}" exec -T mysql sh -lc \
    'MYSQL_PWD="$MYSQL_PASSWORD" mysql -N -B -u"$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT CONCAT(name, \"=\", version) FROM versions WHERE name IN (\"wrapper_version_codex\", \"wrapper_version_claude\", \"wrapper_version_grok\", \"wrapper_version_kimi\")"' \
    2>/dev/null)"
  for name in wrapper_version_codex wrapper_version_claude wrapper_version_grok wrapper_version_kimi; do
    grep -qx "${name}=${wrapper_version}" <<<"${served}" \
      || fail "api did not project cxx ${wrapper_version} (${name}); check PUBLIC_BASE_URL and that all release platforms are published"
  done
fi

log "checking auth runner"
"${compose[@]}" exec -T auth-runner python -c \
  'import sys, urllib.request; r=urllib.request.urlopen("http://127.0.0.1:8080/health", timeout=8); sys.exit(0 if r.status == 200 else 1)'

log "checking api health endpoint"
if ! curl -fsS --max-time 15 http://127.0.0.1:8488/healthz >/dev/null; then
  log "host port health failed; trying inside api container"
  "${compose[@]}" exec -T api sh -lc \
    'wget -q -O - http://127.0.0.1:8080/healthz >/dev/null'
fi

log "recent critical log scan"
if "${compose[@]}" logs --since "${deploy_started_at}" api auth-runner mysql \
  | grep -Ei 'migration failed|database not reachable|unhandled|fatal|traceback|uncaught' >/tmp/codex-orchestrator-deploy-log-hits.$$; then
  cat /tmp/codex-orchestrator-deploy-log-hits.$$
  rm -f /tmp/codex-orchestrator-deploy-log-hits.$$
  fail "critical log pattern found after deploy"
fi
rm -f /tmp/codex-orchestrator-deploy-log-hits.$$

if [[ "${cleanup}" -eq 1 ]]; then
  # The deploy is verified by now: a failed prune is reported, never fatal.
  log "pruning this installation's replaced images"
  # Other projects on the same Docker host keep their untagged images.
  project="$("${compose[@]}" config 2>/dev/null | sed -n 's/^name: //p')" || project=""
  if [[ -z "${project}" ]]; then
    log "WARNING: could not read the Compose project name; replaced images were not pruned"
  elif ! docker image prune -f --filter "label=com.docker.compose.project=${project}" >/dev/null; then
    log "WARNING: pruning replaced images failed; \`docker image prune --filter label=com.docker.compose.project=${project}\` retries it"
  fi
  # The build cache belongs to every project on the Docker host.
  # bin/orchestrator update passes --no-builder-prune and leaves it to Docker.
  if [[ "${builder_prune}" -eq 1 ]]; then
    log "pruning build cache older than 24 hours"
    docker builder prune -f --filter until=24h >/dev/null || log "WARNING: pruning the build cache failed"
  fi
fi

# A verified deploy needs no recovery metadata; keep it only on failure.
[[ -z "$OWNER_CUTOVER_DIR" ]] || rm -rf -- "$OWNER_CUTOVER_DIR"
log "deploy complete"
