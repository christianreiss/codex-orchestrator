"""Deliberate, single-shot OAuth refresh for Claude and Codex logins.

Every other runner path is refresh-incapable by design (see
``claude.probe_credentials`` / ``codex.probe_auth``): the canonical
grant is shared with every host's own CLI, both providers rotate the refresh
token per use, and a replayed spent token gets the whole family revoked
(Anthropic) or locked out (OpenAI). This module is the one exception, and only
the orchestrator's refresh-spend service calls it, after proving no host holds
the grant and while holding a durable per-account spend fence.

Why the token endpoint and not the CLI. The native CLIs refresh as a side
effect of a model call, and neither can be held to one send: Claude Code 2.1.355
first asks for an expanded scope set and, on ``invalid_scope``, sends the same
refresh token a second time with the stored scopes (observed); its
project-scope expansion path refreshes again (read from 2.1.337 and earlier,
not observed). A CLI run also only tells us *that* it failed through
free-text stderr, while the spend fence has to know whether the token was
consumed. So this module sends exactly one request, shaped like the pinned CLI's
own: same endpoint, client id and JSON body (Codex: but for the two fields noted
at its constants), ``maxRedirects: 0``, and for Claude
the stored scopes (the CLI's own fallback request, which a grant always
accepts). The constants below were taken from the pinned CLIs (Claude Code
2.1.355 and Codex 0.180.0, both observed on the wire); re-check them when a pin in the Dockerfile
moves (``test_oauth_refresh.py`` fails until the recorded pins are updated).

Nothing here writes a HOME, logs a token, or echoes a provider body: ``reason``
is always our own sentence, ``error_code`` only a sanitized OAuth error code.
"""

from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Optional

import httpx
from fastapi import HTTPException

#: The CLI versions the request shapes below were taken from.
CLAUDE_REFRESH_SHAPE_VERSION = "2.1.355"
CODEX_REFRESH_SHAPE_VERSION = "0.180.0"

# Claude Code 2.1.355 (re-derived 2026-12-22). Since 2.1.339 the binary is
# compiled ahead of time, so the shape can no longer be read from its source
# text. It was observed instead: the CLI ran offline (no network namespace
# beyond loopback) with a fabricated expired credential, behind a local proxy
# that answered every host itself. 2.1.346 under the same harness sent the
# same requests (bodies, content type and header set; four scenarios): POST
# /v1/oauth/token on platform.claude.com, JSON body
# {grant_type, refresh_token, client_id, scope}; the first request asks for the
# default scope list below, and an invalid_scope answer makes the CLI send the
# same refresh token again with the stored scopes; a 307 is not followed.
# (After a refused refresh 2.1.355 retries one more time than 2.1.346 did, five
# token requests against four, each the same request; that is retry count, not
# request shape.)
CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
# The scope list the CLI's first request asked for, in this order, both with
# stored scopes and without any (2.1.337, 2.1.346 and 2.1.355 alike).
# Used only when a stored credential carries no scopes at all.
CLAUDE_DEFAULT_SCOPES = (
    "user:profile",
    "user:inference",
    "user:sessions:claude_code",
    "user:mcp_servers",
    "user:file_upload",
    "user:plugins",
)

# Codex 0.180.0 (re-derived 2026-12-25): run offline with a fabricated expired
# login and CODEX_REFRESH_TOKEN_URL_OVERRIDE on a loopback endpoint, it POSTs
# the JSON body {client_id, grant_type, refresh_reason, refresh_token}.
# The default endpoint, CLIENT_ID and the request code (codex-rs
# login/src/auth/manager.rs and login/src/oauth/client.rs) are unchanged from
# 0.177.3; client.rs is byte-identical since 0.172.0.
# Two differences from the request below, both older than this pin: the CLI
# sends no `scope`, and its `refresh_reason` (proactive_expiry, scheduled,
# unauthorized_recovery or forced; diagnostics only per its source) is not sent
# here.
CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token"
CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
CODEX_REFRESH_SCOPE = "openid profile email"

DEFAULT_REFRESH_TIMEOUT = 15.0

_ERROR_CODE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_REUSE = re.compile(r"already\s+(?:been\s+)?used|\breused\b|has\s+been\s+used", re.IGNORECASE)
# Codex's own permanent-failure codes (codex-rs classify_refresh_token_failure).
_CODEX_REUSED = {"refresh_token_reused"}
_CODEX_DEAD = {"refresh_token_expired", "refresh_token_invalidated", "invalid_grant"}
# The provider rejected the request itself (4xx) before looking at the grant.
# server_error / temporarily_unavailable and every 5xx stay unknown: a provider
# can fail after it already rotated the grant, and a re-send would be reuse.
_NOT_CONSUMED = {"invalid_scope", "invalid_client", "unauthorized_client", "invalid_request"}


