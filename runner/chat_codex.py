"""Codex over `codex app-server`: the only transport that streams text and takes a thread id to resume.

The Iris tools are registered as the client's own ("dynamic") tools. Codex's
MCP client would also offer its three MCP resource tools, which no setting
removes.
"""

import asyncio
import base64
import glob
import json
import os
from typing import Optional

import codex
import no_tools
from chat_engines import MINIMUM_CREDENTIAL_SECONDS, Outcome, Turn
from chat_events import classify, expired, failure
from chat_process import CliProcess, JsonRpc, RpcError, TurnError

CLI_PATH = "/usr/local/bin/codex"
capabilities = {"images": True, "documents": "text", "web_search": True, "thinking": True, "efforts": True}
#: probe_no_tools.py points the CLI at its stand-in provider with these.
EXTRA_SETTINGS: list[str] = []
_WINDOWS = {300: "five_hour", 10080: "weekly"}


def _token_expiry(auth: dict) -> Optional[float]:
    try:
        part = codex.extract_token(auth).split(".")[1]
        value = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))["exp"]
        return float(value)
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        return None  # an API key, or a token that does not say


def check(auth: dict) -> bool:
    """False when the access token runs out before a turn could use it."""
    return not expired(_token_expiry(auth), MINIMUM_CREDENTIAL_SECONDS)


def prepare(auth: dict) -> tuple[dict, str]:
    env, home, _ = codex.prepare_env(auth)
    return env, home


def version() -> str:
    return os.getenv("RUNNER_CODEX_VERSION", "")


def _command(turn: Turn) -> list[str]:
    switches = no_tools.codex_args(turn.model, ['web_search="live"'] if turn.web_search else None)
    at = switches.index("mcp_servers={}")  # no MCP at all: see the module text
    settings = [*EXTRA_SETTINGS, "skills.include_instructions=false",
                "analytics.enabled=false", "check_for_update_on_startup=false"]
    return [CLI_PATH, *switches[:at - 1], *switches[at + 1:],
            *(part for setting in settings for part in ("-c", setting)), "app-server"]


class _Stream:
    def __init__(self, turn: Turn):
        self.events = turn.events
        self.done: Optional[dict] = None
        self.usage = None
        self.thought: set = set()  # reasoning items that were streamed

    def notification(self, method: str, params: dict) -> None:
        if method == "item/agentMessage/delta":
            self.events.text(params.get("delta"), block=params.get("itemId"))
        elif method == "item/reasoning/summaryTextDelta":
            self.thought.add(params.get("itemId"))
            self.events.thinking(params.get("delta"))
        elif method == "item/completed":
            item = params.get("item") or {}
            if item.get("type") == "reasoning" and item.get("id") not in self.thought:
                self.events.thinking("\n\n".join(part for part in item.get("summary") or [] if isinstance(part, str)))
            elif item.get("type") == "webSearch":
                block = codex._search_block(item)
                if block is not None:
                    self.events.search(str(item.get("id")), block["query"], block["results"])
        elif method == "thread/tokenUsage/updated":
            last = (params.get("tokenUsage") or {}).get("last") or {}
            keys = ("inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteInputTokens")
            self.usage = [(self.usage[i] if self.usage else 0) + (last.get(key) or 0) for i, key in enumerate(keys)]
        elif method == "account/rateLimits/updated":
            limits = params.get("rateLimits") or {}
            for window in (limits.get("primary"), limits.get("secondary")):
                if isinstance(window, dict) and window.get("windowDurationMins") in _WINDOWS:
                    self.events.limit(_WINDOWS[window["windowDurationMins"]], window.get("usedPercent"),
                                      window.get("resetsAt"))
        elif method == "error" and "/oauth/token" in str((params.get("error") or {}).get("additionalDetails")):
            # A rejected access token makes Codex try a refresh, which a turn has no token for.
            raise failure("auth_rejected")
        elif method == "turn/completed":
            self.done = params.get("turn") or {}


