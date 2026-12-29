"""The stop texts of a gateway tool turn (claude_stream + run_prompt_process)."""

import json
import sys
import time

import claude
import claude_stream
import exec_process


def event(kind, **fields):
    return json.dumps({"type": "stream_event", "event": {"type": kind, **fields}}) + "\n"


def text_start():
    return event("content_block_start", index=0, content_block={"type": "text", "text": ""})


def text_delta(text):
    return event("content_block_delta", index=0, delta={"type": "text_delta", "text": text})


STOP = "<tool_result_ab12"


def test_stops_at_a_stop_text_split_across_deltas_and_chunks():
    watch = claude_stream.StopWatch([STOP, "<function_results>"])
    stream = (text_start() + text_delta('<tool_call_ab12>{"name": "a"}</tool_call_ab12>\n<tool_re')
              + text_delta('sult_ab12 id="1">invented</tool_result_ab12>'))
    data = stream.encode()
    fed = [watch.feed(data[i:i + 7]) for i in range(0, len(data), 7)]

    assert fed[-1] is True and fed.count(True) == 1
    assert watch.answer() == '<tool_call_ab12>{"name": "a"}</tool_call_ab12>\n'


def test_joins_text_blocks_and_restarts_after_a_cli_tool_result():
    watch = claude_stream.StopWatch([STOP])
    stream = (text_start() + text_delta("before the tool")
              + json.dumps({"type": "user", "message": {"content": []}}) + "\n"
              + text_start() + text_delta("first") + event("content_block_start", index=1,
                                                         content_block={"type": "thinking"})
              + text_start() + text_delta("second"))
    assert watch.feed(stream.encode()) is False
    assert watch.answer() == "first\n\nsecond"


def test_ignores_thinking_deltas_and_lines_that_are_not_json():
    watch = claude_stream.StopWatch([STOP])
    stream = (event("content_block_delta", index=0, delta={"type": "thinking_delta", "thinking": STOP})
              + "not json\n" + text_start() + text_delta("plain answer"))
    assert watch.feed(stream.encode()) is False
    assert watch.answer() == "plain answer"


def test_messages_leaves_out_partial_events():
    stdout = text_start() + json.dumps({"type": "assistant"}) + "\n" + json.dumps({"type": "result"}) + "\n"
    assert claude_stream.messages(stdout) == [{"type": "assistant"}, {"type": "result"}]
    assert claude_stream.messages("{broken\n") is None


def test_run_prompt_process_stops_the_process_at_the_stop_text(tmp_path):
    # A CLI that writes calls, then invents results forever.
    script = tmp_path / "fake_cli.py"
    script.write_text(
        "import json, sys, time\n"
        f"print({text_start()!r}, end='', flush=True)\n"
        f"print({text_delta('<tool_call_ab12>{}</tool_call_ab12>')!r}, end='', flush=True)\n"
        "time.sleep(0.2)\n"
        f"print({text_delta(STOP + ' id=1>made up')!r}, end='', flush=True)\n"
        "time.sleep(60)\n"
    )
    watch = claude_stream.StopWatch([STOP])
    started = time.monotonic()
    proc = exec_process.run_prompt_process([sys.executable, str(script)], env=None, timeout=30,
                                           stop_when=watch.feed)

    assert time.monotonic() - started < 10
    assert proc.returncode == 0 and proc.stopped_early is True
    assert watch.answer() == "<tool_call_ab12>{}</tool_call_ab12>"


def message_start(**usage):
    return event("message_start", message={"id": "m", "usage": usage})


def message_end():
    return event("message_delta", delta={"stop_reason": "end_turn"}) + event("message_stop")


