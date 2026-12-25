"""Golden answers of every endpoint that reaches an engine CLI.

The runner's HTTP surface is a contract with the API: `/verify*`, the draft
endpoints and `/exec` answer with exact JSON, and the CLI command lines, the
credential files and the environment they run with are exactly what keeps a
runner turn tool-free and refresh-incapable. This test drives each endpoint
through the real FastAPI app with the CLI launch (`run_prompt_process`) and the
Anthropic HTTP call stubbed, and compares the whole transcript (request,
status, body, and every command the stub saw) with `golden/endpoints.json`.

It is deliberately independent of where the code lives: the stub is installed
in every runner module that imported `run_prompt_process`, so moving engine
code between modules must not change a byte of the transcript. If this test
fails after a refactor, the refactor changed behaviour: fix the refactor, never
the golden file. The file was generated from the unchanged code with
`RUNNER_GOLDEN_WRITE=1`, which is for a deliberate, reviewed behaviour change.
"""

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
from contextlib import ExitStack
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

import app as runner_app
import grok
from exec_process import NativeOutputError

GOLDEN = os.path.join(os.path.dirname(__file__), "golden", "endpoints.json")
SECRET = "golden-secret"
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
PNG_URL = "data:image/png;base64," + base64.b64encode(PNG).decode()

CLAUDE_OAUTH = {
    "claudeAiOauth": {
        "accessToken": "sk-ant-oat01-golden", "refreshToken": "golden-refresh",
        "refreshTokenExpiresAt": 1, "expiresAt": 4102444800000, "scopes": ["user:inference"],
    },
    "last_refresh": "2026-01-01T00:00:00Z",
}
CLAUDE_KEY = {"api_key": "sk-ant-api03-golden"}
CODEX_AUTH = {"auth_mode": "chatgpt", "tokens": {
    "access_token": "golden-access", "refresh_token": "golden-refresh", "id_token": "golden-id"}}
GROK_AUTH = {"grok_auth": {grok.DEFAULT_SCOPE: {
    "auth_mode": "oidc", "key": "golden-subscription", "refresh_token": "never-spend",
    "oidc_issuer": grok.ISSUER, "oidc_client_id": grok.DEFAULT_SCOPE.split("::")[1],
    "expires_at": "2099-01-01T00:00:00+00:00",
}}}
KIMI_AUTH = {
    "kimi_code": {"access_token": "golden-kimi", "refresh_token": "never-spend",
                  "expires_at": 4102444800},
    "device_id": "0123456789abcdef0123456789abcdef",
}
AUTH = {"codex": CODEX_AUTH, "claude": CLAUDE_OAUTH, "grok": GROK_AUTH, "kimi": KIMI_AUTH}
VERSIONS = {"claude": "2.1.0 (Claude Code)", "codex": "codex-cli 0.174.0", "grok": "grok 1.2.3", "kimi": "kimi 1.2.3"}

SKILL = {
    "slug": "deploy-crane", "display_name": "Deploy crane", "description": "Ship the crane.",
    "tags": ["deploy", "crane"], "what": "Deploys.", "when": "On release.", "steps": "1. Run it.",
}
PROJECT = {"title": "Crane", "name": "crane", "description": "Ships.", "roster_markdown": "- Ann"}


def proc(stdout="", rc=0, stderr="", **attrs):
    done = subprocess.CompletedProcess([], rc, stdout=stdout, stderr=stderr)
    for key, value in attrs.items():
        setattr(done, key, value)
    return done


def wrap(engine, text):
    """What each engine's CLI prints around a plain-text answer."""
    if engine == "grok":
        return json.dumps({"text": text, "stopReason": "end_turn"})
    if engine == "kimi":
        return json.dumps({"role": "assistant", "content": text})
    return text


def claude_json(result="Banana", **extra):
    return json.dumps({"type": "result", "result": result, "usage": {
        "input_tokens": 3, "output_tokens": 4, "cache_creation_input_tokens": 5,
        "cache_read_input_tokens": 6, "output_tokens_details": {"thinking_tokens": 2}},
        "stop_reason": "end_turn", **extra})


