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
#: A pause cuts a long speech here, so that each part is understood once.
LONG = 12.0
MAX_SECONDS = 28.0
_MORE = re.compile(
    r"\b(?:und|oder|aber|weil|dass|denn|also|wenn|ob|äh|ähm|hm|der|die|das|ein|eine|einen|mit|für|von|zu|im|in|am|an|"
    r"and|or|but|because|that|so|if|uh|um|the|a|an|with|for|of|to|in|at)[\s,.…]*$", re.IGNORECASE)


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
        self._parts: list[str] = []
        self._drop_guess()

    def _drop_guess(self) -> None:
        self._guess, self._text = None, None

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
            self._quiet = 0.0
            self._drop_guess()
            if len(self._sound) * STEP < MAX_SECONDS:
                return
        else:
            self._quiet += STEP
        await self._pause()

    async def _pause(self) -> None:
        """Called for every quiet frame, and when somebody speaks without a pause."""
        long, full = len(self._sound) * STEP >= LONG, len(self._sound) * STEP >= MAX_SECONDS
        if self._guess is None and (self._quiet >= GUESS_AFTER or full):
            guess = self._guess = asyncio.create_task(self.speech.hear(np.concatenate(self._sound)))
            guess.add_done_callback(lambda task: task.cancelled() or task.exception())
        if self._guess is None:
            return
        if full:
            await self._guess
        if not self._guess.done():
            return
        if self._text is None:
            self._text = self._guess.result()
            await self.tell({"type": "heard", "text": self._all(), "final": False})
        if self._quiet >= self._wait():
            text = self._all()
            self._clear()
            await self.tell({"type": "heard", "text": text, "final": True} if text else {"type": "nothing"})
        elif long:
            # Understood once and for all; what follows is a new piece of the same speech.
            self._parts.append(self._text)
            self._sound, self._text = [], ""
            self._guess = asyncio.get_running_loop().create_future()
            self._guess.set_result("")

    async def finish(self) -> None:
        """The microphone goes off: what was said until now is all."""
        if self._speaking:
            if self._guess is None:
                self._guess = asyncio.create_task(self.speech.hear(np.concatenate(self._sound)))
            self._text = await self._guess
            text = self._all()
            self._clear()
            await self.tell({"type": "heard", "text": text, "final": True} if text else {"type": "nothing"})

    def _all(self) -> str:
        return " ".join(filter(None, [*self._parts, self._text]))

    def _wait(self) -> float:
        return max(self.patience, UNFINISHED if _MORE.search(self._all()) else SETTLE)
