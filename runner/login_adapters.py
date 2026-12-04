"""Engine adapters for the `auth-login` sidecar (docs/auth-runner.md).

Each adapter knows exactly one vendor CLI login: the argv, the environment it
runs under, how to recognise the sign-in prompt it prints, how to read the
credential it writes and how to turn that into the upload envelope the API's
canonical store already accepts from hosts.

Recognition fails closed. The sidecar only ever hands the API a URL whose
origin and path are on the engine's allowlist and a user code of the expected
shape; anything else ends the attempt as `prompt_unrecognized` with a
sanitized transcript, so a CLI whose prompt drifted between versions is
noticed by the fixture tests (runner/test_login_adapters.py) instead of being
half-parsed in front of an operator.
"""

from __future__ import annotations

import base64
import json
import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import urlsplit


# The vendor CLIs only ever need these; nothing from the sidecar's own process
# environment (its shared secret above all) reaches a child.
CHILD_PATH = "/usr/local/bin:/usr/bin:/bin"

ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
URL_RE = re.compile(r"https?://[^\s<>\"'`]+")
# Opaque runs long enough to be a token, a code verifier, a key or a path.
TOKENISH_RE = re.compile(r"[A-Za-z0-9_\-+/=.~%:]{24,}")
MAX_TRANSCRIPT_LINES = 60
MAX_TRANSCRIPT_LINE = 300

# Login hints become argv; keep them to a plain address that cannot be read
# as an option.
EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+'][A-Za-z0-9._%+'-]{0,63}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$")


def strip_ansi(text: str) -> str:
    return CONTROL_RE.sub("", ANSI_RE.sub("", text.replace("\r\n", "\n").replace("\r", "\n")))


def now_rfc3339() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


@dataclass(frozen=True)
class SignIn:
    url: str
    user_code: Optional[str]
    needs_code: bool
    code_expires_in: Optional[int]


@dataclass(frozen=True)
class Outcome:
    """How a finished CLI process ended: `ready` or a failure code."""

    state: str  # "ready" | "failed" | "expired"
    code: Optional[str] = None
    message: Optional[str] = None


class LoginAdapter:
    engine = ""
    binary = ""
    available = False
    reason: Optional[str] = None
    accepts_input = False
    # (origin, path prefix) pairs a sign-in URL must match.
    url_allowlist: tuple = ()
    credential_file = ""

    # ----- process ---------------------------------------------------------
    def argv(self, binary: str, login_hint: Optional[str]) -> list:
        raise NotImplementedError

    def env(self, home: str) -> dict:
        return {
            "PATH": CHILD_PATH,
            "HOME": home,
            "TMPDIR": os.path.join(home, "tmp"),
            "LANG": "C.UTF-8",
            "TERM": "dumb",
            "NO_COLOR": "1",
            # Nothing may try to open a browser inside the container.
            "BROWSER": "/bin/true",
        }

    def validate_hint(self, login_hint: Optional[str]) -> Optional[str]:
        if login_hint is None:
            return None
        raise ValueError("login_hint_unsupported")

    # ----- recognition -----------------------------------------------------
    def allowed_url(self, url: str) -> bool:
        try:
            parts = urlsplit(url)
        except ValueError:
            return False
        if parts.scheme != "https" or parts.username or parts.password or parts.port:
            return False
        origin = f"{parts.scheme}://{parts.hostname}"
        return any(origin == o and (parts.path == p or parts.path.startswith(p.rstrip("/") + "/")) for o, p in self.url_allowlist)

    def recognise(self, stdout: str, stderr: str) -> Optional[SignIn]:
        """The sign-in prompt, once it is completely printed; otherwise None."""
        raise NotImplementedError

    def fatal_before_prompt(self, stdout: str, stderr: str) -> Optional[Outcome]:
        """A known provider refusal printed before any prompt."""
        return None

    def input_problem(self, stderr_tail: str) -> Optional[str]:
        """The CLI's own complaint about a pasted line, while it keeps waiting."""
        return None

    def classify_exit(self, returncode: int, stdout: str, stderr: str, home: str) -> Outcome:
        if returncode == 0:
            try:
                self.collect(home)
            except CredentialError as exc:
                return Outcome("failed", "credential_missing", str(exc))
            return Outcome("ready")
        return Outcome("failed", "provider_error", last_message(stderr) or last_message(stdout) or "The sign-in ended without a credential.")

    # ----- credential ------------------------------------------------------
    def collect(self, home: str) -> dict:
        raise NotImplementedError

    def identity(self, auth: dict) -> Optional[str]:
        return None


class CredentialError(Exception):
    pass


class UnrecognizedPrompt(Exception):
    """The CLI printed a prompt, but not one this adapter can vouch for."""


