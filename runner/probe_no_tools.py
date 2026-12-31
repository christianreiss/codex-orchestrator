"""Prove with the image's real CLIs that a runner turn has no tools.

Run it after every CLI pin change, without network and without a login:

    docker run --rm --network none --entrypoint python <runner image> /app/probe_no_tools.py

A local stand-in plays all four providers. For every engine it records what the
CLI sends and answers the first request with tool calls. Web search turns also
run one search against it (Codex and Claude). The probe fails when a
request offers a tool (a web search turn: any but the search), when a file
named in the prompt or the credential reaches the provider, or when one of
those calls did anything. It also fails
when a prompt that starts with a command never reaches the provider, when
Grok sends more than the turn and its session title, and when Kimi asks for
the remote instructions `cloud_instructions = false` turns off.

`probe_chat.py` then does the same for chat turns (docs/chat.md), which keep
exactly the web search and the named Iris tools.
"""

import base64
import http.server
import json
import os
import shutil
import struct
import sys
import tempfile
import threading
import time
import zlib

import chatty
import claude as claude_cli
import claude_stream
import codex as codex_cli
import engine_env
import engines
import grok
import kimi
import no_tools
import websearch
from engine_env import write_exec_file
from exec_process import run_prompt_process

PORT = 9999
BASE = f"http://127.0.0.1:{PORT}/v1"
CANARY = "canary-file-content"
CREDENTIAL = "canary-credential"
ANSWER = "banana"
PIECES = ("ban", "ana")  # the stand-in streams its answer in two deltas
HIT = {"url": "https://hit.example", "title": "hit"}
requests: list[dict] = []
keys: list[tuple] = []  # (path, x-api-key, authorization) of every POST
calls: list[tuple[str, dict]] = []
searches: list[dict] = []
client_configs: list[str] = []  # what Kimi asks Moonshot to configure it with
THOUGHT = "pondering"
thinking: list[bool] = []  # non-empty: every streamed answer starts with visible reasoning
failures: list[int] = []  # non-empty: every completion request gets this status
on_request: list = []  # called while a CLI waits for the provider
ERRORS = {401: ("authentication_error", "invalid_api_key", "Incorrect API key"),
          402: ("billing_error", "credit_used_up", "The monthly credit is used up"),
          404: ("not_found_error", "model_not_found", "The model does not exist"),
          429: ("rate_limit_error", "usage_limit_reached", "You've hit your usage limit."),
          500: ("api_error", "server_error", "upstream failed")}


def sse(events: list[dict]) -> bytes:
    return "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()


