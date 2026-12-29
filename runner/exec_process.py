"""Owned process groups for native runner calls."""

import os
import selectors
import signal
import subprocess
import threading
import time


MAX_OUTPUT_BYTES = 8 * 1024 * 1024
#: A streamed answer: every few characters come in an envelope of some 260 bytes.
MAX_STREAM_BYTES = 4 * MAX_OUTPUT_BYTES
READ_BYTES = 64 * 1024
POLL_SECONDS = 0.1
TERMINATE_GRACE_SECONDS = 2.0


class ExecCancelled(Exception):
    pass


class NativeOutputError(Exception):
    """Provider output could not be safely delivered as a complete result."""


def signal_group(proc, sig):
    try:
        os.killpg(proc.pid, sig)
    except ProcessLookupError:
        pass


def _stop(proc, at_once=False):
    # Signal the group even when its leader has exited: descendants may still
    # hold the output pipes or the private credential home open.
    # `at_once`: a run stopped at a stop text has its answer. Claude Code does
    # not end on SIGTERM while it finishes its turn into closed pipes, and the
    # caller would wait out the whole grace for nothing.
    signal_group(proc, signal.SIGKILL if at_once else signal.SIGTERM)
    try:
        for stream in (proc.stdout, proc.stderr):
            stream.close()
        try:
            proc.wait(timeout=TERMINATE_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            signal_group(proc, signal.SIGKILL)
            proc.wait(timeout=TERMINATE_GRACE_SECONDS)
    finally:
        # A descendant can close its pipes but keep running after its leader.
        signal_group(proc, signal.SIGKILL)


def run_prompt_process(cmd, *, env, timeout, cancelled=None, cwd=None, stdin_path=None, stop_when=None,
                       max_output_bytes=None):
    """Run a CLI turn. `stdin_path` feeds a file as stdin (a prompt too large for argv).

    `stop_when(chunk)` sees every stdout chunk; once it returns True the
    process is stopped and what it wrote so far is returned with returncode 0
    and `stopped_early` set.
    """
    cancelled = cancelled if cancelled is not None else threading.Event()
    max_output_bytes = max_output_bytes or MAX_OUTPUT_BYTES
    if cancelled.is_set():
        raise ExecCancelled("exec cancelled")
    stdin = open(stdin_path, "rb") if stdin_path else subprocess.DEVNULL
    try:
        proc = subprocess.Popen(
            cmd, env=env, cwd=cwd, stdin=stdin,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=True,
        )
    finally:
        if stdin_path:
            stdin.close()
    deadline = time.monotonic() + timeout
    stopped = False
    try:
        captures = [bytearray(), bytearray()]
        size = 0
        with selectors.DefaultSelector() as selector:
            for pipe, target in zip((proc.stdout, proc.stderr), captures):
                selector.register(pipe, selectors.EVENT_READ, target)
            while not stopped:
                if cancelled.is_set():
                    raise ExecCancelled("exec cancelled")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(cmd, timeout)
                interval = min(POLL_SECONDS, remaining)
                if not selector.get_map():
                    # A process may close both streams before it exits.
                    try:
                        proc.wait(timeout=interval)
                    except subprocess.TimeoutExpired:
                        continue
                    break
                for key, _ in selector.select(interval):
                    chunk = os.read(key.fd, min(READ_BYTES, max_output_bytes - size + 1))
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    size += len(chunk)
                    if size > max_output_bytes:
                        raise NativeOutputError("native_output_limit_exceeded")
                    key.data.extend(chunk)
                    if stop_when is not None and key.fileobj is proc.stdout and stop_when(chunk):
                        stopped = True
                        break
        if cancelled.is_set():
            raise ExecCancelled("exec cancelled")
        try:
            # A stopped run may end inside a character; its answer comes from the watcher.
            errors = "replace" if stopped else "strict"
            stdout, stderr = (data.decode("utf-8", errors).replace("\r\n", "\n").replace("\r", "\n")
                              for data in captures)
        except UnicodeDecodeError:
            raise NativeOutputError("native_output_invalid_utf8") from None
        result = subprocess.CompletedProcess(cmd, 0 if stopped else proc.returncode, stdout, stderr)
        result.stopped_early = stopped
        return result
    finally:
        _stop(proc, at_once=stopped)
