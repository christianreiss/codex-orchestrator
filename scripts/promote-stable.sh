#!/usr/bin/env bash
# Fast-forward the branch `stable` on origin to a commit that passed CI.
# Run by .github/workflows/ci.yml. `stable` only ever moves forward: a run that
# finishes after a newer one leaves it alone, and a diverged commit is refused.
set -euo pipefail

commit="$(git rev-parse --verify "${1:?usage: scripts/promote-stable.sh COMMIT}^{commit}")"

contained() {
  git fetch --no-tags origin '+refs/heads/stable:refs/remotes/origin/stable' 2>/dev/null || return 1
  git merge-base --is-ancestor "$commit" origin/stable
}

if contained; then
  echo "stable already contains $commit"
  exit 0
fi
# No force: git itself refuses anything but a fast-forward. A refusal is fine
# only when a newer run moved the branch past this commit in the meantime.
if git push origin "$commit:refs/heads/stable"; then
  echo "stable is now $commit"
elif contained; then
  echo "a newer run already moved stable past $commit"
else
  echo "could not fast-forward stable to $commit" >&2
  exit 1
fi
