"""The auth-login sidecar against recorded CLI transcripts.

`fixtures/login/` holds the genuine pre-authentication output of the pinned
CLIs (`claude` 2.1.332, `codex` 0.174.0), recorded up to the point where each
waits for the operator and then killed; no login was completed. Files named
`*.synth.*` are post-authentication lines taken from strings in the same
binaries, because recording them would have meant finishing a real login.
`fixtures/login/README.md` records the provenance. Re-record them whenever a
CLI pin moves (docs/prompts/engine-maintenance.md): a drifted prompt must fail
these tests, not an operator's sign-in.
"""

import ast
import json
import os
import re
import stat
import sys
import tempfile
import textwrap
import time
import unittest
from unittest import mock

from fastapi.testclient import TestClient

import login_adapters
import login_app
from login_adapters import ADAPTERS, CredentialError, UnrecognizedPrompt, sanitize_lines

RUNNER_DIR = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(RUNNER_DIR, "fixtures", "login")
SECRET = "test-login-secret"
HEADERS = {"X-Login-Auth": SECRET}
CLAUDE_URL = "https://claude.ai/oauth/authorize?z-Q2xhdWRlRml4dHVyZU5vdEFSZWFsQ2hhbGxlbmdlMDE"


def fixture(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as fh:
        return fh.read()


class ClaudeTranscriptTests(unittest.TestCase):
    adapter = ADAPTERS["claude"]

    def test_recorded_prompt_yields_the_allowlisted_link_and_asks_for_a_code(self):
        sign_in = self.adapter.recognise(fixture("claude-2.1.332-auth-login.stdout"), "")
        self.assertEqual(sign_in.url, CLAUDE_URL)
        self.assertTrue(sign_in.needs_code)
        self.assertIsNone(sign_in.user_code)

    def test_login_hint_rides_on_the_recorded_link(self):
        sign_in = self.adapter.recognise(fixture("claude-2.1.332-auth-login-email.stdout"), "")
        self.assertEqual(sign_in.url, CLAUDE_URL + "&login_hint=user%40example.invalid")

    def test_partial_output_is_not_yet_a_prompt(self):
        text = fixture("claude-2.1.332-auth-login.stdout")
        for cut in (10, text.index("https"), text.index("Paste")):
            self.assertIsNone(self.adapter.recognise(text[:cut], ""))

    def test_a_link_off_the_allowlist_fails_closed(self):
        text = fixture("claude-2.1.332-auth-login.stdout").replace("https://claude.ai/", "https://claude.ai.evil.example/")
        with self.assertRaises(UnrecognizedPrompt):
            self.adapter.recognise(text, "")

    def test_two_links_fail_closed(self):
        text = fixture("claude-2.1.332-auth-login.stdout").replace(CLAUDE_URL, CLAUDE_URL + "\n" + CLAUDE_URL)
        with self.assertRaises(UnrecognizedPrompt):
            self.adapter.recognise(text, "")

    def test_a_malformed_paste_is_a_problem_the_cli_keeps_waiting_through(self):
        problem = self.adapter.input_problem(fixture("claude-2.1.332-code-shape.synth.stderr"))
        self.assertTrue(problem.startswith("That doesn't look like the full code"))
        self.assertIsNone(self.adapter.input_problem("some unrelated warning\n"))

    def test_a_refused_code_ends_the_attempt_as_code_rejected(self):
        with tempfile.TemporaryDirectory() as home:
            outcome = self.adapter.classify_exit(1, "", fixture("claude-2.1.332-code-refused.synth.stderr"), home)
        self.assertEqual((outcome.state, outcome.code), ("failed", "code_rejected"))

    def test_a_login_the_cli_could_not_save_is_save_failed_not_code_rejected(self):
        stderr = fixture("claude-2.1.332-save-failed.synth.stderr")
        with tempfile.TemporaryDirectory() as home:
            outcome = self.adapter.classify_exit(1, "\n", stderr, home)
        self.assertEqual((outcome.state, outcome.code), ("failed", "save_failed"))
        self.assertIn("Couldn't save your login. Make sure Claude Code can write to its config directory", outcome.message)
        self.assertNotIn("Couldn't log in:", outcome.message)

    def test_the_could_not_confirm_heading_is_save_failed_too_and_the_home_is_redacted(self):
        # 2.1.332 uses this heading when the file write is unconfirmed, and
        # names the sidecar's home in most reasons.
        stderr = fixture("claude-2.1.332-save-failed.synth.stderr").replace(
            "Couldn't save your login. Make sure Claude Code can write to its config directory (~/.claude by default) and its credential store",
            "Couldn't confirm that your login was saved. Claude Code can't write to /logins/login-0123456789abcdef0123456789abcdef/.credentials.json (EACCES)",
        )
        with tempfile.TemporaryDirectory() as home:
            outcome = self.adapter.classify_exit(1, "", stderr, home)
        self.assertEqual(outcome.code, "save_failed")
        self.assertIn("Couldn't confirm that your login was saved.", outcome.message)
        self.assertNotIn("0123456789abcdef", outcome.message)

    def test_a_save_failure_with_a_credential_file_on_disk_is_never_ready(self):
        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, ".credentials.json"), "w") as fh:
                json.dump({"claudeAiOauth": {"accessToken": "a", "refreshToken": "r"}}, fh)
            outcome = self.adapter.classify_exit(1, "", fixture("claude-2.1.332-save-failed.synth.stderr"), home)
        self.assertEqual((outcome.state, outcome.code), ("failed", "save_failed"))

    def test_an_unrelated_failure_stays_provider_error(self):
        with tempfile.TemporaryDirectory() as home:
            outcome = self.adapter.classify_exit(1, "", "Couldn't log in: Request failed with status code 500\n", home)
            refused = self.adapter.classify_exit(1, "", fixture("claude-2.1.332-code-refused.synth.stderr"), home)
        self.assertEqual((outcome.state, outcome.code), ("failed", "provider_error"))
        self.assertEqual(refused.code, "code_rejected")

    def test_exit_zero_without_a_credential_file_is_not_ready(self):
        with tempfile.TemporaryDirectory() as home:
            outcome = self.adapter.classify_exit(0, fixture("claude-2.1.332-success.synth.stdout"), "", home)
        self.assertEqual((outcome.state, outcome.code), ("failed", "credential_missing"))

    def test_collect_builds_the_clx_enroll_envelope(self):
        oauth = {"accessToken": "sk-ant-oat01-a", "refreshToken": "sk-ant-ort01-r", "expiresAt": 1, "tokenAccount": {"emailAddress": "op@example.com"}}
        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, ".credentials.json"), "w") as fh:
                json.dump({"claudeAiOauth": oauth, "mcpOAuth": {"x": 1}}, fh)
            auth = self.adapter.collect(home)
            self.assertEqual(self.adapter.classify_exit(0, "", "", home).state, "ready")
        self.assertEqual(set(auth), {"claudeAiOauth", "last_refresh"})
        self.assertEqual(auth["claudeAiOauth"], oauth)
        self.assertRegex(auth["last_refresh"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$")
        self.assertEqual(self.adapter.identity(auth), "op@example.com")

    def test_collect_refuses_a_login_without_refresh_token(self):
        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, ".credentials.json"), "w") as fh:
                json.dump({"claudeAiOauth": {"accessToken": "a"}}, fh)
            with self.assertRaises(CredentialError):
                self.adapter.collect(home)

    def test_login_hint_validation(self):
        self.assertEqual(self.adapter.validate_hint("op.name+fleet@example.co.uk"), "op.name+fleet@example.co.uk")
        self.assertIsNone(self.adapter.validate_hint(None))
        for bad in ("-x@example.com", "a b@example.com", "no-at-sign", "x@" + "a" * 260 + ".com", "x@example.com\n", "--email"):
            with self.assertRaises(ValueError, msg=bad):
                self.adapter.validate_hint(bad)

    def test_argv_and_env(self):
        self.assertEqual(self.adapter.argv("claude", None), ["claude", "auth", "login", "--claudeai"])
        self.assertEqual(self.adapter.argv("claude", "a@example.com"), ["claude", "auth", "login", "--claudeai", "--email", "a@example.com"])
        with mock.patch.dict(os.environ, {"LOGIN_SHARED_SECRET": "leak", "ANTHROPIC_API_KEY": "leak"}):
            env = self.adapter.env("/logins/login-x")
        self.assertNotIn("leak", env.values())
        self.assertEqual(env["CLAUDE_CONFIG_DIR"], "/logins/login-x")
        self.assertEqual(env["HOME"], "/logins/login-x")
        self.assertEqual(env["BROWSER"], "/bin/true")


