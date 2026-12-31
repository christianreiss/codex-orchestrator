"""The adapters against recorded native streams, and the parts they share.

`fixtures/chat/` holds what the pinned CLIs wrote; a fake process plays it back.
No CLI and no provider is needed here (probe_no_tools.py covers those).
"""

import asyncio
import http.server
import json
import os
import shutil
import sys
import tempfile
import threading
import tomllib
import time
import types
import unittest
from unittest import mock

import chat_attachments
import chat_claude
import chat_codex
import chat_engines
import chat_events
import chat_extract
import chat_fetch
import chat_grok
import chat_kimi
import chat_sessions
import chat_turn
from chat_mcp import McpProxy
from chat_process import CliProcess, TurnError

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "chat")
CONVERSATION = "11111111-2222-3333-4444-555555555555"


class Recorded:
    """Stands in for `CliProcess`: the recording is its stdout."""

    def __init__(self, items: list, stderr: str = ""):
        self.items, self.stderr, self.written = list(items), stderr, []
        self.stopped = False

    async def start(self, cmd, *, env, cwd):
        self.cmd, self.env = cmd, env
        return self

    async def item(self):
        return self.items.pop(0) if self.items else None

    async def write(self, data):
        self.written.append(data)

    def close_stdin(self):
        pass

    async def finish(self, seconds):
        return 0

    def errors(self):
        return self.stderr

    async def stop(self):
        self.stopped = True


class Tools:
    address = "http://127.0.0.1:1/secret-path"

    def __init__(self):
        self.calls = []

    def list_tools(self):
        return [{"name": "remember", "inputSchema": {"type": "object"}}]

    def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        return True, "stored", [("image/png", "cG5n")]


def recording(name: str) -> list:
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as handle:
        return [json.loads(line) for line in handle]


