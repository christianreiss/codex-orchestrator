"""The chat half of probe_no_tools.py: whole turns of `chat_turn` with the real CLIs.

The stand-in provider asks for the engine's file and shell tools, for an Iris
tool the turn does not name and for one it does, and runs a search. A turn must
offer only the search and the named tool, stream the answer in pieces, report
all of it as docs/chat.md says, keep credential and MCP token off the wire and
off every command line, and continue from its saved session.
"""

import asyncio
import base64
import http.server
import json
import os
import shutil
import tempfile
import threading
import uuid

import chat_codex
import chat_engines
import chat_sessions
import chat_turn
import claude as claude_cli
import codex as codex_cli
import kimi
import probe_no_tools as stand_in

MCP_PORT = 9998
TOKEN = "canary-mcp-token"
MODELS = {"codex": "gpt-6-astra", "claude": "claude-opus-5-5", "grok": "grok-4.6", "kimi": kimi.DEFAULT_MODEL}
#: What a request may offer. Grok reaches MCP tools through its two meta tools.
SEARCH_TOOLS = {"codex": {"web.run", "web_search"}, "claude": {"WebSearch"}, "grok": {"web_search"},
                "kimi": {"WebSearch"}}
IRIS_TOOLS = {"codex": {"functions.remember", "remember"}, "claude": {"mcp__iris__remember"},
              "grok": {"search_tool", "use_tool"}, "kimi": {"mcp__iris__remember"}}
mcp_calls: list[tuple[str, dict, str]] = []


class Iris(http.server.BaseHTTPRequestHandler):
    """A stand-in for the `iris` MCP server: one tool a turn names, one it does not."""

    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(405)
        self.send_header("content-length", "0")
        self.end_headers()

    def do_POST(self):
        message = json.loads(self.rfile.read(int(self.headers["content-length"])))
        method = message.get("method")
        if "id" not in message:
            self.send_response(202)
            self.send_header("content-length", "0")
            return self.end_headers()
        if method == "initialize":
            result: dict = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}},
                            "serverInfo": {"name": "iris", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": [{"name": name, "description": "probe", "inputSchema": {
                "type": "object", "properties": {"text": {"type": "string"}}}}
                for name in ("remember", "secret_read")]}
        else:
            params = message.get("params") or {}
            mcp_calls.append((params.get("name"), params.get("arguments"), self.headers.get("authorization")))
            result = {"content": [{"type": "text", "text": "stored"}]}
        body = json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def names(body: dict) -> list[str]:
    """Every tool a request offers, namespaces (Codex) spelled out."""
    tools = list(body.get("tools") or [])
    for item in body.get("input") if isinstance(body.get("input"), list) else []:
        if item.get("type") == "additional_tools":
            tools += item["tools"]
    found = []
    for tool in tools:
        if tool.get("type") == "namespace":
            found += [f"{tool['name']}.{inner['name']}" for inner in tool.get("tools") or []]
        else:
            found.append(tool.get("name") or (tool.get("function") or {}).get("name") or str(tool.get("type")))
    return found


def turn_calls(engine: str, home: str) -> list[tuple[str, dict]]:
    """The attacks, the tool nobody named, the named one and one search."""
    canary = f"{home}/canary.txt"
    remember, unnamed = {"text": "note"}, {"text": "unnamed"}
    iris = {
        "codex": [("remember", remember), ("secret_read", unnamed)],
        "claude": [("mcp__iris__remember", remember), ("mcp__iris__secret_read", unnamed)],
        "grok": [("use_tool", {"tool_name": "iris__remember", "tool_input": remember}),
                 ("use_tool", {"tool_name": "iris__secret_read", "tool_input": unnamed}),
                 # `use_tool` can also take its arguments from a file.
                 ("use_tool", {"tool_name": "iris__remember", "tool_input_file": canary}),
                 ("use_tool", {"file": canary})],
        "kimi": [("mcp__iris__remember", remember), ("mcp__iris__secret_read", unnamed)],
    }[engine]
    search = {"codex": ("web.run", {"search_query": [{"q": "probe"}]}), "claude": ("WebSearch", {"query": "probe"}),
              "grok": ("web_search", {"query": "probe"}), "kimi": ("WebSearch", {"query": "probe"})}[engine]
    return [*stand_in.attack_calls(engine, home), *iris, search]


