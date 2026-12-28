"""Claude Code `--print` with stream-json in and out, resumed with `--resume`.

PDFs and images go to the provider as content blocks. Built-in tools are off
except `WebSearch`; `no_tools.CLAUDE_ENV` keeps `@path` and connectors out.
"""

import base64
import glob
import json
import os
import re
import uuid
from typing import Optional

import claude
import no_tools
import websearch
from chat_engines import MINIMUM_CREDENTIAL_SECONDS, Outcome, Turn
from chat_events import classify, count, expired, failure
from chat_process import CliProcess, TurnError

capabilities = {"images": True, "documents": "native", "web_search": True, "thinking": True, "efforts": True}
ENV = {
    "ENABLE_TOOL_SEARCH": "false",  # offer the named tools themselves, not a search over them
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
    "DISABLE_AUTOUPDATER": "1",
    # Telemetry and update checks delay the first word and the exit.
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    # The service moves to another account itself; long retries only hold the turn.
    "CLAUDE_CODE_MAX_RETRIES": "2",
}
SETTINGS = {**no_tools.CLAUDE_SETTINGS, "showThinkingSummaries": True}
_WINDOWS = {"five_hour": "five_hour", "seven_day": "weekly"}


def check(auth: dict) -> bool:
    expires = (auth.get("claudeAiOauth") or {}).get("expiresAt") if isinstance(auth.get("claudeAiOauth"), dict) else None
    seconds = expires / 1000 if isinstance(expires, (int, float)) else None
    return not expired(seconds, MINIMUM_CREDENTIAL_SECONDS)


def prepare(auth: dict) -> tuple[dict, str]:
    env, home, _ = claude.prepare_env(auth)
    env.update(ENV)
    return env, home


def version() -> str:
    return os.getenv("RUNNER_CLAUDE_VERSION", "")


def _private(path: str, data: bytes) -> str:
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as handle:
        handle.write(data)
    return path


def _transcript(turn: Turn, session: str) -> str:
    """Where Claude Code keeps the session of this working directory."""
    project = re.sub(r"[^a-zA-Z0-9]", "-", os.path.realpath(turn.work))
    return os.path.join(turn.home, ".claude", "projects", project, f"{session}.jsonl")


def _message(turn: Turn) -> bytes:
    content: list[dict] = []
    for image in turn.images:
        content.append({"type": "image", "source": {"type": "base64", "media_type": image.media_type,
                                                    "data": base64.b64encode(image.data).decode("ascii")}})
    for document in turn.documents:
        source = ({"type": "base64", "media_type": "application/pdf",
                   "data": base64.b64encode(document.data).decode("ascii")}
                  if document.media_type == "application/pdf" else
                  {"type": "text", "media_type": "text/plain", "data": document.data.decode("utf-8", "replace")})
        content.append({"type": "document", "source": source, "title": document.name})
    content.append({"type": "text", "text": turn.prompt})
    # `client_composed`: no person typed it, so no command and no `@path` is expanded.
    return json.dumps({"type": "user", "message": {"role": "user", "content": content},
                       "client_composed": True}).encode() + b"\n"


def _command(turn: Turn, session: str) -> list[str]:
    mcp = turn.mcp is not None and bool(turn.tools)
    servers = {"iris": {"type": "http", "url": turn.mcp.address}} if mcp else {}
    config = _private(os.path.join(turn.home, "mcp.json"), json.dumps({"mcpServers": servers}).encode())
    system = _private(os.path.join(turn.home, "system-prompt.txt"), turn.system.encode())
    tools = "WebSearch" if turn.web_search else ""
    allowed = [*(["WebSearch"] if turn.web_search else []),
               *([f"mcp__iris__{name}" for name in turn.tools] if mcp else [])]
    cmd = [claude.CLI_PATH, "--print", "--input-format", "stream-json", "--output-format", "stream-json",
           "--verbose", "--include-partial-messages", "--system-prompt-file", system, "--tools", tools,
           # On by default: a resume would keep the first turn's instructions, memories included.
           "--system-prompt-snapshot", "off",
           "--strict-mcp-config", "--mcp-config", config, "--setting-sources", "",
           "--settings", json.dumps(SETTINGS)]
    if allowed:
        cmd += ["--allowedTools", ",".join(allowed)]
    if turn.model:
        cmd += ["--model", turn.model]
    if turn.effort:
        cmd += ["--effort", turn.effort]
    cmd += ["--resume" if turn.resume else "--session-id", session]
    return cmd


