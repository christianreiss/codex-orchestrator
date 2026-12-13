"""What every engine module shares: the private-home settings, the minimal
subprocess environment, and how a failed probe is classified.

Nothing here knows an engine. `claude.py`, `codex.py`, `engines.py`, `assist.py`
and `app.py` read it; it imports none of them.
"""

import os
import re
from typing import Optional

DEFAULT_TIMEOUT = 8.0
RUNNER_HOME_PARENT = os.getenv("RUNNER_HOME_PARENT", "/var/tmp").strip() or "/var/tmp"
MIN_EXEC_TIMEOUT_SECONDS = 1.0
MAX_EXEC_TIMEOUT_SECONDS = 600.0


# Non-secret operational variables that agent subprocesses (codex/claude) may
# legitimately need. The full runner process environment (which contains
# RUNNER_SHARED_SECRET and other operational secrets) is never copied into
# agent subprocesses -- only these allow-listed keys are passed through.
SUBPROCESS_ENV_ALLOWLIST = (
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "TZ",
)


def minimal_subprocess_env() -> dict:
    """Build a minimal env for codex/claude subprocesses (no inherited secrets)."""
    env = {}
    for key in SUBPROCESS_ENV_ALLOWLIST:
        value = os.environ.get(key)
        if value is not None:
            env[key] = value
    return env


def is_definitive_auth_rejection(message: str) -> bool:
    """Classify only credential-specific CLI failures as definitive.

    A CLI subprocess exiting non-zero proves that the probe failed, but not why:
    provider outages, quota/model errors, and local CLI failures all use the same
    exit channel. Keep those failures retryable unless the output explicitly
    identifies an authentication rejection.
    """
    text = " ".join((message or "").lower().split())
    if not text:
        return False
    phrases = (
        "refresh token already used",
        "refresh token has already been used",
        "refresh token was already used",
        "refresh token has been revoked",
        "invalid refresh token",
        "refresh token is invalid",
        "invalid_grant",
        "access token expired",
        "access token has expired",
        "access token has been revoked",
        "oauth token expired",
        "oauth token has expired",
        "oauth session expired",
        "oauth session has expired",
        "oauth session could not be refreshed",
        "failed to refresh oauth session",
        "authentication token is invalid",
        "authentication failed",
        "authentication_error",
        "invalid credentials",
        "credentials are invalid",
        "not logged in",
        "please run /login",
        "please log in",
        "please login",
    )
    if any(phrase in text for phrase in phrases):
        return True
    if "unauthorized" in text:
        return True
    if re.search(r"refresh token.{0,40}used.{0,20}already", text):
        return True
    if re.search(r"refresh token.{0,40}already.{0,20}used", text):
        return True
    return re.search(r"\b(?:api error|http|status|error)\s*[:=]?\s*401\b", text) is not None


USAGE_LIMIT_PHRASE_WINDOW = 32


def is_usage_limit_message(message: str) -> bool:
    """Recognise a subscription usage limit in native CLI output.

    The provider checks the limit only after it authenticated the request, so
    this wording proves the credential works; the account is merely full. Full
    accounts are the normal case in a pool, so their logins must still verify.
    Mirrors `usageLimitText` in wrappers/cxx/internal/agentbus/watchdog_event.go:
    "You've hit your weekly limit · resets …", "You’ve hit your usage limit.",
    the older "Claude AI usage limit reached|<epoch>". A bare "rate limit" or an
    organisation's "spend limit" is not matched.
    """
    text = (message or "").lower().replace("’", "'")
    if not text or "spend limit" in text:
        return False
    if "usage limit reached" in text:
        return True
    rest = text
    while True:
        at = rest.find("hit your ")
        if at < 0:
            return False
        rest = rest[at + len("hit your "):]
        phrase = rest[:USAGE_LIMIT_PHRASE_WINDOW]
        ends = [i for i in (phrase.find("."), phrase.find("\n"), phrase.find("·")) if i >= 0]
        if ends:
            phrase = phrase[: min(ends)]
        if "limit" in phrase:
            return True


def usage_limited_probe_result(result: dict, message: str) -> Optional[dict]:
    """Turn a failed native probe into `ok` + `auth_limited` on a usage limit.

    A definitive authentication rejection always wins over limit wording.
    """
    if is_definitive_auth_rejection(message) or not is_usage_limit_message(message):
        return None
    return {
        **result,
        "status": "ok",
        "definitive": True,
        "auth_limited": True,
        "reason": "the provider accepted the credential but the account is at its usage limit: "
        + message[-200:],
    }


def write_exec_file(home_dir: str, name: str, text: str) -> str:
    """A private file in the exec HOME (removed with it) for a payload too large for argv."""
    path = os.path.join(home_dir, name)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    return path
