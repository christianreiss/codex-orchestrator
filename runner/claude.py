"""Claude Code CLI: credential projection, command lines, native JSON, verification.

The same function names as `grok.py` and `kimi.py` (`prepare_env`,
`build_command`, `parse_result`, `run`, `version`, `verify`). Every temp HOME
written here is refresh-incapable; see `probe_credentials`.
"""

import base64
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from typing import Optional

import httpx
from fastapi import HTTPException

import claude_stream
import engine_env
import no_tools
import websearch
from engine_env import (
    DEFAULT_TIMEOUT,
    is_definitive_auth_rejection,
    minimal_subprocess_env,
    usage_limited_probe_result,
    write_exec_file,
)
from exec_process import run_prompt_process
from images import sniff_image_type


ANTHROPIC_API_BASE = os.getenv("ANTHROPIC_API_BASE", "https://api.anthropic.com").rstrip("/")


CLI_PATH = shutil.which("claude") or "/usr/local/bin/claude"


def extract_token(auth_json: dict) -> Optional[str]:
    """Resolve the same effective Claude credential the wrapper will use."""
    oauth = auth_json.get("claudeAiOauth", {})
    if isinstance(oauth, dict):
        candidate = oauth.get("accessToken")
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    for key in ("api_key", "anthropic_api_key", "ANTHROPIC_API_KEY"):
        candidate = auth_json.get(key)
        if isinstance(candidate, str) and candidate.strip():
            resolved = candidate.strip()
            return None if resolved.lower().startswith("sk-ant-oat") else resolved
    tokens = auth_json.get("tokens", {})
    if isinstance(tokens, dict):
        for key in ("anthropic_api_key", "ANTHROPIC_API_KEY"):
            candidate = tokens.get(key)
            if isinstance(candidate, str) and candidate.strip():
                resolved = candidate.strip()
                return None if resolved.lower().startswith("sk-ant-oat") else resolved
    auths = auth_json.get("auths", {})
    if isinstance(auths, dict):
        anthropic_entry = auths.get("api.anthropic.com")
        if isinstance(anthropic_entry, dict):
            token = anthropic_entry.get("token")
            if isinstance(token, str) and token.strip():
                resolved = token.strip()
                return None if resolved.lower().startswith("sk-ant-oat") else resolved
    return None


def has_oauth(auth_json: dict) -> bool:
    oauth = auth_json.get("claudeAiOauth", {})
    if isinstance(oauth, dict):
        candidate = oauth.get("accessToken")
        return isinstance(candidate, str) and candidate.strip() != ""
    return False


def native_credentials(auth_json: dict) -> dict:
    """Project an orchestrator envelope onto Claude Code's native file shape."""
    oauth = auth_json.get("claudeAiOauth", {})
    if isinstance(oauth, dict):
        candidate = oauth.get("accessToken")
        if isinstance(candidate, str) and candidate.strip():
            return {"claudeAiOauth": dict(oauth)}
    return auth_json


def probe_credentials(auth_json: dict) -> dict:
    """Native projection minus refresh material, for verification probes.

    The canonical OAuth grant is shared with every host's own Claude Code, and
    Anthropic rotates the refresh token on every refresh: a probe-side refresh
    spends a token a host may hold a sibling of, and a replayed spent token gets
    the whole grant family revoked. A probe must therefore never be able to
    refresh — it validates the access token it was given, nothing more.
    """
    native = native_credentials(auth_json)
    oauth = native.get("claudeAiOauth")
    if isinstance(oauth, dict):
        stripped = {
            key: value
            for key, value in oauth.items()
            if key not in ("refreshToken", "refreshTokenExpiresAt")
        }
        return {"claudeAiOauth": stripped}
    return native


def auth_headers(token: str) -> dict:
    if token.startswith("sk-ant-oat"):
        return {"Authorization": f"Bearer {token}"}
    return {"x-api-key": token}


def version(env: Optional[dict] = None) -> str:
    try:
        proc = run_prompt_process(
            [CLI_PATH, "--version"],
            env=env,
            timeout=5,
        )
        if proc.returncode != 0:
            return "unknown"
        text = proc.stdout.strip()
        match = re.search(r"\b\d+\.\d+\.\d+\b", text)
        if match:
            return match.group(0)
        parts = text.split()
        return parts[0] if parts else "unknown"
    except Exception:
        return "unavailable"


