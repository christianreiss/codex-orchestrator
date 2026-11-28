"""`auth-login`: provider sign-in from the web console (docs/auth-runner.md).

A separate entry point in the auth-runner image (same pinned CLIs), started
with `entrypoint.sh login`. It runs one vendor CLI login per attempt in a
private 0700 home under `LOGIN_HOME_PARENT`, in its own process group, and
exposes only what the operator needs to finish it in a browser: the
allowlisted sign-in URL, the one-time code, and one validated input line for
Claude's pasted code. The credential the CLI writes stays in that home until
the API acknowledges it (`DELETE`) or the retention window ends; it is never
logged, and the transcript the API sees is sanitized.

This service holds refresh material for the lifetime of one attempt only; the
auth-runner's "no runner endpoint ever holds spendable refresh material"
contract is unchanged because the runner never sees these homes.
"""

from __future__ import annotations

import codecs
import hmac
import os
import re
import shutil
import signal
import stat
import subprocess
import threading
import time
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from exec_process import signal_group
from login_adapters import (
    ADAPTERS,
    CHILD_PATH,
    CredentialError,
    Outcome,
    UnrecognizedPrompt,
    sanitize_lines,
)


def _int_env(name: str, default: int, low: int, high: int) -> int:
    try:
        value = int(os.getenv(name, str(default)).strip() or default)
    except ValueError:
        return default
    return max(low, min(high, value))


LOGIN_HOME_PARENT = os.getenv("LOGIN_HOME_PARENT", "/logins").strip() or "/logins"
MAX_ATTEMPTS = _int_env("LOGIN_MAX_ATTEMPTS", 4, 1, 16)
# 15 minutes for the operator, then a separate 15 minutes in which the API may
# collect (and re-collect for a retry) the credential the CLI wrote.
USER_DEADLINE_SECONDS = _int_env("LOGIN_USER_DEADLINE_SECONDS", 900, 30, 3600)
RETENTION_SECONDS = _int_env("LOGIN_RETENTION_SECONDS", 900, 30, 3600)
# A CLI that has not printed a recognisable prompt by then never will.
PROMPT_DEADLINE_SECONDS = _int_env("LOGIN_PROMPT_DEADLINE_SECONDS", 60, 5, 600)
TERMINAL_KEEP_SECONDS = 300
MAX_STREAM_CHARS = 256 * 1024
MAX_INPUT_CHARS = 4096
TERMINATE_GRACE_SECONDS = 2.0
REAP_INTERVAL_SECONDS = 1.0

ATTEMPT_ID_RE = re.compile(r"^[a-f0-9][a-f0-9-]{15,79}$")
# C0 controls (line breaks included), DEL and C1 controls never reach stdin.
INPUT_FORBIDDEN_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")

ACTIVE_STATES = ("starting", "awaiting_user", "exchanging")
TERMINAL_STATES = ("failed", "expired", "cancelled", "closed")


def _secret() -> str:
    return os.getenv("LOGIN_SHARED_SECRET", "")


def require_auth(x_login_auth: Optional[str] = Header(default=None)) -> None:
    secret = _secret()
    if not secret:
        # Fail closed, exactly like the runner: an unset secret is a broken
        # deployment, not an open one. /health still answers.
        raise HTTPException(status_code=500, detail={"code": "login_secret_unset"})
    if not x_login_auth or not hmac.compare_digest(x_login_auth.encode(), secret.encode()):
        raise HTTPException(status_code=401, detail={"code": "unauthorized"})


def _authorized(header: Optional[str]) -> bool:
    secret = _secret()
    return bool(secret and header and hmac.compare_digest(header.encode(), secret.encode()))


def _resolve_binary(adapter) -> Optional[str]:
    if os.path.isabs(adapter.binary):
        return adapter.binary if os.access(adapter.binary, os.X_OK) else None
    return shutil.which(adapter.binary, path=CHILD_PATH)


