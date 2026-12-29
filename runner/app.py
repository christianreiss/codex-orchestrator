import asyncio
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
from typing import Callable, Literal, Optional

from fastapi import FastAPI, HTTPException, Request, Response
from pydantic import BaseModel, Field

import assist
import claude
import claude_stream
import codex
import engine_env
import engines
import grok
import kimi
import oauth_refresh
import runner_engines
import websearch
from assist import (  # noqa: F401  (the request models are part of this module's surface)
    ProjectAssistRequest,
    SkillAssistDraft,
    SkillAssistMessage,
    SkillAssistRequest,
    SkillGenerateRequest,
)
from chatty import register_chatty
from engine_env import (
    DEFAULT_TIMEOUT,
    MAX_EXEC_TIMEOUT_SECONDS,
    MIN_EXEC_TIMEOUT_SECONDS,
    write_exec_file,
)
from exec_process import MAX_STREAM_BYTES, ExecCancelled, NativeOutputError, run_prompt_process
from images import ImageLimits, ImagePolicyError, materialize_images

app = FastAPI()

RUNNER_SHARED_SECRET = os.getenv("RUNNER_SHARED_SECRET", "").strip()


# Probed once at import: the binaries cannot appear or change version inside a
# running container, and re-shelling out to two CLIs on every healthcheck would
# put a 10-second worst case in front of the orchestrator's liveness probe.
# Resolved at import: an unparseable RUNNER_MAX_* override is a startup error,
# not a silent fall back to the default bound.
IMAGE_LIMITS = ImageLimits.from_environment()

_ENGINE_RUNTIME = runner_engines.runtime_snapshot()
grok.VERSION = _ENGINE_RUNTIME["grok"].version or "unavailable"
kimi.VERSION = _ENGINE_RUNTIME["kimi"].version or "unavailable"
_REQUIRED_ENGINES = runner_engines.required_engines()

# Fail closed at import, before uvicorn binds a port. A runner that answers
# /verify-claude without a `claude` binary reports every valid Claude credential
# as broken, and the orchestrator quarantines the fleet's canonical auth on it.
runner_engines.assert_required_engines(_ENGINE_RUNTIME, _REQUIRED_ENGINES)


@app.get("/health")
def health():
    return runner_engines.readiness_payload(_ENGINE_RUNTIME, _REQUIRED_ENGINES)


class VerifyRequest(BaseModel):
    auth_json: dict = Field(..., description="auth.json payload to test")
    timeout_seconds: Optional[float] = Field(
        None, description="Timeout for the probe call (seconds)"
    )


class ExecImageInput(BaseModel):
    url: str = Field(..., description="Image URL or data URL to attach")
    detail: Optional[str] = Field(None, description="Requested image detail level")


# ---------------------------------------------------------------------------
# Claude Code engine helpers
# ---------------------------------------------------------------------------


EXEC_LOG = logging.getLogger("uvicorn.error")
# A run this slow also logs the CLI's API trace, like one that fails.
SLOW_EXEC_MS = 60_000
# Lines of the CLI debug file worth keeping: timing, retries, stalls, errors.
# The file can carry more than that; only these lines leave the exec HOME.
_DEBUG_TRACE = re.compile(
    r"\[API:timing\]|\[API REQUEST\] /|retrying|[Ss]tream (idle|watchdog|started)|API error|"
    r"\b(429|5\d\d)\b|overloaded|timed out|\[engine\] turn"
)


def _cli_trace(debug_file: Optional[str], limit: int = 40) -> list[str]:
    if not debug_file:
        return []
    try:
        with open(debug_file, encoding="utf-8", errors="replace") as handle:
            lines = [line.rstrip()[:240] for line in handle if _DEBUG_TRACE.search(line)]
    except OSError:
        return []
    return lines[-limit:]


