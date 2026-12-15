"""Bounded, inference-only Chatty transport. Product tools execute in the API."""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import signal
from pathlib import Path
from typing import Literal

from fastapi import HTTPException, Request
from pydantic import BaseModel, Field, ConfigDict

import no_tools
from exec_process import signal_group, TERMINATE_GRACE_SECONDS

PROTOCOL = 1
MAX_OUTPUT = 262144


class TurnRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    protocol: Literal[1]
    auth_json: dict
    engine: Literal["codex", "claude", "grok", "kimi"]
    model: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=64000)
    timeout_seconds: int = Field(default=120, ge=1, le=120)


def commands(payload, home, claude_path, grok_module, kimi_module=None):
    """No inherited CLI customizations, tools, MCP, web search or subagents."""
    if payload.engine == "codex":
        output = os.path.join(home, "answer.txt")
        return ["/usr/local/bin/codex", "exec", "--model", payload.model,
                "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
                *no_tools.codex_args(payload.model),
                "--output-last-message", output, "--", "-"], payload.prompt.encode(), output
    if payload.engine == "claude":
        return [claude_path, "--print", "--model", payload.model, *no_tools.CLAUDE_SWITCHES,
                "--output-format", "json",
                "--max-turns", "1"], payload.prompt.encode(), None
    if payload.engine == "kimi":
        return kimi_module.build_command(payload.prompt, home, payload.model), None, None
    if payload.engine == "grok":
        return grok_module.build_command(payload.prompt, home, payload.model), None, None
    raise HTTPException(400, "unknown engine")


def child_env(env, engine, grok_module):
    """The prepared environment, filtered for a Chatty turn (probe_no_tools uses it too).

    The preparations add only engine-specific auth to os.environ. Do not pass
    deployment secrets or unrelated provider credentials.
    """
    allowed = {"PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"}
    allowed.update({"CODEX_HOME", "OPENAI_API_KEY"} if engine == "codex" else
                   {"CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"} if engine == "claude" else
                   # grok.prepare_env builds its environment from scratch:
                   # keep all of it (the selected credential file, no
                   # API-key login, no updater, TZ).
                   {"GROK_HOME", "GROK_AUTH_PATH", "GROK_DISABLE_API_KEY_AUTH", "GROK_DISABLE_AUTOUPDATER", "TZ"} if engine == "grok" else
                   {"KIMI_CODE_HOME", "KIMI_DISABLE_TELEMETRY", "KIMI_CODE_NO_AUTO_UPDATE"})
    env = {k: v for k, v in env.items() if k in allowed}
    # The no-tools switches are re-applied after the filter.
    env.update(no_tools.CODEX_ENV if engine == "codex" else
               no_tools.CLAUDE_ENV if engine == "claude" else
               grok_module.RUN_ENV if engine == "grok" else {})
    return env


def validate_response(raw):
    """Reject malformed protocol output before it reaches the coordinator."""
    try:
        result = json.loads(raw)
    except (ValueError, TypeError):
        raise HTTPException(502, "chatty_invalid_output") from None
    if not isinstance(result, dict) or result.get("kind") not in ("answer", "tool_call", "question"):
        raise HTTPException(502, "chatty_invalid_output")
    return result


async def bounded_read(stream):
    result = bytearray()
    while True:
        chunk = await stream.read(8192)
        if not chunk:
            return bytes(result)
        result.extend(chunk)
        if len(result) > MAX_OUTPUT:
            raise HTTPException(502, "chatty_output_too_large")