class EngineCase(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        os.mkdir(os.path.join(self.home, "work"))

    def turn(self, **fields) -> chat_engines.Turn:
        return chat_engines.Turn(**{
            "model": "m", "effort": None, "system": "You are Iris.", "prompt": "hello", "images": [], "documents": [],
            "web_search": True, "tools": ["remember"], "mcp": Tools(), "events": chat_events.Events(),
            "home": self.home, "env": {}, "work": os.path.join(self.home, "work"), **fields})

    def play(self, adapter, items, turn=None, stderr=""):
        turn = turn or self.turn()
        cli = Recorded(items, stderr)

        async def run():
            with mock.patch.object(adapter, "CliProcess", cli):
                return await adapter.run(turn)

        outcome = error = None
        try:
            outcome = asyncio.run(run())
        except TurnError as exc:
            error = exc
        events = []
        while not turn.events.queue.empty():
            events.append(turn.events.queue.get_nowait())
        self.assertTrue(cli.stopped)
        return events, outcome, error, cli

    @staticmethod
    def text(events, kind="text"):
        return "".join(event["text"] for event in events if event["type"] == kind)


class ClaudeRecordingTest(EngineCase):
    def test_web_search(self):
        events, outcome, error, cli = self.play(chat_claude, recording("claude/web-search.jsonl"))
        self.assertIsNone(error)
        self.assertEqual({"type": "ready", "resumed": False}, events[0])
        search, = [event for event in events if event["type"] == "search"]
        self.assertIn("Node.js", search["query"])
        self.assertTrue(search["results"][0]["url"].startswith("https://"))
        self.assertTrue(self.text(events))
        usage, = [event for event in events if event["type"] == "usage"]
        self.assertEqual((4, 287, 1857, 1619), tuple(usage[key] for key in (
            "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")))
        limits = {event["window"]: event for event in events if event["type"] == "limit"}
        self.assertEqual(77.0, limits["five_hour"]["used_percent"])
        self.assertEqual("2026-12-28T11:10:00Z", limits["five_hour"]["resets_at"])
        self.assertEqual(54.0, limits["weekly"]["used_percent"])
        self.assertEqual("stop", outcome.finish_reason)
        self.assertNotIn("secret-path", " ".join(cli.cmd))

    def test_every_answer_recording_streams_in_pieces(self):
        for name in ("image", "pdf", "resume", "thinking", "mcp-tool"):
            with self.subTest(name=name):
                events, outcome, error, _ = self.play(chat_claude, recording(f"claude/{name}.jsonl"))
                self.assertIsNone(error)
                self.assertTrue(self.text(events))
        self.assertGreater(len([e for e in events if e["type"] == "text"]), 1)

    def test_interrupted_run_fails_and_keeps_what_was_written(self):
        events, outcome, error, _ = self.play(chat_claude, recording("claude/cancel.jsonl"))
        self.assertIsNone(outcome)
        self.assertEqual("provider_error", error.code)
        self.assertTrue(self.text(events))

    def test_message_sends_images_and_documents_as_blocks(self):
        turn = self.turn(images=[chat_engines.Image("a.png", "image/png", b"png")],
                         documents=[chat_engines.Document("a.pdf", "application/pdf", b"%PDF-1"),
                                    chat_engines.Document("a.txt", "text/plain", b"words")])
        content = json.loads(chat_claude._message(turn))
        self.assertTrue(content["client_composed"])
        self.assertEqual(["image", "document", "document", "text"], [b["type"] for b in content["message"]["content"]])

    def test_the_api_credit_is_a_key_at_another_address(self):
        payload = types.SimpleNamespace(auth_json={"api_key": "turn-token"}, provider_url="http://api:8080/door")
        self.assertTrue(chat_claude.check(payload.auth_json))
        env, home = chat_engines.prepare(chat_claude, payload)
        self.addCleanup(shutil.rmtree, home, True)
        self.assertEqual(("turn-token", "http://api:8080/door"), (env["ANTHROPIC_API_KEY"], env["ANTHROPIC_BASE_URL"]))
        payload = types.SimpleNamespace(auth_json={"claudeAiOauth": {"accessToken": "sk-ant-oat01-x"}}, provider_url=None)
        env, home = chat_engines.prepare(chat_claude, payload)
        self.addCleanup(shutil.rmtree, home, True)
        self.assertFalse({"ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"} & set(env))

    def test_missing_conversation_is_named(self):
        turn = self.turn(resume=("11111111-2222-3333-4444-555555555555", {"session.jsonl": b"{}\n"}))
        _, _, error, _ = self.play(chat_claude, [], turn, stderr="No conversation found with session ID: x")
        self.assertEqual("session_missing", error.code)

    def test_tools_are_exactly_the_turns_own(self):
        _, _, _, cli = self.play(chat_claude, [], self.turn(web_search=False, tools=[], mcp=None))
        self.assertEqual("", cli.cmd[cli.cmd.index("--tools") + 1])
        self.assertNotIn("--allowedTools", cli.cmd)


class CodexRecordingTest(EngineCase):
    def test_turn(self):
        turn = self.turn()
        events, outcome, error, cli = self.play(chat_codex, recording("codex/turn.jsonl"), turn)
        self.assertIsNone(error)
        self.assertEqual("banana", self.text(events))
        self.assertEqual(2, len([e for e in events if e["type"] == "text"]))
        self.assertEqual("pondering", self.text(events, "thinking"))
        search, = [e for e in events if e["type"] == "search"]
        self.assertEqual(("probe", "https://hit.example"), (search["query"], search["results"][0]["url"]))
        self.assertEqual([("remember", {"text": "note"})], turn.mcp.calls)
        self.assertTrue(any(e["type"] == "usage" and e["output_tokens"] == 2 for e in events))
        sent = [json.loads(line) for line in cli.written]
        start = next(m for m in sent if m.get("method") == "thread/start")
        self.assertEqual(([], "You are Iris."), (start["params"]["environments"], start["params"]["baseInstructions"]))
        self.assertNotIn("mcp_servers={}", cli.cmd)
        answer = next(m["result"] for m in sent if "contentItems" in (m.get("result") or {}))
        self.assertEqual({"success": True, "contentItems": [
            {"type": "inputText", "text": "stored"},
            {"type": "inputImage", "imageUrl": "data:image/png;base64,cG5n"}]}, answer)

    def test_a_resume_with_other_tools_is_refused(self):
        turn = self.turn(resume=("thread", {".codex/sessions/r.jsonl": b"", "tools.json": b'["other"]'}))
        with self.assertRaises(TurnError) as caught:
            asyncio.run(chat_codex.run(turn))
        self.assertEqual("session_missing", caught.exception.code)

    def test_named_errors(self):
        for info, code in (("usageLimitExceeded", "usage_limit"), ("unauthorized", "auth_rejected"),
                           ("modelNotFound", "model_unavailable"), ("internalServerError", "provider_error")):
            self.assertEqual(code, chat_codex._failure({"codexErrorInfo": info, "message": "x"}).code)


class GrokRecordingTest(EngineCase):
    def test_turn(self):
        events, outcome, error, cli = self.play(chat_grok, recording("grok/turn.jsonl"))
        self.assertIsNone(error)
        self.assertEqual("banana", self.text(events), "the whole message after the deltas is not repeated")
        self.assertEqual("pondering", self.text(events, "thinking"))
        search, = [e for e in events if e["type"] == "search"]
        self.assertEqual([{"url": "https://hit.example", "title": "hit"}], search["results"])
        self.assertIn("Read(**)", cli.cmd)
        self.assertNotIn("secret-path", " ".join(cli.cmd))
        with open(os.path.join(self.home, ".grok", "config.toml")) as handle:
            self.assertIn("secret-path", handle.read())

    def test_without_tools_the_mcp_meta_tools_are_removed(self):
        _, _, _, cli = self.play(chat_grok, [], self.turn(tools=[], mcp=None, web_search=False))
        removed = cli.cmd[cli.cmd.index("--disallowed-tools") + 1].split(",")
        self.assertEqual(["todo_write", "search_tool", "use_tool"], removed)
        self.assertIn("--disable-web-search", cli.cmd)


class KimiRecordingTest(EngineCase):
    def setUp(self):
        super().setUp()
        os.mkdir(os.path.join(self.home, ".kimi-code"))
        with open(os.path.join(self.home, ".kimi-code", "config.toml"), "w") as handle:
            handle.write('default_model = "kimi-code/kimi-for-coding"\n[[permission.rules]]\npattern = "*"\n')

    def test_turn(self):
        turn = self.turn(model="kimi-for-coding")
        events, outcome, error, cli = self.play(chat_kimi, recording("kimi/turn.jsonl"), turn)
        self.assertIsNone(error)
        self.assertEqual("banana", self.text(events))
        self.assertEqual("pondering", self.text(events, "thinking"))
        search, = [e for e in events if e["type"] == "search"]
        self.assertEqual(("probe", [{"url": "https://hit.example", "title": "hit"}]),
                         (search["query"], search["results"]))
        with open(os.path.join(self.home, ".kimi-code", "config.toml")) as handle:
            config = handle.read()
        self.assertIn('enabled = ["WebSearch", "mcp__iris__remember"]', config)
        self.assertNotIn('pattern = "*"', config)
        self.assertEqual(250_000, tomllib.loads(config)["mcp"]["tool_timeout_ms"])

    def test_retry_notices_stay_out_of_the_answer(self):
        turn = self.turn()
        stream = chat_kimi._Stream(turn)
        stream.live = True
        stream.notification("session/update", {"update": {
            "sessionUpdate": "agent_message_chunk", "messageId": "m",
            "content": {"type": "text", "text": "\n\nModel request failed; retrying (attempt 2) · boom"}}})
        self.assertTrue(turn.events.queue.empty())

    def test_a_session_with_other_instructions_is_refused(self):
        turn = self.turn(model="kimi-for-coding",
                         resume=("session_x", {"system.sha256": b"other", "state.json": b"{}"}))
        with self.assertRaises(TurnError) as caught:
            asyncio.run(chat_kimi.run(turn))
        self.assertEqual("session_missing", caught.exception.code)


class ClassifyTest(unittest.TestCase):
    def test_codes(self):
        for text, status, code in (
                ("You've hit your usage limit.", None, "usage_limit"), ("", 429, "usage_limit"),
                ("authentication_error", None, "auth_rejected"), ("", 401, "auth_rejected"),
                ("The model does not exist", 404, "model_unavailable"), ("Prompt is too long", 400, "invalid_input"),
                ("overloaded", 529, "provider_error")):
            with self.subTest(text=text, status=status):
                self.assertEqual(code, chat_events.classify(text, status).code)

    def test_the_answer_is_bounded(self):
        events = chat_events.Events()
        with self.assertRaises(TurnError) as caught:
            events.text("x" * (1024 * 1024 + 1))
        self.assertEqual("output_limit", caught.exception.code)


class SessionStoreTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root, True)
        patch = mock.patch.dict(os.environ, {"CHAT_SESSIONS_DIR": root})
        patch.start()
        self.addCleanup(patch.stop)
        self.directory = os.path.join(root, CONVERSATION)

    def test_private_and_at_most_three_an_engine(self):
        saved = []
        for number in range(4):
            saved.append(chat_sessions.save(CONVERSATION, "claude", "native", {"session.jsonl": b"%d" % number}))
            path = os.path.join(self.directory, f"{saved[-1]}.claude.json")
            os.utime(path, (time.time() - 100 + number,) * 2)
        other = chat_sessions.save(CONVERSATION, "grok", "native", {})
        self.assertIsNone(chat_sessions.load(CONVERSATION, "claude", saved[0]))
        self.assertEqual(("native", {"session.jsonl": b"3"}), chat_sessions.load(CONVERSATION, "claude", saved[3]))
        self.assertIsNone(chat_sessions.load(CONVERSATION, "claude", other), "another engine's session")
        self.assertEqual(0o700, os.stat(self.directory).st_mode & 0o777)
        for entry in os.scandir(self.directory):
            self.assertEqual(0o600, entry.stat().st_mode & 0o777)

    def test_only_uuids_name_anything(self):
        for name in ("..", "../x", "x" * 36, ""):
            with self.assertRaises(ValueError):
                chat_sessions.delete(name)
        self.assertIsNone(chat_sessions.load(CONVERSATION, "claude", "../../etc/passwd"))

    def test_unused_sessions_go(self):
        old = chat_sessions.save(CONVERSATION, "claude", "native", {})
        chat_sessions.sweep(now=time.time() + chat_sessions.MAX_AGE_SECONDS + 10)
        self.assertIsNone(chat_sessions.load(CONVERSATION, "claude", old))
        self.assertFalse(os.path.exists(self.directory))


