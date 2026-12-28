#!/usr/bin/env bash
# Runs the break-out attempts of chat-sandbox in its own image, under the limits
# of docker-compose.yml. usage: test-chat-sandbox.sh docker|podman IMAGE [ENGINE OPTION…]
set -euo pipefail
engine="$1" image="$2"
shift 2
# Rootless podman (a developer's machine) may lack the cgroup limits; every job has its own rlimits either way.
limits=() jobs=size=1g,mode=0711
if [[ "$engine" == podman ]]; then
  limits=(--read-only-tmpfs=false)
else
  limits=(--pids-limit 512 --memory 4g --cpus 2) jobs+=,nr_inodes=200k
fi
exec "$engine" run --rm --init --network none --read-only "$@" \
  --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add KILL --cap-add SETGID --cap-add SETUID \
  --security-opt no-new-privileges "${limits[@]}" \
  --tmpfs "/jobs:$jobs" --tmpfs /run/sandbox:size=1m \
  "$image" python -I /opt/sandbox/selftest.py