class CodexTranscriptTests(unittest.TestCase):
    adapter = ADAPTERS["codex"]

    def test_recorded_prompt_yields_link_code_and_expiry_through_ansi(self):
        # The recorded stderr was empty (the sidecar's home is not under /tmp).
        sign_in = self.adapter.recognise(fixture("codex-0.174.0-device-auth.stdout"), "")
        self.assertEqual(sign_in.url, "https://auth.openai.com/codex/device")
        self.assertEqual(sign_in.user_code, "QX7P-K2M9D")
        self.assertFalse(sign_in.needs_code)
        self.assertEqual(sign_in.code_expires_in, 900)

    def test_a_code_split_across_reads_is_not_yet_a_prompt(self):
        text = fixture("codex-0.174.0-device-auth.stdout")
        cut = text.index("QX7P") + 3
        self.assertIsNone(self.adapter.recognise(text[:cut], ""))
        self.assertIsNone(self.adapter.recognise(text[: text.index("2. Enter")], ""))

    def test_an_unexpected_code_shape_fails_closed(self):
        text = fixture("codex-0.174.0-device-auth.stdout").replace("QX7P-K2M9D", "qx7p k2m9d")
        with self.assertRaises(UnrecognizedPrompt):
            self.adapter.recognise(text, "")

    def test_a_device_link_off_the_allowlist_fails_closed(self):
        text = fixture("codex-0.174.0-device-auth.stdout").replace("auth.openai.com/codex/device", "auth.openai.com.evil.example/codex/device")
        with self.assertRaises(UnrecognizedPrompt):
            self.adapter.recognise(text, "")

    def test_device_login_disabled_surfaces_the_provider_message(self):
        # The binary's text is lower-case behind "Error logging in: ".
        stderr = fixture("codex-0.174.0-device-disabled.synth.stderr")
        self.assertTrue(stderr.startswith("Error logging in: device code login is not enabled"))
        outcome = self.adapter.fatal_before_prompt("", stderr)
        self.assertEqual((outcome.state, outcome.code), ("failed", "provider_error"))
        self.assertIn("not enabled", outcome.message)

    def test_the_cli_own_device_timeout_is_expired(self):
        with tempfile.TemporaryDirectory() as home:
            outcome = self.adapter.classify_exit(1, fixture("codex-0.174.0-device-auth.stdout"), fixture("codex-0.174.0-device-timeout.synth.stderr"), home)
        self.assertEqual((outcome.state, outcome.code), ("expired", "expired"))

    def test_collect_returns_auth_json_as_is(self):
        claims = json.dumps({"email": "op@example.com"}).encode()
        import base64

        id_token = "h." + base64.urlsafe_b64encode(claims).decode().rstrip("=") + ".s"
        doc = {"OPENAI_API_KEY": None, "tokens": {"id_token": id_token, "access_token": "a", "refresh_token": "r", "account_id": "acc"}, "last_refresh": "2026-11-28T00:00:00Z"}
        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "auth.json"), "w") as fh:
                json.dump(doc, fh)
            self.assertEqual(self.adapter.collect(home), doc)
        self.assertEqual(self.adapter.identity(doc), "op@example.com")

    def test_argv_env_and_hint(self):
        self.assertEqual(self.adapter.argv("codex", None), ["codex", "login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'])
        self.assertEqual(self.adapter.env("/h")["CODEX_HOME"], "/h")
        with self.assertRaises(ValueError):
            self.adapter.validate_hint("a@example.com")


class AllowlistAndSanitizerTests(unittest.TestCase):
    def test_allowlist_edges(self):
        claude = ADAPTERS["claude"]
        self.assertTrue(claude.allowed_url("https://claude.ai/oauth/authorize?x=1"))
        self.assertTrue(claude.allowed_url("https://platform.claude.com/oauth/authorize?x=1"))
        for bad in (
            "http://claude.ai/oauth/authorize",
            "https://user@claude.ai/oauth/authorize",
            "https://claude.ai:8443/oauth/authorize",
            "https://claude.ai/oauth/authorizeX",
            "https://evil.example/oauth/authorize",
            "https://claude.ai.evil.example/oauth/authorize",
            "javascript:alert(1)",
        ):
            self.assertFalse(claude.allowed_url(bad), bad)

    def test_unavailable_engines_report_why(self):
        for engine in ("grok", "kimi"):
            self.assertFalse(ADAPTERS[engine].available)
            self.assertEqual(ADAPTERS[engine].reason, "not_available_yet")

    def test_transcript_keeps_link_and_code_and_strips_everything_token_like(self):
        text = (
            "\x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n"
            "   QX7P-K2M9D\n"
            "debug: token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl\n"
            "refresh sk-ant-ort01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n"
            "see https://evil.example/collect?code=abc\n"
            "home /logins/login-0123456789abcdef0123456789abcdef\n"
        )
        lines = sanitize_lines(text, ("https://auth.openai.com/codex/device", "QX7P-K2M9D"))
        joined = "\n".join(lines)
        self.assertIn("https://auth.openai.com/codex/device", joined)
        self.assertIn("QX7P-K2M9D", joined)
        self.assertNotIn("eyJ", joined)
        self.assertNotIn("sk-ant", joined)
        self.assertNotIn("evil.example", joined)
        self.assertNotIn("0123456789abcdef", joined)
        self.assertNotIn("\x1b", joined)

    def test_recorded_claude_transcript_survives_sanitizing_with_its_link(self):
        lines = sanitize_lines(fixture("claude-2.1.332-auth-login.stdout"), (CLAUDE_URL,))
        self.assertIn(CLAUDE_URL, lines)
        # Without the keep-list the same link is not passed through.
        self.assertNotIn(CLAUDE_URL, "\n".join(sanitize_lines(fixture("claude-2.1.332-auth-login.stdout"), ())))


FAKE_CLAUDE = """
import os, sys, time
home = os.environ["CLAUDE_CONFIG_DIR"]
sys.stdout.write(open({fixture!r}).read()); sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if "#" not in line:
        sys.stderr.write("That doesn't look like the full code. Copy all of it, including the # in the middle.\\n")
        sys.stderr.flush()
        continue
    if line == "refused#state":
        sys.stderr.write({refused!r}); sys.exit(1)
    if line == "unsaved#state":
        with open(os.path.join(home, ".credentials.json"), "w") as fh:
            fh.write('{{"claudeAiOauth": {{"accessToken": "acc", "refreshToken": "ref", "expiresAt": 1}}}}')
        sys.stdout.write("\\n"); sys.stderr.write({unsaved!r}); sys.exit(1)
    with open(os.path.join(home, ".credentials.json"), "w") as fh:
        fh.write('{{"claudeAiOauth": {{"accessToken": "acc", "refreshToken": "ref", "expiresAt": 1}}}}')
    print("Login successful.")
    sys.exit(0)
time.sleep(60)
"""

FAKE_CODEX = """
import os, sys, time
home = os.environ["CODEX_HOME"]
sys.stdout.write(open({fixture!r}).read()); sys.stdout.flush()
time.sleep({delay})
with open(os.path.join(home, "auth.json"), "w") as fh:
    fh.write('{{"tokens": {{"access_token": "a", "refresh_token": "r"}}, "last_refresh": "2026-11-28T00:00:00Z"}}')
print("Successfully logged in")
"""

FAKE_STDERR_EXIT = """
import sys
sys.stderr.write(open({fixture!r}).read()); sys.exit(1)
"""

FAKE_GARBAGE = """
import sys, time
print("Welcome! Something new happened, please press any key")
sys.stdout.flush()
time.sleep({sleep})
"""


class SidecarTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.parent = os.path.join(self.tmp.name, "logins")
        os.mkdir(self.parent, 0o700)
        self.bins = os.path.join(self.tmp.name, "bin")
        os.mkdir(self.bins)
        patches = [
            mock.patch.object(login_app, "LOGIN_HOME_PARENT", self.parent),
            mock.patch.dict(os.environ, {"LOGIN_SHARED_SECRET": SECRET}),
            mock.patch.object(ADAPTERS["claude"], "binary", self.fake("claude", FAKE_CLAUDE.format(
                fixture=os.path.join(FIXTURES, "claude-2.1.332-auth-login.stdout"),
                refused=fixture("claude-2.1.332-code-refused.synth.stderr"),
                unsaved=fixture("claude-2.1.332-save-failed.synth.stderr"),
            )), create=True),
            mock.patch.object(ADAPTERS["codex"], "binary", self.fake("codex", FAKE_CODEX.format(
                fixture=os.path.join(FIXTURES, "codex-0.174.0-device-auth.stdout"), delay=0.3,
            )), create=True),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(login_app.REGISTRY.shutdown)
        self.client = TestClient(login_app.app)

    def fake(self, name, body):
        path = os.path.join(self.bins, name)
        with open(path, "w") as fh:
            fh.write(f"#!{sys.executable}\n" + textwrap.dedent(body))
        os.chmod(path, 0o755)
        return path

    def start(self, engine="claude", attempt_id="a" * 32, **extra):
        return self.client.post("/logins", json={"attempt_id": attempt_id, "engine": engine, **extra}, headers=HEADERS)

    def wait_for(self, attempt_id, *states, timeout=10.0):
        deadline = time.monotonic() + timeout
        view = None
        while time.monotonic() < deadline:
            view = self.client.get(f"/logins/{attempt_id}", params={"wait": 1}, headers=HEADERS).json()
            if view["state"] in states:
                return view
        self.fail(f"attempt never reached {states}: {view}")

    def home(self, attempt_id):
        return os.path.join(self.parent, f"login-{attempt_id}")

    def test_claude_sign_in_round_trip(self):
        attempt_id = "a" * 32
        self.assertEqual(self.start(login_hint="op@example.com").status_code, 201)
        mode = stat.S_IMODE(os.stat(self.home(attempt_id)).st_mode)
        self.assertEqual(mode, 0o700)
        view = self.wait_for(attempt_id, "awaiting_user")
        self.assertEqual(view["sign_in"]["url"], CLAUDE_URL)
        self.assertTrue(view["sign_in"]["needs_code"])
        self.assertIn(CLAUDE_URL, view["transcript"])

        # A malformed paste is answered by the CLI, and it keeps waiting.
        self.assertEqual(self.client.post(f"/logins/{attempt_id}/input", json={"line": "nohash"}, headers=HEADERS).status_code, 202)
        view = self.wait_for(attempt_id, "awaiting_user")
        for _ in range(50):
            if view["input_problem"]:
                break
            view = self.client.get(f"/logins/{attempt_id}", params={"wait": 0.2, "since": view["version"]}, headers=HEADERS).json()
        self.assertTrue(view["input_problem"].startswith("That doesn't look like the full code"))

        self.assertEqual(self.client.post(f"/logins/{attempt_id}/input", json={"line": "code#state"}, headers=HEADERS).status_code, 202)
        view = self.wait_for(attempt_id, "ready")
        self.assertIsNotNone(view["retention_deadline_at"])
        self.assertIsNone(view["sign_in"])

        collected = self.client.post(f"/logins/{attempt_id}/collect", headers=HEADERS)
        self.assertEqual(collected.status_code, 200)
        self.assertEqual(collected.headers["cache-control"], "no-store")
        body = collected.json()
        self.assertEqual(body["auth"]["claudeAiOauth"]["refreshToken"], "ref")
        self.assertIn("last_refresh", body["auth"])
        # Collect is repeatable for a retry until the API acknowledges.
        self.assertEqual(self.client.post(f"/logins/{attempt_id}/collect", headers=HEADERS).status_code, 200)
        self.assertTrue(os.path.isdir(self.home(attempt_id)))

        deleted = self.client.delete(f"/logins/{attempt_id}", headers=HEADERS)
        self.assertEqual(deleted.json()["state"], "closed")
        self.assertFalse(os.path.exists(self.home(attempt_id)))
        self.assertEqual(self.client.get(f"/logins/{attempt_id}", headers=HEADERS).status_code, 404)

    def test_wire_shapes_match_the_api_client(self):
        # api/src/services/login-runner-client.ts reads exactly these keys
        # (SidecarAttemptView, SidecarHealth, SidecarCollected); a rename here
        # must move there too.
        view_keys = {
            "attempt_id", "engine", "state", "version", "sign_in", "input_problem", "failure",
            "collected", "created_at", "user_deadline_at", "retention_deadline_at", "transcript",
        }
        attempt_id = "c" * 32
        started = self.start(attempt_id=attempt_id)
        self.assertEqual(set(started.json()), view_keys)
        view = self.wait_for(attempt_id, "awaiting_user")
        self.assertEqual(set(view), view_keys)
        self.assertEqual(set(view["sign_in"]), {"url", "user_code", "needs_code", "code_expires_at"})
        accepted = self.client.post(f"/logins/{attempt_id}/input", json={"line": "code#state"}, headers=HEADERS)
        self.assertEqual(accepted.status_code, 202)
        self.assertEqual(set(accepted.json()), view_keys)
        self.wait_for(attempt_id, "ready")
        collected = self.client.post(f"/logins/{attempt_id}/collect", headers=HEADERS).json()
        self.assertEqual(set(collected), {"attempt_id", "engine", "auth", "identity"})
        self.assertEqual(set(collected["identity"]), {"email"})
        health = self.client.get("/health", headers=HEADERS).json()
        self.assertTrue({"engines", "max_attempts", "secret_configured", "attempts"} <= set(health))
        self.assertTrue({"available", "version"} <= set(health["engines"]["claude"]))
        self.assertEqual(set(self.client.delete(f"/logins/{attempt_id}", headers=HEADERS).json()), {"attempt_id", "state"})
        missing = self.client.get(f"/logins/{attempt_id}", headers=HEADERS)
        self.assertEqual(missing.status_code, 404)
        self.assertEqual(missing.json()["detail"]["code"], "attempt_not_found")

    def test_claude_refused_code_ends_and_wipes(self):
        attempt_id = "b" * 32
        self.start(attempt_id=attempt_id)
        self.wait_for(attempt_id, "awaiting_user")
        self.client.post(f"/logins/{attempt_id}/input", json={"line": "refused#state"}, headers=HEADERS)
        view = self.wait_for(attempt_id, "failed")
        self.assertEqual(view["failure"]["code"], "code_rejected")
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_claude_unsaved_login_ends_as_save_failed_and_wipes(self):
        attempt_id = "9" * 32
        self.start(attempt_id=attempt_id)
        self.wait_for(attempt_id, "awaiting_user")
        self.client.post(f"/logins/{attempt_id}/input", json={"line": "unsaved#state"}, headers=HEADERS)
        view = self.wait_for(attempt_id, "failed")
        self.assertEqual(view["failure"]["code"], "save_failed")
        self.assertIn("Couldn't save your login", view["failure"]["message"])
        self.assertEqual(self.client.post(f"/logins/{attempt_id}/collect", headers=HEADERS).status_code, 409)
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_codex_device_round_trip(self):
        attempt_id = "c" * 32
        self.assertEqual(self.start(engine="codex", attempt_id=attempt_id).status_code, 201)
        view = self.wait_for(attempt_id, "awaiting_user", "ready")
        if view["state"] == "awaiting_user":
            self.assertEqual(view["sign_in"]["user_code"], "QX7P-K2M9D")
            self.assertIsNotNone(view["sign_in"]["code_expires_at"])
            self.assertEqual(self.client.post(f"/logins/{attempt_id}/input", json={"line": "x"}, headers=HEADERS).status_code, 409)
        self.wait_for(attempt_id, "ready")
        body = self.client.post(f"/logins/{attempt_id}/collect", headers=HEADERS).json()
        self.assertEqual(body["auth"]["tokens"]["refresh_token"], "r")
        self.assertEqual(body["auth"]["last_refresh"], "2026-11-28T00:00:00Z")

    def test_codex_device_login_disabled_before_any_prompt_is_provider_error(self):
        fake = self.fake("codex-disabled", FAKE_STDERR_EXIT.format(fixture=os.path.join(FIXTURES, "codex-0.174.0-device-disabled.synth.stderr")))
        with mock.patch.object(ADAPTERS["codex"], "binary", fake):
            attempt_id = "8" * 32
            self.start(engine="codex", attempt_id=attempt_id)
            view = self.wait_for(attempt_id, "failed")
        self.assertEqual(view["failure"]["code"], "provider_error")
        self.assertIn("not enabled", view["failure"]["message"])
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_unrecognized_output_fails_closed_and_wipes(self):
        with mock.patch.object(ADAPTERS["codex"], "binary", self.fake("garbage", FAKE_GARBAGE.format(sleep=0))):
            attempt_id = "d" * 32
            self.start(engine="codex", attempt_id=attempt_id)
            view = self.wait_for(attempt_id, "failed")
        self.assertEqual(view["failure"]["code"], "prompt_unrecognized")
        self.assertIsNone(view["sign_in"])
        self.assertIn("press any key", "\n".join(view["transcript"]))
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_prompt_deadline_kills_a_silent_cli(self):
        with mock.patch.object(ADAPTERS["codex"], "binary", self.fake("silent", FAKE_GARBAGE.format(sleep=60))), \
                mock.patch.object(login_app, "PROMPT_DEADLINE_SECONDS", 0.2):
            attempt_id = "e" * 32
            self.start(engine="codex", attempt_id=attempt_id)
            attempt = login_app.REGISTRY.get(attempt_id)
            time.sleep(0.4)
            login_app.REGISTRY.reap()
        self.assertEqual(attempt.state, "failed")
        self.assertEqual(attempt.failure["code"], "prompt_unrecognized")
        self.assertIsNotNone(attempt.proc.poll())
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_user_deadline_expires_and_kills_the_group(self):
        with mock.patch.object(login_app, "USER_DEADLINE_SECONDS", 1):
            attempt_id = "f" * 32
            self.start(attempt_id=attempt_id)
            self.wait_for(attempt_id, "awaiting_user")
            attempt = login_app.REGISTRY.get(attempt_id)
            time.sleep(1.2)
            login_app.REGISTRY.reap()
        self.assertEqual(attempt.state, "expired")
        self.assertIsNotNone(attempt.proc.poll())
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_retention_window_wipes_an_uncollected_credential(self):
        with mock.patch.object(login_app, "RETENTION_SECONDS", 1):
            attempt_id = "0" * 32
            self.start(engine="codex", attempt_id=attempt_id)
            self.wait_for(attempt_id, "ready")
            time.sleep(1.2)
            login_app.REGISTRY.reap()
        view = self.client.get(f"/logins/{attempt_id}", headers=HEADERS).json()
        self.assertEqual((view["state"], view["failure"]["code"]), ("expired", "retention_expired"))
        self.assertEqual(self.client.post(f"/logins/{attempt_id}/collect", headers=HEADERS).status_code, 409)
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_cancel_kills_and_wipes(self):
        attempt_id = "1" * 32
        self.start(attempt_id=attempt_id)
        self.wait_for(attempt_id, "awaiting_user")
        attempt = login_app.REGISTRY.get(attempt_id)
        self.assertEqual(self.client.delete(f"/logins/{attempt_id}", headers=HEADERS).json()["state"], "cancelled")
        self.assertIsNotNone(attempt.proc.poll())
        self.assertFalse(os.path.exists(self.home(attempt_id)))

    def test_input_validation(self):
        attempt_id = "2" * 32
        self.start(attempt_id=attempt_id)
        self.wait_for(attempt_id, "awaiting_user")
        for line in ("a\nb", "a\x00b", "a\x1bb", "\u2028x", "x" * 4097, "", "   "):
            response = self.client.post(f"/logins/{attempt_id}/input", json={"line": line}, headers=HEADERS)
            self.assertEqual(response.status_code, 422, repr(line))
        self.assertEqual(self.client.post(f"/logins/{attempt_id}/input", json={"line": "a", "extra": 1}, headers=HEADERS).status_code, 422)

    def test_start_validation(self):
        for attempt_id in ("../../etc", "A" * 32, "short", "-" + "a" * 31, "a" * 81):
            self.assertEqual(self.start(attempt_id=attempt_id).status_code, 422, attempt_id)
        self.assertEqual(self.start(engine="grok").json()["detail"]["code"], "engine_unavailable")
        self.assertEqual(self.start(engine="nope").status_code, 422)
        self.assertEqual(self.start(login_hint="--help").json()["detail"]["code"], "login_hint_invalid")
        self.assertEqual(self.start(engine="codex", login_hint="a@example.com").status_code, 422)
        self.assertEqual(self.start(region="eu").status_code, 422)
        self.assertEqual(os.listdir(self.parent), [])

    def test_duplicate_and_capacity(self):
        with mock.patch.object(login_app, "MAX_ATTEMPTS", 1):
            self.assertEqual(self.start(attempt_id="3" * 32).status_code, 201)
            self.assertEqual(self.start(attempt_id="3" * 32).status_code, 409)
            self.assertEqual(self.start(attempt_id="4" * 32).json()["detail"]["code"], "login_capacity")

    def test_secret_guard(self):
        self.assertEqual(self.client.post("/logins", json={}).status_code, 401)
        self.assertEqual(self.client.post("/logins", json={}, headers={"X-Login-Auth": "wrong"}).status_code, 401)
        with mock.patch.dict(os.environ, {"LOGIN_SHARED_SECRET": ""}):
            self.assertEqual(self.client.post("/logins", json={}, headers=HEADERS).status_code, 500)
            # Health stays up so compose and deploy see a running service.
            self.assertEqual(self.client.get("/health").status_code, 200)

    def test_health_reports_availability_and_hides_attempts_without_the_secret(self):
        self.start(attempt_id="5" * 32)
        public = self.client.get("/health").json()
        self.assertNotIn("attempts", public)
        self.assertTrue(public["engines"]["claude"]["available"])
        self.assertTrue(public["engines"]["codex"]["available"])
        self.assertEqual(public["engines"]["grok"], {"available": False, "version": os.getenv("RUNNER_GROK_VERSION") or None, "reason": "not_available_yet"})
        self.assertFalse(public["engines"]["kimi"]["available"])
        private = self.client.get("/health", headers=HEADERS).json()
        self.assertEqual(private["attempts"], ["5" * 32])

    def test_startup_wipe_removes_only_login_homes(self):
        os.mkdir(os.path.join(self.parent, "login-stale"))
        os.mkdir(os.path.join(self.parent, "keep-me"))
        self.assertEqual(login_app.startup_wipe(), 1)
        self.assertEqual(os.listdir(self.parent), ["keep-me"])


class ImageContractTests(unittest.TestCase):
    """The Docker daemon is not part of this suite, so the image is held here."""

    def test_dockerfile_copies_every_local_module_the_sidecar_imports(self):
        with open(os.path.join(RUNNER_DIR, "Dockerfile"), encoding="utf-8") as fh:
            dockerfile = fh.read()
        copy = re.search(r"^COPY --chmod=0644 (.+) /app/$", dockerfile, re.M).group(1).split()
        pending, seen = ["login_app"], set()
        while pending:
            name = pending.pop()
            if name in seen:
                continue
            seen.add(name)
            self.assertIn(f"{name}.py", copy)
            with open(os.path.join(RUNNER_DIR, f"{name}.py"), encoding="utf-8") as fh:
                tree = ast.parse(fh.read())
            for node in ast.walk(tree):
                modules = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module] if isinstance(node, ast.ImportFrom) and node.module else []
                pending += [m for m in modules if os.path.exists(os.path.join(RUNNER_DIR, f"{m}.py"))]
        self.assertIn('python -c "import app, login_app"', dockerfile)

    def test_entrypoint_serves_the_sidecar_in_login_mode(self):
        with open(os.path.join(RUNNER_DIR, "entrypoint.sh"), encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn('if [ "${1:-}" = "login" ]; then\n  exec uvicorn login_app:app', text)

    def test_fixture_provenance_is_recorded(self):
        readme = fixture("README.md")
        for name in os.listdir(FIXTURES):
            if name != "README.md":
                self.assertIn(name, readme)
        self.assertTrue(hasattr(login_adapters, "ADAPTERS"))

    def test_fixtures_are_recorded_with_the_dockerfile_pins(self):
        with open(os.path.join(RUNNER_DIR, "Dockerfile"), encoding="utf-8") as fh:
            dockerfile = fh.read()
        pins = {
            "claude": re.search(r"^ARG CLAUDE_CODE_VERSION=(\S+)$", dockerfile, re.M).group(1),
            "codex": re.search(r"^ARG CODEX_VERSION=(\S+)$", dockerfile, re.M).group(1),
        }
        names = [name for name in os.listdir(FIXTURES) if name != "README.md"]
        for name in names:
            engine, version = re.match(r"^([a-z]+)-(\d+\.\d+\.\d+)-", name).groups()
            self.assertEqual(version, pins[engine], name)
        for engine, adapter in ADAPTERS.items():
            if adapter.available:
                recorded = [n for n in names if n.startswith(f"{engine}-{pins[engine]}-") and ".synth." not in n]
                self.assertTrue(recorded, f"no recorded {engine} {pins[engine]} transcript")


if __name__ == "__main__":
    unittest.main()
