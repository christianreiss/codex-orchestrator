"""Codex CLI: credential projection, command lines, native JSONL, verification.

The same function names as `grok.py` and `kimi.py` (`prepare_env`,
`build_command`, `parse_result`, `run`, `version`, `verify`). Every temp HOME
written here is refresh-incapable; see `probe_auth`.
"""

import json
import os
import shutil
import subprocess
import tempfile
import time
from typing import Optional

from fastapi import HTTPException

import engine_env
import no_tools
from engine_env import (
    DEFAULT_TIMEOUT,
    is_definitive_auth_rejection,
    minimal_subprocess_env,
    usage_limited_probe_result,
)
from exec_process import run_prompt_process


def extract_token(auth_json: dict) -> Optional[str]:
    """Resolve the credential exactly as native Codex AuthDotJson does."""
    mode = auth_json.get("auth_mode")
    tokens = auth_json.get("tokens", {})

    if mode is not None:
        if mode == "apikey":
            candidate = auth_json.get("OPENAI_API_KEY")
        elif mode in ("chatgpt", "chatgptAuthTokens"):
            candidate = tokens.get("access_token") if isinstance(tokens, dict) else None
        else:
            return None
        return candidate.strip() if isinstance(candidate, str) and candidate.strip() else None

    # AuthDotJson::resolved_mode infers PAT and Bedrock before API key, then
    # defaults to ChatGPT. Those non-fleet modes are deliberately unsupported.
    if auth_json.get("personal_access_token") is not None:
        return None
    if auth_json.get("bedrock_api_key") is not None:
        return None
    if auth_json.get("OPENAI_API_KEY") is not None:
        candidate = auth_json.get("OPENAI_API_KEY")
        return candidate.strip() if isinstance(candidate, str) and candidate.strip() else None

    candidate = tokens.get("access_token") if isinstance(tokens, dict) else None
    return candidate.strip() if isinstance(candidate, str) and candidate.strip() else None


def version(env: dict) -> str:
    try:
        proc = run_prompt_process(
            ["/usr/local/bin/codex", "--version"],
            env=env,
            timeout=5,
        )
    except Exception:
        return "unavailable"
    if proc.returncode != 0:
        return "unknown"
    parts = proc.stdout.strip().split()
    return parts[-1] if parts else "unknown"


def probe_auth(auth_json: dict) -> dict:
    """auth.json copy with nothing spendable, for verification probes.

    Same rationale as claude.probe_credentials: the canonical grant is shared
    with every host's own codex CLI, OpenAI rotates the refresh token per use,
    and a replayed spent token is a terminal "refresh token already used". The
    refresh token is blanked rather than deleted — codex's TokenData needs the
    key present to parse the ChatGPT token block at all (verified live: a
    deleted key makes codex send no auth header, an empty value probes fine).
    """
    tokens = auth_json.get("tokens")
    if not isinstance(tokens, dict) or "refresh_token" not in tokens:
        return auth_json
    stripped = dict(auth_json)
    stripped["tokens"] = {**tokens, "refresh_token": ""}
    return stripped


def prepare_env(auth_json: dict) -> tuple[dict, str, str]:
    # Every temp HOME this runner writes is refresh-incapable: no CLI endpoint —
    # verify, exec, or the skills/memories drafts — may ever spend the fleet's
    # rotating refresh token (see probe_auth). The deliberate, fenced
    # spend is /refresh-codex, which writes no HOME (oauth_refresh.py).
    auth_json = probe_auth(auth_json)
    token = extract_token(auth_json)
    if token is None or token.strip() == "":
        raise HTTPException(status_code=400, detail="no usable token in auth_json")

    env = minimal_subprocess_env()
    try:
        home_dir = tempfile.mkdtemp(prefix="codex-runner-", dir=engine_env.RUNNER_HOME_PARENT)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"failed to create runner home: {exc}")
    env["HOME"] = home_dir
    tmp_dir = os.path.join(home_dir, "tmp")
    os.makedirs(tmp_dir, exist_ok=True)
    env["TMPDIR"] = tmp_dir
    env["TMP"] = tmp_dir
    env["TEMP"] = tmp_dir
    codex_dir = os.path.join(home_dir, ".codex")
    os.makedirs(codex_dir, exist_ok=True)
    auth_path = os.path.join(codex_dir, "auth.json")
    try:
        with open(auth_path, "w", encoding="utf-8") as fh:
            json.dump(auth_json, fh)
        os.chmod(auth_path, 0o600)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"failed to write auth.json: {exc}")

    env.setdefault("CODEX_SYNC_BASE_URL", os.environ.get("CODEX_SYNC_BASE_URL", "http://api"))
    env["CODEX_SYNC_OPTIONAL"] = "1"
    env["CODEX_SYNC_BAKED"] = "0"
    env.update(no_tools.CODEX_ENV)

    return env, home_dir, auth_path