async def stop_process(proc):
    # asyncio can defer wait() while a paused pipe still has unread output.
    # Resume draining discarded bytes without collecting them in memory.
    async def discard(stream):
        while await stream.read(65536):
            pass

    drains = [asyncio.create_task(discard(stream)) for stream in (proc.stdout, proc.stderr) if stream]
    try:
        # The leader can finish while helpers still own its process group.
        signal_group(proc, signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), TERMINATE_GRACE_SECONDS)
        except asyncio.TimeoutError:
            pass
        finally:
            signal_group(proc, signal.SIGKILL)
        # A process outside the owned group can still hold a pipe open.
        try:
            await asyncio.wait_for(asyncio.gather(proc.wait(), *drains), TERMINATE_GRACE_SECONDS)
        except asyncio.TimeoutError:
            pass
    finally:
        for task in drains:
            task.cancel()
        await asyncio.gather(*drains, return_exceptions=True)


def register_chatty(app, require_auth, prepare_env, claude_path, grok_module, runtime, kimi_module=None):
    # Dedicated slots keep Chatty off the synchronous verification thread pool.
    slots = asyncio.Semaphore(2)

    @app.get("/chatty/capabilities")
    async def capabilities(request: Request):
        require_auth(request)
        return {"protocol": PROTOCOL, "engines": [name for name, state in runtime.items() if state.available]}

    @app.post("/chatty/turn")
    async def turn(payload: TurnRequest, request: Request):
        require_auth(request)
        if slots.locked():
            raise HTTPException(429, "chatty_runner_busy")
        async with slots:
            env, home, _ = prepare_env(payload.auth_json, payload.engine)
            env = child_env(env, payload.engine, grok_module)
            proc = None
            tasks = []
            readers = []
            try:
                cmd, stdin, output_file = commands(payload, home, claude_path, grok_module, kimi_module)
                proc = await asyncio.create_subprocess_exec(*cmd, cwd=home, env=env,
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE, start_new_session=True)
                async def execute():
                    proc.stdin.write(stdin or b"")
                    await proc.stdin.drain()
                    proc.stdin.close()
                    readers.extend(asyncio.create_task(bounded_read(stream)) for stream in (proc.stdout, proc.stderr))
                    stdout, _ = await asyncio.gather(*readers)
                    await proc.wait()
                    if proc.returncode:
                        # Native stderr can contain prompts or credential material.
                        raise HTTPException(502, "chatty_provider_failed")
                    raw = stdout.decode("utf-8", errors="replace")
                    if output_file:
                        if not Path(output_file).exists() or Path(output_file).stat().st_size > MAX_OUTPUT:
                            raise HTTPException(502, "chatty_invalid_output")
                        raw = Path(output_file).read_text(encoding="utf-8")
                    elif payload.engine == "claude":
                        parsed = json.loads(raw)
                        if parsed.get("is_error"):
                            raise HTTPException(502, "chatty_provider_failed")
                        raw = parsed.get("result", "")
                    elif payload.engine in ("grok", "kimi"):
                        backend = grok_module if payload.engine == "grok" else kimi_module
                        parsed = backend.parse_result(raw)
                        if not parsed or (payload.engine == "grok" and parsed.get("native_stop_reason") != "end_turn"):
                            raise HTTPException(502, "chatty_provider_failed")
                        raw = parsed["output"]
                    else:
                        raise HTTPException(502, "chatty_invalid_output")
                    return {"protocol": PROTOCOL, "response": validate_response(raw)}
                async def disconnected():
                    while not await request.is_disconnected():
                        await asyncio.sleep(0.2)
                    raise HTTPException(499, "chatty_cancelled")
                tasks = [asyncio.create_task(execute()), asyncio.create_task(disconnected())]
                done, _ = await asyncio.wait(tasks, timeout=payload.timeout_seconds, return_when=asyncio.FIRST_COMPLETED)
                if not done:
                    raise HTTPException(504, "chatty_timeout")
                return await next(iter(done))
            except (ValueError, KeyError, TypeError):
                raise HTTPException(502, "chatty_invalid_output") from None
            finally:
                for task in (*tasks, *readers):
                    task.cancel()
                await asyncio.gather(*tasks, *readers, return_exceptions=True)
                if proc:
                    await stop_process(proc)
                shutil.rmtree(home, ignore_errors=True)