class Upstream(http.server.BaseHTTPRequestHandler):
    seen: list = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        message = json.loads(self.rfile.read(int(self.headers["content-length"])))
        self.seen.append((message.get("method"), self.headers.get("authorization")))
        result = ({"tools": [{"name": "remember"}, {"name": "secret_read"}]} if message["method"] == "tools/list"
                  else {"content": [{"type": "text", "text": "done"},
                                       {"type": "image", "mimeType": "image/png", "data": "cG5n"}]})
        reply = {"jsonrpc": "2.0", "id": message["id"], "result": result, "server_extra": True}
        body = f"event: message\ndata: {json.dumps(reply)}\n\n"
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body.encode())


class McpProxyTest(unittest.TestCase):
    def setUp(self):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        Upstream.seen = []
        self.calls = []
        self.proxy = McpProxy(f"http://127.0.0.1:{server.server_address[1]}/mcp", ["remember"])
        self.proxy.serve("the-token", lambda *args: self.calls.append(args), lambda *args: self.calls.append(args))
        self.addCleanup(self.proxy.close)

    def test_only_the_named_tools_pass(self):
        self.assertEqual(["remember"], [tool["name"] for tool in self.proxy.list_tools()])
        self.assertEqual((True, "done", [("image/png", "cG5n")]), self.proxy.call_tool("remember", {"text": "x"}))
        self.assertFalse(self.proxy.call_tool("secret_read", {})[0])
        self.assertEqual(1, [method for method, _ in Upstream.seen].count("tools/call"))
        self.assertEqual({"Bearer the-token"}, {auth for _, auth in Upstream.seen})
        self.assertEqual(["remember"], [args[1] for args in self.calls if len(args) == 3])
        reply = self.proxy.handle({"jsonrpc": "2.0", "id": 7, "method": "ping"})
        self.assertEqual({"jsonrpc", "id", "result"}, set(reply))
        for method in ("resources/read", "prompts/list"):
            self.assertIn("error", self.proxy.handle({"jsonrpc": "2.0", "id": 1, "method": method}))

    def test_a_waiting_cli_learns_its_tools_without_a_token(self):
        self.proxy.list_tools()
        waiting = McpProxy(self.proxy.url, ["remember"], self.proxy.known)
        self.addCleanup(waiting.close)
        before = len(Upstream.seen)
        self.assertEqual(["remember"], [tool["name"] for tool in waiting.list_tools()])
        self.assertEqual(before, len(Upstream.seen))
        waiting.serve("the-next-token", lambda *args: None, lambda *args: None)
        self.assertTrue(waiting.call_tool("remember", {"text": "x"})[0])
        self.assertEqual("Bearer the-next-token", Upstream.seen[-1][1])


