import asyncio
import json
import os
import re
import unittest
from unittest.mock import patch

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient

import app as runner_app
import oauth_refresh

asyncio.set_event_loop(asyncio.new_event_loop())

CLAUDE_REFRESH = "fixture-claude-refresh-token-0123456789"
CODEX_REFRESH = "fixture-codex-refresh-token-0123456789"
PROVIDER_SECRET_TEXT = "provider-said-something-with-fixture-claude-refresh-token-0123456789"


def claude_auth(**oauth_overrides):
    oauth = {
        "accessToken": "fixture-claude-access-token-expired",
        "refreshToken": CLAUDE_REFRESH,
        "expiresAt": 1_700_000_000_000,
        "scopes": ["user:inference", "user:profile"],
        "subscriptionType": "max",
        "rateLimitTier": "default_claude_max_20x",
        **oauth_overrides,
    }
    return {
        "claudeAiOauth": oauth,
        "last_refresh": "2026-11-26T08:00:00.000000Z",
        "auths": {"api.anthropic.com": {"token": oauth["accessToken"], "token_type": "bearer"}},
    }


def codex_auth():
    return {
        "auth_mode": "chatgpt",
        "OPENAI_API_KEY": None,
        "tokens": {
            "id_token": "fixture.id.token",
            "access_token": "fixture-codex-access-token-expired",
            "refresh_token": CODEX_REFRESH,
            "account_id": "fixture-account",
        },
        "last_refresh": "2026-11-26T08:00:00.000000Z",
    }


def response(status, body=None, text=None):
    request = httpx.Request("POST", "https://provider.invalid/token")
    if text is not None:
        return httpx.Response(status, text=text, request=request)
    return httpx.Response(status, json=body, request=request)