def _read_json(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
    except FileNotFoundError:
        raise CredentialError("The CLI wrote no credential file.") from None
    except (OSError, ValueError):
        raise CredentialError("The CLI's credential file is unreadable.") from None
    if not isinstance(doc, dict):
        raise CredentialError("The CLI's credential file is not an object.")
    return doc


def _text(value) -> str:
    return value.strip() if isinstance(value, str) else ""


def last_message(text: str) -> Optional[str]:
    lines = [line for line in sanitize_lines(text, ()) if line.strip()]
    return lines[-1] if lines else None


class ClaudeAdapter(LoginAdapter):
    """`claude auth login --claudeai [--email X]`, manual-redirect paste.

    2.1.332 prints "If the browser didn't open, visit:", the compact sign-in
    link on its own line, then "Paste code here if prompted > " and reads one
    line (`code#state`) from stdin with a non-TTY readline. A line of the wrong
    shape is answered on stderr ("That doesn't look like the full code…") and
    the CLI keeps waiting; a code the server refuses ends the process with 1.
    From 2.1.332 a login the CLI could not save also ends with 1 (stderr
    "Couldn't log in: Couldn't save your login. <reason>, then log in again.")
    instead of claiming "Login successful.".
    """

    engine = "claude"
    binary = "claude"
    available = True
    accepts_input = True
    url_allowlist = (
        ("https://claude.ai", "/oauth/authorize"),
        ("https://platform.claude.com", "/oauth/authorize"),
    )
    credential_file = ".credentials.json"
    PROMPT = "Paste code here"
    VISIT = "If the browser didn't open, visit:"
    PROBLEM_PREFIXES = ("That doesn't look like", "That's a web address", "That looks like a verification code", "That address only works")
    # The two headings of 2.1.332's "Login not saved" error, behind the CLI's
    # own "Couldn't log in: " prefix.
    SAVE_FAILED_PREFIXES = ("Couldn't log in: Couldn't save your login", "Couldn't log in: Couldn't confirm that your login was saved")

    def argv(self, binary, login_hint):
        argv = [binary, "auth", "login", "--claudeai"]
        if login_hint:
            argv += ["--email", login_hint]
        return argv

    def env(self, home):
        env = super().env(home)
        env.update({"CLAUDE_CONFIG_DIR": home, "DISABLE_AUTOUPDATER": "1"})
        return env

    def validate_hint(self, login_hint):
        if login_hint is None:
            return None
        if not isinstance(login_hint, str) or len(login_hint) > 254 or not EMAIL_RE.fullmatch(login_hint):
            raise ValueError("login_hint_invalid")
        return login_hint

    def recognise(self, stdout, stderr):
        text = strip_ansi(stdout)
        if self.VISIT not in text or self.PROMPT not in text:
            return None
        after = text.split(self.VISIT, 1)[1]
        before_prompt = after.split(self.PROMPT, 1)[0]
        urls = URL_RE.findall(before_prompt)
        if len(urls) != 1 or not self.allowed_url(urls[0]):
            raise UnrecognizedPrompt("sign-in link missing or not on the allowlist")
        return SignIn(url=urls[0], user_code=None, needs_code=True, code_expires_in=None)

    def input_problem(self, stderr_tail):
        for line in reversed(strip_ansi(stderr_tail).splitlines()):
            line = line.strip()
            if line.startswith(self.PROBLEM_PREFIXES):
                return sanitize_line(line, ())
        return None

    def classify_exit(self, returncode, stdout, stderr, home):
        if returncode != 0:
            reason = self.save_failure(stderr)
            if reason:
                return Outcome("failed", "save_failed", f"The browser sign-in finished, but Claude Code could not save the login inside the sign-in service. The CLI said: {reason}")
        if returncode != 0 and "wasn't accepted" in strip_ansi(stderr + stdout):
            return Outcome("failed", "code_rejected", "That code wasn't accepted. Start a new sign-in to get a new code.")
        return super().classify_exit(returncode, stdout, stderr, home)

    def save_failure(self, stderr):
        """The CLI's reason when it could not save a finished login, else None."""
        for line in reversed(strip_ansi(stderr).splitlines()):
            line = line.strip()
            if line.startswith(self.SAVE_FAILED_PREFIXES):
                return sanitize_line(line.split(": ", 1)[1], ())
        return None

    def collect(self, home):
        doc = _read_json(os.path.join(home, self.credential_file))
        oauth = doc.get("claudeAiOauth")
        if not isinstance(oauth, dict) or not _text(oauth.get("accessToken")) or not _text(oauth.get("refreshToken")):
            raise CredentialError("The credential file holds no Claude subscription login.")
        # Same envelope as `clx accounts add` (wrappers/cxx/internal/claude/enroll.go).
        return {"claudeAiOauth": oauth, "last_refresh": now_rfc3339()}

    def identity(self, auth):
        account = (auth.get("claudeAiOauth") or {}).get("tokenAccount")
        email = account.get("emailAddress") if isinstance(account, dict) else None
        return email if isinstance(email, str) and EMAIL_RE.fullmatch(email) else None


class CodexAdapter(LoginAdapter):
    """`codex login --device-auth` with a file credential store.

    0.174.0 (unchanged since 0.172.0) prints a welcome banner, "1. Open this link…" with
    https://auth.openai.com/codex/device, then "2. Enter this one-time code
    (expires in 15 minutes)" and the code on the next line, and polls until the
    operator approves. No stdin is read. Failures are one stderr line
    "Error logging in: <reason>" with exit 1; the reasons this adapter names
    are lower-case in the binary ("device code login is not enabled for this
    Codex server…", "device auth timed out after 15 minutes").
    """

    engine = "codex"
    binary = "codex"
    available = True
    url_allowlist = (("https://auth.openai.com", "/codex/device"),)
    credential_file = "auth.json"
    CODE_RE = re.compile(r"^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$")
    CODE_HEADING = "Enter this one-time code"
    EXPIRES_RE = re.compile(r"expires in (\d{1,3}) minutes?")

    def argv(self, binary, login_hint):
        return [binary, "login", "--device-auth", "-c", 'cli_auth_credentials_store="file"']

    def env(self, home):
        env = super().env(home)
        env["CODEX_HOME"] = home
        return env

    def recognise(self, stdout, stderr):
        text = strip_ansi(stdout)
        if self.CODE_HEADING not in text:
            return None
        head, tail = text.split(self.CODE_HEADING, 1)
        # Only complete lines count: a code split across two reads must not
        # look like a malformed one.
        lines = tail.rsplit("\n", 1)[0].split("\n") if "\n" in tail else []
        candidates = [line for line in lines[1:] if line.strip()]
        if not candidates:
            return None
        match = self.CODE_RE.match(candidates[0])
        if not match:
            raise UnrecognizedPrompt("one-time code has an unexpected shape")
        code = match.group(1)
        urls = URL_RE.findall(head)
        if len(urls) != 1 or not self.allowed_url(urls[0]):
            raise UnrecognizedPrompt("device link missing or not on the allowlist")
        expires = self.EXPIRES_RE.search(lines[0] if lines else "")
        return SignIn(url=urls[0], user_code=code, needs_code=False, code_expires_in=int(expires.group(1)) * 60 if expires else None)

    def fatal_before_prompt(self, stdout, stderr):
        text = strip_ansi(stderr + "\n" + stdout).lower()
        if "device code login is not enabled" in text:
            return Outcome("failed", "provider_error", "Device code login is not enabled for this account or workspace. Use Upload instead.")
        return None

    def classify_exit(self, returncode, stdout, stderr, home):
        text = strip_ansi(stderr + "\n" + stdout).lower()
        if returncode != 0 and ("device auth timed out" in text or ("expired" in text and "device" in text)):
            return Outcome("expired", "expired", "The one-time code expired.")
        fatal = self.fatal_before_prompt(stdout, stderr)
        if returncode != 0 and fatal:
            return fatal
        return super().classify_exit(returncode, stdout, stderr, home)

    def collect(self, home):
        doc = _read_json(os.path.join(home, self.credential_file))
        tokens = doc.get("tokens")
        if not isinstance(tokens, dict) or not _text(tokens.get("access_token")) or not _text(tokens.get("refresh_token")):
            raise CredentialError("The credential file holds no ChatGPT login.")
        # Same bytes `cdx` uploads from ~/.codex/auth.json (native last_refresh kept).
        return doc

    def identity(self, auth):
        token = _text((auth.get("tokens") or {}).get("id_token"))
        parts = token.split(".")
        if len(parts) != 3:
            return None
        try:
            claims = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
        except (ValueError, TypeError):
            return None
        email = claims.get("email") if isinstance(claims, dict) else None
        return email if isinstance(email, str) and EMAIL_RE.fullmatch(email) else None


class UnavailableAdapter(LoginAdapter):
    """Grok and Kimi: no attended console login has been observed yet.

    Their device flows may need a TTY or keypress (design decision 8), and
    their stdout shape has never been recorded, so they stay off until a
    recorded fixture and an attended login exist (AGENTS.md, Engine parity).
    """

    available = False
    reason = "not_available_yet"

    def __init__(self, engine, binary):
        self.engine = engine
        self.binary = binary


ADAPTERS = {
    "claude": ClaudeAdapter(),
    "codex": CodexAdapter(),
    "grok": UnavailableAdapter("grok", "grok"),
    "kimi": UnavailableAdapter("kimi", "kimi"),
}


def sanitize_line(line: str, keep: tuple) -> str:
    """One transcript line with only allowlisted links and known codes intact."""
    line = strip_ansi(line).rstrip()
    out = []
    pos = 0
    for match in URL_RE.finditer(line):
        out.append(_redact(line[pos:match.start()], keep))
        out.append(match.group(0) if match.group(0) in keep else "[link removed]")
        pos = match.end()
    out.append(_redact(line[pos:], keep))
    text = "".join(out)
    return text[:MAX_TRANSCRIPT_LINE]


def _redact(segment: str, keep: tuple) -> str:
    return TOKENISH_RE.sub(lambda m: m.group(0) if m.group(0) in keep else "[redacted]", segment)


def sanitize_lines(text: str, keep: tuple) -> list:
    lines = [sanitize_line(line, keep) for line in strip_ansi(text).split("\n")]
    while lines and not lines[-1].strip():
        lines.pop()
    return lines[-MAX_TRANSCRIPT_LINES:]