def _wipe(path: str) -> None:
    shutil.rmtree(path, ignore_errors=True)


def startup_wipe() -> int:
    """Remove homes a previous process left behind (a restart ends every attempt)."""
    removed = 0
    try:
        entries = os.listdir(LOGIN_HOME_PARENT)
    except OSError:
        return 0
    for name in entries:
        if name.startswith("login-"):
            _wipe(os.path.join(LOGIN_HOME_PARENT, name))
            removed += 1
    return removed


class Attempt:
    def __init__(self, attempt_id: str, adapter, login_hint: Optional[str]):
        self.id = attempt_id
        self.adapter = adapter
        self.login_hint = login_hint
        self.home = os.path.join(LOGIN_HOME_PARENT, f"login-{attempt_id}")
        self.created = time.time()
        self.user_deadline = self.created + USER_DEADLINE_SECONDS
        self.prompt_deadline = time.monotonic() + PROMPT_DEADLINE_SECONDS
        self.retention_deadline: Optional[float] = None
        self.finished_at: Optional[float] = None
        self.state = "starting"
        self.failure: Optional[dict] = None
        self.sign_in = None
        self.code_expires_at: Optional[float] = None
        self.input_problem: Optional[str] = None
        self.input_offset = 0
        self.collected = False
        self.stdout = ""
        self.stderr = ""
        self.merged = ""
        self.version = 0
        self.proc: Optional[subprocess.Popen] = None
        self.cond = threading.Condition()

    # All mutators below run with self.cond held.
    def _bump(self):
        self.version += 1
        self.cond.notify_all()

    def keep(self) -> tuple:
        if not self.sign_in:
            return ()
        return tuple(v for v in (self.sign_in.url, self.sign_in.user_code) if v)

    def view(self) -> dict:
        sign_in = None
        if self.sign_in and self.state in ("awaiting_user", "exchanging"):
            sign_in = {
                "url": self.sign_in.url,
                "user_code": self.sign_in.user_code,
                "needs_code": self.sign_in.needs_code,
                "code_expires_at": _iso(self.code_expires_at),
            }
        return {
            "attempt_id": self.id,
            "engine": self.adapter.engine,
            "state": self.state,
            "version": self.version,
            "sign_in": sign_in,
            "input_problem": self.input_problem,
            "failure": self.failure,
            "collected": self.collected,
            "created_at": _iso(self.created),
            "user_deadline_at": _iso(self.user_deadline),
            "retention_deadline_at": _iso(self.retention_deadline),
            "transcript": sanitize_lines(self.merged, self.keep()),
        }

    def finish(self, state: str, code: Optional[str] = None, message: Optional[str] = None):
        """End the attempt: kill the process group and wipe the home."""
        if self.state in TERMINAL_STATES:
            return
        self.state = state
        if code:
            self.failure = {"code": code, "message": message or code}
        self.finished_at = time.monotonic()
        self.retention_deadline = None
        _stop(self.proc)
        _wipe(self.home)
        self._bump()

    def observe(self):
        if self.state == "starting":
            fatal = self.adapter.fatal_before_prompt(self.stdout, self.stderr)
            if fatal:
                self.finish(fatal.state, fatal.code, fatal.message)
                return
            try:
                sign_in = self.adapter.recognise(self.stdout, self.stderr)
            except UnrecognizedPrompt:
                self.finish("failed", "prompt_unrecognized", "The sign-in prompt was not recognised.")
                return
            if sign_in:
                self.sign_in = sign_in
                if sign_in.code_expires_in:
                    self.code_expires_at = min(time.time() + sign_in.code_expires_in, self.user_deadline)
                self.state = "awaiting_user"
                self._bump()
                return
        elif self.state == "exchanging" and self.adapter.accepts_input:
            problem = self.adapter.input_problem(self.stderr[self.input_offset:])
            if problem:
                self.input_problem = problem
                self.state = "awaiting_user"
                self._bump()
                return
        self._bump()

    def on_exit(self, returncode: int):
        if self.state in TERMINAL_STATES:
            return
        if self.state == "starting":
            fatal = self.adapter.fatal_before_prompt(self.stdout, self.stderr)
            outcome = fatal or Outcome("failed", "prompt_unrecognized", "The CLI ended before printing a sign-in prompt.")
        else:
            outcome = self.adapter.classify_exit(returncode, self.stdout, self.stderr, self.home)
        if outcome.state == "ready":
            self.state = "ready"
            self.retention_deadline = time.time() + RETENTION_SECONDS
            self._bump()
            return
        self.finish(outcome.state, outcome.code, outcome.message)


