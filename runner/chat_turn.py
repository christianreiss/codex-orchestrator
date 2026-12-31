"""One turn: the request, its private home, the event stream and what is kept of it."""

import asyncio
import json
import logging
import os
import re
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

import chat_attachments
import chat_engines
import chat_sessions
import chat_warm
from chat_events import MESSAGES, Events
from chat_mcp import McpProxy
from chat_process import TurnError

log = logging.getLogger("chat")
PING_SECONDS = 10.0
_UUID = rf"^{chat_sessions.UUID_RE.pattern}$"
#: No leading dash: model and effort end up on a command line.
_TOKEN = r"^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,127}$"
_HISTORY = "Earlier turns of this conversation:\n<history>\n{history}\n</history>\n\n{files}The new message:\n{prompt}"


class Attachment(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["image", "document"]
    name: str = Field(max_length=500)
    media_type: str = Field(max_length=200)
    data: str


class Mcp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(pattern=r"^https?://", max_length=2000)
    token: str = Field(min_length=1, max_length=4096, pattern=r"^[\x21-\x7e]+$")
    tools: list[str] = Field(max_length=64)


class TurnRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    protocol: Literal[1]
    engine: Literal["codex", "claude", "grok", "kimi"]
    model: str = Field(pattern=_TOKEN)
    effort: Optional[str] = Field(default=None, pattern=_TOKEN)
    auth_json: dict
    #: What the CLI calls instead of the provider, with the key in `auth_json`: the API credit.
    provider_url: Optional[str] = Field(default=None, pattern=r"^https?://", max_length=2000)
    system: str = Field(max_length=2_000_000)
    conversation: str = Field(pattern=_UUID)
    resume: Optional[str] = Field(default=None, pattern=_UUID)
    history: str = Field(default="", max_length=4_000_000)
    history_attachments: list[Attachment] = Field(default_factory=list)
    prompt: str = Field(max_length=2_000_000)
    attachments: list[Attachment] = Field(default_factory=list)
    web_search: bool = False
    mcp: Optional[Mcp] = None
    timeout_seconds: int = Field(default=600, ge=1, le=3600)
    #: The next turn follows soon: start its process now, if the engine can.
    keep_warm: bool = False


class Refused(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status, self.code = status, code


class PreparedTurn:
    """Everything that can still refuse the request has happened; `run` only streams."""

    def __init__(self, payload: TurnRequest):
        self.payload = payload
        adapters = chat_engines.adapters()
        self.adapter = adapters[payload.engine]
        if payload.resume and (payload.history or payload.history_attachments):
            raise Refused(400, "invalid_request")
        if payload.provider_url and not self.adapter.capabilities.get("provider_url"):
            raise Refused(400, "invalid_request")
        if payload.mcp and not all(re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name) for name in payload.mcp.tools):
            raise Refused(400, "invalid_request")
        try:
            self.images, self.documents = chat_attachments.decode(
                [*payload.history_attachments, *payload.attachments])
        except chat_attachments.AttachmentError as exc:
            raise Refused(400, str(exc)) from None
        self.saved = None
        if payload.resume:
            self.saved = chat_sessions.load(payload.conversation, payload.engine, payload.resume)
            if self.saved is None:
                raise Refused(409, "session_missing")
        if not self.adapter.check(payload.auth_json):
            raise Refused(409, "credential_expiring")

    def _prompt(self) -> str:
        payload = self.payload
        prompt = payload.prompt
        if payload.history or payload.history_attachments:
            names = ", ".join(item.name for item in payload.history_attachments)
            prompt = _HISTORY.format(history=payload.history, prompt=prompt,
                                     files=f"Attached files from earlier turns: {names}\n\n" if names else "")
        return prompt

    async def _execute(self, events: Events) -> None:
        payload = self.payload
        home = proxy = cli = None
        try:
            if waiting := chat_warm.take(payload):
                env, home, work, proxy, cli = waiting.env, waiting.home, waiting.work, waiting.proxy, waiting.cli
            else:
                env, home = chat_engines.prepare(self.adapter, payload)
                work = os.path.join(home, "work")
                os.makedirs(work, mode=0o700)
            prompt, documents = self._prompt(), self.documents
            if documents and self.adapter.capabilities["documents"] == "text":
                try:
                    prompt = f"{await asyncio.to_thread(chat_attachments.as_text, documents)}\n\n{prompt}"
                except chat_attachments.AttachmentError:
                    raise TurnError("invalid_input", "a document could not be read") from None
                documents = []
            if payload.mcp and payload.mcp.tools:
                loop = asyncio.get_running_loop()
                proxy = proxy or McpProxy(payload.mcp.url, payload.mcp.tools)
                proxy.serve(
                    payload.mcp.token,
                    lambda call, name, arguments: loop.call_soon_threadsafe(
                        lambda: events.emit("tool_start", id=call, name=name, input=arguments)),
                    lambda call, ok: loop.call_soon_threadsafe(lambda: events.emit("tool_end", id=call, ok=ok)))
            turn = chat_engines.Turn(
                model=payload.model, effort=payload.effort if self.adapter.capabilities["efforts"] else None,
                system=payload.system, prompt=prompt, images=self.images, documents=documents,
                web_search=payload.web_search, tools=payload.mcp.tools if proxy else [], mcp=proxy,
                events=events, home=home, env=env, work=work, resume=self.saved, cli=cli)
            try:
                outcome = await asyncio.wait_for(self.adapter.run(turn), payload.timeout_seconds)
            except asyncio.TimeoutError:
                raise TurnError("timeout", MESSAGES["timeout"]) from None
            session = None
            if outcome.files and outcome.native_id:
                try:
                    session = chat_sessions.save(payload.conversation, payload.engine, outcome.native_id,
                                                 outcome.files)
                except OSError:
                    log.warning("could not save a %s session", payload.engine)
            events.emit("done", session=session, finish_reason=outcome.finish_reason)
            if payload.keep_warm and session and hasattr(self.adapter, "start"):
                await chat_warm.keep(payload, self.adapter, session, (outcome.native_id, outcome.files),
                                     proxy.known if proxy else {})
        except TurnError as exc:
            events.emit("error", code=exc.code, message=exc.message)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - the stream must end with an event
            # The type only: a message can quote the CLI, the prompt or a path.
            log.error("%s turn failed: %s", payload.engine, type(exc).__name__)
            events.emit("error", code="provider_error", message=MESSAGES["provider_error"])
        finally:
            if cli:
                await cli.stop()
            await chat_warm.clear(home, proxy)

    async def lines(self):
        """The NDJSON lines. Closing the generator stops the turn."""
        events = Events()
        task = asyncio.ensure_future(self._execute(events))
        finished = False
        try:
            while not finished:
                try:
                    event = await asyncio.wait_for(events.queue.get(), PING_SECONDS)
                except asyncio.TimeoutError:
                    event = {"type": "ping"}
                finished = event["type"] in ("done", "error")
                yield json.dumps(event, ensure_ascii=True, default=str) + "\n"
        finally:
            if not finished:
                task.cancel()
            # A second cancellation must not cut the kill sequence short.
            await asyncio.shield(asyncio.gather(task, return_exceptions=True))