def codex_jsonl(*events):
    return "\n".join(json.dumps(event) for event in events)


CODEX_OK = codex_jsonl(
    {"type": "thread.started", "thread_id": "t"}, {"type": "turn.started"},
    {"type": "item.completed", "item": {"id": "i", "type": "agent_message", "text": "PONG"}},
    {"type": "turn.completed", "usage": {}},
)
CODEX_FAILED = codex_jsonl(
    {"type": "turn.started"}, {"type": "turn.failed", "error": {"message": "interrupted"}},
)

# --- the cases -------------------------------------------------------------
# (name, method, path, body, responder). A responder is a callable
# (cmd, kwargs) -> CompletedProcess or an exception to raise, for launches that
# are not a version query (those answer from VERSIONS), or a dict
# {"http": callable} for the Anthropic API probe.

CASES: list[dict] = []


def case(name, path, body=None, run=None, http=None, method="POST", headers=True):
    CASES.append({"name": name, "path": path, "body": body, "run": run, "http": http,
                  "method": method, "headers": headers})


def const(done):
    return lambda cmd, kwargs: done


def raises(exc):
    def run(cmd, kwargs):
        raise exc
    return run


# health surface
for health in ("/skills/generate", "/skills/assist", "/projects/assist", "/exec"):
    case(f"GET {health}", health, method="GET", headers=False)
case("verify without secret", "/verify", {"auth_json": CODEX_AUTH}, headers=False)
case("verify bad body", "/verify", {"nope": 1})

# /verify (Codex)
case("verify codex ok", "/verify", {"auth_json": CODEX_AUTH}, const(proc("Banana")))
case("verify codex ok, own timeout", "/verify", {"auth_json": CODEX_AUTH, "timeout_seconds": 3}, const(proc("banana!")))
case("verify codex auth rejected", "/verify", {"auth_json": CODEX_AUTH}, const(proc("", 1, "ERROR: unauthorized")))
case("verify codex usage limit", "/verify", {"auth_json": CODEX_AUTH}, const(proc("", 1, "You've hit your usage limit. Try later.")))
case("verify codex rejected beats limit", "/verify", {"auth_json": CODEX_AUTH},
     const(proc("", 1, "You've hit your usage limit. not logged in")))
case("verify codex plain failure", "/verify", {"auth_json": CODEX_AUTH}, const(proc("", 1, "x" * 600 + "provider down")))
case("verify codex wrong answer", "/verify", {"auth_json": CODEX_AUTH}, const(proc("Apple")))
case("verify codex silent failure", "/verify", {"auth_json": CODEX_AUTH}, const(proc("", 1, "")))
case("verify codex timeout", "/verify", {"auth_json": CODEX_AUTH}, raises(subprocess.TimeoutExpired("codex", 1)))
case("verify codex native output error", "/verify", {"auth_json": CODEX_AUTH}, raises(NativeOutputError("too large")))
case("verify codex crash", "/verify", {"auth_json": CODEX_AUTH}, raises(RuntimeError("boom")))
case("verify codex no token", "/verify", {"auth_json": {"auth_mode": "chatgpt", "tokens": {}}})
case("verify codex api key mode", "/verify", {"auth_json": {"auth_mode": "apikey", "OPENAI_API_KEY": " sk-live "}},
     const(proc("Banana")))
case("verify codex without refresh key", "/verify", {"auth_json": {"tokens": {"access_token": "only-access"}}},
     const(proc("Banana")))

# /verify-claude, native OAuth
case("verify-claude oauth ok", "/verify-claude", {"auth_json": CLAUDE_OAUTH}, const(proc("Banana")))
case("verify-claude oauth auth rejected", "/verify-claude", {"auth_json": CLAUDE_OAUTH},
     const(proc("", 1, "Please run /login")))
case("verify-claude oauth usage limit", "/verify-claude", {"auth_json": CLAUDE_OAUTH},
     const(proc("You've hit your weekly limit · resets 5pm", 1, "")))
