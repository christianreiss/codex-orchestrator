"""Which engine module answers: the dispatch the draft endpoints and Chatty share.

`/exec` has its own, richer per-engine flow in `app.py`; the draft endpoints
(`assist.py`) and the Chatty transport only need a private home, one CLI turn
and a version for the engine the request names.
"""

import subprocess

from fastapi import HTTPException

import claude
import codex
import engine_env
import grok
import kimi
import runner_engines
from engine_env import MAX_EXEC_TIMEOUT_SECONDS


def run(prompt: str, env: dict, timeout: float, engine: str = "codex") -> tuple[subprocess.CompletedProcess[str], int]:
    """Dispatch to the explicitly selected engine CLI."""
    if engine == "claude":
        return claude.run(prompt, env, timeout)
    if engine in ("grok", "kimi"):
        backend = grok if engine == "grok" else kimi
        proc, latency = backend.run(prompt, env, timeout)
        parsed = backend.parse_result(proc.stdout or "")
        if proc.returncode == 0 and parsed is None:
            raise HTTPException(502, f"{engine} exec returned an unexpected output format")
        if parsed is not None:
            proc = subprocess.CompletedProcess(proc.args, proc.returncode, parsed["output"], proc.stderr)
        return proc, latency
    if engine != "codex":
        raise HTTPException(400, "unknown engine")
    return codex.run(prompt, env, timeout)


def prepare_env(auth_json: dict, engine: str = "codex") -> tuple[dict, str, str]:
    """Prepare a private home for the explicitly selected engine."""
    if engine == "claude":
        return claude.prepare_env(auth_json)
    if engine in ("grok", "kimi"):
        backend = grok if engine == "grok" else kimi
        return backend.prepare_env(
            auth_json, engine_env.RUNNER_HOME_PARENT, MAX_EXEC_TIMEOUT_SECONDS + backend.REFRESH_BUFFER_SECONDS)
    if engine != "codex":
        raise HTTPException(400, "unknown engine")
    return codex.prepare_env(auth_json)


def version_key(engine: str) -> str:
    if engine not in runner_engines.ENGINES:
        raise HTTPException(400, "unknown engine")
    return f"{engine}_version"


def version(env: dict, engine: str) -> str:
    if engine == "claude":
        return claude.version(env)
    if engine in ("grok", "kimi"):
        return (grok if engine == "grok" else kimi).version(env)
    if engine != "codex":
        raise HTTPException(400, "unknown engine")
    return codex.version(env)
