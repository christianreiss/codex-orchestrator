# Pull every requested signed host config, install the common wrapper once,
# then let the host-wide coordinator bootstrap every enabled engine once.
PARENT_PATH=${PATH:-}
if [ -z "$PARENT_PATH" ]; then
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  export PATH
fi

INSTALL_FAILED=0
SCHEDULE_FAILED=0
MAINTENANCE_FAILED=0
INSTALL_FINISHED=0
FLEET_DISABLED_ENGINES=' '
CODEX_BUNDLE=
CLAUDE_BUNDLE=
GROK_BUNDLE=
KIMI_BUNDLE=
BIN_TMP=
STEP_LOG=
NODE_SHIM_TMP=
NPM_SHIM_TMP=
INSTALL_BIN_TMP=
ALIAS_TMP=
INSTALL_WITH_SUDO=0

#@installer_ui@

# Invoked indirectly by on_exit below.
# shellcheck disable=SC2329
cleanup() {
  for CLEAN_PATH in "$CODEX_BUNDLE" "$CLAUDE_BUNDLE" "$GROK_BUNDLE" "$KIMI_BUNDLE" "$BIN_TMP" "$STEP_LOG" "$NODE_SHIM_TMP" "$NPM_SHIM_TMP" "$UI_STRAY_LOG" "$UI_DIAG_LOG" "$UI_BELOW_LOG" "$UI_PAINT_RUN"; do
    if [ -n "$CLEAN_PATH" ]; then rm -f "$CLEAN_PATH"; fi
  done
  for CLEAN_PATH in "$INSTALL_BIN_TMP" "$ALIAS_TMP"; do
    if [ -z "$CLEAN_PATH" ]; then continue; fi
    if [ "$INSTALL_WITH_SUDO" = "1" ]; then
      sudo -n rm -f "$CLEAN_PATH" >/dev/null 2>&1 || true
    else
      rm -f "$CLEAN_PATH" || true
    fi
  done
}

# Invoked indirectly by the EXIT/INT/TERM traps below.
# shellcheck disable=SC2329
on_exit() {
  INSTALL_EXIT=$?
  trap - EXIT INT TERM
  # A live card settles first: the running step failed, its logs go below.
  ui_abort "$INSTALL_EXIT"
  cleanup
  if [ "$INSTALL_EXIT" != "0" ] && [ "$INSTALL_FINISHED" = "0" ]; then
    ui_divider
    ui_result_fail "INCOMPLETE" "Setup stopped before every requested component was ready"
    ui_retry_hint "This single-use installer was consumed. Fix the cause, then mint and run a fresh installer."
#@notice_on_exit@
  fi
  exit "$INSTALL_EXIT"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}
DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
CODEX_CONFIG_PATH=${CDX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/cdx.json}
CLAUDE_CONFIG_PATH=${CLX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/clx.json}
GROK_CONFIG_PATH=${CGX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/cgx.json}
KIMI_CONFIG_PATH=${CKX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/ckx.json}

CURL_INSECURE_FLAG=
if [ "${CODEX_INSTALL_CURL_INSECURE:-0}" = "1" ]; then
  CURL_INSECURE_FLAG=-k
  printf '%s\n' 'Warning: TLS certificate verification is disabled (CODEX_INSTALL_CURL_INSECURE=1). Set it to 0 and use a trusted certificate to restore verification.' >&2
fi

#@install_space_functions@

#@preflight_functions@
preflight() {
  preflight_checks
  if [ "$PREFLIGHT_FAILED" = "1" ]; then exit 1; fi
}

install_bin() {
  src=$1
  dst=$2
  if [ -d "$dst" ]; then
    echo "Cannot replace binary directory $dst" >&2
    return 1
  fi
  COPY_SIZE=$(wc -c < "$src" | tr -d ' ')
  space_gate "cxx install" "$(dirname "$dst")" "$COPY_SIZE" 128 || return 1
  INSTALL_BIN_TMP="$dst.cxx-install.$$"
  if [ "$INSTALL_WITH_SUDO" = "1" ]; then
    sudo rm -f "$INSTALL_BIN_TMP"
    sudo install -m 755 "$src" "$INSTALL_BIN_TMP"
    sudo mv -f "$INSTALL_BIN_TMP" "$dst"
  else
    rm -f "$INSTALL_BIN_TMP"
    cp "$src" "$INSTALL_BIN_TMP"
    chmod 755 "$INSTALL_BIN_TMP"
    mv -f "$INSTALL_BIN_TMP" "$dst"
  fi
  INSTALL_BIN_TMP=
}

install_alias() {
  ALIAS_NAME=$1
  ALIAS_PATH="$BIN_ROOT/$ALIAS_NAME"
  ALIAS_TMP="$BIN_ROOT/.$ALIAS_NAME.cxx.$$"
  if [ -d "$ALIAS_PATH" ]; then
    echo "Cannot replace wrapper alias directory $ALIAS_PATH" >&2
    return 1
  fi
  if [ "$INSTALL_WITH_SUDO" = "1" ]; then
    sudo rm -f "$ALIAS_TMP"
    sudo ln -s cxx "$ALIAS_TMP"
    sudo mv -f "$ALIAS_TMP" "$ALIAS_PATH"
  else
    rm -f "$ALIAS_TMP"
    ln -s cxx "$ALIAS_TMP"
    mv -f "$ALIAS_TMP" "$ALIAS_PATH"
  fi
  ALIAS_TMP=
}

