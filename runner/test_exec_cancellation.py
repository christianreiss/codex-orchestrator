"""Real subprocess coverage for gateway disconnect/timeout cleanup."""

import asyncio
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time
from unittest.mock import patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import app
import claude
import codex
import engine_env
import engines
import chatty
import exec_process


def wait_for_file(path):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if path.exists():
            return
        time.sleep(0.01)
    raise AssertionError(f"fixture did not start: {path}")


def running(pid):
    # A killed grandchild can briefly remain a zombie pending init's reap.
    try:
        state = Path(f"/proc/{pid}/stat").read_text().split(") ", 1)[1][0]
        return state != "Z"
    except (FileNotFoundError, ProcessLookupError):
        return False


def tree_command(tmp_path, ignore_term=False):
    ready = tmp_path / "ready.json"
    stopped = tmp_path / "term.txt"
    script = """
import json, os, signal, subprocess, sys, time
from pathlib import Path
ignore = sys.argv[3] == '1'
child = subprocess.Popen([sys.executable, '-c',
    'import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)'])
def stop(sig, frame):
    Path(sys.argv[2]).write_text('TERM')
    if not ignore:
        child.kill()
        child.wait()
        raise SystemExit(0)
signal.signal(signal.SIGTERM, stop)
Path(sys.argv[1]).write_text(json.dumps([os.getpid(), child.pid]))
while True:
    time.sleep(0.02)
"""
    return [sys.executable, "-c", script, str(ready), str(stopped), str(int(ignore_term))], ready, stopped


@pytest.mark.skipif(sys.platform != "linux", reason="Linux runner process-group contract")
@pytest.mark.parametrize("reason", ["timeout", "disconnect"])
@pytest.mark.parametrize("ignore_term", [False, True])
def test_exec_stops_complete_group_with_grace(tmp_path, reason, ignore_term):
    cmd, ready, stopped = tree_command(tmp_path, ignore_term)
    cancelled = threading.Event()
    def cancel_when_ready():
        wait_for_file(ready)
        if reason == "disconnect":
            cancelled.set()
    observer = threading.Thread(target=cancel_when_ready)
    observer.start()
    began = time.monotonic()
    try:
        with patch.object(exec_process, "TERMINATE_GRACE_SECONDS", 0.15):
            with pytest.raises(exec_process.ExecCancelled if reason == "disconnect" else subprocess.TimeoutExpired):
                exec_process.run_prompt_process(cmd, env=os.environ.copy(), timeout=0.5, cancelled=cancelled)
        assert time.monotonic() - began < 3
        assert stopped.read_text() == "TERM"
        pids = json.loads(ready.read_text())
        deadline = time.monotonic() + 2
        while any(running(pid) for pid in pids) and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not any(running(pid) for pid in pids)
    finally:
        observer.join(timeout=5)
        if ready.exists():
            for pid in json.loads(ready.read_text()):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass


@pytest.mark.skipif(sys.platform != "linux", reason="Linux runner process-group contract")
@pytest.mark.parametrize("engine", ["chatty", "codex", "claude", "grok", "kimi"])
def test_provider_calls_clean_children_after_leader_exit(tmp_path, engine):
    """Native CLIs may leave a helper alive that already closed its pipes."""
    marker = tmp_path / "child.pid"
    child_script = """
import os, signal, sys, time
from pathlib import Path
signal.signal(signal.SIGTERM, signal.SIG_IGN)
Path(sys.argv[1]).write_text(str(os.getpid()))
time.sleep(10)
"""
    leader_script = """
import subprocess, sys, time
from pathlib import Path
subprocess.Popen([sys.executable, "-c", sys.argv[1], sys.argv[2]],
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
while not Path(sys.argv[2]).exists():
    time.sleep(0.005)
"""
    cmd = [sys.executable, "-c", leader_script, child_script, str(marker)]
    env = {"HOME": str(tmp_path), "PATH": os.defpath}
    try:
        if engine == "chatty":
            async def exercise():
                proc = await asyncio.create_subprocess_exec(*cmd, env=env, start_new_session=True)
                assert await asyncio.wait_for(proc.wait(), timeout=4) == 0
                await chatty.stop_process(proc)

            asyncio.run(exercise())
        else:
            owner, attr = {
                "codex": (codex, "build_command"),
                "claude": (claude, "build_command"),
                "grok": (app.grok, "build_command"),
                "kimi": (app.kimi, "build_command"),
            }[engine]
            with patch.object(owner, attr, return_value=cmd):
                if engine in ("codex", "claude"):
                    engines.run("test", env, 4, engine)
                else:
                    owner.run("test", env, 4)
        pid = int(marker.read_text())
        deadline = time.monotonic() + 0.5
        while running(pid) and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not running(pid), f"{engine} left its helper running"
    finally:
        if marker.exists():
            try:
                os.kill(int(marker.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_already_cancelled_exec_never_spawns():
    cancelled = threading.Event()
    cancelled.set()
    with patch.object(subprocess, "Popen") as spawn:
        with pytest.raises(exec_process.ExecCancelled):
            exec_process.run_prompt_process(["unused"], env={}, timeout=1, cancelled=cancelled)
    spawn.assert_not_called()


@pytest.mark.skipif(sys.platform != "linux", reason="Linux runner process-group contract")
def test_success_reaps_descendants_that_closed_output(tmp_path):
    script = """
import subprocess,sys
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(child.pid)
"""
    result = exec_process.run_prompt_process(
        [sys.executable, "-c", script], env=os.environ.copy(), timeout=2)
    pid = int(result.stdout.strip())
    deadline = time.monotonic() + 2
    while running(pid) and time.monotonic() < deadline:
        time.sleep(0.01)
    assert result.returncode == 0
    assert not running(pid)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux runner process-group contract")
@pytest.mark.parametrize("engine", ["codex", "claude", "grok", "kimi"])
def test_engine_exec_cancellation_removes_actual_private_home(tmp_path, engine):
    home = tmp_path / "private-home"
    home.mkdir()
    cmd, ready, stopped = tree_command(tmp_path)
    cancelled = threading.Event()
    observer = threading.Thread(target=lambda: (wait_for_file(ready), cancelled.set()))
    env = os.environ.copy()
    env["HOME"] = str(home)
    try:
        with patch.object(engines, "prepare_env", return_value=(env, str(home), "unused")), \
             patch.object(app.grok, "prepare_env", return_value=(env, str(home), "unused")), \
             patch.object(app.kimi, "prepare_env", return_value=(env, str(home), "unused")), \
             patch.object(codex, "build_command", return_value=cmd), \
             patch.object(claude, "build_command", return_value=cmd), \
             patch.object(app.grok, "build_command", return_value=cmd), \
             patch.object(app.kimi, "build_command", return_value=cmd):
            observer.start()
            payload = app.ExecRequest(auth_json={}, prompt="test", engine=engine)
            with pytest.raises(exec_process.ExecCancelled):
                app._exec_prompt(payload, cancelled)
        assert stopped.read_text() == "TERM"
        assert not home.exists()
    finally:
        observer.join(timeout=5)


@pytest.mark.parametrize("engine", ["codex", "claude", "grok", "kimi"])
@pytest.mark.parametrize("cancel_task", [False, True])
def test_route_waits_for_cancelled_exec_and_home_cleanup(tmp_path, engine, cancel_task):
    home = tmp_path / engine
    home.mkdir()
    started = threading.Event()
    finished = threading.Event()
    received = threading.Event()

    class Request:
        headers = {"x-runner-auth": "runner-secret"}
        async def is_disconnected(self):
            return received.is_set()

    def execute(payload, cancelled):
        try:
            assert payload.engine == engine
            started.set()
            assert cancelled.wait(5), "route did not cancel its worker"
            # Model bounded reaping before the private home can be removed.
            time.sleep(0.03)
            raise exec_process.ExecCancelled("exec cancelled")
        finally:
            home.rmdir()
            finished.set()

    async def scenario():
        payload = app.ExecRequest(auth_json={}, prompt="test", engine=engine)
        task = asyncio.create_task(app.exec_prompt(payload, Request()))
        assert await asyncio.to_thread(started.wait, 5)
        if cancel_task:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            received.set()
            with pytest.raises(HTTPException) as err:
                await task
            assert err.value.status_code == 499
        assert finished.is_set()
        assert not home.exists()

    with patch.object(app, "RUNNER_SHARED_SECRET", "runner-secret"), patch.object(app, "_exec_prompt", execute):
        asyncio.run(scenario())


def claude_cli(tmp_path, body):
    """A stand-in for the Claude CLI that runs `body`; `out` writes one stream-json line."""
    script = tmp_path / "claude"
    script.write_text(f"#!{sys.executable}\nimport json, os, sys, time\n"
                      "def out(**item): print(json.dumps(item), flush=True)\n"
                      "def event(kind, **more): out(type='stream_event', event={'type': kind, **more})\n"
                      "def text(value):\n"
                      "    event('content_block_delta', delta={'type': 'text_delta', 'text': value})\n"
                      "out(type='system', subtype='init', cwd='CANARY', session_id='CANARY')\n"
                      "event('message_start', message={'usage': {'input_tokens': 7}})\n"
                      "event('content_block_start', content_block={'type': 'text'})\n" + body)
    script.chmod(0o755)
    return str(script)


STREAMED = {"auth_json": {"claudeAiOauth": {"accessToken": "sk-ant-oat01-test-token"}}, "engine": "claude",
            "prompt": "user: hi", "stream": True, "timeout_seconds": 10}
FINISH = ("event('message_delta', delta={'stop_reason': 'end_turn'})\n"
          "out(type='assistant', message={'content': [{'type': 'text', 'text': ANSWER}]})\n"
          "out(type='result', subtype='success', result=ANSWER, stop_reason='end_turn', usage={'input_tokens': 7,"
          " 'output_tokens': 3, 'cache_read_input_tokens': 0, 'cache_creation_input_tokens': 0})\n")


def streamed_exec(tmp_path, monkeypatch, body, **extra):
    monkeypatch.setattr(app, "RUNNER_SHARED_SECRET", "runner-secret")
    monkeypatch.setattr(engine_env, "RUNNER_HOME_PARENT", str(tmp_path))
    monkeypatch.setattr(claude, "CLI_PATH", claude_cli(tmp_path, body))
    response = TestClient(app.app).post("/exec", headers={"x-runner-auth": "runner-secret"}, json={**STREAMED, **extra})
    assert response.status_code == 200 and response.headers["content-type"] == "application/x-ndjson"
    assert "CANARY" not in response.text
    assert not list(tmp_path.glob("claude-runner-*"))
    return [json.loads(line) for line in response.text.splitlines()]


def test_a_streamed_exec_sends_text_while_the_cli_writes_and_then_the_result(tmp_path, monkeypatch):
    monkeypatch.setattr(app, "STREAM_PING_SECONDS", 0.05)
    lines = streamed_exec(tmp_path, monkeypatch,
                          "ANSWER = 'one two'\ntext('one ')\ntime.sleep(0.4)\ntext('two')\n" + FINISH)
    assert [line["type"] for line in lines if line["type"] != "ping"] == ["start", "text", "text", "result"]
    kinds = [line["type"] for line in lines]
    first = kinds.index("text")
    assert "ping" in kinds[first:kinds.index("text", first + 1)], "the second text did not come later"
    result = lines[-1]["result"]
    assert (result["status"], result["output"], result["finish_reason"], result["output_tokens"]) == (
        "ok", "one two", "stop", 3)


@pytest.mark.parametrize("body, extra, last", [
    # The CLI begins again after text is out: stopped, never a doubled answer.
    ("ANSWER = 'whole'\ntext('par')\nevent('message_start', message={})\n"
     "event('content_block_start', content_block={'type': 'text'})\ntext('whole')\n" + FINISH, {}, "broke while"),
    ("ANSWER = 'another'\ntext('par')\n" + FINISH, {}, "differs"),
    ("text('par')\ntime.sleep(60)\n", {"timeout_seconds": 1}, 504),
])
def test_a_streamed_exec_that_fails_after_its_first_text_says_so_in_its_last_line(tmp_path, monkeypatch, body, extra, last):
    lines = streamed_exec(tmp_path, monkeypatch, body, **extra)
    assert [line["text"] for line in lines if line["type"] == "text"] == ["par"]
    if last == 504:
        assert lines[-1] == {"type": "error", "status": 504, "detail": "exec timeout"}
    else:
        assert lines[-1]["result"]["status"] == "fail" and last in lines[-1]["result"]["error"]


def test_a_turn_with_stop_markers_streams_only_its_result(tmp_path, monkeypatch):
    lines = streamed_exec(tmp_path, monkeypatch, "ANSWER = 'call'\ntext('call')\n" + FINISH, stop_texts=["<never"])
    assert [line["type"] for line in lines] == ["result"] and lines[0]["result"]["output"] == "call"


def test_a_closed_connection_stops_a_streamed_exec(tmp_path, monkeypatch):
    monkeypatch.setattr(engine_env, "RUNNER_HOME_PARENT", str(tmp_path))
    pid_file = tmp_path / "pid"
    monkeypatch.setattr(claude, "CLI_PATH", claude_cli(
        tmp_path, f"open({str(pid_file)!r}, 'w').write(str(os.getpid()))\ntext('one')\ntime.sleep(60)\n"))
    sent = []

    async def scenario():
        closed = asyncio.Event()

        async def receive():
            await closed.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)
            if b'"text"' in message.get("body", b""):
                closed.set()

        await asyncio.wait_for(app.ExecStream(app.ExecRequest(**STREAMED))({}, receive, send), 10)

    asyncio.run(scenario())
    assert not running(int(pid_file.read_text()))
    assert not list(tmp_path.glob("claude-runner-*"))
    assert not any(b'"result"' in message.get("body", b"") or b'"error"' in message.get("body", b"") for message in sent)


@pytest.mark.parametrize("fd", [1, 2])
def test_bounded_output_counts_both_pipes_and_reaps_descendants(tmp_path, monkeypatch, fd):
    monkeypatch.setattr(exec_process, "MAX_OUTPUT_BYTES", 32)
    pid_file = tmp_path / "owned-child"
    script = """
import os, subprocess, sys
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
with open(sys.argv[1], 'w') as f:
    print(child.pid, file=f)
os.write(1, b'x' * 16)
os.write(2, b'y' * 16)
os.write(int(sys.argv[2]), b'z')
"""
    try:
        with pytest.raises(exec_process.NativeOutputError, match="^native_output_limit_exceeded$"):
            exec_process.run_prompt_process([sys.executable, "-c", script, str(pid_file), str(fd)], env={}, timeout=3)
        pid = int(pid_file.read_text())
        deadline = time.monotonic() + 1
        while running(pid) and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not running(pid)
    finally:
        if pid_file.exists():
            try:
                os.kill(int(pid_file.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_utf8_across_reads_and_exact_limit(monkeypatch):
    text = "ä🐈\r\n"
    monkeypatch.setattr(exec_process, "MAX_OUTPUT_BYTES", len(text.encode()) + 1)
    monkeypatch.setattr(exec_process, "READ_BYTES", 1)
    result = exec_process.run_prompt_process(
        [sys.executable, "-c", "import os,sys; os.write(1, sys.argv[1].encode()); os.write(2,b'!')", text],
        env={}, timeout=2)
    assert (result.returncode, result.stdout, result.stderr) == (0, "ä🐈\n", "!")


def test_invalid_output_reports_only_fixed_reason():
    with pytest.raises(exec_process.NativeOutputError, match="^native_output_invalid_utf8$"):
        exec_process.run_prompt_process(
            [sys.executable, "-c", "import os; os.write(2, b'private-part' + bytes([255]))"], env={}, timeout=2)

@pytest.mark.parametrize("path", ["/exec", "/verify", "/skills/generate"])
def test_output_limit_http_response_and_single_native_execution(tmp_path, monkeypatch, path):
    monkeypatch.setattr(exec_process, "MAX_OUTPUT_BYTES", 32)
    monkeypatch.setattr(app, "RUNNER_SHARED_SECRET", "fixture-runner")
    monkeypatch.setattr(engine_env, "RUNNER_HOME_PARENT", str(tmp_path))
    runs = tmp_path / "runs"
    code = """
import os, sys
with open(sys.argv[1], 'a') as count:
    print('started', file=count)
os.write(2, b'synthetic-private-text' * 3)
"""
    cmd = [sys.executable, "-c", code, str(runs)]
    monkeypatch.setattr(codex, "build_command", lambda *args, **kwargs: cmd)
    payload = {"auth_json": {"tokens": {"access_token": "fixture-token"}}, "timeout_seconds": 3}
    if path != "/verify":
        payload["prompt"] = "fixture"
    response = TestClient(app.app).post(path, headers={"x-runner-auth": "fixture-runner"}, json=payload)
    assert response.status_code == 502, response.text
    assert response.json() == {"detail": "native_output_limit_exceeded"}
    assert runs.read_text() == "started\n"
    assert list(tmp_path.iterdir()) == [runs]