case("verify-claude oauth plain failure", "/verify-claude", {"auth_json": CLAUDE_OAUTH}, const(proc("", 1, "overloaded")))
case("verify-claude oauth silent failure", "/verify-claude", {"auth_json": CLAUDE_OAUTH}, const(proc("", 2, "")))
case("verify-claude oauth timeout", "/verify-claude", {"auth_json": CLAUDE_OAUTH}, raises(subprocess.TimeoutExpired("claude", 1)))
case("verify-claude oauth native output error", "/verify-claude", {"auth_json": CLAUDE_OAUTH}, raises(NativeOutputError("cut")))
case("verify-claude oauth crash", "/verify-claude", {"auth_json": CLAUDE_OAUTH}, raises(RuntimeError("boom")))
case("verify-claude no token", "/verify-claude", {"auth_json": {}})
case("verify-claude setup token as api key", "/verify-claude", {"auth_json": {"api_key": "sk-ant-oat01-x"}})
case("verify-claude setup token via auths", "/verify-claude",
     {"auth_json": {"auths": {"api.anthropic.com": {"token": "sk-ant-api03-viaauths"}}}},
     http=lambda url, kwargs: httpx.Response(200, json={"data": []}, request=httpx.Request("GET", url)))

# /verify-claude, API key over HTTP
def reply(status, body):
    return lambda url, kwargs: httpx.Response(status, json=body, request=httpx.Request("GET", url))


def reply_text(status, text):
    return lambda url, kwargs: httpx.Response(status, text=text, request=httpx.Request("GET", url))


def http_raises(exc):
    def get(url, kwargs):
        raise exc
    return get


case("verify-claude key ok", "/verify-claude", {"auth_json": CLAUDE_KEY}, http=reply(200, {"data": [{"id": "m"}]}))
case("verify-claude key odd body", "/verify-claude", {"auth_json": CLAUDE_KEY}, http=reply(200, {"data": "x"}))
case("verify-claude key 401", "/verify-claude", {"auth_json": CLAUDE_KEY},
     http=reply(401, {"error": {"type": "authentication_error", "message": "bad"}}))
case("verify-claude key 403", "/verify-claude", {"auth_json": CLAUDE_KEY},
     http=reply(403, {"error": {"type": "permission_error"}}))
case("verify-claude key 400 auth error", "/verify-claude", {"auth_json": CLAUDE_KEY},
     http=reply(400, {"error": {"type": "authentication_error"}}))
case("verify-claude key 429", "/verify-claude", {"auth_json": CLAUDE_KEY},
     http=reply(429, {"error": {"type": "rate_limit_error"}}))
case("verify-claude key 529 text", "/verify-claude", {"auth_json": CLAUDE_KEY}, http=reply_text(529, "overloaded " * 80))
case("verify-claude key timeout", "/verify-claude", {"auth_json": CLAUDE_KEY, "timeout_seconds": 2},
     http=http_raises(httpx.ReadTimeout("slow")))
case("verify-claude key unreachable", "/verify-claude", {"auth_json": CLAUDE_KEY}, http=http_raises(OSError("no route")))