remove_disabled_alias() {
  ALIAS_NAME=$1
  ALIAS_PATH="$BIN_ROOT/$ALIAS_NAME"
  if [ ! -e "$ALIAS_PATH" ] && [ ! -L "$ALIAS_PATH" ]; then
    return 0
  fi
  if [ -d "$ALIAS_PATH" ] && [ ! -L "$ALIAS_PATH" ]; then
    echo "Disabled wrapper alias is a directory and was left intact: $ALIAS_PATH" >&2
    return 1
  fi
  if [ "$INSTALL_WITH_SUDO" = "1" ]; then
    sudo rm -f "$ALIAS_PATH"
  else
    rm -f "$ALIAS_PATH"
  fi
}

remove_installed_bin() {
  REMOVE_PATH=$1
  if [ "$INSTALL_WITH_SUDO" = "1" ]; then
    sudo -n rm -f "$REMOVE_PATH"
  else
    rm -f "$REMOVE_PATH"
  fi
}

run_privileged() {
  if [ "$(id -u)" = "0" ]; then
    "$@"
    return
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    sudo -n "$@"
    return
  fi
  return 126
}

run_install_context() {
  if [ "$INSTALL_WITH_SUDO" = "1" ]; then
    sudo -n "$@"
  else
    "$@"
  fi
}

package_manager() {
  for PACKAGE_TOOL in apt-get dnf yum apk pacman zypper brew; do
    if command -v "$PACKAGE_TOOL" >/dev/null 2>&1; then
      printf '%s
' "$PACKAGE_TOOL"
      return 0
    fi
  done
  return 1
}

install_os_component() {
  PACKAGE_KIND=$1
  PACKAGE_TOOL=$(package_manager) || return 1
  if [ "$PACKAGE_TOOL" = "brew" ]; then
    PACKAGE_PREFIX=$(brew --prefix) || return 1
    PACKAGE_CACHE=$(brew --cache) || return 1
  else
    PACKAGE_PREFIX=/usr
    PACKAGE_CACHE=/var/cache
  fi
  space_gate "Node.js/npm prerequisites" "$PACKAGE_PREFIX" 2147483648 10000 "$PACKAGE_CACHE" 2147483648 10000 /var/lib 134217728 1024 "${TMPDIR:-/tmp}" 536870912 128 || return 1
  case "$PACKAGE_TOOL:$PACKAGE_KIND" in
    apt-get:node) PACKAGE_NAMES='nodejs' ;;
    apt-get:npm) PACKAGE_NAMES='npm' ;;
    dnf:node|yum:node|apk:node|pacman:node|zypper:node) PACKAGE_NAMES='nodejs' ;;
    dnf:npm|yum:npm|apk:npm|pacman:npm|zypper:npm) PACKAGE_NAMES='npm' ;;
    brew:node|brew:npm) PACKAGE_NAMES='node' ;;
    *) return 1 ;;
  esac

  : > "$STEP_LOG"
  case "$PACKAGE_TOOL" in
    apt-get)
      if run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $PACKAGE_NAMES >>"$STEP_LOG" 2>&1; then
        return 0
      fi
      run_privileged apt-get update >>"$STEP_LOG" 2>&1 &&
        run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $PACKAGE_NAMES >>"$STEP_LOG" 2>&1
      ;;
    dnf)
      run_privileged dnf install -y --setopt=install_weak_deps=False $PACKAGE_NAMES >>"$STEP_LOG" 2>&1
      ;;
    yum)
      run_privileged yum install -y $PACKAGE_NAMES >>"$STEP_LOG" 2>&1
      ;;
    apk)
      run_privileged apk add --no-cache $PACKAGE_NAMES >>"$STEP_LOG" 2>&1
      ;;
    pacman)
      run_privileged pacman -S --noconfirm --needed $PACKAGE_NAMES >>"$STEP_LOG" 2>&1
      ;;
    zypper)
      run_privileged zypper --non-interactive install --no-recommends $PACKAGE_NAMES >>"$STEP_LOG" 2>&1
      ;;
    brew)
      brew install $PACKAGE_NAMES >>"$STEP_LOG" 2>&1
      ;;
  esac
}

ensure_node_command() {
  if command -v node >/dev/null 2>&1; then return 0; fi
  NODEJS_BIN=$(command -v nodejs 2>/dev/null || true)
  if [ -z "$NODEJS_BIN" ]; then return 1; fi
  NODE_SHIM_TMP=$(mktemp "${TMPDIR:-/tmp}/node.shim.XXXXXX")
  printf '#!/bin/sh
exec "%s" "$@"
' "$NODEJS_BIN" > "$NODE_SHIM_TMP"
  chmod 755 "$NODE_SHIM_TMP"
  install_bin "$NODE_SHIM_TMP" "$BIN_ROOT/node"
  hash -r 2>/dev/null || true
  command -v node >/dev/null 2>&1
}

