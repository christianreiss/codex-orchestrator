import net from 'node:net';
import type { Engine } from '../util/engine.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINE_COMMANDS, ENGINE_LABELS } from '../util/engine.js';

export function buildWrapperV2InstallerScript(opts: {
  fqdn: string;
  apiKey: string;
  baseUrl: string;
  engine: Engine;
  allowInsecure?: boolean;
  peerEngines?: Engine[];
  /**
   * Set when the address that claimed this installer is refused by the host's
   * IP binding. Only the claimant's own address is embedded, never the bound
   * ones; without it the script is unchanged.
   */
  ipBindingRefusal?: { seenIp: string; family: 'ipv4' | 'ipv6' } | null;
}): string {
  if (!opts.apiKey) throw new Error('Installer host API key missing');
  if (!opts.fqdn) throw new Error('Installer host FQDN missing');
  const refusal = opts.ipBindingRefusal && net.isIP(opts.ipBindingRefusal.seenIp) ? opts.ipBindingRefusal : null;
  const notice = refusal !== null;

  const name = binaryName(opts.engine);
  const peers = (opts.peerEngines ?? []).filter((e) => e !== opts.engine);
  const requestedEngines = [...new Set<Engine>([opts.engine, ...peers])];
  const needsClaude = requestedEngines.includes(ENGINE_CLAUDE);
  const hasCodex = requestedEngines.includes(ENGINE_CODEX);
  const installLabel = requestedEngines
    .map((engine) => ENGINE_LABELS[engine])
    .join(' + ');
  const defaultCurlInsecure = opts.allowInsecure ? '1' : '0';

  return `#!/bin/sh
# Codex Orchestrator wrapper-v2 installer for ${name}.
# Generated for host ${commentValue(opts.fqdn)}.
set -eu

${shellArgumentGuard()}

BASE_URL=${shellQuote(opts.baseUrl.replace(/\/+$/, ''))}
HOST_API_KEY=${shellQuote(opts.apiKey)}
NAME=${shellQuote(name)}
HOST_LABEL=${shellQuote(opts.fqdn)}
INSTALL_LABEL=${shellQuote(installLabel)}
PFSENSE_CODEX_ONLY=${requestedEngines.length === 1 && hasCodex ? '1' : '0'}
NEEDS_CLAUDE=${needsClaude ? '1' : '0'}
HAS_CODEX=${hasCodex ? '1' : '0'}
HAS_CLAUDE=${needsClaude ? '1' : '0'}
HAS_GROK=${requestedEngines.includes(ENGINE_GROK) ? '1' : '0'}
HAS_KIMI=${requestedEngines.includes(ENGINE_KIMI) ? '1' : '0'}
CODEX_INSTALL_CURL_INSECURE=\${CODEX_INSTALL_CURL_INSECURE:-${defaultCurlInsecure}}

BIN_DIR=\${BIN_DIR:-/usr/local/bin}
${refusal ? ipBindingNoticeFunction(refusal) : ''}
# Pull every requested signed host config, install the common wrapper once,
# then let the host-wide coordinator bootstrap every enabled engine once.
${bootstrapBody(notice)}

INSTALL_FINISHED=1
ui_divider
if [ "$INSTALL_FAILED" = "0" ]; then
  ui_result_ok "READY" "$INSTALL_LABEL installed successfully"
  if [ "$HAS_CODEX" = "1" ]; then
    ui_hint_cmd cdx run "Start Codex"
  fi
  if [ "$HAS_CLAUDE" = "1" ]; then
    ui_hint_cmd clx run "Start Claude Code"
  fi
  if [ "$HAS_GROK" = "1" ]; then ui_hint_cmd cgx run "Start Grok Build"; fi
  if [ "$HAS_KIMI" = "1" ]; then ui_hint_cmd ckx run "Start Kimi Code"; fi
  if [ "$HAS_CODEX" = "1" ]; then
    ui_hint_cmd cdx doctor "Verify Codex setup"
  fi
  if [ "$HAS_CLAUDE" = "1" ]; then
    ui_hint_cmd clx doctor "Verify Claude setup"
  fi
  if [ "$HAS_GROK" = "1" ]; then ui_hint_cmd cgx doctor "Verify Grok setup"; fi
  if [ "$HAS_KIMI" = "1" ]; then ui_hint_cmd ckx doctor "Verify Kimi setup"; fi
${notice ? '  ip_binding_notice\n' : ''}  if [ "$BIN_ROOT_ON_PATH" = "0" ]; then
    ui_warn "setup" "PATH" "$BIN_ROOT" "not active in the parent shell"
    ui_path_hint
  fi
  exit 0
fi

ui_result_fail "INCOMPLETE" "One or more requested components failed"
${notice ? 'ip_binding_notice >&2\n' : ''}if [ "$BIN_ROOT_ON_PATH" = "0" ]; then
  ui_warn "setup" "PATH" "$BIN_ROOT" "not active in the parent shell"
  ui_path_hint
fi
RETRY_NAME=cdx
if [ "$HAS_CODEX" = "0" ]; then RETRY_NAME=clx; fi
if [ "$HAS_CODEX" = "0" ] && [ "$HAS_CLAUDE" = "0" ]; then RETRY_NAME=cgx; fi
if [ "$HAS_CODEX" = "0" ] && [ "$HAS_CLAUDE" = "0" ] && [ "$HAS_GROK" = "0" ]; then RETRY_NAME=ckx; fi
if [ "$SCHEDULE_FAILED" = "1" ]; then ui_hint "Retry maintenance schedule: $RETRY_NAME cron install"; fi
if [ "$MAINTENANCE_FAILED" = "1" ]; then
  ui_hint "After fixing the cause above, retry maintenance: cxx cron run"
fi
ui_hint "Installed CLIs may be available even when configuration sync or another setup step failed."
exit 1
`;
}

/**
 * The warning a host gets when the address that claimed its installer is
 * refused by its IP binding: after the header, so it is seen before setup
 * starts, and again under the final result. It names the address the server
 * saw (the host may sit behind NAT or a floating cluster address and cannot
 * see it itself) and both console remedies, as the wrapper's ip_mismatch
 * panel does.
 */
function ipBindingNoticeFunction(refusal: { seenIp: string; family: 'ipv4' | 'ipv6' }): string {
  return `IP_BINDING_SEEN_IP=${shellQuote(refusal.seenIp)}
IP_BINDING_SEEN_FAMILY=${refusal.family === 'ipv4' ? 'IPv4' : 'IPv6'}

# Called after the header and again with the final result.
# shellcheck disable=SC2329
ip_binding_notice() {
  ui_warn "cxx" "IP binding" "The Orchestrator saw this installer claimed from $IP_BINDING_SEEN_IP ($IP_BINDING_SEEN_FAMILY), which is not the address bound to this host's registration." "this host's IP binding refused $IP_BINDING_SEEN_IP when this installer was claimed"
  ui_hint "This host's requests stay refused (401 ip_mismatch) until an operator changes its binding in the Orchestrator under Hosts, host $HOST_LABEL:"
  ui_hint "If the host moved, use Release IP binding; the next request binds the new address."
  ui_hint "If its source address changes by design (floating cluster address, NAT pool), allow roaming IPs (Allow IP changes) instead."
}
`;
}

