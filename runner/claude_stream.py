"""Watch a `claude --print --output-format stream-json` run for stop texts.

A gateway tool turn ends when the model has written its calls; anything it
writes after a call can only be a result it made up. The model sometimes keeps
going for minutes (10,240 output tokens in 92 s, and runs cut off by the
300 s request limit, Hermes 2026-12-06), so the runner stops the CLI as soon
as the answer contains one of the gateway's stop texts (the opening of a tool
result tag) instead of waiting for the whole invented transcript.

The model also runs on without writing results: one call after another, as if
each had been answered (a replay wrote ~190 calls in 88 s, and a run cut off at
300 s had 81,585 characters of answer). So with `call_tags` (pairs of a call's
opening and closing tag) the answer also ends after the last call of a batch:
once a call has closed, only whitespace and the opening of another call may
follow it; anything else (prose, a thinking block, another content block)
stops the run, and the answer ends with that last closing tag.

Every observed runaway of that kind was in Claude's own `<invoke name=…>`
format, not the gateway's call tag: there the model acts as in its own
harness, where each call is answered before the next, and never stops. An
`end_texts` entry (a native call's closing tag) ends the answer right after
it: a native answer carries one call.

None of these markers counts inside an open `quoted_tags` call (the gateway's
own call tag, whose content is the call's JSON arguments): a tool argument may
hold any text, and a file the model writes can contain `</invoke>` or a
`function_results` tag. Cutting there broke the call's JSON (Hermes
2026-12-08: a plugin that filters tool markup, three turns lost).
"""

import json
import time
from typing import Callable, Optional


class StopWatch:
    """Feed it stdout chunks; `feed` turns True once the answer holds a stop text."""

    def __init__(self, stop_texts: list[str], call_tags: Optional[list[tuple[str, str]]] = None,
                 end_texts: Optional[list[str]] = None, quoted_tags: Optional[list[tuple[str, str]]] = None):
        self.stops = [text for text in stop_texts if text]
        self.ends = [text for text in end_texts or [] if text]
        self.calls = [(opening, closing) for opening, closing in call_tags or [] if opening and closing]
        self.quoted = [(opening, closing) for opening, closing in quoted_tags or [] if opening and closing]
        self.longest = max((len(text) for text in self.stops + self.ends), default=0)
        self.pending = b""
        self.text = ""
        self.blocks = 0
        self.cut: Optional[int] = None

    def feed(self, chunk: bytes) -> bool:
        if self.cut is not None or not (self.stops or self.calls or self.ends):
            return self.cut is not None
        self.pending += chunk
        *lines, self.pending = self.pending.split(b"\n")
        return any(self._line(line) for line in lines)

    def answer(self) -> str:
        """The answer so far, up to the first stop text."""
        return self.text if self.cut is None else self.text[:self.cut]

    def _line(self, line: bytes) -> bool:
        try:
            item = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            return False
        if not isinstance(item, dict):
            return False
        if item.get("type") == "user":
            # A tool result inside the CLI: the answer starts again after it.
            self.text, self.blocks = "", 0
            return False
        event = item.get("event") if item.get("type") == "stream_event" else None
        if not isinstance(event, dict):
            return False
        if event.get("type") == "content_block_start":
            end = self._last_call_end()
            if end is not None:
                # A new block (more prose, thinking) after a finished call.
                self.cut = end
                return True
            block = event.get("content_block")
            if isinstance(block, dict) and block.get("type") == "text":
                if self.blocks:
                    self.text += "\n\n"
                self.blocks += 1
            return False
        delta = event.get("delta") if event.get("type") == "content_block_delta" else None
        if not isinstance(delta, dict) or delta.get("type") != "text_delta" or not isinstance(delta.get("text"), str):
            return False
        start = max(0, len(self.text) - self.longest)
        self.text += delta["text"]
        hits = [at for at in (self._find(stop, start) for stop in self.stops) if at != -1]
        if hits:
            self.cut = min(hits)
            return True
        ends = [at + len(text) for at, text in ((self._find(text, start), text) for text in self.ends) if at != -1]
        if ends:
            self.cut = min(ends)
            return True
        end = self._last_call_end()
        if end is not None:
            tail = self.text[end:].lstrip()
            if tail and not any(opening.startswith(tail) or tail.startswith(opening) for opening, _ in self.calls):
                self.cut = end
                return True
        return False

    def _quoted(self, at: int) -> bool:
        """Whether `at` lies inside an open quoted call (its arguments)."""
        for opening, closing in self.quoted:
            begin = self.text.rfind(opening, 0, at)
            if begin == -1:
                continue
            close = self.text.find(closing, begin + len(opening))
            if close == -1 or close > at:
                return True
        return False

    def _find(self, text: str, start: int) -> int:
        """The first occurrence of `text` from `start` outside a quoted call, or -1."""
        at = self.text.find(text, start)
        while at != -1 and self._quoted(at):
            at = self.text.find(text, at + 1)
        return at

    def _rfind(self, text: str) -> int:
        """The last occurrence of `text` outside a quoted call, or -1."""
        at = self.text.rfind(text)
        while at != -1 and self._quoted(at):
            at = self.text.rfind(text, 0, at)
        return at

    def _last_call_end(self) -> Optional[int]:
        """Where the last closed call ends, when no call is open after it."""
        ends = [at + len(closing) for at, closing in
                ((self._rfind(closing), closing) for _, closing in self.calls) if at != -1]
        if not ends:
            return None
        end = max(ends)
        tail = self.text[end:]
        if any(opening in tail for opening, _ in self.calls):
            return None
        return end