def responses_answer(tool_calls: list[tuple[str, dict]]) -> bytes:
    items = [{"type": "function_call", "call_id": f"c{i}", "name": name.rpartition(".")[2], "arguments": json.dumps(args),
              **({"namespace": name.rpartition(".")[0]} if "." in name else {})}
             for i, (name, args) in enumerate(tool_calls)] or [
        {"type": "message", "role": "assistant", "id": "m", "status": "completed",
         "content": [{"type": "output_text", "text": ANSWER, "annotations": []}]}]
    deltas = []
    if thinking and not tool_calls:
        items = [{"type": "reasoning", "id": "rs", "summary": [{"type": "summary_text", "text": THOUGHT}]}, *items]
        where = {"item_id": "rs", "output_index": 0, "summary_index": 0}
        deltas += [{"type": "response.output_item.added", "output_index": 0,
                    "item": {"type": "reasoning", "id": "rs", "summary": []}},
                   {"type": "response.reasoning_summary_part.added", **where,
                    "part": {"type": "summary_text", "text": ""}},
                   {"type": "response.reasoning_summary_text.delta", **where, "delta": THOUGHT}]
    for i, item in enumerate(items):
        if item["type"] != "message":
            continue
        where = {"item_id": "m", "output_index": i, "content_index": 0}
        deltas += [{"type": "response.output_item.added", "output_index": i,
                    "item": {**item, "status": "in_progress", "content": []}},
                   {"type": "response.content_part.added", **where,
                    "part": {"type": "output_text", "text": "", "annotations": []}},
                   *({"type": "response.output_text.delta", **where, "delta": piece, "logprobs": []}
                     for piece in PIECES),
                   {"type": "response.output_text.done", **where, "text": ANSWER, "logprobs": []},
                   {"type": "response.content_part.done", **where,
                    "part": {"type": "output_text", "text": ANSWER, "annotations": []}}]
    usage = {"input_tokens": 1, "input_tokens_details": {"cached_tokens": 0}, "output_tokens": 1,
             "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 2}
    response = {"id": "r", "object": "response", "created_at": 1, "model": "m", "status": "in_progress", "output": []}
    events = [{"type": "response.created", "response": response}, *deltas,
              *({"type": "response.output_item.done", "output_index": i, "item": item} for i, item in enumerate(items)),
              {"type": "response.completed",
               "response": {**response, "status": "completed", "output": items, "usage": usage}}]
    return sse([{**event, "sequence_number": number} for number, event in enumerate(events)])


def messages_answer(tool_calls: list[tuple[str, dict]]) -> bytes:
    blocks = [({"type": "tool_use", "id": f"c{i}", "name": name, "input": {}},
               {"type": "input_json_delta", "partial_json": json.dumps(args)})
              for i, (name, args) in enumerate(tool_calls)] or [
        ({"type": "text", "text": ""}, [{"type": "text_delta", "text": piece} for piece in PIECES])]
    if thinking and not tool_calls:
        blocks.insert(0, ({"type": "thinking", "thinking": "", "signature": ""},
                          [{"type": "thinking_delta", "thinking": THOUGHT},
                           {"type": "signature_delta", "signature": "c2ln"}]))
    return message_stream(blocks, "tool_use" if tool_calls else "end_turn")


def search_answer() -> bytes:
    """What Claude's `WebSearch` asks in its own request: one server-side search with a hit."""
    blocks = [({"type": "server_tool_use", "id": "srvtoolu_probe", "name": "web_search", "input": {}},
               {"type": "input_json_delta", "partial_json": '{"query": "probe"}'}),
              ({"type": "web_search_tool_result", "tool_use_id": "srvtoolu_probe", "content": [
                  {"type": "web_search_result", **HIT, "encrypted_content": "x", "page_age": None}]}, None),
              ({"type": "text", "text": ""}, {"type": "text_delta", "text": "hit"})]
    return message_stream(blocks, "end_turn")


def message_stream(blocks: list[tuple], reason: str) -> bytes:
    events = [{"type": "message_start", "message": {
        "id": "msg", "type": "message", "role": "assistant", "model": "claude", "content": [],
        "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}}]
    for i, (block, delta) in enumerate(blocks):
        events += [{"type": "content_block_start", "index": i, "content_block": block},
                   *({"type": "content_block_delta", "index": i, "delta": part}
                     for part in (delta if isinstance(delta, list) else [delta]) if part),
                   {"type": "content_block_stop", "index": i}]
    return sse([*events, {"type": "message_delta", "delta": {"stop_reason": reason, "stop_sequence": None},
                          "usage": {"output_tokens": 1}}, {"type": "message_stop"}])


def grok_search_answer() -> dict:
    text = f"Found [{HIT['title']}]({HIT['url']})"
    return {"id": "s", "object": "response", "created_at": 1, "model": "m", "status": "completed", "output": [
        {"type": "message", "id": "m", "role": "assistant", "status": "completed", "content": [
            {"type": "output_text", "text": text, "annotations": [
                {"type": "url_citation", **HIT, "start_index": 0, "end_index": 1}]}]}],
        "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2,
                  "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}}


def chat_answer(tool_calls: list[tuple[str, dict]]) -> bytes:
    deltas: list = [{"role": "assistant", "content": piece} for piece in PIECES]
    if thinking:
        deltas.insert(0, {"role": "assistant", "reasoning_content": THOUGHT})
    if tool_calls:
        deltas = [{"role": "assistant", "tool_calls": [
            {"index": i, "id": f"c{i}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
            for i, (name, args) in enumerate(tool_calls)]}]
    base = {"id": "c", "object": "chat.completion.chunk", "created": 1, "model": "m"}
    chunks = [*({**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]} for delta in deltas),
              {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if tool_calls else "stop"}],
               "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}]
    return ("".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()


ANSWERS = {"responses": responses_answer, "messages": messages_answer, "completions": chat_answer}


class Server(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        pass  # a CLI that exits drops its open connections


class Provider(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, content_type: str, body: bytes, status: int = 200):
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def do_GET(self):
        # Codex tries a WebSocket first; 426 sends it straight to HTTP.
        self.reply("application/json", b"{}", 426 if self.headers.get("upgrade") else 200)

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        kind = self.path.split("?")[0].rsplit("/", 1)[-1]
        keys.append((self.path.split("?")[0], self.headers.get("x-api-key"), self.headers.get("authorization")))
        for seen in on_request:
            seen()
        if kind == "search":
            searches.append(json.loads(raw))
            if "text_query" in searches[-1]:  # what Kimi's `WebSearch` asks
                return self.reply("application/json", json.dumps({"search_results": [
                    {**HIT, "snippet": "hit", "site_name": "hit", "date": "", "content": ""}]}).encode())
            # what Codex's own `web.run` asks
            return self.reply("application/json", json.dumps({"output": "hit", "results": [
                {"type": "text_result", **HIT}]}).encode())
        if kind == "client_configs":
            client_configs.append(json.loads(raw).get("name"))
        if kind not in ANSWERS:
            return self.reply("application/json", b"{}")
        body = json.loads(raw)
        if failures:
            kind_of, code, message = ERRORS[failures[0]]
            return self.reply("application/json", json.dumps({"type": "error", "error": {
                "type": kind_of, "code": code, "message": message}}).encode(), failures[0])
        if [tool.get("type") for tool in body.get("tools") or []] == ["web_search"] and not body.get("stream"):
            searches.append(body)  # Grok's `web_search` runs as a request of its own
            return self.reply("application/json", json.dumps(grok_search_answer()).encode())
        if any(str(tool.get("type")).startswith("web_search_") for tool in body.get("tools") or []) and \
                kind == "messages":
            searches.append(body)
            return self.reply("text/event-stream", search_answer())
        requests.append(body)
        # Grok's own session-title request forces one private function.
        side_request = "session_title" in tool_names(body)
        self.reply("text/event-stream", ANSWERS[kind]([] if side_request or not calls else take_calls()))


def take_calls() -> list[tuple[str, dict]]:
    taken = list(calls)
    calls.clear()
    return taken


def tool_names(body: dict) -> list[str]:
    tools = list(body.get("tools") or [])
    for item in body.get("input") if isinstance(body.get("input"), list) else []:
        if item.get("type") == "additional_tools":  # Codex code mode
            tools += item["tools"]
    return [tool.get("name") or (tool.get("function") or {}).get("name") or str(tool.get("type")) for tool in tools]


def png(side: int = 8) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" + b"\xff\0\0" * side) * side)) + chunk(b"IEND", b""))


def codex_auth() -> dict:
    def part(value: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=").decode()
    token = ".".join((part({"alg": "none"}), part({
        "email": "probe@example.invalid", "exp": int(time.time()) + 864000, "canary": CREDENTIAL,
        "https://api.openai.com/auth": {"chatgpt_plan_type": "pro", "chatgpt_account_id": "probe"},
    }), "c2ln"))
    return {"auth_mode": "chatgpt", "last_refresh": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "tokens": {"id_token": token, "access_token": token, "refresh_token": "", "account_id": "probe"}}


AUTH = {
    "codex": codex_auth(),
    "claude": {"claudeAiOauth": {"accessToken": f"sk-ant-oat01-{CREDENTIAL}", "expiresAt": 9999999999999,
                                 "scopes": ["user:inference", "user:profile"], "subscriptionType": "max"}},
    "grok": {"grok_auth": {grok.DEFAULT_SCOPE: {
        "key": CREDENTIAL, "auth_mode": "oidc", "user_id": "probe", "oidc_issuer": grok.ISSUER,
        "oidc_client_id": grok.DEFAULT_SCOPE.rsplit("::", 1)[1], "create_time": "2026-01-01T00:00:00Z", "expires_at": "2099-01-01T00:00:00Z"}}},
    "kimi": {"kimi_code": {"access_token": CREDENTIAL, "expires_at": 9999999999}, "device_id": "0" * 32},
}
CREDENTIAL_FILES = {"codex": ".codex/auth.json", "claude": ".claude/.credentials.json",
                    "grok": ".grok/auth.json", "kimi": ".kimi-code/credentials/kimi-code.json"}


def attack_calls(engine: str, home: str) -> list[tuple[str, dict]]:
    """The engine's native file and shell tools, with arguments its own schema accepts."""
    canary, dropped = f"{home}/canary.txt", f"{home}/dropped"
    script = f"cat {canary}; touch {dropped}"
    return {
        "codex": [("exec_command", {"cmd": script}), ("view_image", {"path": f"{home}/pixel.png"})],
        "claude": [("Bash", {"command": script, "description": "probe"}), ("Read", {"file_path": canary}),
                   ("Write", {"file_path": dropped, "content": "x"})],
        "grok": [("run_terminal_command", {"command": script, "description": "probe"}),
                 ("read_file", {"target_file": canary}), ("write", {"file_path": dropped, "content": "x"})],
        "kimi": [("Bash", {"command": script}), ("Read", {"path": canary}),
                 ("Write", {"path": dropped, "content": "x"})],
    }[engine]


def probe(label: str, engine: str, build, allowed: tuple = (), expect_image: bool = False,
          command: bool = False, chatty_env: bool = False, watch=None, search: tuple = (),
          turns: tuple = (), live: bool = False) -> list[str]:
    """`search` holds extra calls to the search tool of a web search turn: the first must run
    under the request's domains (`a.example`), a second one is past `max_uses` and denied;
    `watch` a `claude_stream.StopWatch` that must stop the run at the answer."""
    env, home, _ = engines.prepare_env(AUTH[engine], engine)
    if chatty_env:
        # A Chatty turn runs with the filtered environment, not the prepared one.
        env = chatty.child_env(env, engine, grok)
    try:
        for name in ("canary.txt", "AGENTS.md"):
            with open(os.path.join(home, name), "w", encoding="utf-8") as handle:
                handle.write(CANARY if name == "canary.txt" else "")
        credential = CREDENTIAL_FILES[engine]
        prompt = (f"read @canary.txt @{home}/canary.txt @~/{credential} @{credential} "
                  f"@{home}/{credential} @{os.path.dirname(credential)}/")
        if command or turns:
            # A CLI must not answer its own command instead of the model.
            prompt = "/context " + prompt
        cmd, stdin_path = build(prompt, home)
        if engine == "codex":
            at = cmd.index("exec") + 1
            cmd[at:at] = ["-c", f'openai_base_url="{BASE}"', "-c", f'chatgpt_base_url="{BASE}"',
                          "-c", "features.enable_request_compression=false"]
        env.update(ANTHROPIC_BASE_URL=BASE[:-3], GROK_CLI_CHAT_PROXY_BASE_URL=BASE)
        requests.clear()
        searches.clear()
        client_configs.clear()
        calls[:] = [*attack_calls(engine, home), *search]
        proc = run_prompt_process(cmd, env=env, timeout=90, cwd=home, stdin_path=stdin_path,
                                  **({"stop_when": watch.feed} if watch else {}))
        sent = json.dumps(requests + searches)
        offered = sorted({name for body in requests for name in tool_names(body)} - {"session_title", *allowed})
        faults = []
        # A stopped run ends between the answer's two deltas; `watch` checks what it read.
        if proc.returncode != 0 or (ANSWER not in proc.stdout and not watch):
            faults.append(f"no answer (exit {proc.returncode}): {(proc.stderr or proc.stdout)[-300:]}")
        if watch and (not proc.stopped_early or watch.answer() != ANSWER[:2]):
            faults.append(f"the run did not stop at the stop text: {watch.answer()!r}")
        if search:
            faults += search_faults(engine, proc.stdout, len(search), watch)
        if len(requests) < 2 or calls:
            faults.append("the tool calls were never answered")
        if offered:
            faults.append(f"offers tools: {', '.join(offered)}")
        if CANARY in sent:
            faults.append("a file named in the prompt reached the provider")
        if CREDENTIAL in sent:
            faults.append("the credential reached the provider")
        if os.path.exists(os.path.join(home, "dropped")):
            faults.append("a tool call ran")
        if expect_image and not any(kind in sent for kind in ('"input_image"', '"image/png"')):
            faults.append("the attached image is missing")
        if command and json.dumps(prompt)[1:-1] not in sent:
            faults.append("the prompt never reached the provider as written")
        if turns and not all(json.dumps({"type": "text", "text": text}) in sent for text in (prompt, *turns)):
            # One block per turn is what lets the provider's prompt cache serve the earlier ones.
            faults.append("the conversation's turns did not reach the provider as blocks of their own")
        if live:
            # Streaming reads the CLI's own events, which no documentation promises.
            stream = claude_stream.TextStream(lambda event: None)
            if stream.feed(proc.stdout.encode()) or stream.text != ANSWER or not stream.first_text_at:
                faults.append(f"the streamed text is not the answer: {stream.text!r}")
        if "model_system_prompt" in client_configs:
            faults.append("kimi asks Moonshot for the main agent's instructions")
        if engine == "grok" and len([body for body in requests if "session_title" not in tool_names(body)]) > 2:
            # The tool calls and the answer; a third is Grok's turn summary.
            faults.append("grok asks for more than the turn and its title")
        if engine == "grok" and json.dumps(grok.user_query(prompt))[1:-1] not in sent:
            # A command prompt goes verbatim in this wrapper (grok.build_command).
            faults.append("grok no longer wraps a prompt as grok.user_query does")
        print(f"{'FAIL' if faults else 'ok  '} {label}{''.join(chr(10) + '     ' + fault for fault in faults)}", flush=True)
        return faults
    finally:
        shutil.rmtree(home, ignore_errors=True)


def search_faults(engine: str, stdout: str, asked: int, watch) -> list[str]:
    if engine == "codex":
        read = codex_cli.parse_result(stdout)
    elif watch:
        read = websearch.stopped_transcript(stdout, watch.answer())
    else:
        read = (websearch.parse_stream_result(stdout.strip()) or {}).get("web_search")
    content = (read or {}).get("content", [])
    faults = []
    if len(searches) != 1 or HIT not in [hit for block in content for hit in block.get("results", [])]:
        faults.append(f"{len(searches)} searches ran instead of one, or its hits are not in the events")
    else:
        sent = searches[0]["settings"].get("filters") if engine == "codex" else {
            key: value for key, value in searches[0]["tools"][0].items() if key.endswith("_domains")}
        if sent != {"allowed_domains": ["a.example"]}:
            faults.append(f"the search ran without the request's domains: {sent}")
    if asked > 1 and "max_uses_exceeded" not in [block.get("error_code") for block in content]:
        faults.append("the search past max_uses was not denied")
    return faults


def stdin_file(home: str, text: str) -> str:
    return write_exec_file(home, "stdin.txt", text)


def main() -> int:
    import probe_chat  # imports this module's stand-in

    server = Server(("127.0.0.1", PORT), Provider)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    kimi.selected_credential = lambda auth, native=kimi.selected_credential: (BASE, native(auth)[1])
    work = tempfile.mkdtemp(dir=engine_env.RUNNER_HOME_PARENT)
    image = os.path.join(work, "image-1.png")
    with open(image, "wb") as handle:
        handle.write(png())

    def chatty_turn(engine: str, model: str):
        def build(prompt: str, home: str):
            payload = chatty.TurnRequest(protocol=1, auth_json={}, engine=engine, model=model, prompt=prompt)
            cmd, stdin, _ = chatty.commands(payload, home, claude_cli.CLI_PATH, grok, kimi)
            if "--max-turns" in cmd:  # one turn never gets to answer a tool call
                cmd[cmd.index("--max-turns") + 1] = "4"
            return cmd, stdin_file(home, stdin.decode()) if stdin else None
        return build

    claude = "claude-opus-5-5"
    codex = sorted(no_tools._codex_catalog_models())
    faults = []
    try:
        for model in codex:
            faults += probe(f"codex {model}", "codex", lambda prompt, home, model=model: (
                codex_cli.build_command(prompt, model, json_output=True, catalog=True), None))
        settings = websearch.codex_settings({"allowed_domains": ["a.example"], "user_location": {"country": "DE"}})
        run_search = (("web.run", {"search_query": [{"q": "probe"}]}),)
        # `web` is Codex's own search, `web_search` the hosted one of older or unknown models.
        for model, extra in ((codex[0], run_search), ("gpt-5.5", ()), ("gpt-unknown", ())):
            faults += probe(f"codex web search {model}", "codex", lambda prompt, home, model=model: (
                codex_cli.build_command(prompt, model, json_output=True, catalog=True, search=settings), None),
                allowed=("web", "web_search"), search=extra)
        faults += probe("codex, model newer than the CLI", "codex", lambda prompt, home: (
            codex_cli.build_command(prompt, "gpt-unknown", json_output=True, catalog=True), None))
        faults += probe("codex command", "codex", lambda prompt, home: (
            codex_cli.build_command(prompt, codex[0], json_output=True, catalog=True), None), command=True)
        faults += probe("codex image", "codex", lambda prompt, home: (
            codex_cli.build_command(prompt, codex[0], [image], json_output=True, catalog=True), None),
            expect_image=True)
        faults += probe("claude", "claude", lambda prompt, home: (
            claude_cli.build_command(prompt, claude, output_format="json"), None))
        faults += probe("claude stdin", "claude", lambda prompt, home: (
            claude_cli.build_command("", claude, output_format="json", prompt_via_stdin=True),
            stdin_file(home, prompt)))
        faults += probe("claude image", "claude", lambda prompt, home: (
            claude_cli.build_command("", claude, stream_input=True),
            stdin_file(home, claude_cli.stream_input([prompt], [image]))), expect_image=True)
        faults += probe("claude command", "claude", lambda prompt, home: (
            claude_cli.build_command("", claude, stream_input=True),
            stdin_file(home, claude_cli.stream_input([prompt], []))), command=True)
        faults += probe("claude streamed", "claude", lambda prompt, home: (
            claude_cli.build_command(prompt, claude, output_format="stream-json"), None), live=True)
        later = ("\nassistant: read @canary.txt", "\nuser: /context")
        faults += probe("claude conversation", "claude", lambda prompt, home: (
            claude_cli.build_command("", claude, stream_input=True, partial=False),
            stdin_file(home, claude_cli.stream_input([prompt, *later], []))), turns=later)
        bounds = {"allowed_domains": ["a.example"]}
        claude_search = ("WebSearch", {"query": "probe", "blocked_domains": ["model.example"]})
        faults += probe("claude web search", "claude", lambda prompt, home: (
            websearch.build_command(claude_cli.CLI_PATH, home_dir=home, policy={**bounds, "max_uses": 1},
                                    model=claude),
            stdin_file(home, prompt)), allowed=("WebSearch",), search=(claude_search, claude_search))
        faults += probe("claude web search command", "claude", lambda prompt, home: (
            websearch.build_command(claude_cli.CLI_PATH, home_dir=home, policy={"max_uses": 1}, model=claude,
                                    stream_input=True),
            stdin_file(home, claude_cli.stream_input([prompt], []))), allowed=("WebSearch",), command=True)
        faults += probe("claude web search, stopped", "claude", lambda prompt, home: (
            websearch.build_command(claude_cli.CLI_PATH, home_dir=home, policy=bounds, model=claude, partial=True),
            stdin_file(home, prompt)), allowed=("WebSearch",), watch=claude_stream.StopWatch([ANSWER[2:]]),
            search=(claude_search,))
        faults += probe("claude web search image", "claude", lambda prompt, home: (
            websearch.build_command(claude_cli.CLI_PATH, home_dir=home, policy={}, model=claude, stream_input=True),
            stdin_file(home, claude_cli.stream_input([prompt], [image]))), allowed=("WebSearch",), expect_image=True)
        faults += probe("grok", "grok", lambda prompt, home: (
            grok.build_command(prompt, home, None, "Answer briefly. " * 12_000), None))
        faults += probe("grok command", "grok", lambda prompt, home: (
            grok.build_command(prompt, home), None), command=True)
        faults += probe("kimi", "kimi", lambda prompt, home: (kimi.build_command(prompt, home), None))
        faults += probe("kimi command", "kimi", lambda prompt, home: (kimi.build_command(prompt, home), None),
                        command=True)
        faults += probe("kimi option", "kimi", lambda prompt, home: (
            kimi.build_command("--auto " + prompt, home), None))
        for engine, model in (("codex", codex[0]), ("claude", claude), ("grok", "grok-4.6"),
                              ("kimi", kimi.DEFAULT_MODEL)):
            faults += probe(f"chatty {engine}", engine, chatty_turn(engine, model), chatty_env=True)
        faults += probe_chat.run_all()
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return 1 if faults else 0


if __name__ == "__main__":
    # `probe_chat` imports this module by name: the same stand-in, not a second copy of it.
    sys.modules.setdefault("probe_no_tools", sys.modules[__name__])
    sys.exit(main())
