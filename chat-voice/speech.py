"""The models of chat-voice: Parakeet hears, Supertonic speaks, Silero tells speech from noise.

They are not part of the image. `Models.fetch` downloads the pinned files of
models.json once, on the user's click, and checks every byte.
"""

import asyncio
import ctypes
import gc
import hashlib
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor

import aiohttp
import numpy as np

ROOT = os.getenv("CHAT_VOICE_MODELS", "/models")
HEAR_RATE, SAY_RATE, FRAME = 16_000, 22_050, 512
#: More threads make both models slower, not faster.
THREADS = max(1, min(4, len(os.sched_getaffinity(0))))
VOICES = ("F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5")
WINDOW = 25 * HEAR_RATE

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "models.json"), encoding="utf-8") as _file:
    PINS = json.load(_file)


class Models:
    """The files on the disk."""

    def __init__(self, root: str = ROOT, pins: dict = PINS):
        self.root, self.files = root, [
            {"path": f"{name}/{file['path']}", "url": f"{group['base']}/{file['path']}", **{k: file[k] for k in ("size", "sha256")}}
            for name, group in pins.items() for file in group["files"]]
        self.total = sum(file["size"] for file in self.files)
        self.done, self.error, self.task = 0, "", None

    def path(self, name: str) -> str:
        return os.path.join(self.root, name)

    def _present(self, file: dict) -> bool:
        # Only a checked file gets its name, so its size is enough here.
        try:
            return os.path.getsize(self.path(file["path"])) == file["size"]
        except OSError:
            return False

    @property
    def complete(self) -> bool:
        return all(self._present(file) for file in self.files)

    def fetch(self) -> None:
        if self.task is None or self.task.done():
            self.error = ""
            self.task = asyncio.create_task(self._fetch())

    async def _fetch(self) -> None:
        self.done = sum(file["size"] for file in self.files if self._present(file))
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None, sock_connect=20, sock_read=60), trust_env=True) as web:
                for file in self.files:
                    if not self._present(file):
                        await self._one(web, file)
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError) as error:
            self.error = str(error) or type(error).__name__

    async def _one(self, web: aiohttp.ClientSession, file: dict) -> None:
        path, seen, digest = self.path(file["path"]), 0, hashlib.sha256()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        async with web.get(file["url"]) as answer:
            answer.raise_for_status()
            with open(f"{path}.part", "wb") as part:
                async for data in answer.content.iter_chunked(1 << 20):
                    seen += len(data)
                    if seen > file["size"]:
                        break
                    digest.update(data)
                    part.write(data)
                    self.done += len(data)
        if seen != file["size"] or digest.hexdigest() != file["sha256"]:
            self.done -= min(seen, file["size"])
            os.unlink(f"{path}.part")
            raise ValueError(f"{file['path']} is not the expected file")
        os.replace(f"{path}.part", path)


def _halve(samples: np.ndarray) -> np.ndarray:
    """Half the sample rate, with a low-pass before it."""
    taps = np.arange(-31, 32)
    window = np.sinc(taps * 0.45) * np.hamming(taps.size)
    return np.convolve(samples, window / window.sum(), "same")[::2]


#: What a number stands next to, spoken: the voice reads neither.
UNITS = {
    "de": {"%": " Prozent", "°C": " Grad", "°": " Grad", "€": " Euro", "$": " Dollar", "&": " und ", "km/h": " Kilometer pro Stunde"},
    "en": {"%": " percent", "°C": " degrees", "°F": " degrees", "°": " degrees", "€": " euros", "$": " dollars", "&": " and ", "km/h": " kilometres per hour"},
}
_CLOCK = re.compile(r"\b([01]?\d|2[0-4]):([0-5]\d)(?: Uhr)?\b")
_ORDINAL = re.compile(r"\b(\d{1,2})\.(?= ?(?:Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\b)")
_NUMBER = re.compile(r"(?<![\w.,])(-|−)?(\d{1,3}(?:[.,]\d{3})+|\d+)(?:([.,])(\d+))?(?![\w]|[.,]\d)")


def pronounce(text: str, lang: str) -> str:
    """Numbers as words: the voice misreads digits, above all in German."""
    from num2words import num2words

    german = lang == "de"

    def words(value, **how) -> str:
        try:
            return num2words(value, lang=lang, **how)
        except (NotImplementedError, OverflowError, KeyError, IndexError):
            return str(value)

    def number(match: re.Match) -> str:
        sign, whole, mark, decimals = match.groups()
        digits = re.sub(r"[.,]", "", whole)
        if len(digits) > 12 or (len(digits) > 1 and digits[0] == "0"):
            said = " ".join(words(int(digit)) for digit in digits)  # a phone number and the like
        elif german and len(digits) == 4 and digits == whole and "1100" <= digits <= "1999" and not decimals:
            said = words(int(digits), to="year")
        else:
            said = words(int(digits))
        if decimals:
            point = {"de": "Komma", "en": "point", "fr": "virgule", "es": "coma", "it": "virgola", "nl": "komma"}.get(lang, mark)
            said += f" {point} " + " ".join(words(int(digit)) for digit in decimals)
        return ("minus " if sign else "") + said

    for sign, spoken in UNITS.get(lang, {}).items():
        text = re.sub(rf"(?<=\d)\s?{re.escape(sign)}(?!\w)", spoken, text) if sign != "&" else text.replace(" & ", spoken)
    if german:
        text = _CLOCK.sub(lambda m: f"{'ein' if int(m[1]) == 1 else words(int(m[1]))} Uhr" + (f" {words(int(m[2]))}" if int(m[2]) else ""), text)
        text = _ORDINAL.sub(lambda m: words(int(m[1]), to="ordinal") + "n", text)
    return _NUMBER.sub(number, text)


