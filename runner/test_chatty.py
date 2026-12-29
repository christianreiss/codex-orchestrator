import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import chatty
import grok


class ChattyTest(unittest.TestCase):
    def test_engine_commands_disable_native_tools(self):
        with tempfile.TemporaryDirectory() as home:
            for engine in ("codex", "claude", "grok"):
                request = chatty.TurnRequest(protocol=1, engine=engine, model="test", auth_json={}, prompt="test")
                cmd, _, _ = chatty.commands(request, home, "claude", grok)
                if engine == "codex":
                    self.assertIn("features.shell_tool=false", cmd)
                    self.assertIn("features.unified_exec=false", cmd)
                    self.assertIn("mcp_servers={}", cmd)
                    self.assertIn("--ephemeral", cmd)
                elif engine == "claude":
                    self.assertEqual("", cmd[cmd.index("--tools") + 1])
                    self.assertIn("--strict-mcp-config", cmd)
                    self.assertIn("--no-session-persistence", cmd)
                else:
                    self.assertEqual("*", cmd[cmd.index("--deny") + 1])
                    self.assertIn("--no-subagents", cmd)

    def test_protocol_rejects_non_object_or_unrecognized_output(self):
        for value in ('[]', 'hello', '{"kind":"shell"}', '```json\n{}\n```'):
            with self.assertRaises(HTTPException):
                chatty.validate_response(value)

    def test_bounded_reader(self):
        async def exercise():
            stream = asyncio.StreamReader()
            stream.feed_data(b"x" * (chatty.MAX_OUTPUT + 1))
            stream.feed_eof()
            with self.assertRaises(HTTPException):
                await chatty.bounded_read(stream)
        asyncio.run(exercise())

    def app(self, homes):
        app = FastAPI()
        def auth(request):
            if request.headers.get("x-runner-auth") != "test":
                raise HTTPException(401, "unauthorized")
        def prepare(_auth, _engine):
            home = tempfile.mkdtemp(prefix="chatty-test-")
            homes.append(home)
            return {"HOME": home, "PATH": os.defpath, "CODEX_EXEC_SERVER_URL": "ws://wrong", "RUNNER_SHARED_SECRET": "never-in-child", "DATABASE_PASSWORD": "never-in-child"}, home, None
        chatty.register_chatty(app, auth, prepare, "claude", grok, {"codex": types.SimpleNamespace(available=True), "grok": types.SimpleNamespace(available=False)})
        return TestClient(app)

    def test_real_subprocess_output_cleanup_and_environment_isolation(self):
        homes = []
        client = self.app(homes)
        def command(_request, home, *_):
            output = str(Path(home) / "answer.txt")
            script = "import os,json,pathlib; assert os.environ['CODEX_EXEC_SERVER_URL'] == 'none'; assert 'RUNNER_SHARED_SECRET' not in os.environ; assert 'DATABASE_PASSWORD' not in os.environ; pathlib.Path('answer.txt').write_text(json.dumps({'kind':'answer','text':'Hallo','sources':[]}))"
            return [sys.executable, "-c", script], b"", output
        with patch.object(chatty, "commands", command):
            response = client.post("/chatty/turn", headers={"x-runner-auth": "test"}, json={"protocol": 1, "engine": "codex", "model": "test", "auth_json": {}, "prompt": "test"})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("Hallo", response.json()["response"]["text"])
        self.assertTrue(homes)
        self.assertFalse(os.path.exists(homes[0]))

    def test_timeout_kills_process_and_cleans_home(self):
        homes = []
        client = self.app(homes)
        with patch.object(chatty, "commands", lambda *_: ([sys.executable, "-c", "import time; time.sleep(20)"], None, None)):
            response = client.post("/chatty/turn", headers={"x-runner-auth": "test"}, json={"protocol": 1, "engine": "codex", "model": "test", "auth_json": {}, "prompt": "test", "timeout_seconds": 1})
        self.assertEqual(504, response.status_code)
        self.assertFalse(os.path.exists(homes[0]))

    def test_excess_native_output_releases_pipes_and_removes_home(self):
        homes = []
        client = self.app(homes)
        script = "import sys; sys.stdout.buffer.write(b'x' * (512 * 1024))"
        with patch.object(chatty, "commands", return_value=([sys.executable, "-c", script], None, None)):
            response = client.post("/chatty/turn", headers={"x-runner-auth": "test"}, json={
                "protocol": 1, "engine": "codex", "model": "test", "auth_json": {}, "prompt": "test",
            })
        self.assertEqual(502, response.status_code)
        self.assertEqual("chatty_output_too_large", response.json()["detail"])
        self.assertFalse(os.path.exists(homes[0]))

    def test_capabilities_are_authenticated_and_omit_missing_engines(self):
        client = self.app([])
        self.assertEqual(401, client.get("/chatty/capabilities").status_code)
        self.assertEqual({"protocol": 1, "engines": ["codex"]}, client.get("/chatty/capabilities", headers={"x-runner-auth": "test"}).json())