install_corepack_npm() {
  COREPACK_BIN=$(command -v corepack 2>/dev/null || true)
  if [ -z "$COREPACK_BIN" ]; then return 1; fi
  case "$BIN_ROOT" in
    */bin) NPM_PREFIX=${BIN_ROOT%/bin} ;;
    *) NPM_PREFIX="$DATA_HOME/codex-orchestrator/npm" ;;
  esac
  COREPACK_HOME="$NPM_PREFIX/lib/codex-orchestrator/corepack"
  space_gate "Corepack npm" "$COREPACK_HOME" 2147483648 10000 "${TMPDIR:-/tmp}" 536870912 128 || return 1
  NPM_SHIM_TMP=$(mktemp "${TMPDIR:-/tmp}/npm.shim.XXXXXX")
  "$PYTHON" - "$NPM_SHIM_TMP" "$COREPACK_BIN" "$COREPACK_HOME" "$NPM_PREFIX" <<'PY'
import os
import shlex
import sys

path, corepack, corepack_home, prefix = sys.argv[1:5]
with open(path, "w", encoding="utf-8") as fh:
    fh.write("#!/bin/sh\n")
    fh.write(f"export COREPACK_HOME={shlex.quote(corepack_home)}\n")
    fh.write(f"export npm_config_prefix={shlex.quote(prefix)}\n")
    fh.write(f'exec {shlex.quote(corepack)} npm@10.9.2 "$@"\n')
os.chmod(path, 0o755)
PY
  install_bin "$NPM_SHIM_TMP" "$BIN_ROOT/npm"
  hash -r 2>/dev/null || true
  : > "$STEP_LOG"
  if run_install_context "$BIN_ROOT/npm" --version >>"$STEP_LOG" 2>&1; then
    return 0
  fi
  remove_installed_bin "$BIN_ROOT/npm"
  hash -r 2>/dev/null || true
  return 1
}

read_claude_prerequisite_versions() {
  NODE_VERSION=$(node --version 2>/dev/null) || return 1
  NPM_VERSION=$(npm --version 2>/dev/null) || return 1
  NODE_VERSION=$(printf '%s
' "$NODE_VERSION" | head -n 1)
  NPM_VERSION=$(printf '%s
' "$NPM_VERSION" | head -n 1)
  [ -n "$NODE_VERSION" ] && [ -n "$NPM_VERSION" ]
}

cached_engine_cli() {
  case "$1" in
    cdx) CLI_CACHE="$HOME/.config/codex-orchestrator/cdx-codex-bin" ;;
    clx) CLI_CACHE="$HOME/.clx/state/claude-bin" ;;
    cgx) CLI_CACHE="$HOME/.cgx/state/grok-bin" ;;
    ckx) CLI_CACHE="$HOME/.ckx/state/kimi-bin" ;;
    *) return 1 ;;
  esac
  if [ ! -r "$CLI_CACHE" ]; then return 1; fi
  CACHED_CLI=$(head -n 1 "$CLI_CACHE" 2>/dev/null || true)
  if [ ! -x "$CACHED_CLI" ]; then return 1; fi
  printf '%s
' "$CACHED_CLI"
}

# Node.js/npm are optional: with npm the pinned Claude CLI installs through
# its npm package, without it cxx fetches the same native binary straight from
# the registry (e.g. XCP-ng dom0, whose OS has no Node.js >= 22).
# Without them nothing waits on the operator, so the card notes it quietly.
claude_prerequisites_unavailable() {
  ui_done node info "" "$1|native Claude CLI instead" \
    ui_progress "clx" "prerequisites" "" "$1; using the native Claude CLI"
}

ensure_claude_prerequisites() {
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    read_claude_prerequisite_versions; then
    ui_done node ok "$NODE_VERSION / npm $NPM_VERSION" "ready" \
      ui_ok "clx" "prerequisites" "$NODE_VERSION / npm $NPM_VERSION" "ready"
    return 0
  fi

  ui_step node "installing Node.js + npm" "clx" "prerequisites" "preparing Node.js + npm"
  if ! command -v node >/dev/null 2>&1 && ! command -v nodejs >/dev/null 2>&1; then
    if ! install_os_component node; then
      claude_prerequisites_unavailable "Node.js install failed"
      return 1
    fi
  fi
  if ! ensure_node_command; then
    claude_prerequisites_unavailable "Node.js is unavailable after install"
    return 1
  fi

  if ! command -v npm >/dev/null 2>&1; then
    if ! install_corepack_npm && ! install_os_component npm; then
      claude_prerequisites_unavailable "npm install failed"
      return 1
    fi
    hash -r 2>/dev/null || true
  fi
  if ! command -v npm >/dev/null 2>&1; then
    claude_prerequisites_unavailable "npm is unavailable after install"
    return 1
  fi

  if ! read_claude_prerequisite_versions; then
    claude_prerequisites_unavailable "Node.js/npm version check failed"
    return 1
  fi
  ui_done node up "$NODE_VERSION / npm $NPM_VERSION" "installed" \
    ui_ok "clx" "prerequisites" "$NODE_VERSION / npm $NPM_VERSION" "ready"
}