# the three draft endpoints, every engine
for engine in ("codex", "claude", "grok", "kimi"):
    auth = AUTH[engine]
    answers = {
        "/skills/generate": json.dumps(SKILL),
        "/skills/assist": json.dumps({**SKILL, "assistant_message": "Tightened."}),
        "/projects/assist": json.dumps({**PROJECT, "assistant_message": "Inferred."}),
    }
    bodies = {
        "/skills/generate": {"auth_json": auth, "prompt": "  Draft a deploy skill.  ", "slug_hint": "deploy", "engine": engine},
        "/skills/assist": {"auth_json": auth, "engine": engine, "mode": "existing", "slug_locked": True,
                           "messages": [{"role": "user", "content": "Tighten the steps."}],
                           "skill": {"slug": "deploy-crane", "tags": ["a"], "steps": "1. x"}},
        "/projects/assist": {"auth_json": auth, "engine": engine, "slug": " crane ",
                             "project": {"title": "Crane", "notes": ["a", "ü"]}},
    }
    for path, text in answers.items():
        body = bodies[path]
        case(f"{path} {engine} ok", path, body, const(proc(wrap(engine, text))))
        case(f"{path} {engine} fenced json", path, body, const(proc(wrap(engine, "```json\n" + text + "\n```"))))
        case(f"{path} {engine} garbage", path, body, const(proc(wrap(engine, "not json at all"))))
        case(f"{path} {engine} missing field", path, body, const(proc(wrap(engine, json.dumps({"slug": "x"})))))
        case(f"{path} {engine} nonzero exit", path, body, const(proc(wrap(engine, text), 1, "cli exploded")))
        case(f"{path} {engine} timeout", path, body, raises(subprocess.TimeoutExpired("cli", 1)))
        case(f"{path} {engine} native output error", path, body, raises(NativeOutputError("cut")))
        case(f"{path} {engine} crash", path, body, raises(RuntimeError("boom")))
    case(f"/skills/generate {engine} empty prompt", "/skills/generate", {"auth_json": auth, "prompt": "  ", "engine": engine})
    case(f"/skills/assist {engine} no messages", "/skills/assist",
         {"auth_json": auth, "engine": engine, "messages": [], "skill": {}})
    case(f"/projects/assist {engine} empty slug", "/projects/assist",
         {"auth_json": auth, "engine": engine, "slug": " ", "project": {"a": 1}})
    case(f"/projects/assist {engine} empty project", "/projects/assist",
         {"auth_json": auth, "engine": engine, "slug": "crane", "project": {}})
case("/skills/generate unknown engine", "/skills/generate", {"auth_json": CODEX_AUTH, "prompt": "x", "engine": "gpt"})
case("/skills/generate claude without token", "/skills/generate", {"auth_json": {}, "prompt": "x", "engine": "claude"})
case("/skills/generate codex without token", "/skills/generate", {"auth_json": {}, "prompt": "x"})
case("/skills/generate grok without scope", "/skills/generate", {"auth_json": {}, "prompt": "x", "engine": "grok"})
case("/skills/generate kimi without credential", "/skills/generate", {"auth_json": {}, "prompt": "x", "engine": "kimi"})
case("/skills/generate no secret", "/skills/generate", {"auth_json": CODEX_AUTH, "prompt": "x"}, headers=False)

# /exec, Codex
codex_exec = {"auth_json": CODEX_AUTH, "prompt": "Reply PONG.", "timeout_seconds": 5, "model": "gpt-6"}
case("exec codex ok", "/exec", codex_exec, const(proc(CODEX_OK)))
case("exec codex failed turn", "/exec", codex_exec, const(proc(CODEX_FAILED)))
case("exec codex nonzero", "/exec", codex_exec, const(proc(CODEX_FAILED, 1, "stderr text")))
case("exec codex invalid stream", "/exec", codex_exec, const(proc("junk\n" + CODEX_OK)))
case("exec codex empty output", "/exec", codex_exec, const(proc("")))
case("exec codex big prompt", "/exec", {**codex_exec, "prompt": "p" * (runner_app.ARGV_SAFE_BYTES + 5)}, const(proc(CODEX_OK)))
case("exec codex image", "/exec", {**codex_exec, "images": [{"url": PNG_URL}]}, const(proc(CODEX_OK)))
case("exec codex bad image", "/exec", {**codex_exec, "images": [{"url": "data:image/png;base64,AAAA"}]}, const(proc(CODEX_OK)))
case("exec codex empty prompt", "/exec", {**codex_exec, "prompt": "   "})
case("exec codex timeout", "/exec", codex_exec, raises(subprocess.TimeoutExpired("codex", 1)))
case("exec codex native output error", "/exec", codex_exec, raises(NativeOutputError("cut")))
case("exec codex crash", "/exec", codex_exec, raises(RuntimeError("boom")))
case("exec codex web search", "/exec", {**codex_exec, "web_search": {
    "allowed_domains": ["a.test"], "user_location": {"country": "DE", "city": "Köln"}}}, const(proc(CODEX_OK)))
case("exec codex web search max_uses refused", "/exec", {**codex_exec, "web_search": {"max_uses": 1}})
case("exec codex no token", "/exec", {**codex_exec, "auth_json": {}})
case("exec invalid temperature", "/exec", {**codex_exec, "temperature": 9})
case("exec no secret", "/exec", codex_exec, headers=False)

