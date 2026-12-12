#!/usr/bin/env python3
"""Print the test suites a change needs, one per line.

Usage: scripts/changed-suites.py [--all] [BASE [HEAD]]

Reads .github/ci-paths.json, which maps each suite to the paths it depends on:
an entry ending in "/" is a directory, anything else one exact file. BASE is
compared with HEAD (default: the working tree, untracked files included).
CI and scripts/gate.sh both use this, so they always pick the same suites.

A change to the map, to this script or to ci.yml selects every suite, and so
does a missing BASE. A suite's own workflow file selects that suite.
"""
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
SUITES = json.loads((ROOT / ".github/ci-paths.json").read_text(encoding="utf-8"))
SELECTS_ALL = (".github/ci-paths.json", ".github/workflows/ci.yml", "scripts/changed-suites.py")


def git(*args):
    return subprocess.run(["git", "-C", str(ROOT), *args], check=True,
                          capture_output=True, text=True).stdout


def select(files):
    """The suites, in map order, that depend on at least one of `files`."""
    if any(file in SELECTS_ALL for file in files):
        return list(SUITES)
    return [
        suite for suite, entries in SUITES.items()
        if any(file == f".github/workflows/{suite}.yml"
               or any(file.startswith(entry) if entry.endswith("/") else file == entry for entry in entries)
               for file in files)
    ]


def changed_files(base, head):
    # --no-renames: a file moved out of a tree has to count for the old tree.
    diff = ["diff", "--name-only", "--no-renames", "-z", base]
    if head:
        return git(*diff, head).split("\0")[:-1]
    return (git(*diff) + git("ls-files", "--others", "--exclude-standard", "-z")).split("\0")[:-1]


def main(argv):
    if argv and argv[0] == "--all" or not argv:
        return list(SUITES)
    return select(changed_files(argv[0], argv[1] if len(argv) > 1 else None))


if __name__ == "__main__":
    print("\n".join(main(sys.argv[1:])))