class Speech:
    """The models in memory. One thread hears, one speaks."""

    def __init__(self, models: Models):
        self.models = models
        self.ears = ThreadPoolExecutor(1, "hear")
        self.mouth = ThreadPoolExecutor(1, "say")
        self._asr = self._tts = self._vad = None
        self._styles: dict = {}
        self._loading = asyncio.Lock()

    @property
    def loaded(self) -> bool:
        return self._tts is not None

    async def load(self) -> None:
        async with self._loading:
            if not self.loaded:
                await asyncio.get_running_loop().run_in_executor(self.mouth, self._load)

    def _load(self) -> None:
        import onnx_asr
        import onnxruntime
        from supertonic import TTS

        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads, options.inter_op_num_threads = THREADS, 1
        # Otherwise the threads keep spinning between two sentences.
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self._asr = onnx_asr.load_model("nemo-parakeet-tdt-0.6b-v3", self.models.path("parakeet"), quantization="int8",
                                        sess_options=options, providers=["CPUExecutionProvider"])
        small = onnxruntime.SessionOptions()
        small.intra_op_num_threads = small.inter_op_num_threads = 1
        self._vad = onnxruntime.InferenceSession(self.models.path("silero/onnx/model.onnx"), small, providers=["CPUExecutionProvider"])
        tts = TTS(model_dir=self.models.path("supertonic"), auto_download=False, intra_op_num_threads=THREADS, inter_op_num_threads=1)
        self._styles = {name: tts.get_voice_style(name) for name in VOICES}
        self._asr.recognize(np.zeros(HEAR_RATE, np.float32), sample_rate=HEAR_RATE)
        tts.synthesize("Hallo.", self._styles["F2"], total_steps=2, lang="de")
        self._tts = tts

    def unload(self) -> None:
        self._asr = self._tts = self._vad = None
        self._styles = {}
        gc.collect()
        ctypes.CDLL(None).malloc_trim(0)

    def probability(self, frame: np.ndarray, state: tuple) -> tuple[float, tuple]:
        """How likely 32 ms hold speech. `state` is the model's memory of this microphone."""
        memory, before = state if state else (np.zeros((2, 1, 128), np.float32), np.zeros(64, np.float32))
        value, memory = self._vad.run(None, {"input": np.concatenate([before, frame])[None], "state": memory, "sr": np.array(HEAR_RATE, np.int64)})
        return float(value[0, 0]), (memory, frame[-64:])

    async def hear(self, samples: np.ndarray) -> str:
        return await asyncio.get_running_loop().run_in_executor(self.ears, self._hear, samples)

    def _hear(self, samples: np.ndarray) -> str:
        text = str(self._asr.recognize(samples, sample_rate=HEAR_RATE)).strip()
        if not text and samples.size > HEAR_RATE // 2:
            # Speech that begins in the middle of a word sometimes comes back empty.
            quiet = np.zeros(HEAR_RATE, np.float32)
            text = str(self._asr.recognize(np.concatenate([quiet, samples, quiet]), sample_rate=HEAR_RATE)).strip()
        return text

    async def transcribe(self, samples: np.ndarray) -> str:
        """A long recording, cut where it is quietest. Between two pieces a conversation gets its turn."""
        said, at = [], 0
        while at < samples.size:
            end = min(at + WINDOW, samples.size)
            if end < samples.size:
                tail = samples[at + WINDOW // 2 : end]
                loud = np.convolve(np.abs(tail), np.ones(HEAR_RATE // 5) / (HEAR_RATE // 5), "valid")
                end = at + WINDOW // 2 + int(loud.argmin()) + HEAR_RATE // 10
            said.append(await self.hear(samples[at:end]))
            at = end
        return " ".join(filter(None, said))

    async def say(self, text: str, voice: str, lang: str, speed: float, steps: int) -> np.ndarray:
        return await asyncio.get_running_loop().run_in_executor(self.mouth, self._say, text, voice, lang, speed, steps)

    def _say(self, text: str, voice: str, lang: str, speed: float, steps: int) -> np.ndarray:
        text = pronounce(text, lang)
        known, strange = self._tts.model.text_processor.validate_text(text)
        if not known:
            text = "".join(letter for letter in text if letter not in set(strange))
        if not re.search(r"\w", text):
            return np.zeros(0, np.int16)
        samples, _ = self._tts.synthesize(text, self._styles[voice], total_steps=steps, speed=speed, lang=lang)
        return (np.clip(_halve(np.asarray(samples, np.float32).squeeze()), -1, 1) * 32767).astype("<i2")