function shellArgumentGuard(): string {
  return `for argument in "$@"; do
  case "$argument" in
    -h|--help|--wrapper-help)
      printf '%s\\n' 'Usage: sh installer.sh' 'Installs the managed cxx wrapper and assigned engines.' 'Help performs no installation or network requests.'
      exit 0 ;;
  esac
done
if [ "$#" -ne 0 ]; then
  printf '%s\\n' 'Unsupported installer arguments. Use --help; no installation was started.' >&2
  exit 2
fi`;
}

function bootstrapBody(ipBindingNotice = false): string {
  return `PARENT_PATH=\${PATH:-}
if [ -z "$PARENT_PATH" ]; then
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  export PATH
fi

INSTALL_FAILED=0
SCHEDULE_FAILED=0
MAINTENANCE_FAILED=0
INSTALL_FINISHED=0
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

UI_TTY=0
UI_UTF8=0
if [ -t 1 ] && [ "\${TERM:-dumb}" != "dumb" ]; then
  UI_TTY=1
fi
case "\${LC_ALL:-\${LC_CTYPE:-\${LANG:-}}}" in
  *UTF-8*|*utf-8*|*UTF8*|*utf8*)
    if [ "$UI_TTY" = "1" ]; then UI_UTF8=1; fi
    ;;
esac

UI_RESET=
UI_BOLD=
UI_DIM=
UI_GREEN=
UI_RED=
UI_ORANGE=
UI_VIOLET=
if [ "$UI_TTY" = "1" ] && [ -z "\${NO_COLOR:-}" ]; then
  # The wrapper's 24-bit design tokens, downsampled to what the terminal
  # advertises: truecolor, then xterm-256 nearest match, then basic SGR.
  UI_RESET=$(printf '\\033[0m')
  UI_BOLD=$(printf '\\033[1m')
  case "\${COLORTERM:-}" in
    truecolor|24bit) UI_DEPTH=24 ;;
    *)
      case "\${TERM:-}" in
        *256color*) UI_DEPTH=256 ;;
        *) UI_DEPTH=16 ;;
      esac
      ;;
  esac
  if [ "$UI_DEPTH" = "24" ]; then
    UI_DIM=$(printf '\\033[38;2;139;144;165m')
    UI_GREEN=$(printf '\\033[38;2;52;211;153m')
    UI_RED=$(printf '\\033[38;2;248;113;113m')
    UI_ORANGE=$(printf '\\033[38;2;255;138;61m')
    UI_VIOLET=$(printf '\\033[38;2;167;139;250m')
  elif [ "$UI_DEPTH" = "256" ]; then
    UI_DIM=$(printf '\\033[38;5;103m')
    UI_GREEN=$(printf '\\033[38;5;78m')
    UI_RED=$(printf '\\033[38;5;203m')
    UI_ORANGE=$(printf '\\033[38;5;209m')
    UI_VIOLET=$(printf '\\033[38;5;141m')
  else
    UI_DIM=$(printf '\\033[90m')
    UI_GREEN=$(printf '\\033[32m')
    UI_RED=$(printf '\\033[31m')
    UI_ORANGE=$(printf '\\033[33m')
    UI_VIOLET=$(printf '\\033[35m')
  fi
fi
UI_ACCENT=$UI_ORANGE
if [ "$HAS_CODEX" = "0" ]; then UI_ACCENT=$UI_VIOLET; fi
if [ "$HAS_CODEX" = "0" ] && [ "$HAS_CLAUDE" = "0" ]; then UI_ACCENT=$UI_GREEN; fi

# Card width follows the wrapper: min(columns - 2, 92). stdin is usually the
# curl pipe, so the terminal size is read from /dev/tty.
UI_COLS=
if [ "$UI_TTY" = "1" ]; then
  UI_COLS=$( { stty size </dev/tty; } 2>/dev/null | awk '{print $2}') || UI_COLS=
  case "$UI_COLS" in
    ''|*[!0-9]*) UI_COLS=$(tput cols 2>/dev/null) || UI_COLS= ;;
  esac
fi
case "$UI_COLS" in
  ''|*[!0-9]*) UI_COLS=80 ;;
esac
UI_WIDTH=$((UI_COLS - 2))
if [ "$UI_WIDTH" -gt 92 ]; then UI_WIDTH=92; fi
if [ "$UI_WIDTH" -lt 36 ]; then UI_WIDTH=36; fi

ui_repeat() {
  UI_REPEAT_N=$2
  while [ "$UI_REPEAT_N" -gt 0 ]; do
    printf '%s' "$1"
    UI_REPEAT_N=$((UI_REPEAT_N - 1))
  done
}

ui_badge() {
  case "$1" in
    cdx) printf '%s%s%s' "$UI_ORANGE$UI_BOLD" "$1" "$UI_RESET" ;;
    clx) printf '%s%s%s' "$UI_VIOLET$UI_BOLD" "$1" "$UI_RESET" ;;
    cgx) printf '%s%s%s' "$UI_GREEN$UI_BOLD" "$1" "$UI_RESET" ;;
    ckx) printf '%s%s%s' "$UI_GREEN$UI_BOLD" "$1" "$UI_RESET" ;;
    setup) printf '%s%s%s' "$UI_BOLD" "cxx" "$UI_RESET" ;;
    *) printf '%s%s%s' "$UI_BOLD" "$1" "$UI_RESET" ;;
  esac
}

# ui_notice TONE STYLE GLYPH ASCII_GLYPH ENGINE TOPIC DETAIL MESSAGE mirrors
# the wrapper notice (terminalui/notice.go). A terminal gets the glyph, engine
# badge, topic padded to 7 and the message, with DETAIL hanging under the
# message column; non-UTF-8 terminals fold the glyph to + ! x >. Pipes and
# TERM=dumb get the greppable "cdx topic: message" form, DETAIL indented two.
ui_notice() {
  UI_PREFIX=$5
  if [ "$UI_PREFIX" = "setup" ]; then UI_PREFIX=cxx; fi
  UI_MSG=$8
  UI_DETAIL=$7
  if [ "$UI_UTF8" != "1" ]; then
    UI_MSG=$(printf '%s' "$UI_MSG" | sed 's/…/.../g')
    UI_DETAIL=$(printf '%s' "$UI_DETAIL" | sed 's/…/.../g')
  fi
  if [ "$UI_TTY" != "1" ]; then
    printf '%s %s: %s\\n' "$UI_PREFIX" "$6" "$UI_MSG"
    if [ -n "$UI_DETAIL" ]; then printf '  %s\\n' "$UI_DETAIL"; fi
    return 0
  fi
  UI_GLYPH=$4
  if [ "$UI_UTF8" = "1" ]; then UI_GLYPH=$3; fi
  UI_MSG_STYLE=
  case "$1" in
    warn|fail) UI_MSG_STYLE=$UI_BOLD ;;
  esac
  printf '%s%s%s %s %s%-7s%s %s%s%s\\n' \\
    "$2" "$UI_GLYPH" "$UI_RESET" \\
    "$(ui_badge "$5")" \\
    "$UI_DIM" "$6" "$UI_RESET" \\
    "$UI_MSG_STYLE" "$UI_MSG" "$UI_RESET"
  if [ -n "$UI_DETAIL" ]; then
    # Longer topics push the message right, exactly as PadRight does.
    UI_TOPIC_W=\${#6}
    if [ "$UI_TOPIC_W" -lt 7 ]; then UI_TOPIC_W=7; fi
    ui_repeat ' ' $((\${#UI_PREFIX} + UI_TOPIC_W + 4))
    printf '%s%s%s\\n' "$UI_DIM" "$UI_DETAIL" "$UI_RESET"
  fi
}

ui_progress() {
  ui_notice dim "$UI_DIM" '›' '>' "$1" "$2" "$3" "$4"
}

ui_ok() {
  ui_notice ok "$UI_GREEN$UI_BOLD" '✓' '+' "$1" "$2" "$3" "$4"
}

ui_fail() {
  ui_notice fail "$UI_RED$UI_BOLD" '✗' 'x' "$1" "$2" "$3" "$4" >&2
}

ui_warn() {
  ui_notice warn "$UI_ORANGE$UI_BOLD" '▲' '!' "$1" "$2" "$3" "$4"
}

# ui_fit TEXT MAX [left]: clamp ASCII text to MAX cells with an ellipsis;
# "left" keeps the tail, which is the useful end of a path.
ui_fit() {
  UI_FIT=$1
  if [ "\${#UI_FIT}" -gt "$2" ]; then
    if [ "\${3:-}" = "left" ]; then
      UI_FIT="…$(printf '%s' "$1" | cut -c "$((\${#1} - $2 + 2))-")"
    else
      UI_FIT="$(printf '%s' "$1" | cut -c "1-$(($2 - 1))")…"
    fi
    UI_FIT_LEN=$2
  else
    UI_FIT_LEN=\${#UI_FIT}
  fi
}

# ui_card_row STYLED VISIBLE_WIDTH
ui_card_row() {
  printf '%s│%s %s' "$UI_DIM" "$UI_RESET" "$1"
  ui_repeat ' ' $((UI_WIDTH - 4 - $2))
  printf ' %s│%s\\n' "$UI_DIM" "$UI_RESET"
}

ui_card_edge() {
  printf '%s%s───%s%s' "$UI_ACCENT" "$1" "$UI_RESET" "$UI_DIM"
  ui_repeat '─' $((UI_WIDTH - 5))
  printf '%s%s\\n' "$2" "$UI_RESET"
}

ui_header() {
  if [ "$UI_UTF8" = "1" ]; then
    UI_INNER=$((UI_WIDTH - 4))
    UI_ENGINES=
    if [ "$HAS_CODEX" = "1" ]; then UI_ENGINES="$UI_ORANGE\${UI_BOLD}Codex$UI_RESET"; fi
    if [ "$HAS_CLAUDE" = "1" ]; then
      if [ -n "$UI_ENGINES" ]; then UI_ENGINES="$UI_ENGINES $UI_DIM+$UI_RESET "; fi
      UI_ENGINES="$UI_ENGINES$UI_VIOLET\${UI_BOLD}Claude$UI_RESET"
    fi
    if [ "$HAS_GROK" = "1" ]; then
      if [ -n "$UI_ENGINES" ]; then UI_ENGINES="$UI_ENGINES $UI_DIM+$UI_RESET "; fi
      UI_ENGINES="$UI_ENGINES$UI_GREEN\${UI_BOLD}Grok$UI_RESET"
    fi
    if [ "$HAS_KIMI" = "1" ]; then
      if [ -n "$UI_ENGINES" ]; then UI_ENGINES="$UI_ENGINES $UI_DIM+$UI_RESET "; fi
      UI_ENGINES="$UI_ENGINES$UI_GREEN\${UI_BOLD}Kimi$UI_RESET"
    fi
    printf '\\n'
    ui_card_edge '╭' '╮'
    ui_card_row "$UI_ACCENT\${UI_BOLD}CODEX ORCHESTRATOR$UI_RESET $UI_DIM· host setup$UI_RESET" 31
    ui_card_row '' 0
    ui_fit "$HOST_LABEL" $((UI_INNER - 9))
    ui_card_row "\${UI_DIM}host     $UI_RESET$UI_BOLD$UI_FIT$UI_RESET" $((UI_FIT_LEN + 9))
    ui_card_row "\${UI_DIM}engines  $UI_RESET$UI_ENGINES" $((\${#INSTALL_LABEL} + 9))
    ui_fit "$BIN_DIR" $((UI_INNER - 9)) left
    ui_card_row "\${UI_DIM}bin      $UI_RESET$UI_FIT" $((UI_FIT_LEN + 9))
    ui_card_edge '╰' '╯'
    printf '\\n'
  else
    printf '\\n== CODEX ORCHESTRATOR / HOST SETUP ==\\n'
    printf '   %s | %s | %s\\n\\n' "$HOST_LABEL" "$INSTALL_LABEL" "$BIN_DIR"
  fi
}

ui_divider() {
  if [ "$UI_UTF8" = "1" ]; then
    printf '\\n%s' "$UI_DIM"
    ui_repeat '─' "$UI_WIDTH"
    printf '%s\\n' "$UI_RESET"
  else
    printf '%s\\n' '----------------------------------------------'
  fi
}

ui_result_ok() {
  if [ "$UI_UTF8" = "1" ]; then
    printf '%s✓ %s%s  %s\\n\\n' "$UI_GREEN$UI_BOLD" "$1" "$UI_RESET" "$2"
  else
    printf '%s | %s\\n' "$1" "$2"
  fi
}

ui_result_fail() {
  if [ "$UI_UTF8" = "1" ]; then
    printf '%s✗ %s%s  %s\\n\\n' "$UI_RED$UI_BOLD" "$1" "$UI_RESET" "$2" >&2
  else
    printf '%s | %s\\n' "$1" "$2" >&2
  fi
}

ui_hint() {
  printf '  %s%s%s\\n' "$UI_DIM" "$1" "$UI_RESET"
}

# ui_hint_cmd ENGINE COMMAND DESCRIPTION: a next-step command in the engine
# accent. The plain form keeps the historical fixed-column text.
ui_hint_cmd() {
  if [ "$UI_UTF8" = "1" ]; then
    printf '  %s%-11s%s%s%s\\n' "$(ui_badge "$1")" " $2" "$UI_DIM" "$3" "$UI_RESET"
  else
    printf '  %-14s%s\\n' "$1 $2" "$3"
  fi
}

ui_path_hint() {
  # $PATH must remain literal for the parent shell.
  # shellcheck disable=SC2016
  printf '  %sBefore running:%s export PATH="%s:$PATH"\\n' "$UI_DIM" "$UI_RESET" "$BIN_ROOT"
}

show_step_log() {
  if [ -n "$STEP_LOG" ] && [ -s "$STEP_LOG" ]; then
    printf '%s' "$UI_DIM" >&2
    "$PYTHON" - "$STEP_LOG" <<'PY_STEP_LOG' >&2
import sys
with open(sys.argv[1], encoding="utf-8", errors="replace") as fh:
    lines = fh.read().splitlines()
# Preserve complete actionable records; never truncate a path, hostname or
# repair command to the terminal width. Bound unusually verbose subprocesses.
if len(lines) > 80:
    lines = lines[:40] + [f"... {len(lines) - 80} additional diagnostic lines omitted ..."] + lines[-40:]
for line in lines:
    print("      " + line)
PY_STEP_LOG
    printf '%s' "$UI_RESET" >&2
  fi
}

# Invoked indirectly by on_exit below.
# shellcheck disable=SC2329
cleanup() {
  for CLEAN_PATH in "$CODEX_BUNDLE" "$CLAUDE_BUNDLE" "$GROK_BUNDLE" "$KIMI_BUNDLE" "$BIN_TMP" "$STEP_LOG" "$NODE_SHIM_TMP" "$NPM_SHIM_TMP"; do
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
  cleanup
  if [ "$INSTALL_EXIT" != "0" ] && [ "$INSTALL_FINISHED" = "0" ]; then
    ui_divider
    ui_result_fail "INCOMPLETE" "Setup stopped before every requested component was ready"
    ui_hint "This single-use installer was consumed. Fix the cause, then mint and run a fresh installer."
${ipBindingNotice ? '    ip_binding_notice >&2\n' : ''}  fi
  exit "$INSTALL_EXIT"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CONFIG_HOME=\${XDG_CONFIG_HOME:-$HOME/.config}
DATA_HOME=\${XDG_DATA_HOME:-$HOME/.local/share}
CODEX_CONFIG_PATH=\${CDX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/cdx.json}
CLAUDE_CONFIG_PATH=\${CLX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/clx.json}
GROK_CONFIG_PATH=\${CGX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/cgx.json}
KIMI_CONFIG_PATH=\${CKX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/ckx.json}

CURL_INSECURE_FLAG=
if [ "\${CODEX_INSTALL_CURL_INSECURE:-0}" = "1" ]; then
  CURL_INSECURE_FLAG=-k
  printf '%s\\n' 'Warning: TLS certificate verification is disabled (CODEX_INSTALL_CURL_INSECURE=1). Set it to 0 and use a trusted certificate to restore verification.' >&2
fi

${installSpaceFunctions()}

${preflightFunctions()}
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
      printf '%s\n' "$PACKAGE_TOOL"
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
  space_gate "Node.js/npm prerequisites" "$PACKAGE_PREFIX" 2147483648 10000 "$PACKAGE_CACHE" 2147483648 10000 /var/lib 134217728 1024 "\${TMPDIR:-/tmp}" 536870912 128 || return 1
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
  NODE_SHIM_TMP=$(mktemp "\${TMPDIR:-/tmp}/node.shim.XXXXXX")
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$NODEJS_BIN" > "$NODE_SHIM_TMP"
  chmod 755 "$NODE_SHIM_TMP"
  install_bin "$NODE_SHIM_TMP" "$BIN_ROOT/node"
  hash -r 2>/dev/null || true
  command -v node >/dev/null 2>&1
}

install_corepack_npm() {
  COREPACK_BIN=$(command -v corepack 2>/dev/null || true)
  if [ -z "$COREPACK_BIN" ]; then return 1; fi
  case "$BIN_ROOT" in
    */bin) NPM_PREFIX=\${BIN_ROOT%/bin} ;;
    *) NPM_PREFIX="$DATA_HOME/codex-orchestrator/npm" ;;
  esac
  COREPACK_HOME="$NPM_PREFIX/lib/codex-orchestrator/corepack"
  space_gate "Corepack npm" "$COREPACK_HOME" 2147483648 10000 "\${TMPDIR:-/tmp}" 536870912 128 || return 1
  NPM_SHIM_TMP=$(mktemp "\${TMPDIR:-/tmp}/npm.shim.XXXXXX")
  "$PYTHON" - "$NPM_SHIM_TMP" "$COREPACK_BIN" "$COREPACK_HOME" "$NPM_PREFIX" <<'PY'
import os
import shlex
import sys

path, corepack, corepack_home, prefix = sys.argv[1:5]
with open(path, "w", encoding="utf-8") as fh:
    fh.write("#!/bin/sh\\n")
    fh.write(f"export COREPACK_HOME={shlex.quote(corepack_home)}\\n")
    fh.write(f"export npm_config_prefix={shlex.quote(prefix)}\\n")
    fh.write(f'exec {shlex.quote(corepack)} npm@10.9.2 "$@"\\n')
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
  NODE_VERSION=$(printf '%s\n' "$NODE_VERSION" | head -n 1)
  NPM_VERSION=$(printf '%s\n' "$NPM_VERSION" | head -n 1)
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
  printf '%s\n' "$CACHED_CLI"
}

# Node.js/npm are optional: with npm the pinned Claude CLI installs through
# its npm package, without it cxx fetches the same native binary straight from
# the registry (e.g. XCP-ng dom0, whose OS has no Node.js >= 22).
claude_prerequisites_unavailable() {
  ui_warn "clx" "prerequisites" "" "$1; using the native Claude CLI"
}

ensure_claude_prerequisites() {
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    read_claude_prerequisite_versions; then
    ui_ok "clx" "prerequisites" "$NODE_VERSION / npm $NPM_VERSION" "ready"
    return 0
  fi

  ui_progress "clx" "prerequisites" "" "preparing Node.js + npm"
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
  ui_ok "clx" "prerequisites" "$NODE_VERSION / npm $NPM_VERSION" "ready"
}

bootstrap_host() {
  HOST_BOOT_FAILED=0

  ui_progress "cxx" "maintenance" "" "scheduling"
  : > "$STEP_LOG"
  # cxx 0.9.82+: a nightly line only on auto-update hosts; otherwise none.
  if "$TARGET_BIN" cron install --minimal >"$STEP_LOG" 2>&1; then
    ui_ok "cxx" "maintenance" "" "nightly if auto-update"
  else
    SCHEDULE_FAILED=1
    ui_fail "cxx" "maintenance schedule" "" "could not be installed"
    show_step_log
    HOST_BOOT_FAILED=1
  fi

  ui_progress "cxx" "engine maintenance" "" "updating CLIs + syncing configuration…"
  : > "$STEP_LOG"
  if "$TARGET_BIN" cron run --minimal >"$STEP_LOG" 2>&1; then
    ui_ok "cxx" "engine maintenance" "" "completed"
  else
    MAINTENANCE_FAILED=1
    ui_fail "cxx" "engine maintenance" "" "did not finish; see the cause below"
    show_step_log
    HOST_BOOT_FAILED=1
  fi

  [ "$HOST_BOOT_FAILED" = "0" ]
}

verify_engine_cli() {
  BOOT_NAME=$1
  BOOT_CLI=$2
  BOOT_CLI_BIN=$(command -v "$BOOT_CLI" 2>/dev/null || true)
  if [ -z "$BOOT_CLI_BIN" ]; then
    BOOT_CLI_BIN=$(cached_engine_cli "$BOOT_NAME" || true)
  fi
  if [ -z "$BOOT_CLI_BIN" ]; then
    ui_fail "$BOOT_NAME" "$BOOT_CLI" "" "command unavailable after bootstrap"
    return 1
  fi
  if ! BOOT_VERSION=$("$BOOT_CLI_BIN" --version 2>/dev/null) || [ -z "$BOOT_VERSION" ]; then
    ui_fail "$BOOT_NAME" "$BOOT_CLI" "" "version check failed"
    return 1
  fi
  BOOT_VERSION=$(printf '%s\n' "$BOOT_VERSION" | head -n 1)
  # Availability is independent of the update/configuration-sync outcome.
  ui_ok "$BOOT_NAME" "$BOOT_CLI" "$BOOT_VERSION" "available"
}

BIN_ROOT="$BIN_DIR"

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
PATH="$BIN_ROOT:\${PATH:-}"
export PATH
ui_header
${ipBindingNotice ? 'ip_binding_notice\n' : ''}BIN_TMP=$(mktemp "\${TMPDIR:-/tmp}/cxx.bin.XXXXXX")
STEP_LOG=$(mktemp "\${TMPDIR:-/tmp}/cxx.install.XXXXXX")
if [ "$HAS_CODEX" = "1" ]; then
  CODEX_BUNDLE=$(mktemp "\${TMPDIR:-/tmp}/cdx.config.XXXXXX")
fi
if [ "$HAS_CLAUDE" = "1" ]; then
  CLAUDE_BUNDLE=$(mktemp "\${TMPDIR:-/tmp}/clx.config.XXXXXX")
fi
if [ "$HAS_GROK" = "1" ]; then
  GROK_BUNDLE=$(mktemp "\${TMPDIR:-/tmp}/cgx.config.XXXXXX")
fi
if [ "$HAS_KIMI" = "1" ]; then
  KIMI_BUNDLE=$(mktemp "\${TMPDIR:-/tmp}/ckx.config.XXXXXX")
fi


ui_progress "cxx" "config" "" "fetching enabled engines…"
if [ "$HAS_CODEX" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \\
    -H "X-API-Key: $HOST_API_KEY" \\
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \\
    "$BASE_URL/wrapper/v2/config?engine=codex" \\
    -o "$CODEX_BUNDLE"
fi
if [ "$HAS_CLAUDE" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \\
    -H "X-API-Key: $HOST_API_KEY" \\
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \\
    "$BASE_URL/wrapper/v2/config?engine=claude" \\
    -o "$CLAUDE_BUNDLE"
fi
if [ "$HAS_GROK" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \\
    -H "X-API-Key: $HOST_API_KEY" \\
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \\
    "$BASE_URL/wrapper/v2/config?engine=grok" \\
    -o "$GROK_BUNDLE"
fi
if [ "$HAS_KIMI" = "1" ]; then
  curl $CURL_INSECURE_FLAG -fsSL \\
    -H "X-API-Key: $HOST_API_KEY" \\
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \\
    "$BASE_URL/wrapper/v2/config?engine=kimi" \\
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
PY
)
eval "$PY_OUT"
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
    ui_ok "cxx" "relic" "$relic" "removed $label wrapper"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    sudo rm -f "$relic"
    ui_ok "cxx" "relic" "$relic" "removed $label wrapper via sudo"
  else
    ui_warn "cxx" "relic" "$relic" "$label wrapper remains"
    ui_hint "Remove it with: sudo rm -f $relic"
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

ui_progress "cxx" "wrapper" "" "installing…"
SKIP_DOWNLOAD=0
if [ -x "$TARGET_BIN" ] && [ ! -L "$TARGET_BIN" ]; then
  EXISTING_SHA=$(sha256_file "$TARGET_BIN" || true)
  if [ "$EXISTING_SHA" = "$BINARY_SHA256" ]; then
    SKIP_DOWNLOAD=1
  fi
fi

if [ "$SKIP_DOWNLOAD" = "0" ]; then
  space_gate "cxx download" "\${TMPDIR:-/tmp}" 536870912 128 "$BIN_ROOT" 536870912 128
  curl $CURL_INSECURE_FLAG -fsSL \\
    -H "X-API-Key: $HOST_API_KEY" \\
    -H "X-Wrapper-Platform: $WRAPPER_PLATFORM" \\
    "$BINARY_URL" \\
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
ui_ok "cxx" "wrapper" "$WRAPPER_VERSION" "ready"
exec 9>&-

# New wrappers install native names without replacing provider binaries. Older
# served wrappers may remain during the API-first part of a rolling upgrade.
if [ "$NATIVE_ENTRY_SUPPORTED" = "1" ]; then
  if "$TARGET_BIN" native-entry install >"$STEP_LOG" 2>&1; then
    ui_ok "cxx" "native commands" "" "managed starts prepared"
    ui_hint "Open a new shell to activate native commands; cdx, clx, cgx and ckx remain available."
  else
    ui_warn "cxx" "native commands" "retry: cxx native-entry install" "integration not prepared"
    INSTALL_FAILED=1
  fi
fi

if [ "$HAS_CODEX" = "1" ] && [ -n "$ORIGINAL_CODEX_BIN" ] && [ "$ORIGINAL_CODEX_BIN" != "$BIN_ROOT/cdx" ]; then
  ui_warn "cdx" "PATH" "$ORIGINAL_CODEX_BIN" "expected $BIN_ROOT/cdx"
  ui_hint "Refresh the parent shell: hash -r; or run directly: $BIN_ROOT/cdx run"
fi
if [ "$HAS_CLAUDE" = "1" ] && [ -n "$ORIGINAL_CLAUDE_BIN" ] && [ "$ORIGINAL_CLAUDE_BIN" != "$BIN_ROOT/clx" ]; then
  ui_warn "clx" "PATH" "$ORIGINAL_CLAUDE_BIN" "expected $BIN_ROOT/clx"
  ui_hint "Refresh the parent shell: hash -r; or run directly: $BIN_ROOT/clx run"
fi
if [ "$HAS_GROK" = "1" ] && [ -n "$ORIGINAL_GROK_BIN" ] && [ "$ORIGINAL_GROK_BIN" != "$BIN_ROOT/cgx" ]; then
  ui_warn "cgx" "PATH" "$ORIGINAL_GROK_BIN" "expected $BIN_ROOT/cgx"
  ui_hint "Refresh the parent shell: hash -r; or run directly: $BIN_ROOT/cgx run"
fi
if [ "$HAS_KIMI" = "1" ] && [ -n "$ORIGINAL_KIMI_BIN" ] && [ "$ORIGINAL_KIMI_BIN" != "$BIN_ROOT/ckx" ]; then
  ui_warn "ckx" "PATH" "$ORIGINAL_KIMI_BIN" "expected $BIN_ROOT/ckx"
  ui_hint "Refresh the parent shell: hash -r; or run directly: $BIN_ROOT/ckx run"
fi

# One credentialed sync per engine so the host holds canonical auth before
# the operator's first run. Non-fatal: the operator can retry explicitly, so a
# failure is a warning and never turns READY into INCOMPLETE.
sync_engine() {
  SYNC_NAME=$1
  : > "$STEP_LOG"
  if command -v timeout >/dev/null 2>&1; then
    set -- timeout 60 "$BIN_ROOT/$SYNC_NAME"
  else
    set -- "$BIN_ROOT/$SYNC_NAME"
  fi
  if "$@" --allow-concurrent-sync sync </dev/null >"$STEP_LOG" 2>&1; then
    ui_ok "$SYNC_NAME" "sync" "" "credentials synced"
  else
    ui_warn "$SYNC_NAME" "sync" "retry: $SYNC_NAME sync" "credential sync did not finish; run the retry command to check its outcome"
  fi
}

if ! bootstrap_host; then INSTALL_FAILED=1; fi
if [ "$HAS_CODEX" = "1" ] && ! verify_engine_cli "cdx" "codex"; then INSTALL_FAILED=1; fi
if [ "$HAS_CLAUDE" = "1" ] && ! verify_engine_cli "clx" "claude"; then INSTALL_FAILED=1; fi
if [ "$HAS_GROK" = "1" ] && ! verify_engine_cli "cgx" "grok"; then INSTALL_FAILED=1; fi
if [ "$HAS_KIMI" = "1" ] && ! verify_engine_cli "ckx" "kimi"; then INSTALL_FAILED=1; fi
# \`cxx cron run\` above already installed the background worker service.
if [ "$INSTALL_FAILED" = "0" ]; then
  if [ "$HAS_CODEX" = "1" ]; then sync_engine cdx; fi
  if [ "$HAS_CLAUDE" = "1" ]; then sync_engine clx; fi
  if [ "$HAS_GROK" = "1" ]; then sync_engine cgx; fi
  if [ "$HAS_KIMI" = "1" ]; then sync_engine ckx; fi
fi`;
}

