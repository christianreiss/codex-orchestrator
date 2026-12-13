BIN_DIR=${BIN_DIR:-/usr/local/bin}
BIN_ROOT=$BIN_DIR
INSTALL_WITH_SUDO=0
STAGE_FILE=

ui_fail() {
  printf '%s %s: %s\n' "$1" "$2" "$4" >&2
  if [ -n "$3" ]; then printf '  %s\n' "$3" >&2; fi
}

#@preflight_functions@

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
    printf '%s\n' "The single-use installer was NOT consumed. Fix the above, then re-run the same command." >&2
    exit 1
  fi
  : "$INSTALL_WITH_SUDO"
  CURL_INSECURE_FLAG=
  if [ "$CODEX_INSTALL_CURL_INSECURE" = "1" ]; then
    CURL_INSECURE_FLAG=-k
    printf '%s\n' 'Warning: TLS certificate verification is disabled (CODEX_INSTALL_CURL_INSECURE=1). Set it to 0 and use a trusted certificate to restore verification.' >&2
  fi
  trap launcher_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # mktemp creates the file 0600; it holds the host API key until exit.
  STAGE_FILE=$(mktemp "${TMPDIR:-/tmp}/cxx.installer.XXXXXX")
  if ! curl $CURL_INSECURE_FLAG -fsSL -X POST "$INSTALL_URL" -o "$STAGE_FILE"; then
    printf '%s\n' "Could not claim the installer at $INSTALL_URL. If it now reports already used, mint a fresh installer." >&2
    exit 1
  fi
  STAGE_STATUS=0
  sh "$STAGE_FILE" || STAGE_STATUS=$?
  exit "$STAGE_STATUS"
}

main "$@"