class AttachmentTest(unittest.TestCase):
    PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16

    @staticmethod
    def item(kind, media_type, data, name="a"):
        import base64
        return chat_turn.Attachment(kind=kind, media_type=media_type, name=name,
                                    data=base64.b64encode(data).decode())

    def refused(self, items):
        with self.assertRaises(chat_attachments.AttachmentError) as caught:
            chat_attachments.decode(items)
        return str(caught.exception)

    def test_limits_and_types(self):
        images, documents = chat_attachments.decode([self.item("image", "image/png", self.PNG),
                                                     self.item("document", "text/markdown", b"# t")])
        self.assertEqual((1, 1), (len(images), len(documents)))
        self.assertEqual("too_many_files", self.refused([self.item("document", "text/plain", b"x")] * 11))
        self.assertEqual("unsupported_file", self.refused([self.item("image", "image/jpeg", self.PNG)]))
        self.assertEqual("unsupported_file", self.refused([self.item("document", "application/zip", b"PK")]))
        big = self.item("document", "text/plain", b"x" * (17 * 1024 * 1024))
        self.assertEqual("files_too_large", self.refused([big, big]))

    def test_documents_become_text(self):
        text = chat_attachments.as_text([chat_engines.Document('a".txt', "text/plain", b"words")])
        self.assertIn("words", text)
        self.assertIn("<document name=", text)