/**
 * The checks shared by the credential-free installer launcher and the full
 * installer. Callers provide BIN_ROOT, NAME, INSTALL_WITH_SUDO and a
 * `ui_fail ENGINE TOPIC DETAIL MESSAGE` function; `preflight_checks` reports
 * every problem and leaves the verdict in PREFLIGHT_FAILED.
 */
function preflightFunctions(): string {
  return `ensure_bin_root() {
  if mkdir -p "$BIN_ROOT" 2>/dev/null && [ -w "$BIN_ROOT" ]; then
    return 0
  fi
  if [ -d "$BIN_ROOT" ] && [ -w "$BIN_ROOT" ]; then
    return 0
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    sudo mkdir -p "$BIN_ROOT" || return 1
    INSTALL_WITH_SUDO=1
    return 0
  fi
  return 1
}

# TrueNAS detection. VERIFIED (source reading): the TrueNAS middleware itself
# reads /data/manifest.json and its "version" key (middlewared/utils/__init__.py),
# so a readable manifest with that key marks SCALE / Community Edition (Debian,
# Linux). /etc/version is deliberately not used on SCALE (existence unverified).
# ASSUMED, never run on hardware: TrueNAS CORE (FreeBSD) leaves a "TrueNAS-*" or
# "FreeNAS-*" string in /etc/version and ships /usr/local/bin/midclt. pfSense is
# excluded first, so its messages stay exactly as they were. TRUENAS_MANIFEST is
# a test hook for the manifest location.
detect_truenas() {
  TRUENAS_KIND=
  case "$PLATFORM_OS" in
    linux)
      if [ -r "$TRUENAS_MANIFEST" ] && grep '"version"' "$TRUENAS_MANIFEST" >/dev/null 2>&1; then
        TRUENAS_KIND=scale
      fi ;;
    freebsd)
      if [ "$(cat /etc/product_name 2>/dev/null || true)" = pfSense ]; then return 0; fi
      case "$(cat /etc/version 2>/dev/null || true)" in
        TrueNAS-*|FreeNAS-*) TRUENAS_KIND=core ;;
        *) if [ -x /usr/local/bin/midclt ]; then TRUENAS_KIND=core; fi ;;
      esac ;;
  esac
}

# truenas_probe DIR [sudo]: write a throwaway script into DIR and run it.
# Returns 0 when it ran, 1 when DIR is not writable (read-only mount or
# permissions), 2 when the write worked but the script cannot execute (noexec
# mount). Only a real write and exec is trusted: mkdir -p on an existing
# directory succeeds even on a read-only filesystem.
truenas_probe() {
  probe_file="$1/.cxx-probe.$$"
  if [ "\${2:-}" = sudo ]; then
    sudo -n sh -c 'printf "#!/bin/sh\\nexit 0\\n" > "$1" && chmod 755 "$1"' sh "$probe_file" >/dev/null 2>&1 || return 1
  else
    { printf '#!/bin/sh\\nexit 0\\n' > "$probe_file" && chmod 755 "$probe_file"; } 2>/dev/null || { rm -f "$probe_file" 2>/dev/null || true; return 1; }
  fi
  probe_rc=0
  "$probe_file" >/dev/null 2>&1 || probe_rc=2
  if [ "\${2:-}" = sudo ]; then sudo -n rm -f "$probe_file" >/dev/null 2>&1 || true; else rm -f "$probe_file" 2>/dev/null || true; fi
  return "$probe_rc"
}

# The nearest ancestor of PATH that exists, so a not-yet-created ~/.cxx is
# judged by the mount it will be created on.
truenas_existing_dir() {
  tdir=$1
  while [ ! -d "$tdir" ]; do
    tparent=$(dirname "$tdir")
    if [ "$tparent" = "$tdir" ]; then break; fi
    tdir=$tparent
  done
  printf '%s\\n' "$tdir"
}

# TrueNAS SCALE keeps /usr and /opt read-only and mounts /home noexec, so the
# default BIN_DIR and a ~/.cxx under /home fail late. Check both up front.
truenas_preflight() {
  truenas_ready=0
  truenas_rc=1
  truenas_sudo_rc=
  TRUENAS_FIX="run as root with BIN_DIR=/root/.local/bin, or set BIN_DIR to a directory on a data-pool dataset with Exec enabled"
  if mkdir -p "$BIN_ROOT" 2>/dev/null; then
    truenas_rc=0
    truenas_probe "$BIN_ROOT" || truenas_rc=$?
    if [ "$truenas_rc" = 0 ]; then truenas_ready=1; fi
  fi
  if [ "$truenas_ready" = 0 ] && [ "$truenas_rc" = 1 ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    if sudo -n mkdir -p "$BIN_ROOT" 2>/dev/null; then
      truenas_sudo_rc=0
      truenas_probe "$BIN_ROOT" sudo || truenas_sudo_rc=$?
      if [ "$truenas_sudo_rc" = 0 ]; then truenas_ready=1; INSTALL_WITH_SUDO=1; fi
    fi
  fi
  if [ "$truenas_ready" = 0 ]; then
    if [ "\${truenas_sudo_rc:-$truenas_rc}" = 2 ]; then
      ui_fail "cxx" "preflight" "$TRUENAS_FIX" "$BIN_ROOT is mounted noexec on TrueNAS SCALE"
    else
      ui_fail "cxx" "preflight" "$TRUENAS_FIX" "$BIN_ROOT is read-only or not writable on TrueNAS SCALE"
    fi
    PREFLIGHT_FAILED=1
  fi
  truenas_home_rc=0
  truenas_probe "$(truenas_existing_dir "\${HOME:-/nonexistent}/.cxx")" || truenas_home_rc=$?
  if [ "$truenas_home_rc" != 0 ]; then
    ui_fail "cxx" "preflight" "run as root (HOME=/root allows exec), or use a home directory on a data-pool dataset with Exec enabled; /home is mounted noexec on SCALE" "engine binaries under \${HOME:-/nonexistent}/.cxx cannot run: the home is not writable or is on a noexec mount"
    PREFLIGHT_FAILED=1
  fi
  if [ "$PREFLIGHT_FAILED" = "0" ] && command -v ui_warn >/dev/null 2>&1; then
    ui_warn "cxx" "TrueNAS upgrade" "after an upgrade run: cxx cron install" "cron and linger state is recreated empty by a TrueNAS upgrade"
  fi
}

# Everything the installer cannot work around, checked before the header card
# so a doomed run stops on one line per problem instead of halfway through.
preflight_checks() {
  PREFLIGHT_FAILED=0
  PLATFORM_OS=$(uname -s 2>/dev/null || true)
  PLATFORM_ARCH=$(uname -m 2>/dev/null || true)
  case "$PLATFORM_OS" in
    Darwin|darwin) PLATFORM_OS=darwin ;;
    Linux|linux) PLATFORM_OS=linux ;;
    FreeBSD) PLATFORM_OS=freebsd ;;
    *) ui_fail "cxx" "preflight" "Use Linux, macOS, or the pfSense CE Codex pilot" "Unsupported operating system: $PLATFORM_OS"; PREFLIGHT_FAILED=1 ;;
  esac
  case "$PLATFORM_ARCH" in
    x86_64|amd64) PLATFORM_ARCH=amd64 ;;
    arm64|aarch64) PLATFORM_ARCH=arm64 ;;
    *) ui_fail "cxx" "preflight" "Use an amd64 or arm64 host" "Unsupported architecture: $PLATFORM_ARCH"; PREFLIGHT_FAILED=1 ;;
  esac
  if [ "$PREFLIGHT_FAILED" = "1" ]; then return; fi
  # A Rosetta (x86_64-translated) shell on Apple Silicon reports x86_64. Install
  # the native arm64 build: the x64 Claude Code build needs AVX, which Rosetta
  # does not emulate. sysctl.proc_translated is absent on Intel Macs.
  if [ "$PLATFORM_OS" = darwin ] && [ "$PLATFORM_ARCH" = amd64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    PLATFORM_ARCH=arm64
  fi
  WRAPPER_PLATFORM="$PLATFORM_OS-$PLATFORM_ARCH"
  PYTHON=python3
  TRUENAS_MANIFEST=\${TRUENAS_MANIFEST:-/data/manifest.json}
  # Test hook: the macOS python3 that is only an Xcode Command Line Tools stub.
  MACOS_STUB_PYTHON=\${MACOS_STUB_PYTHON:-/usr/bin/python3}
  detect_truenas
  if [ "$PLATFORM_OS" = freebsd ]; then
    if [ "$TRUENAS_KIND" = core ]; then
      ui_fail "cxx" "preflight" "Use TrueNAS SCALE (Linux) or another host; see docs/truenas-scale.md" "TrueNAS CORE is not supported (FreeBSD: no Claude build, release train closed)"
      PREFLIGHT_FAILED=1
      return
    fi
    # Before the version and ABI test, so every pfSense release gets this answer.
    if [ "\${HAS_CLAUDE:-0}" = 1 ]; then
      if [ "$(cat /etc/product_name 2>/dev/null || true)" = pfSense ]; then
        ui_fail "cxx" "preflight" "Anthropic publishes no FreeBSD build and pfSense ships no Linux emulation. Run clx on a Linux host or VM and manage this firewall over SSH. Only Codex is supported here (pfSense CE pilot)." "Claude Code is not available on pfSense"
      else
        ui_fail "cxx" "preflight" "Anthropic publishes no FreeBSD build of Claude Code. Run clx on a Linux or macOS host or VM." "Claude Code is not available on FreeBSD"
      fi
      PREFLIGHT_FAILED=1
      return
    fi
    if [ "$WRAPPER_PLATFORM" != freebsd-amd64 ] || [ "$(cat /etc/product_name 2>/dev/null || true)" != pfSense ] || [ "$(cat /etc/version 2>/dev/null || true)" != 2.9.0-RELEASE ] || [ "$(sysctl -n kern.osreldate)" != 1600018 ]; then
      ui_fail "cxx" "preflight" "Tested on pfSense CE 2.9.0 amd64, OSVERSION 1600018" "Unsupported FreeBSD appliance or ABI"
      PREFLIGHT_FAILED=1
      return
    fi
    if [ "$PFSENSE_CODEX_ONLY" != 1 ]; then
      ui_fail "cxx" "preflight" "Assign only Codex to this pilot host" "Unsupported engine assignment on pfSense"
      PREFLIGHT_FAILED=1
      return
    fi
    if ! command -v python3 >/dev/null 2>&1; then PYTHON=/usr/local/bin/python3.11; fi
  fi
  if ! command -v "$PYTHON" >/dev/null 2>&1; then
    ui_fail "cxx" "preflight" "install it: apt-get install python3 | dnf install python3 | apk add python3 | brew install python3" "python3 is required"
    PREFLIGHT_FAILED=1
  elif [ "$PLATFORM_OS" = darwin ]; then
    # Without the Command Line Tools /usr/bin/python3 only offers to install
    # them, so it is not run until xcode-select finds them.
    if [ "$(command -v "$PYTHON")" = "$MACOS_STUB_PYTHON" ] && ! xcode-select -p >/dev/null 2>&1 </dev/null; then
      ui_fail "cxx" "preflight" "install the Command Line Tools: xcode-select --install (or brew install python3)" "python3 is only the Xcode Command Line Tools stub"
      PREFLIGHT_FAILED=1
    elif ! "$PYTHON" -c 'import sys' >/dev/null 2>&1 </dev/null; then
      ui_fail "cxx" "preflight" "install a working python3: xcode-select --install | brew install python3" "python3 does not run"
      PREFLIGHT_FAILED=1
    fi
  fi
  if ! command -v curl >/dev/null 2>&1; then
    ui_fail "cxx" "preflight" "install it: apt-get install curl | dnf install curl | apk add curl | brew install curl" "curl is required"
    PREFLIGHT_FAILED=1
  fi
  if [ "$TRUENAS_KIND" = scale ]; then
    truenas_preflight
  else
    if ! ensure_bin_root; then
      ui_fail "cxx" "preflight" "Cannot install $NAME into $BIN_ROOT: re-run the pipe into 'sudo sh', allow passwordless sudo, or set BIN_DIR=$HOME/.local/bin for a per-user install" "$BIN_ROOT is not writable and sudo -n is unavailable"
      PREFLIGHT_FAILED=1
    fi
  fi
}`;
}

