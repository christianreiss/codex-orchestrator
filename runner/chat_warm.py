"""The process that already waits for the next turn of a spoken conversation (docs/chat.md, "Speaking").

Starting a CLI takes a third of a second, and in a conversation that is silence.
After a turn with `keep_warm` the next process starts at once in a home of its
own and waits for its prompt. It serves only a turn that would have started it
the same way, and it goes after a minute.
"""

import asyncio
import hashlib
import json
import logging
import os
import shutil
from dataclasses import dataclass
from typing import Optional

import chat_engines
from chat_mcp import McpProxy
from chat_process import CliProcess

log = logging.getLogger("chat")
SECONDS = 60.0
MOST = 2


@dataclass
class Waiting:
    key: str
    home: str
    env: dict
    work: str
    proxy: Optional[McpProxy]
    cli: CliProcess
    expiry: Optional[asyncio.TimerHandle] = None

    async def stop(self) -> None:
        if self.expiry:
            self.expiry.cancel()
        try:
            await self.cli.stop()
        finally:
            await clear(self.home, self.proxy)


_waiting: dict[str, Waiting] = {}
_stopping: set = set()


async def clear(home: Optional[str], proxy: Optional[McpProxy]) -> None:
    if proxy:
        await asyncio.to_thread(proxy.close)
    if home:
        shutil.rmtree(home, ignore_errors=True)


def _key(payload, session: Optional[str]) -> str:
    """Everything a process is started with."""
    return hashlib.sha256(json.dumps([
        payload.engine, payload.model, payload.effort, payload.auth_json, payload.provider_url, payload.system,
        payload.web_search,
        payload.mcp and [payload.mcp.url, payload.mcp.tools], session], sort_keys=True).encode()).hexdigest()


def drop(conversation: str) -> None:
    waiting = _waiting.pop(conversation, None)
    if waiting:
        task = asyncio.ensure_future(waiting.stop())
        _stopping.add(task)
        task.add_done_callback(_stopping.discard)


async def close() -> None:
    for conversation in list(_waiting):
        drop(conversation)
    await asyncio.gather(*_stopping, return_exceptions=True)


def take(payload) -> Optional[Waiting]:
    """The process that waits for exactly this turn; one that waits for another ends."""
    waiting = _waiting.get(payload.conversation)
    if not waiting:
        return None
    if waiting.key != _key(payload, payload.resume) or waiting.cli.proc.returncode is not None:
        drop(payload.conversation)
        return None
    waiting.expiry.cancel()
    return _waiting.pop(payload.conversation)


async def keep(payload, adapter, session: str, saved: tuple[str, dict], known: dict) -> None:
    """Starts the process for the turn after `payload`. `known` is what the tool server said about itself."""
    home = proxy = None
    try:
        env, home = chat_engines.prepare(adapter, payload)
        work = os.path.join(home, "work")
        os.makedirs(work, mode=0o700)
        if payload.mcp and payload.mcp.tools:
            proxy = McpProxy(payload.mcp.url, payload.mcp.tools, known)
        cli = await adapter.start(chat_engines.Turn(
            model=payload.model, effort=payload.effort, system=payload.system, prompt="", images=[], documents=[],
            web_search=payload.web_search, tools=payload.mcp.tools if proxy else [], mcp=proxy, events=None,
            home=home, env=env, work=work, resume=saved))
    except Exception as exc:  # noqa: BLE001 - the answer is complete; the next turn starts its own process
        log.warning("could not keep a %s process waiting: %s", payload.engine, type(exc).__name__)
        await clear(home, proxy)
        return
    drop(payload.conversation)
    while len(_waiting) >= MOST:
        drop(next(iter(_waiting)))
    waiting = _waiting[payload.conversation] = Waiting(_key(payload, session), home, env, work, proxy, cli)
    waiting.expiry = asyncio.get_running_loop().call_later(SECONDS, drop, payload.conversation)
