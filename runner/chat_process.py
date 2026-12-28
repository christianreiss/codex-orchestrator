"""One vendor CLI process of a chat turn: own process group, bounded output, escalating stop.

stderr is kept only to classify a failure; it never reaches the caller.
"""

import asyncio
import inspect
import json
import signal
from typing import Callable, Optional

from exec_process import signal_group

MAX_NATIVE_BYTES = 64 * 1024 * 1024
MAX_ANSWER_BYTES = 1024 * 1024
STDERR_TAIL_BYTES = 16 * 1024
READ_BYTES = 64 * 1024
#: (signal, seconds to wait before the next one)
STOP_STEPS = ((signal.SIGINT, 3.0), (signal.SIGTERM, 2.0), (signal.SIGKILL, 2.0))


class TurnError(Exception):
    """A turn that ends with an `error` event."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class CliProcess:
    def __init__(self, proc: asyncio.subprocess.Process):
        self.proc = proc
        self.stderr = bytearray()
        self._buffer = bytearray()
        self._size = 0
        self._drain = asyncio.ensure_future(self._read_stderr())

    @classmethod
    async def start(cls, cmd: list[str], *, env: dict, cwd: str) -> "CliProcess":
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd, env=env, cwd=cwd, start_new_session=True,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
        except OSError:
            raise TurnError("provider_error", "the engine CLI could not be started") from None
        return cls(proc)

    async def _read_stderr(self) -> None:
        while chunk := await self.proc.stderr.read(READ_BYTES):
            self.stderr.extend(chunk)
            del self.stderr[:-STDERR_TAIL_BYTES]

    async def line(self) -> Optional[str]:
        """The next stdout line, or None at the end."""
        while True:
            at = self._buffer.find(b"\n")
            if at >= 0:
                line = bytes(self._buffer[:at])
                del self._buffer[:at + 1]
                return line.decode("utf-8", "replace")
            chunk = await self.proc.stdout.read(READ_BYTES)
            if not chunk:
                line, self._buffer = self._buffer, bytearray()
                return line.decode("utf-8", "replace") if line else None
            self._size += len(chunk)
            if self._size > MAX_NATIVE_BYTES:
                raise TurnError("output_limit", "the engine wrote more than a turn may")
            self._buffer.extend(chunk)

    async def item(self) -> Optional[dict]:
        """The next JSON object on stdout; other lines are skipped."""
        while (line := await self.line()) is not None:
            try:
                value = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if isinstance(value, dict):
                return value
        return None

    async def write(self, data: bytes) -> None:
        try:
            self.proc.stdin.write(data)
            await self.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass  # the exit shows up on stdout

    def close_stdin(self) -> None:
        self.proc.stdin.close()

    async def finish(self, seconds: float) -> Optional[int]:
        """The exit code once the CLI ends on its own, or None after `seconds`."""
        async def drain() -> int:
            while await self.line() is not None:
                pass
            return await self.proc.wait()
        try:
            return await asyncio.wait_for(drain(), seconds)
        except (asyncio.TimeoutError, TurnError):
            return None

    def errors(self) -> str:
        return self.stderr.decode("utf-8", "replace")

    async def stop(self) -> None:
        # The group is signalled even when its leader has exited: descendants
        # may still hold the private home.
        try:
            for sig, seconds in STOP_STEPS:
                if self.proc.returncode is not None:
                    break
                signal_group(self.proc, sig)
                try:
                    await asyncio.wait_for(self.proc.wait(), seconds)
                except asyncio.TimeoutError:
                    pass
        finally:
            signal_group(self.proc, signal.SIGKILL)
            self._drain.cancel()


class RpcError(Exception):
    def __init__(self, error: object):
        error = error if isinstance(error, dict) else {}
        self.code = error.get("code")
        self.data = error.get("data")
        super().__init__(str(error.get("message") or "request failed"))


class JsonRpc:
    """Newline JSON-RPC over the CLI's stdio (`codex app-server`, Agent Client Protocol)."""

    def __init__(self, cli: CliProcess, on_notification: Callable[[str, dict], None],
                 on_request: Callable[[str, dict], object]):
        self.cli = cli
        self.on_notification = on_notification
        self.on_request = on_request
        self._id = 0

    async def send(self, message: dict) -> None:
        await self.cli.write(json.dumps({"jsonrpc": "2.0", **message}).encode() + b"\n")

    async def step(self) -> dict:
        """Read one message; answer or dispatch it. Returns it, if it was a response."""
        message = await self.cli.item()
        if message is None:
            raise TurnError("provider_error", "the engine CLI ended before the answer did")
        method = message.get("method")
        if not isinstance(method, str):
            return message
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        if "id" not in message:
            self.on_notification(method, params)
            return {}
        result = self.on_request(method, params)
        if inspect.isawaitable(result):
            result = await result
        await self.send({"id": message["id"], "result": result} if result is not None else
                        {"id": message["id"], "error": {"code": -32601, "message": "not available"}})
        return {}

    async def call(self, method: str, params: dict) -> dict:
        self._id += 1
        wanted = self._id
        await self.send({"id": wanted, "method": method, "params": params})
        while True:
            message = await self.step()
            if message.get("id") == wanted:
                if "error" in message:
                    raise RpcError(message["error"])
                return message.get("result") or {}