bootstrap_host() {
  HOST_BOOT_FAILED=0

  ui_step sched "installing" "cxx" "maintenance" "scheduling"
  : > "$STEP_LOG"
  # cxx 0.9.82+: a nightly line only on auto-update hosts; otherwise none.
  if "$TARGET_BIN" cron install --minimal >"$STEP_LOG" 2>&1; then
    ui_done sched ok "" "nightly if auto-update" \
      ui_ok "cxx" "maintenance" "" "nightly if auto-update"
  else
    SCHEDULE_FAILED=1
    ui_done sched fail "" "could not be installed" \
      ui_fail "cxx" "maintenance schedule" "" "could not be installed"
    ui_guide "Retry the maintenance schedule:" "$RETRY_NAME cron install"
    show_step_log "Schedule"
    HOST_BOOT_FAILED=1
  fi

  # The engine ticks report only when each one is done, so the card shows the
  # phase and the time it has taken, not a progress figure.
  ui_step maint "updating CLIs + config" "cxx" "engine maintenance" "updating CLIs + syncing configuration…"
  : > "$STEP_LOG"
  if "$TARGET_BIN" cron run --minimal >"$STEP_LOG" 2>&1; then
    ui_done maint ok "" "CLIs updated|config synced" \
      ui_ok "cxx" "engine maintenance" "" "completed"
  else
    MAINTENANCE_FAILED=1
    ui_done maint fail "" "did not finish|cause below the card" \
      ui_fail "cxx" "engine maintenance" "" "did not finish; see the cause below"
    ui_guide "Fix the cause shown below the card, then retry maintenance:" "cxx cron run"
    show_step_log "Maintenance"
    HOST_BOOT_FAILED=1
  fi

  [ "$HOST_BOOT_FAILED" = "0" ]
}