def prepare_env(auth_json: dict) -> tuple[dict, str, str]:
    """Set up a temp HOME for Claude CLI validation/execution.

    Always writes refresh-stripped credentials: no CLI endpoint may ever
    rotate the shared OAuth grant (see probe_credentials). The
    deliberate, fenced spend is /refresh-claude, which writes no HOME.
    """
    # Apply the same projection to optional debug captures as to the CLI HOME.
    # A persistent debug file must not retain the fleet's spendable refresh grant.
    credentials = probe_credentials(auth_json)
    token = extract_token(auth_json)
    if token is None or token.strip() == "":
        raise HTTPException(status_code=400, detail="no usable Anthropic token in auth_json")

    env = minimal_subprocess_env()
    try:
        home_dir = tempfile.mkdtemp(prefix="claude-runner-", dir=engine_env.RUNNER_HOME_PARENT)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"failed to create runner home: {exc}")
    env["HOME"] = home_dir
    tmp_dir = os.path.join(home_dir, "tmp")
    os.makedirs(tmp_dir, exist_ok=True)
    env["TMPDIR"] = tmp_dir
    env["TMP"] = tmp_dir
    env["TEMP"] = tmp_dir
    # No @file attachments and never the account's claude.ai connectors.
    env.update(no_tools.CLAUDE_ENV)

    # Store only the refresh-incapable native credentials for CLI execution.
    # Native Claude Code account-login credentials are *not* public Anthropic API
    # keys. The orchestrator envelope also carries last_refresh/auths metadata;
    # never put those wrapper/server fields in Claude's native credential file.
    # Current Claude versions may rewrite a non-native envelope to an empty
    # object, which looks like a destructive token rotation to the API.
    claude_dir = os.path.join(home_dir, ".claude")
    os.makedirs(claude_dir, exist_ok=True)
    auth_path = os.path.join(claude_dir, ".credentials.json")
    try:
        with open(auth_path, "w", encoding="utf-8") as fh:
            json.dump(credentials, fh)
        os.chmod(auth_path, 0o600)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"failed to write credentials.json: {exc}")

    if has_oauth(auth_json) or token.startswith("sk-ant-oat"):
        env.pop("ANTHROPIC_API_KEY", None)
    else:
        env["ANTHROPIC_API_KEY"] = token

    return env, home_dir, auth_path


def credential_readback(auth_path: str, original_auth: dict) -> dict:
    """Return an explicit post-probe state for the native credential file."""
    try:
        with open(auth_path, "r", encoding="utf-8") as fh:
            updated_auth = json.load(fh)
    except Exception as exc:  # noqa: BLE001
        return {
            "auth_readback": "error",
            "auth_readback_error": f"{type(exc).__name__}: {exc}"[:400],
        }
    if not isinstance(updated_auth, dict):
        return {
            "auth_readback": "error",
            "auth_readback_error": "credential file did not contain a JSON object",
        }
    if updated_auth == original_auth:
        return {"auth_readback": "unchanged"}
    return {"auth_readback": "updated", "updated_auth": updated_auth}


