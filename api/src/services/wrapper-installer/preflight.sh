ensure_bin_root() {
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
  if [ "${2:-}" = sudo ]; then
    sudo -n sh -c 'printf "#!/bin/sh\nexit 0\n" > "$1" && chmod 755 "$1"' sh "$probe_file" >/dev/null 2>&1 || return 1
  else
    { printf '#!/bin/sh\nexit 0\n' > "$probe_file" && chmod 755 "$probe_file"; } 2>/dev/null || { rm -f "$probe_file" 2>/dev/null || true; return 1; }
  fi
  probe_rc=0
  "$probe_file" >/dev/null 2>&1 || probe_rc=2
  if [ "${2:-}" = sudo ]; then sudo -n rm -f "$probe_file" >/dev/null 2>&1 || true; else rm -f "$probe_file" 2>/dev/null || true; fi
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
  printf '%s\n' "$tdir"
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
    if [ "${truenas_sudo_rc:-$truenas_rc}" = 2 ]; then
      ui_fail "cxx" "preflight" "$TRUENAS_FIX" "$BIN_ROOT is mounted noexec on TrueNAS SCALE"
    else
      ui_fail "cxx" "preflight" "$TRUENAS_FIX" "$BIN_ROOT is read-only or not writable on TrueNAS SCALE"
    fi
    PREFLIGHT_FAILED=1
  fi
  truenas_home_rc=0
  truenas_probe "$(truenas_existing_dir "${HOME:-/nonexistent}/.cxx")" || truenas_home_rc=$?
  if [ "$truenas_home_rc" != 0 ]; then
    ui_fail "cxx" "preflight" "run as root (HOME=/root allows exec), or use a home directory on a data-pool dataset with Exec enabled; /home is mounted noexec on SCALE" "engine binaries under ${HOME:-/nonexistent}/.cxx cannot run: the home is not writable or is on a noexec mount"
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
  TRUENAS_MANIFEST=${TRUENAS_MANIFEST:-/data/manifest.json}
  # Test hook: the macOS python3 that is only an Xcode Command Line Tools stub.
  MACOS_STUB_PYTHON=${MACOS_STUB_PYTHON:-/usr/bin/python3}
  detect_truenas
  if [ "$PLATFORM_OS" = freebsd ]; then
    if [ "$TRUENAS_KIND" = core ]; then
      ui_fail "cxx" "preflight" "Use TrueNAS SCALE (Linux) or another host; see docs/truenas-scale.md" "TrueNAS CORE is not supported (FreeBSD: no Claude build, release train closed)"
      PREFLIGHT_FAILED=1
      return
    fi
    # Before the version and ABI test, so every pfSense release gets this answer.
    if [ "${HAS_CLAUDE:-0}" = 1 ]; then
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
}