def _log_exec(engine: str, payload: "ExecRequest", outcome: str, proc, elapsed_ms: int,
              debug_file: Optional[str], watch: Optional["claude_stream.StopWatch"] = None,
              first_text_ms: Optional[int] = None) -> None:
    """One line per exec, never content: how long, how it ended, what the CLI reported."""
    fields = {
        "engine": engine,
        "model": payload.model or "-",
        "effort": payload.effort or "-",
        "tool_turn": payload.builtin_tools is False,
        "parts": len(payload.prompt_parts or []),
        "images": len(payload.images or []),
        "outcome": "stopped" if getattr(proc, "stopped_early", False) else outcome,
        "elapsed_ms": elapsed_ms,
    }
    if payload.stream:
        fields["first_text_ms"] = "-" if first_text_ms is None else first_text_ms
    if watch is not None:
        # How much answer text the model had written: tells a long invented
        # answer from a stream that stalled.
        fields["answer_chars"] = len(watch.text)
    failed = outcome != "exit"
    if proc is not None:
        fields["rc"] = proc.returncode
        failed = failed or proc.returncode != 0
        if engine == "claude":
            try:
                result = claude.result_object(claude.stdout_messages(proc.stdout or ""))
            except (json.JSONDecodeError, ValueError):
                result = None
            if isinstance(result, dict):
                for key in ("duration_ms", "duration_api_ms", "ttft_ms", "num_turns", "stop_reason", "is_error"):
                    if key in result:
                        fields[key] = result[key]
                # What the prompt cache served, the only trace of a conversation it no longer finds.
                usage = result.get("usage") if isinstance(result.get("usage"), dict) else {}
                for key, name in (("input_tokens", "input"), ("cache_read_input_tokens", "cache_read"),
                                  ("cache_creation_input_tokens", "cache_write"), ("output_tokens", "output")):
                    if type(usage.get(key)) is int:
                        fields[name] = usage[key]
                failed = failed or bool(result.get("is_error"))
    EXEC_LOG.info("exec %s", " ".join(f"{key}={value}" for key, value in fields.items()))
    if failed or elapsed_ms >= SLOW_EXEC_MS:
        for line in _cli_trace(debug_file):
            EXEC_LOG.info("exec trace %s", line)


def _require_runner_auth(request: Request) -> None:
    """Fail closed: an unset RUNNER_SHARED_SECRET must reject requests, not skip auth."""
    if not RUNNER_SHARED_SECRET:
        raise HTTPException(status_code=500, detail="RUNNER_SHARED_SECRET is not configured")
    provided = request.headers.get("x-runner-auth", "")
    if not secrets.compare_digest(provided, RUNNER_SHARED_SECRET):
        raise HTTPException(status_code=401, detail="unauthorized")


def _answer(work, timeout_detail: str):
    """Run one endpoint's work and map its failures to the runner's HTTP answers."""
    try:
        return work()
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail=timeout_detail)
    except NativeOutputError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/verify")
def verify(payload: VerifyRequest, request: Request):
    _require_runner_auth(request)
    return _answer(lambda: codex.verify(payload), "probe timeout")


@app.post("/verify-kimi")
def verify_kimi(payload: VerifyRequest, request: Request):
    _require_runner_auth(request)
    return kimi.verify(payload.auth_json, payload.timeout_seconds or DEFAULT_TIMEOUT)


@app.post("/verify-grok")
def verify_grok(payload: VerifyRequest, request: Request):
    _require_runner_auth(request)
    return grok.verify(payload.auth_json, payload.timeout_seconds or DEFAULT_TIMEOUT)


@app.post("/verify-claude")
def verify_claude(payload: VerifyRequest, request: Request):
    _require_runner_auth(request)
    return _answer(lambda: claude.verify(payload), "probe timeout")


class RefreshRequest(BaseModel):
    auth_json: dict = Field(..., description="canonical auth payload whose refresh token is spent")
    timeout_seconds: Optional[float] = Field(
        None, description="Timeout for the one token-endpoint request (seconds)"
    )


# The only endpoints that may spend a refresh token. They write no HOME, run no
# CLI and send exactly one token request; the orchestrator calls them only
# from its fenced refresh-spend service (see oauth_refresh.py).
@app.post("/refresh-claude")
def refresh_claude(payload: RefreshRequest, request: Request):
    _require_runner_auth(request)
    return oauth_refresh.refresh_claude(payload.auth_json, payload.timeout_seconds)