def _now_rfc3339() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _result(
    outcome: str,
    *,
    consumed: Optional[bool],
    reason: str,
    started: float,
    reachable: bool,
    provider_status: Optional[int] = None,
    error_code: Optional[str] = None,
    updated_auth: Optional[dict] = None,
) -> dict:
    result: dict = {
        "status": "ok" if outcome == "refreshed" else "fail",
        "outcome": outcome,
        # True: the base refresh token is spent (rotated or dead). False: the
        # provider provably did not consume it. None: unknown, never re-send.
        "consumed": consumed,
        "definitive": outcome in ("refreshed", "invalid_grant", "rotated_elsewhere"),
        "reachable": reachable,
        "reason": reason,
        "latency_ms": int((time.perf_counter() - started) * 1000),
    }
    if provider_status is not None:
        result["provider_status"] = provider_status
    if error_code:
        result["error_code"] = error_code
    if updated_auth is not None:
        result["updated_auth"] = updated_auth
    return result


def _oauth_error(response: httpx.Response) -> tuple[Optional[str], str]:
    """(sanitized error code, description) from an OAuth or provider error body."""
    try:
        body = response.json()
    except Exception:  # noqa: BLE001 - an HTML gateway page is just "no code"
        return None, ""
    if not isinstance(body, dict):
        return None, ""
    code: object = None
    description: object = body.get("error_description") or body.get("message") or ""
    error = body.get("error")
    if isinstance(error, str):
        code = error
    elif isinstance(error, dict):
        code = error.get("code") or error.get("type")
        description = error.get("message") or description
    if code is None and isinstance(body.get("code"), str):
        code = body["code"]
    text = code if isinstance(code, str) and _ERROR_CODE.match(code) else None
    return text, description if isinstance(description, str) else ""


def _post_once(url: str, body: dict, timeout: float, started: float) -> tuple[Optional[httpx.Response], Optional[dict]]:
    """Send the one request. Returns (response, None) or (None, unavailable result)."""
    try:
        response = httpx.post(
            url,
            json=body,
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            timeout=timeout,
            follow_redirects=False,
        )
        return response, None
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
        # No connection was established: not one request byte left the runner.
        return None, _result(
            "unavailable", consumed=False, reachable=False, started=started,
            reason="could not connect to the provider token endpoint",
        )
    except httpx.TimeoutException:
        return None, _result(
            "unavailable", consumed=None, reachable=False, started=started,
            reason="provider token endpoint timed out after the request was sent; outcome unknown",
        )
    except httpx.HTTPError:
        return None, _result(
            "unavailable", consumed=None, reachable=False, started=started,
            reason="transport failed after the request was sent; outcome unknown",
        )


def _classify_failure(response: httpx.Response, engine: str, started: float) -> dict:
    code, description = _oauth_error(response)
    status = response.status_code
    reused = (code in _CODEX_REUSED) or (code == "invalid_grant" and bool(_REUSE.search(description)))
    if reused:
        return _result(
            "rotated_elsewhere", consumed=True, reachable=True, started=started, provider_status=status, error_code=code,
            reason="provider reports the refresh token was already used",
        )
    if code == "invalid_grant" or (engine == "codex" and code in _CODEX_DEAD):
        # Anthropic answers a bare invalid_grant both for a revoked family and
        # for a reused token; only an explicit reuse wording is told apart.
        return _result(
            "invalid_grant", consumed=True, reachable=True, started=started, provider_status=status, error_code=code,
            reason=f"provider rejected the refresh token ({code})",
        )
    if status == 429 or (status < 500 and code in _NOT_CONSUMED):
        return _result(
            "unavailable", consumed=False, reachable=True, started=started, provider_status=status, error_code=code,
            reason=f"provider declined the refresh request without consuming it (HTTP {status}{', ' + code if code else ''})",
        )
    return _result(
        "unavailable", consumed=None, reachable=True, started=started, provider_status=status, error_code=code,
        reason=f"provider answered HTTP {status}{' (' + code + ')' if code else ''}; outcome unknown",
    )


def _token_body(response: httpx.Response) -> Optional[dict]:
    try:
        body = response.json()
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(body, dict):
        return None
    access = body.get("access_token")
    if not isinstance(access, str) or len(access.strip()) < 8:
        return None
    refresh = body.get("refresh_token")
    if refresh is not None and (not isinstance(refresh, str) or not refresh.strip()):
        return None
    return body


