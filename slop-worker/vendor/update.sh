#!/bin/sh
# Re-vendor slop-detector at an upstream commit and re-apply the local patches.
#   slop-worker/vendor/update.sh <slop-detector checkout> <commit>
# The new tree replaces slop-detector/ only when every patch in patches/
# applies, in file-name order. A patch that no longer applies was taken
# upstream or needs rebasing: drop or refresh it, then run this again.
set -eu
[ $# -eq 2 ] || { echo "usage: $0 <slop-detector checkout> <commit>" >&2; exit 2; }
upstream=$1 commit=$2
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
mkdir "$work/slop-detector"
git -C "$upstream" archive "$commit" src package.json package-lock.json tsconfig.json 0*.md README.md CHANGELOG.md \
  | tar -x -C "$work/slop-detector"
for patch in "$here"/patches/*.patch; do
  (cd "$work/slop-detector" && git apply "$patch") || { echo "patch does not apply: ${patch##*/}" >&2; exit 1; }
done
rm -rf "$here/slop-detector"
mv "$work/slop-detector" "$here/slop-detector"
echo "slop-detector is upstream $commit plus $(ls "$here"/patches/*.patch | wc -l) local patches; update VENDOR.md and CHANGELOG.md"
