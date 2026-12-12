#!/usr/bin/env bash
# The branch `stable` on GitHub holds only commits whose complete CI run passed.
# Shared by bin/orchestrator (what to update to) and scripts/deploy.sh (what may
# be deployed). This file is sourced; INSTANCE_ROOT is the checkout.

# The repository to ask: an explicit URL, the `github` remote, or the public one.
stable_source() {
  if [[ -n "${1:-}" ]]; then
    printf '%s' "$1"
  else
    git -C "$INSTANCE_ROOT" remote get-url github 2>/dev/null ||
      printf '%s' https://github.com/christianreiss/codex-orchestrator.git
  fi
}

# Fetch `stable` from SOURCE and print its commit. FETCH_HEAD is shared with
# other Git users of this checkout, so read a private ref: an unrelated fetch
# cannot change the answer.
stable_fetch() {
  local ref="refs/orchestrator/stable-$$" commit
  GIT_TERMINAL_PROMPT=0 git -C "$INSTANCE_ROOT" fetch --quiet --no-tags -- "$1" "+refs/heads/stable:$ref" || return 1
  commit="$(git -C "$INSTANCE_ROOT" rev-parse "$ref")" || return 1
  git -C "$INSTANCE_ROOT" update-ref -d "$ref" || return 1
  printf '%s' "$commit"
}
