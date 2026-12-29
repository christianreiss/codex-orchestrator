import ast
import asyncio
import base64
import inspect
import os
import json
import re
import shutil
import stat
import subprocess
import tempfile
import typing
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from pydantic import BaseModel

import app as runner_app
import assist  # noqa: F401
import claude  # noqa: F401
import codex  # noqa: F401
import engine_env  # noqa: F401
import engines  # noqa: F401
import launch_stub
from launch_stub import patch_launch  # noqa: F401
import no_tools
from images import ImageLimits

# A one-pixel PNG: the magic-byte check means test fixtures have to be real
# images now, not `b"ABC"` with an image/png label on it.
PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
PNG_DATA_URL = "data:image/png;base64," + base64.b64encode(PNG_BYTES).decode()

# These tests are synchronous, but pytest plugins that happen to be installed in
# the ambient environment run autouse fixtures around every test and some of
# them call asyncio.get_event_loop(). On Python 3.12+ that no longer creates a
# loop implicitly, so every test errors out during setup with "There is no
# current event loop in thread 'MainThread'". Give the main thread a loop.
asyncio.set_event_loop(asyncio.new_event_loop())


class RunnerAppTest(unittest.TestCase):
    def test_codex_exec_reports_stop_only_for_completed_native_reply(self):
        payload = runner_app.ExecRequest(
            auth_json={"tokens": {"access_token": "test-token"}}, prompt="Reply PONG.", timeout_seconds=2,
        )
        started = '{"type":"thread.started","thread_id":"test"}\n{"type":"turn.started"}'
        progress = '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Working..."}}'
        answer = '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"PONG"}}'
        complete = '{"type":"turn.completed","usage":{"input_tokens":4,"output_tokens":2}}'
        failed = '{"type":"turn.failed","error":{"message":"Native response was interrupted"}}'
        cases = (
            ("completed", 0, [started, progress, answer, complete], "ok", "PONG", "stop"),
            ("no terminal", 0, [started, answer], "ok", "PONG", None),
            ("no message", 0, [started, complete], "ok", "", None),
            ("native failure", 0, [started, answer, failed], "fail", "", None),
            ("nonzero exit", 1, [started, answer, complete], "fail", "", None),
            ("invalid stream", 0, [started, answer, "logging text", complete], "fail", "", None),
        )
        for label, code, events, status, output, reason in cases:
            with self.subTest(case=label):
                proc = subprocess.CompletedProcess([], code, stdout="\n".join(events), stderr="")
                with patch_launch(return_value=proc) as launch:
                    result = runner_app._exec_prompt(payload)
                self.assertIn("--json", launch.call_args.args[0])
                self.assertEqual(status, result["status"])
                self.assertEqual(output, result["output"])
                self.assertEqual(reason, result.get("finish_reason"))
                if label == "native failure":
                    self.assertEqual("Native response was interrupted", result["error"])

    def test_claude_exec_moves_large_payloads_off_argv_and_drops_builtin_tools(self):
        big_prompt = "user: " + "x" * (runner_app.ARGV_SAFE_BYTES + 10)
        big_system = "# Tools\n" + "y" * (runner_app.ARGV_SAFE_BYTES + 10)
        seen = {}

        def run(cmd, **kwargs):
            seen["cmd"] = cmd
            with open(kwargs["stdin_path"], encoding="utf-8") as handle:
                seen["stdin"] = handle.read()
            with open(cmd[cmd.index("--system-prompt-file") + 1], encoding="utf-8") as handle:
                seen["system"] = handle.read()
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"result": "ok", "usage": {}}), stderr="")

        payload = runner_app.ExecRequest(
            auth_json={"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}, engine="claude",
            prompt=big_prompt, system=big_system, builtin_tools=False, timeout_seconds=2,
        )
        with patch_launch(side_effect=run):
            result = runner_app._exec_prompt(payload)
        self.assertEqual("ok", result["status"])
        self.assertEqual(big_prompt, seen["stdin"])
        self.assertEqual(big_system, seen["system"])
        self.assertNotIn("--", seen["cmd"])
        self.assertNotIn("--system-prompt", seen["cmd"])
        self.assertEqual("", seen["cmd"][seen["cmd"].index("--tools") + 1])
        self.assertTrue(all(len(arg.encode()) <= runner_app.ARGV_SAFE_BYTES for arg in seen["cmd"]))

    def test_effort_reaches_every_cli_that_has_the_setting(self):
        claude_auth = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
        codex_auth = {"tokens": {"access_token": "tok_test_12345678901234567890"}}
        for engine, auth, extra, expected in (
            ("claude", claude_auth, {}, ["--effort", "max"]),
            ("claude", claude_auth, {"web_search": {}}, ["--effort", "max"]),
            ("codex", codex_auth, {}, ["-c", 'model_reasoning_effort="max"']),
        ):
            for effort in ("max", None):
                seen = []

                def run(cmd, seen=seen, **kwargs):
                    seen.extend(cmd)
                    return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="stop here")

                with self.subTest(engine=engine, extra=extra, effort=effort), patch_launch(side_effect=run):
                    runner_app._exec_prompt(runner_app.ExecRequest(
                        auth_json=auth, engine=engine, prompt="hi", effort=effort, **extra))
                    pairs = [seen[i:i + 2] for i in range(len(seen) - 1)]
                    self.assertEqual(effort is not None, expected in pairs)
                    self.assertEqual(effort is not None, any(
                        arg == "--effort" or arg.startswith("model_reasoning_effort") for arg in seen))

    def test_effort_is_one_plain_word(self):
        for value in ("--model", 'high"', "a b", ""):
            with self.subTest(value=value), self.assertRaises(ValueError):
                runner_app.ExecRequest(auth_json={}, prompt="hi", effort=value)

    def test_small_claude_payload_stays_on_the_command_line(self):
        cmd = claude.build_command("hi", system="be brief", output_format="json")
        self.assertEqual(["--", "hi"], cmd[-2:])
        self.assertIn("--system-prompt", cmd)

    def test_every_claude_turn_runs_without_tools_or_file_mentions(self):
        seen = []

        def run(cmd, **kwargs):
            seen.append((cmd, kwargs["env"]))
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"result": "Banana", "usage": {}}), stderr="")

        auth = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
        with patch_launch(side_effect=run), \
                patch.object(claude, "version", return_value="test"):
            for builtin_tools in (None, True, False):
                runner_app._exec_prompt(runner_app.ExecRequest(
                    auth_json=auth, engine="claude", prompt="hi", builtin_tools=builtin_tools))
            claude.verify(runner_app.VerifyRequest(auth_json=auth))
            env, home, _ = engines.prepare_env(auth, "claude")
            engines.run("draft", env, 5, "claude")
            shutil.rmtree(home)
        self.assertEqual(5, len(seen))
        for cmd, env in seen:
            self.assertEqual("", cmd[cmd.index("--tools") + 1])
            self.assertEqual("", cmd[cmd.index("--setting-sources") + 1])
            self.assertIn("--strict-mcp-config", cmd)
            self.assertEqual(["Read"], json.loads(cmd[cmd.index("--settings") + 1])["permissions"]["deny"])
            self.assertEqual("1", env["CLAUDE_CODE_DISABLE_ATTACHMENTS"])
            # The CLI's exit waits for its telemetry, half a second after the answer.
            self.assertEqual("1", env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"])

    def test_every_codex_turn_runs_without_tools_or_an_execution_environment(self):
        seen = []

        def run(cmd, **kwargs):
            seen.append((cmd, kwargs["env"]))
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="x")

        auth = {"tokens": {"access_token": "test-token"}}
        with patch_launch(side_effect=run), \
                patch.object(codex, "version", return_value="test"), \
                patch.object(no_tools, "_codex_catalog_models", return_value=frozenset({"gpt-6-astra"})):
            for model in ("gpt-6-astra", "gpt-newer"):
                runner_app._exec_prompt(runner_app.ExecRequest(auth_json=auth, prompt="hi", model=model))
            codex.verify(runner_app.VerifyRequest(auth_json=auth))
            env, home, _ = engines.prepare_env(auth, "codex")
            engines.run("draft", env, 5, "codex")
            shutil.rmtree(home)
        for cmd, env in seen:
            settings = cmd[:cmd.index("--")]
            for setting in ("features.shell_tool=false", "features.unified_exec=false", "features.view_image=false",
                            "agents.enabled=false", "analytics.enabled=false", "mcp_servers={}",
                            'web_search="disabled"'):
                self.assertIn(setting, settings)
            self.assertEqual("none", env["CODEX_EXEC_SERVER_URL"])
        # The catalog without tools covers the models of the pinned CLI. The
        # verification probe goes without it.
        self.assertEqual([True, False, False, False],
                         [any(part.startswith("model_catalog_json=") for part in cmd) for cmd, _ in seen])

    def test_claude_exec_sends_images_as_input_instead_of_files_to_read(self):
        png = b"\x89PNG\r\n\x1a\n" + b"pixels"
        seen = {}

        def run(cmd, **kwargs):
            with open(kwargs["stdin_path"], encoding="utf-8") as handle:
                seen.update(cmd=cmd, message=json.loads(handle.read()))
            lines = [{"type": "assistant", "message": {"content": [{"type": "text", "text": "red"}]}},
                     {"type": "result", "result": "red", "usage": {}, "stop_reason": "end_turn"}]
            return subprocess.CompletedProcess(cmd, 0, stdout="\n".join(map(json.dumps, lines)), stderr="")

        data = base64.b64encode(png).decode()
        with patch_launch(side_effect=run):
            result = runner_app._exec_prompt(runner_app.ExecRequest(
                auth_json={"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}, engine="claude",
                prompt="what colour?", images=[{"url": f"data:image/png;base64,{data}"}]))
        self.assertEqual(("ok", "red", "stop"), (result["status"], result["output"], result["finish_reason"]))
        self.assertEqual([
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": data}},
            {"type": "text", "text": "what colour?"},
        ], seen["message"]["message"]["content"])
        self.assertEqual("stream-json", seen["cmd"][seen["cmd"].index("--input-format") + 1])
        self.assertEqual("", seen["cmd"][seen["cmd"].index("--tools") + 1])
        self.assertNotIn("--add-dir", seen["cmd"])
        self.assertNotIn("--", seen["cmd"])
        self.assertIs(True, seen["message"]["client_composed"])

    def test_claude_exec_delivers_a_slash_command_as_text(self):
        # Claude Code answers `/context` itself and swaps `/review` for its own
        # prompt, even in --print mode: the text never reached the model.
        seen = []

        def run(cmd, **kwargs):
            stdin = None
            if kwargs.get("stdin_path"):
                with open(kwargs["stdin_path"], encoding="utf-8") as handle:
                    stdin = handle.read()
            seen.append((cmd, stdin))
            lines = [{"type": "assistant", "message": {"content": [{"type": "text", "text": "Banana"}]}},
                     {"type": "result", "result": "Banana", "usage": {}, "stop_reason": "end_turn"}]
            return subprocess.CompletedProcess(cmd, 0, stdout="\n".join(map(json.dumps, lines)), stderr="")

        auth = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
        with patch_launch(side_effect=run):
            for prompt in ("/context", "  /review this\nplease", "user: /context"):
                result = runner_app._exec_prompt(runner_app.ExecRequest(
                    auth_json=auth, engine="claude", prompt=prompt, timeout_seconds=2))
                self.assertEqual(("ok", "Banana"), (result["status"], result["output"]))
        for (cmd, stdin), text in zip(seen[:2], ("/context", "/review this\nplease")):
            self.assertEqual("stream-json", cmd[cmd.index("--input-format") + 1])
            self.assertNotIn("--", cmd)
            message = json.loads(stdin)
            self.assertIs(True, message["client_composed"])
            self.assertEqual([{"type": "text", "text": text}], message["message"]["content"])
        # Text that does not start with a command keeps the command line.
        cmd, stdin = seen[2]
        self.assertEqual(["--", "user: /context"], cmd[-2:])
        self.assertNotIn("--input-format", cmd)
        self.assertIsNone(stdin)

    def test_claude_web_search_delivers_a_slash_command_as_text(self):
        seen = []

        def run(cmd, **kwargs):
            with open(kwargs["stdin_path"], encoding="utf-8") as handle:
                seen.append((cmd, handle.read()))
            lines = [{"type": "assistant", "message": {"content": [{"type": "text", "text": "Banana"}]}},
                     {"type": "result", "subtype": "success", "result": "Banana", "usage": {}, "stop_reason": "end_turn"}]
            return subprocess.CompletedProcess(cmd, 0, stdout="\n".join(map(json.dumps, lines)), stderr="")

        auth = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
        with patch_launch(side_effect=run):
            for prompt in ("/context", "user: hi"):
                result = runner_app._exec_prompt(runner_app.ExecRequest(
                    auth_json=auth, engine="claude", prompt=prompt, web_search={"max_uses": 1}, timeout_seconds=2))
                self.assertEqual("ok", result["status"])
        cmd, stdin = seen[0]
        self.assertEqual("stream-json", cmd[cmd.index("--input-format") + 1])
        message = json.loads(stdin)
        self.assertIs(True, message["client_composed"])
        self.assertEqual([{"type": "text", "text": "/context"}], message["message"]["content"])
        cmd, stdin = seen[1]
        self.assertNotIn("--input-format", cmd)
        self.assertEqual("user: hi", stdin)

    def test_a_conversation_reaches_claude_as_one_block_per_turn(self):
        parts = ["user: one", "\nassistant: /two @three", "\nuser: four"]
        auth = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
        seen = []

        def run(cmd, **kwargs):
            stdin = None
            if kwargs.get("stdin_path"):
                with open(kwargs["stdin_path"], encoding="utf-8") as handle:
                    stdin = handle.read()
            seen.append((cmd, stdin))
            lines = [{"type": "assistant", "message": {"content": [{"type": "text", "text": "five"}]}},
                     {"type": "result", "subtype": "success", "result": "five", "usage": {
                         "input_tokens": 2, "output_tokens": 3, "cache_read_input_tokens": 50,
                         "cache_creation_input_tokens": 4}, "stop_reason": "end_turn", "ttft_ms": 900}]
            return subprocess.CompletedProcess(cmd, 0, stdout="\n".join(map(json.dumps, lines)), stderr="")

        def ask(**extra):
            with patch_launch(side_effect=run), self.assertLogs("uvicorn.error", level="INFO") as logs:
                result = runner_app._exec_prompt(runner_app.ExecRequest(**{
                    "auth_json": auth, "engine": "claude", "prompt": "".join(parts), "prompt_parts": parts,
                    "timeout_seconds": 2, **extra}))
            self.assertEqual(("ok", "five"), (result["status"], result["output"]))
            return logs.output

        logged = ask()[0]
        for field in ("parts=3", "input=2", "cache_read=50", "cache_write=4", "output=3", "ttft_ms=900"):
            self.assertIn(f" {field}", logged)
        self.assertNotIn("four", logged)
        ask(stop_texts=["<stop"])
        with patch_launch(side_effect=run):
            runner_app._exec_prompt(runner_app.ExecRequest(
                auth_json=auth, engine="claude", prompt="".join(parts), prompt_parts=parts, web_search={}))
        for cmd, stdin in seen:
            message = json.loads(stdin)
            self.assertIs(True, message["client_composed"])
            self.assertEqual([{"type": "text", "text": part} for part in parts], message["message"]["content"])
            self.assertEqual("stream-json", cmd[cmd.index("--input-format") + 1])
        # Text deltas only where somebody reads them.
        self.assertEqual([False, True, False], ["--include-partial-messages" in cmd for cmd, _ in seen])

        # Parts that are not the prompt are never trusted, and one turn needs no split.
        seen.clear()
        ask(prompt_parts=["user: something else"])
        ask(prompt="user: one", prompt_parts=None)
        for cmd, stdin in seen:
            self.assertIsNone(stdin)
            self.assertNotIn("--input-format", cmd)

    def test_claude_exec_logs_each_run_and_the_cli_trace_of_a_cancelled_one(self):
        payload = runner_app.ExecRequest(
            auth_json={"claudeAiOauth": {"accessToken": "test-token"}}, prompt="user: secret words",
            engine="claude", builtin_tools=False, timeout_seconds=2,
        )
        seen = {}

        def cancelled_run(cmd, **kwargs):
            seen["cmd"] = cmd
            # Only the MCP servers of an empty config: no claude.ai connectors.
            self.assertIn("--strict-mcp-config", cmd)
            seen["mcp"] = json.loads(cmd[cmd.index("--mcp-config") + 1])
            debug_file = cmd[cmd.index("--debug-file") + 1]
            with open(debug_file, "w", encoding="utf-8") as handle:
                handle.write("2026-12-06T15:00:53Z [DEBUG] [API REQUEST] /v1/messages x-client-request-id=abc\n")
                handle.write("2026-12-06T15:00:53Z [DEBUG] prompt echo: secret words\n")
                handle.write("2026-12-06T15:03:53Z [DEBUG] Mid-stream 529 before content \u2014 retrying streaming (1/3)\n")
            raise runner_app.ExecCancelled("exec cancelled")

        with patch_launch(side_effect=cancelled_run), \
                patch.object(engines, "prepare_env", side_effect=lambda auth, engine: ({}, tempfile.mkdtemp(), "")), \
                self.assertLogs("uvicorn.error", level="INFO") as logs:
            with self.assertRaises(runner_app.ExecCancelled):
                runner_app._exec_prompt(payload)
        text = "\n".join(logs.output)
        self.assertIn("engine=claude", text)
        self.assertIn("outcome=cancelled", text)
        self.assertEqual({"mcpServers": {}}, seen["mcp"])
        self.assertIn("tool_turn=True", text)
        self.assertIn("[API REQUEST] /v1/messages", text)
        self.assertIn("retrying streaming (1/3)", text)
        self.assertNotIn("secret words", text)

        def quick_run(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({
                "result": "hi", "is_error": False, "stop_reason": "end_turn",
                "duration_ms": 4100, "duration_api_ms": 3900, "num_turns": 1,
            }), stderr="")

        with patch_launch(side_effect=quick_run), \
                patch.object(engines, "prepare_env", side_effect=lambda auth, engine: ({}, tempfile.mkdtemp(), "")), \
                self.assertLogs("uvicorn.error", level="INFO") as logs:
            self.assertEqual("ok", runner_app._exec_prompt(payload)["status"])
        self.assertEqual(1, len(logs.output))
        self.assertIn("outcome=exit", logs.output[0])
        self.assertIn("duration_api_ms=3900", logs.output[0])

    def test_codex_exec_reads_a_large_prompt_from_stdin(self):
        big_prompt = "user: " + "x" * (runner_app.ARGV_SAFE_BYTES + 10)
        seen = {}

        def run(cmd, **kwargs):
            seen["cmd"] = cmd
            with open(kwargs["stdin_path"], encoding="utf-8") as handle:
                seen["stdin"] = handle.read()
            done = "\n".join((
                '{"type":"thread.started","thread_id":"test"}',
                '{"type":"turn.started"}',
                '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"ok"}}',
                '{"type":"turn.completed","usage":{"input_tokens":4,"output_tokens":2}}',
            ))
            return subprocess.CompletedProcess(cmd, 0, stdout=done, stderr="")

        payload = runner_app.ExecRequest(
            auth_json={"tokens": {"access_token": "test-token"}}, prompt=big_prompt, timeout_seconds=2,
        )
        with patch_launch(side_effect=run):
            result = runner_app._exec_prompt(payload)
        self.assertEqual("ok", result["status"])
        self.assertEqual(big_prompt, seen["stdin"])
        self.assertEqual(["--", "-"], seen["cmd"][-2:])

    def test_codex_exec_failure_keeps_provider_error_after_long_banner(self):
        payload = runner_app.ExecRequest(
            auth_json={"tokens": {"access_token": "test-token"}},
            prompt="Reply OK.", model="gpt-6.1-sol", timeout_seconds=2,
        )
        failure = "ERROR: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."
        proc = subprocess.CompletedProcess([], 1, stdout="", stderr="CLI banner\n" * 80 + failure)
        with patch_launch(return_value=proc):
            result = runner_app._exec_prompt(payload)
        self.assertEqual("fail", result["status"])
        self.assertEqual("", result["output"])
        self.assertIn(failure, result["error"])
        self.assertLessEqual(len(result["error"]), 500)

    def test_codex_probe_failure_keeps_provider_error_after_long_banner(self):
        payload = runner_app.VerifyRequest(
            auth_json={"tokens": {"access_token": "test-token"}}, timeout_seconds=2,
        )
        failure = "ERROR: The 'gpt-6-astra' model requires a newer version of Codex."
        proc = subprocess.CompletedProcess([], 1, stdout="", stderr="CLI banner\n" * 80 + failure)
        with patch.object(codex, "run", return_value=(proc, 100)), \
             patch.object(codex, "version", return_value="old"):
            result = codex.verify(payload)
        self.assertEqual("fail", result["status"])
        self.assertFalse(result["definitive"])
        self.assertIn(failure, result["reason"])
        self.assertLessEqual(len(result["reason"]), 400)

    def test_draft_failure_keeps_the_provider_error_after_codex_warnings_and_banner(self):
        # Codex 0.180.0 opens stderr with a warning per deprecated `-c` key, then
        # its banner and the prompt; the provider's error is the last line.
        noise = ("Warning: -c/--config for web_search is deprecated. Use --web-search <MODE>.\n"
                 "Warning: -c/--config for agents.enabled is deprecated. Use --subagents or --no-subagents.\n"
                 + "CLI banner\n" * 80)
        failure = "ERROR: The 'gpt-6-astra' model requires a newer version of Codex."
        payload = assist.SkillGenerateRequest(auth_json={"tokens": {"access_token": "test-token"}}, prompt="Draft it.")
        for label, code, stdout, stderr, last in (
            ("provider error", 1, "", noise + failure, failure),
            ("prose instead of JSON", 0, "I cannot draft this.", noise, "I cannot draft this."),
        ):
            with self.subTest(label), \
                 patch_launch(return_value=subprocess.CompletedProcess([], code, stdout=stdout, stderr=stderr)):
                result = assist.generate_skill(payload)
                self.assertEqual("fail", result["status"])
                self.assertTrue(result["reason"].startswith("Expecting value"), result["reason"])
                self.assertTrue(result["reason"].endswith(last), result["reason"])
                self.assertLessEqual(len(result["reason"]), 600)

    def test_codex_version_probe_is_bounded(self):
        captured = {}

        def timeout_version(cmd, *, env, timeout):
            captured["timeout"] = timeout
            raise subprocess.TimeoutExpired(cmd, timeout)

        original_run = launch_stub.originals()
        launch_stub.install(timeout_version)
        try:
            version = codex.version({"HOME": "/tmp/runner-version-test"})
        finally:
            launch_stub.restore(original_run)

        self.assertEqual("unavailable", version)
        self.assertEqual(5, captured["timeout"])

    def test_build_codex_exec_cmd_places_options_before_prompt(self):
        cmd = codex.build_command(
            "Describe the image.",
            "gpt-6-astra",
            ["/tmp/image-1.png"],
        )

        self.assertEqual(
            [
                "/usr/local/bin/codex",
                "exec",
                "-c",
                'approval_policy="never"',
                *no_tools.CODEX_SWITCHES,
                "--model",
                "gpt-6-astra",
                "--image",
                "/tmp/image-1.png",
                "-s",
                "read-only",
                "--skip-git-repo-check",
                "--",
                "Describe the image.",
            ],
            cmd,
        )

    def test_run_codex_exec_uses_probe_model(self):
        with patch_launch() as run:
            codex.run("Reply Banana if this works.", {"HOME": "/tmp/home"}, 2.0, "gpt-6-astra")

        self.assertEqual(
            [
                "/usr/local/bin/codex",
                "exec",
                "-c",
                'approval_policy="never"',
                *no_tools.CODEX_SWITCHES,
                "--model",
                "gpt-6-astra",
                "-s",
                "read-only",
                "--skip-git-repo-check",
                "--",
                "Reply Banana if this works.",
            ],
            run.call_args.args[0],
        )

    def test_build_codex_exec_cmd_pins_the_pre_0174_approval_policy(self):
        for json_output in (False, True):
            cmd = codex.build_command("-c approval_policy=on-request", None, json_output=json_output)
            sentinel = cmd.index("--")
            self.assertEqual(["-c", 'approval_policy="never"'], cmd[2:4])
            self.assertEqual(1, cmd[:sentinel].count('approval_policy="never"'))
            self.assertEqual(["-s", "read-only"], cmd[sentinel - 3:sentinel - 1])
            self.assertEqual("-c approval_policy=on-request", cmd[-1])

    def test_build_claude_exec_cmd_uses_supported_print_flag(self):
        cmd = claude.build_command("Reply Banana.")

        self.assertEqual([claude.CLI_PATH, "--print", *no_tools.CLAUDE_SWITCHES, "--", "Reply Banana."], cmd)
        self.assertNotIn("--no-input", cmd)

    def test_build_claude_exec_cmd_drops_unsupported_max_tokens_flag(self):
        # Claude Code CLI has no --max-tokens flag; passing it makes the
        # subprocess exit non-zero on every request that sets max_tokens
        # (i.e. virtually every real Anthropic client request) — confirmed
        # live via "error: unknown option '--max-tokens'".
        cmd = claude.build_command("Reply Banana.", max_tokens=512)

        self.assertNotIn("--max-tokens", cmd)
        self.assertEqual([claude.CLI_PATH, "--print", *no_tools.CLAUDE_SWITCHES, "--", "Reply Banana."], cmd)

    def test_build_claude_exec_cmd_appends_output_format_flag(self):
        cmd = claude.build_command("hi", output_format="json")

        self.assertEqual(
            [claude.CLI_PATH, "--print", *no_tools.CLAUDE_SWITCHES,
             "--output-format", "json", "--verbose", "--", "hi"],
            cmd,
        )

    def test_prepare_codex_env_uses_non_tmp_home_and_sets_tmpdir(self):
        env, home_dir, auth_path = codex.prepare_env(
            {"tokens": {"access_token": "tok_test_12345678901234567890"}}
        )

        try:
            self.assertTrue(os.path.isdir(home_dir))
            self.assertFalse(home_dir.startswith("/tmp/"))
            self.assertEqual(home_dir, env["HOME"])
            self.assertTrue(os.path.isfile(auth_path))
            self.assertEqual(os.path.join(home_dir, "tmp"), env["TMPDIR"])
            self.assertEqual(env["TMPDIR"], env["TMP"])
            self.assertEqual(env["TMPDIR"], env["TEMP"])
        finally:
            shutil.rmtree(home_dir, ignore_errors=True)

    def test_extract_anthropic_token_accepts_claude_oauth_credentials(self):
        token = claude.extract_token(
            {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
        )

        self.assertEqual("sk-ant-oat01-test-token", token)

    def test_extract_openai_token_matches_native_codex_auth_mode_selection(self):
        oauth = "ey-native-chatgpt-access-token"
        api_key = "sk-native-openai-api-key"

        self.assertEqual(
            api_key,
            codex.extract_token(
                {
                    "OPENAI_API_KEY": api_key,
                    "tokens": {"access_token": oauth},
                    "auths": {"api.openai.com": {"token": oauth}},
                }
            ),
        )
        self.assertEqual(
            oauth,
            codex.extract_token(
                {
                    "auth_mode": "chatgpt",
                    "OPENAI_API_KEY": api_key,
                    "tokens": {"access_token": oauth},
                }
            ),
        )
        self.assertEqual(
            api_key,
            codex.extract_token(
                {
                    "auth_mode": "apikey",
                    "OPENAI_API_KEY": api_key,
                    "tokens": {"access_token": oauth},
                }
            ),
        )

    def test_extract_openai_token_rejects_non_native_and_unsupported_fallbacks(self):
        self.assertIsNone(
            codex.extract_token(
                {"auths": {"api.openai.com": {"token": "legacy-auths-only"}}}
            )
        )
        self.assertIsNone(
            codex.extract_token(
                {"tokens": {"openai_api_key": "legacy-nested-only"}}
            )
        )
        self.assertIsNone(
            codex.extract_token(
                {
                    "auth_mode": "headers",
                    "OPENAI_API_KEY": "sk-shadow-key",
                    "tokens": {"access_token": "shadow-oauth"},
                }
            )
        )
        self.assertIsNone(
            codex.extract_token(
                {
                    "personal_access_token": "pat-selects-unsupported-mode",
                    "OPENAI_API_KEY": "sk-shadow-key",
                }
            )
        )

    def test_extract_anthropic_token_uses_runtime_credential_precedence(self):
        oauth = claude.extract_token(
            {
                "claudeAiOauth": {"accessToken": "sk-ant-oat01-oauth-winner"},
                "api_key": "sk-ant-api03-api-key-loser",
                "auths": {
                    "api.anthropic.com": {"token": "sk-ant-api03-auths-loser"}
                },
            }
        )
        api_key = claude.extract_token(
            {
                "api_key": "sk-ant-api03-api-key-winner",
                "anthropic_api_key": "sk-ant-api03-secondary-loser",
                "auths": {
                    "api.anthropic.com": {"token": "sk-ant-api03-auths-loser"}
                },
            }
        )

        self.assertEqual("sk-ant-oat01-oauth-winner", oauth)
        self.assertEqual("sk-ant-api03-api-key-winner", api_key)

    def test_extract_anthropic_token_rejects_auths_only_oauth_projection(self):
        token = claude.extract_token(
            {
                "auths": {
                    "api.anthropic.com": {
                        "token": "sk-ant-oat01-derived-without-native-oauth"
                    }
                }
            }
        )

        self.assertIsNone(token)

    def test_extract_anthropic_token_rejects_oauth_projection_in_api_key_fields(self):
        credentials = (
            {"api_key": "sk-ant-oat01-top-level-projection"},
            {"anthropic_api_key": "sk-ant-oat01-top-level-projection"},
            {"ANTHROPIC_API_KEY": "sk-ant-oat01-top-level-projection"},
            {"tokens": {"anthropic_api_key": "sk-ant-oat01-nested-projection"}},
            {"tokens": {"ANTHROPIC_API_KEY": "sk-ant-oat01-nested-projection"}},
        )

        for credential in credentials:
            with self.subTest(credential=credential):
                self.assertIsNone(claude.extract_token(credential))

    def test_anthropic_api_keys_use_x_api_key_header(self):
        self.assertEqual(
            {"x-api-key": "sk-ant-api03-test-token"},
            claude.auth_headers("sk-ant-api03-test-token"),
        )

    def test_cli_auth_rejection_classifier_is_narrow(self):
        self.assertTrue(
            engine_env.is_definitive_auth_rejection(
                "refresh token has already been used; run codex login"
            )
        )
        self.assertTrue(
            engine_env.is_definitive_auth_rejection(
                "OAuth token has expired. Please run /login"
            )
        )
        self.assertTrue(
            engine_env.is_definitive_auth_rejection(
                "Failed to authenticate: OAuth session expired and could not be refreshed"
            )
        )
        self.assertFalse(
            engine_env.is_definitive_auth_rejection(
                "service unavailable while contacting provider"
            )
        )
        self.assertFalse(
            engine_env.is_definitive_auth_rejection(
                "model is overloaded; retry later"
            )
        )

    def test_prepare_claude_env_writes_oauth_credentials_without_api_key_env(self):
        old_key = os.environ.get("ANTHROPIC_API_KEY")
        os.environ["ANTHROPIC_API_KEY"] = "ambient-key"
        oauth = {
            "accessToken": "sk-ant-oat01-test-token",
            "refreshToken": "test-refresh-token",
            "expiresAt": 123456789,
            "scopes": ["user:inference"],
        }
        try:
            env, home_dir, auth_path = claude.prepare_env(
                {
                    "claudeAiOauth": oauth,
                    "last_refresh": "2026-06-05T00:00:00Z",
                    "auths": {
                        "api.anthropic.com": {
                            "token": "sk-ant-oat01-test-token",
                            "token_type": "bearer",
                        }
                    },
                }
            )
        finally:
            if old_key is None:
                os.environ.pop("ANTHROPIC_API_KEY", None)
            else:
                os.environ["ANTHROPIC_API_KEY"] = old_key

        try:
            self.assertNotIn("ANTHROPIC_API_KEY", env)
            self.assertTrue(auth_path.endswith(os.path.join(".claude", ".credentials.json")))
            self.assertTrue(os.path.isfile(auth_path))
            with open(auth_path, "r", encoding="utf-8") as fh:
                written = json.load(fh)
            # Refresh material is stripped unconditionally: no runner endpoint
            # may hold anything spendable against the shared grant.
            expected = {k: v for k, v in oauth.items() if k != "refreshToken"}
            self.assertEqual({"claudeAiOauth": expected}, written)
        finally:
            shutil.rmtree(home_dir, ignore_errors=True)

    def test_codex_probe_readback_stays_unchanged_when_cli_removes_probe_file(self):
        # Probe HOMEs carry a blanked refresh token, so the CLI cannot rotate
        # the shared grant; a deleted temp file therefore carries no lineage
        # and must never surface as a readback error.
        class Payload:
            auth_json = {
                "tokens": {"access_token": "sk-openai-valid-test-token"},
                "last_refresh": "2026-06-05T00:00:00Z",
            }
            timeout_seconds = 2.0

        class Result:
            stdout = "Banana"
            stderr = ""
            returncode = 0

        original_exec = codex.run
        original_version = codex.version

        def fake_exec(prompt, env, timeout, model):
            os.unlink(os.path.join(env["HOME"], ".codex", "auth.json"))
            return Result(), 12

        codex.run = fake_exec
        codex.version = lambda env: "1.0.0"
        try:
            result = codex.verify(Payload())
        finally:
            codex.run = original_exec
            codex.version = original_version

        self.assertEqual("ok", result["status"])
        self.assertEqual("unchanged", result["auth_readback"])
        self.assertNotIn("updated_auth", result)
        self.assertNotIn("auth_readback_error", result)

    def test_claude_probe_readback_stays_unchanged_when_cli_mangles_probe_file(self):
        # Probe HOMEs carry no refresh material, so the CLI cannot rotate the
        # shared grant; a mangled temp file therefore carries no lineage and
        # must never surface as a readback error or replacement credentials.
        class Payload:
            auth_json = {
                "claudeAiOauth": {"accessToken": "sk-ant-oat01-valid-test-token"},
                "last_refresh": "2026-06-05T00:00:00Z",
            }
            timeout_seconds = 2.0

        class Result:
            stdout = "Banana"
            stderr = ""
            returncode = 0

        original_exec = claude.run
        original_version = claude.version

        def fake_exec(prompt, env, timeout):
            path = os.path.join(env["HOME"], ".claude", ".credentials.json")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("[]")
            return Result(), 12

        claude.run = fake_exec
        claude.version = lambda env=None: "1.0.0"
        try:
            result = claude.verify(Payload())
        finally:
            claude.run = original_exec
            claude.version = original_version

        self.assertEqual("ok", result["status"])
        self.assertEqual("unchanged", result["auth_readback"])
        self.assertNotIn("updated_auth", result)
        self.assertNotIn("auth_readback_error", result)

    def test_native_probe_timeouts_report_readback_per_engine(self):
        codex_payload = type(
            "CodexPayload",
            (),
            {
                "auth_json": {
                    "tokens": {"access_token": "sk-openai-old-valid-token"},
                    "last_refresh": "2026-06-05T00:00:00Z",
                },
                "timeout_seconds": 0.01,
            },
        )()
        claude_payload = type(
            "ClaudePayload",
            (),
            {
                "auth_json": {
                    "claudeAiOauth": {"accessToken": "sk-ant-oat01-old-valid-token"},
                    "last_refresh": "2026-06-05T00:00:00Z",
                },
                "timeout_seconds": 0.01,
            },
        )()
        original_codex_exec = codex.run
        original_claude_exec = claude.run
        original_codex_version = codex.version
        original_claude_version = claude.version

        def timeout_codex(prompt, env, timeout, model):
            path = os.path.join(env["HOME"], ".codex", "auth.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"tokens": {"access_token": "sk-openai-new-valid-token"}}, fh)
            raise subprocess.TimeoutExpired("codex", timeout)

        def timeout_claude(prompt, env, timeout):
            path = os.path.join(env["HOME"], ".claude", ".credentials.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"claudeAiOauth": {"accessToken": "sk-ant-oat01-new-valid-token"}}, fh)
            raise subprocess.TimeoutExpired("claude", timeout)

        codex.run = timeout_codex
        claude.run = timeout_claude
        codex.version = lambda env: "1.0.0"
        claude.version = lambda env=None: "1.0.0"
        try:
            codex_result = codex.verify(codex_payload)
            claude_result = claude.verify(claude_payload)
        finally:
            codex.run = original_codex_exec
            claude.run = original_claude_exec
            codex.version = original_codex_version
            claude.version = original_claude_version

        # Probes for both engines run without spendable refresh material and
        # therefore never report a rotated lineage, even on timeout.
        for result in (codex_result, claude_result):
            self.assertEqual("fail", result["status"])
            self.assertFalse(result["definitive"])
            self.assertEqual("unchanged", result["auth_readback"])
            self.assertNotIn("updated_auth", result)

    def test_claude_api_probe_names_no_model_and_spends_no_tokens(self):
        payload = runner_app.VerifyRequest(
            auth_json={"api_key": "sk-ant-api03-test-key"}, timeout_seconds=2,
        )
        for body, status in (({"data": [], "has_more": False}, "ok"), ({"page": "proxy login"}, "fail")):
            with self.subTest(body=body), \
                    patch.object(claude.httpx, "get", return_value=claude.httpx.Response(200, json=body)) as get, \
                    patch.object(claude, "version", return_value="2.1.296"):
                result = claude.verify(payload)
            self.assertEqual((status, status == "ok"), (result["status"], result["definitive"]))
            self.assertTrue(get.call_args.args[0].endswith("/v1/models"))
            self.assertNotIn("claude-", str(get.call_args))

    def test_claude_probe_treats_rate_limit_as_valid_auth(self):
        class Payload:
            auth_json = {"api_key": "sk-ant-api03-test-token"}
            timeout_seconds = 2.0

        class Response:
            status_code = 429
            text = '{"error":{"type":"rate_limit_error","message":"Error"}}'

            def json(self):
                return {"error": {"type": "rate_limit_error", "message": "Error"}}

        original_get = claude.httpx.get
        original_version = claude.version
        captured = {}

        def fake_get(url, params, headers, timeout):
            captured["headers"] = headers
            return Response()

        claude.httpx.get = fake_get
        claude.version = lambda: "1.0.0"
        try:
            result = claude.verify(Payload())
        finally:
            claude.httpx.get = original_get
            claude.version = original_version

        self.assertEqual("ok", result["status"])
        self.assertTrue(result["definitive"])
        self.assertTrue(result["auth_limited"])
        self.assertEqual("sk-ant-api03-test-token", captured["headers"]["x-api-key"])
        self.assertNotIn("Authorization", captured["headers"])

    def test_claude_api_probe_only_marks_auth_rejections_definitive(self):
        class Payload:
            auth_json = {"api_key": "sk-ant-api03-test-token"}
            timeout_seconds = 2.0

        class Response:
            def __init__(self, status_code, error_type):
                self.status_code = status_code
                self.error_type = error_type
                self.text = '{"error":{"type":"%s","message":"Error"}}' % error_type

            def json(self):
                return {"error": {"type": self.error_type, "message": "Error"}}

        original_get = claude.httpx.get
        original_version = claude.version
        claude.version = lambda: "1.0.0"
        try:
            for status_code, error_type, expected in (
                (401, "authentication_error", True),
                (403, "permission_error", False),
                (500, "api_error", False),
                (529, "overloaded_error", False),
                (400, "invalid_request_error", False),
            ):
                with self.subTest(status_code=status_code, error_type=error_type):
                    claude.httpx.get = (
                        lambda *args, _status=status_code, _type=error_type, **kwargs:
                        Response(_status, _type)
                    )
                    result = claude.verify(Payload())
                    self.assertEqual("fail", result["status"])
                    self.assertEqual(expected, result["definitive"])
        finally:
            claude.httpx.get = original_get
            claude.version = original_version

    def test_claude_oauth_probe_uses_native_cli(self):
        class Payload:
            auth_json = {
                "claudeAiOauth": {
                    "accessToken": "sk-ant-oat01-test-token",
                    "refreshToken": "test-refresh-token",
                },
                "last_refresh": "2026-06-05T00:00:00Z",
                "auths": {
                    "api.anthropic.com": {
                        "token": "sk-ant-oat01-test-token",
                        "token_type": "bearer",
                    }
                },
            }
            timeout_seconds = 2.0

        class Result:
            stdout = "Banana"
            stderr = ""
            returncode = 0

        original_exec = claude.run
        original_version = claude.version
        captured = {}

        def fake_exec(prompt, env, timeout):
            captured["prompt"] = prompt
            captured["env"] = env
            captured["timeout"] = timeout
            with open(
                os.path.join(env["HOME"], ".claude", ".credentials.json"),
                "r",
                encoding="utf-8",
            ) as fh:
                captured["credentials"] = json.load(fh)
            return Result(), 123

        claude.run = fake_exec
        version_calls = []
        claude.version = lambda env=None: version_calls.append(env) or "1.0.0"
        try:
            result = claude.verify(Payload())
        finally:
            claude.run = original_exec
            claude.version = original_version

        self.assertEqual("ok", result["status"])
        self.assertTrue(result["definitive"])
        self.assertTrue(result["native_oauth"])
        self.assertEqual(1, len(version_calls))
        self.assertIsNotNone(version_calls[0])
        self.assertNotIn("ANTHROPIC_API_KEY", captured["env"])
        self.assertEqual("Reply Banana if this works.", captured["prompt"])
        # The probe HOME must carry no refresh material: a verification probe
        # that could refresh would race host-side native refreshes of the same
        # rotating grant and get the whole token family revoked.
        self.assertEqual(
            {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}},
            captured["credentials"],
        )
        self.assertEqual("unchanged", result["auth_readback"])
        self.assertNotIn("updated_auth", result)

    def test_codex_probe_auth_blanks_refresh_token_only(self):
        source = {
            "last_refresh": "2026-06-05T00:00:00Z",
            "auth_mode": "chatgpt",
            "tokens": {
                "id_token": "id-jwt",
                "access_token": "access-jwt",
                "refresh_token": "refresh-secret",
                "account_id": "acct-1",
            },
        }
        projected = codex.probe_auth(source)
        # The key must stay present (codex's TokenData refuses to parse a
        # ChatGPT token block without it) but hold nothing spendable.
        self.assertEqual("", projected["tokens"]["refresh_token"])
        self.assertEqual("id-jwt", projected["tokens"]["id_token"])
        self.assertEqual("access-jwt", projected["tokens"]["access_token"])
        self.assertEqual("acct-1", projected["tokens"]["account_id"])
        # The input payload is never mutated.
        self.assertEqual("refresh-secret", source["tokens"]["refresh_token"])
        # API-key payloads (no tokens block) pass through unmodified.
        api_key = {"OPENAI_API_KEY": "sk-openai-x"}
        self.assertIs(api_key, codex.probe_auth(api_key))

    def test_prepare_codex_env_always_writes_blanked_refresh_token(self):
        env, home_dir, auth_path = codex.prepare_env(
            {
                "last_refresh": "2026-06-05T00:00:00Z",
                "tokens": {
                    "access_token": "sk-openai-test-access",
                    "refresh_token": "sk-openai-test-refresh",
                },
            },
        )
        try:
            with open(auth_path, "r", encoding="utf-8") as fh:
                written = json.load(fh)
            self.assertEqual("", written["tokens"]["refresh_token"])
            self.assertEqual("sk-openai-test-access", written["tokens"]["access_token"])
        finally:
            shutil.rmtree(home_dir, ignore_errors=True)

    def test_prepare_claude_env_always_strips_refresh_material(self):
        env, home_dir, auth_path = claude.prepare_env(
            {
                "claudeAiOauth": {
                    "accessToken": "sk-ant-oat01-test-token",
                    "refreshToken": "test-refresh-token",
                    "refreshTokenExpiresAt": 123,
                    "expiresAt": 456,
                },
                "last_refresh": "2026-06-05T00:00:00Z",
            },
        )
        try:
            with open(auth_path, "r", encoding="utf-8") as fh:
                written = json.load(fh)
            self.assertEqual(
                {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token", "expiresAt": 456}},
                written,
            )
            # The account's claude.ai connectors never load into a runner process.
            self.assertEqual("false", env["ENABLE_CLAUDEAI_MCP_SERVERS"])
        finally:
            shutil.rmtree(home_dir, ignore_errors=True)

    def test_prepared_homes_never_keep_refresh_material(self):
        cases = [
            (
                codex.prepare_env,
                {
                    "tokens": {
                        "access_token": "test-access",
                        "refresh_token": "test-refresh-secret",
                    },
                },
                {"tokens": {"access_token": "test-access", "refresh_token": ""}},
            ),
            (
                claude.prepare_env,
                {
                    "last_refresh": "2026-09-07T00:00:00Z",
                    "claudeAiOauth": {
                        "accessToken": "sk-ant-oat01-test-access",
                        "refreshToken": "test-refresh-secret",
                        "refreshTokenExpiresAt": 123,
                        "expiresAt": 456,
                    },
                },
                {
                    "claudeAiOauth": {
                        "accessToken": "sk-ant-oat01-test-access",
                        "expiresAt": 456,
                    },
                },
            ),
        ]
        for prepare, source, expected in cases:
            with self.subTest(prepare=prepare.__name__):
                original_source = json.dumps(source, sort_keys=True)
                _, home_dir, auth_path = prepare(source)
                try:
                    with open(auth_path, "r", encoding="utf-8") as fh:
                        self.assertEqual(expected, json.load(fh))
                    self.assertEqual(0o600, stat.S_IMODE(os.stat(auth_path).st_mode))
                    self.assertEqual(original_source, json.dumps(source, sort_keys=True))
                finally:
                    shutil.rmtree(home_dir, ignore_errors=True)

    def test_claude_probe_credentials_strips_only_refresh_material(self):
        projected = claude.probe_credentials(
            {
                "claudeAiOauth": {
                    "accessToken": "sk-ant-oat01-test-token",
                    "refreshToken": "test-refresh-token",
                    "refreshTokenExpiresAt": 123,
                    "expiresAt": 456,
                    "scopes": ["user:inference"],
                    "subscriptionType": "max",
                },
                "last_refresh": "2026-06-05T00:00:00Z",
            }
        )
        self.assertEqual(
            {
                "claudeAiOauth": {
                    "accessToken": "sk-ant-oat01-test-token",
                    "expiresAt": 456,
                    "scopes": ["user:inference"],
                    "subscriptionType": "max",
                }
            },
            projected,
        )
        # Exec environments keep the full native credential untouched.
        full = claude.native_credentials(
            {"claudeAiOauth": {"accessToken": "a", "refreshToken": "r"}}
        )
        self.assertEqual({"claudeAiOauth": {"accessToken": "a", "refreshToken": "r"}}, full)
        # Non-OAuth envelopes (genuine API keys) pass through unmodified.
        self.assertEqual(
            {"api_key": "sk-ant-api03-x"},
            claude.probe_credentials({"api_key": "sk-ant-api03-x"}),
        )

    def test_claude_oauth_transient_cli_failure_is_not_definitive(self):
        class Payload:
            auth_json = {
                "claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"},
                "last_refresh": "2026-06-05T00:00:00Z",
            }
            timeout_seconds = 2.0

        class Result:
            stdout = ""
            stderr = "provider overloaded; retry later"
            returncode = 1

        original_exec = claude.run
        original_version = claude.version
        claude.run = lambda prompt, env, timeout: (Result(), 123)
        claude.version = lambda env=None: "1.0.0"
        try:
            result = claude.verify(Payload())
        finally:
            claude.run = original_exec
            claude.version = original_version

        self.assertEqual("fail", result["status"])
        self.assertFalse(result["definitive"])

    def _claude_oauth_probe_with_output(self, stdout, stderr="", returncode=1):
        payload = runner_app.VerifyRequest(
            auth_json={"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}},
            timeout_seconds=2,
        )
        proc = subprocess.CompletedProcess([], returncode, stdout=stdout, stderr=stderr)
        with patch.object(claude, "run", return_value=(proc, 100)), \
             patch.object(claude, "version", return_value="1.0.0"):
            return claude.verify(payload)

    def test_claude_oauth_usage_limit_proves_the_credential(self):
        # A full account is the normal case; the provider checks the limit
        # only after it authenticated the login, so the login is valid.
        for text in (
            "You’ve hit your weekly limit · resets Dec 4, 12pm (Europe/Berlin)",
            "You've hit your session limit · resets 3pm (Europe/Berlin)",
            "You've hit your limit · resets Jan 2, 2027, 9am (UTC)",
            "Claude AI usage limit reached|1764342000",
        ):
            with self.subTest(text=text):
                result = self._claude_oauth_probe_with_output(text)
                self.assertEqual("ok", result["status"])
                self.assertTrue(result["definitive"])
                self.assertTrue(result["auth_limited"])
                self.assertTrue(result["reachable"])
                self.assertEqual("unchanged", result["auth_readback"])
                self.assertIn("usage limit", result["reason"])

    def test_claude_oauth_auth_rejection_wins_over_limit_wording(self):
        result = self._claude_oauth_probe_with_output(
            "You've hit your weekly limit\nAPI Error: 401 OAuth access token has expired."
        )
        self.assertEqual("fail", result["status"])
        self.assertTrue(result["definitive"])
        self.assertNotIn("auth_limited", result)

    def test_claude_oauth_non_limit_failures_stay_non_definitive(self):
        for text in (
            "API Error: 429 rate limit exceeded, retry later",
            "Your organization has hit its monthly spend limit",
            "You've hit your org's monthly spend limit.",
            "provider overloaded; retry later",
        ):
            with self.subTest(text=text):
                result = self._claude_oauth_probe_with_output(text)
                self.assertEqual("fail", result["status"])
                self.assertFalse(result["definitive"])
                self.assertNotIn("auth_limited", result)

    def test_claude_oauth_limit_wording_with_exit_zero_is_not_a_proof(self):
        result = self._claude_oauth_probe_with_output("You've hit your weekly limit", returncode=0)
        self.assertEqual("fail", result["status"])
        self.assertNotIn("auth_limited", result)

    def test_codex_probe_usage_limit_proves_the_credential(self):
        payload = runner_app.VerifyRequest(
            auth_json={"tokens": {"access_token": "test-token"}}, timeout_seconds=2,
        )
        proc = subprocess.CompletedProcess(
            [], 1, stdout="", stderr="CLI banner\n" * 5 + "ERROR: You’ve hit your usage limit. Upgrade or try again later."
        )
        with patch.object(codex, "run", return_value=(proc, 100)), \
             patch.object(codex, "version", return_value="1.0.0"):
            result = codex.verify(payload)
        self.assertEqual("ok", result["status"])
        self.assertTrue(result["definitive"])
        self.assertTrue(result["auth_limited"])


def _request_body_model(endpoint):
    """Return the Pydantic body model a handler declares, or None."""
    for parameter in inspect.signature(endpoint).parameters.values():
        annotation = typing.get_type_hints(endpoint).get(parameter.name, parameter.annotation)
        if isinstance(annotation, type) and issubclass(annotation, BaseModel):
            return annotation
    return None


def _minimal_field_value(annotation):
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return _minimal_request_body(annotation)
    origin = typing.get_origin(annotation) or annotation
    if origin is typing.Literal:
        return typing.get_args(annotation)[0]
    if origin is list:
        return []
    if origin is dict:
        return {}
    if origin is str:
        return "auth-guard-probe"
    raise AssertionError(f"no minimal request value known for body field type {annotation!r}")


def _minimal_request_body(model):
    """Build the smallest body that passes validation for `model`.

    FastAPI validates the body before the handler runs, so probing a route with
    an empty body would answer 422 without ever reaching the guard.
    """
    if model is None:
        return {}
    return {
        name: _minimal_field_value(field.annotation)
        for name, field in model.model_fields.items()
        if field.is_required()
    }


class RunnerRouteAuthTest(unittest.TestCase):
    """X-Runner-Auth is the runner's only access control on the compose network."""

    VERIFY_BODY = {"auth_json": {"tokens": {"access_token": "sk-openai-test-token"}}}

    # Routes that answer without the shared secret by design: the container
    # healthcheck and the GET readiness hints, none of which touch credentials.
    # Every other route the app declares must enforce the guard, so a new
    # unauthenticated route has to be added here deliberately.
    UNAUTHENTICATED_ROUTES = frozenset(
        {
            ("GET", "/health"),
            ("GET", "/skills/generate"),
            ("GET", "/skills/assist"),
            ("GET", "/projects/assist"),
            ("GET", "/exec"),
        }
    )

    def setUp(self):
        self.client = TestClient(runner_app.app)
        self.probe_payloads = []
        self._original_secret = runner_app.RUNNER_SHARED_SECRET
        self._original_probe = codex.verify
        codex.verify = lambda payload: (
            self.probe_payloads.append(payload) or {"status": "ok", "reachable": True}
        )

    def tearDown(self):
        runner_app.RUNNER_SHARED_SECRET = self._original_secret
        codex.verify = self._original_probe

    def test_health_needs_no_secret(self):
        runner_app.RUNNER_SHARED_SECRET = ""

        response = self.client.get("/health")

        self.assertEqual(200, response.status_code)
        self.assertEqual("ok", response.json()["status"])

    def test_verify_fails_closed_when_secret_is_unset(self):
        runner_app.RUNNER_SHARED_SECRET = ""

        for headers in ({}, {"x-runner-auth": ""}, {"x-runner-auth": "any-guess"}):
            with self.subTest(headers=headers):
                response = self.client.post("/verify", json=self.VERIFY_BODY, headers=headers)

                self.assertEqual(500, response.status_code)
                self.assertEqual(
                    "RUNNER_SHARED_SECRET is not configured", response.json()["detail"]
                )

        self.assertEqual([], self.probe_payloads)

    def test_verify_rejects_missing_or_wrong_secret(self):
        runner_app.RUNNER_SHARED_SECRET = "runner-secret"

        for headers in (
            {},
            {"x-runner-auth": ""},
            {"x-runner-auth": "runner-secre"},
            {"x-runner-auth": "runner-secret-extra"},
            {"x-runner-auth": "RUNNER-SECRET"},
        ):
            with self.subTest(headers=headers):
                response = self.client.post("/verify", json=self.VERIFY_BODY, headers=headers)

                self.assertEqual(401, response.status_code)
                self.assertEqual("unauthorized", response.json()["detail"])

        self.assertEqual([], self.probe_payloads)

    def test_verify_with_correct_secret_reaches_the_handler(self):
        runner_app.RUNNER_SHARED_SECRET = "runner-secret"

        response = self.client.post(
            "/verify",
            json=self.VERIFY_BODY,
            headers={"x-runner-auth": "runner-secret"},
        )

        self.assertEqual(200, response.status_code)
        self.assertEqual({"status": "ok", "reachable": True}, response.json())
        self.assertEqual(1, len(self.probe_payloads))
        self.assertEqual(self.VERIFY_BODY["auth_json"], self.probe_payloads[0].auth_json)

    def guarded_routes(self):
        """Enumerate the app's own routes, minus the allowlist, with a valid body.

        Reading the router instead of a hand-written path list is the point: a
        handler added without _require_runner_auth, or one whose guard line is
        deleted, has to show up here.
        """
        routes = []
        for route in runner_app.app.routes:
            # Skip FastAPI's own /docs and /openapi.json plumbing.
            if not isinstance(route, APIRoute):
                continue
            for method in sorted(route.methods):
                if (method, route.path) in self.UNAUTHENTICATED_ROUTES:
                    continue
                self.assertIn(method, {"GET", "POST"}, f"Unexpected guarded method: {method}")
                routes.append(
                    (method, route.path, _minimal_request_body(_request_body_model(route.endpoint)))
                )

        self.assertNotEqual([], routes)
        return routes

    def test_every_mutating_route_rejects_missing_or_wrong_secret(self):
        runner_app.RUNNER_SHARED_SECRET = "runner-secret"

        for method, path, body in self.guarded_routes():
            for headers in (
                {},
                {"x-runner-auth": ""},
                {"x-runner-auth": "runner-secre"},
                {"x-runner-auth": "runner-secret-extra"},
                {"x-runner-auth": "RUNNER-SECRET"},
            ):
                with self.subTest(path=path, headers=headers):
                    response = self.client.request(method, path, json=body, headers=headers)

                    self.assertEqual(401, response.status_code)
                    self.assertEqual("unauthorized", response.json()["detail"])

        self.assertEqual([], self.probe_payloads)

    def test_every_mutating_route_fails_closed_when_secret_is_unset(self):
        runner_app.RUNNER_SHARED_SECRET = ""

        for method, path, body in self.guarded_routes():
            for headers in ({}, {"x-runner-auth": ""}, {"x-runner-auth": "any-guess"}):
                with self.subTest(path=path, headers=headers):
                    response = self.client.request(method, path, json=body, headers=headers)

                    self.assertEqual(500, response.status_code)
                    self.assertEqual(
                        "RUNNER_SHARED_SECRET is not configured", response.json()["detail"]
                    )

        self.assertEqual([], self.probe_payloads)

    def test_get_on_post_only_routes_returns_readiness_hint(self):
        runner_app.RUNNER_SHARED_SECRET = "runner-secret"

        for path in ("/skills/generate", "/exec"):
            with self.subTest(path=path):
                response = self.client.get(path)

                self.assertEqual(200, response.status_code)
                self.assertEqual({"status": "ok"}, response.json())


DOC_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "docs", "auth-runner.md"
)

# Matches a documented route written as a single backticked `METHOD /path`.
# Matching the pair, not the bare path, keeps `POST /verify` from vouching for
# `/verify-claude` (or any other route it happens to be a prefix of).
DOCUMENTED_ROUTE_RE = re.compile(r"`(GET|POST|PUT|PATCH|DELETE) (/[^`\s]*)`")


class RunnerDocSurfaceTest(unittest.TestCase):
    """docs/auth-runner.md is the API-side description of this HTTP surface.

    API and wrapper authors read the doc, not the router, so a route that
    exists here and nowhere in the doc is a route nobody knows to call — or,
    worse, one nobody knows to guard with the shared secret.
    """

    def test_every_registered_route_is_documented(self):
        with open(DOC_PATH, encoding="utf-8") as fh:
            documented = set(DOCUMENTED_ROUTE_RE.findall(fh.read()))

        undocumented = []
        registered = 0
        for route in runner_app.app.routes:
            # Skip FastAPI's own /docs and /openapi.json plumbing.
            if not isinstance(route, APIRoute):
                continue
            for method in sorted(route.methods):
                registered += 1
                if (method, route.path) not in documented:
                    undocumented.append(f"{method} {route.path}")

        self.assertNotEqual(0, registered)
        self.assertEqual(
            [],
            undocumented,
            f"missing from docs/auth-runner.md: {', '.join(undocumented)}",
        )


README_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "README.md")


class RunnerReadmeSurfaceTest(unittest.TestCase):
    """runner/README.md is the operator-facing description of the same surface.

    It drifted from the router once already — five registered routes went
    unmentioned and the shared-secret list left out /exec — so this checks both
    directions: the README has to name every registered route, and every
    `METHOD /path` it names has to be a route the runner actually serves.
    """

    def readme_routes(self):
        with open(README_PATH, encoding="utf-8") as fh:
            return set(DOCUMENTED_ROUTE_RE.findall(fh.read()))

    def registered_routes(self):
        return {
            (method, route.path)
            for route in runner_app.app.routes
            # Skip FastAPI's own /docs and /openapi.json plumbing.
            if isinstance(route, APIRoute)
            for method in route.methods
        }

    def test_every_registered_route_is_in_the_readme(self):
        registered = self.registered_routes()
        self.assertNotEqual(set(), registered)

        undocumented = sorted(
            f"{method} {path}" for method, path in registered - self.readme_routes()
        )

        self.assertEqual(
            [],
            undocumented,
            f"missing from runner/README.md: {', '.join(undocumented)}",
        )

    def test_every_readme_route_is_registered(self):
        # A backticked `METHOD /path` in the README claims a route on this
        # runner; endpoints owned by Anthropic or the API service are written
        # without a method so they cannot be mistaken for one.
        unregistered = sorted(
            f"{method} {path}"
            for method, path in self.readme_routes() - self.registered_routes()
        )

        self.assertEqual(
            [],
            unregistered,
            f"documented in runner/README.md but not registered: {', '.join(unregistered)}",
        )


class _FakeCompletedProcess:
    """Stand-in for subprocess.CompletedProcess; the runner reads only these."""

    def __init__(self, returncode, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def _codex_auth_path(env):
    return os.path.join(env["HOME"], ".codex", "auth.json")


def _claude_auth_path(env):
    return os.path.join(env["HOME"], ".claude", ".credentials.json")


def _write_credentials(path, credentials):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(credentials, fh)


class RunnerResponseContractTest(unittest.TestCase):
    """Response bodies must keep every key the API reads off them.

    api/src/services/runner-client.ts is the consumer: its send() spreads the
    whole runner body into RunnerVerifyResult and reads `status`, `reachable`,
    `definitive`, `reason` and `latency_ms` by name; canonical-auth-store.ts then
    reads `auth_readback`, `auth_readback_error` and `updated_auth` off that
    result, and the /exec adapters beside it (adapters/runner-openai.ts,
    adapters/runner-claude.ts) read `output` plus the token counts. The API suite
    mocks the runner, so renaming one of these keys in runner/app.py leaves both
    suites green while the API silently loses rotated credential bytes or token
    accounting. These tests drive the real handlers and require each body to stay
    a superset of the key sets below.

    The LLM-draft endpoints are read the same way by api/src/services/
    skill-drafts.ts and project-drafts.ts, and every one of their bodies carries
    the engine-dependent version key from _engine_version_key(), so each draft
    contract below is asserted for engine=codex and engine=claude.
    """

    # Verdict fields every /verify and /verify-claude body carries.
    VERDICT_KEYS = frozenset({"status", "reachable", "definitive", "latency_ms", "auth_readback"})

    # Codex CLI probes run with a blanked refresh token and can never rotate
    # the shared grant, so their responses deliberately carry no updated_auth
    # or readback-error keys — auth_readback is always "unchanged".
    CODEX_VERIFY_OK_KEYS = VERDICT_KEYS | {"codex_version"}
    CODEX_VERIFY_REJECTED_KEYS = VERDICT_KEYS | {"codex_version", "reason"}
    CODEX_VERIFY_TIMEOUT_KEYS = VERDICT_KEYS | {"codex_version", "reason"}

    # Claude CLI probes run from a refresh-stripped HOME and can never rotate
    # the shared grant, so their responses deliberately carry no updated_auth
    # or readback-error keys — auth_readback is always "unchanged".
    CLAUDE_VERIFY_OK_KEYS = VERDICT_KEYS | {"claude_version"}
    CLAUDE_VERIFY_REJECTED_KEYS = VERDICT_KEYS | {"claude_version", "reason"}
    CLAUDE_VERIFY_TIMEOUT_KEYS = VERDICT_KEYS | {"claude_version", "reason"}

    # The Anthropic HTTP probe replaces the CLI for genuine API keys, and is the
    # only path that reports auth_limited.
    CLAUDE_HTTP_OK_KEYS = VERDICT_KEYS | {"claude_version"}
    CLAUDE_HTTP_FAIL_KEYS = CLAUDE_HTTP_OK_KEYS | {"reason"}
    CLAUDE_HTTP_LIMITED_KEYS = CLAUDE_HTTP_FAIL_KEYS | {"auth_limited"}

    # Exec HOMEs are refresh-stripped like probe HOMEs, so /exec responses
    # never carry updated_auth — there is no rotatable lineage to read back.
    EXEC_OK_KEYS = frozenset({"status", "output", "latency_ms", "reachable"})
    EXEC_FAILED_KEYS = frozenset({"status", "output", "error", "latency_ms", "reachable"})
    # An exec timeout answers 504 with FastAPI's {"detail": ...}, which send()
    # lifts into `reason`.
    EXEC_TIMEOUT_KEYS = frozenset({"detail"})
    EXEC_CLAUDE_OK_KEYS = EXEC_OK_KEYS | {
        "input_tokens",
        "output_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    }

    # Fields every draft body carries, next to the engine's `*_version` key.
    DRAFT_KEYS = frozenset({"status", "latency_ms", "reachable"})
    # Every draft handler reports its failure the same way.
    DRAFT_FAIL_KEYS = DRAFT_KEYS | {"reason"}

    SKILL_DRAFT_KEYS = frozenset(
        {"slug", "display_name", "description", "tags", "what", "when", "steps"}
    )
    SKILL_GENERATE_OK_KEYS = DRAFT_KEYS | SKILL_DRAFT_KEYS
    SKILL_ASSIST_OK_KEYS = SKILL_GENERATE_OK_KEYS | {"assistant_message"}
    PROJECT_ASSIST_OK_KEYS = DRAFT_KEYS | {
        "assistant_message",
        "title",
        "name",
        "description",
        "roster_markdown",
    }

    GENERATED_SKILL = {
        "slug": "banana-drill",
        "display_name": "Banana Drill",
        "description": "Runs the banana drill.",
        "tags": ["banana"],
        "what": "Runs the banana drill end to end.",
        "when": "When an operator asks for a banana drill.",
        "steps": "1. Peel the banana.\n2. Drill.",
    }
    ASSISTED_SKILL = {**GENERATED_SKILL, "assistant_message": "Drafted the banana drill."}
    ASSISTED_PROJECT = {
        "assistant_message": "Filled in what the snapshot supports.",
        "title": "Banana Drill",
        "name": "banana-drill",
        "description": "Keeps the banana drill running.",
        "roster_markdown": "- Owner: the banana team",
    }

    CODEX_AUTH = {"tokens": {"access_token": "sk-openai-test-token"}}
    ROTATED_CODEX_AUTH = {"tokens": {"access_token": "sk-openai-rotated-token"}}
    CLAUDE_AUTH = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
    ROTATED_CLAUDE_AUTH = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-rotated-token"}}
    CLAUDE_API_KEY_AUTH = {"api_key": "sk-ant-api03-test-token"}

    def setUp(self):
        self.client = TestClient(runner_app.app)
        self._original_secret = runner_app.RUNNER_SHARED_SECRET
        self._original_run = runner_app.subprocess.run
        self._original_prompt_process = launch_stub.originals()
        self._original_get = claude.httpx.get
        self._original_engine_exec = engines.run
        runner_app.RUNNER_SHARED_SECRET = "runner-secret"

    def tearDown(self):
        runner_app.RUNNER_SHARED_SECRET = self._original_secret
        runner_app.subprocess.run = self._original_run
        launch_stub.restore(self._original_prompt_process)
        claude.httpx.get = self._original_get
        engines.run = self._original_engine_exec

    def stub_subprocess(self, on_exec):
        """Answer every spawned process: the version probes, then `on_exec(env)`."""

        def fake_run(cmd, env=None, capture_output=False, text=False, timeout=None):
            if "--version" in cmd:
                return _FakeCompletedProcess(0, stdout="1.2.3")
            return on_exec(env)

        runner_app.subprocess.run = fake_run
        launch_stub.install(lambda cmd, *, env, timeout, cancelled=None: fake_run(
            cmd, env=env, capture_output=True, text=True, timeout=timeout
        ))

    def stub_anthropic(self, outcome):
        """Answer the Anthropic HTTP probe with `outcome`, or raise it."""

        def fake_get(url, params, headers, timeout):
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        claude.httpx.get = fake_get

    def stub_engine_exec(self, returncode, stdout):
        """Answer the drafting exec with `stdout`; the version probe stays stubbed."""

        def no_cli(env):
            raise AssertionError("the drafting call must go through engines.run")

        self.stub_subprocess(no_cli)

        def fake_engine_exec(prompt, env, timeout, engine="codex"):
            return _FakeCompletedProcess(returncode, stdout=stdout), 12

        engines.run = fake_engine_exec

    def post(self, path, body):
        return self.client.post(path, json=body, headers={"x-runner-auth": "runner-secret"})

    def assertBodyCarries(self, response, expected_keys, status_code=200):
        self.assertEqual(status_code, response.status_code, response.text)
        missing = sorted(set(expected_keys) - set(response.json()))
        self.assertEqual(
            [],
            missing,
            f"runner/app.py dropped response keys the API reads: {missing}",
        )

    def assertDraftContract(self, path, body, ok_stdout, ok_keys):
        """Drive a draft endpoint on both engines, once per exec outcome.

        A failed drafting exec still answers 200 with `reason`, so both outcomes
        are pinned against the same engine-specific version key.
        """
        for engine, auth in (("codex", self.CODEX_AUTH), ("claude", self.CLAUDE_AUTH)):
            version_key = f"{engine}_version"
            for label, returncode, stdout, expected in (
                ("ok", 0, ok_stdout, ok_keys),
                ("non-zero exit", 1, "", self.DRAFT_FAIL_KEYS),
            ):
                with self.subTest(engine=engine, call=label):
                    self.stub_engine_exec(returncode, stdout)

                    response = self.post(
                        path,
                        {
                            **body,
                            "auth_json": auth,
                            "engine": engine,
                            "timeout_seconds": 2.0,
                        },
                    )

                    self.assertBodyCarries(response, expected | {version_key})

    def test_verify_body_carries_every_key_the_api_reads(self):
        def ok(env):
            _write_credentials(_codex_auth_path(env), self.ROTATED_CODEX_AUTH)
            return _FakeCompletedProcess(0, stdout="Banana")

        def rejected(env):
            # An unreadable credential file is the only source of
            # auth_readback_error.
            os.unlink(_codex_auth_path(env))
            return _FakeCompletedProcess(1, stderr="Authentication failed: unauthorized")

        def timed_out(env):
            _write_credentials(_codex_auth_path(env), self.ROTATED_CODEX_AUTH)
            raise subprocess.TimeoutExpired("codex", 2.0)

        for label, on_exec, expected in (
            ("ok", ok, self.CODEX_VERIFY_OK_KEYS),
            ("non-zero exit", rejected, self.CODEX_VERIFY_REJECTED_KEYS),
            ("timeout", timed_out, self.CODEX_VERIFY_TIMEOUT_KEYS),
        ):
            with self.subTest(probe=label):
                self.stub_subprocess(on_exec)

                response = self.post(
                    "/verify",
                    {"auth_json": self.CODEX_AUTH, "timeout_seconds": 2.0},
                )

                self.assertBodyCarries(response, expected)

    def test_verify_claude_cli_body_carries_every_key_the_api_reads(self):
        def ok(env):
            _write_credentials(_claude_auth_path(env), self.ROTATED_CLAUDE_AUTH)
            return _FakeCompletedProcess(0, stdout="Banana")

        def rejected(env):
            os.unlink(_claude_auth_path(env))
            return _FakeCompletedProcess(1, stderr="Authentication failed: unauthorized")

        def timed_out(env):
            _write_credentials(_claude_auth_path(env), self.ROTATED_CLAUDE_AUTH)
            raise subprocess.TimeoutExpired("claude", 2.0)

        for label, on_exec, expected in (
            ("ok", ok, self.CLAUDE_VERIFY_OK_KEYS),
            ("non-zero exit", rejected, self.CLAUDE_VERIFY_REJECTED_KEYS),
            ("timeout", timed_out, self.CLAUDE_VERIFY_TIMEOUT_KEYS),
        ):
            with self.subTest(probe=label):
                self.stub_subprocess(on_exec)

                response = self.post(
                    "/verify-claude",
                    {"auth_json": self.CLAUDE_AUTH, "timeout_seconds": 2.0},
                )

                self.assertBodyCarries(response, expected)

    def test_verify_claude_http_body_carries_every_key_the_api_reads(self):
        class Response:
            def __init__(self, status_code, payload):
                self.status_code = status_code
                self.payload = payload
                self.text = json.dumps(payload)

            def json(self):
                return self.payload

        def no_cli(env):
            raise AssertionError("the API-key probe must not launch the Claude CLI")

        for label, outcome, expected in (
            ("ok", Response(200, {"content": [{"type": "text", "text": "Banana"}]}), self.CLAUDE_HTTP_OK_KEYS),
            (
                "rate limited",
                Response(429, {"error": {"type": "rate_limit_error", "message": "slow down"}}),
                self.CLAUDE_HTTP_LIMITED_KEYS,
            ),
            (
                "rejected",
                Response(401, {"error": {"type": "authentication_error", "message": "bad key"}}),
                self.CLAUDE_HTTP_FAIL_KEYS,
            ),
            ("timeout", claude.httpx.TimeoutException("probe timed out"), self.CLAUDE_HTTP_FAIL_KEYS),
        ):
            with self.subTest(probe=label):
                self.stub_subprocess(no_cli)
                self.stub_anthropic(outcome)

                response = self.post(
                    "/verify-claude",
                    {"auth_json": self.CLAUDE_API_KEY_AUTH, "timeout_seconds": 2.0},
                )

                self.assertBodyCarries(response, expected)

    def test_exec_body_carries_every_key_the_api_reads(self):
        def ok(env):
            _write_credentials(_codex_auth_path(env), self.ROTATED_CODEX_AUTH)
            return _FakeCompletedProcess(0, stdout="\n".join((
                '{"type":"turn.started"}',
                '{"type":"item.completed","item":{"type":"agent_message","text":"Banana"}}',
                '{"type":"turn.completed","usage":{"input_tokens":4,"output_tokens":2}}',
            )))

        def failed(env):
            return _FakeCompletedProcess(1, stderr="codex exec failed")

        def timed_out(env):
            raise subprocess.TimeoutExpired("codex", 2.0)

        for label, on_exec, expected, status_code in (
            ("ok", ok, self.EXEC_OK_KEYS | {"finish_reason"}, 200),
            ("non-zero exit", failed, self.EXEC_FAILED_KEYS, 200),
            ("timeout", timed_out, self.EXEC_TIMEOUT_KEYS, 504),
        ):
            with self.subTest(call=label):
                self.stub_subprocess(on_exec)

                response = self.post(
                    "/exec",
                    {
                        "auth_json": self.CODEX_AUTH,
                        "prompt": "Reply Banana if this works.",
                        "timeout_seconds": 2.0,
                    },
                )

                self.assertBodyCarries(response, expected, status_code)

    def test_claude_exec_body_carries_token_accounting(self):
        result = {
            "result": "Banana",
            "usage": {
                "input_tokens": 11,
                "output_tokens": 3,
                "cache_creation_input_tokens": 5,
                "cache_read_input_tokens": 7,
            },
        }

        def ok(env):
            _write_credentials(_claude_auth_path(env), self.ROTATED_CLAUDE_AUTH)
            return _FakeCompletedProcess(0, stdout=json.dumps(result))

        self.stub_subprocess(ok)

        response = self.post(
            "/exec",
            {
                "auth_json": self.CLAUDE_AUTH,
                "prompt": "Reply Banana if this works.",
                "engine": "claude",
                "timeout_seconds": 2.0,
            },
        )

        self.assertBodyCarries(response, self.EXEC_CLAUDE_OK_KEYS)

    def test_skill_generate_body_carries_every_key_the_api_reads(self):
        """SkillDraftsService.generate (api/src/services/skill-drafts.ts) reads
        `status`, `reason`, `latency_ms`, `reachable` and `codex_version` off
        this body and hands the whole thing to normalizeSkillDraft, which reads
        `slug`, `display_name`, `description`, `tags`, `what`, `when` and
        `steps`.
        """
        self.assertDraftContract(
            "/skills/generate",
            {"prompt": "Draft a skill for the banana drill."},
            json.dumps(self.GENERATED_SKILL),
            self.SKILL_GENERATE_OK_KEYS,
        )

    def test_skill_assist_body_carries_every_key_the_api_reads(self):
        """SkillDraftsService.assist (api/src/services/skill-drafts.ts) reads the
        generate keys field by field off this body and additionally requires
        `assistant_message`; an absent one is a 502 runner_invalid_payload.
        """
        self.assertDraftContract(
            "/skills/assist",
            {
                "messages": [{"role": "user", "content": "Draft a banana drill skill."}],
                "skill": {},
                "mode": "new",
            },
            json.dumps(self.ASSISTED_SKILL),
            self.SKILL_ASSIST_OK_KEYS,
        )

    def test_project_assist_body_carries_every_key_the_api_reads(self):
        """ProjectDraftsService.assist (api/src/services/project-drafts.ts) reads
        `status`, `reason`, `latency_ms`, `reachable`, `codex_version` and
        `assistant_message`, then buildDraftPayload beside it reads `title`,
        `name`, `description` and `roster_markdown` to decide changed_fields.
        """
        self.assertDraftContract(
            "/projects/assist",
            {"slug": "banana-drill", "project": {"title": "Banana Drill"}},
            json.dumps(self.ASSISTED_PROJECT),
            self.PROJECT_ASSIST_OK_KEYS,
        )


class RunnerExecImageGuardTest(unittest.TestCase):
    """The /exec image boundary: policy refusals must surface as HTTP 400.

    The policy itself — the SSRF address rules, the DNS-rebinding-safe
    connection, the per-image/aggregate/count caps, the pre-decode data-URL
    bound and the magic-byte MIME check — lives in `network_policy.py` and
    `images.py`, and is covered by `test_network_policy.py` / `test_images.py`.
    What belongs here is the wiring: that `_materialize_exec_images` delegates
    to that policy and turns an `ImagePolicyError` into a 400, not a 500.
    """

    def setUp(self):
        self.home_dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home_dir, True)

    def test_no_images_touches_nothing(self):
        self.assertEqual([], runner_app._materialize_exec_images([], self.home_dir))
        self.assertFalse(os.path.exists(os.path.join(self.home_dir, "exec-images")))

    def test_writes_images_under_the_isolated_home(self):
        paths = runner_app._materialize_exec_images(
            [runner_app.ExecImageInput(url=PNG_DATA_URL)],
            self.home_dir,
        )
        expected_dir = os.path.join(self.home_dir, "exec-images")
        self.assertEqual([os.path.join(expected_dir, "image-1.png")], paths)
        with open(paths[0], "rb") as fh:
            self.assertEqual(PNG_BYTES, fh.read())

    def test_a_policy_refusal_becomes_a_400(self):
        with self.assertRaises(HTTPException) as caught:
            runner_app._materialize_exec_images(
                [runner_app.ExecImageInput(url="ftp://images.example.com/pic.png")],
                self.home_dir,
            )
        self.assertEqual(400, caught.exception.status_code)
        self.assertIn("http, https, or data", str(caught.exception.detail))

    def test_the_image_count_cap_is_enforced_at_the_boundary(self):
        too_many = [
            runner_app.ExecImageInput(url=PNG_DATA_URL)
            for _ in range(runner_app.IMAGE_LIMITS.max_images + 1)
        ]
        with self.assertRaises(HTTPException) as caught:
            runner_app._materialize_exec_images(too_many, self.home_dir)
        self.assertEqual(400, caught.exception.status_code)
        self.assertIn("too many images", str(caught.exception.detail))

    def test_limits_are_resolved_once_at_import(self):
        # A bad RUNNER_MAX_* override must fail startup rather than silently
        # restore a default, so the limits object is built at import and reused.
        self.assertIsInstance(runner_app.IMAGE_LIMITS, ImageLimits)
        self.assertGreater(runner_app.IMAGE_LIMITS.max_images, 0)
        self.assertGreaterEqual(
            runner_app.IMAGE_LIMITS.max_total_bytes,
            runner_app.IMAGE_LIMITS.max_image_bytes,
        )


class RunnerSkillDraftSanitizerTest(unittest.TestCase):
    """The draft sanitizers are the only thing between a model's JSON and the
    columns the api writes it to.

    Each max_len passed to _sanitize_skill_line is a column width, not a
    suggestion: the slug call site passes 255 because skills.slug is
    varchar(255), so a return value of max_len + len("...") characters is a row
    MySQL truncates or rejects.
    """

    GENERATED_DRAFT = {
        "slug": "deploy-crane",
        "display_name": "Deploy crane",
        "description": "How to ship the api to crane.",
        "tags": ["deploy", "crane"],
        "what": "\n\nWhat it does  \n",
        "when": "When to reach for it",
        "steps": "1. build\n2. ship",
    }

    def test_sanitize_skill_line_bounds_its_default_max_len(self):
        line = assist._sanitize_skill_line("z" * 500)

        self.assertEqual(200, len(line))
        self.assertTrue(line.endswith("..."))

    def test_sanitize_skill_line_never_exceeds_max_len_at_any_call_site(self):
        # 60 tags, 120 display_name/title/name, 180 description, 220 project
        # description, 240 assistant_message, 255 slug.
        for max_len in (60, 120, 180, 220, 240, 255):
            for label, value in (
                ("one under", "a" * (max_len - 1)),
                ("exactly max_len", "a" * max_len),
                ("one over", "a" * (max_len + 1)),
                ("far over", "a" * (max_len * 3)),
                ("punctuated tail", "b" * (max_len - 8) + " ,;:." * 20),
                ("whitespace to collapse", "  " + "c \n" * (max_len * 2) + "  "),
            ):
                with self.subTest(max_len=max_len, value=label):
                    self.assertLessEqual(
                        len(assist._sanitize_skill_line(value, max_len=max_len)),
                        max_len,
                    )

    def test_sanitize_skill_line_leaves_short_values_untruncated(self):
        self.assertEqual(
            "Deploy the api to crane",
            assist._sanitize_skill_line("  `Deploy the\n api   to crane`  "),
        )

    def test_sanitize_skill_section_trims_blank_edges_and_trailing_space(self):
        section = assist._sanitize_skill_section(
            "\r\n\n  \n1. build  \r\n\n2. ship\t\n\n   \n"
        )

        self.assertEqual("1. build\n\n2. ship", section)

    def test_sanitize_skill_tags_ignores_anything_that_is_not_a_list(self):
        for value in ("deploy", {"tags": ["deploy"]}, None, 7):
            with self.subTest(value=value):
                self.assertEqual([], assist._sanitize_skill_tags(value))

    def test_sanitize_skill_tags_drops_non_strings_dedupes_and_caps_each_tag(self):
        tags = assist._sanitize_skill_tags(
            ["deploy", 7, None, {"tag": "x"}, "  deploy  ", "", "-", "x" * 90, ["crane"]]
        )

        self.assertEqual(["deploy", "x" * 57 + "..."], tags)
        self.assertTrue(all(len(tag) <= 60 for tag in tags))

    def test_extract_json_payload_unwraps_a_fenced_block(self):
        self.assertEqual(
            {"slug": "deploy", "steps": 2},
            assist._extract_json_payload('  ```json\n{"slug": "deploy", "steps": 2}\n```  '),
        )

    def test_extract_json_payload_reads_a_bare_object(self):
        self.assertEqual(
            {"slug": "deploy"},
            assist._extract_json_payload('\n{"slug": "deploy"}\n'),
        )

    def test_extract_json_payload_rejects_json_that_is_not_an_object(self):
        for label, text in (("array", "[1, 2]"), ("string", '"deploy"'), ("number", "12")):
            with self.subTest(payload=label):
                with self.assertRaises(ValueError) as caught:
                    assist._extract_json_payload(text)
                self.assertEqual("runner response was not a JSON object", str(caught.exception))

    def test_normalize_generated_skill_requires_every_field(self):
        for key in ("slug", "display_name", "description", "what", "when", "steps"):
            for label, replacement in (("missing", None), ("blank", "   "), ("non-string", 7)):
                with self.subTest(key=key, value=label):
                    data = dict(self.GENERATED_DRAFT)
                    if replacement is None:
                        data.pop(key)
                    else:
                        data[key] = replacement

                    with self.assertRaises(ValueError) as caught:
                        assist._normalize_generated_skill(data)
                    self.assertEqual(f"missing required field: {key}", str(caught.exception))

    def test_normalize_generated_skill_returns_the_skill_keys(self):
        normalized = assist._normalize_generated_skill(dict(self.GENERATED_DRAFT))

        self.assertEqual(
            {"slug", "display_name", "description", "tags", "what", "when", "steps"},
            set(normalized),
        )
        self.assertEqual("deploy-crane", normalized["slug"])
        self.assertEqual(["deploy", "crane"], normalized["tags"])
        self.assertEqual("What it does", normalized["what"])

    def test_normalize_generated_skill_keeps_the_slug_inside_the_column_width(self):
        normalized = assist._normalize_generated_skill(
            {**self.GENERATED_DRAFT, "slug": "s" * 400}
        )

        # skills.slug is varchar('slug', { length: 255 }).
        self.assertLessEqual(len(normalized["slug"]), 255)

    def test_normalize_assisted_skill_requires_an_assistant_message(self):
        for label, data in (
            ("missing", dict(self.GENERATED_DRAFT)),
            ("blank", {**self.GENERATED_DRAFT, "assistant_message": "  `` "}),
        ):
            with self.subTest(value=label):
                with self.assertRaises(ValueError) as caught:
                    assist._normalize_assisted_skill(data)
                self.assertEqual(
                    "missing required field: assistant_message", str(caught.exception)
                )

    def test_normalize_assisted_skill_still_requires_the_skill_fields(self):
        data = {**self.GENERATED_DRAFT, "assistant_message": "Drafted it."}
        data.pop("slug")

        with self.assertRaises(ValueError) as caught:
            assist._normalize_assisted_skill(data)
        self.assertEqual("missing required field: slug", str(caught.exception))

    def test_normalize_assisted_skill_adds_assistant_message_to_the_skill_keys(self):
        normalized = assist._normalize_assisted_skill(
            {**self.GENERATED_DRAFT, "assistant_message": "Drafted the skill."}
        )

        self.assertEqual(
            {
                "slug",
                "display_name",
                "description",
                "tags",
                "what",
                "when",
                "steps",
                "assistant_message",
            },
            set(normalized),
        )
        self.assertEqual("Drafted the skill.", normalized["assistant_message"])

    def test_normalize_assisted_project_requires_an_assistant_message(self):
        for label, data in (("missing", {}), ("blank", {"assistant_message": " '' "})):
            with self.subTest(value=label):
                with self.assertRaises(ValueError) as caught:
                    assist._normalize_assisted_project(data)
                self.assertEqual(
                    "missing required field: assistant_message", str(caught.exception)
                )

    def test_normalize_assisted_project_returns_the_project_keys(self):
        normalized = assist._normalize_assisted_project(
            {
                "assistant_message": "Drafted the project.",
                "title": "Crane rollout",
                "name": None,
                "description": 7,
                "roster_markdown": "\n\n- alice\n- bob  \n\n",
            }
        )

        self.assertEqual(
            {"assistant_message", "title", "name", "description", "roster_markdown"},
            set(normalized),
        )
        self.assertEqual("Crane rollout", normalized["title"])
        # Non-string fields are optional, so they fall back to empty rather than
        # failing the whole draft.
        self.assertEqual("", normalized["name"])
        self.assertEqual("", normalized["description"])
        self.assertEqual("- alice\n- bob", normalized["roster_markdown"])


class RunnerClaudeExecResultTest(unittest.TestCase):
    """A claude exec that didn't answer the requested JSON shape must fail closed.

    The claude engine always spawns the CLI with `--output-format json`, so
    claude.parse_result is the only thing between an unexpected stdout and
    a raw JSON blob reaching the caller as the assistant's reply (see its
    docstring). Its None returns, the is_error it lifts out of a 0-exit result
    and the message it recovers from a non-zero exit are each a separate /exec
    branch, so the parser and every branch it feeds are pinned here.
    """

    CLAUDE_AUTH = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}

    # What the CLI prints for a successful `--print --output-format json` run.
    CLAUDE_RESULT = {
        "type": "result",
        "subtype": "success",
        "is_error": False,
        "stop_reason": "end_turn",
        "duration_ms": 2431,
        "result": "Banana",
        "total_cost_usd": 0.0123,
        "usage": {
            "input_tokens": 11,
            "output_tokens": 3,
            "cache_creation_input_tokens": 5,
            "cache_read_input_tokens": 7,
        },
    }
    ERRORED_RESULT = {
        **CLAUDE_RESULT,
        "subtype": "error_during_execution",
        "is_error": True,
        "result": "Credit balance is too low",
    }

    UNKNOWN_USAGE = dict.fromkeys((
        "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens",
    ))

    def setUp(self):
        self.client = TestClient(runner_app.app)
        self._original_secret = runner_app.RUNNER_SHARED_SECRET
        self._original_run = runner_app.subprocess.run
        self._original_prompt_process = launch_stub.originals()
        runner_app.RUNNER_SHARED_SECRET = "runner-secret"

    def tearDown(self):
        runner_app.RUNNER_SHARED_SECRET = self._original_secret
        runner_app.subprocess.run = self._original_run
        launch_stub.restore(self._original_prompt_process)

    def stub_exec(self, returncode, stdout="", stderr=""):
        """Answer the one process /exec spawns with the given CLI outcome."""

        def fake_run(cmd, env=None, capture_output=False, text=False, timeout=None):
            return _FakeCompletedProcess(returncode, stdout=stdout, stderr=stderr)

        launch_stub.install(lambda cmd, *, env, timeout, cancelled=None: fake_run(
            cmd, env=env, capture_output=True, text=True, timeout=timeout
        ))

    def exec_claude(self):
        response = self.client.post(
            "/exec",
            json={
                "auth_json": self.CLAUDE_AUTH,
                "prompt": "Reply Banana if this works.",
                "engine": "claude",
                "timeout_seconds": 2.0,
            },
            headers={"x-runner-auth": "runner-secret"},
        )
        self.assertEqual(200, response.status_code, response.text)
        return response.json()

    def test_claude_exec_stops_at_a_stop_text_and_answers_with_the_text_before_it(self):
        seen = {}

        def stopping_run(cmd, *, env, timeout, cancelled=None, stop_when=None):
            seen["cmd"] = cmd
            lines = [
                {"type": "stream_event", "event": {"type": "content_block_start",
                                                   "content_block": {"type": "text", "text": ""}}},
                {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {
                    "type": "text_delta", "text": "<tool_call_x>{}</tool_call_x><tool_result_x>made up"}}},
            ]
            stdout = "".join(json.dumps(line) + "\n" for line in lines)
            self.assertTrue(stop_when(stdout.encode()))
            proc = subprocess.CompletedProcess(cmd, 0, stdout, "")
            proc.stopped_early = True
            return proc

        launch_stub.install(stopping_run)
        response = self.client.post(
            "/exec",
            json={"auth_json": self.CLAUDE_AUTH, "prompt": "p", "engine": "claude", "timeout_seconds": 2.0,
                  "builtin_tools": False, "stop_texts": ["<tool_result_x"]},
            headers={"x-runner-auth": "runner-secret"},
        )
        self.assertEqual(200, response.status_code, response.text)
        result = response.json()

        self.assertIn("--include-partial-messages", seen["cmd"])
        self.assertEqual("stream-json", seen["cmd"][seen["cmd"].index("--output-format") + 1])
        self.assertEqual("ok", result["status"])
        self.assertEqual("<tool_call_x>{}</tool_call_x>", result["output"])
        self.assertEqual("stop_sequence", result["native_stop_reason"])
        self.assertFalse(result["usage_known"])

    def test_claude_exec_reads_a_stream_json_run_that_ends_by_itself(self):
        lines = [
            {"type": "assistant", "message": {"content": [{"type": "text", "text": "first"}]}},
            {"type": "stream_event", "event": {"type": "content_block_delta"}},
            {"type": "assistant", "message": {"content": [{"type": "text", "text": "second"}]}},
            {**self.CLAUDE_RESULT, "type": "result", "result": "second"},
        ]
        parsed = claude.parse_result("".join(json.dumps(line) + "\n" for line in lines))
        self.assertEqual("first\n\nsecond", parsed["output"])
        self.assertTrue(parsed["usage_known"])

    def test_parse_claude_json_result_rejects_stdout_that_is_not_json(self):
        for label, stdout in (
            ("empty", ""),
            ("prose", "Banana"),
            ("truncated object", '{"result": "Banana"'),
            ("log line before the object", 'starting claude\n{"result": "Banana"}'),
        ):
            with self.subTest(stdout=label):
                self.assertIsNone(claude.parse_result(stdout))

    def test_parse_claude_json_result_rejects_json_without_a_result_field(self):
        for label, payload in (
            ("empty object", {}),
            ("error envelope", {"type": "result", "is_error": True, "error": "boom"}),
            ("usage only", {"usage": {"input_tokens": 11}}),
            ("non-text result", {"result": {"nested": "content"}}),
        ):
            with self.subTest(payload=label):
                self.assertIsNone(claude.parse_result(json.dumps(payload)))

    def test_parse_claude_json_result_rejects_json_that_is_not_an_object(self):
        for label, stdout in (
            ("array", '[{"result": "Banana"}]'),
            ("string", '"Banana"'),
            ("number", "12"),
            ("null", "null"),
            ("boolean", "true"),
        ):
            with self.subTest(payload=label):
                self.assertIsNone(claude.parse_result(stdout))

    def test_parse_claude_json_result_preserves_unknown_usage(self):
        for label, payload in (
            ("no usage key", {"result": "Banana"}),
            ("usage is null", {"result": "Banana", "usage": None}),
            ("usage is not an object", {"result": "Banana", "usage": [11, 3]}),
            ("members absent", {"result": "Banana", "usage": {"server_tool_use": {}}}),
            (
                "members are not numbers",
                {
                    "result": "Banana",
                    "usage": {
                        "input_tokens": "11",
                        "output_tokens": None,
                        "cache_creation_input_tokens": {"ephemeral_5m_input_tokens": 5},
                        "cache_read_input_tokens": [7],
                    },
                },
            ),
        ):
            with self.subTest(usage=label):
                parsed = claude.parse_result(json.dumps(payload))

                self.assertEqual("Banana", parsed["output"])
                self.assertFalse(parsed["usage_known"])
                self.assertEqual(self.UNKNOWN_USAGE, {key: parsed[key] for key in self.UNKNOWN_USAGE})

    def test_parse_claude_json_result_reads_the_reply_and_every_usage_total(self):
        parsed = claude.parse_result(json.dumps(self.CLAUDE_RESULT))

        self.assertEqual(
            {
                "output": "Banana",
                "is_error": False,
                "usage_known": True,
                "native_stop_reason": "end_turn",
                "finish_reason": "stop",
                "reasoning_tokens": None,
                "input_tokens": 11,
                "output_tokens": 3,
                "cache_creation_input_tokens": 5,
                "cache_read_input_tokens": 7,
            },
            parsed,
        )

    def test_exec_passes_native_usage_and_maps_only_recognized_stop_reasons(self):
        for native, mapped in (("end_turn", "stop"), ("stop_sequence", "stop"), ("max_tokens", "length"),
                               ("model_context_window_exceeded", "length"), ("refusal", "content_filter"),
                               ("future_reason", None), (None, None)):
            with self.subTest(native=native):
                usage = {**self.CLAUDE_RESULT["usage"], "output_tokens_details": {"thinking_tokens": 2}}
                self.stub_exec(0, stdout=json.dumps({**self.CLAUDE_RESULT, "usage": usage, "stop_reason": native}))
                result = self.exec_claude()
                self.assertEqual("ok", result["status"])
                self.assertEqual(native, result["native_stop_reason"])
                self.assertEqual(mapped, result["finish_reason"])
                self.assertTrue(result["usage_known"])
                self.assertEqual(2, result["reasoning_tokens"])

    def test_exec_treats_a_native_refusal_flagged_as_failure_as_an_error(self):
        for code in (0, 1):
            self.stub_exec(code, stdout=json.dumps({**self.ERRORED_RESULT, "stop_reason": "refusal"}))
            result = self.exec_claude()
            self.assertEqual("fail", result["status"])
            self.assertEqual(self.ERRORED_RESULT["result"], result["error"])

    def test_exec_keeps_invalid_counts_unknown_and_real_zero_measured(self):
        for value in (True, -1, 3.5, 2**60):
            self.stub_exec(0, stdout=json.dumps({"result": "", "usage": {"input_tokens": value, "output_tokens": 0}}))
            result = self.exec_claude()
            self.assertFalse(result["usage_known"])
            self.assertIsNone(result["input_tokens"])
            self.assertEqual(0, result["output_tokens"])

    def test_parse_claude_json_result_reads_every_text_block_of_the_final_answer(self):
        # `--verbose` json: the result's `result` is only the last block's text.
        # An answer that thinks between two text blocks kept 8 characters
        # (`[SILENT]`) of a 10k-token answer (Hermes, 2026-12-06 16:00 UTC).
        def assistant(*blocks):
            return {"type": "assistant", "message": {"content": list(blocks)}}

        messages = [
            {"type": "system", "subtype": "init"},
            assistant({"type": "text", "text": "Earlier turn."}),
            {"type": "user", "message": {"content": [{"type": "tool_result", "content": "x"}]}},
            assistant({"type": "thinking", "thinking": "plan"}),
            assistant({"type": "text", "text": "<tool_call>{\"name\": \"skill_view\"}</tool_call> checking"}),
            assistant({"type": "thinking", "thinking": "more"}),
            assistant({"type": "text", "text": "[SILENT]"}),
            {**self.CLAUDE_RESULT, "type": "result", "result": "[SILENT]"},
        ]
        parsed = claude.parse_result(json.dumps(messages))

        self.assertEqual(
            '<tool_call>{"name": "skill_view"}</tool_call> checking\n\n[SILENT]', parsed["output"]
        )
        self.assertEqual(11, parsed["input_tokens"])
        # An error result keeps the CLI's error text, and a list without text
        # blocks falls back to the result.
        errored = [assistant({"type": "text", "text": "partial"}), {**self.ERRORED_RESULT, "type": "result"}]
        self.assertEqual("Credit balance is too low", claude.parse_result(json.dumps(errored))["output"])
        bare = [{**self.CLAUDE_RESULT, "type": "result"}]
        self.assertEqual("Banana", claude.parse_result(json.dumps(bare))["output"])
        self.assertIsNone(claude.parse_result(json.dumps([assistant({"type": "text", "text": "x"})])))

    def test_parse_claude_json_result_lifts_is_error_out_of_a_result(self):
        parsed = claude.parse_result(json.dumps(self.ERRORED_RESULT))

        self.assertTrue(parsed["is_error"])
        self.assertEqual("Credit balance is too low", parsed["output"])

    def test_exec_fails_closed_when_a_zero_exit_claude_prints_another_shape(self):
        """Raw stdout must not reach the caller as the assistant's reply."""
        for label, stdout in (
            ("prose", "Banana"),
            ("array", '[{"result": "Banana"}]'),
            ("object without result", '{"type": "result", "is_error": false}'),
        ):
            with self.subTest(stdout=label):
                self.stub_exec(0, stdout=stdout)

                body = self.exec_claude()

                self.assertEqual("fail", body["status"])
                self.assertEqual(
                    "claude exec returned an unexpected output format", body["error"]
                )
                self.assertEqual("", body["output"])

    def test_exec_fails_when_a_zero_exit_result_is_flagged_is_error(self):
        self.stub_exec(0, stdout=json.dumps(self.ERRORED_RESULT))

        body = self.exec_claude()

        self.assertEqual("fail", body["status"])
        self.assertEqual("Credit balance is too low", body["error"])
        self.assertEqual("", body["output"])

    def test_exec_prefers_the_parsed_message_over_stderr_on_a_non_zero_exit(self):
        for label, stdout, expected in (
            ("json result", json.dumps(self.ERRORED_RESULT), "Credit balance is too low"),
            ("no parsable result", "", "claude: command failed"),
        ):
            with self.subTest(stdout=label):
                self.stub_exec(1, stdout=stdout, stderr="claude: command failed")

                body = self.exec_claude()

                self.assertEqual("fail", body["status"])
                self.assertEqual(expected, body["error"])
                self.assertEqual("", body["output"])


class RunnerSubprocessEnvIsolationTest(unittest.TestCase):
    """Pin the allowlist that keeps runner secrets out of agent subprocesses.

    engine_env.minimal_subprocess_env is the only thing between the runner's own process
    environment -- which holds RUNNER_SHARED_SECRET and the AUTH_RUNNER_* values
    it shares with the API -- and a model-driven codex/claude process. An
    `os.environ.copy()` here, or one extra allow-listed name, would hand that
    secret to the agent, so the allowlist and both env preparers built on it are
    asserted against _SUBPROCESS_ENV_ALLOWLIST itself.
    """

    # Secrets and unrelated operational variables that must never cross over.
    AMBIENT_SECRETS = {
        "RUNNER_SHARED_SECRET": "runner-shared-secret",
        "AUTH_RUNNER_SHARED_SECRET": "auth-runner-shared-secret",
        "AUTH_RUNNER_URL": "https://runner.example.invalid",
        "DATABASE_URL": "postgres://orchestrator:password@db/orchestrator",
    }
    # Only part of the allowlist is set, so the unset names cover the other half
    # of minimal_subprocess_env: absent variables are omitted, not set empty.
    AMBIENT_ALLOWLISTED = {
        "PATH": "/usr/local/bin:/usr/bin",
        "LANG": "C.UTF-8",
        "TZ": "UTC",
    }

    # Names each preparer sets itself, on top of what the allowlist let through.
    CODEX_OWN_KEYS = {
        "HOME",
        "TMPDIR",
        "TMP",
        "TEMP",
        "CODEX_SYNC_BASE_URL",
        "CODEX_SYNC_OPTIONAL",
        "CODEX_SYNC_BAKED",
        "CODEX_EXEC_SERVER_URL",
    }
    CLAUDE_OWN_KEYS = {"HOME", "TMPDIR", "TMP", "TEMP", "ANTHROPIC_API_KEY", "ENABLE_CLAUDEAI_MCP_SERVERS",
                       "CLAUDE_CODE_DISABLE_ATTACHMENTS", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"}

    def setUp(self):
        self._home_parent = tempfile.mkdtemp(prefix="runner-env-isolation-")
        self._original_home_parent = engine_env.RUNNER_HOME_PARENT
        engine_env.RUNNER_HOME_PARENT = self._home_parent
        self._original_environ = dict(os.environ)
        os.environ.clear()
        os.environ.update(self.AMBIENT_SECRETS)
        os.environ.update(self.AMBIENT_ALLOWLISTED)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._original_environ)
        engine_env.RUNNER_HOME_PARENT = self._original_home_parent
        shutil.rmtree(self._home_parent, ignore_errors=True)

    def assertNoSecrets(self, env, allowed):
        self.assertEqual(set(), set(env) - allowed)
        for name in self.AMBIENT_SECRETS:
            self.assertNotIn(name, env)

    def test_minimal_subprocess_env_passes_only_set_allowlisted_names(self):
        env = engine_env.minimal_subprocess_env()

        self.assertNoSecrets(env, set(engine_env.SUBPROCESS_ENV_ALLOWLIST))
        # Set allow-listed names keep their ambient value; unset ones are dropped.
        self.assertEqual(self.AMBIENT_ALLOWLISTED, env)

    def test_prepare_codex_env_adds_nothing_but_its_own_names(self):
        env, home_dir, _auth_path = codex.prepare_env(
            {"tokens": {"access_token": "sk-openai-valid-test-token"}}
        )

        try:
            self.assertNoSecrets(
                env, set(engine_env.SUBPROCESS_ENV_ALLOWLIST) | self.CODEX_OWN_KEYS
            )
            self.assertEqual(self.AMBIENT_ALLOWLISTED["PATH"], env["PATH"])
        finally:
            shutil.rmtree(home_dir, ignore_errors=True)

    def test_prepare_claude_env_adds_nothing_but_its_own_names(self):
        env, home_dir, _auth_path = claude.prepare_env(
            {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}
        )

        try:
            self.assertNoSecrets(
                env, set(engine_env.SUBPROCESS_ENV_ALLOWLIST) | self.CLAUDE_OWN_KEYS
            )
            self.assertEqual(self.AMBIENT_ALLOWLISTED["PATH"], env["PATH"])
        finally:
            shutil.rmtree(home_dir, ignore_errors=True)


RUNNER_DIR = os.path.dirname(os.path.abspath(__file__))
# `app.py` keeps the routes; the probes that report auth_readback live in the engine modules.
APP_SOURCE_PATHS = [os.path.join(RUNNER_DIR, name) for name in ("app.py", "claude.py", "codex.py")]


class RunnerCredentialReadbackTest(unittest.TestCase):
    """_credential_readback is the runner's half of the auth self-heal handshake.

    canonical-auth-store.ts reads `auth_readback` and the `updated_auth` blob to
    decide whether a probe rewrote the native credential file: 'error', or an
    'updated' with no replacement bytes, becomes runner_updated_auth_invalid,
    while 'unchanged' must never carry a replacement lineage. Each post-probe
    state is asserted against a real file on disk, including the 400-character
    cap that keeps a runaway exception message out of the verdict, and the state
    names themselves are pinned against every literal app.py assigns.
    """

    ORIGINAL = {
        "claudeAiOauth": {
            "accessToken": "sk-ant-oat01-original-token",
            "refreshToken": "sk-ant-ort01-original-token",
            "expiresAt": 1893456000000,
        }
    }
    # The states canonical-auth-store.ts branches on; 'not_applicable' is what
    # the probe paths that never write a credential file report.
    KNOWN_STATES = {"unchanged", "updated", "error", "not_applicable"}

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.auth_path = os.path.join(self._tmp.name, ".credentials.json")

    def write_credentials(self, text):
        with open(self.auth_path, "w", encoding="utf-8") as fh:
            fh.write(text)

    def readback(self, path=None):
        return claude.credential_readback(path or self.auth_path, self.ORIGINAL)

    def assertReadbackError(self, result, expected_error=None):
        """An error verdict never doubles as a replacement lineage."""
        self.assertEqual("error", result["auth_readback"])
        self.assertNotIn("updated_auth", result)
        error = result["auth_readback_error"]
        self.assertNotEqual("", error)
        self.assertLessEqual(len(error), 400)
        if expected_error is not None:
            self.assertEqual(expected_error, error)
        return error

    def test_missing_credential_file_is_an_error_naming_the_exception(self):
        # The file the probe was meant to leave behind is simply not there.
        error = self.assertReadbackError(self.readback())

        self.assertIn("FileNotFoundError", error)

    def test_unparsable_credential_file_is_an_error_naming_the_exception(self):
        self.write_credentials('{"claudeAiOauth": ')

        error = self.assertReadbackError(self.readback())

        self.assertIn("JSONDecodeError", error)

    def test_long_exception_message_is_truncated_to_400_characters(self):
        # A missing path is reported verbatim, so a long enough one is the
        # cheapest way to produce an over-length exception message.
        long_path = os.path.join(self._tmp.name, *["d" * 120] * 5, ".credentials.json")

        error = self.assertReadbackError(self.readback(long_path))

        self.assertEqual(400, len(error))
        self.assertTrue(error.startswith("FileNotFoundError: "), error)
        # Truncated, not merely short: the tail of the path did not survive.
        self.assertNotIn(long_path, error)

    def test_non_object_json_is_an_error_rather_than_a_replacement(self):
        for label, contents in [
            ("empty array", "[]"),
            ("array of objects", '[{"accessToken": "sk-ant-oat01-rotated"}]'),
            ("number", "42"),
            ("string", '"sk-ant-oat01-rotated"'),
            ("null", "null"),
        ]:
            with self.subTest(contents=label):
                self.write_credentials(contents)

                self.assertReadbackError(
                    self.readback(), "credential file did not contain a JSON object"
                )

    def test_identical_object_is_unchanged_with_no_replacement_bytes(self):
        # Comparison is on the parsed object, so a CLI that rewrites the same
        # credentials with different formatting is still 'unchanged'.
        for label, contents in [
            ("as written", json.dumps(self.ORIGINAL)),
            ("reserialized", json.dumps(self.ORIGINAL, indent=2, sort_keys=True)),
        ]:
            with self.subTest(contents=label):
                self.write_credentials(contents)

                self.assertEqual({"auth_readback": "unchanged"}, self.readback())

    def test_differing_object_is_updated_and_carries_the_files_contents(self):
        rotated = {
            "claudeAiOauth": {
                "accessToken": "sk-ant-oat01-rotated-token",
                "refreshToken": "sk-ant-ort01-rotated-token",
                "expiresAt": 1893542400000,
            }
        }
        for label, updated in [
            ("rotated tokens", rotated),
            # Claude clearing its credential file is a change like any other:
            # the API decides what an empty object means, the runner reports it.
            ("emptied file", {}),
        ]:
            with self.subTest(contents=label):
                self.write_credentials(json.dumps(updated))

                self.assertEqual(
                    {"auth_readback": "updated", "updated_auth": updated}, self.readback()
                )

    def test_every_auth_readback_literal_in_app_is_a_known_state(self):
        trees = []
        for path in APP_SOURCE_PATHS:
            with open(path, encoding="utf-8") as fh:
                trees.append(ast.parse(fh.read()))

        def is_auth_readback_key(node):
            return isinstance(node, ast.Constant) and node.value == "auth_readback"

        assigned = set()
        for node in (node for tree in trees for node in ast.walk(tree)):
            if isinstance(node, ast.Dict):
                for key, value in zip(node.keys, node.values):
                    if is_auth_readback_key(key) and isinstance(value, ast.Constant):
                        assigned.add(value.value)
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    if (
                        isinstance(target, ast.Subscript)
                        and is_auth_readback_key(target.slice)
                        and isinstance(node.value, ast.Constant)
                    ):
                        assigned.add(node.value.value)

        self.assertNotEqual(set(), assigned)
        self.assertEqual(
            set(),
            assigned - self.KNOWN_STATES,
            f"app.py reports auth_readback states the API does not handle: "
            f"{sorted(assigned - self.KNOWN_STATES, key=repr)}",
        )


class RunnerCredentialFileTest(unittest.TestCase):
    """Pin how the runner lands a live credential on disk for a CLI to read.

    Both _prepare_*_env write a secret into a throwaway HOME, so the file has to
    stay inside that HOME and stay mode 0600. Codex gets the posted auth.json
    verbatim, but Claude gets only the _claude_native_credentials projection:
    current Claude versions rewrite a non-native envelope (the orchestrator's
    last_refresh/auths metadata) to an empty object, which _credential_readback
    then reports to the API as a destructive token rotation.
    """

    CODEX_AUTH = {
        "OPENAI_API_KEY": None,
        "tokens": {
            "access_token": "ey-chatgpt-access-token",
            "refresh_token": "ey-chatgpt-refresh-token",
            "account_id": "acct-test-1234",
        },
        "last_refresh": "2026-07-29T00:00:00Z",
        "auths": {
            "api.openai.com": {
                "token": "ey-chatgpt-access-token",
                "token_type": "bearer",
            }
        },
    }
    CLAUDE_OAUTH_AUTH = {
        "claudeAiOauth": {
            "accessToken": "sk-ant-oat01-test-token",
            "refreshToken": "sk-ant-ort01-test-token",
            "expiresAt": 123456789,
            "scopes": ["user:inference"],
        },
        "last_refresh": "2026-07-29T00:00:00Z",
        "auths": {
            "api.anthropic.com": {
                "token": "sk-ant-oat01-test-token",
                "token_type": "bearer",
            }
        },
    }
    # An api-key envelope carries no OAuth block, so the projection is already
    # the native shape; what it still has to pin is that the write adds nothing.
    CLAUDE_API_KEY_AUTH = {"api_key": "sk-ant-api03-test-key"}

    def setUp(self):
        self._home_parent = tempfile.mkdtemp(prefix="runner-credential-file-")
        self._original_home_parent = engine_env.RUNNER_HOME_PARENT
        engine_env.RUNNER_HOME_PARENT = self._home_parent

    def tearDown(self):
        engine_env.RUNNER_HOME_PARENT = self._original_home_parent
        shutil.rmtree(self._home_parent, ignore_errors=True)

    def prepare(self, prepare_env, auth_json):
        _env, home_dir, auth_path = prepare_env(auth_json)
        self.addCleanup(shutil.rmtree, home_dir, ignore_errors=True)
        return home_dir, auth_path

    def assertPrivateCredential(self, home_dir, auth_path):
        home_real = os.path.realpath(home_dir)
        auth_real = os.path.realpath(auth_path)
        self.assertEqual(home_real, os.path.commonpath([home_real, auth_real]))
        self.assertNotEqual(home_real, auth_real)
        self.assertEqual(0o600, stat.S_IMODE(os.stat(auth_path).st_mode))

    def read_credential(self, auth_path):
        with open(auth_path, "r", encoding="utf-8") as fh:
            return json.load(fh)

    def test_codex_credential_file_is_private_and_refresh_stripped(self):
        home_dir, auth_path = self.prepare(codex.prepare_env, self.CODEX_AUTH)

        self.assertEqual(os.path.join(home_dir, ".codex", "auth.json"), auth_path)
        self.assertPrivateCredential(home_dir, auth_path)
        # Verbatim except the refresh token, which is blanked on every endpoint.
        self.assertEqual(
            codex.probe_auth(self.CODEX_AUTH), self.read_credential(auth_path)
        )

    def test_claude_credential_file_is_private_and_refresh_stripped(self):
        for label, auth_json in (
            ("oauth", self.CLAUDE_OAUTH_AUTH),
            ("api key", self.CLAUDE_API_KEY_AUTH),
        ):
            with self.subTest(credential=label):
                home_dir, auth_path = self.prepare(claude.prepare_env, auth_json)

                self.assertEqual(
                    os.path.join(home_dir, ".claude", ".credentials.json"), auth_path
                )
                self.assertPrivateCredential(home_dir, auth_path)
                written = self.read_credential(auth_path)
                self.assertEqual(claude.probe_credentials(auth_json), written)
                self.assertNotIn("last_refresh", written)
                self.assertNotIn("auths", written)


if __name__ == "__main__":
    unittest.main()


class KimiVerificationRouteTest(unittest.TestCase):
    def test_kimi_verification_is_authenticated_and_access_only(self):
        from fastapi.testclient import TestClient
        from unittest.mock import patch
        with patch.object(runner_app, "RUNNER_SHARED_SECRET", "test-secret"), \
             patch.object(runner_app.kimi, "verify", return_value={"status": "ok", "auth_readback": "unchanged"}) as verify:
            client = TestClient(runner_app.app)
            self.assertEqual(401, client.post("/verify-kimi", json={"auth_json": {}}).status_code)
            verify.assert_not_called()
            response = client.post("/verify-kimi", json={"auth_json": {"test": "canonical"}, "timeout_seconds": 5},
                                   headers={"x-runner-auth": "test-secret"})
            self.assertEqual(200, response.status_code)
            verify.assert_called_once_with({"test": "canonical"}, 5)
            self.assertNotIn("updated_auth", response.json())


class VerifyClaudeTimeoutTest(unittest.TestCase):
    """A timeout that escapes the Claude probe answers 504, as /verify does."""

    def test_verify_claude_answers_a_timeout_with_504(self):
        client = TestClient(runner_app.app, raise_server_exceptions=False)
        for path, target in (("/verify", codex), ("/verify-claude", claude)):
            with self.subTest(path=path), \
                    patch.object(runner_app, "RUNNER_SHARED_SECRET", "s"), \
                    patch.object(target, "verify", side_effect=subprocess.TimeoutExpired("cli", 1)):
                response = client.post(path, json={"auth_json": {}}, headers={"x-runner-auth": "s"})
                self.assertEqual(504, response.status_code, response.text)
                self.assertEqual({"detail": "probe timeout"}, response.json())
