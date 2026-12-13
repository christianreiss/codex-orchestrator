"""Test helper: one stub for the CLI launch, whichever runner module launches it.

`run_prompt_process` is imported by name into `app.py` (the `/exec` flow),
`claude.py` and `codex.py` (probes, drafts and the web-search turn), so a test
that stubs the launch has to stub it in every module that holds the name.
"""

from contextlib import ExitStack, contextmanager
from unittest.mock import MagicMock, patch

import app
import claude
import codex

MODULES = (app, claude, codex)


@contextmanager
def patch_launch(*args, **kwargs):
    """`patch.object(module, "run_prompt_process", ...)` for every launching module."""
    stub = MagicMock(*args, **kwargs)
    with ExitStack() as stack:
        for module in MODULES:
            stack.enter_context(patch.object(module, "run_prompt_process", stub))
        yield stub


def originals():
    return {module: module.run_prompt_process for module in MODULES}


def install(fn):
    for module in MODULES:
        module.run_prompt_process = fn


def restore(saved):
    for module, fn in saved.items():
        module.run_prompt_process = fn