@app.post("/refresh-codex")
def refresh_codex(payload: RefreshRequest, request: Request):
    _require_runner_auth(request)
    return oauth_refresh.refresh_codex(payload.auth_json, payload.timeout_seconds)


@app.get("/skills/generate")
def generate_skill_health():
    return {"status": "ok"}


@app.get("/skills/assist")
def assist_skill_health():
    return {"status": "ok"}


@app.get("/projects/assist")
def assist_project_health():
    return {"status": "ok"}


@app.post("/skills/generate")
def generate_skill(payload: SkillGenerateRequest, request: Request):
    _require_runner_auth(request)
    return _answer(lambda: assist.generate_skill(payload), "skill generation timeout")


@app.post("/skills/assist")
def assist_skill(payload: SkillAssistRequest, request: Request):
    _require_runner_auth(request)
    return _answer(lambda: assist.assist_skill(payload), "skill assist timeout")


@app.post("/projects/assist")
def assist_project(payload: ProjectAssistRequest, request: Request):
    _require_runner_auth(request)
    return _answer(lambda: assist.assist_project(payload), "project assist timeout")


# --- OpenAI-compatible prompt execution ---


#: Every field an /exec caller controls needs a ceiling, because each one is a
#: byte count this process holds in memory and then hands to a subprocess. The
#: prompt bound is generous — a megabyte is far past any real prompt — but a
#: bound that exists is the difference between a rejected request and a runner
#: OOM-killed mid-probe, taking the fleet's credential verification with it.
MAX_PROMPT_CHARS = 1_000_000
#: A gateway tool turn carries the client's tool catalog in the system prompt
#: (often 40-70 KB), so the system prompt shares the prompt's bound; above
#: ARGV_SAFE_BYTES both go through a file instead of argv (Linux caps a single
#: argument at 128 KiB, which a long conversation passes easily).
MAX_SYSTEM_PROMPT_CHARS = 1_000_000
ARGV_SAFE_BYTES = 96 * 1024
MAX_MODEL_CHARS = 200