def _iso(epoch: Optional[float]) -> Optional[str]:
    if epoch is None:
        return None
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def _stop(proc: Optional[subprocess.Popen]):
    if proc is None:
        return
    signal_group(proc, signal.SIGTERM)
    try:
        proc.wait(timeout=TERMINATE_GRACE_SECONDS)
    except subprocess.TimeoutExpired:
        pass
    # Descendants may outlive their leader; the group goes either way.
    signal_group(proc, signal.SIGKILL)
    try:
        proc.wait(timeout=TERMINATE_GRACE_SECONDS)
    except subprocess.TimeoutExpired:
        pass
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        try:
            if stream:
                stream.close()
        except OSError:
            pass


class Registry:
    def __init__(self):
        self.lock = threading.Lock()
        self.attempts: dict = {}

    def get(self, attempt_id: str) -> Attempt:
        with self.lock:
            attempt = self.attempts.get(attempt_id)
        if attempt is None:
            raise HTTPException(status_code=404, detail={"code": "attempt_not_found"})
        return attempt

    def open_count(self) -> int:
        return sum(1 for a in self.attempts.values() if a.state in ACTIVE_STATES or a.state == "ready")

    def reap(self):
        now_wall = time.time()
        now = time.monotonic()
        with self.lock:
            attempts = list(self.attempts.values())
        for attempt in attempts:
            with attempt.cond:
                if attempt.state == "starting" and now > attempt.prompt_deadline:
                    attempt.finish("failed", "prompt_unrecognized", "The CLI printed no recognisable sign-in prompt in time.")
                elif attempt.state in ACTIVE_STATES and now_wall > attempt.user_deadline:
                    attempt.finish("expired", "expired", "The sign-in was not completed in time.")
                elif attempt.state == "ready" and attempt.retention_deadline and now_wall > attempt.retention_deadline:
                    attempt.finish("expired", "retention_expired", "The signed-in credential was not collected in time.")
                drop = attempt.finished_at is not None and now - attempt.finished_at > TERMINAL_KEEP_SECONDS
            if drop:
                with self.lock:
                    self.attempts.pop(attempt.id, None)

    def shutdown(self):
        with self.lock:
            attempts = list(self.attempts.values())
            self.attempts.clear()
        for attempt in attempts:
            with attempt.cond:
                attempt.finish("cancelled")


REGISTRY = Registry()
_reaper_stop = threading.Event()


def _reaper():
    while not _reaper_stop.wait(REAP_INTERVAL_SECONDS):
        try:
            REGISTRY.reap()
        except Exception:  # noqa: BLE001 - the reaper must never die
            pass


def _pump(attempt: Attempt, stream, name: str):
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    fd = stream.fileno()
    while True:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            chunk = b""
        text = decoder.decode(chunk, final=not chunk)
        with attempt.cond:
            if text:
                setattr(attempt, name, getattr(attempt, name) + text)
                attempt.merged += text
                if len(attempt.stdout) + len(attempt.stderr) > MAX_STREAM_CHARS:
                    attempt.finish("failed", "prompt_unrecognized", "The CLI produced more output than a sign-in prompt.")
                elif attempt.state not in TERMINAL_STATES:
                    attempt.observe()
        if not chunk:
            return


