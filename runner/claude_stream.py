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
from typing import Optional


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