class KimiChattyTest(unittest.TestCase):
    def test_private_kimi_env_survives_transport_and_parses_native_output(self):
        import kimi
        import time
        homes = []
        app = FastAPI()
        def prepare(auth, engine):
            self.assertEqual("kimi", engine)
            env, home, path = kimi.prepare_env(auth, tempfile.gettempdir(), 900)
            homes.append(home)
            env["RUNNER_SHARED_SECRET"] = "must-not-inherit"
            return env, home, path
        chatty.register_chatty(app, lambda _: None, prepare, "claude", grok,
                              {"kimi": types.SimpleNamespace(available=True)}, kimi)
        script = '''import os,json
assert os.environ['KIMI_DISABLE_TELEMETRY'] == '1'
assert os.environ['KIMI_CODE_NO_AUTO_UPDATE'] == '1'
assert 'RUNNER_SHARED_SECRET' not in os.environ
assert os.path.exists(os.path.join(os.environ['KIMI_CODE_HOME'],'credentials','kimi-code.json'))
print(json.dumps({'role':'assistant','content':json.dumps({'kind':'answer','text':'OK'})}))
'''
        with patch.object(chatty, "commands", lambda *_: ([sys.executable, "-c", script], None, None)):
            response = TestClient(app).post("/chatty/turn", json={"protocol": 1, "engine": "kimi", "model": "k3.1-pro", "prompt": "hi",
                "auth_json": {"kimi_code": {"access_token": "test", "expires_at": time.time()+1800}, "device_id": "b"*32}})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("OK", response.json()["response"]["text"])
        self.assertFalse(Path(homes[0]).exists())

    def test_kimi_command_selects_stream_json(self):
        import kimi
        with tempfile.TemporaryDirectory() as home:
            payload = chatty.TurnRequest(protocol=1, engine="kimi", model="k3.1-pro", auth_json={}, prompt="hi")
            cmd, stdin, output = chatty.commands(payload, home, "claude", grok, kimi)
            self.assertEqual("stream-json", cmd[cmd.index("--output-format")+1])
            self.assertEqual("kimi-code/k3.1-pro", cmd[cmd.index("-m")+1])
            self.assertIsNone(stdin)


