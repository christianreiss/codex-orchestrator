"""The events of one turn (docs/chat.md, "Runner protocol") and how a failure is named."""

import asyncio
import time
from datetime import datetime, timezone
from typing import Optional

from chat_process import MAX_ANSWER_BYTES, TurnError
from engine_env import is_definitive_auth_rejection, is_usage_limit_message

MESSAGES = {
    "usage_limit": "the account is at its usage limit",
    "auth_rejected": "the provider rejected the credential",
    "model_unavailable": "the model is not available to this account",
    "invalid_input": "the provider refused the input",
    "session_missing": "the saved session could not be loaded",
    "timeout": "the turn ran out of time",
    "output_limit": "the answer is longer than a turn may be",
    "provider_error": "the engine could not finish the turn",
}

_MODEL_PHRASES = (
    "model_not_found", "model not found", "unknown model", "invalid model", "unsupported model",
    "model is not supported", "issue with the selected model", "does not have access to the model",
    "model does not exist", "not_found_error: model", "no such model",
)
_INPUT_PHRASES = ("prompt is too long", "context_length_exceeded", "context window", "request_too_large",
                  "image was too large", "could not process image")


def failure(code: str) -> TurnError:
    return TurnError(code, MESSAGES[code])


def classify(text: str, status: Optional[int] = None) -> TurnError:
    """Name a failure from a status and the CLI's own wording. Neither is passed on."""
    low = " ".join((text or "").lower().split())
    if status == 429 or is_usage_limit_message(low) or "usage_limit" in low or "rate_limit_reached" in low:
        return failure("usage_limit")
    if any(phrase in low for phrase in _MODEL_PHRASES) or ("model" in low and "does not exist" in low):
        return failure("model_unavailable")
    if status == 401 or is_definitive_auth_rejection(low) or "re-login required" in low:
        return failure("auth_rejected")
    if status == 413 or any(phrase in low for phrase in _INPUT_PHRASES):
        return failure("invalid_input")
    return failure("provider_error")


def count(value: object) -> Optional[int]:
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


class Events:
    def __init__(self):
        self.queue: asyncio.Queue = asyncio.Queue()
        self.started = False
        self.wrote_text = False
        self._size = 0
        self._block: Optional[object] = None
        self._limits: dict = {}

    def emit(self, kind: str, **fields) -> None:
        self.queue.put_nowait({"type": kind, **fields})

    def ready(self, resumed: bool) -> None:
        if not self.started:
            self.started = True
            self.emit("ready", resumed=resumed)

    def _bounded(self, text: str) -> None:
        self._size += len(text.encode("utf-8", "replace"))
        if self._size > MAX_ANSWER_BYTES:
            raise failure("output_limit")

    def text(self, text: object, block: object = None) -> None:
        """A piece of the answer. A new `block` (message or content block) starts a paragraph."""
        if not isinstance(text, str) or not text:
            return
        if block is not None:
            if self._block is not None and block != self._block:
                text = "\n\n" + text
            self._block = block
        self._bounded(text)
        self.wrote_text = True
        self.emit("text", text=text)

    def thinking(self, text: object) -> None:
        if isinstance(text, str) and text:
            self._bounded(text)
            self.emit("thinking", text=text)

    def search(self, id: str, query: str, results: list) -> None:
        self.emit("search", id=id, query=query, results=[
            {"url": hit["url"], "title": str(hit.get("title") or hit["url"])[:300]}
            for hit in results if isinstance(hit, dict) and isinstance(hit.get("url"), str)
            and hit["url"].startswith(("http://", "https://"))][:20])

    def usage(self, input=None, output=None, cache_read=None, cache_write=None) -> None:
        """`input` leaves out what was read from or written to the prompt cache."""
        self.emit("usage", input_tokens=count(input), output_tokens=count(output),
                  cache_read_tokens=count(cache_read), cache_write_tokens=count(cache_write))

    def limit(self, window: str, used_percent: object, resets_at: object) -> None:
        """`resets_at` in Unix seconds, or already a timestamp."""
        if not isinstance(used_percent, (int, float)) or isinstance(used_percent, bool):
            return
        if isinstance(resets_at, (int, float)) and not isinstance(resets_at, bool):
            resets_at = datetime.fromtimestamp(resets_at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        elif not isinstance(resets_at, str):
            resets_at = None
        value = (round(float(used_percent), 1), resets_at)
        if self._limits.get(window) != value:
            self._limits[window] = value
            self.emit("limit", window=window, used_percent=value[0], resets_at=value[1])


def expired(epoch_seconds: Optional[float], minimum: float) -> bool:
    return epoch_seconds is not None and epoch_seconds - time.time() < minimum
