"""`.github/ci-paths.json` has to list everything this suite reads.

CI runs a suite only when a path it depends on changed, and that file holds the
paths. The runner suite reaches outside `runner/`: `test_docs_surface.py` and
`test_app.py` both open `../docs/auth-runner.md` and assert it names exactly the
routes the router registers. A path missing from the map means the very drift
those two liveness tests exist to catch ships green.

So the map is held against the suite itself: every path a `test_*.py` module
spells that resolves outside `runner/` has to be covered by a `runner` entry.
The scan is deliberately literal - a path written in code counts - because an
extra entry costs one cheap CI job and a missing one costs the guarantee the
test was written for.
"""

import ast
import glob
import json
import os
import re
import unittest

RUNNER_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(RUNNER_DIR)
PATHS_FILE = os.path.join(REPO_ROOT, ".github", "ci-paths.json")

# A string literal that spells a path on its own: `../docs/auth-runner.md`, or
# a runner-relative `docs/auth-runner.md`. A bare filename is not one —
# `"README.md"` names a document, not a location — and a leading `/` marks an
# HTTP route, which is what most slashes in this suite are.
PATH_LITERAL_RE = re.compile(r"(?:\.{1,2}/|[\w@.-]+/)[\w@./-]*")


def _is_os_path_join(func):
    return (
        isinstance(func, ast.Attribute)
        and func.attr == "join"
        and isinstance(func.value, ast.Attribute)
        and func.value.attr == "path"
        and isinstance(func.value.value, ast.Name)
        and func.value.value.id == "os"
    )


def _join_components(call):
    """The constant tail of an `os.path.join(...)`, as path components.

    Leading non-constant arguments are the directory the call starts from —
    every one of them in this suite is derived from `__file__` — so they stand
    for `runner/`. A non-constant that appears after a component leaves a hole
    no resolution can fill, so that call is not a spelled path at all.
    """
    components = []
    for arg in call.args:
        if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
            components.append(arg.value)
        elif components:
            return None
    return components


def _spellings(tree):
    """Every path a module spells, as `(line, as written, components)`."""
    prose = {
        id(node.value)
        for node in ast.walk(tree)
        if isinstance(node, ast.Expr)
        and isinstance(node.value, ast.Constant)
        and isinstance(node.value.value, str)
    }

    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and _is_os_path_join(node.func):
            components = _join_components(node)
            if components:
                found.append((node.lineno, "/".join(components), components))
        elif (
            isinstance(node, ast.Constant)
            and isinstance(node.value, str)
            and id(node) not in prose
            and PATH_LITERAL_RE.fullmatch(node.value)
        ):
            found.append((node.lineno, node.value, [node.value]))
    return found


def _references():
    """Repo paths outside runner/ that the suite reads, as `(path, where)`.

    A spelling that resolves to nothing is not a repo path — `"image/png"` is a
    media type, `os.path.join(env["HOME"], ".codex", "auth.json")` names a
    fixture under a temporary home — so it drops out here.
    """
    found = []
    for path in sorted(glob.glob(os.path.join(RUNNER_DIR, "test_*.py"))):
        module = os.path.basename(path)
        with open(path, encoding="utf-8") as fh:
            tree = ast.parse(fh.read())

        for line, spelled, components in _spellings(tree):
            resolved = os.path.normpath(os.path.join(RUNNER_DIR, *components))
            if not os.path.exists(resolved):
                continue
            from_root = os.path.relpath(resolved, REPO_ROOT)
            if from_root.startswith(os.pardir):
                continue
            if not os.path.relpath(resolved, RUNNER_DIR).startswith(os.pardir):
                continue
            found.append(
                (from_root.replace(os.sep, "/"), f"{module}:{line} {spelled}")
            )
    return found


def _covered(entries, path):
    """An entry ending in `/` covers a directory, anything else one exact file."""
    return any(
        f"{path}/".startswith(entry) if entry.endswith("/") else entry == path
        for entry in entries
    )


REFERENCES = _references()
with open(PATHS_FILE, encoding="utf-8") as _fh:
    ENTRIES = json.load(_fh)["runner"]


class RunnerCiPathsTest(unittest.TestCase):
    def test_matches_directories_and_exact_files(self):
        self.assertTrue(_covered(ENTRIES, "runner/app.py"))
        self.assertTrue(_covered(["docs/"], "docs"))
        self.assertFalse(_covered(["docs/"], "docs-old/a.md"))
        self.assertFalse(_covered(["docs/a.md"], "docs/a.mdx"))

    def test_finds_the_paths_the_suite_is_known_to_read(self):
        # A scan that matched nothing, or one that stopped seeing the
        # `os.path.join(RUNNER_DIR, "..", ...)` spelling, has nothing to guard.
        self.assertIn("docs/auth-runner.md", {path for path, _ in REFERENCES})

    def test_covers_every_path_the_suite_reads(self):
        uncovered = sorted(
            {
                f"{where}: {path} is missing from the runner entries"
                for path, where in REFERENCES
                if not _covered(ENTRIES, path)
            }
        )

        self.assertEqual([], uncovered)