# /exec, Claude
claude_exec = {"auth_json": CLAUDE_OAUTH, "engine": "claude", "prompt": "user: hi", "timeout_seconds": 5,
               "model": "claude-opus-5-5", "system": "Be brief.", "max_tokens": 50, "builtin_tools": False}
case("exec claude ok", "/exec", claude_exec, const(proc(claude_json())))
case("exec claude ok, plain", "/exec", {"auth_json": CLAUDE_OAUTH, "engine": "claude", "prompt": "hi"}, const(proc(claude_json())))
case("exec claude verbose list", "/exec", claude_exec, const(proc(json.dumps([
    {"type": "user", "message": {"content": "q"}},
    {"type": "assistant", "message": {"content": [{"type": "text", "text": "first"}, {"type": "thinking"}]}},
    {"type": "assistant", "message": {"content": [{"type": "text", "text": "second"}]}},
    {"type": "result", "result": "second", "usage": {}, "stop_reason": "max_tokens"},
]))))
case("exec claude application error", "/exec", claude_exec, const(proc(claude_json("overloaded", is_error=True))))
case("exec claude nonzero", "/exec", claude_exec, const(proc(claude_json("partial"), 1, "stderr text")))
case("exec claude nonzero no output", "/exec", claude_exec, const(proc("", 1, "")))
case("exec claude not json", "/exec", claude_exec, const(proc("hello")))
case("exec claude json without result", "/exec", claude_exec, const(proc('{"type":"result"}')))
case("exec claude big prompt and system", "/exec",
     {**claude_exec, "prompt": "p" * (runner_app.ARGV_SAFE_BYTES + 5), "system": "s" * (runner_app.ARGV_SAFE_BYTES + 5)},
     const(proc(claude_json())))
case("exec claude image", "/exec", {**claude_exec, "images": [{"url": PNG_URL}]}, const(proc(claude_json())))
case("exec claude slash command", "/exec", {**claude_exec, "prompt": "/context"}, const(proc(claude_json())))
case("exec claude timeout", "/exec", claude_exec, raises(subprocess.TimeoutExpired("claude", 1)))
case("exec claude native output error", "/exec", claude_exec, raises(NativeOutputError("cut")))
case("exec claude no token", "/exec", {**claude_exec, "auth_json": {}})
case("exec claude api key", "/exec", {**claude_exec, "auth_json": CLAUDE_KEY}, const(proc(claude_json())))

STREAM_STOP = "".join(json.dumps(line) + "\n" for line in [
    {"type": "stream_event", "event": {"type": "content_block_start", "content_block": {"type": "text", "text": ""}}},
    {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {
        "type": "text_delta", "text": "answer<tool_result_x>made up"}}},
])


def stop_run(cmd, kwargs):
    assert kwargs["stop_when"](STREAM_STOP.encode()) is True
    return proc(STREAM_STOP, 0, "", stopped_early=True)


case("exec claude stops at a stop text", "/exec", {**claude_exec, "stop_texts": ["<tool_result_x"]}, stop_run)
case("exec claude call tags without a stop", "/exec",
     {**claude_exec, "call_tags": [["<c>", "</c>"], ["bad"]], "end_texts": ["</c>"], "quoted_tags": [["<q>", "</q>"]]},
     const(proc(claude_json())))


def fixture(name):
    with open(os.path.join(os.path.dirname(__file__), "fixtures", "websearch", name), encoding="utf-8") as handle:
        return handle.read()


web = {**claude_exec, "web_search": {"max_uses": 1, "allowed_domains": ["a.test"]}}
case("exec claude web search ok", "/exec", web,
     const(proc(fixture("claude-2.1.332-web-search-max-uses.stream.jsonl"))))
case("exec claude web search nonzero", "/exec", web, const(proc("", 1, "search failed")))
case("exec claude web search not a stream", "/exec", web, const(proc("x")))
case("exec claude web search big system", "/exec",
     {**web, "system": "s" * (runner_app.ARGV_SAFE_BYTES + 5)}, const(proc("", 1, "x")))
