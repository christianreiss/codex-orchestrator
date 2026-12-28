"""Grok Build headless with `stream-json`: it streams text and resumes by session id.

MCP tools are reached through Grok's `search_tool` / `use_tool`. `use_tool` can
read its arguments from a file, which the `Read(**)` deny rule stops.
"""

import base64
import json
import os
import re
import urllib.parse
import uuid

import grok
from chat_engines import MINIMUM_CREDENTIAL_SECONDS, Outcome, Turn, home_parent
from chat_events import classify, count, failure
from chat_process import CliProcess

capabilities = {"images": True, "documents": "text", "web_search": True, "thinking": True, "efforts": True}
#: All a resume reads; the rest of the session directory is Grok's bookkeeping.
SESSION_FILES = ("chat_history.jsonl", "summary.json")
_LINK = re.compile(r"\[([^\]\n]{1,300})\]\((https?://[^)\s]+)\)")


def check(auth: dict) -> bool:
    _, credential = grok.selected_credential(auth)
    try:
        grok.require_lifetime(credential, MINIMUM_CREDENTIAL_SECONDS)
    except Exception as exc:  # noqa: BLE001 - HTTPException, told apart by its status
        if getattr(exc, "status_code", None) == 409:
            return False
        raise
    return True


def prepare(auth: dict) -> tuple[dict, str]:
    env, home, _ = grok.prepare_env(auth, home_parent(), MINIMUM_CREDENTIAL_SECONDS)
    env["GROK_MAX_RETRIES"] = "2"
    env["GROK_TELEMETRY_ENABLED"] = "false"
    return env, home


def version() -> str:
    return os.getenv("RUNNER_GROK_VERSION", "")


def _private(path: str, data: bytes) -> str:
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as handle:
        handle.write(data)
    return path


def _session_dir(turn: Turn, session: str) -> str:
    cwd = urllib.parse.quote(os.path.realpath(turn.work), safe="")
    return os.path.join(turn.home, ".grok", "sessions", cwd, session)


def _command(turn: Turn, session: str) -> list[str]:
    command = turn.prompt.lstrip().startswith("/")  # see grok.build_command
    blocks = [{"type": "text", "text": grok.user_query(turn.prompt) if command else turn.prompt},
              *({"type": "image", "mimeType": image.media_type, "data": base64.b64encode(image.data).decode("ascii")}
                for image in turn.images)]
    # A prompt file holding content blocks: the one way for an image of any size.
    prompt = _private(os.path.join(turn.home, "prompt.json"), json.dumps(blocks).encode())
    system = _private(os.path.join(turn.home, "system-prompt.txt"), turn.system.encode())
    mcp = turn.mcp is not None and bool(turn.tools)
    if mcp:
        _private(os.path.join(turn.home, ".grok", "config.toml"),
                 f"[mcp_servers.iris]\nurl = {json.dumps(turn.mcp.address)}\ntool_timeout_sec = 250\n".encode())
    # An empty allowlist is ignored, so without search it names a tool that is then removed.
    tools = "web_search" if turn.web_search else "todo_write"
    removed = ["web_fetch"] if turn.web_search else ["todo_write"]
    if not mcp:
        removed += ["search_tool", "use_tool"]
    cmd = [grok.CLI_PATH, "--no-leader", "--prompt-file", prompt, "--output-format", "stream-json",
           "--include-partial-messages", "--system-prompt-file", system, "--cwd", turn.work,
           "--permission-mode", "dontAsk", "--no-subagents", "--no-memory", "--no-plan",
           "--tools", tools, "--disallowed-tools", ",".join(removed),
           "--deny", "Read(**)", "--deny", "Edit(**)", "--deny", "Bash(*)"]
    if turn.web_search:
        cmd += ["--allow", "WebSearch"]
    else:
        cmd += ["--disable-web-search"]
    if mcp:
        cmd += ["--allow", "MCPTool(iris__*)"]
    if command:
        cmd.append("--verbatim")
    if turn.model:
        cmd += ["--model", turn.model]
    if turn.effort:
        cmd += ["--reasoning-effort", turn.effort]
    cmd += ["--resume" if turn.resume else "--session-id", session]
    return cmd


def _search(turn: Turn, item: dict) -> None:
    function = (item.get("tool_call") or {}).get("function") or {}
    if function.get("name") != "web_search":
        return
    try:
        query = json.loads(function.get("arguments") or "{}").get("query") or ""
    except (ValueError, AttributeError):
        query = ""
    found = (function.get("result") or {}).get("success")
    found = found if isinstance(found, dict) else {}
    titles = {url: title for title, url in _LINK.findall(str(found.get("content") or ""))}
    turn.events.search(str(item.get("call_id")), str(query), [
        {"url": url, "title": titles.get(url)} for url in found.get("citations") or [] if isinstance(url, str)])


async def run(turn: Turn) -> Outcome:
    if turn.resume:
        session, files = turn.resume
        if set(files) != set(SESSION_FILES):
            raise failure("session_missing")
        for name, data in files.items():
            _private(os.path.join(_session_dir(turn, session), name), data)
    else:
        session = str(uuid.uuid4())
    cli = await CliProcess.start(_command(turn, session), env=turn.env, cwd=turn.work)
    try:
        cli.close_stdin()
        turn.events.ready(turn.resume is not None)
        result, segment, errors = None, 0, []
        while (item := await cli.item()) is not None:
            kind = item.get("type")
            if kind == "assistant" and "timestamp_ms" in item:  # a delta; the whole message follows without
                for block in (item.get("message") or {}).get("content") or []:
                    if block.get("type") == "text":
                        turn.events.text(block.get("text"), block=segment)
            elif kind == "thinking":
                turn.events.thinking(item.get("text"))
            elif kind == "tool_call":
                segment += 1
                if item.get("subtype") == "completed":
                    _search(turn, item)
            elif kind == "error":
                errors.append(str(item.get("message") or item.get("error") or ""))
            elif kind == "result":
                result = item
        await cli.finish(10)
        if result is None or result.get("is_error") or result.get("subtype") != "success":
            text = " ".join([*errors, str((result or {}).get("result") or ""), cli.errors()])
            if turn.resume and not turn.events.wrote_text and "restore session" in text.lower():
                raise failure("session_missing")
            raise classify(text)
        usage = result.get("usage") or {}
        turn.events.usage(input=count(usage.get("inputTokens")), output=count(usage.get("outputTokens")),
                          cache_read=count(usage.get("cacheReadTokens")),
                          cache_write=count(usage.get("cacheWriteTokens")))
    finally:
        await cli.stop()
    outcome = Outcome(native_id=session)
    stop = result.get("stop_reason") or result.get("stopReason")
    outcome.finish_reason = {"max_tokens": "length", "refusal": "refusal"}.get(stop, "stop")
    try:
        for name in SESSION_FILES:
            with open(os.path.join(_session_dir(turn, session), name), "rb") as handle:
                outcome.files[name] = handle.read()
    except OSError:
        outcome.files = {}
    return outcome
