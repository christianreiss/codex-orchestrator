"""Kimi Code over `kimi acp`: print mode only writes whole messages, ACP streams them.

Tools are cut to the turn's own by the global `[tools] enabled` list, which
removes the others from the request. A resumed session keeps the system prompt
it started with, so a turn with other instructions needs a new one.
"""

import base64
import glob
import hashlib
import json
import os
import re
from typing import Optional

import kimi
from chat_engines import MINIMUM_CREDENTIAL_SECONDS, Outcome, Turn, home_parent
from chat_events import classify, count, failure
from chat_process import CliProcess, JsonRpc, RpcError, TurnError

capabilities = {"images": True, "documents": "text", "web_search": True, "thinking": True, "efforts": False}
_RESULT = re.compile(r"^Title: (.*)$(?:\n(?!Title: ).*)*?\nURL: (\S+)$", re.MULTILINE)
_DENIED = ("Bash", "Read", "Write", "Edit", "Glob", "Grep", "FetchURL", "Agent", "AgentSwarm", "Skill")


def check(auth: dict) -> bool:
    _, credential = kimi.selected_credential(auth)
    try:
        kimi.require_lifetime(credential, MINIMUM_CREDENTIAL_SECONDS)
    except Exception as exc:  # noqa: BLE001 - HTTPException, told apart by its status
        if getattr(exc, "status_code", None) == 409:
            return False
        raise
    return True


def prepare(auth: dict) -> tuple[dict, str]:
    env, home, _ = kimi.prepare_env(auth, home_parent(), MINIMUM_CREDENTIAL_SECONDS)
    env["KIMI_LOOP_MAX_RETRIES_PER_STEP"] = "1"
    return env, home


def version() -> str:
    return os.getenv("RUNNER_KIMI_VERSION", "")