case("exec claude web search with images", "/exec", {**web, "images": [{"url": PNG_URL}]}, const(proc("", 1, "x")))
case("exec claude web search slash command", "/exec", {**web, "prompt": "/context"},
     const(proc(fixture("claude-2.1.332-web-search-max-uses.stream.jsonl"))))
case("exec claude web search bad policy", "/exec", {**claude_exec, "web_search": {"max_uses": "many"}})

# /exec, Grok and Kimi
for engine in ("grok", "kimi"):
    exec_body = {"auth_json": AUTH[engine], "engine": engine, "prompt": "-literal", "timeout_seconds": 5, "system": "Only text"}
    if engine == "kimi":
        exec_body["model"] = "k3.1-pro"
    native = wrap(engine, "ok") if engine == "kimi" else json.dumps({
        "text": "ok", "stopReason": "end_turn",
        "usage": {"input_tokens": 1, "output_tokens": 2, "cache_read_input_tokens": 0,
                  "cache_creation_input_tokens": 0}})
    case(f"exec {engine} ok", "/exec", exec_body, const(proc(native)))
    case(f"exec {engine} slash command", "/exec", {**exec_body, "prompt": "/context"}, const(proc(native)))
    case(f"exec {engine} nonzero", "/exec", exec_body, const(proc("bad", 1, "stderr")))
    case(f"exec {engine} unexpected format", "/exec", exec_body, const(proc("not json")))
    case(f"exec {engine} control refused", "/exec", {**exec_body, "temperature": 0.5, "top_k": 3})
    case(f"exec {engine} images refused", "/exec", {**exec_body, "images": [{"url": PNG_URL}]})
    case(f"exec {engine} web_search refused", "/exec", {**exec_body, "web_search": {}})
    case(f"exec {engine} timeout", "/exec", exec_body, raises(subprocess.TimeoutExpired(engine, 1)))
    case(f"exec {engine} no credential", "/exec", {**exec_body, "auth_json": {}})


# --- the harness -----------------------------------------------------------

def _scrub(value, parent):
    """Make a transcript independent of temp names, host paths and timing."""
    if isinstance(value, str):
        value = value.replace(parent + "/", "<parent>/") if parent else value
        value = re.sub(r"<parent>/[^/\s\"']+", "<home>", value)
        return re.sub(r"^/(?:[^/\s]+/)*(claude|codex|grok|kimi)$", r"<\1>", value)
    if isinstance(value, list):
        return [_scrub(item, parent) for item in value]
    if isinstance(value, dict):
        return {
            _scrub(key, parent): ("<int>" if key == "latency_ms" and isinstance(item, int) else _scrub(item, parent))
            for key, item in value.items()
        }
    return value


def _cut(text, parent):
    """Long text as its length and head, measured after the home parent is
    replaced: the parent's length differs per TMPDIR."""
    text = _scrub(text, parent)
    return text if len(text) < 300 else {"chars": len(text), "head": text[:40]}


def _file(path, parent):
    try:
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return _cut(text, parent)


def _host_neutral(arg):
    """An argument with this host's interpreter and checkout replaced.

    The web search hook command embeds both, so its length would differ per machine.
    Home paths are replaced by _cut and _scrub.
    """
    if not isinstance(arg, str):
        return arg
    runner_dir = os.path.dirname(os.path.abspath(__file__))
    return arg.replace(sys.executable, "<python>").replace(runner_dir + "/", "<runner>/")


def _launch_record(cmd, kwargs, parent):
    env = kwargs.get("env") or {}
    home = env.get("HOME")
    neutral = [_host_neutral(arg) for arg in cmd]
    record = {
        "cmd": [_cut(arg, parent) for arg in neutral],
        "kwargs": sorted(key for key in kwargs if key not in ("env",)),
        "cwd": kwargs.get("cwd"),
        "env": dict(sorted(env.items())),
        "home": sorted(os.listdir(home)) if home and os.path.isdir(home) else None,
    }
    if kwargs.get("stdin_path"):
        record["stdin"] = _file(kwargs["stdin_path"], parent)
    if home:
        record["files"] = {name: _file(os.path.join(home, name), parent)
                           for name in (".claude/.credentials.json", ".codex/auth.json")
                           if os.path.exists(os.path.join(home, name))}
    # Files the command line points at (system prompt, prompt file, images).
    record["argfiles"] = {arg: _file(arg, parent) for arg in cmd
                          if isinstance(arg, str) and home and arg.startswith(home) and os.path.isfile(arg)
                          and not arg.endswith((".png", ".jpg", ".webp"))}
    return record