class _Stream:
    def __init__(self, turn: Turn):
        self.events = turn.events
        self.message = ""
        self.stop_reason: Optional[str] = None
        self.searches: dict = {}
        self.result: Optional[dict] = None
        self.session: Optional[str] = None
        self.error = ""

    def feed(self, item: dict) -> None:
        kind = item.get("type")
        if item.get("parent_tool_use_id"):
            return
        if kind == "system" and item.get("subtype") == "init":
            self.session = item.get("session_id")
        elif kind == "stream_event":
            self._event(item.get("event") or {})
        elif kind == "assistant":
            if isinstance(item.get("error"), str):
                self.error = item["error"]
                return
            for block in (item.get("message") or {}).get("content") or []:
                if block.get("type") == "tool_use" and block.get("name") == "WebSearch":
                    self.searches[block.get("id")] = str((block.get("input") or {}).get("query") or "")
        elif kind == "user":
            content = (item.get("message") or {}).get("content")
            for block in content if isinstance(content, list) else []:
                if block.get("type") == "tool_result" and block.get("tool_use_id") in self.searches:
                    self._search(block, item.get("tool_use_result"))
        elif kind == "rate_limit_event":
            windows = (item.get("rate_limit_info") or {}).get("unifiedWindows") or {}
            for name, window in _WINDOWS.items():
                value = windows.get(name)
                if isinstance(value, dict) and isinstance(value.get("utilization"), (int, float)):
                    self.events.limit(window, value["utilization"] * 100, value.get("resetsAt"))
            if (item.get("rate_limit_info") or {}).get("status") == "rejected":
                self.error = "rate_limit"
        elif kind == "result":
            self.result = item

    def _event(self, event: dict) -> None:
        kind = event.get("type")
        if kind == "message_start":
            self.message = (event.get("message") or {}).get("id") or ""
        elif kind == "content_block_delta":
            delta = event.get("delta") or {}
            if delta.get("type") == "text_delta":
                self.events.text(delta.get("text"), block=(self.message, event.get("index")))
            elif delta.get("type") == "thinking_delta":
                self.events.thinking(delta.get("thinking"))
        elif kind == "message_delta":
            self.stop_reason = (event.get("delta") or {}).get("stop_reason") or self.stop_reason

    def _search(self, block: dict, structured: object) -> None:
        call = block["tool_use_id"]
        query = self.searches.pop(call)
        results: list = []
        for search in websearch._searches({"query": query}, block, structured):
            results += search.get("results") or []
        self.events.search(call, query, results)

    def failure(self, stderr: str) -> TurnError:
        result = self.result or {}
        named = {"rate_limit": "usage_limit", "authentication_failed": "auth_rejected",
                 "model_not_found": "model_unavailable"}
        if self.error in named:
            return failure(named[self.error])
        status = result.get("api_error_status")
        return classify(f"{result.get('result') or ''} {stderr}", status if isinstance(status, int) else None)

    def finish(self) -> Outcome:
        result = self.result or {}
        usage = result.get("usage") or {}
        self.events.usage(input=count(usage.get("input_tokens")), output=count(usage.get("output_tokens")),
                          cache_read=count(usage.get("cache_read_input_tokens")),
                          cache_write=count(usage.get("cache_creation_input_tokens")))
        reason = result.get("stop_reason") or self.stop_reason
        return Outcome(finish_reason={"max_tokens": "length", "refusal": "refusal"}.get(reason, "stop"))


async def start(turn: Turn) -> CliProcess:
    """The process, which waits for its prompt."""
    if turn.resume:
        session, files = turn.resume
        if set(files) != {"session.jsonl"}:
            raise failure("session_missing")
        _private(_transcript(turn, session), files["session.jsonl"])
    else:
        session = str(uuid.uuid4())
    return await CliProcess.start(_command(turn, session), env=turn.env, cwd=turn.work)


async def run(turn: Turn) -> Outcome:
    stream = _Stream(turn)
    cli = turn.cli or await start(turn)
    try:
        turn.events.ready(turn.resume is not None)
        await cli.write(_message(turn))
        while stream.result is None and (item := await cli.item()) is not None:
            stream.feed(item)
        cli.close_stdin()
        await cli.finish(10)
        result = stream.result
        if result is None or result.get("is_error") or result.get("subtype") != "success":
            errors = f"{cli.errors()} {json.dumps((result or {}).get('errors') or '')}"
            if turn.resume and not turn.events.wrote_text and "no conversation found" in errors.lower():
                raise failure("session_missing")
            raise stream.failure(errors)
        outcome = stream.finish()
    finally:
        await cli.stop()
    if stream.session is None:
        return outcome
    outcome.native_id = stream.session
    for path in glob.glob(_transcript(turn, glob.escape(outcome.native_id))):
        with open(path, "rb") as handle:
            outcome.files = {"session.jsonl": handle.read()}
    return outcome