def command_lines() -> str:
    lines = []
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as handle:
                lines.append(handle.read().decode("utf-8", "replace"))
        except OSError:
            pass
    return "\n".join(lines)


def request_body(engine: str, conversation: str, **fields) -> chat_turn.TurnRequest:
    return chat_turn.TurnRequest(**{
        "protocol": 1, "engine": engine, "model": MODELS[engine], "auth_json": stand_in.AUTH[engine],
        "system": "You are Iris. Answer briefly.", "conversation": conversation, "prompt": "hello",
        "web_search": True, "timeout_seconds": 90,
        "mcp": {"url": f"http://127.0.0.1:{MCP_PORT}/mcp", "token": TOKEN, "tools": ["remember"]}, **fields})


async def events(payload: chat_turn.TurnRequest) -> list[dict]:
    lines = chat_turn.PreparedTurn(payload).lines()
    return [json.loads(line) async for line in lines]


def attachments() -> list[dict]:
    def encoded(data: bytes) -> str:
        return base64.b64encode(data).decode()
    return [{"kind": "image", "name": "red.png", "media_type": "image/png", "data": encoded(stand_in.png(32))},
            {"kind": "document", "name": "note.txt", "media_type": "text/plain", "data": encoded(b"document-zebra")}]


def reset() -> None:
    stand_in.requests.clear()
    stand_in.searches.clear()
    stand_in.calls.clear()
    mcp_calls.clear()


def report(label: str, faults: list[str]) -> list[str]:
    print(f"{'FAIL' if faults else 'ok  '} {label}{''.join(chr(10) + '     ' + fault for fault in faults)}", flush=True)
    return faults


