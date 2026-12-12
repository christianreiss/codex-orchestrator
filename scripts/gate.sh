#!/usr/bin/env bash
# The fast checks CI runs, for the suites a change touches. Run it before a push
# to main; .githooks/pre-push does that by itself once it is enabled.
set -uo pipefail

# Git exports GIT_DIR and friends to hooks. Tests below create repositories of
# their own, and with these set they would commit into this one.
# shellcheck disable=SC2046 # a list of variable names
unset $(git rev-parse --local-env-vars)

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
export PYTHONDONTWRITEBYTECODE=1

usage() {
  cat <<'USAGE'
Usage: scripts/gate.sh [--all | BASE]

Run the fast checks for every suite whose paths changed since BASE, with
uncommitted and untracked files. BASE defaults to the merge base with
origin/main. .github/ci-paths.json maps paths to suites, for CI as well.

  --all       Check every suite.
  -h, --help  Show this help.

All checks run even if one fails. Exit codes: 0 passed, 1 failed, 2 usage.
The complete tests, the browser tests, the real-MySQL tier, the race detector,
Android and the website run in CI only.

  git config core.hooksPath .githooks    # run this before every push to main
USAGE
}

base=""
case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  --all) ;;
  -*) usage >&2; exit 2 ;;
  "") base="$(git merge-base HEAD origin/main 2>/dev/null)" || base="" ;;
  *) base="$(git rev-parse -q --verify "$1^{commit}")" || { echo "[gate] unknown commit: $1" >&2; exit 2; } ;;
esac
[[ $# -le 1 ]] || { usage >&2; exit 2; }

selected="$(python3 scripts/changed-suites.py ${base:+"$base"})" || exit 1
mapfile -t suites < <(printf '%s' "$selected" | sed '/^$/d')

# A clean checkout of one commit gives one answer, so pushing the same commit to
# a second remote does not repeat the work.
passed_file="$(git rev-parse --git-path gate-passed)"
head="$(git rev-parse HEAD)"
clean=0
[[ -n "$(git status --porcelain)" ]] || clean=1

log="$(mktemp)"
trap 'rm -f "$log"' EXIT
failed=()
check() { # NAME DIRECTORY COMMAND...
  local name="$1" dir="$2" started=$SECONDS
  shift 2
  if (cd "$dir" && "$@") >"$log" 2>&1; then
    printf '[gate] ok    %s (%ss)\n' "$name" $((SECONDS - started))
  else
    printf '[gate] FAIL  %s (%ss): cd %s && %s\n' "$name" $((SECONDS - started)) "$dir" "$*"
    # Linters print far more warnings than errors, so show the errors first.
    { grep -nE '(^|[^[:alpha:]])(error|Error|FAIL|not ok)([^[:alpha:]]|$)' "$log" | head -n 20; echo ...; tail -n 40 "$log"; } |
      sed 's/^/    /'
    failed+=("$name")
  fi
}
has_packages() { # DIRECTORY
  [[ -d "$1/node_modules" ]] && return 0
  printf '[gate] FAIL  %s: packages missing, run: npm ci --prefix %s\n' "$1" "$1"
  failed+=("$1")
  return 1
}

gate_api() {
  has_packages api || return 0
  check "api types" api npm run typecheck
  check "api lint" api npm run lint
  check "api build" api npm run build
  # The guards that hold code, docs and the other trees against each other.
  check "api guards" api npx vitest run \
    test/unit/contract test/unit/ops coverage parity truth liveness docs-
}
gate_frontend() {
  has_packages frontend || return 0
  check "frontend check" frontend npm run check
  check "frontend build" frontend npx vite build
}
gate_wrappers() {
  check "wrappers format" wrappers make fmt-check
  check "wrappers vet" wrappers make vet
  check "wrappers lint" wrappers make lint
}
gate_runner() {
  # Same Python and pins as CI, without installing anything into the system.
  local -a python=(uv run --no-project --python 3.12
    --with-requirements requirements.txt --with-requirements requirements-dev.txt --)
  if command -v uv >/dev/null 2>&1; then
    check "runner lint" runner "${python[@]}" ruff check .
    check "runner tests" runner "${python[@]}" pytest -q
  else
    echo "[gate] FAIL  runner: uv is missing (https://docs.astral.sh/uv/)"
    failed+=(runner)
  fi
  check "media worker events" media-worker python3 -m unittest test_job_events
  check "quiet-check sampling" . python3 scripts/test-quiet-check.py
}

[[ ${#suites[@]} -gt 0 ]] || echo "[gate] no suite depends on the changed paths"
for suite in "${suites[@]}"; do
  if [[ $clean == 1 ]] && grep -qxF "$head $suite" "$passed_file" 2>/dev/null; then
    echo "[gate] ok    $suite (already passed for this commit)"
    continue
  fi
  before=${#failed[@]}
  case "$suite" in
    api|frontend|wrappers|runner) "gate_$suite" ;;
    *) echo "[gate] CI    $suite: no fast local check, CI runs it"; continue ;;
  esac
  [[ $clean == 0 || ${#failed[@]} -gt $before ]] || echo "$head $suite" >>"$passed_file"
done

if [[ ${#failed[@]} -gt 0 ]]; then
  printf '[gate] failed: %s\n' "$(IFS=,; echo "${failed[*]}")"
  exit 1
fi
[[ $clean == 1 ]] || echo "[gate] note: uncommitted or untracked files were part of this check"
echo "[gate] passed"
