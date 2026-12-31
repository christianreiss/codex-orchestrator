"""`chat_app`: the guard, the refusals before a stream, the stream itself and a lost caller.

A fake adapter stands in for the engines (test_chat_engines.py covers those).
"""

import asyncio
import json
import os
import shutil
import tempfile
import unittest
import uuid
from unittest import mock

from fastapi.testclient import TestClient

import chat_app
import chat_engines
import chat_fetch
import chat_turn
from chat_process import TurnError

SECRET = {"X-Runner-Auth": "s3cret"}


class Adapter:
    capabilities = {"images": True, "documents": "text", "web_search": True, "thinking": True, "efforts": False}

    def __init__(self):
        self.turns, self.homes = [], []
        self.usable, self.hang, self.error, self.stopped = True, False, None, False

    def check(self, auth):
        return self.usable

    def prepare(self, auth):
        self.homes.append(tempfile.mkdtemp())
        return {}, self.homes[-1]

    async def run(self, turn):
        self.turns.append(turn)
        turn.events.ready(turn.resume is not None)
        try:
            if self.error:
                raise self.error
            turn.events.text("ban")
            if self.hang:
                await asyncio.sleep(60)
            turn.events.text("ana")
            return chat_engines.Outcome(native_id="native", files={"t": b"transcript"})
        finally:
            self.stopped = True


def body(**fields):
    return {"protocol": 1, "engine": "claude", "model": "m", "auth_json": {"token": "credential"}, "system": "s",
            "conversation": str(uuid.uuid4()), "prompt": "hello", **fields}