def verify(payload) -> dict:
    """Validate Claude credentials.

    Genuine Anthropic API keys can use a lightweight HTTP probe. Claude Code
    OAuth credentials must be validated through the native Claude CLI, because
    their access token is not accepted as a public Anthropic API key.
    """
    token = extract_token(payload.auth_json)
    if token is None or token.strip() == "":
        raise HTTPException(status_code=400, detail="no usable Anthropic token in auth_json")

    timeout = payload.timeout_seconds or DEFAULT_TIMEOUT
    if has_oauth(payload.auth_json) or token.startswith("sk-ant-oat"):
        env, home_dir, auth_path = prepare_env(payload.auth_json)
        try:
            probe_started = time.perf_counter()
            try:
                proc, latency_ms = run("Reply Banana if this works.", env, timeout)
            except subprocess.TimeoutExpired:
                result = {
                    "status": "fail",
                    "latency_ms": int((time.perf_counter() - probe_started) * 1000),
                    "reachable": False,
                    "definitive": False,
                    "claude_version": version(env),
                    "native_oauth": True,
                    "reason": "Claude CLI probe timed out",
                    # Probe HOMEs carry no refresh material, so the submitted
                    # credential lineage cannot have been consumed or rotated.
                    "auth_readback": "unchanged",
                }
                return result
            stdout = (proc.stdout or "").strip()
            stderr = (proc.stderr or "").strip()
            ok = proc.returncode == 0 and "banana" in stdout.lower()
            parts = [p for p in [stderr, stdout] if p]
            message = "\n".join(parts).strip()
            result = {
                "status": "ok" if ok else "fail",
                "latency_ms": latency_ms,
                "reachable": True,
                "definitive": ok or is_definitive_auth_rejection(message),
                "claude_version": version(env),
                "native_oauth": True,
                # See above: rotation is impossible without a refresh token, so
                # any CLI rewrite of the stripped probe file carries no lineage.
                "auth_readback": "unchanged",
            }
            if not ok:
                limited = usage_limited_probe_result(result, message) if proc.returncode != 0 else None
                if limited is not None:
                    return limited
                result["reason"] = message[:400] if message else "probe failed"
            return result
        finally:
            shutil.rmtree(home_dir, ignore_errors=True)

    # API-key probes do not launch the native CLI, so collect its fleet
    # telemetry once here. OAuth probes collect the version from their isolated
    # HOME after the probe; doing both could consume two five-second version
    # budgets and overrun the API's bounded readback grace.
    cli_version = version()
    start = time.perf_counter()
    try:
        # The model list needs a valid key and no model name: naming one would
        # fail every key on the day that model retires.
        resp = httpx.get(
            f"{ANTHROPIC_API_BASE}/v1/models",
            params={"limit": 1},
            headers={**auth_headers(token), "anthropic-version": "2023-06-01"},
            timeout=timeout,
        )
        latency_ms = int((time.perf_counter() - start) * 1000)

        if resp.status_code == 200:
            body = resp.json()
            ok = isinstance(body, dict) and isinstance(body.get("data"), list)
            result = {
                "status": "ok" if ok else "fail",
                "latency_ms": latency_ms,
                "reachable": True,
                "definitive": ok,
                "auth_readback": "not_applicable",
                "claude_version": cli_version,
            }
            if not ok:
                result["reason"] = f"unexpected response: {resp.text[:200]}"
            return result

        error_text = resp.text[:400]
        error_type = ""
        try:
            error_body = resp.json()
            if isinstance(error_body, dict):
                error = error_body.get("error")
                if isinstance(error, dict):
                    error_type = str(error.get("type") or "")
        except Exception:
            error_type = ""
        if resp.status_code == 429 and error_type == "rate_limit_error":
            return {
                "status": "ok",
                "latency_ms": latency_ms,
                "reachable": True,
                "definitive": True,
                "auth_limited": True,
                "auth_readback": "not_applicable",
                "reason": "Anthropic accepted the credential but returned rate_limit_error",
                "claude_version": cli_version,
            }
        # A permission error can be account policy rather than bad credentials. Only Anthropic's
        # authentication_error/401 is safe to turn into a fleet-wide auth
        # failure.
        auth_rejected = resp.status_code == 401 or (
            400 <= resp.status_code < 500 and error_type == "authentication_error"
        )
        return {
            "status": "fail",
            "latency_ms": latency_ms,
            "reachable": True,
            "definitive": auth_rejected,
            "auth_readback": "not_applicable",
            "reason": f"HTTP {resp.status_code}: {error_text}",
            "claude_version": cli_version,
        }
    except httpx.TimeoutException:
        latency_ms = int((time.perf_counter() - start) * 1000)
        return {
            "status": "fail",
            "latency_ms": latency_ms,
            "reachable": False,
            "definitive": False,
            "auth_readback": "not_applicable",
            "reason": "timeout contacting Anthropic API",
            "claude_version": cli_version,
        }
    except Exception as exc:
        latency_ms = int((time.perf_counter() - start) * 1000)
        return {
            "status": "fail",
            "latency_ms": latency_ms,
            "reachable": False,
            "definitive": False,
            "auth_readback": "not_applicable",
            "reason": str(exc)[:400],
            "claude_version": cli_version,
        }


