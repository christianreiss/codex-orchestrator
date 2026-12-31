"""`chat_warm`: which turn gets the waiting process, and what is left of one nobody took.

A small script stands in for Claude Code; it counts its starts and answers with its own number.
"""

import asyncio
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
import uuid
from unittest import mock

import chat_claude
import chat_engines
import chat_turn
import chat_warm
import claude

CLI = f"""#!{sys.executable}
import json, os, re, sys
starts = os.environ["STARTS"]
with open(starts, "a") as handle:
    handle.write("x")
number = os.path.getsize(starts)
session = sys.argv[sys.argv.index("--resume" if "--resume" in sys.argv else "--session-id") + 1]
sys.stdin.readline()
say = lambda **item: print(json.dumps(item), flush=True)
say(type="system", subtype="init", session_id=session)
say(type="stream_event", event={{"type": "message_start", "message": {{"id": "m"}}}})
say(type="stream_event", event={{"type": "content_block_delta", "index": 0, "delta": {{"type": "text_delta", "text": str(number)}}}})
project = os.path.join(os.environ["RUN_HOME"], ".claude", "projects", re.sub(r"[^a-zA-Z0-9]", "-", os.path.realpath(".")))
os.makedirs(project, exist_ok=True)
open(os.path.join(project, session + ".jsonl"), "w").write("{{}}")
say(type="result", subtype="success", session_id=session, usage={{}})
"""


class Adapter:
    capabilities = chat_claude.capabilities
    start, run = staticmethod(chat_claude.start), staticmethod(chat_claude.run)
    provider_env = staticmethod(chat_claude.provider_env)

    def __init__(self, root):
        self.root, self.homes = root, []

    def check(self, auth):
        return True

    def prepare(self, auth):
        self.homes.append(tempfile.mkdtemp(dir=self.root))
        return {**os.environ, "RUN_HOME": self.homes[-1], "STARTS": os.path.join(self.root, "starts")}, self.homes[-1]


class WarmTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root, True)
        cli = os.path.join(root, "claude")
        with open(cli, "w", encoding="utf-8") as handle:
            handle.write(CLI)
        os.chmod(cli, stat.S_IRWXU)
        self.adapter = Adapter(root)
        self.conversation, self.session = str(uuid.uuid4()), None
        for patch in (mock.patch.dict(os.environ, {"CHAT_SESSIONS_DIR": os.path.join(root, "sessions")}),
                      mock.patch.object(claude, "CLI_PATH", cli),
                      mock.patch.object(chat_engines, "adapters", lambda: {"claude": self.adapter})):
            patch.start()
            self.addCleanup(patch.stop)

    async def asyncTearDown(self):
        await chat_warm.close()
        self.assertEqual([], self.left(), "a private home stays")

    def left(self):
        return [home for home in self.adapter.homes if os.path.exists(home)]

    async def turn(self, **fields):
        """Which start answered."""
        payload = chat_turn.TurnRequest(**{
            "protocol": 1, "engine": "claude", "model": "m", "auth_json": {"token": "a"}, "system": "s",
            "conversation": self.conversation, "resume": self.session, "prompt": "hello", "keep_warm": True, **fields})
        events = [json.loads(line) async for line in chat_turn.PreparedTurn(payload).lines()]
        self.assertEqual("done", events[-1]["type"], events)
        self.session = events[-1]["session"]
        return int("".join(event["text"] for event in events if event["type"] == "text"))

    def starts(self):
        return os.path.getsize(os.path.join(self.adapter.root, "starts"))

    async def settled(self, homes):
        for _ in range(100):
            if len(self.left()) == homes:
                return
            await asyncio.sleep(0.05)
        self.fail(f"{len(self.left())} homes instead of {homes}")

    async def test_the_next_turn_takes_the_waiting_process(self):
        self.assertEqual(1, await self.turn())
        await self.settled(1)
        home = self.left()[0]
        self.assertEqual(2, await self.turn(keep_warm=False))
        self.assertEqual(home, self.adapter.homes[1])
        self.assertEqual((2, 2), (self.starts(), len(self.adapter.homes)))
        self.assertEqual([], self.left())

    async def test_without_the_wish_nothing_waits(self):
        await self.turn(keep_warm=False)
        self.assertEqual({}, chat_warm._waiting)

    async def test_another_turn_starts_its_own(self):
        for change in ({"auth_json": {"token": "b"}}, {"system": "other"}, {"model": "n"}, {"effort": "low"},
                       {"web_search": True}, {"provider_url": "http://api:8080/x"},
                       {"resume": None, "history": "words"}):
            with self.subTest(change=change):
                await self.turn()
                homes = len(self.adapter.homes)
                await self.turn(keep_warm=False, **change)
                self.assertEqual(homes + 1, len(self.adapter.homes))
                self.assertEqual({}, chat_warm._waiting)
                await self.settled(0)

    async def test_it_goes_after_its_time_and_when_too_many_wait(self):
        with mock.patch.object(chat_warm, "SECONDS", 0.2):
            await self.turn()
            await self.settled(0)
        conversations = [str(uuid.uuid4()) for _ in range(chat_warm.MOST + 1)]
        for conversation in conversations:
            await self.turn(conversation=conversation, resume=None)
        self.assertEqual(conversations[1:], list(chat_warm._waiting))
        await self.settled(chat_warm.MOST)


if __name__ == "__main__":
    unittest.main()