def _run_case(item, parent, monkeypatch):
    log: list = []

    def fake_launch(cmd, **kwargs):
        record = _launch_record(cmd, kwargs, parent)
        if "--version" in cmd:
            engine = next(name for name in VERSIONS if os.path.basename(cmd[0]).startswith(name))
            record["version"] = True
            log.append(record)
            return proc(VERSIONS[engine])
        log.append(record)
        outcome = item["run"](cmd, kwargs) if item["run"] else proc("unexpected launch", 1)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def fake_get(url, **kwargs):
        log.append({"http": url, "params": kwargs.get("params"), "headers": kwargs.get("headers"),
                    "timeout": kwargs.get("timeout")})
        return item["http"](url, kwargs)

    with ExitStack() as stack:
        for name in ("app", "claude", "codex", "engines", "assist", "grok", "kimi", "chatty"):
            module = sys.modules.get(name)
            if module is not None and hasattr(module, "run_prompt_process"):
                stack.enter_context(patch.object(module, "run_prompt_process", fake_launch))
        stack.enter_context(patch("httpx.get", fake_get))
        client = TestClient(runner_app.app, raise_server_exceptions=False)
        headers = {"x-runner-auth": SECRET} if item["headers"] else {}
        if item["method"] == "GET":
            response = client.get(item["path"], headers=headers)
        else:
            response = client.post(item["path"], json=item["body"], headers=headers)
    try:
        body = response.json()
    except ValueError:
        body = response.text
    return {
        "request": {"method": item["method"], "path": item["path"], "body": item["body"], "secret": item["headers"]},
        "status": response.status_code,
        "body": body,
        "launches": log,
    }


def _transcript():
    with tempfile.TemporaryDirectory(prefix="golden-parent-") as parent, pytest.MonkeyPatch.context() as monkeypatch:
        for key in ("LC_ALL", "LC_CTYPE", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "TZ",
                    "CODEX_SYNC_BASE_URL", "RUNNER_CODEX_PROBE_MODEL"):
            monkeypatch.delenv(key, raising=False)
        monkeypatch.setenv("PATH", "/usr/local/bin:/usr/bin")
        monkeypatch.setenv("LANG", "C.UTF-8")
        monkeypatch.setattr(runner_app, "RUNNER_SHARED_SECRET", SECRET)
        # The home parent lives in one module before and another after a move.
        for name in ("app", "engine_env", "engines", "claude", "codex", "assist"):
            module = sys.modules.get(name)
            if module is not None and hasattr(module, "RUNNER_HOME_PARENT"):
                monkeypatch.setattr(module, "RUNNER_HOME_PARENT", parent)
        out = {}
        for item in CASES:
            transcript = _scrub(_run_case(item, parent, monkeypatch), parent)
            assert item["name"] not in out, item["name"]
            out[item["name"]] = transcript
            leftovers = os.listdir(parent)
            assert leftovers == [], f"{item['name']} left {leftovers} behind"
        return out


def test_endpoints_answer_byte_for_byte_as_recorded():
    actual = json.loads(json.dumps(_transcript()))
    if os.environ.get("RUNNER_GOLDEN_WRITE") == "1":
        os.makedirs(os.path.dirname(GOLDEN), exist_ok=True)
        with open(GOLDEN, "w", encoding="utf-8") as handle:
            # One line per endpoint case, so a changed answer is one changed line.
            handle.write("{\n" + ",\n".join(
                f"{json.dumps(name)}: {json.dumps(actual[name], sort_keys=True, ensure_ascii=False)}"
                for name in sorted(actual)) + "\n}\n")
    with open(GOLDEN, encoding="utf-8") as handle:
        recorded = json.load(handle)
    assert sorted(actual) == sorted(recorded)
    for name in recorded:
        assert actual[name] == recorded[name], name