def build_command(
    prompt: str,
    model: Optional[str] = None,
    system: Optional[str] = None,
    max_tokens: Optional[int] = None,
    output_format: Optional[str] = None,
    system_file: Optional[str] = None,
    prompt_via_stdin: bool = False,
    stream_input: bool = False,
    partial: bool = True,
    debug_file: Optional[str] = None,
    effort: Optional[str] = None,
) -> list[str]:
    """The `claude --print` command line, without any built-in tool.

    `system_file` replaces `--system-prompt` with `--system-prompt-file`, and
    `prompt_via_stdin` leaves the prompt off the command line (the caller feeds
    it as stdin): both for payloads too large for one argv entry.
    `stream_input` reads stdin as the stream-json message of
    `stream_input`, the only way to hand the CLI an image, a prompt that
    starts with a command name or a conversation in blocks. `partial=False`
    leaves the text deltas out of stream-json output: nobody reads them, and
    they count against the output budget.
    """
    cmd = [CLI_PATH, "--print"]
    if isinstance(model, str) and model.strip():
        cmd.extend(["--model", model.strip()])
    if effort:
        cmd.extend(["--effort", effort])
    # Claude Code CLI has no --max-tokens flag (confirmed live: the process
    # exits non-zero with "error: unknown option '--max-tokens'"). There is
    # currently no CLI-level way to cap output length on this path, so
    # max_tokens is accepted for wire-format validation but not forwarded.
    if system_file:
        cmd.extend(["--system-prompt-file", system_file])
    elif isinstance(system, str) and system.strip():
        cmd.extend(["--system-prompt", system.strip()])
    cmd.extend(no_tools.CLAUDE_SWITCHES)
    if stream_input:
        # The CLI accepts this input only together with stream-json output.
        cmd.extend(["--input-format", "stream-json"])
        output_format = "stream-json"
    if isinstance(output_format, str) and output_format.strip():
        cmd.extend(["--output-format", output_format.strip()])
        if output_format.strip() == "json":
            # Every message, not only the result: the result's text is just
            # the last content block (see answer_text).
            cmd.append("--verbose")
        elif output_format.strip() == "stream-json":
            cmd.append("--verbose")
            if partial:
                # Text as it is written, for the stop texts (claude_stream.StopWatch).
                cmd.append("--include-partial-messages")
    if debug_file:
        # The CLI's own trace of its API calls (first byte, stream stalls,
        # retries), read by _log_exec when a run is slow or does not finish.
        cmd.extend(["--debug-file", debug_file])
    if prompt_via_stdin or stream_input:
        return cmd
    # "--" prevents a prompt that begins with "-" from being parsed as a CLI flag.
    cmd.extend(["--", prompt])
    return cmd


def starts_with_command(prompt: str) -> bool:
    """Whether Claude Code would read the prompt as one of its own commands.

    Even with `--print` it answers `/context` or `/compact` itself, replaces
    `/review` or `/init` with its own prompt and adds a note to an unknown
    `/name`; `--disable-slash-commands` still answers the built-in ones. Such
    a prompt goes as a `stream_input` message, which the CLI delivers as
    written (2.1.337; probe_no_tools re-proves the delivery on every pin, last
    on 2.1.358).
    """
    return prompt.lstrip().startswith("/")


def prompt_blocks(payload, prompt: str) -> list[str]:
    """The conversation as one text block per turn, or the whole prompt as one.

    The provider caches a message block by block, so a follow-up request finds
    the turns it repeats; one growing text is a new block every time and is
    written to the cache anew (2.1.358, Opus 5.6 and Haiku 5.5: 0 against
    20,542 of 20,930 tokens read on the second turn). It needs no cache marker
    of ours: the CLI already sends three of the four a request may carry.
    """
    parts = payload.prompt_parts or []
    return parts if "".join(parts) == payload.prompt else [prompt]