def _watch(attempt: Attempt, pumps: list):
    returncode = attempt.proc.wait()
    for pump in pumps:
        pump.join(timeout=TERMINATE_GRACE_SECONDS)
    with attempt.cond:
        attempt.on_exit(returncode)


def spawn(attempt: Attempt) -> None:
    adapter = attempt.adapter
    binary = _resolve_binary(adapter)
    if not binary:
        raise HTTPException(status_code=503, detail={"code": "engine_unavailable", "reason": "cli_missing"})
    os.makedirs(LOGIN_HOME_PARENT, exist_ok=True)
    os.mkdir(attempt.home, 0o700)
    os.chmod(attempt.home, stat.S_IRWXU)
    os.mkdir(os.path.join(attempt.home, "tmp"), 0o700)
    try:
        attempt.proc = subprocess.Popen(
            adapter.argv(binary, attempt.login_hint),
            env=adapter.env(attempt.home),
            cwd=attempt.home,
            stdin=subprocess.PIPE if adapter.accepts_input else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            close_fds=True,
        )
    except OSError:
        _wipe(attempt.home)
        raise HTTPException(status_code=503, detail={"code": "engine_unavailable", "reason": "spawn_failed"}) from None
    pumps = [
        threading.Thread(target=_pump, args=(attempt, attempt.proc.stdout, "stdout"), daemon=True),
        threading.Thread(target=_pump, args=(attempt, attempt.proc.stderr, "stderr"), daemon=True),
    ]
    for pump in pumps:
        pump.start()
    threading.Thread(target=_watch, args=(attempt, pumps), daemon=True).start()


@asynccontextmanager
async def lifespan(_app):
    startup_wipe()
    _reaper_stop.clear()
    reaper = threading.Thread(target=_reaper, daemon=True)
    reaper.start()
    try:
        yield
    finally:
        _reaper_stop.set()
        REGISTRY.shutdown()


app = FastAPI(title="auth-login", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


class StartRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    attempt_id: str = Field(min_length=16, max_length=80)
    engine: str
    login_hint: Optional[str] = Field(default=None, max_length=254)
    region: Optional[str] = Field(default=None, max_length=32)


class InputRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    line: str = Field(min_length=1, max_length=MAX_INPUT_CHARS)


def _engine_health() -> dict:
    engines = {}
    for name, adapter in ADAPTERS.items():
        entry = {"available": False, "version": os.getenv(f"RUNNER_{name.upper()}_VERSION") or None}
        if not adapter.available:
            entry["reason"] = adapter.reason or "not_available_yet"
        elif not _resolve_binary(adapter):
            entry["reason"] = "cli_missing"
        else:
            entry["available"] = True
        engines[name] = entry
    return engines


@app.get("/health")
def health(x_login_auth: Optional[str] = Header(default=None)):
    body = {
        "status": "ok",
        "service": "auth-login",
        "engines": _engine_health(),
        "max_attempts": MAX_ATTEMPTS,
        "secret_configured": bool(_secret()),
    }
    # Attempt ids are only for the API (it reaps ids it no longer knows).
    if _authorized(x_login_auth):
        with REGISTRY.lock:
            body["attempts"] = [a.id for a in REGISTRY.attempts.values() if a.state not in TERMINAL_STATES]
    return body


@app.post("/logins", status_code=201, dependencies=[Depends(require_auth)])
def start_login(payload: StartRequest):
    if not ATTEMPT_ID_RE.match(payload.attempt_id):
        raise HTTPException(status_code=422, detail={"code": "attempt_id_invalid"})
    adapter = ADAPTERS.get(payload.engine)
    if adapter is None:
        raise HTTPException(status_code=422, detail={"code": "engine_invalid"})
    if not adapter.available:
        raise HTTPException(status_code=422, detail={"code": "engine_unavailable", "reason": adapter.reason})
    if payload.region is not None:
        raise HTTPException(status_code=422, detail={"code": "region_unsupported"})
    try:
        hint = adapter.validate_hint(payload.login_hint)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail={"code": str(exc)}) from None
    attempt = Attempt(payload.attempt_id, adapter, hint)
    with REGISTRY.lock:
        if payload.attempt_id in REGISTRY.attempts:
            raise HTTPException(status_code=409, detail={"code": "attempt_exists"})
        if REGISTRY.open_count() >= MAX_ATTEMPTS:
            raise HTTPException(status_code=429, detail={"code": "login_capacity"})
        REGISTRY.attempts[attempt.id] = attempt
    try:
        with attempt.cond:
            spawn(attempt)
            return attempt.view()
    except Exception:
        with REGISTRY.lock:
            REGISTRY.attempts.pop(attempt.id, None)
        _wipe(attempt.home)
        raise


