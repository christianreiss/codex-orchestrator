"""Watch a `claude --print --output-format stream-json` run for stop texts.

A gateway tool turn ends when the model has written its calls; anything it
writes after a call can only be a result it made up. The model sometimes keeps
going for minutes (10,240 output tokens in 92 s, and runs cut off by the
300 s request limit, Hermes 2026-12-06), so the runner stops the CLI as soon
as the answer contains one of the gateway's stop texts (the opening of a tool
result tag) instead of waiting for the whole invented transcript.
"""

import json
from typing import Optional


class StopWatch:
    """Feed it stdout chunks; `feed` turns True once the answer holds a stop text."""

    def __init__(self, stop_texts: list[str]):
        self.stops = [text for text in stop_texts if text]
        self.longest = max((len(text) for text in self.stops), default=0)
        self.pending = b""
        self.text = ""
        self.blocks = 0
        self.cut: Optional[int] = None

    def feed(self, chunk: bytes) -> bool:
        if self.cut is not None or not self.stops:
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
        hits = [at for at in (self.text.find(stop, start) for stop in self.stops) if at != -1]
        if hits:
            self.cut = min(hits)
            return True
        return False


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
