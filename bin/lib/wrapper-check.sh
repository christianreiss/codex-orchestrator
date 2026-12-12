#!/usr/bin/env bash
# Start the freshly built cxx for this machine before any host is offered it.
# A matrix that does not run here must not be published.
wrapper_native_check() {
  local stage="$1" version="$2" os arch binary output
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$(uname -m)" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) arch="$(uname -m)" ;;
  esac
  binary="${stage}/cxx/${os}-${arch}/v${version}/cxx"
  if [[ ! -f "$binary" ]]; then
    printf 'no %s-%s build of cxx %s to start on this machine\n' "$os" "$arch" "$version" >&2
    return 1
  fi
  # An empty home keeps a cxx installation of this machine out of the result.
  if ! output="$(env -i HOME="$stage" PATH="$PATH" "$binary" self-check --json 2>&1)"; then
    printf '%s self-check failed: %s\n' "$binary" "$output" >&2
    return 1
  fi
  if [[ "$output" != '{"ok":true,"version":"'"${version}"'",'* ]]; then
    printf 'expected cxx %s, but the build reports: %s\n' "$version" "$output" >&2
    return 1
  fi
}
