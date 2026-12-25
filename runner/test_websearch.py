import asyncio
import io
import json
import os
import subprocess
import sys
import tempfile
import tomllib
import unittest
from urllib.parse import urlparse

from fastapi import HTTPException

import app as runner_app
import assist  # noqa: F401
import claude  # noqa: F401
import codex  # noqa: F401
import engine_env  # noqa: F401
import engines  # noqa: F401
from launch_stub import patch_launch  # noqa: F401
import websearch

asyncio.set_event_loop(asyncio.new_event_loop())

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures", "websearch")
AUTH = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test"}}
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="


def fixture(name: str) -> str:
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as fh:
        return fh.read()


def line(event: dict) -> str:
    return json.dumps(event)


def call_event(tool_id: str, query: str) -> str:
    return line({"type": "assistant", "parent_tool_use_id": None, "message": {"content": [
        {"type": "tool_use", "id": tool_id, "name": "WebSearch", "input": {"query": query, "mode": "standard"}},
    ]}})


def result_event(text: str = "answer", subtype: str = "success") -> str:
    return line({"type": "result", "subtype": subtype, "is_error": subtype != "success", "result": text,
                 "stop_reason": "end_turn", "usage": {"input_tokens": 1, "output_tokens": 2,
                                                      "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}})


class OptionsTest(unittest.TestCase):
    def test_accepts_the_three_options(self):
        self.assertEqual(websearch.validate_options({}), {})
        self.assertEqual(
            websearch.validate_options({"max_uses": 3, "allowed_domains": [" example.com ", "docs.example.org/api"]}),
            {"max_uses": 3, "allowed_domains": ["example.com", "docs.example.org/api"]},
        )
        self.assertEqual(websearch.validate_options({"blocked_domains": ["spam.test"]}), {"blocked_domains": ["spam.test"]})

    def test_refuses_what_it_cannot_honor(self):
        for options in (
            {"user_location": {"type": "approximate", "city": "Berlin"}},
            {"allowed_domains": ["a.test"], "blocked_domains": ["b.test"]},
            {"max_uses": 0},
            {"max_uses": True},
            {"max_uses": websearch.MAX_USES_LIMIT + 1},
            {"allowed_domains": []},
            {"allowed_domains": ["https://a.test"]},
            {"blocked_domains": "a.test"},
            {"user_location": {"city": "Berlin"}},
            [],
        ):
            with self.subTest(options=options), self.assertRaises(websearch.PolicyError):
                websearch.validate_options(options)

    def test_codex_takes_domains_and_a_location(self):
        location = {"timezone": "Europe/Berlin", "city": 'Si"egen', "country": "DE"}
        policy = websearch.validate_options({"allowed_domains": ["a.test"], "user_location": location, "max_uses": None}, "codex")
        settings = websearch.codex_settings(policy)
        self.assertEqual(settings, [
            'web_search="live"',
            'tools.web_search={allowed_domains=["a.test"],location={country="DE",city="Si\\"egen",timezone="Europe/Berlin"}}',
        ])
        self.assertEqual(tomllib.loads(settings[1])["tools"]["web_search"]["location"], location)
        self.assertEqual(websearch.codex_settings({}), ['web_search="live"'])
        for options in ({"max_uses": 1}, {"blocked_domains": ["b.test"]}, {"user_location": {}}, {"user_location": {"zip": "1"}},
                        {"user_location": {"city": "a\nb"}}, {"user_location": {"city": 1}}, {"allowed_domains": ["a\n.test"]}):
            with self.subTest(options=options), self.assertRaises(websearch.PolicyError):
                websearch.validate_options(options, "codex")

    def test_turn_ceiling(self):
        self.assertEqual(websearch.max_turns({"max_uses": 2}), 4)
        self.assertEqual(websearch.max_turns({}), websearch.DEFAULT_MAX_TURNS)


class HookTest(unittest.TestCase):
    def test_denies_past_max_uses_and_replaces_model_domains(self):
        policy = {"max_uses": 1, "blocked_domains": ["spam.test"]}
        allowed = websearch.hook_decision(policy, {"query": "q", "mode": "standard", "allowed_domains": ["x.test"]}, 0)
        self.assertEqual(allowed["hookSpecificOutput"]["permissionDecision"], "allow")
        self.assertEqual(allowed["hookSpecificOutput"]["updatedInput"],
                         {"query": "q", "mode": "standard", "blocked_domains": ["spam.test"]})
        denied = websearch.hook_decision(policy, {"query": "q"}, 1)
        self.assertEqual(denied["hookSpecificOutput"]["permissionDecision"], "deny")
        self.assertIn(websearch.DENY_MARKER, denied["hookSpecificOutput"]["permissionDecisionReason"])

    def test_without_policy_strips_model_domains(self):
        decision = websearch.hook_decision({}, {"query": "q", "blocked_domains": ["x.test"]}, 99)
        self.assertEqual(decision["hookSpecificOutput"]["updatedInput"], {"query": "q"})

    def test_hook_process_counts_calls_in_its_own_isolated_interpreter(self):
        with tempfile.TemporaryDirectory() as home:
            settings, _mcp = websearch.prepare(home, {"max_uses": 2})
            command = json.loads(settings)["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            self.assertIn(" -I ", command)
            decisions = []
            for _ in range(3):
                proc = subprocess.run(command, shell=True, input=json.dumps({"tool_input": {"query": "q"}}),
                                      capture_output=True, text=True, timeout=20, cwd=home, env={})
                self.assertEqual(proc.returncode, 0, proc.stderr)
                decisions.append(json.loads(proc.stdout)["hookSpecificOutput"]["permissionDecision"])
            self.assertEqual(decisions, ["allow", "allow", "deny"])

    def test_hook_main_reads_stdin(self):
        with tempfile.TemporaryDirectory() as home:
            websearch.prepare(home, {"allowed_domains": ["a.test"]})
            out = io.StringIO()
            websearch.hook_main(os.path.join(home, websearch.POLICY_FILE), io.StringIO('{"tool_input":{"query":"q"}}'), out)
            self.assertEqual(json.loads(out.getvalue())["hookSpecificOutput"]["updatedInput"],
                             {"query": "q", "allowed_domains": ["a.test"]})


    def test_hook_fails_closed(self):
        with tempfile.TemporaryDirectory() as home:
            settings, _mcp = websearch.prepare(home, {"allowed_domains": ["a.test"]})
            command = json.loads(settings)["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            policy_path = os.path.join(home, websearch.POLICY_FILE)
            for corrupt in ("{not json", None):
                if corrupt is None:
                    os.remove(policy_path)
                else:
                    with open(policy_path, "w", encoding="utf-8") as fh:
                        fh.write(corrupt)
                proc = subprocess.run(command, shell=True, input=json.dumps({"tool_input": {"query": "q"}}),
                                      capture_output=True, text=True, timeout=20, cwd=home, env={})
                self.assertEqual(proc.returncode, 0, proc.stderr)
                out = json.loads(proc.stdout)["hookSpecificOutput"]
                self.assertEqual(out["permissionDecision"], "deny")
                self.assertNotIn(websearch.DENY_MARKER, out["permissionDecisionReason"])
            out = io.StringIO()
            websearch.hook_main(os.path.join(home, "missing.json"), io.StringIO("not json"), out)
            self.assertEqual(json.loads(out.getvalue())["hookSpecificOutput"]["permissionDecision"], "deny")


class CommandTest(unittest.TestCase):
    def test_only_the_web_search_tool_and_no_inherited_settings(self):
        with tempfile.TemporaryDirectory() as home:
            cmd = websearch.build_command("/usr/local/bin/claude", home_dir=home, policy={"max_uses": 3},
                                          model="claude-opus-5-5", system_file="/h/system.txt")
        joined = " ".join(cmd)
        for expected in ("--tools WebSearch", "--allowedTools WebSearch", "--strict-mcp-config",
                         "--no-session-persistence", "--max-turns 5", "--output-format stream-json",
                         "--verbose", "--model claude-opus-5-5", "--system-prompt-file /h/system.txt"):
            self.assertIn(expected, joined)
        self.assertEqual(cmd[cmd.index("--setting-sources") + 1], "")
        settings = json.loads(cmd[cmd.index("--settings") + 1])
        self.assertEqual(settings["permissions"]["deny"], ["Read"])
        self.assertIn("PreToolUse", settings["hooks"])

    def test_dockerfile_ships_the_module(self):
        with open(os.path.join(HERE, "Dockerfile"), encoding="utf-8") as fh:
            text = fh.read()
        copy = next(row for row in text.splitlines() if row.startswith("COPY --chmod=0644 app.py"))
        self.assertIn(" websearch.py ", copy)


class ParseTest(unittest.TestCase):
    def test_recorded_streams_parse_to_the_recorded_exec_results(self):
        for name in ("blocked-domains", "max-uses"):
            with self.subTest(fixture=name):
                parsed = websearch.parse_stream_result(fixture(f"claude-2.1.332-web-search-{name}.stream.jsonl"))
                self.assertFalse(parsed.pop("is_error"))
                self.assertIsNone(parsed.pop("error_subtype"))
                expected = json.loads(fixture(f"claude-2.1.332-web-search-{name}.exec.json"))
                for key in ("latency_ms", "reachable", "status"):
                    expected.pop(key)
                self.assertEqual(parsed, expected)

    def test_max_uses_recording(self):
        parsed = websearch.parse_stream_result(fixture("claude-2.1.332-web-search-max-uses.stream.jsonl"))
        blocks = parsed["web_search"]["content"]
        self.assertEqual([b["type"] for b in blocks], ["web_search", "web_search", "text"])
        self.assertTrue(blocks[0]["id"].startswith("srvtoolu_"))
        # The recording ran with allowed_domains python.org / nodejs.org.
        hosts = {urlparse(hit["url"]).hostname for hit in blocks[0]["results"]}
        self.assertTrue(hosts and all(h.endswith(("python.org", "nodejs.org")) for h in hosts), hosts)
        self.assertEqual(blocks[1], {"type": "web_search", "id": None, "query": blocks[1]["query"], "error_code": "max_uses_exceeded"})
        self.assertEqual(parsed["web_search"]["requests"], 1)
        self.assertEqual(parsed["output"], blocks[2]["text"])

    def test_error_strings_budget_and_failed_calls(self):
        def user(tool_id, structured, text="r", is_error=False):
            return line({"type": "user", "parent_tool_use_id": None, "tool_use_result": structured, "message": {"content": [
                {"type": "tool_result", "tool_use_id": tool_id, "content": text, "is_error": is_error}]}})
        stream = "\n".join([
            call_event("toolu_1", "one"),
            user("toolu_1", {"query": "one", "results": ["Web search error: too_many_requests", "summary"]}),
            call_event("toolu_2", "two"),
            user("toolu_2", {"query": "two", "results": ["Web search was not performed: this turn's web search budget is used up"]}),
            call_event("toolu_3", "three"),
            user("toolu_3", "Error: cut off", text="The search was cut off before any results arrived.", is_error=True),
            call_event("toolu_4", "four"),
            user("toolu_4", {"query": "four", "results": ["Web search error: something_new"]}),
            call_event("toolu_5", "five"),
            result_event(),
        ])
        blocks = websearch.parse_stream_result(stream)["web_search"]["content"]
        self.assertEqual([(b["query"], b.get("error_code")) for b in blocks], [
            ("one", "too_many_requests"), ("two", "too_many_requests"), ("three", "unavailable"),
            ("four", "unavailable"), ("five", "unavailable"),
        ])

    def test_several_results_in_one_message_use_the_links_lines(self):
        links_a = json.dumps([{"title": "A", "url": "https://a.test/"}])
        links_b = json.dumps([{"title": "B", "url": "https://b.test/"}])
        stream = "\n".join([
            call_event("toolu_1", "one"),
            call_event("toolu_2", "two"),
            line({"type": "user", "parent_tool_use_id": None, "tool_use_result": {"results": []}, "message": {"content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": f'Web search results for query: "one"\n\nLinks: {links_a}\n\nsummary'},
                {"type": "tool_result", "tool_use_id": "toolu_2", "content": f'Web search results for query: "two"\n\nLinks: {links_b}\n'},
            ]}}),
            result_event(),
        ])
        parsed = websearch.parse_stream_result(stream)
        self.assertEqual([b["results"] for b in parsed["web_search"]["content"]],
                         [[{"url": "https://a.test/", "title": "A"}], [{"url": "https://b.test/", "title": "B"}]])
        self.assertEqual(parsed["web_search"]["requests"], 2)

    def test_subagent_events_are_ignored_and_malformed_streams_fail_closed(self):
        nested = line({"type": "assistant", "parent_tool_use_id": "toolu_x", "message": {"content": [{"type": "text", "text": "inner"}]}})
        parsed = websearch.parse_stream_result("\n".join([nested, result_event("outer")]))
        self.assertEqual(parsed["web_search"]["content"], [])
        self.assertIsNone(websearch.parse_stream_result("\n".join(["not json", result_event()])))
        self.assertIsNone(websearch.parse_stream_result(call_event("toolu_1", "q")))
        self.assertTrue(websearch.parse_stream_result(result_event("", "error_max_turns"))["is_error"])


class ExecTest(unittest.TestCase):
    def payload(self, **extra):
        return runner_app.ExecRequest(**{"auth_json": AUTH, "engine": "claude", "prompt": "user: hi",
                                         "model": "claude-opus-5-5", "timeout_seconds": 30, **extra})

    def test_runs_the_bounded_turn_in_the_private_home(self):
        stdout = fixture("claude-2.1.332-web-search-max-uses.stream.jsonl")
        proc = subprocess.CompletedProcess([], 0, stdout=stdout, stderr="")
        with patch_launch(return_value=proc) as launch:
            result = runner_app._exec_prompt(self.payload(web_search={"max_uses": 1}))
        cmd = launch.call_args.args[0]
        self.assertIn("stream-json", cmd)
        home = launch.call_args.kwargs["cwd"]
        self.assertTrue(home.startswith(engine_env.RUNNER_HOME_PARENT))
        self.assertFalse(os.path.exists(home))
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["web_search"]["protocol"], websearch.PROTOCOL)
        self.assertEqual(result["native_stop_reason"], "end_turn")
        self.assertNotIn("is_error", result)

    def test_a_large_conversation_stays_off_the_command_line(self):
        big = "x" * (runner_app.ARGV_SAFE_BYTES + 10)
        seen = {}

        def run(cmd, **kwargs):
            with open(kwargs["stdin_path"], encoding="utf-8") as prompt, \
                    open(cmd[cmd.index("--system-prompt-file") + 1], encoding="utf-8") as system:
                seen.update(cmd=cmd, env=kwargs["env"], prompt=prompt.read(), system=system.read())
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="x")

        with patch_launch(side_effect=run):
            runner_app._exec_prompt(self.payload(web_search={}, prompt=big, system=big))
        self.assertEqual((seen["prompt"], seen["system"]), (big, big))
        self.assertLess(max(map(len, seen["cmd"])), 4096)
        self.assertEqual(seen["env"]["CLAUDE_CODE_DISABLE_ATTACHMENTS"], "1")

    def test_plain_claude_exec_is_unchanged(self):
        proc = subprocess.CompletedProcess([], 0, stdout=json.dumps({"result": "hi", "usage": {}}), stderr="")
        with patch_launch(return_value=proc) as launch:
            result = runner_app._exec_prompt(self.payload())
        cmd = launch.call_args.args[0]
        self.assertEqual(cmd[cmd.index("--output-format") + 1], "json")
        self.assertEqual(cmd[cmd.index("--tools") + 1], "")
        self.assertNotIn("web_search", result)

    def test_failures_never_return_the_transcript(self):
        transcript = fixture("claude-2.1.332-web-search-max-uses.stream.jsonl")
        cases = (
            ("nonzero exit", subprocess.CompletedProcess([], 1, stdout="garbage", stderr="boom"), "boom"),
            ("unexpected format", subprocess.CompletedProcess([], 0, stdout="garbage", stderr=""),
             "claude exec returned an unexpected output format"),
            ("max turns", subprocess.CompletedProcess([], 0, stdout="\n".join([transcript.strip().rsplit("\n", 1)[0],
                                                                                 result_event("", "error_max_turns")]), stderr=""),
             f"claude web search turn exceeded {websearch.max_turns({'max_uses': 1})} turns"),
        )
        for label, proc, message in cases:
            with self.subTest(case=label), patch_launch(return_value=proc):
                result = runner_app._exec_prompt(self.payload(web_search={"max_uses": 1}))
                self.assertEqual((result["status"], result["error"], result["output"]), ("fail", message, ""))
                self.assertNotIn("web_search", result)

    def test_a_tool_turn_stops_at_its_markers_and_keeps_the_searches(self):
        def delta(text):
            return line({"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}}})

        def block(text):
            return line({"type": "assistant", "parent_tool_use_id": None, "message": {"content": [{"type": "text", "text": text}]}})

        searched = [delta("Searching."), block("Searching."), call_event("toolu_1", "q"), line({
            "type": "user", "parent_tool_use_id": None,
            "tool_use_result": {"query": "q", "results": [{"tool_use_id": "srvtoolu_1", "content": [{"title": "A", "url": "https://a.test/"}]}]},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "x"}]}})]
        search = {"type": "web_search", "id": "srvtoolu_1", "query": "q", "results": [{"url": "https://a.test/", "title": "A"}]}
        start = {"type": "text", "text": "Searching."}
        call = '<call>{"name": "f"}</call>'
        cases = {
            "after a search": ([*searched, delta(f"So {call}"), block(f"So {call}"), delta("<result>made up")], [start, search], f"So {call}"),
            "without a search": ([delta(f"So {call} <result>"), '{"type": "assis'], [], f"So {call} "),
        }
        for label, (events, before, answer) in cases.items():
            def run(cmd, **kwargs):
                self.assertIn("--include-partial-messages", cmd)
                self.assertEqual(cmd[cmd.index("--tools") + 1], "WebSearch")
                stdout = "\n".join(events)
                proc = subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
                proc.stopped_early = kwargs["stop_when"](stdout.encode() + b"\n")
                return proc

            with self.subTest(case=label), patch_launch(side_effect=run):
                result = runner_app._exec_prompt(self.payload(
                    web_search={}, stop_texts=["<result>"], call_tags=[["<call>", "</call>"]], quoted_tags=[["<call>", "</call>"]]))
                self.assertEqual((result["status"], result["output"].strip(), result["native_stop_reason"], result["usage_known"]),
                                 ("ok", answer.strip(), "stop_sequence", False))
                self.assertEqual(result["web_search"]["requests"], len(before) // 2)
                *head, last = result["web_search"]["content"]
                self.assertEqual((head, last["text"].strip()), (before, answer.strip()))

    def test_images_travel_in_the_stream_message(self):
        seen = {}

        def run(cmd, **kwargs):
            with open(kwargs["stdin_path"], encoding="utf-8") as handle:
                seen.update(cmd=cmd, message=json.load(handle))
            return subprocess.CompletedProcess(cmd, 0, stdout=result_event("seen"), stderr="")

        with patch_launch(side_effect=run):
            result = runner_app._exec_prompt(self.payload(web_search={}, images=[{"url": PNG}]))
        self.assertEqual([part["type"] for part in seen["message"]["message"]["content"]], ["image", "text"])
        self.assertEqual(seen["cmd"][seen["cmd"].index("--input-format") + 1], "stream-json")
        self.assertEqual(result["web_search"], {"protocol": 1, "requests": 0, "content": []})

    def codex(self, events, **extra):
        proc = subprocess.CompletedProcess([], 0, stdout="\n".join(map(line, [{"type": "turn.started"}, *events, {"type": "turn.completed"}])), stderr="")
        payload = self.payload(engine="codex", auth_json={"tokens": {"access_token": "t"}}, model="gpt-6-luna", **extra)
        with patch_launch(return_value=proc) as launch:
            return runner_app._exec_prompt(payload), launch.call_args.args[0]

    def test_codex_searches_with_its_own_tool_only(self):
        def item(**fields):
            return {"type": "item.completed", "item": fields}

        events = [
            item(type="agent_message", text="Looking."),
            {"type": "item.started", "item": {"type": "web_search", "query": "", "action": {"type": "other"}}},
            # `web.run` (0.177.3): hits, and several queries in one call.
            item(type="web_search", query="a ...", action={"type": "search", "queries": ["a", "b"]},
                 results=[{"type": "text_result", "url": "https://a.test", "title": "A", "snippet": "s"}, {"ref_id": "x"}]),
            # The hosted tool of older models: the query only.
            item(type="web_search", query="c", action={"type": "search", "query": "c"}),
            item(type="web_search", query="https://a.test", action={"type": "open_page", "url": "https://a.test"}),
            item(type="agent_message", text="Done."),
        ]
        result, cmd = self.codex(events, web_search={"allowed_domains": ["a.test"]})
        self.assertEqual((result["status"], result["output"], result["finish_reason"]), ("ok", "Done.", "stop"))
        self.assertEqual(result["web_search"], {"protocol": 1, "requests": 2, "content": [
            {"type": "text", "text": "Looking."},
            {"type": "web_search", "id": None, "query": "a", "queries": ["a", "b"], "results": [{"url": "https://a.test", "title": "A"}]},
            {"type": "web_search", "id": None, "query": "c", "results": []},
            {"type": "text", "text": "Done."},
        ]})
        self.assertIn('web_search="live"', cmd)
        self.assertIn('tools.web_search={allowed_domains=["a.test"]}', cmd)
        self.assertNotIn('web_search="disabled"', cmd)
        self.assertIn("features.shell_tool=false", cmd)

        plain, cmd = self.codex(events)
        self.assertNotIn("web_search", plain)
        self.assertIn('web_search="disabled"', cmd)

    def test_refuses_other_engines_and_invalid_options_before_any_process(self):
        with patch_launch() as launch:
            for payload in (
                self.payload(engine="grok", web_search={}),
                self.payload(engine="kimi", web_search={}),
                self.payload(engine="codex", web_search={"max_uses": 1}),
                self.payload(web_search={"user_location": {"city": "Berlin"}}),
                self.payload(web_search={"allowed_domains": ["a.test"], "blocked_domains": ["b.test"]}),
            ):
                with self.subTest(payload=payload.web_search), self.assertRaises(HTTPException) as ctx:
                    runner_app._exec_prompt(payload)
                self.assertEqual(ctx.exception.status_code, 400)
            launch.assert_not_called()


if __name__ == "__main__":
    sys.exit(unittest.main())