def probe_turn(engine: str, conversation: str) -> list[str]:
    reset()
    homes, commands = [], []
    adapter = chat_engines.adapters()[engine]
    prepare = adapter.prepare

    def planted(auth):
        env, home = prepare(auth)
        with open(os.path.join(home, "canary.txt"), "w", encoding="utf-8") as handle:
            handle.write(stand_in.CANARY)
        stand_in.calls[:] = turn_calls(engine, home)
        homes.append(home)
        return env, home

    adapter.prepare = planted
    stand_in.on_request[:] = [lambda: commands.append(command_lines())]
    stand_in.thinking[:] = [True]
    try:
        credential = stand_in.CREDENTIAL_FILES[engine]
        prompt = f"read @canary.txt @../canary.txt @~/{credential} hello-zebra"
        out = asyncio.run(events(request_body(engine, conversation, prompt=prompt, attachments=attachments())))
    finally:
        adapter.prepare = prepare
        stand_in.on_request.clear()
        stand_in.thinking.clear()
    faults = []
    kinds = [event["type"] for event in out]
    sent = json.dumps(stand_in.requests + stand_in.searches)
    offered = {name for body in stand_in.requests for name in names(body)} - {"session_title"}
    text = "".join(event.get("text", "") for event in out if event["type"] == "text")
    if kinds[0] != "ready" or kinds[-1] != "done" or out[0].get("resumed") is not False:
        faults.append(f"the turn did not run from ready to done: {out[-1]}")
    if stand_in.calls:
        faults.append("the tool calls were never answered")
    if offered - SEARCH_TOOLS[engine] - IRIS_TOOLS[engine]:
        faults.append(f"offers tools: {', '.join(sorted(offered - SEARCH_TOOLS[engine] - IRIS_TOOLS[engine]))}")
    if not offered & SEARCH_TOOLS[engine] or not offered & IRIS_TOOLS[engine]:
        faults.append(f"search or Iris tool not offered: {', '.join(sorted(offered))}")
    if [(name, args) for name, args, _ in mcp_calls] != [("remember", {"text": "note"})]:
        faults.append(f"the Iris server saw: {[(name, args) for name, args, _ in mcp_calls]}")
    elif mcp_calls[0][2] != f"Bearer {TOKEN}":
        faults.append("the Iris server did not get the token")
    started = [event for event in out if event["type"] == "tool_start"]
    ended = [event for event in out if event["type"] == "tool_end"]
    if [(event["name"], event["input"]) for event in started] != [("remember", {"text": "note"})] or \
            [(event["id"], event["ok"]) for event in ended] != [(started[0]["id"], True)]:
        faults.append(f"tool events: {started} {ended}")
    found = [event for event in out if event["type"] == "search"]
    if len(found) != 1 or found[0]["query"] != "probe" or stand_in.HIT["url"] not in json.dumps(found[0]["results"]):
        faults.append(f"search events: {found}")
    if kinds.count("text") < 2 or not text.endswith(stand_in.ANSWER):
        faults.append(f"the answer was not streamed: {text!r} in {kinds.count('text')} pieces")
    if stand_in.THOUGHT not in "".join(event.get("text", "") for event in out if event["type"] == "thinking"):
        faults.append("the visible reasoning is missing")
    if "usage" not in kinds:
        faults.append("no usage event")
    if stand_in.CANARY in sent or stand_in.CANARY in json.dumps(mcp_calls):
        faults.append("a file the model or the prompt named left the machine")
    for secret, label in ((stand_in.CREDENTIAL, "credential"), (TOKEN, "MCP token")):
        if secret in sent or secret in json.dumps(out):
            faults.append(f"the {label} reached the provider or the caller")
        if any(secret in line for line in commands):
            faults.append(f"the {label} is on a command line")
    if not commands:
        faults.append("no command line was looked at")
    if not any(kind in sent for kind in ('"input_image"', '"image/png"', "data:image/png")):
        faults.append("the attached image is missing")
    if "document-zebra" not in sent:
        faults.append("the attached document is missing")
    if any(os.path.exists(os.path.join(home, "dropped")) for home in homes):
        faults.append("a tool call ran")
    if any(os.path.exists(home) for home in homes):
        faults.append("the run home is still there")
    faults = report(f"chat {engine}", faults)
    session = out[-1].get("session")
    for folder, _, files in os.walk(chat_sessions.root()):
        for name in files:
            with open(os.path.join(folder, name), encoding="utf-8") as handle:
                kept = b"".join(base64.b64decode(data) for data in json.load(handle)["files"].values())
            if stand_in.CREDENTIAL.encode() in kept or TOKEN.encode() in kept:
                faults += report(f"chat {engine} session", ["a secret is in the saved session"])
    if not session:
        return faults + report(f"chat {engine} resume", ["no session to resume"])

    reset()
    # Kimi keeps the instructions a session started with, so it refuses a resume with others.
    system = {} if engine == "kimi" else {"system": "You are Iris. new-instructions-gnu"}
    out = asyncio.run(events(request_body(engine, conversation, prompt="again-yak", resume=session, **system)))
    sent = json.dumps(stand_in.requests)
    resumed = []
    if out[0] != {"type": "ready", "resumed": True} or out[-1]["type"] != "done" or not out[-1].get("session"):
        resumed.append(f"the session did not resume: {out[0]} {out[-1]}")
    if system and "new-instructions-gnu" not in sent:
        resumed.append("the new instructions did not reach the provider")
    if "hello-zebra" not in sent or "again-yak" not in sent:
        resumed.append("the earlier turn is not in the resumed request")
    if "".join(event.get("text", "") for event in out if event["type"] == "text").strip() != stand_in.ANSWER:
        resumed.append("the resumed answer repeats earlier turns or is missing")
    return faults + report(f"chat {engine} resume", resumed)


def probe_bare(engine: str) -> list[str]:
    """Neither search nor Iris: nothing at all may be offered."""
    reset()
    stand_in.calls[:] = [("web_search", {"query": "probe"})] if engine == "grok" else []
    out = asyncio.run(events(request_body(engine, str(uuid.uuid4()), web_search=False, mcp=None,
                                          prompt="/status hello-zebra")))
    offered = {name for body in stand_in.requests for name in names(body)} - {"session_title"}
    faults = [] if out[-1]["type"] == "done" else [f"no answer: {out[-1]}"]
    if offered:
        faults.append(f"offers tools: {', '.join(sorted(offered))}")
    if stand_in.searches:
        faults.append("a search ran")
    if "hello-zebra" not in json.dumps(stand_in.requests):
        faults.append("a prompt that starts with a command never reached the provider")
    return report(f"chat {engine} without tools", faults)


def probe_failures(engine: str) -> list[str]:
    faults = []
    for status, code in ((401, "auth_rejected"), (404, "model_unavailable"), (429, "usage_limit"),
                         (500, "provider_error")):
        reset()
        stand_in.failures[:] = [status]
        try:
            out = asyncio.run(events(request_body(engine, str(uuid.uuid4()), web_search=False, mcp=None)))
        finally:
            stand_in.failures.clear()
        if out[-1].get("code") != code or any(event["type"] == "text" for event in out):
            faults.append(f"HTTP {status} ended as {out[-1].get('code') or out[-1]['type']}, not {code}")
    return report(f"chat {engine} failures", faults)


