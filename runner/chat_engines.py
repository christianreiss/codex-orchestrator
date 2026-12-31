"""What a chat turn hands an engine adapter, and which adapter answers which engine.

An adapter has four parts: `capabilities`, `check` (refuse a credential before
any event), `prepare` (the private home) and `run` (the native stream as
`chat_events`, returning what a later turn needs to resume). One with `start`
can have its process started before the prompt is known (`chat_warm`).
"""

from dataclasses import dataclass, field
from typing import Optional

import engine_env
from chat_events import Events
from chat_mcp import McpProxy
from chat_process import CliProcess

#: A credential must outlast the turn's start by this much.
MINIMUM_CREDENTIAL_SECONDS = 300
ENGINES = ("codex", "claude", "grok", "kimi")


@dataclass
class Image:
    name: str
    media_type: str
    data: bytes


@dataclass
class Document:
    name: str
    media_type: str
    data: bytes


@dataclass
class Turn:
    model: str
    effort: Optional[str]
    system: str
    prompt: str
    images: list[Image]
    documents: list[Document]  # only for an engine that reads them itself
    web_search: bool
    tools: list[str]
    mcp: Optional[McpProxy]
    events: Events
    home: str
    env: dict
    work: str
    #: (native session id, {name: bytes}) as `run` returned them earlier
    resume: Optional[tuple[str, dict]] = None
    #: a process that `start` made for this turn earlier
    cli: Optional[CliProcess] = None


@dataclass
class Outcome:
    finish_reason: str = "stop"
    native_id: Optional[str] = None
    files: dict = field(default_factory=dict)


def home_parent() -> str:
    return engine_env.RUNNER_HOME_PARENT


def prepare(adapter, payload) -> tuple[dict, str]:
    """The private home of a turn, and the address its CLI calls when that is not the provider."""
    env, home = adapter.prepare(payload.auth_json)
    if payload.provider_url:
        env.update(adapter.provider_env(payload.provider_url))
    return env, home


def adapters() -> dict:
    import chat_claude
    import chat_codex
    import chat_grok
    import chat_kimi

    return {"codex": chat_codex, "claude": chat_claude, "grok": chat_grok, "kimi": chat_kimi}