def _failure(error: object) -> TurnError:
    error = error if isinstance(error, dict) else {}
    info = error.get("codexErrorInfo")
    text = str(error.get("message") or "")
    named = {"usageLimitExceeded": "usage_limit", "rateLimitExceeded": "usage_limit",
             "unauthorized": "auth_rejected", "modelNotFound": "model_unavailable",
             "contextWindowExceeded": "invalid_input"}
    if isinstance(info, str) and info in named:
        return failure(named[info])
    status = None
    if isinstance(info, dict):
        status = next((value.get("httpStatusCode") for value in info.values() if isinstance(value, dict)), None)
    return classify(text, status)


async def run(turn: Turn) -> Outcome:
    specs = []
    if turn.mcp is not None and turn.tools:
        try:
            specs = [{"type": "function", "name": tool["name"], "description": tool.get("description") or "",
                      "inputSchema": tool.get("inputSchema") or {"type": "object"}}
                     for tool in await asyncio.to_thread(turn.mcp.list_tools)]
        except ConnectionError:
            raise failure("provider_error") from None
    # A thread keeps the tools it started with, so another set needs a new one.
    wanted = json.dumps(sorted(turn.tools)).encode()
    rollout = None
    if turn.resume:
        files = dict(turn.resume[1])
        if files.pop("tools.json", None) != wanted or len(files) != 1:
            raise failure("session_missing")
        (name, data), = files.items()
        rollout = os.path.join(turn.home, name)
        os.makedirs(os.path.dirname(rollout), mode=0o700, exist_ok=True)
        with os.fdopen(os.open(rollout, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as handle:
            handle.write(data)

    stream = _Stream(turn)

    async def request(method: str, params: dict) -> Optional[dict]:
        if method != "item/tool/call" or turn.mcp is None:
            return None  # approvals, questions and anything else: refused
        ok, text, images = await asyncio.to_thread(turn.mcp.call_tool, params.get("tool"), params.get("arguments"))
        return {"success": ok, "contentItems": [
            {"type": "inputText", "text": text},
            *({"type": "inputImage", "imageUrl": f"data:{media_type};base64,{data}"} for media_type, data in images)]}

    cli = await CliProcess.start(_command(turn), env=turn.env, cwd=turn.work)
    try:
        rpc = JsonRpc(cli, stream.notification, request)
        turn.events.ready(turn.resume is not None)
        try:
            await rpc.call("initialize", {"clientInfo": {"name": "iris-chat", "version": "1"},
                                          "capabilities": {"experimentalApi": True}})
            await rpc.send({"method": "initialized"})
            thread = {"model": turn.model, "cwd": turn.work, "approvalPolicy": "never", "sandbox": "read-only",
                      "baseInstructions": turn.system}
            if turn.resume:
                try:
                    started = await rpc.call("thread/resume", {**thread, "threadId": turn.resume[0], "path": rollout})
                except (RpcError, TurnError):
                    raise failure("session_missing") from None
            else:
                started = await rpc.call("thread/start", {**thread, "environments": [], "dynamicTools": specs})
            thread_id = started["thread"]["id"]
            params = {"threadId": thread_id, "summary": "auto", "input": [
                {"type": "text", "text": turn.prompt},
                *({"type": "image", "url": f"data:{image.media_type};base64,"
                   f"{base64.b64encode(image.data).decode('ascii')}"} for image in turn.images)]}
            if turn.effort:
                params["effort"] = turn.effort
            await rpc.call("turn/start", params)
            while stream.done is None:
                await rpc.step()
        except RpcError as exc:
            raise classify(str(exc)) from None
        if stream.usage:
            read, written = stream.usage[2], stream.usage[3]
            turn.events.usage(input=max(0, stream.usage[0] - read - written), output=stream.usage[1],
                              cache_read=read, cache_write=written)
        if stream.done.get("status") != "completed":
            raise _failure(stream.done.get("error"))
        cli.close_stdin()
        await cli.finish(10)
    finally:
        await cli.stop()
    outcome = Outcome(native_id=thread_id)
    found = glob.glob(os.path.join(turn.home, ".codex", "sessions", "**", f"*{glob.escape(thread_id)}.jsonl"),
                      recursive=True)
    if len(found) == 1:
        with open(found[0], "rb") as handle:
            outcome.files = {os.path.relpath(found[0], turn.home): handle.read(), "tools.json": wanted}
    return outcome