def stream_input(blocks: list[str], image_paths: list[str]) -> str:
    """The turn as one stream-json user message: the images, then the text blocks.

    `client_composed` tells the CLI that no person typed the text, so it sends
    it as written: no command dispatch, no `@path` expansion.
    """
    content: list[dict] = []
    for path in image_paths:
        with open(path, "rb") as handle:
            raw = handle.read()
        content.append({"type": "image", "source": {
            "type": "base64", "media_type": sniff_image_type(raw), "data": base64.b64encode(raw).decode("ascii"),
        }})
    content.extend({"type": "text", "text": block} for block in blocks)
    return json.dumps({"type": "user", "message": {"role": "user", "content": content},
                       "client_composed": True}) + "\n"


def stdout_messages(stdout: str) -> object:
    """`--output-format json` (one value) or stream-json (one object per line) stdout, parsed."""
    try:
        return json.loads(stdout)
    except (json.JSONDecodeError, ValueError):
        items = claude_stream.messages(stdout)
        if not items:
            raise
        return items


def result_object(parsed: object) -> Optional[dict]:
    """The `result` object of `--output-format json` stdout, with or without `--verbose`."""
    if isinstance(parsed, list):
        parsed = next((item for item in reversed(parsed)
                       if isinstance(item, dict) and item.get("type") == "result"), None)
    return parsed if isinstance(parsed, dict) else None