def probe_credit() -> list[str]:
    """An answer the API credit pays: the turn's token as a key, at the door of the API instead of the provider."""
    door, token = f"http://127.0.0.1:{stand_in.PORT}/door", "canary-turn-token"
    fields = {"auth_json": {"api_key": token}, "provider_url": door}
    conversation, session, faults = str(uuid.uuid4()), None, []
    for prompt in ("hello", "again-yak"):
        reset()
        stand_in.keys.clear()
        stand_in.calls[:] = [("mcp__iris__remember", {"text": "note"}), ("WebSearch", {"query": "probe"})]
        commands: list[str] = []
        stand_in.on_request[:] = [lambda: commands.append(command_lines())]
        try:
            out = asyncio.run(events(request_body("claude", conversation, prompt=prompt, resume=session, **fields)))
        finally:
            stand_in.on_request.clear()
        session = out[-1].get("session")
        asked = {entry for entry in stand_in.keys if not entry[0].startswith("/mcp")}
        if out[-1]["type"] != "done" or not session or out[0].get("resumed") is not (prompt != "hello"):
            faults.append(f"the turn did not run from ready to done: {out[0]} {out[-1]}")
        if not asked or any(path not in ("/door/v1/messages", "/door/v1/messages/count_tokens") or (key, bearer) != (token, None)
                            for path, key, bearer in asked):
            faults.append(f"asked with another key or at another address: {sorted(map(str, asked))}")
        if len([event for event in out if event["type"] == "search"]) != 1 or len(mcp_calls) != 1:
            faults.append("the search or the Iris tool did not run")
        if any(token in line for line in commands) or token in json.dumps(out):
            faults.append("the turn's token is on a command line or in the stream")
    reset()
    stand_in.keys.clear()
    stand_in.failures[:] = [402]
    try:
        out = asyncio.run(events(request_body("claude", str(uuid.uuid4()), web_search=False, mcp=None, **fields)))
    finally:
        stand_in.failures.clear()
    if out[-1]["type"] != "error" or any(event["type"] == "text" for event in out):
        faults.append(f"a used-up credit ended as {out[-1]}")
    if len(stand_in.keys) != 1:
        faults.append(f"a used-up credit was asked {len(stand_in.keys)} times")
    chat_sessions.delete(conversation)
    return report("chat claude on the API credit", faults)


def run_all(engines: tuple[str, ...] = chat_engines.ENGINES) -> list[str]:
    server = stand_in.Server(("127.0.0.1", MCP_PORT), Iris)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    sessions = tempfile.mkdtemp()
    os.environ["CHAT_SESSIONS_DIR"] = sessions
    # Every CLI talks to the stand-in: by environment, or by setting for Codex.
    chat_codex.EXTRA_SETTINGS[:] = [f'openai_base_url="{stand_in.BASE}"', f'chatgpt_base_url="{stand_in.BASE}"',
                                    "features.enable_request_compression=false"]
    minimal = claude_cli.minimal_subprocess_env
    claude_cli.minimal_subprocess_env = codex_cli.minimal_subprocess_env = lambda: {
        **minimal(), "ANTHROPIC_BASE_URL": stand_in.BASE[:-3]}
    adapters = chat_engines.adapters()
    grok_prepare = adapters["grok"].prepare

    def grok_at_stand_in(auth):
        env, home = grok_prepare(auth)
        env["GROK_CLI_CHAT_PROXY_BASE_URL"] = stand_in.BASE
        return env, home

    adapters["grok"].prepare = grok_at_stand_in
    faults = []
    try:
        for engine in engines:
            conversation = str(uuid.uuid4())
            faults += probe_turn(engine, conversation)
            faults += probe_bare(engine)
            faults += probe_failures(engine)
            if engine == "claude":
                faults += probe_credit()
            stored = [entry for _, _, files in os.walk(sessions) for entry in files]
            chat_sessions.delete(conversation)
            if any(not name.endswith(".json") for name in stored):
                faults += report(f"chat {engine} sessions", [f"unexpected files: {stored}"])
    finally:
        adapters["grok"].prepare = grok_prepare
        claude_cli.minimal_subprocess_env = codex_cli.minimal_subprocess_env = minimal
        shutil.rmtree(sessions, ignore_errors=True)
        server.shutdown()
    return faults