class ExecRequest(BaseModel):
    auth_json: dict = Field(..., description="auth.json payload used for Codex auth")
    prompt: str = Field(..., description="Prompt to execute", max_length=MAX_PROMPT_CHARS)
    prompt_parts: Optional[list[str]] = Field(
        None,
        max_length=2_000,
        description=(
            "Claude: the prompt cut at its turns, sent as one content block each so the provider's "
            "prompt cache serves the earlier turns. Ignored unless it joins to exactly `prompt`"
        ),
    )
    images: list[ExecImageInput] = Field(default_factory=list, description="Optional images to attach")
    model: Optional[str] = Field(None, description="Model to execute", max_length=MAX_MODEL_CHARS)
    engine: Literal["codex", "claude", "grok", "kimi"] = Field("codex", description="AI engine to use")
    max_tokens: Optional[int] = Field(None, description="Maximum tokens for response", ge=1)
    temperature: Optional[float] = Field(None, description="Sampling temperature", ge=0.0, le=2.0)
    top_p: Optional[float] = Field(None, description="Nucleus sampling threshold", ge=0.0, le=1.0)
    top_k: Optional[int] = Field(None, description="Top-k sampling", ge=1)
    stop_sequences: Optional[list[str]] = Field(
        None, description="Stop sequences", max_length=16
    )
    system: Optional[str] = Field(
        None, description="System prompt", max_length=MAX_SYSTEM_PROMPT_CHARS
    )
    effort: Optional[str] = Field(
        None, pattern=r"^[a-z]{1,16}$",
        description="Reasoning effort, a level the model has; absent: the model's default (not Kimi)",
    )
    timeout_seconds: Optional[float] = Field(
        None,
        description="Timeout for the exec call (seconds)",
        ge=MIN_EXEC_TIMEOUT_SECONDS,
        le=MAX_EXEC_TIMEOUT_SECONDS,
    )
    web_search: Optional[dict] = Field(
        None,
        description=(
            "Claude and Codex: run the turn with the CLI's own web search as its only tool. Claude takes "
            "max_uses / allowed_domains / blocked_domains, Codex allowed_domains / user_location "
            "(see websearch.py)"
        ),
    )
    stream: Optional[bool] = Field(
        None,
        description=(
            "Answer as NDJSON: `ping` while nothing happens, `start` and `text` events while Claude writes a "
            "turn without web search or stop markers, and one final `result` or `error`"
        ),
    )
    builtin_tools: Optional[bool] = Field(
        None,
        description=(
            "False on a gateway tool turn (the client's tools are in the system prompt). Only "
            "logged: no turn has built-in tools"
        ),
    )
    stop_texts: Optional[list[str]] = Field(
        None,
        max_length=8,
        description=(
            "The gateway's own stop markers on a tool turn (the opening of a tool result tag): "
            "Claude stops as soon as its answer contains one and answers with the text before it. "
            "Other engines ignore them; the gateway cuts there anyway."
        ),
    )
    end_texts: Optional[list[str]] = Field(
        None,
        max_length=8,
        description=(
            "Texts after which a tool turn's answer ends (the closing tag of Claude's native call "
            "format): Claude stops right after the first one. Other engines ignore them."
        ),
    )
    call_tags: Optional[list[list[str]]] = Field(
        None,
        max_length=8,
        description=(
            "A tool turn's call tags as [opening, closing] pairs: Claude's answer also ends after the "
            "last call of a batch, once anything but whitespace or another call follows it "
            "(claude_stream.StopWatch). Other engines ignore them."
        ),
    )
    quoted_tags: Optional[list[list[str]]] = Field(
        None,
        max_length=8,
        description=(
            "Call tags whose content is the call's arguments (the gateway's own call tag): no stop "
            "text, end text or other call tag inside an open one counts. Other engines ignore them."
        ),
    )


def _materialize_exec_images(images: list[ExecImageInput], home_dir: str) -> list[str]:
    """Write the request's images into the isolated home, under `images.py` bounds.

    The per-image cap, the aggregate cap, the image-count cap, the decoded-size
    check performed *before* a data URL is decoded, the MIME allowlist with
    magic-byte confirmation, and the DNS-rebinding-safe download all live in
    `images.py` / `network_policy.py`. This function is the FastAPI boundary:
    it turns a policy refusal into a 400 and nothing else.
    """
    if not images:
        return []

    try:
        return materialize_images(
            [image.url for image in images],
            os.path.join(home_dir, "exec-images"),
            IMAGE_LIMITS,
        )
    except ImagePolicyError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