def answer_text(messages: list) -> Optional[str]:
    """Every text block of the final answer, from `--verbose` json stdout.

    The result's `result` field is only the text of the answer's *last*
    content block (Claude Code 2.1.336). An answer that thinks between two
    text blocks loses everything before the last one: Hermes' Amazon cron got
    8 characters (`[SILENT]`) of a 10,062-token answer, 856 of them thinking,
    on 2026-12-06 at 16:00 UTC. The answer is every assistant text block
    after the last user message (tool results included), in order.
    """
    texts: list[str] = []
    for item in messages:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "user":
            texts = []
        elif item.get("type") == "assistant":
            content = (item.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else []:
                if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                    if block["text"].strip():
                        texts.append(block["text"])
    return "\n\n".join(texts) if texts else None


def parse_result(stdout: str) -> Optional[dict]:
    """Parse `claude --print --output-format json` stdout into output+usage.

    Returns None if `stdout` isn't the expected shape at all (unparseable, or
    valid JSON missing a `result` field). The caller must NOT fall back to
    treating raw `stdout` as reply text in that case: since this backend
    always requests `--output-format json` for the claude engine, a 0-exit
    process that didn't produce that shape is untrustworthy — passing it
    through as-is risks dumping a raw JSON blob to the caller as if it were
    the assistant's reply, which is worse than the bug this exists to fix.
    Fail closed instead (see call site).
    """
    try:
        raw = stdout_messages(stdout)
    except (json.JSONDecodeError, ValueError):
        return None
    parsed = result_object(raw)
    if parsed is None or not isinstance(parsed.get("result"), str):
        return None
    output = parsed["result"]
    if isinstance(raw, list) and not parsed.get("is_error"):
        output = answer_text(raw) or output
    usage = parsed.get("usage") if isinstance(parsed.get("usage"), dict) else {}

    def count(value: object) -> Optional[int]:
        return value if type(value) is int and 0 <= value <= 2**53 - 1 else None

    counts = {key: count(usage.get(key)) for key in (
        "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens",
    )}
    details = usage.get("output_tokens_details")
    native_reason = parsed.get("stop_reason")
    if not isinstance(native_reason, str) or not native_reason.strip():
        native_reason = None
    finish_reason = {
        "end_turn": "stop", "stop_sequence": "stop", "max_tokens": "length",
        "model_context_window_exceeded": "length", "refusal": "content_filter",
    }.get(native_reason)
    return {
        "output": output,
        "is_error": bool(parsed.get("is_error")),
        "native_stop_reason": native_reason,
        "finish_reason": finish_reason,
        "usage_known": all(value is not None for value in counts.values()),
        "reasoning_tokens": count(details.get("thinking_tokens")) if isinstance(details, dict) else None,
        **counts,
    }


def run(prompt: str, env: dict, timeout: float) -> tuple[subprocess.CompletedProcess[str], int]:
    cmd = build_command(prompt)
    start = time.perf_counter()
    proc = run_prompt_process(cmd, env=env, timeout=timeout)
    latency_ms = int((time.perf_counter() - start) * 1000)
    return proc, latency_ms


def stop_watch(payload) -> Optional[claude_stream.StopWatch]:
    """The watcher of a gateway tool turn; None for a turn without stop markers."""
    if not (payload.stop_texts or payload.call_tags or payload.end_texts):
        return None
    pairs, quoted = ([(pair[0][:200], pair[1][:200]) for pair in tags or [] if len(pair) == 2]
                     for tags in (payload.call_tags, payload.quoted_tags))
    return claude_stream.StopWatch([text[:200] for text in payload.stop_texts or []], pairs,
                                   [text[:200] for text in payload.end_texts or []], quoted)


def stopped_result(watch: claude_stream.StopWatch) -> dict:
    """A run stopped at a stop text: the answer is what came before it. The CLI
    wrote no result, so usage is unknown."""
    return {
        "status": "ok", "output": watch.answer(), "native_stop_reason": "stop_sequence", "finish_reason": "stop",
        "usage_known": False, "reasoning_tokens": None, "input_tokens": None, "output_tokens": None,
        "cache_creation_input_tokens": None, "cache_read_input_tokens": None,
    }


def exec_web_search(
    payload,
    prompt: str,
    env: dict,
    home_dir: str,
    policy: dict,
    timeout: float,
    cancelled: Optional[threading.Event],
    image_paths: Optional[list[str]] = None,
) -> dict:
    """A Claude turn whose only tool is the CLI's native WebSearch (see websearch.py).

    Same result contract as the plain Claude exec, plus `web_search`: the
    protocol marker the API requires before it answers with search blocks,
    the provider searches that ran and the ordered text/search blocks. A
    gateway tool turn stops at its markers here too, with the searches so far.
    """
    system = (payload.system or "").strip()
    blocks = prompt_blocks(payload, prompt)
    composed = bool(image_paths) or len(blocks) > 1 or starts_with_command(prompt)
    watch = stop_watch(payload)
    cmd = websearch.build_command(
        CLI_PATH, home_dir=home_dir, policy=policy, model=payload.model,
        system_file=write_exec_file(home_dir, "system-prompt.txt", system) if system else None,
        stream_input=composed, partial=watch is not None, effort=payload.effort,
    )
    stdin_path = (write_exec_file(home_dir, "input.jsonl", stream_input(blocks, image_paths or [])) if composed
                  else write_exec_file(home_dir, "prompt.txt", prompt))
    start = time.perf_counter()
    # The private HOME is the working directory: the CLI has no file tools,
    # and nothing under the runner's own directory is in reach.
    proc = run_prompt_process(cmd, env=env, timeout=timeout, cancelled=cancelled, cwd=home_dir, stdin_path=stdin_path,
                              **({"stop_when": watch.feed} if watch is not None else {}))
    result: dict = {"latency_ms": int((time.perf_counter() - start) * 1000), "reachable": True}
    if watch is not None and getattr(proc, "stopped_early", False):
        result.update(stopped_result(watch), web_search=websearch.stopped_transcript(proc.stdout, watch.answer()))
        return result
    parsed = websearch.parse_stream_result((proc.stdout or "").strip())
    if proc.returncode != 0 or parsed is None or parsed["is_error"]:
        # The stream carries the whole transcript; only the terminal result
        # text or stderr may become the error message.
        stderr = (proc.stderr or "").strip()
        if parsed is not None and parsed["error_subtype"] == "error_max_turns":
            message = f"claude web search turn exceeded {websearch.max_turns(policy)} turns"
        elif parsed is not None and parsed["output"]:
            message = parsed["output"]
        elif proc.returncode == 0 and parsed is None:
            message = "claude exec returned an unexpected output format"
        else:
            message = stderr
        result.update(status="fail", output="", error=message[-500:] if message else "claude exec failed")
        return result
    parsed.pop("is_error")
    parsed.pop("error_subtype")
    result.update(parsed, status="ok")
    return result