class OAuthRefreshTest(unittest.TestCase):
    def test_recorded_request_shapes_match_the_pinned_clis(self):
        # The endpoint, client id and body shape were read out of these exact
        # CLI versions. A pin bump must re-check them and update the record.
        with open(os.path.join(os.path.dirname(__file__), "Dockerfile"), encoding="utf-8") as source:
            dockerfile = source.read()
        claude_pin = re.search(r"^ARG CLAUDE_CODE_VERSION=(\S+)$", dockerfile, re.M).group(1)
        codex_pin = re.search(r"^ARG CODEX_VERSION=(\S+)$", dockerfile, re.M).group(1)
        self.assertEqual(claude_pin, oauth_refresh.CLAUDE_REFRESH_SHAPE_VERSION)
        self.assertEqual(codex_pin, oauth_refresh.CODEX_REFRESH_SHAPE_VERSION)
        self.assertIn("oauth_refresh.py", dockerfile)

    def test_claude_refresh_sends_one_cli_shaped_request_and_keeps_the_envelope(self):
        token = {
            "access_token": "fixture-claude-access-token-new",
            "refresh_token": "fixture-claude-refresh-token-new",
            "expires_in": 28800,
            "scope": "user:inference user:profile",
        }
        with patch.object(oauth_refresh.httpx, "post", return_value=response(200, token)) as post:
            result = oauth_refresh.refresh_claude(claude_auth(refreshTokenExpiresAt=1), timeout=3)
        self.assertEqual(1, post.call_count)
        self.assertEqual(oauth_refresh.CLAUDE_TOKEN_URL, post.call_args.args[0])
        self.assertEqual(
            {
                "grant_type": "refresh_token",
                "refresh_token": CLAUDE_REFRESH,
                "client_id": oauth_refresh.CLAUDE_CLIENT_ID,
                "scope": "user:inference user:profile",
            },
            post.call_args.kwargs["json"],
        )
        self.assertIs(False, post.call_args.kwargs["follow_redirects"])
        self.assertEqual(3, post.call_args.kwargs["timeout"])
        self.assertEqual(("ok", "refreshed", True, True), (result["status"], result["outcome"], result["consumed"], result["definitive"]))
        updated = result["updated_auth"]
        oauth = updated["claudeAiOauth"]
        self.assertEqual("fixture-claude-access-token-new", oauth["accessToken"])
        self.assertEqual("fixture-claude-refresh-token-new", oauth["refreshToken"])
        self.assertNotIn("refreshTokenExpiresAt", oauth)
        self.assertEqual("max", oauth["subscriptionType"])
        self.assertEqual("default_claude_max_20x", oauth["rateLimitTier"])
        self.assertGreater(oauth["expiresAt"], 1_700_000_000_000)
        self.assertIn("auths", updated)
        self.assertGreater(updated["last_refresh"], "2026-11-26")
        self.assertNotIn(CLAUDE_REFRESH, result["reason"])

    def test_claude_refresh_without_a_rotated_token_keeps_the_submitted_one(self):
        token = {"access_token": "fixture-claude-access-token-new", "expires_in": 3600, "refresh_token_expires_in": 60}
        with patch.object(oauth_refresh.httpx, "post", return_value=response(200, token)):
            result = oauth_refresh.refresh_claude(claude_auth(refreshTokenExpiresAt=5))
        oauth = result["updated_auth"]["claudeAiOauth"]
        self.assertEqual(CLAUDE_REFRESH, oauth["refreshToken"])
        self.assertEqual(5, oauth["refreshTokenExpiresAt"])

    def test_claude_uses_the_cli_default_scopes_only_without_stored_scopes(self):
        token = {"access_token": "fixture-claude-access-token-new", "expires_in": 3600}
        with patch.object(oauth_refresh.httpx, "post", return_value=response(200, token)) as post:
            oauth_refresh.refresh_claude(claude_auth(scopes=[]))
        self.assertEqual(" ".join(oauth_refresh.CLAUDE_DEFAULT_SCOPES), post.call_args.kwargs["json"]["scope"])

    def test_claude_refuses_inputs_it_must_not_spend(self):
        cases = (
            ("no oauth", {"api_key": "x"}),
            ("no refresh", claude_auth(refreshToken="")),
            ("foreign client", claude_auth(clientId="59637612-477b-4836-a601-b0589eda7704")),
        )
        for label, auth in cases:
            with self.subTest(case=label), patch.object(oauth_refresh.httpx, "post") as post:
                with self.assertRaises(HTTPException) as raised:
                    oauth_refresh.refresh_claude(auth)
                self.assertEqual(400, raised.exception.status_code)
                post.assert_not_called()

    def test_provider_answers_are_classified_without_echoing_the_body(self):
        cases = (
            ("revoked", response(400, {"error": "invalid_grant", "error_description": PROVIDER_SECRET_TEXT}), "invalid_grant", True),
            ("reused", response(400, {"error": "invalid_grant", "error_description": "Refresh token has already been used"}), "rotated_elsewhere", True),
            ("nested reuse", response(401, {"error": {"code": "refresh_token_reused", "message": PROVIDER_SECRET_TEXT}}), "rotated_elsewhere", True),
            ("rate limited", response(429, {"error": "rate_limited"}), "unavailable", False),
            ("declined scope", response(400, {"error": "invalid_scope"}), "unavailable", False),
            ("temporarily unavailable", response(503, {"error": "temporarily_unavailable"}), "unavailable", None),
            ("server error", response(500, {"error": "server_error"}), "unavailable", None),
            ("5xx with a request code", response(500, {"error": "invalid_request"}), "unavailable", None),
            ("gateway page", response(502, text="<html>bad gateway</html>"), "unavailable", None),
            ("unknown 401", response(401, {"error": {"type": "authentication_error", "message": PROVIDER_SECRET_TEXT}}), "unavailable", None),
            ("unreadable 200", response(200, {"access_token": "short"}), "unavailable", True),
        )
        for label, answer, outcome, consumed in cases:
            with self.subTest(case=label), patch.object(oauth_refresh.httpx, "post", return_value=answer):
                result = oauth_refresh.refresh_claude(claude_auth())
            self.assertEqual(outcome, result["outcome"])
            self.assertIs(consumed, result["consumed"])
            self.assertEqual("fail", result["status"])
            self.assertNotIn("updated_auth", result)
            self.assertNotIn(PROVIDER_SECRET_TEXT, json.dumps(result))
            self.assertNotIn(CLAUDE_REFRESH, json.dumps(result))

    def test_transport_failures_say_whether_the_token_may_have_been_sent(self):
        cases = (
            ("connect", httpx.ConnectError("refused"), False),
            ("connect timeout", httpx.ConnectTimeout("slow"), False),
            ("read timeout", httpx.ReadTimeout("slow"), None),
            ("reset", httpx.ReadError("reset"), None),
        )
        for label, error, consumed in cases:
            with self.subTest(case=label), patch.object(oauth_refresh.httpx, "post", side_effect=error):
                result = oauth_refresh.refresh_codex(codex_auth())
            self.assertEqual(("unavailable", False), (result["outcome"], result["reachable"]))
            self.assertIs(consumed, result["consumed"])
            self.assertFalse(result["definitive"])

    def test_codex_refresh_merges_rotated_tokens_into_the_submitted_auth(self):
        token = {"id_token": "fixture.new.id", "access_token": "fixture-codex-access-token-new", "refresh_token": "fixture-codex-refresh-token-new"}
        with patch.object(oauth_refresh.httpx, "post", return_value=response(200, token)) as post:
            result = oauth_refresh.refresh_codex(codex_auth())
        self.assertEqual(1, post.call_count)
        self.assertEqual(oauth_refresh.CODEX_TOKEN_URL, post.call_args.args[0])
        self.assertEqual(
            {
                "client_id": oauth_refresh.CODEX_CLIENT_ID,
                "grant_type": "refresh_token",
                "refresh_token": CODEX_REFRESH,
                "scope": "openid profile email",
            },
            post.call_args.kwargs["json"],
        )
        tokens = result["updated_auth"]["tokens"]
        self.assertEqual("refreshed", result["outcome"])
        self.assertEqual("fixture.new.id", tokens["id_token"])
        self.assertEqual("fixture-codex-refresh-token-new", tokens["refresh_token"])
        self.assertEqual("fixture-account", tokens["account_id"])
        self.assertEqual("chatgpt", result["updated_auth"]["auth_mode"])

    def test_codex_permanent_codes(self):
        cases = (
            ("expired", {"error": {"code": "refresh_token_expired"}}, "invalid_grant"),
            ("invalidated", {"error": {"code": "refresh_token_invalidated"}}, "invalid_grant"),
            ("reused", {"error": "refresh_token_reused"}, "rotated_elsewhere"),
        )
        for label, body, outcome in cases:
            with self.subTest(case=label), patch.object(oauth_refresh.httpx, "post", return_value=response(401, body)):
                self.assertEqual(outcome, oauth_refresh.refresh_codex(codex_auth())["outcome"])

    def test_codex_refuses_api_keys(self):
        with patch.object(oauth_refresh.httpx, "post") as post:
            with self.assertRaises(HTTPException):
                oauth_refresh.refresh_codex({"auth_mode": "apikey", "OPENAI_API_KEY": "sk-x", "tokens": {"refresh_token": "x"}})
        post.assert_not_called()


class RefreshEndpointTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(runner_app.app)
        self._secret = runner_app.RUNNER_SHARED_SECRET
        runner_app.RUNNER_SHARED_SECRET = "runner-secret"

    def tearDown(self):
        runner_app.RUNNER_SHARED_SECRET = self._secret

    def test_refresh_endpoints_require_the_shared_secret_before_spending(self):
        for path, auth in (("/refresh-claude", claude_auth()), ("/refresh-codex", codex_auth())):
            with self.subTest(path=path), patch.object(oauth_refresh.httpx, "post") as post:
                denied = self.client.post(path, json={"auth_json": auth})
                self.assertEqual(401, denied.status_code)
                post.assert_not_called()

    def test_refresh_endpoints_return_the_classified_result(self):
        token = {"access_token": "fixture-claude-access-token-new", "expires_in": 3600}
        with patch.object(oauth_refresh.httpx, "post", return_value=response(200, token)):
            answer = self.client.post(
                "/refresh-claude",
                headers={"X-Runner-Auth": "runner-secret"},
                json={"auth_json": claude_auth(), "timeout_seconds": 4},
            )
        self.assertEqual(200, answer.status_code)
        body = answer.json()
        self.assertEqual(("ok", "refreshed"), (body["status"], body["outcome"]))
        self.assertEqual("fixture-claude-access-token-new", body["updated_auth"]["claudeAiOauth"]["accessToken"])

    def test_refresh_endpoint_rejects_a_payload_without_refresh_material(self):
        with patch.object(oauth_refresh.httpx, "post") as post:
            answer = self.client.post(
                "/refresh-codex",
                headers={"X-Runner-Auth": "runner-secret"},
                json={"auth_json": {"tokens": {"access_token": "x"}}},
            )
        self.assertEqual(400, answer.status_code)
        post.assert_not_called()


if __name__ == "__main__":
    unittest.main()