def _exec_prompt(payload: ExecRequest, cancelled: Optional[threading.Event] = None,
                 emit: Optional[Callable[[dict], None]] = None) -> dict:
    """One CLI turn. `emit` gets the `start` and `text` events of a Claude answer while it is written."""
    if cancelled is not None and cancelled.is_set():
        raise ExecCancelled("exec cancelled")
    prompt = payload.prompt.strip()
    if prompt == "":
        raise HTTPException(status_code=400, detail="prompt is required")

    engine = payload.engine
    timeout = payload.timeout_seconds or 30.0
    web_search_policy = None
    if payload.web_search is not None:
        if engine not in websearch.OPTIONS:
            raise HTTPException(400, f"{engine} exec does not support web_search")
        try:
            web_search_policy = websearch.validate_options(payload.web_search, engine)
        except websearch.PolicyError as exc:
            raise HTTPException(400, str(exc)) from None
    if engine in ("grok", "kimi"):
        backend = grok if engine == "grok" else kimi
        supplied = [name for name in ("max_tokens", "temperature", "top_p", "top_k", "stop_sequences")
                    if getattr(payload, name) is not None]
        if engine == "kimi" and payload.effort is not None:
            supplied.append("effort")
        if supplied:
            raise HTTPException(400, f"{engine} CLI cannot enforce: {', '.join(supplied)}")
        if payload.images:
            raise HTTPException(400, f"{engine} runner image inputs are not supported")
        env, home_dir, _auth_path = backend.prepare_env(
            payload.auth_json, engine_env.RUNNER_HOME_PARENT, timeout + backend.REFRESH_BUFFER_SECONDS)
    else:
        env, home_dir, _auth_path = engines.prepare_env(payload.auth_json, engine)
    try:
        timeout = payload.timeout_seconds or 30.0
        image_paths = _materialize_exec_images(payload.images or [], home_dir)
        if web_search_policy is not None and engine == "claude":
            return claude.exec_web_search(payload, prompt, env, home_dir, web_search_policy, timeout, cancelled,
                                          image_paths)
        stdin_path = None
        debug_file = None
        watch = None
        live = None
        if engine == "claude":
            watch = claude.stop_watch(payload)
            if emit is not None and watch is None:
                live = claude_stream.TextStream(emit)
            debug_file = os.path.join(home_dir, "cli-debug.log")
            system_file = None
            if payload.system and len(payload.system.strip().encode("utf-8")) > ARGV_SAFE_BYTES:
                system_file = write_exec_file(home_dir, "system-prompt.txt", payload.system.strip())
            blocks = claude.prompt_blocks(payload, prompt)
            composed = bool(image_paths) or len(blocks) > 1 or claude.starts_with_command(prompt)
            if composed:
                stdin_path = write_exec_file(home_dir, "input.jsonl", claude.stream_input(blocks, image_paths))
                if image_paths:
                    shutil.rmtree(os.path.dirname(image_paths[0]), ignore_errors=True)
            elif len(prompt.encode("utf-8")) > ARGV_SAFE_BYTES:
                stdin_path = write_exec_file(home_dir, "prompt.txt", prompt)
            cmd = claude.build_command(
                prompt,
                payload.model,
                system=payload.system,
                max_tokens=payload.max_tokens,
                output_format="json" if watch is None and live is None else "stream-json",
                system_file=system_file,
                prompt_via_stdin=stdin_path is not None,
                stream_input=composed,
                partial=watch is not None or live is not None,
                debug_file=debug_file,
                effort=payload.effort,
            )
        elif engine == "grok":
            cmd = grok.build_command(prompt, home_dir, payload.model, payload.system, payload.effort)
        elif engine == "kimi":
            cmd = kimi.build_command(prompt, home_dir, payload.model, payload.system)
        elif engine == "codex":
            search = websearch.codex_settings(web_search_policy) if web_search_policy is not None else None
            if len(prompt.encode("utf-8")) > ARGV_SAFE_BYTES:
                # `codex exec -` reads the prompt from stdin.
                stdin_path = write_exec_file(home_dir, "prompt.txt", prompt)
            cmd = codex.build_command("-" if stdin_path else prompt, payload.model, image_paths,
                                      json_output=True, catalog=True, search=search, effort=payload.effort)
        start = time.perf_counter()
        proc = None
        outcome = "error"
        try:
            proc = run_prompt_process(
                cmd,
                env=env,
                timeout=timeout,
                cancelled=cancelled,
                # Only when used: callers and stubs without the keyword keep working.
                **({"stdin_path": stdin_path} if stdin_path else {}),
                **({"stop_when": watch.feed} if watch is not None else {}),
                **({"stop_when": live.feed, "max_output_bytes": MAX_STREAM_BYTES} if live is not None else {}),
            )
            outcome = "exit"
        except ExecCancelled:
            outcome = "cancelled"
            raise
        except subprocess.TimeoutExpired:
            outcome = "timeout"
            raise
        finally:
            _log_exec(engine, payload, outcome, proc, int((time.perf_counter() - start) * 1000), debug_file, watch,
                      int((live.first_text_at - start) * 1000) if live is not None and live.first_text_at else None)
        latency_ms = int((time.perf_counter() - start) * 1000)
        stdout = (proc.stdout or "").strip()
        stderr = (proc.stderr or "").strip()

        result: dict = {
            "latency_ms": latency_ms,
            "reachable": True,
        }

        # No credential readback: exec HOMEs carry no spendable refresh
        # material, so the CLI cannot rotate the shared grant and any temp-file
        # rewrite carries no lineage worth returning.

        if watch is not None and getattr(proc, "stopped_early", False):
            result.update(claude.stopped_result(watch))
            return result
        if live is not None and live.broken:
            # The CLI began its answer anew, and the first one is already with the caller.
            result.update(status="fail", output="",
                          error="the connection to the provider broke while the answer was being written")
            return result

        parsed = (claude.parse_result(stdout) if engine == "claude" else
                  grok.parse_result(stdout) if engine == "grok" else
                  kimi.parse_result(stdout) if engine == "kimi" else codex.parse_result(stdout))

        if proc.returncode != 0:
            result["status"] = "fail"
            result["output"] = ""
            if engine == "codex":
                # JSONL may contain reasoning and tool events. Only the
                # engine's diagnostic fields may be returned as errors.
                parts = [stderr, parsed["error"] if parsed is not None else ""]
                message = "\n".join(p for p in parts if p).strip()
            else:
                message = "\n".join(p for p in (stderr, stdout) if p).strip()
                # `--output-format json` can still carry a usable error message.
                if parsed is not None and parsed["output"]:
                    message = parsed["output"]
            # Native CLI banners can fill the field before the provider's
            # actual error appears. Keep the diagnostic tail, like probes do.
            result["error"] = message[-500:] if message else f"{engine} exec failed"
            return result

        if engine == "kimi":
            if parsed is None:
                result.update(status="fail", output="", error="kimi exec returned an unexpected output format")
            else:
                result.update(parsed, status="ok")
            return result

        if engine == "grok":
            if parsed is None:
                result.update(status="fail", output="", error="grok exec returned an unexpected output format")
                return result
            result.update(parsed)
            result["status"] = "ok" if parsed["native_stop_reason"] in ("end_turn", "max_tokens", "refusal") else "fail"
            if result["status"] == "fail":
                result["error"] = "grok generation did not finish successfully"
            return result

        if engine == "claude":
            if parsed is None:
                # 0-exit but not the JSON shape we always request — see
                # claude.parse_result docstring for why this must not
                # fall back to raw stdout as reply text.
                result["status"] = "fail"
                result["output"] = ""
                result["error"] = "claude exec returned an unexpected output format"
                return result
            # Claude Code CLI can report an application-level failure
            # (is_error) inside a 0-exit JSON result, distinct from a
            # nonzero process exit.
            if parsed.pop("is_error"):
                result["status"] = "fail"
                result["output"] = ""
                result["error"] = (parsed["output"] or "claude exec failed")[:500]
                return result
            if live is not None:
                parsed["output"] = live.settle(parsed["output"])
                if parsed["output"] is None:
                    result.update(status="fail", output="", error="the finished answer differs from the streamed one")
                    return result
            result.update(parsed, status="ok")
            return result

        if parsed is None:
            result.update(status="fail", output="", error="codex exec returned an unexpected output format")
        elif parsed["failed"]:
            result.update(status="fail", output="", error=(parsed["error"] or "codex exec failed")[-500:])
        else:
            result.update(status="ok", output=parsed["output"], finish_reason=parsed["finish_reason"])
            if web_search_policy is not None:
                result["web_search"] = websearch.transcript(parsed["content"])
        return result
    finally:
        shutil.rmtree(home_dir, ignore_errors=True)