/**
 * What `GET /install/:token` serves: a launcher that carries no credential
 * and consumes nothing. It runs the installer preflight locally and only then
 * claims the single-use installer with `POST <installUrl>`, which emits the
 * full script (host API key included). A missing prerequisite therefore
 * leaves the token usable for a plain re-run of the same command.
 */
export function buildInstallerLauncherScript(opts: {
  fqdn: string;
  engine: Engine;
  installUrl: string;
  enginesList?: Engine[];
  allowInsecure?: boolean;
}): string {
  return `#!/bin/sh
# Codex Orchestrator installer launcher for ${binaryName(opts.engine)}.
# Generated for host ${commentValue(opts.fqdn)}.
# Carries no credentials: it checks prerequisites, then claims the single-use
# installer with a POST and runs it. A failed check leaves the installer unused.
set -eu

${shellArgumentGuard()}

INSTALL_URL=${shellQuote(opts.installUrl)}
PFSENSE_CODEX_ONLY=${opts.engine === ENGINE_CODEX && (opts.enginesList ?? []).every((e) => e === ENGINE_CODEX) ? '1' : '0'}
HAS_CLAUDE=${opts.engine === ENGINE_CLAUDE || (opts.enginesList ?? []).includes(ENGINE_CLAUDE) ? '1' : '0'}
NAME=${shellQuote(binaryName(opts.engine))}
CODEX_INSTALL_CURL_INSECURE=\${CODEX_INSTALL_CURL_INSECURE:-${opts.allowInsecure ? '1' : '0'}}
BIN_DIR=\${BIN_DIR:-/usr/local/bin}
BIN_ROOT=$BIN_DIR
INSTALL_WITH_SUDO=0
STAGE_FILE=

ui_fail() {
  printf '%s %s: %s\\n' "$1" "$2" "$4" >&2
  if [ -n "$3" ]; then printf '  %s\\n' "$3" >&2; fi
}

${preflightFunctions()}

# Invoked indirectly by the EXIT trap below.
# shellcheck disable=SC2329
launcher_cleanup() {
  if [ -n "$STAGE_FILE" ]; then rm -f "$STAGE_FILE"; fi
}

# Everything runs from main, so the whole launcher is read before any child
# can touch stdin (usually the curl pipe).
main() {
  preflight_checks
  if [ "$PREFLIGHT_FAILED" = "1" ]; then
    printf '%s\\n' "The single-use installer was NOT consumed. Fix the above, then re-run the same command." >&2
    exit 1
  fi
  : "$INSTALL_WITH_SUDO"
  CURL_INSECURE_FLAG=
  if [ "$CODEX_INSTALL_CURL_INSECURE" = "1" ]; then
    CURL_INSECURE_FLAG=-k
    printf '%s\\n' 'Warning: TLS certificate verification is disabled (CODEX_INSTALL_CURL_INSECURE=1). Set it to 0 and use a trusted certificate to restore verification.' >&2
  fi
  trap launcher_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # mktemp creates the file 0600; it holds the host API key until exit.
  STAGE_FILE=$(mktemp "\${TMPDIR:-/tmp}/cxx.installer.XXXXXX")
  if ! curl $CURL_INSECURE_FLAG -fsSL -X POST "$INSTALL_URL" -o "$STAGE_FILE"; then
    printf '%s\\n' "Could not claim the installer at $INSTALL_URL. If it now reports already used, mint a fresh installer." >&2
    exit 1
  fi
  STAGE_STATUS=0
  sh "$STAGE_FILE" || STAGE_STATUS=$?
  exit "$STAGE_STATUS"
}

main "$@"
`;
}