class ChatAppTest(unittest.TestCase):
    def setUp(self):
        sessions = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, sessions, True)
        self.adapter = Adapter()
        for patch in (mock.patch.dict(os.environ, {"RUNNER_SHARED_SECRET": "s3cret", "CHAT_SESSIONS_DIR": sessions}),
                      mock.patch.object(chat_engines, "adapters", lambda: {name: self.adapter
                                                                            for name in chat_engines.ENGINES})):
            patch.start()
            self.addCleanup(patch.stop)
        self.client = TestClient(chat_app.app)

    def turn(self, **fields):
        response = self.client.post("/turn", json=body(**fields), headers=SECRET)
        self.assertEqual(200, response.status_code, response.text)
        self.assertTrue(response.headers["content-type"].startswith("application/x-ndjson"))
        return [json.loads(line) for line in response.text.splitlines()]

    def refused(self, status, detail, **fields):
        response = self.client.post("/turn", json=body(**fields), headers=SECRET)
        self.assertEqual((status, detail), (response.status_code, response.json()["detail"]))

    def test_every_route_but_health_needs_the_secret(self):
        for method, path in (("get", "/capabilities"), ("post", "/turn"), ("post", "/fetch"),
                             ("delete", f"/sessions/{uuid.uuid4()}")):
            with self.subTest(path=path):
                kwargs = {"json": {}} if method == "post" else {}
                self.assertEqual(401, self.client.request(method, path, **kwargs).status_code)
                self.assertEqual(401, self.client.request(method, path, headers={"X-Runner-Auth": "no"},
                                                          **kwargs).status_code)
        with mock.patch.dict(os.environ, {"RUNNER_SHARED_SECRET": ""}):
            self.assertEqual(500, self.client.get("/capabilities", headers=SECRET).status_code)
        self.assertEqual(200, self.client.get("/health").status_code)

    def test_health_has_the_runners_shape(self):
        self.assertEqual({"status", "required_engines", "engines", "problems"},
                         set(self.client.get("/health").json()))

    def test_capabilities(self):
        answer = self.client.get("/capabilities", headers=SECRET).json()
        self.assertEqual(1, answer["protocol"])
        self.assertEqual({"available", "version", "images", "documents", "web_search", "thinking", "efforts"},
                         set(answer["engines"]["claude"]))

    def test_another_address_needs_an_engine_that_takes_one(self):
        self.refused(400, "invalid_request", provider_url="http://api:8080/x")
        self.refused(400, "invalid_request", provider_url="file:///etc/passwd")

    def test_a_turn_streams_and_its_session_resumes(self):
        conversation = str(uuid.uuid4())
        events = self.turn(conversation=conversation, history="earlier words")
        self.assertEqual(["ready", "text", "text", "done"], [event["type"] for event in events])
        self.assertIn("earlier words", self.adapter.turns[0].prompt)
        self.assertFalse(os.path.exists(self.adapter.homes[0]), "the run home stays")
        again = self.turn(conversation=conversation, resume=events[-1]["session"])
        self.assertTrue(again[0]["resumed"])
        self.assertEqual(("native", {"t": b"transcript"}), self.adapter.turns[1].resume)
        self.assertEqual("hello", self.adapter.turns[1].prompt)
        self.assertEqual(200, self.client.delete(f"/sessions/{conversation}", headers=SECRET).status_code)
        self.refused(409, "session_missing", conversation=conversation, resume=again[-1]["session"])

    def test_refusals_before_any_event(self):
        self.refused(409, "session_missing", resume=str(uuid.uuid4()))
        self.refused(400, "invalid_request", resume=str(uuid.uuid4()), history="x")
        self.refused(400, "unsupported_file", attachments=[
            {"kind": "image", "name": "a", "media_type": "image/png", "data": "eA=="}])
        self.adapter.usable = False
        self.refused(409, "credential_expiring")
        self.assertEqual([], self.adapter.turns)
        self.assertEqual(0, chat_app.running)

    def test_a_bad_body_is_400_and_is_not_echoed(self):
        for fields in ({"engine": "other"}, {"model": "--dangerous"}, {"conversation": "../x"}, {"extra": 1}):
            with self.subTest(fields=fields):
                response = self.client.post("/turn", json=body(**fields), headers=SECRET)
                self.assertEqual(400, response.status_code)
                self.assertNotIn("credential", response.text)

    def test_busy(self):
        with mock.patch.object(chat_app, "MAX_TURNS", 0):
            self.refused(429, "chat_runner_busy")

    def test_an_error_ends_the_stream(self):
        self.adapter.error = TurnError("usage_limit", "the account is at its usage limit")
        events = self.turn()
        self.assertEqual(["ready", "error"], [event["type"] for event in events])
        self.assertEqual("usage_limit", events[-1]["code"])

    def test_an_unexpected_failure_says_nothing_about_itself(self):
        self.adapter.error = RuntimeError("raw credential output")
        events = self.turn()
        self.assertEqual("provider_error", events[-1]["code"])
        self.assertNotIn("raw credential", json.dumps(events))

    def test_timeout_and_pings(self):
        self.adapter.hang = True
        with mock.patch.object(chat_turn, "PING_SECONDS", 0.2):
            events = self.turn(timeout_seconds=1)
        self.assertIn("ping", [event["type"] for event in events])
        self.assertEqual("timeout", events[-1]["code"])
        self.assertTrue(self.adapter.stopped)

    def test_a_closed_connection_stops_the_turn(self):
        self.adapter.hang = True

        async def run():
            released, sent = [], []
            prepared = chat_turn.PreparedTurn(chat_turn.TurnRequest(**body()))
            response = chat_app.TurnResponse(prepared, lambda: released.append(True))
            first_text = asyncio.Event()

            async def send(message):
                sent.append(message)
                if b'"text"' in message.get("body", b""):
                    first_text.set()

            async def receive():
                await first_text.wait()
                return {"type": "http.disconnect"}

            await asyncio.wait_for(response({"type": "http"}, receive, send), 10)
            return released

        self.assertEqual([True], asyncio.run(run()))
        self.assertTrue(self.adapter.stopped)
        self.assertFalse(os.path.exists(self.adapter.homes[0]))
        self.assertEqual([], os.listdir(os.environ["CHAT_SESSIONS_DIR"]), "a stopped session is not kept")

    def test_fetch_maps_refusal_and_failure(self):
        for error, status, detail in ((chat_fetch.UrlRefused("x"), 422, "url_refused"),
                                      (chat_fetch.FetchFailed("x"), 502, "fetch_failed")):
            with mock.patch.object(chat_fetch, "fetch_page", side_effect=error):
                response = self.client.post("/fetch", json={"url": "https://x.example"}, headers=SECRET)
            self.assertEqual((status, detail), (response.status_code, response.json()["detail"]))


if __name__ == "__main__":
    unittest.main()