@app.get("/exec")
def exec_health():
    return {"status": "ok"}


@app.post("/exec")
async def exec_prompt(payload: ExecRequest, request: Request):
    _require_runner_auth(request)
    if payload.stream:
        return ExecStream(payload)
    cancelled = threading.Event()
    work = asyncio.create_task(asyncio.to_thread(_exec_prompt, payload, cancelled))
    try:
        while True:
            done, _ = await asyncio.wait({work}, timeout=0.1)
            if await request.is_disconnected():
                raise HTTPException(status_code=499, detail="exec cancelled")
            if done:
                return await work
    except Exception as exc:  # noqa: BLE001
        raise _exec_failure(exc) from None
    finally:
        cancelled.set()
        await _settled(work)


def _exec_failure(exc: BaseException) -> HTTPException:
    """The HTTP answer of a failed exec; a stream carries its status and detail in the `error` event."""
    if isinstance(exc, HTTPException):
        return exc
    if isinstance(exc, ExecCancelled):
        return HTTPException(status_code=499, detail="exec cancelled")
    if isinstance(exc, subprocess.TimeoutExpired):
        return HTTPException(status_code=504, detail="exec timeout")
    if isinstance(exc, NativeOutputError):
        return HTTPException(status_code=502, detail=str(exc))
    return HTTPException(status_code=500, detail=str(exc))