class TextStream:
    """Hands an answer on while the CLI writes it; `feed` turns True once it must not go on.

    The text it emits is the text `claude.answer_text` reads from the finished
    run: blocks joined by a blank line, blank ones left out, never thinking.
    Two things only the CLI's stream shows (both seen with 2.1.358):

    - When the provider's connection drops in the middle of an answer the CLI
      silently asks again and writes a new one. Text that is already out cannot
      be taken back, so the run ends as `broken`. Before any text a retry stays
      invisible.
    - At the output limit the CLI tells the model to go on (a `user` message)
      and gets the rest. The stream then holds the whole answer, the finished
      run only its last part (`resumed`).
    """

    def __init__(self, emit: Callable[[dict], None]):
        self.emit = emit
        self.text = ""
        self.broken = False
        self.resumed = False
        self.first_text_at: Optional[float] = None
        self._pending = b""
        self._started = False
        self._open = False  # a message whose end has not been seen
        self._wrote = False  # that message has text in the stream
        self._held = ""  # the blank beginning of a text block
        self._in_block = False
        self._joined = True  # the next block continues the text without a blank line

    def feed(self, chunk: bytes) -> bool:
        self._pending += chunk
        *lines, self._pending = self._pending.split(b"\n")
        for line in lines:
            if self.broken:
                break
            self._line(line)
        return self.broken

    def settle(self, answer: str) -> Optional[str]:
        """The answer of the finished run, with what the stream lacks emitted; None when they differ."""
        if answer.startswith(self.text):
            self._write(answer[len(self.text):])
            return answer
        return self.text if self.resumed else None

    def _write(self, text: str) -> None:
        if not text:
            return
        if self.first_text_at is None:
            self.first_text_at = time.perf_counter()
        self.text += text
        self.emit({"type": "text", "text": text})

    def _line(self, line: bytes) -> None:
        try:
            item = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            return
        if not isinstance(item, dict) or item.get("parent_tool_use_id"):
            return
        if item.get("type") == "user":
            self.resumed = self._joined = True
            return
        event = item.get("event") if item.get("type") == "stream_event" else None
        if not isinstance(event, dict):
            return
        kind = event.get("type")
        if kind == "message_start":
            if self._open and self._wrote:
                self.broken = True
                return
            self._open, self._wrote = True, False
            if not self._started:
                self._started = True
                usage = (event.get("message") or {}).get("usage") or {}
                self.emit({"type": "start", **{
                    key: usage.get(key) if type(usage.get(key)) is int else None
                    for key in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")}})
        elif kind == "message_delta":
            self._open = False
        elif kind == "content_block_start":
            self._held, self._in_block = "", False
        elif kind == "content_block_delta":
            delta = event.get("delta")
            if isinstance(delta, dict) and delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                self._delta(delta["text"])

    def _delta(self, text: str) -> None:
        if not self._in_block:
            self._held += text
            if not self._held.strip():
                return
            text = self._held if self._joined else "\n\n" + self._held
            self._held, self._in_block, self._joined = "", True, False
        self._wrote = True
        self._write(text)


def messages(stdout: str) -> Optional[list]:
    """The messages of stream-json stdout (one JSON object per line), partial events left out."""
    items = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            item = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            return None
        if isinstance(item, dict) and item.get("type") != "stream_event":
            items.append(item)
    return items