def refresh_claude(auth_json: dict, timeout: Optional[float] = None) -> dict:
    oauth = auth_json.get("claudeAiOauth") if isinstance(auth_json, dict) else None
    if not isinstance(oauth, dict):
        raise HTTPException(status_code=400, detail="claudeAiOauth credentials are required")
    refresh_token = oauth.get("refreshToken")
    if not isinstance(refresh_token, str) or not refresh_token.strip():
        raise HTTPException(status_code=400, detail="no refresh token in auth_json")
    client_id = oauth.get("clientId")
    if client_id is not None and client_id != CLAUDE_CLIENT_ID:
        # A custom/design/chat client grant is not one this fleet logs in with.
        raise HTTPException(status_code=400, detail="unsupported Claude OAuth client")
    scopes = oauth.get("scopes")
    scope_list = [s for s in scopes if isinstance(s, str) and s] if isinstance(scopes, list) else []
    body = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": CLAUDE_CLIENT_ID,
        "scope": " ".join(scope_list or CLAUDE_DEFAULT_SCOPES),
    }
    started = time.perf_counter()
    response, failure = _post_once(CLAUDE_TOKEN_URL, body, timeout or DEFAULT_REFRESH_TIMEOUT, started)
    if failure is not None:
        return failure
    assert response is not None
    if response.status_code != 200:
        return _classify_failure(response, "claude", started)
    token = _token_body(response)
    expires_in = token.get("expires_in") if token else None
    if token is None or not isinstance(expires_in, (int, float)) or isinstance(expires_in, bool) or expires_in <= 0:
        # The provider answered 200, so the submitted token is spent; the
        # replacement could not be read. Never retry this lineage.
        return _result(
            "unavailable", consumed=True, reachable=True, started=started, provider_status=200,
            reason="provider answered the refresh but the replacement was unreadable",
        )
    now_ms = int(time.time() * 1000)
    updated = dict(oauth)
    updated["accessToken"] = token["access_token"]
    if isinstance(token.get("refresh_token"), str):
        updated["refreshToken"] = token["refresh_token"]
        ttl = token.get("refresh_token_expires_in")
        if isinstance(ttl, (int, float)) and not isinstance(ttl, bool) and ttl > 0:
            updated["refreshTokenExpiresAt"] = now_ms + int(ttl * 1000)
        else:
            updated.pop("refreshTokenExpiresAt", None)
    updated["expiresAt"] = now_ms + int(expires_in * 1000)
    if isinstance(token.get("scope"), str) and token["scope"].split():
        updated["scopes"] = token["scope"].split()
    replacement = {**auth_json, "claudeAiOauth": updated, "last_refresh": _now_rfc3339()}
    return _result(
        "refreshed", consumed=True, reachable=True, started=started, provider_status=200,
        reason="refresh token exchanged", updated_auth=replacement,
    )


def refresh_codex(auth_json: dict, timeout: Optional[float] = None) -> dict:
    tokens = auth_json.get("tokens") if isinstance(auth_json, dict) else None
    mode = auth_json.get("auth_mode") if isinstance(auth_json, dict) else None
    if not isinstance(tokens, dict) or mode not in (None, "chatgpt", "chatgptAuthTokens"):
        raise HTTPException(status_code=400, detail="ChatGPT OAuth tokens are required")
    refresh_token = tokens.get("refresh_token")
    if not isinstance(refresh_token, str) or not refresh_token.strip():
        raise HTTPException(status_code=400, detail="no refresh token in auth_json")
    body = {
        "client_id": CODEX_CLIENT_ID,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "scope": CODEX_REFRESH_SCOPE,
    }
    started = time.perf_counter()
    response, failure = _post_once(CODEX_TOKEN_URL, body, timeout or DEFAULT_REFRESH_TIMEOUT, started)
    if failure is not None:
        return failure
    assert response is not None
    if response.status_code != 200:
        return _classify_failure(response, "codex", started)
    token = _token_body(response)
    id_token = token.get("id_token") if token else None
    if token is None or (id_token is not None and (not isinstance(id_token, str) or not id_token.strip())):
        return _result(
            "unavailable", consumed=True, reachable=True, started=started, provider_status=200,
            reason="provider answered the refresh but the replacement was unreadable",
        )
    updated = dict(tokens)
    updated["access_token"] = token["access_token"]
    if isinstance(id_token, str):
        updated["id_token"] = id_token
    if isinstance(token.get("refresh_token"), str):
        updated["refresh_token"] = token["refresh_token"]
    replacement = {**auth_json, "tokens": updated, "last_refresh": _now_rfc3339()}
    return _result(
        "refreshed", consumed=True, reachable=True, started=started, provider_status=200,
        reason="refresh token exchanged", updated_auth=replacement,
    )