class GrokChattyTest(unittest.TestCase):
    def test_grok_turn_keeps_the_switch_that_skips_the_turn_summary(self):
        homes = []
        app = FastAPI()
        def prepare(auth, engine):
            env, home, path = grok.prepare_env(auth, tempfile.gettempdir(), 900)
            homes.append(home)
            return env, home, path
        chatty.register_chatty(app, lambda _: None, prepare, "claude", grok, {"grok": types.SimpleNamespace(available=True)})
        script = '''import os,json
assert os.environ.get('GROK_TURN_SUMMARY') == '0', 'turn summary switch dropped'
print(json.dumps({'text': json.dumps({'kind':'answer','text':'OK'}), 'stopReason': 'end_turn'}))
'''
        expires = "2099-01-01T00:00:00+00:00"
        with patch.object(chatty, "commands", lambda *_: ([sys.executable, "-c", script], None, None)):
            response = TestClient(app).post("/chatty/turn", json={"protocol": 1, "engine": "grok", "model": "grok-4.6", "prompt": "hi",
                "auth_json": {"grok_auth": {grok.DEFAULT_SCOPE: {
                    "auth_mode": "oidc", "key": "test", "oidc_issuer": grok.ISSUER, "expires_at": expires}}}})
        self.assertEqual(200, response.status_code, response.text)
        self.assertEqual("OK", response.json()["response"]["text"])
        self.assertFalse(Path(homes[0]).exists())

    def test_grok_turn_keeps_every_variable_grok_prepare_env_sets(self):
        prepared = {}
        app = FastAPI()
        def prepare(auth, engine):
            env, home, path = grok.prepare_env(auth, tempfile.gettempdir(), 900)
            prepared.update(env)
            env["RUNNER_SHARED_SECRET"] = "must-not-inherit"
            return env, home, path
        chatty.register_chatty(app, lambda _: None, prepare, "claude", grok, {"grok": types.SimpleNamespace(available=True)})
        with tempfile.TemporaryDirectory() as out:
            dump = os.path.join(out, "env.json")
            script = f'''import os,json
json.dump(dict(os.environ), open({dump!r}, "w"))
print(json.dumps({{'text': json.dumps({{'kind':'answer','text':'OK'}}), 'stopReason': 'end_turn'}}))
'''
            with patch.object(chatty, "commands", lambda *_: ([sys.executable, "-c", script], None, None)):
                response = TestClient(app).post("/chatty/turn", json={"protocol": 1, "engine": "grok", "model": "grok-4.6", "prompt": "hi",
                    "auth_json": {"grok_auth": {grok.DEFAULT_SCOPE: {
                        "auth_mode": "oidc", "key": "test", "oidc_issuer": grok.ISSUER, "expires_at": "2099-01-01T00:00:00+00:00"}}}})
            self.assertEqual(200, response.status_code, response.text)
            with open(dump, encoding="utf-8") as handle:
                child = json.load(handle)
        for key in ("GROK_AUTH_PATH", "GROK_DISABLE_API_KEY_AUTH", "GROK_DISABLE_AUTOUPDATER"):
            self.assertIn(key, prepared)
        self.assertEqual(prepared, {key: child.get(key) for key in prepared})
        self.assertNotIn("RUNNER_SHARED_SECRET", child)


class ClaudeChattyTest(unittest.TestCase):
    def test_claude_turn_keeps_the_switch_that_keeps_claude_ai_connectors_out(self):
        import claude
        app = FastAPI()
        def prepare(auth, engine):
            self.assertEqual("claude", engine)
            env, home, path = claude.prepare_env(auth)
            env["RUNNER_SHARED_SECRET"] = "must-not-inherit"
            return env, home, path
        chatty.register_chatty(app, lambda _: None, prepare, "claude", grok, {"claude": types.SimpleNamespace(available=True)})
        with tempfile.TemporaryDirectory() as out:
            dump = os.path.join(out, "env.json")
            script = f'''import json,os,sys
sys.stdin.read()
json.dump(dict(os.environ), open({dump!r}, "w"))
print(json.dumps({{"is_error": False, "result": json.dumps({{"kind": "answer", "text": "OK"}})}}))
'''
            with patch.object(chatty, "commands", lambda *_: ([sys.executable, "-c", script], b"hi", None)):
                response = TestClient(app).post("/chatty/turn", json={"protocol": 1, "engine": "claude", "model": "claude-opus-5-5",
                    "prompt": "hi", "auth_json": {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token", "expiresAt": 4102444800000}}})
            self.assertEqual(200, response.status_code, response.text)
            with open(dump, encoding="utf-8") as handle:
                child = json.load(handle)
        self.assertEqual("false", child.get("ENABLE_CLAUDEAI_MCP_SERVERS"))
        self.assertEqual("1", child.get("CLAUDE_CODE_DISABLE_ATTACHMENTS"))
        self.assertEqual("1", child.get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"))
        self.assertNotIn("RUNNER_SHARED_SECRET", child)
