#!/usr/bin/env bash
# The nightly install check (.github/workflows/nightly.yml), one phase per call:
#
#   server  bin/install.sh on this checkout as an operator runs it, then doctor
#   host    register a host through the admin API, run its installer, check cxx
#   update  replace that host's cxx with the previous release built for this
#           installation, then let it update itself to this build
#
# It needs a disposable machine with Docker, passwordless sudo and Go: it
# writes .env into the checkout, the installation's data under $RUNNER_TEMP,
# and cxx, its cron line and its state into the invoking user's home. Every
# credential it uses is generated here and dies with the machine.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="${RUNNER_TEMP:?RUNNER_TEMP is unset; this script is meant for a disposable CI machine}/nightly"
DATA_ROOT="$WORK/data"
API="http://127.0.0.1:8488"
OWNER_USER=nightly
OWNER_PASS_FILE="$WORK/owner-password"
COOKIES="$WORK/admin.cookies"
BIN_DIR="$HOME/.local/bin"
export PATH="$BIN_DIR:$PATH"

VERSION="$(sed -n 's/^VERSION ?= //p' "$ROOT/wrappers/Makefile")"
[[ -n "$VERSION" ]] || { echo "no VERSION in wrappers/Makefile" >&2; exit 1; }

log() { printf '\n== %s\n' "$*"; }
fail() { printf '::error::%s\n' "$*"; exit 1; }

install_server() {
  local -a args=(--json --non-interactive --url "$API" --tls none --data-root "$DATA_ROOT"
    --admin-name "Nightly Owner" --admin-user "$OWNER_USER" --admin-email nightly@example.invalid
    --admin-pass-file "$OWNER_PASS_FILE")
  "$ROOT/bin/install.sh" "${args[@]}" 2>"$WORK/install.err" | tee "$WORK/install.json"
  local rc="${PIPESTATUS[0]}"
  cat "$WORK/install.err" >&2
  return "$rc"
}