def _search_block(item: dict) -> Optional[dict]:
    """The neutral block of a `web_search` item, or None for a page it opened or read.

    Newer models search through Codex's own `web.run`, whose item carries the
    hits (and several queries, if the model batched them); the hosted tool of
    older ones reports the query only. Codex marks no search as failed.
    """
    action = item.get("action")
    if not isinstance(action, dict) or action.get("type") != "search":
        return None
    queries = [query for query in action.get("queries") or [action.get("query")] if isinstance(query, str) and query]
    results = [{"url": hit["url"], "title": hit["title"] if isinstance(hit.get("title"), str) and hit["title"] else hit["url"]}
               for hit in item.get("results") or [] if isinstance(hit, dict) and isinstance(hit.get("url"), str)]
    return {"type": "web_search", "id": None, "query": queries[0] if queries else "", "results": results,
            **({"queries": queries} if len(queries) > 1 else {})}


def parse_result(stdout: str) -> Optional[dict]:
    """Read the final agent message and explicit terminal event from native JSONL.

    `content` lists every message and web search in order (`websearch.transcript`).
    """
    output = ""
    content: list[dict] = []
    started = False
    terminal = None
    error = ""
    for line in stdout.split("\n"):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            return None
        if not isinstance(event, dict) or not isinstance(event.get("type"), str):
            return None
        kind = event["type"]
        if kind == "turn.started":
            if started or terminal:
                return None
            started = True
        elif kind == "item.completed" and started and terminal is None:
            item = event.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                output = item["text"].strip()
                if output:
                    content.append({"type": "text", "text": output})
            elif isinstance(item, dict) and item.get("type") == "web_search":
                block = _search_block(item)
                if block is not None:
                    content.append(block)
        elif kind in ("turn.completed", "turn.failed"):
            if not started or terminal:
                return None
            terminal = kind
            detail = event.get("error")
            if isinstance(detail, dict) and isinstance(detail.get("message"), str):
                error = detail["message"]
        elif kind == "error" and isinstance(event.get("message"), str):
            error = event["message"]
    if not started and not error:
        return None
    return {
        "output": output,
        "content": content,
        "finish_reason": "stop" if terminal == "turn.completed" and output else None,
        "failed": terminal == "turn.failed" or (terminal is None and bool(error)),
        "error": error,
    }


def build_command(
    prompt: str, model: Optional[str], image_paths: Optional[list[str]] = None, *, json_output: bool = False,
    catalog: bool = False, search: Optional[list[str]] = None, effort: Optional[str] = None,
) -> list[str]:
    """`catalog` also takes the tools out of the model's own description; the
    verification probe goes without, so its verdict never hangs on that file.
    `search` holds the settings of a web search turn (`websearch.codex_settings`)."""
    # Codex 0.174 exec honours the configured approval policy instead of forcing
    # `never` as 0.172 did, and then rejects every approval request it raises
    # (plus a stderr WARNING that would prefix failure messages). Pin the
    # pre-0.174 headless semantics; the read-only sandbox below is unchanged.
    cmd = ["/usr/local/bin/codex", "exec", "-c", 'approval_policy="never"', *no_tools.codex_args(model if catalog else None, search)]
    if json_output:
        cmd.append("--json")
    if isinstance(model, str) and model.strip():
        cmd.extend(["--model", model.strip()])
    if effort:
        cmd.extend(["-c", f'model_reasoning_effort="{effort}"'])
    for image_path in image_paths or []:
        cmd.extend(["--image", image_path])
    cmd.extend([
        "-s",
        "read-only",
        "--skip-git-repo-check",
        # "--" prevents a prompt that begins with "-" from being parsed as a CLI flag.
        "--",
        prompt,
    ])
    return cmd


def run(prompt: str, env: dict, timeout: float, model: Optional[str] = None) -> tuple[subprocess.CompletedProcess[str], int]:
    cmd = build_command(prompt, model)
    start = time.perf_counter()
    proc = run_prompt_process(cmd, env=env, timeout=timeout)
    latency_ms = int((time.perf_counter() - start) * 1000)
    return proc, latency_ms


def verify(payload) -> dict:
    env, home_dir, auth_path = prepare_env(payload.auth_json)
    try:
        timeout = payload.timeout_seconds or DEFAULT_TIMEOUT
        probe_model = os.getenv("RUNNER_CODEX_PROBE_MODEL", "gpt-6-astra").strip() or None
        probe_started = time.perf_counter()
        try:
            proc, latency_ms = run("Reply Banana if this works.", env, timeout, probe_model)
        except subprocess.TimeoutExpired:
            result = {
                "status": "fail",
                "latency_ms": int((time.perf_counter() - probe_started) * 1000),
                "reachable": False,
                "definitive": False,
                "codex_version": version(env),
                "reason": "Codex CLI probe timed out",
                # Probe HOMEs carry a blanked refresh token, so the submitted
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
            "codex_version": version(env),
            # See above: rotation is impossible with a blanked refresh token.
            "auth_readback": "unchanged",
        }
        if not ok:
            limited = usage_limited_probe_result(result, message) if proc.returncode != 0 else None
            if limited is not None:
                return limited
            # Native CLI banners can exceed this whole field. Preserve the
            # actual provider/model failure at the end instead of hiding it
            # behind the version, prompt and sandbox preamble.
            result["reason"] = message[-400:] if message else "probe failed"
        return result
    finally:
        shutil.rmtree(home_dir, ignore_errors=True)
