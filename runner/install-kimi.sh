#!/bin/sh
# Install the pinned official bare binary only when it has the SHA-256 pinned
# here. The manifest comes from the same origin as the binary, so it only names
# the file; it must agree with the pin and cannot change what is installed.
set -eu
arch=${1:-amd64}
version=${KIMI_VERSION:-2.10.0}
destination=${KIMI_INSTALL_PATH:-/usr/local/bin/kimi}
# The pins belong to this exact version (runner/README.md, verified 2026-12-13);
# a different build arg must fail here with a reason, before any download.
pinned_version=2.10.0
case "$arch" in
  amd64|x86_64) platform=linux-x64 ;;
  arm64|aarch64) platform=linux-arm64 ;;
  *) echo "Unsupported Kimi architecture: $arch" >&2; exit 1 ;;
esac
case "$version" in
  *[!0-9.]*|'') echo 'Invalid Kimi version' >&2; exit 1 ;;
esac
if [ "$version" != "$pinned_version" ]; then
  echo "install-kimi.sh pins Kimi $pinned_version; update its SHA-256 pins for $version" >&2; exit 1
fi
case "$platform" in
  linux-x64) pinned=065a41113b5d7f917e3a9d67314d0ba3620f79fcfd9b2ed29071293918083b14 ;;
  linux-arm64) pinned=e45cd5ef7ca02a773ca5314763520d1d55f02744cbb959f4e6322bf53f1aa8d9 ;;
esac
base="https://code.kimi.com/kimi-code/binaries/$version"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
curl -fsSL "$base/manifest.json" -o "$work/manifest.json"
filename=$(jq -er --arg platform "$platform" '.platforms[$platform].filename | select(type == "string")' "$work/manifest.json")
checksum=$(jq -er --arg platform "$platform" '.platforms[$platform].checksum | select(type == "string")' "$work/manifest.json")
case "$filename" in
  ''|*[!A-Za-z0-9._-]*|.|..) echo 'Invalid Kimi manifest filename' >&2; exit 1 ;;
esac
if ! printf '%s' "$checksum" | grep -Eq '^[a-fA-F0-9]{64}$'; then
  echo 'Invalid Kimi manifest checksum' >&2; exit 1
fi
if [ "$(printf '%s' "$checksum" | tr 'A-F' 'a-f')" != "$pinned" ]; then
  echo "Kimi manifest checksum for $platform differs from the pinned SHA-256" >&2; exit 1
fi
curl -fsSL "$base/$filename" -o "$work/kimi"
printf '%s  %s\n' "$pinned" "$work/kimi" | sha256sum -c -
chmod 755 "$work/kimi"
# No operator home, update machinery or telemetry during the version assertion.
mkdir "$work/home"
installed=$(HOME="$work/home" KIMI_CODE_HOME="$work/home" KIMI_DISABLE_TELEMETRY=1 KIMI_CODE_NO_AUTO_UPDATE=1 "$work/kimi" --version)
if [ "$installed" != "$version" ] && [ "$installed" != "kimi $version" ]; then
  echo "Kimi version mismatch: expected $version" >&2; exit 1
fi
install -m 755 "$work/kimi" "$destination"