@app.get("/logins/{attempt_id}", dependencies=[Depends(require_auth)])
def get_login(attempt_id: str, wait: float = Query(default=0, ge=0, le=25), since: int = Query(default=-1, ge=-1)):
    attempt = REGISTRY.get(attempt_id)
    deadline = time.monotonic() + wait
    with attempt.cond:
        while attempt.version <= since and attempt.state not in TERMINAL_STATES:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            attempt.cond.wait(remaining)
        return attempt.view()


@app.post("/logins/{attempt_id}/input", status_code=202, dependencies=[Depends(require_auth)])
def submit_input(attempt_id: str, payload: InputRequest):
    attempt = REGISTRY.get(attempt_id)
    line = payload.line.strip()
    if not line or INPUT_FORBIDDEN_RE.search(payload.line):
        raise HTTPException(status_code=422, detail={"code": "input_invalid"})
    with attempt.cond:
        if not attempt.adapter.accepts_input or attempt.state != "awaiting_user" or attempt.proc is None or attempt.proc.stdin is None:
            raise HTTPException(status_code=409, detail={"code": "input_not_expected", "state": attempt.state})
        try:
            attempt.proc.stdin.write((line + "\n").encode("utf-8"))
            attempt.proc.stdin.flush()
        except (OSError, ValueError):
            raise HTTPException(status_code=409, detail={"code": "input_not_expected", "state": attempt.state}) from None
        attempt.input_offset = len(attempt.stderr)
        attempt.input_problem = None
        attempt.state = "exchanging"
        attempt._bump()
        return attempt.view()


@app.post("/logins/{attempt_id}/collect", dependencies=[Depends(require_auth)])
def collect(attempt_id: str):
    attempt = REGISTRY.get(attempt_id)
    with attempt.cond:
        if attempt.state != "ready":
            raise HTTPException(status_code=409, detail={"code": "credential_not_ready", "state": attempt.state})
        try:
            auth = attempt.adapter.collect(attempt.home)
        except CredentialError as exc:
            attempt.finish("failed", "credential_missing", str(exc))
            raise HTTPException(status_code=409, detail={"code": "credential_missing"}) from None
        attempt.collected = True
        attempt._bump()
        body = {"attempt_id": attempt.id, "engine": attempt.adapter.engine, "auth": auth, "identity": {"email": attempt.adapter.identity(auth)}}
    # Bearer material: never cache, never log.
    return JSONResponse(body, headers={"Cache-Control": "no-store"})


@app.delete("/logins/{attempt_id}", dependencies=[Depends(require_auth)])
def delete_login(attempt_id: str):
    attempt = REGISTRY.get(attempt_id)
    with attempt.cond:
        if attempt.state not in TERMINAL_STATES:
            attempt.finish("closed" if attempt.state == "ready" else "cancelled")
        state = attempt.state
    with REGISTRY.lock:
        REGISTRY.attempts.pop(attempt_id, None)
    return {"attempt_id": attempt_id, "state": state}