function binaryName(engine: Engine): string {
  return ENGINE_COMMANDS[engine];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function commentValue(value: string): string {
  return value.replace(/[\r\n]/g, ' ').trim();
}

/** Minimal gate used before the downloaded Go wrapper can enforce installspace. */
function installSpaceFunctions(): string {
  return `bootstrap_space() {
  # Config responses are small. Budget the large binary only when its checksum
  # differs, after metadata has identified whether a download is necessary.
  set -- "cxx bootstrap" "\${TMPDIR:-/tmp}" 1048576 32 "$BIN_ROOT" 1048576 32 "$HOME/.cxx" 1048576 32
  if [ "$HAS_CODEX" = "1" ]; then set -- "$@" "$(dirname "$CODEX_CONFIG_PATH")" 1048576 32; fi
  if [ "$HAS_CLAUDE" = "1" ]; then set -- "$@" "$(dirname "$CLAUDE_CONFIG_PATH")" 1048576 32; fi
  if [ "$HAS_GROK" = "1" ]; then set -- "$@" "$(dirname "$GROK_CONFIG_PATH")" 1048576 32; fi
  space_gate "$@"
}

space_check() {
  "$PYTHON" - "$@" <<'PY_INSTALL_SPACE'
import os, sys
component = sys.argv[1]
groups = {}
try:
    args = sys.argv[2:]
    if len(args) % 3:
        raise ValueError("invalid space budget")
    for i in range(0, len(args), 3):
        target, size, inodes = args[i:i+3]
        path = os.path.abspath(target)
        while True:
            try:
                stat = os.stat(path)
                break
            except FileNotFoundError:
                parent = os.path.dirname(path)
                if parent == path:
                    raise
                path = parent
        if not os.path.isdir(path):
            path = os.path.dirname(path)
            stat = os.stat(path)
        fs = os.statvfs(path)
        g = groups.setdefault(stat.st_dev, [target, 0, 0, fs.f_bavail * (fs.f_frsize or fs.f_bsize), fs.f_favail, fs.f_files > 0])
        g[1] += int(size)
        g[2] += int(inodes)
        g[3] = min(g[3], fs.f_bavail * (fs.f_frsize or fs.f_bsize))
        g[4] = min(g[4], fs.f_favail)
    for target, size, inodes, free, ifree, iknown in groups.values():
        needed = size + max(128 * 1024 * 1024, size // 10)
        if free < needed or (iknown and ifree < inodes):
            print(f"{component}: insufficient space at {target}: need {(needed + 1048575) // 1048576} MiB, available {free // 1048576} MiB; inodes need {inodes}, available {ifree}", file=sys.stderr)
            sys.exit(73)
except (OSError, ValueError) as err:
    print(f"{component}: cannot measure install space: {err}", file=sys.stderr)
    sys.exit(74)
PY_INSTALL_SPACE
}

space_gate() {
  SPACE_STATUS=0
  space_check "$@" || SPACE_STATUS=$?
  if [ "$SPACE_STATUS" = "0" ]; then return 0; fi
  if [ "$SPACE_STATUS" != "73" ]; then return "$SPACE_STATUS"; fi
  # Before cxx is installed no old stage can be proven inactive. Only this
  # invocation's temporary files are owned, and those are still needed.
  printf '%s\\n' "$1: cleanup attempted; no eligible owned bootstrap artifacts" >&2
  space_check "$@"
}`;
}
