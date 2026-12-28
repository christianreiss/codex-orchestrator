"""`chat-runner`: one vendor CLI process per chat turn (docs/chat.md, "Runner protocol").

A separate entry point in the auth-runner image, started with `entrypoint.sh chat`.
"""

from __future__ import annotations

import asyncio
import hmac
import os
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

import chat_engines
import chat_fetch
import chat_sessions
import chat_turn
import chat_warm
import runner_engines

MAX_BODY_BYTES = 64 * 1024 * 1024
SWEEP_SECONDS = 3600


def _int_env(name: str, default: int) -> int:
    try:
        return max(1, int(os.getenv(name, "").strip() or default))
    except ValueError:
        return default


# Six answers, and the searchers of a research beside them.
MAX_TURNS = _int_env("CHAT_MAX_TURNS", 10)
ENGINES = runner_engines.runtime_snapshot()
REQUIRED = runner_engines.required_engines()
# Before uvicorn binds the port, like the auth runner.
runner_engines.assert_required_engines(ENGINES, REQUIRED)
running = 0


def require_secret(x_runner_auth: str = Header(default="")) -> None:
    """Fail closed: an unset RUNNER_SHARED_SECRET rejects every request."""
    secret = os.getenv("RUNNER_SHARED_SECRET", "").strip()
    if not secret:
        raise HTTPException(500, "RUNNER_SHARED_SECRET is not configured")
    if not hmac.compare_digest(x_runner_auth.encode(), secret.encode()):
        raise HTTPException(401, "unauthorized")


async def _sweep() -> None:
    while True:
        await asyncio.to_thread(chat_sessions.sweep)
        await asyncio.sleep(SWEEP_SECONDS)


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.ensure_future(_sweep())
    try:
        yield
    finally:
        task.cancel()
        await chat_warm.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.exception_handler(RequestValidationError)
async def invalid_request(request: Request, exc: RequestValidationError):
    # The default answer echoes the input, and the input carries a credential.
    return JSONResponse({"detail": "invalid_request"}, status_code=400)


@app.middleware("http")
async def bounded_body(request: Request, call_next):
    length = request.headers.get("content-length", "0")
    if request.method == "POST" and (not length.isdigit() or int(length) > MAX_BODY_BYTES):
        return JSONResponse({"detail": "body_too_large"}, status_code=400)
    return await call_next(request)


@app.get("/health")
def health() -> dict:
    return runner_engines.readiness_payload(ENGINES, REQUIRED)


@app.get("/capabilities", dependencies=[Depends(require_secret)])
def capabilities() -> dict:
    return {"protocol": 1, "engines": {
        name: {"available": ENGINES[name].available, "version": ENGINES[name].version, **adapter.capabilities}
        for name, adapter in chat_engines.adapters().items()}}


class TurnResponse(Response):
    """NDJSON as it happens; a closed connection stops the turn at once, even between events."""

    media_type = "application/x-ndjson"

    def __init__(self, turn: chat_turn.PreparedTurn, release):
        super().__init__()
        self.turn, self.release = turn, release

    async def __call__(self, scope, receive, send) -> None:
        async def stream() -> None:
            lines = self.turn.lines()
            try:
                await send({"type": "http.response.start", "status": 200,
                            "headers": [(b"content-type", b"application/x-ndjson"),
                                        (b"cache-control", b"no-store")]})
                async for line in lines:
                    await send({"type": "http.response.body", "body": line.encode(), "more_body": True})
                await send({"type": "http.response.body", "body": b""})
            finally:
                await lines.aclose()

        async def disconnected() -> None:
            while (await receive())["type"] != "http.disconnect":
                pass

        streaming = asyncio.ensure_future(stream())
        watching = asyncio.ensure_future(disconnected())
        try:
            await asyncio.wait({streaming, watching}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            watching.cancel()
            if not streaming.done():
                streaming.cancel()
            try:
                await asyncio.gather(streaming, return_exceptions=True)
            finally:
                self.release()


@app.post("/turn", dependencies=[Depends(require_secret)])
async def turn(payload: chat_turn.TurnRequest) -> Response:
    global running
    if running >= MAX_TURNS:
        raise HTTPException(429, "chat_runner_busy")
    running += 1

    def release() -> None:
        global running
        running -= 1

    try:
        prepared = chat_turn.PreparedTurn(payload)
    except BaseException as exc:
        release()
        if isinstance(exc, chat_turn.Refused):
            raise HTTPException(exc.status, exc.code) from None
        raise
    return TurnResponse(prepared, release)


class FetchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(max_length=4000)


@app.post("/fetch", dependencies=[Depends(require_secret)])
def fetch(payload: FetchRequest) -> dict:
    try:
        return chat_fetch.fetch_page(payload.url)
    except chat_fetch.UrlRefused:
        raise HTTPException(422, "url_refused") from None
    except chat_fetch.FetchFailed:
        raise HTTPException(502, "fetch_failed") from None


@app.delete("/sessions/{conversation}", dependencies=[Depends(require_secret)])
async def delete_sessions(conversation: str) -> dict:
    if not chat_sessions.UUID_RE.fullmatch(conversation):
        raise HTTPException(400, "invalid_request")
    chat_warm.drop(conversation)
    chat_sessions.delete(conversation)
    return {"status": "ok"}
