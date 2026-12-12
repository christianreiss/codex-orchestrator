#!/usr/bin/env bash
# Start a freshly built API image against an empty MySQL database and fetch the
# health endpoint, the console and one of its scripts. CI runs this, because the
# console exists only inside the image.
#
# Usage: scripts/smoke-image.sh IMAGE
# DB_HOST, DB_PORT, DB_DATABASE, DB_USERNAME and DB_PASSWORD name the database.
set -euo pipefail

image="${1:?usage: scripts/smoke-image.sh IMAGE}"
engine="${CONTAINER_ENGINE:-docker}"
port="${SMOKE_PORT:-18099}"
base="http://127.0.0.1:${port}"
name="orchestrator-smoke-$$"
body="$(mktemp)"
trap '"$engine" rm -f "$name" >/dev/null 2>&1 || true; rm -f "$body"' EXIT

# As in docker-compose.yml: a read-only filesystem with writable storage.
options=(--network host --read-only --tmpfs /tmp --tmpfs /app/storage:mode=1777
  -e DB_HOST -e DB_PORT -e DB_DATABASE -e DB_USERNAME -e DB_PASSWORD
  -e DATA_ROOT=/app/storage -e PUBLIC_BASE_URL="$base" -e LISTEN_PORT="$port"
  -e AUTH_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=)

"$engine" run --rm "${options[@]}" "$image" node migrate.js --init-schema >"$body" 2>&1 ||
  { tail -n 20 "$body" >&2; echo "smoke test failed: the empty database could not be set up" >&2; exit 1; }
"$engine" run -d --name "$name" "${options[@]}" "$image" >/dev/null

fail() {
  echo "smoke test failed: $*" >&2
  "$engine" logs "$name" 2>&1 | tail -n 40 >&2
  exit 1
}
for _ in $(seq 60); do
  curl -sf -o /dev/null "$base/healthz" && break
  sleep 1
done
curl -sf -o /dev/null "$base/healthz" || fail "no healthy answer within a minute"
curl -sf -H 'accept: text/html' -o "$body" "$base/admin/" || fail "the console does not answer"
asset="$(grep -oE '_app/immutable/[^"]+\.js' "$body" | head -n 1)" || fail "the console names no script"
curl -sf -o "$body" "$base/admin/$asset" || fail "missing console script $asset"
[[ -s "$body" ]] || fail "empty console script $asset"
echo "healthy, and the console is served ($asset)"