# engine_suspended ENGINE: the signed config lists ENGINE as switched off
# fleet-wide. A suspended engine keeps its assignment, alias and config; cxx
# does not install or refresh its CLI until the master switch is back on.
engine_suspended() {
  case "$FLEET_DISABLED_ENGINES" in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

verify_engine_cli() {
  BOOT_NAME=$1
  BOOT_CLI=$2
  ui_step "$BOOT_CLI" "checking the $BOOT_CLI command"
  # Not a failed component: the engine is kept and resumes with its switch.
  if engine_suspended "$BOOT_CLI"; then
    ui_done "$BOOT_CLI" info "" "suspended fleet-wide|skipped" \
      ui_progress "$BOOT_NAME" "$BOOT_CLI" "" "suspended fleet-wide (skipped)"
    return 0
  fi
  BOOT_CLI_BIN=$(command -v "$BOOT_CLI" 2>/dev/null || true)
  if [ -z "$BOOT_CLI_BIN" ]; then
    BOOT_CLI_BIN=$(cached_engine_cli "$BOOT_NAME" || true)
  fi
  if [ -z "$BOOT_CLI_BIN" ]; then
    ui_done "$BOOT_CLI" fail "" "command unavailable after setup" \
      ui_fail "$BOOT_NAME" "$BOOT_CLI" "" "command unavailable after bootstrap"
    return 1
  fi
  if ! BOOT_VERSION=$("$BOOT_CLI_BIN" --version 2>/dev/null) || [ -z "$BOOT_VERSION" ]; then
    ui_done "$BOOT_CLI" fail "" "version check failed" \
      ui_fail "$BOOT_NAME" "$BOOT_CLI" "" "version check failed"
    return 1
  fi
  BOOT_VERSION=$(printf '%s
' "$BOOT_VERSION" | head -n 1)
  # The card shows the bare version, as cxx update does ("codex-cli 0.144.6"
  # and "2.1.215 (Claude Code)" are 0.144.6 and 2.1.215).
  BOOT_CARD_VERSION=$(printf '%s\n' "$BOOT_VERSION" | sed -n 's/^[^0-9]*\([0-9][0-9A-Za-z.+-]*\).*/\1/p')
  if [ -z "$BOOT_CARD_VERSION" ]; then BOOT_CARD_VERSION=$BOOT_VERSION; fi
  # Availability is independent of the update/configuration-sync outcome.
  ui_done "$BOOT_CLI" ok "$BOOT_CARD_VERSION" "available" \
    ui_ok "$BOOT_NAME" "$BOOT_CLI" "$BOOT_VERSION" "available"
}

BIN_ROOT="$BIN_DIR"
RETRY_NAME=cdx
if [ "$HAS_CODEX" = "0" ]; then RETRY_NAME=clx; fi
if [ "$HAS_CODEX" = "0" ] && [ "$HAS_CLAUDE" = "0" ]; then RETRY_NAME=cgx; fi
if [ "$HAS_CODEX" = "0" ] && [ "$HAS_CLAUDE" = "0" ] && [ "$HAS_GROK" = "0" ]; then RETRY_NAME=ckx; fi

preflight
bootstrap_space
mkdir -p "$HOME/.cxx"
exec 9>"$HOME/.cxx/install-space.lock"
# flock belongs to the shared open file description; fd 9 keeps it held in sh.
"$PYTHON" - <<'PY_SPACE_LOCK'
import fcntl, os, time
limit = time.monotonic() + 300
while True:
    try:
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.monotonic() >= limit:
            raise SystemExit("cxx installer: timed out waiting for another installation")
        time.sleep(0.05)
PY_SPACE_LOCK
bootstrap_space
if [ "$HAS_CODEX" = "1" ]; then mkdir -p "$(dirname "$CODEX_CONFIG_PATH")"; fi
if [ "$HAS_CLAUDE" = "1" ]; then mkdir -p "$(dirname "$CLAUDE_CONFIG_PATH")"; fi
if [ "$HAS_GROK" = "1" ]; then mkdir -p "$(dirname "$GROK_CONFIG_PATH")"; fi
if [ "$HAS_KIMI" = "1" ]; then mkdir -p "$(dirname "$KIMI_CONFIG_PATH")"; fi
BIN_ROOT_ON_PATH=0
case ":$PARENT_PATH:" in
  *":$BIN_ROOT:"*) BIN_ROOT_ON_PATH=1 ;;
esac
ORIGINAL_CODEX_BIN=$(command -v cdx 2>/dev/null || true)
ORIGINAL_CLAUDE_BIN=$(command -v clx 2>/dev/null || true)
ORIGINAL_GROK_BIN=$(command -v cgx 2>/dev/null || true)
ORIGINAL_KIMI_BIN=$(command -v ckx 2>/dev/null || true)
PATH="$BIN_ROOT:${PATH:-}"
export PATH
ui_header
#@notice_header@
BIN_TMP=$(mktemp "${TMPDIR:-/tmp}/cxx.bin.XXXXXX")
STEP_LOG=$(mktemp "${TMPDIR:-/tmp}/cxx.install.XXXXXX")
if [ "$HAS_CODEX" = "1" ]; then
  CODEX_BUNDLE=$(mktemp "${TMPDIR:-/tmp}/cdx.config.XXXXXX")
fi
if [ "$HAS_CLAUDE" = "1" ]; then
  CLAUDE_BUNDLE=$(mktemp "${TMPDIR:-/tmp}/clx.config.XXXXXX")
fi
if [ "$HAS_GROK" = "1" ]; then
  GROK_BUNDLE=$(mktemp "${TMPDIR:-/tmp}/cgx.config.XXXXXX")
fi
if [ "$HAS_KIMI" = "1" ]; then
  KIMI_BUNDLE=$(mktemp "${TMPDIR:-/tmp}/ckx.config.XXXXXX")
fi


ui_step config "fetching the signed config" "cxx" "config" "fetching enabled engines…"
if [ "$HAS_CODEX" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \
    -H "X-API-Key: $HOST_API_KEY" \
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \
    "$BASE_URL/wrapper/v2/config?engine=codex" \
    -o "$CODEX_BUNDLE"
fi
if [ "$HAS_CLAUDE" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \
    -H "X-API-Key: $HOST_API_KEY" \
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \
    "$BASE_URL/wrapper/v2/config?engine=claude" \
    -o "$CLAUDE_BUNDLE"
fi
if [ "$HAS_GROK" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \
    -H "X-API-Key: $HOST_API_KEY" \
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \
    "$BASE_URL/wrapper/v2/config?engine=grok" \
    -o "$GROK_BUNDLE"
fi
if [ "$HAS_KIMI" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \
    -H "X-API-Key: $HOST_API_KEY" \
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \
    "$BASE_URL/wrapper/v2/config?engine=kimi" \
    -o "$KIMI_BUNDLE"
fi

# Validate every requested config before writing any of them. A multi-engine
# install is allowed only when all logical configs identify the same cxx
# version and SHA; otherwise no binary or alias is changed.
PY_OUT=$("$PYTHON" - "$BIN_ROOT" "$CODEX_BUNDLE" "$CODEX_CONFIG_PATH" "$CLAUDE_BUNDLE" "$CLAUDE_CONFIG_PATH" "$GROK_BUNDLE" "$GROK_CONFIG_PATH" "$KIMI_BUNDLE" "$KIMI_CONFIG_PATH" "$WRAPPER_PLATFORM" <<'PY'
import json
import os
import re
import shlex
import sys
from urllib.parse import urlsplit

bin_root, codex_bundle, codex_config, claude_bundle, claude_config, grok_bundle, grok_config, kimi_bundle, kimi_config = sys.argv[1:10]

def sort_value(value):
    if isinstance(value, list):
        return [sort_value(v) for v in value]
    if isinstance(value, dict):
        return {k: sort_value(value[k]) for k in sorted(value)}
    return value

entries = []
fleet_disabled = set()
for engine, bundle_path, config_path in (
    ("codex", codex_bundle, codex_config),
    ("claude", claude_bundle, claude_config),
    ("grok", grok_bundle, grok_config),
    ("kimi", kimi_bundle, kimi_config),
):
    if not bundle_path:
        continue
    with open(bundle_path, "r", encoding="utf-8") as fh:
        bundle = json.load(fh)
    payload = bundle.get("payload")
    signature = bundle.get("signature") or {}
    if not isinstance(payload, dict):
        raise SystemExit(f"{engine} wrapper config payload missing")
    sig_value = signature.get("value")
    if not isinstance(sig_value, str) or not sig_value:
        raise SystemExit(f"{engine} wrapper config signature missing")
    host = payload.get("host") or {}
    disabled = host.get("fleet_disabled_engines") if isinstance(host, dict) else None
    if isinstance(disabled, list):
        fleet_disabled.update(e for e in disabled if e in ("codex", "claude", "grok", "kimi"))
    wrapper = payload.get("wrapper") or {}
    version = str(wrapper.get("version") or "")
    binary_url = str(wrapper.get("binary_url") or "")
    binary_sha256 = str(wrapper.get("binary_sha256") or "")
    if not version or not binary_url or not re.fullmatch(r"[0-9a-fA-F]{64}", binary_sha256):
        raise SystemExit(f"{engine} wrapper binary metadata incomplete")
    binary_path = urlsplit(binary_url).path
    if not re.search(
        rf"/wrapper/v2/bin/cxx/{re.escape(sys.argv[10])}/v[^/]+/cxx$",
        binary_path,
    ):
        raise SystemExit(
            f"{engine} wrapper config does not identify a canonical cxx artifact"
        )
    entries.append({
        "engine": engine,
        "config_path": config_path,
        "canonical": json.dumps(sort_value(payload), ensure_ascii=False, separators=(",", ":")),
        "signature": sig_value,
        "version": version,
        "binary_url": binary_url,
        "sha256": binary_sha256,
    })

if not entries:
    raise SystemExit("no enabled wrapper config requested")
identities = {(entry["version"], entry["sha256"]) for entry in entries}
if len(identities) != 1:
    details = ", ".join(
        f'{entry["engine"]}={entry["version"]}/{entry["sha256"]}' for entry in entries
    )
    raise SystemExit(f"enabled wrapper configs disagree on cxx version/SHA: {details}")

pending = []
try:
    for entry in entries:
        config_path = entry["config_path"]
        os.makedirs(os.path.dirname(config_path) or ".", exist_ok=True)
        tmp_config = f"{config_path}.tmp.{os.getpid()}"
        tmp_sig = f"{config_path}.sig.tmp.{os.getpid()}"
        with open(tmp_config, "w", encoding="utf-8") as fh:
            fh.write(entry["canonical"])
        with open(tmp_sig, "w", encoding="utf-8") as fh:
            fh.write(entry["signature"])
        os.chmod(tmp_config, 0o600)
        os.chmod(tmp_sig, 0o600)
        pending.append((tmp_config, config_path, tmp_sig, config_path + ".sig"))
    for tmp_config, config_path, tmp_sig, sig_path in pending:
        os.replace(tmp_config, config_path)
        os.replace(tmp_sig, sig_path)
finally:
    for tmp_config, _, tmp_sig, _ in pending:
        for tmp_path in (tmp_config, tmp_sig):
            try:
                os.unlink(tmp_path)
            except FileNotFoundError:
                pass

selected = entries[0]
version = selected["version"]
binary_url = selected["binary_url"]
binary_sha256 = selected["sha256"]
target = os.path.join(bin_root, "cxx")
print(f"WRAPPER_VERSION={shlex.quote(version)}")
version_parts = version.split(".")
native_entry_supported = len(version_parts) == 3 and all(part.isdigit() for part in version_parts) and tuple(int(part) for part in version_parts) >= (0, 9, 24)
print(f"NATIVE_ENTRY_SUPPORTED={int(native_entry_supported)}")
print(f"BINARY_URL={shlex.quote(binary_url)}")
print(f"BINARY_SHA256={shlex.quote(binary_sha256)}")
print(f"TARGET_BIN={shlex.quote(target)}")
# Only this host's engines; space-delimited so `case` matches whole names.
suspended = sorted(fleet_disabled & {entry["engine"] for entry in entries})
print(f"FLEET_DISABLED_ENGINES={shlex.quote(' ' + ''.join(e + ' ' for e in suspended))}")
PY
)
eval "$PY_OUT"
ui_done config ok "$WRAPPER_VERSION" "signed config verified" \
  ui_ok "cxx" "config" "$WRAPPER_VERSION" "ready"

if [ "$NEEDS_CLAUDE" = "1" ]; then
  ensure_claude_prerequisites || true
fi

case "$BINARY_URL" in
  http://*|https://*) ;;
  /*) BINARY_URL="$BASE_URL$BINARY_URL" ;;
  *) BINARY_URL="$BASE_URL/$BINARY_URL" ;;
esac

sha256_file() {
  "$PYTHON" - "$1" <<'PY'
import hashlib
import sys

h = hashlib.sha256()
with open(sys.argv[1], "rb") as fh:
    for chunk in iter(lambda: fh.read(1024 * 1024), b""):
        h.update(chunk)
print(h.hexdigest())
PY
}

same_path() {
  "$PYTHON" - "$1" "$2" <<'PY' >/dev/null 2>&1
import os
import sys

try:
    if os.path.exists(sys.argv[1]) and os.path.exists(sys.argv[2]) and os.path.samefile(sys.argv[1], sys.argv[2]):
        raise SystemExit(0)
except OSError:
    pass
raise SystemExit(1)
PY
}

remove_relic() {
  relic=$1
  if [ "$relic" = "$TARGET_BIN" ] || same_path "$relic" "$TARGET_BIN" || [ ! -e "$relic" ]; then
    return 0
  fi
  RELIC_SHA=$(sha256_file "$relic" 2>/dev/null || true)
  if [ "$RELIC_SHA" = "$BINARY_SHA256" ] || [ "$RELIC_SHA" = "" ]; then
    label="duplicate"
  else
    label="stale"
  fi
  if [ -w "$relic" ]; then
    rm -f "$relic"
    RELICS_REMOVED=$((RELICS_REMOVED + 1))
    if ! ui_live; then ui_ok "cxx" "relic" "$relic" "removed $label wrapper"; fi
  elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    sudo rm -f "$relic"
    RELICS_REMOVED=$((RELICS_REMOVED + 1))
    if ! ui_live; then ui_ok "cxx" "relic" "$relic" "removed $label wrapper via sudo"; fi
  else
    RELICS_LEFT=$((RELICS_LEFT + 1))
    if ui_live; then
      ui_guide "Remove the old $label wrapper by hand:" "sudo rm -f $relic"
    else
      ui_warn "cxx" "relic" "$relic" "$label wrapper remains"
      ui_hint "Remove it with: sudo rm -f $relic"
    fi
  fi
}

cleanup_known_relics() {
  if [ "$BIN_ROOT" != "/usr/local/bin" ]; then
    return 0
  fi
  if [ "$HAS_CODEX" = "1" ]; then
    for RELIC_BIN in "$HOME/.local/bin/cdx" "/usr/local/sbin/cdx"; do
      remove_relic "$RELIC_BIN"
    done
  fi
  if [ "$HAS_CLAUDE" = "1" ]; then
    for RELIC_BIN in "$HOME/.local/bin/clx" "/usr/local/sbin/clx"; do
      remove_relic "$RELIC_BIN"
    done
  fi
}

ui_step cxx "checking the installed binary" "cxx" "wrapper" "installing…"
RELICS_REMOVED=0
RELICS_LEFT=0
SKIP_DOWNLOAD=0
if [ -x "$TARGET_BIN" ] && [ ! -L "$TARGET_BIN" ]; then
  EXISTING_SHA=$(sha256_file "$TARGET_BIN" || true)
  if [ "$EXISTING_SHA" = "$BINARY_SHA256" ]; then
    SKIP_DOWNLOAD=1
  fi
fi

if [ "$SKIP_DOWNLOAD" = "0" ]; then
  ui_phase cxx "downloading"
  space_gate "cxx download" "${TMPDIR:-/tmp}" 536870912 128 "$BIN_ROOT" 536870912 128
  curl $CURL_INSECURE_FLAG -fsSL \
    -H "X-API-Key: $HOST_API_KEY" \
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \
    "$BINARY_URL" \
    -o "$BIN_TMP"

  ACTUAL_SHA=$(sha256_file "$BIN_TMP")
  if [ "$ACTUAL_SHA" != "$BINARY_SHA256" ]; then
    echo "Downloaded wrapper checksum mismatch for cxx $WRAPPER_VERSION" >&2
    echo "expected: $BINARY_SHA256" >&2
    echo "actual:   $ACTUAL_SHA" >&2
    exit 1
  fi

  chmod 755 "$BIN_TMP"
  install_bin "$BIN_TMP" "$TARGET_BIN"
  rm -f "$BIN_TMP"
fi
if [ "$HAS_CODEX" = "1" ]; then install_alias cdx; fi
if [ "$HAS_CLAUDE" = "1" ]; then install_alias clx; fi
if [ "$HAS_GROK" = "1" ]; then install_alias cgx; fi
if [ "$HAS_KIMI" = "1" ]; then install_alias ckx; fi
if [ "$HAS_CODEX" = "0" ]; then remove_disabled_alias cdx; fi
if [ "$HAS_CLAUDE" = "0" ]; then remove_disabled_alias clx; fi
if [ "$HAS_GROK" = "0" ]; then remove_disabled_alias cgx; fi
if [ "$HAS_KIMI" = "0" ]; then remove_disabled_alias ckx; fi
cleanup_known_relics
CXX_TONE=ok
CXX_STATUS="already current"
if [ "$SKIP_DOWNLOAD" = "0" ]; then CXX_TONE=up CXX_STATUS=installed; fi
if [ "$RELICS_REMOVED" -gt 0 ]; then CXX_STATUS="$CXX_STATUS|old wrappers removed: $RELICS_REMOVED"; fi
if [ "$RELICS_LEFT" -gt 0 ]; then CXX_TONE=warn CXX_STATUS="$CXX_STATUS|!old wrappers left: $RELICS_LEFT"; fi
ui_done cxx "$CXX_TONE" "$WRAPPER_VERSION" "$CXX_STATUS" \
  ui_ok "cxx" "wrapper" "$WRAPPER_VERSION" "ready"
exec 9>&-

# New wrappers install native names without replacing provider binaries. Older
# served wrappers may remain during the API-first part of a rolling upgrade.
if [ "$NATIVE_ENTRY_SUPPORTED" = "1" ]; then
  ui_step native "preparing"
  if "$TARGET_BIN" native-entry install >"$STEP_LOG" 2>&1; then
    ui_done native ok "" "managed starts prepared" \
      ui_ok "cxx" "native commands" "" "managed starts prepared"
    if ui_live; then
      UI_NEXT_NATIVE=1
    else
      ui_hint "Open a new shell to activate native commands; cdx, clx, cgx and ckx remain available."
    fi
  else
    ui_done native fail "" "integration not prepared" \
      ui_warn "cxx" "native commands" "retry: cxx native-entry install" "integration not prepared"
    ui_guide "Retry the native commands:" "cxx native-entry install"
    INSTALL_FAILED=1
  fi
else
  ui_done native info "" "not supported by cxx $WRAPPER_VERSION" true
fi

if [ "$HAS_CODEX" = "1" ] && [ -n "$ORIGINAL_CODEX_BIN" ] && [ "$ORIGINAL_CODEX_BIN" != "$BIN_ROOT/cdx" ]; then
  ui_path_conflict cdx "$ORIGINAL_CODEX_BIN"
fi
if [ "$HAS_CLAUDE" = "1" ] && [ -n "$ORIGINAL_CLAUDE_BIN" ] && [ "$ORIGINAL_CLAUDE_BIN" != "$BIN_ROOT/clx" ]; then
  ui_path_conflict clx "$ORIGINAL_CLAUDE_BIN"
fi
if [ "$HAS_GROK" = "1" ] && [ -n "$ORIGINAL_GROK_BIN" ] && [ "$ORIGINAL_GROK_BIN" != "$BIN_ROOT/cgx" ]; then
  ui_path_conflict cgx "$ORIGINAL_GROK_BIN"
fi
if [ "$HAS_KIMI" = "1" ] && [ -n "$ORIGINAL_KIMI_BIN" ] && [ "$ORIGINAL_KIMI_BIN" != "$BIN_ROOT/ckx" ]; then
  ui_path_conflict ckx "$ORIGINAL_KIMI_BIN"
fi

# One credentialed sync per engine so the host holds canonical auth before
# the operator's first run. Non-fatal: the operator can retry explicitly, so a
# failure is a warning and never turns READY into INCOMPLETE.
sync_engine() {
  SYNC_NAME=$1
  SYNC_ROW=$2
  # Its CLI check already reported the suspension; the server refuses its auth.
  if engine_suspended "$SYNC_ROW"; then return 0; fi
  ui_step "$SYNC_ROW" "syncing credentials"
  : > "$STEP_LOG"
  if command -v timeout >/dev/null 2>&1; then
    set -- timeout 60 "$BIN_ROOT/$SYNC_NAME"
  else
    set -- "$BIN_ROOT/$SYNC_NAME"
  fi
  # The sync runs again at the first start, so an unfinished one is noted,
  # not raised.
  if "$@" --allow-concurrent-sync sync </dev/null >"$STEP_LOG" 2>&1; then
    ui_done "$SYNC_ROW" ok "=" "available|credentials synced" \
      ui_ok "$SYNC_NAME" "sync" "" "credentials synced"
  else
    ui_done "$SYNC_ROW" info "=" "available|credential sync pending|retry: $SYNC_NAME sync" \
      ui_progress "$SYNC_NAME" "sync" "retry: $SYNC_NAME sync" "credential sync did not finish; run the retry command to check its outcome"
  fi
}

if ! bootstrap_host; then INSTALL_FAILED=1; fi
if [ "$HAS_CODEX" = "1" ] && ! verify_engine_cli "cdx" "codex"; then INSTALL_FAILED=1; fi
if [ "$HAS_CLAUDE" = "1" ] && ! verify_engine_cli "clx" "claude"; then INSTALL_FAILED=1; fi
if [ "$HAS_GROK" = "1" ] && ! verify_engine_cli "cgx" "grok"; then INSTALL_FAILED=1; fi
if [ "$HAS_KIMI" = "1" ] && ! verify_engine_cli "ckx" "kimi"; then INSTALL_FAILED=1; fi
# `cxx cron run` above already installed the background worker service.
if [ "$INSTALL_FAILED" = "0" ]; then
  if [ "$HAS_CODEX" = "1" ]; then sync_engine cdx codex; fi
  if [ "$HAS_CLAUDE" = "1" ]; then sync_engine clx claude; fi
  if [ "$HAS_GROK" = "1" ]; then sync_engine cgx grok; fi
  if [ "$HAS_KIMI" = "1" ]; then sync_engine ckx kimi; fi
fi

INSTALL_FINISHED=1
ui_divider
if [ "$INSTALL_FAILED" = "0" ]; then
  ui_result_ok "READY" "$INSTALL_LABEL installed successfully"
  if [ "$HAS_CODEX" = "1" ] && ! engine_suspended codex; then
    ui_hint_cmd cdx run "Start Codex"
  fi
  if [ "$HAS_CLAUDE" = "1" ] && ! engine_suspended claude; then
    ui_hint_cmd clx run "Start Claude Code"
  fi
  if [ "$HAS_GROK" = "1" ] && ! engine_suspended grok; then ui_hint_cmd cgx run "Start Grok Build"; fi
  if [ "$HAS_KIMI" = "1" ] && ! engine_suspended kimi; then ui_hint_cmd ckx run "Start Kimi Code"; fi
  if [ "$HAS_CODEX" = "1" ] && ! engine_suspended codex; then
    ui_hint_cmd cdx doctor "Verify Codex setup"
  fi
  if [ "$HAS_CLAUDE" = "1" ] && ! engine_suspended claude; then
    ui_hint_cmd clx doctor "Verify Claude setup"
  fi
  if [ "$HAS_GROK" = "1" ] && ! engine_suspended grok; then ui_hint_cmd cgx doctor "Verify Grok setup"; fi
  if [ "$HAS_KIMI" = "1" ] && ! engine_suspended kimi; then ui_hint_cmd ckx doctor "Verify Kimi setup"; fi
  if [ "$FLEET_DISABLED_ENGINES" != " " ]; then
    ui_hint "Suspended fleet-wide, kept on this host until an operator turns its master switch back on:${FLEET_DISABLED_ENGINES% }"
  fi
#@notice_ready@
  if [ "$BIN_ROOT_ON_PATH" = "0" ]; then ui_path_warning; fi
  exit 0
fi

ui_result_fail "INCOMPLETE" "One or more requested components failed"
#@notice_failed@
if [ "$BIN_ROOT_ON_PATH" = "0" ]; then ui_path_warning; fi
if [ "$SCHEDULE_FAILED" = "1" ]; then ui_retry_hint "Retry maintenance schedule: $RETRY_NAME cron install"; fi
if [ "$MAINTENANCE_FAILED" = "1" ]; then
  ui_retry_hint "After fixing the cause above, retry maintenance: cxx cron run"
fi
ui_retry_hint "Installed CLIs may be available even when configuration sync or another setup step failed."
exit 1