def blocks(*texts):
    """The finished answer as the CLI reports it, for `claude.answer_text`."""
    return [{"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}} for text in texts]


def text_stream(*chunks):
    events = []
    stream = claude_stream.TextStream(events.append)
    results = [stream.feed(chunk.encode()) for chunk in chunks]
    return stream, events, results


def test_text_stream_emits_the_answer_the_finished_run_reports():
    thinking = event("content_block_start", index=0, content_block={"type": "thinking"}) + event(
        "content_block_delta", index=0, delta={"type": "thinking_delta", "thinking": "secret"})
    whole = (message_start(input_tokens=11, cache_read_input_tokens=5) + thinking + text_start() + text_delta(" \n")
             + text_start() + text_delta("\nHel") + text_delta("lo ") + thinking
             + text_start() + text_delta("wor") + text_delta("ld") + message_end())
    # Cut at every byte offset that is not a multiple of seven: lines arrive in pieces.
    stream, events, results = text_stream(*(whole[at:at + 7] for at in range(0, len(whole), 7)))

    assert not any(results) and not stream.resumed
    assert events[0] == {"type": "start", "input_tokens": 11, "cache_creation_input_tokens": None,
                         "cache_read_input_tokens": 5}
    assert [item["text"] for item in events[1:]] == ["\nHel", "lo ", "\n\nwor", "ld"]
    assert stream.text == claude.answer_text(blocks(" \n", "\nHello ", "world"))
    assert stream.settle(stream.text) == stream.text and len(events) == 5
    # What the stream lacks follows; another answer is refused.
    assert stream.settle(stream.text + "!") == stream.text and events[-1] == {"type": "text", "text": "!"}
    assert stream.settle("something else") is None


def test_text_stream_ends_when_the_cli_begins_its_answer_anew():
    partial = message_start() + text_start() + text_delta("PARTIAL ")
    stream, events, results = text_stream(partial, message_start() + text_start() + text_delta("again"))
    assert results == [False, True] and stream.broken
    assert [item["text"] for item in events[1:]] == ["PARTIAL "]

    # Nothing was out yet: the caller never learns of the retry.
    stream, events, results = text_stream(message_start(input_tokens=1) + text_start() + text_delta("  "),
                                          message_start(input_tokens=1) + text_start() + text_delta("answer"))
    assert results == [False, False] and stream.text == "answer"
    assert [item["type"] for item in events] == ["start", "text"]


def test_text_stream_keeps_the_whole_answer_of_a_run_resumed_at_the_output_limit():
    go_on = json.dumps({"type": "user", "message": {"content": "Output token limit hit. Resume directly"}}) + "\n"
    stream, events, _ = text_stream(message_start() + text_start() + text_delta("one tw") + message_end() + go_on
                                    + message_start() + text_start() + text_delta("o three") + message_end())
    assert stream.resumed and stream.text == "one two three"
    # The finished run reports only the last part.
    assert stream.settle("o three") == "one two three"


def test_a_stopped_run_does_not_wait_for_a_cli_that_ignores_sigterm(tmp_path):
    script = tmp_path / "fake_cli.py"
    script.write_text(
        "import signal, time\n"
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
        f"print({(text_start() + text_delta('answer' + STOP))!r}, end='', flush=True)\n"
        "time.sleep(60)\n"
    )
    watch = claude_stream.StopWatch([STOP])
    seen = []

    def feed(chunk):
        stop = watch.feed(chunk)
        if stop:
            seen.append(time.monotonic())
        return stop

    proc = exec_process.run_prompt_process([sys.executable, str(script)], env=None, timeout=30, stop_when=feed)

    assert time.monotonic() - seen[0] < exec_process.TERMINATE_GRACE_SECONDS / 2
    assert proc.stopped_early is True and watch.answer() == "answer"


def test_run_prompt_process_without_a_stop_runs_to_the_end(tmp_path):
    proc = exec_process.run_prompt_process([sys.executable, "-c", "print('done')"], env=None, timeout=30,
                                           stop_when=lambda chunk: False)
    assert proc.returncode == 0 and proc.stopped_early is False and proc.stdout == "done\n"


CALL = ("<tool_call_ab12>", "</tool_call_ab12>")


def test_a_batch_of_calls_ends_at_the_first_thing_that_is_not_another_call():
    watch = claude_stream.StopWatch([STOP], [CALL])
    batch = '<tool_call_ab12>{"name": "a"}</tool_call_ab12>\n<tool_call_ab12>{"name": "b"}</tool_call_ab12>'
    stream = text_start() + text_delta("Checking.\n" + batch[:30]) + text_delta(batch[30:] + "\n<tool_")
    assert watch.feed(stream.encode()) is False
    assert watch.feed(text_delta("call_ab12>{}</tool_call_ab12>\nNow that I have the files").encode()) is True
    assert watch.answer() == "Checking.\n" + batch + "\n<tool_call_ab12>{}</tool_call_ab12>"


def test_a_new_block_after_a_finished_call_ends_the_answer():
    watch = claude_stream.StopWatch([], [CALL])
    stream = (text_start() + text_delta('<tool_call_ab12>{"name": "a"}</tool_call_ab12>  ')
              + event("content_block_start", index=1, content_block={"type": "thinking"}))
    assert watch.feed(stream.encode()) is True
    assert watch.answer() == '<tool_call_ab12>{"name": "a"}</tool_call_ab12>'


def test_an_answer_without_calls_runs_to_its_end():
    watch = claude_stream.StopWatch([STOP], [CALL, ("<function_calls>", "</function_calls>")])
    stream = (text_start() + text_delta("A plain answer.")
              + event("content_block_start", index=1, content_block={"type": "thinking"})
              + text_start() + text_delta("More."))
    assert watch.feed(stream.encode()) is False
    assert watch.answer() == "A plain answer.\n\nMore."


def test_an_open_call_is_not_cut_while_it_streams():
    watch = claude_stream.StopWatch([], [CALL])
    stream = text_start() + text_delta('<tool_call_ab12>{"name": "a"}</tool_call_ab12>\n<tool_call_ab12>{"name": "b", "inp')
    assert watch.feed(stream.encode()) is False
    assert watch.feed(text_delta('ut": {}}</tool_call_ab12>').encode()) is False


def test_a_native_call_ends_the_answer_right_after_it():
    # The observed runaway: native <invoke> calls chained for minutes.
    watch = claude_stream.StopWatch([STOP], [CALL], ["</invoke>"])
    first = '<invoke name="skill_view">\n<parameter name="name">amazon</parameter>\n</invoke>'
    stream = text_start() + text_delta(first[:40]) + text_delta(first[40:] + '\n<invoke name="read_file">')
    assert watch.feed(stream.encode()) is True
    assert watch.answer() == first


def test_markers_inside_an_open_quoted_call_are_its_arguments():
    # Hermes 2026-12-08: a plugin that filters tool markup carries the markers in its code.
    pairs = [CALL, ("<function_calls>", "</function_calls>")]
    watch = claude_stream.StopWatch([STOP, "<function_results>"], pairs, ["</invoke>"], [CALL])
    code = 'MARKERS = (\\"</invoke>\\", \\"<function_results>\\", \\"</function_calls>\\", \\"<tool_result_ab12\\")'
    call = '<tool_call_ab12>{"name": "write_file", "input": {"content": "' + code + '"}}</tool_call_ab12>'
    stream = text_start() + text_delta("Writing the plugin.\n" + call[:60]) + text_delta(call[60:120])
    assert watch.feed(stream.encode()) is False
    assert watch.feed(text_delta(call[120:]).encode()) is False
    assert watch.feed(text_delta("\nDone, the plugin").encode()) is True
    assert watch.answer() == "Writing the plugin.\n" + call


def test_markers_outside_a_quoted_call_still_stop():
    watch = claude_stream.StopWatch([STOP], [CALL], ["</invoke>"], [CALL])
    stream = text_start() + text_delta('<tool_call_ab12>{"name": "a"}</tool_call_ab12>\n<tool_result_ab12>x')
    assert watch.feed(stream.encode()) is True
    assert watch.answer() == '<tool_call_ab12>{"name": "a"}</tool_call_ab12>\n'
    native = claude_stream.StopWatch([STOP], [CALL], ["</invoke>"], [CALL])
    assert native.feed((text_start() + text_delta('<invoke name="a">\n</invoke>\nmore')).encode()) is True
    assert native.answer() == '<invoke name="a">\n</invoke>'
