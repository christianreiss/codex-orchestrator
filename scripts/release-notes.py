#!/usr/bin/env python3
"""Print GitHub release notes: what CHANGELOG.md gained since the tag PREVIOUS.

Usage: scripts/release-notes.py PREVIOUS TAG
"""
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
REPOSITORY = "https://github.com/christianreiss/codex-orchestrator"
LIMIT = 100_000  # GitHub rejects a body above 125,000 characters.


def new_entries(current, previous):
    """Lines of `current` absent from `previous`, under their date headings."""
    known = set(previous.splitlines())
    out, heading = [], None
    for line in current.splitlines():
        if line.startswith("# "):
            heading = line
        elif line.strip() and line not in known:
            if heading:
                out += ["", "#" + heading, ""]
                heading = None
            out.append(line)
    return "\n".join(out).strip()


def main():
    previous, tag = sys.argv[1:3]
    old = subprocess.run(["git", "-C", str(ROOT), "show", f"{previous}:CHANGELOG.md"],
                         check=True, capture_output=True, text=True).stdout
    notes = new_entries((ROOT / "CHANGELOG.md").read_text(encoding="utf-8"), old)
    if len(notes) > LIMIT:
        notes = notes[:LIMIT].rsplit("\n", 1)[0] + "\n\nShortened; the complete list is in `CHANGELOG.md`."
    print("Source release without binaries: every installation builds its own `cxx`. "
          "Update with `bin/orchestrator update`.\n")
    print(notes or "No changelog entries.")
    print(f"\nAll changes: {REPOSITORY}/compare/{previous}...{tag}")


if __name__ == "__main__":
    main()
