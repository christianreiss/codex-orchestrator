bootstrap_space() {
  # Config responses are small. Budget the large binary only when its checksum
  # differs, after metadata has identified whether a download is necessary.
  set -- "cxx bootstrap" "${TMPDIR:-/tmp}" 1048576 32 "$BIN_ROOT" 1048576 32 "$HOME/.cxx" 1048576 32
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
  printf '%s\n' "$1: cleanup attempted; no eligible owned bootstrap artifacts" >&2
  space_check "$@"
}