def _private(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as handle:
        handle.write(data)


def _configure(turn: Turn) -> None:
    root = os.path.join(turn.home, ".kimi-code")
    path = os.path.join(root, "config.toml")
    with open(path, encoding="utf-8") as handle:
        config = handle.read()
    # Replace the inference turn's "deny everything", which a tool's own allow cannot override.
    config = config[:config.index("[[permission.rules]]")]
    config = config.replace('default_model = "kimi-code/kimi-for-coding"',
                            f"default_model = {json.dumps(kimi.model_alias(turn.model))}")
    # Without the capability Kimi drops the images of a message before it asks the provider.
    name = kimi.model_alias(turn.model).partition("/")[2]
    config = config.replace(f'model = "{name}"\n', f'model = "{name}"\ncapabilities = ["image_in", "thinking"]\n')
    enabled = [*(["WebSearch"] if turn.web_search else []), *(f"mcp__iris__{name}" for name in turn.tools)]
    # An empty list would mean every tool.
    config += f"[tools]\nenabled = {json.dumps(enabled or ['none'])}\n"
    # A program or a page may take longer than Kimi's own minute (chat_mcp.UPSTREAM_TIMEOUT).
    config += "[mcp]\ntool_timeout_ms = 250000\n"
    config += "".join(f'[[permission.rules]]\ndecision = "deny"\nscope = "user"\npattern = "{name}"\n'
                      for name in _DENIED)
    _private(path, config.encode())
    _private(os.path.join(root, "SYSTEM.md"), turn.system.encode())


def _work_key(work: str) -> str:
    return f"wd_{os.path.basename(work)}_{hashlib.sha256(work.encode()).hexdigest()[:12]}"


def _restore(turn: Turn) -> str:
    session, files = turn.resume
    files = dict(files)
    if files.pop("system.sha256", None) != hashlib.sha256(turn.system.encode()).hexdigest().encode():
        raise failure("session_missing")
    if not re.fullmatch(r"session_[0-9a-fA-F-]{36}", session) or "state.json" not in files:
        raise failure("session_missing")
    work = os.path.realpath(turn.work)
    root = os.path.join(turn.home, ".kimi-code")
    directory = os.path.join(root, "sessions", _work_key(work), session)
    old = files.pop("cwd", b"").decode()
    for name, data in files.items():
        if name == "state.json":  # it names its own place
            state = json.loads(data)
            state["cwd"] = work
            state["agents"]["main"]["homedir"] = os.path.join(directory, "agents", "main")
            data = json.dumps(state).encode()
        elif old:
            data = data.replace(old.encode(), work.encode())
        _private(os.path.join(directory, name), data)
    _private(os.path.join(root, "session_index.jsonl"), json.dumps({
        "sessionId": session, "sessionDir": directory, "workDir": work, "clientKind": "acp",
        "visibility": ["acp"]}).encode() + b"\n")
    return session


def _collect(turn: Turn, session: str) -> dict:
    found = glob.glob(os.path.join(turn.home, ".kimi-code", "sessions", "*", glob.escape(session)))
    if len(found) != 1:
        return {}
    names = ["state.json", os.path.join("agents", "main", "wire.jsonl"),
             *(os.path.relpath(path, found[0])
               for path in glob.glob(os.path.join(glob.escape(found[0]), "media", "**"), recursive=True)
               if os.path.isfile(path))]
    files = {"cwd": os.path.realpath(turn.work).encode(),
             "system.sha256": hashlib.sha256(turn.system.encode()).hexdigest().encode()}
    try:
        for name in names:
            with open(os.path.join(found[0], name), "rb") as handle:
                files[name] = handle.read()
    except OSError:
        return {}
    return files


def _usage(turn: Turn, session: str, before: int) -> None:
    """ACP reports no tokens; the wire log records each provider call of the turn."""
    totals = None
    for path in glob.glob(os.path.join(turn.home, ".kimi-code", "sessions", "*", glob.escape(session),
                                       "agents", "main", "wire.jsonl")):
        with open(path, "rb") as handle:
            handle.seek(before)
            for line in handle:
                try:
                    record = json.loads(line)
                    usage = record["usage"] if record.get("type") == "usage.record" else None
                    values = [count(usage.get(key)) or 0 for key in
                              ("inputOther", "output", "inputCacheRead", "inputCacheCreation")]
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
                totals = [a + b for a, b in zip(totals or [0, 0, 0, 0], values)]
    if totals:
        turn.events.usage(input=totals[0], output=totals[1], cache_read=totals[2], cache_write=totals[3])


class _Stream:
    def __init__(self, turn: Turn):
        self.events = turn.events
        self.live = False
        self.searches: dict = {}

    def notification(self, method: str, params: dict) -> None:
        if method != "session/update" or not self.live:  # a resume replays the earlier turns
            return
        update = params.get("update") or {}
        kind = update.get("sessionUpdate")
        content = update.get("content")
        if kind == "agent_message_chunk" and isinstance(content, dict):
            text = content.get("text")
            # Kimi writes its retry notices, with the provider's raw error, into the answer.
            if not str(text).lstrip().startswith("Model request failed; retrying"):
                self.events.text(text, block=update.get("messageId"))
        elif kind == "agent_thought_chunk" and isinstance(content, dict):
            self.events.thinking(content.get("text"))
        elif kind in ("tool_call", "tool_call_update"):
            call = str(update.get("toolCallId"))
            if update.get("title") == "WebSearch":
                self.searches[call] = ""
            if call not in self.searches:
                return
            query = (update.get("rawInput") or {}).get("query")
            if isinstance(query, str):
                self.searches[call] = query
            if update.get("status") in ("completed", "failed"):
                text = str(update.get("rawOutput") or "") if update["status"] == "completed" else ""
                self.events.search(call, self.searches.pop(call),
                                   [{"title": title, "url": url} for title, url in _RESULT.findall(text)])


def _failure(exc: RpcError, stderr: str) -> TurnError:
    data = exc.data if isinstance(exc.data, dict) else {}
    status = data.get("statusCode") or data.get("status")
    return classify(f"{exc} {json.dumps(data)} {stderr}", status if isinstance(status, int) else None)


async def run(turn: Turn) -> Outcome:
    if turn.model.removeprefix("kimi-code/") not in kimi.MODELS:
        raise failure("model_unavailable")
    _configure(turn)
    session: Optional[str] = _restore(turn) if turn.resume else None
    servers = [{"type": "http", "name": "iris", "url": turn.mcp.address, "headers": []}] \
        if turn.mcp is not None and turn.tools else []
    stream = _Stream(turn)
    cli = await CliProcess.start([kimi.CLI_PATH, "acp"], env=turn.env, cwd=turn.work)
    try:
        # A permission question means a tool outside the turn's list: refused.
        rpc = JsonRpc(cli, stream.notification, lambda method, params: (
            {"outcome": {"outcome": "cancelled"}} if method == "session/request_permission" else None))
        turn.events.ready(turn.resume is not None)
        try:
            await rpc.call("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            if session:
                try:
                    await rpc.call("session/resume", {"sessionId": session, "cwd": turn.work, "mcpServers": servers})
                    await rpc.call("session/set_config_option", {
                        "sessionId": session, "configId": "model", "value": kimi.model_alias(turn.model)})
                except (RpcError, TurnError):
                    raise failure("session_missing") from None
            else:
                session = (await rpc.call("session/new", {"cwd": turn.work, "mcpServers": servers}))["sessionId"]
            wire = glob.glob(os.path.join(turn.home, ".kimi-code", "sessions", "*", glob.escape(session),
                                          "agents", "main", "wire.jsonl"))
            before = os.path.getsize(wire[0]) if wire else 0
            stream.live = True
            # Kimi answers its own commands (`/status`); a leading space keeps the text a prompt.
            text = " " + turn.prompt if turn.prompt.startswith("/") else turn.prompt
            reply = await rpc.call("session/prompt", {"sessionId": session, "prompt": [
                {"type": "text", "text": text},
                *({"type": "image", "mimeType": image.media_type,
                   "data": base64.b64encode(image.data).decode("ascii")} for image in turn.images)]})
        except RpcError as exc:
            raise _failure(exc, cli.errors()) from None
        stop = reply.get("stopReason")
        cli.close_stdin()
        await cli.finish(10)
        _usage(turn, session, before)
        if stop not in ("end_turn", "max_tokens", "max_turn_requests", "refusal") or \
                (stop == "end_turn" and not turn.events.wrote_text):
            raise classify(cli.errors())
    finally:
        await cli.stop()
    finish = {"max_tokens": "length", "max_turn_requests": "length", "refusal": "refusal"}.get(stop, "stop")
    return Outcome(finish_reason=finish, native_id=session, files=_collect(turn, session))
