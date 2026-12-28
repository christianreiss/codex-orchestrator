"""Listens to one microphone: when somebody speaks, what they say, and when they are done."""

import asyncio
import re
from collections import deque
from typing import Awaitable, Callable

import numpy as np

from speech import FRAME, HEAR_RATE

STEP = FRAME / HEAR_RATE
#: So much silence, and it starts to understand; if the speaker goes on, that was for nothing.
GUESS_AFTER = 0.2
#: So much silence, and the speaker is done. Longer after a word that asks for more.
SETTLE, UNFINISHED = 0.45, 1.4
#: From here on a breath cuts the speech. The part is understood while the speaker goes on, so little is left at the end.
LONG, BREATH = 6.0, 0.12
MAX_SECONDS = 28.0
_MORE = re.compile(
    r"\b(?:und|oder|aber|weil|dass|denn|also|wenn|ob|äh|ähm|hm|der|die|das|ein|eine|einen|mit|für|von|zu|im|in|am|an|"
    r"and|or|but|because|that|so|if|uh|um|the|a|an|with|for|of|to|in|at)[\s,.…]*$", re.IGNORECASE)


def _joined(parts: list[str]) -> str:
    """A breath in the middle of a sentence is no full stop."""
    return re.sub(r"\.(?=\n[^\W\d_A-ZÄÖÜ])", "", "\n".join(filter(None, parts))).replace("\n", " ")


class Ear:
    def __init__(self, speech, tell: Callable[[dict], Awaitable[None]], patience: float = 0.0):
        self.speech, self.tell, self.patience = speech, tell, patience
        #: Our own voice is on the speaker: only clear speech counts, not its echo.
        self.playing = False
        self._memory: tuple = ()
        self._rest = np.zeros(0, np.float32)
        self._before: deque = deque(maxlen=16)
        self._clear()

    def _clear(self) -> None:
        self._speaking, self._voiced, self._quiet = False, 0, 0.0
        self._sound: list[np.ndarray] = []
        self._parts: list[asyncio.Task] = []
        self._guess: asyncio.Task | None = None
        self._told = False

    def _understand(self) -> asyncio.Task:
        task = asyncio.create_task(self.speech.hear(np.concatenate(self._sound)))
        task.add_done_callback(lambda done: done.cancelled() or done.exception())
        return task

    async def feed(self, data: bytes) -> None:
        samples = np.concatenate([self._rest, np.frombuffer(data[: len(data) & ~1], "<i2").astype(np.float32) / 32768])
        for at in range(0, samples.size - FRAME + 1, FRAME):
            await self._frame(samples[at : at + FRAME])
        self._rest = samples[samples.size - samples.size % FRAME :]

    async def _frame(self, frame: np.ndarray) -> None:
        likely, self._memory = self.speech.probability(frame, self._memory)
        if not self._speaking:
            self._before.append(frame)
            threshold, need = (0.75, 8) if self.playing else (0.5, 3)
            self._voiced = self._voiced + 1 if likely >= threshold else max(0, self._voiced - 1)
            if self._voiced < need:
                return
            self._speaking, self._sound = True, list(self._before)
            self._before.clear()
            return await self.tell({"type": "speech"})
        self._sound.append(frame)
        if likely >= 0.35:
            if self._guess and self._guess not in self._parts:
                self._guess.cancel()
            self._quiet, self._guess, self._told = 0.0, None, False
            if len(self._sound) * STEP < MAX_SECONDS:
                return
        else:
            self._quiet += STEP
        await self._pause()

    async def _pause(self) -> None:
        """Called for every quiet frame, and when somebody speaks without a pause."""
        seconds = len(self._sound) * STEP
        if self._guess is None and (self._quiet >= (BREATH if seconds >= LONG else GUESS_AFTER) or seconds >= MAX_SECONDS):
            self._guess = self._understand()
            if seconds >= LONG:
                self._parts.append(self._guess)
                self._sound = []
        if self._guess is None or not all(part.done() for part in self._heard()):
            return
        text = _joined([part.result() for part in self._heard()])
        if not self._told:
            self._told = True
            await self.tell({"type": "heard", "text": text, "final": False})
        if self._quiet >= max(self.patience, UNFINISHED if _MORE.search(text) else SETTLE):
            await self._done(text)

    def _heard(self) -> list[asyncio.Task]:
        return [*self._parts, *([self._guess] if self._guess not in (None, *self._parts) else [])]

    async def _done(self, text: str) -> None:
        self._clear()
        await self.tell({"type": "heard", "text": text, "final": True} if text else {"type": "nothing"})

    async def finish(self) -> None:
        """The microphone goes off: what was said until now is all."""
        if self._speaking:
            if self._guess is None and self._sound:
                self._guess = self._understand()
            await self._done(_joined(await asyncio.gather(*self._heard())))