async def _settled(work: asyncio.Task) -> None:
    """Wait for the exec's worker thread, whatever happens to the caller.

    Cancelling an asyncio task does not stop its thread. Let that thread
    terminate and reap its process group before it removes the home.
    """
    while not work.done():
        try:
            await asyncio.shield(work)
        except asyncio.CancelledError:
            continue
        except Exception:  # noqa: BLE001
            break
    # Retrieve an exception after disconnect/cancellation to avoid an
    # unobserved-task warning; the original HTTP/cancellation result wins.
    if work.done() and not work.cancelled():
        work.exception()


#: Silence before a streamed exec sends a `ping` line.
STREAM_PING_SECONDS = 5.0


class ExecStream(Response):
    """`/exec` as NDJSON: events while the CLI runs, then one `result` or `error`.

    `result` holds the object a plain exec answers with. Nothing but the events
    of `claude_stream.TextStream` leaves the run before it, never a raw line of
    the CLI. A closed connection stops the run like that of a plain exec.
    """

    media_type = "application/x-ndjson"

    def __init__(self, payload: ExecRequest):
        super().__init__()
        self.payload = payload

    async def __call__(self, scope, receive, send) -> None:
        loop = asyncio.get_running_loop()
        events: asyncio.Queue = asyncio.Queue()
        cancelled = threading.Event()
        work = asyncio.create_task(asyncio.to_thread(
            _exec_prompt, self.payload, cancelled, lambda event: loop.call_soon_threadsafe(events.put_nowait, event)))
        # After the thread's last event: both reach the loop in the order they were made.
        work.add_done_callback(lambda _: events.put_nowait(None))

        async def write(event: dict) -> None:
            await send({"type": "http.response.body", "body": json.dumps(event).encode() + b"\n", "more_body": True})

        async def stream() -> None:
            await send({"type": "http.response.start", "status": 200, "headers": [
                (b"content-type", b"application/x-ndjson"), (b"cache-control", b"no-store")]})
            while True:
                try:
                    event = await asyncio.wait_for(events.get(), STREAM_PING_SECONDS)
                except asyncio.TimeoutError:
                    event = {"type": "ping"}
                if event is None:
                    break
                await write(event)
            try:
                final = {"type": "result", "result": work.result()}
            except Exception as exc:  # noqa: BLE001
                failure = _exec_failure(exc)
                final = {"type": "error", "status": failure.status_code, "detail": failure.detail}
            await write(final)
            await send({"type": "http.response.body", "body": b""})

        async def disconnected() -> None:
            while (await receive())["type"] != "http.disconnect":
                pass

        streaming, watching = asyncio.ensure_future(stream()), asyncio.ensure_future(disconnected())
        try:
            await asyncio.wait({streaming, watching}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            cancelled.set()
            watching.cancel()
            if not streaming.done():
                streaming.cancel()
            await asyncio.gather(streaming, watching, return_exceptions=True)
            await _settled(work)


# Inference-only product assistant; tools remain in the API process.
register_chatty(app, _require_runner_auth, engines.prepare_env, claude.CLI_PATH, grok, _ENGINE_RUNTIME, kimi)