phase_server() {
  mkdir -p "$WORK"
  (umask 077; openssl rand -base64 24 | tr -d '\n' >"$OWNER_PASS_FILE")
  echo "::add-mask::$(cat "$OWNER_PASS_FILE")"

  log "install"
  if ! install_server; then
    # A non-root install stops once, at `dataroot`, and names the one command
    # only root can run (docs/INSTALL.md). Run exactly that, then repeat.
    grep -q '"step":"dataroot","ok":false' "$WORK/install.json" || fail "bin/install.sh failed"
    local line
    line="$(grep -o 'sudo chown -R 10001:10001 .*' "$WORK/install.err" | tail -n 1)"
    [[ -n "$line" ]] || fail "dataroot failed without naming its chown command"
    local -a paths
    read -r -a paths <<<"${line#sudo chown -R 10001:10001 }"
    for path in "${paths[@]}"; do
      [[ "$path" == "$DATA_ROOT"/* ]] || fail "dataroot asked to chown $path, outside $DATA_ROOT"
    done
    log "sudo chown -R 10001:10001 ${paths[*]}"
    sudo chown -R 10001:10001 "${paths[@]}"
    log "install, second run"
    install_server || fail "bin/install.sh failed after the documented chown"
  fi
  grep -q '"step":"verify","ok":true' "$WORK/install.json" || fail "bin/install.sh did not report verify ok"

  log "bin/install.sh doctor"
  "$ROOT/bin/install.sh" doctor || fail "doctor reports a problem on a fresh install"
  log "bin/orchestrator status"
  "$ROOT/bin/orchestrator" status || fail "bin/orchestrator status reports not ready"
}

admin() {
  local method="$1" path="$2"; shift 2
  curl -fsS -b "$COOKIES" -c "$COOKIES" -X "$method" -H 'Content-Type: application/json' "$@" "$API$path"
}

phase_host() {
  log "sign in as the owner"
  # The password goes in on stdin, never in argv.
  jq -n --arg u "$OWNER_USER" --rawfile p "$OWNER_PASS_FILE" '{username: $u, password: $p}' |
    admin POST /admin/auth/login --data-binary @- >/dev/null

  # What the setup wizard's Fleet defaults step stores, even on Skip: without
  # it the managed features of every host report config_missing.
  log "store the Codex fleet defaults"
  admin GET /admin/model-defaults/codex |
    jq '(.data // .) as $d
        | ($d.catalog // [] | map(select(.model == $d.model)) | first) as $entry
        | {model: $d.model,
           reasoning_effort: (if (($entry.persistent_efforts // []) | length) > 0 then $d.reasoning_effort else null end)}' |
    admin POST /admin/model-defaults/codex --data-binary @- >/dev/null

  log "register this machine as a Codex host"
  local fqdn response installer_url
  fqdn="$(hostname -f 2>/dev/null || hostname)"
  response="$(jq -n --arg f "$fqdn" '{fqdn: $f, secure: true, engines: ["codex"], reverse_dns_mode: "disabled"}' |
    admin POST /admin/hosts/register --data-binary @-)"
  echo "::add-mask::$(jq -r '(.host // .data.host).api_key' <<<"$response")"
  installer_url="$(jq -r '(.installer // .data.installer).url' <<<"$response")"
  [[ "$installer_url" == "$API/install/"* ]] || fail "unexpected installer URL in the register response"

  # A host as a server has it: cron for the maintenance line, and a lingering
  # systemd user manager for the background worker unit `cxx cron run` sets up.
  # A CI runner's user has neither until asked.
  log "cron and a systemd user manager for $(id -un)"
  command -v crontab >/dev/null || { sudo apt-get update -q && sudo apt-get install -y -q --no-install-recommends cron; }
  sudo loginctl enable-linger "$(id -un)"
  local bus waited=0
  bus="/run/user/$(id -u)/bus"
  until [[ -S "$bus" ]]; do
    (( waited++ < 30 )) || fail "no systemd user bus at $bus after enabling linger"
    sleep 1
  done

  log "run the host installer (BIN_DIR=$BIN_DIR)"
  mkdir -p "$BIN_DIR"
  curl -fsSL "$installer_url" | env BIN_DIR="$BIN_DIR" sh || fail "the host installer failed"

  log "cxx --version"
  local version
  version="$(cxx --version)"
  echo "$version"
  [[ "$version" == "cxx $VERSION "* ]] || fail "installed cxx is not $VERSION"
  log "cxx doctor"
  cxx doctor --minimal || fail "cxx doctor failed"
  # No provider login exists here, so auth reads as missing: a warning, not a
  # failure. Everything else (API, TLS, config, CLI) has to pass.
  log "cdx doctor"
  cdx --minimal doctor || fail "cdx doctor failed"
  log "cdx status (informational: no provider account is seeded)"
  cdx --minimal status || echo "::notice::cdx status exited $? without a seeded provider account"
}

phase_update() {
  local tag previous key out exe version rc=0
  tag="$(git -C "$ROOT" tag --list 'v*' --sort=-v:refname --merged HEAD | grep -vxF "v$VERSION" | head -n 1 || true)"
  [[ -n "$tag" ]] || fail "no earlier v* release tag is reachable from HEAD"
  previous="${tag#v}"
  key="$DATA_ROOT/store/wrapper/v2/keys/installation-signing.ed25519.pub"
  [[ -r "$key" ]] || fail "this installation's public signing key is not readable at $key"

  log "build cxx $previous ($tag) with this installation's public key"
  git -C "$ROOT" worktree add --detach "$WORK/previous" "$tag"
  out="$WORK/previous-release"
  make -C "$WORK/previous/wrappers" release VERSION="$previous" \
    COMMIT="$(git -C "$ROOT" rev-parse --short "$tag^{commit}")" \
    PLATFORMS=linux/amd64 OUTROOT="$out" PUBLIC_KEY_FILE="$key"

  log "put cxx $previous in place of the installed $VERSION"
  exe="$(readlink -f "$(command -v cxx)")"
  install -m 0755 "$out/cxx/linux-amd64/v$previous/cxx" "$exe"
  version="$(cxx --version)"
  echo "$version"
  [[ "$version" == "cxx $previous "* ]] || fail "the swap did not take: $version"

  # The command the background updater runs (cmd/cxx/communicator_updater.go).
  log "cxx update --minimal"
  cxx update --minimal || rc=$?
  version="$(cxx --version)"
  echo "$version"
  [[ "$version" == "cxx $VERSION "* ]] || fail "cxx $previous did not update itself to $VERSION (update exited $rc)"
  # The update also syncs every engine, which cannot fully succeed without a
  # provider account; the version above is the verdict.
  (( rc == 0 )) || echo "::notice::cxx update exited $rc after installing $VERSION"
  log "cxx doctor after the update"
  cxx doctor --minimal || fail "cxx doctor failed after the update"
}

case "${1:-}" in
  server) phase_server ;;
  host) phase_host ;;
  update) phase_update ;;
  *) echo "usage: $0 server|host|update" >&2; exit 2 ;;
esac