class ExtractTest(unittest.TestCase):
    def test_keeps_the_first_link_to_an_address(self):
        _, text = chat_extract.html_to_text(
            '<p><a href="/a#x">Eins</a> und <a href="/a">nochmal</a>, <a href="https://b.example/?q=1&amp;r=2"><b>B</b> hier</a>'
            '<a href="javascript:alert(1)">nein</a><a href="#top">oben</a><a href="/leer"><img></a></p>', "https://a.example/start")
        self.assertIn("[Eins](https://a.example/a) und nochmal, [B hier](https://b.example/?q=1&r=2)", text)
        self.assertNotIn("javascript", text)
        self.assertNotIn("leer", text)
        many = "".join(f'<a href="/{n}">{n}</a> ' for n in range(300))
        self.assertEqual(chat_extract.html_to_text(many, "https://a.example/")[1].count("]("), chat_extract.MAX_LINKS)

    def test_html(self):
        title, text = chat_extract.html_to_text(
            "<html><head><title> A  page </title><style>x{}</style></head><body><h2>Head</h2><p>One "
            "<a href='/x'>link</a></p><ul><li>item</li></ul><script>bad()</script></body></html>")
        self.assertEqual("A page", title)
        self.assertEqual("## Head\n\nOne link\n\n- item", text)

    def test_a_broken_pdf_is_an_error(self):
        with self.assertRaises(chat_extract.ExtractError):
            chat_extract.extract("pdf", b"%PDF-1.7 not really")


class FetchTest(unittest.TestCase):
    @staticmethod
    def resolver(address):
        return lambda host, port, *args: [(2, 1, 6, "", (address, port))]

    def test_refused_addresses(self):
        for url, address in (("http://inside.example/", "10.0.0.1"), ("http://meta.example/", "169.254.169.254"),
                             ("file:///etc/passwd", "93.184.216.34"), ("http://u:p@ok.example/", "93.184.216.34")):
            with self.subTest(url=url), self.assertRaises(chat_fetch.UrlRefused):
                chat_fetch.fetch_page(url, resolver=self.resolver(address))

    def test_every_redirect_is_checked_again(self):
        def get(url, deadline, resolver):
            if url == "http://ok.example/":
                return 302, {"location": "http://inside.example/"}, b"", False
            return real(url, deadline, self.resolver("127.0.0.1"))

        real = chat_fetch._get
        with mock.patch.object(chat_fetch, "_get", get), self.assertRaises(chat_fetch.UrlRefused):
            chat_fetch.fetch_page("http://ok.example/")

    def test_text_is_cut_and_other_types_are_refused(self):
        import email.message

        def headers(kind):
            message = email.message.Message()
            message["content-type"] = kind
            return message

        read = chat_fetch._read("http://x/", headers("text/plain; charset=latin-1"), b"\xe4" * 200_000, False)
        self.assertEqual((100_000, True, "ä"), (len(read["text"]), read["truncated"], read["text"][0]))
        with self.assertRaises(chat_fetch.UrlRefused):
            chat_fetch._read("http://x/", headers("application/octet-stream"), b"", False)


class StopTest(unittest.TestCase):
    def test_a_cli_that_ignores_the_signals_is_killed(self):
        code = ("import signal,time,sys\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\n"
                "signal.signal(signal.SIGTERM, signal.SIG_IGN)\nprint('{}', flush=True)\ntime.sleep(60)")

        async def run():
            cli = await CliProcess.start([sys.executable, "-c", code], env={}, cwd="/")
            await cli.item()
            with mock.patch("chat_process.STOP_STEPS", tuple((sig, 0.2) for sig, _ in __import__(
                    "chat_process").STOP_STEPS)):
                await cli.stop()
            return await cli.proc.wait()

        self.assertEqual(-9, asyncio.run(run()))


if __name__ == "__main__":
    unittest.main()
