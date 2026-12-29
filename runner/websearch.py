"""Web search turns: a CLI turn whose only tool is the engine's own web search.

Claude and Codex have one; `validate_options` says what each can honor, and
both answer with the same neutral block list (`web_search` in the result).
Codex's search is a config switch (`codex_settings`) and its events are read
in `codex.py`; the rest of this module is Claude's.

The Messages API's server tool `web_search` has no provider-side equivalent on
a subscription credential, but Claude Code has a native `WebSearch` tool that
runs the provider's own web search on the same credential. This module runs a
headless Claude turn with *only* that tool, bounds it the way the request's
tool definition asks, and turns the CLI's `stream-json` transcript into a
neutral block list the API maps onto `server_tool_use` /
`web_search_tool_result` blocks.

Bounds, enforced by a `PreToolUse` hook (this file, run as `hook <policy>`):

- `max_uses` caps the number of CLI `WebSearch` calls. A call past the cap is
  denied before it runs; the model sees the denial and the transcript records
  it as `max_uses_exceeded`. One CLI call normally runs one provider search,
  but the CLI lets its inner request run up to 8, so the cap counts calls, not
  searches; `requests` reports the searches that actually ran.
- `allowed_domains` / `blocked_domains` replace whatever domains the model put
  on the call. The CLI passes them unchanged to the provider's web search tool.

The hook path imports only the standard library: it runs once per tool call
in a fresh interpreter.
"""

import fcntl
import json
import os
import re
import shlex
import sys
from typing import Optional

if __name__ != "__main__":  # the hook runs isolated (`-I`), without this directory on its path
    import no_tools

PROTOCOL = 1
TOOL_NAME = "WebSearch"
# The CLI shows a hook's deny reason to the model and records it in the
# transcript; the marker lets the parser tell our cap from any other failure.
DENY_MARKER = "cxx-web-search: max_uses_exceeded"
DENY_REASON = (
    f"{DENY_MARKER}. The web search limit for this request is reached. "
    "Do not search again; answer with the information already gathered."
)
# Answer of a hook that could not read its policy or state: a failing hook
# must never let an unfiltered search through (a non-zero exit other than 2
# is non-blocking in Claude Code), so it denies instead.
FAIL_REASON = (
    "cxx-web-search: hook_failed. Web search is unavailable for this request. "
    "Do not search again; answer without it."
)
# Turn ceiling of a run without `max_uses`. Every WebSearch call is one CLI
# turn; a run that reaches the ceiling fails instead of answering.
DEFAULT_MAX_TURNS = 24
MAX_USES_LIMIT = 50
MAX_DOMAINS = 64
MAX_DOMAIN_CHARS = 253
POLICY_FILE = "web-search-policy.json"
STATE_FILE = "web-search-calls"

_ERROR_PREFIX = "Web search error: "
_BUDGET_PREFIX = "Web search was not performed"
_LINKS = re.compile(r"^Links: (\[.*\])$", re.MULTILINE)
_ERROR_CODES = frozenset((
    "too_many_requests", "invalid_tool_input", "max_uses_exceeded",
    "query_too_long", "request_too_large", "unavailable",
))


class PolicyError(ValueError):
    """A web search option this transport cannot honor or does not accept."""


#: What each CLI's search can be told. Codex has no per-turn cap and no block
#: list (0.180.0 refuses both settings); Claude's WebSearch takes no location.
OPTIONS = {
    "claude": ("max_uses", "allowed_domains", "blocked_domains"),
    "codex": ("allowed_domains", "user_location"),
}
LOCATION_KEYS = ("country", "region", "city", "timezone")
MAX_LOCATION_CHARS = 100


def _location(value: object) -> dict:
    if not isinstance(value, dict) or not value or set(value) - set(LOCATION_KEYS):
        raise PolicyError(f"web_search.user_location takes: {', '.join(LOCATION_KEYS)}")
    for key, entry in value.items():
        if not isinstance(entry, str) or not entry.strip() or len(entry) > MAX_LOCATION_CHARS or not entry.isprintable():
            raise PolicyError(f"web_search.user_location.{key} must be a short text")
    return {key: value[key].strip() for key in LOCATION_KEYS if key in value}


def validate_options(options: dict, engine: str = "claude") -> dict:
    """Return the normalized policy, or raise PolicyError."""
    if not isinstance(options, dict):
        raise PolicyError("web_search must be an object")
    options = {key: value for key, value in options.items() if value is not None}
    unknown = sorted(set(options) - set(OPTIONS[engine]))
    if unknown:
        raise PolicyError(f"web_search on {engine} does not accept: {', '.join(unknown)}")
    policy: dict = {}
    if "user_location" in options:
        policy["user_location"] = _location(options["user_location"])
    max_uses = options.get("max_uses")
    if max_uses is not None:
        if type(max_uses) is not int or not 1 <= max_uses <= MAX_USES_LIMIT:
            raise PolicyError(f"web_search.max_uses must be an integer from 1 to {MAX_USES_LIMIT}")
        policy["max_uses"] = max_uses
    for key in ("allowed_domains", "blocked_domains"):
        value = options.get(key)
        if value is None:
            continue
        if not isinstance(value, list) or not value or len(value) > MAX_DOMAINS:
            raise PolicyError(f"web_search.{key} must list 1 to {MAX_DOMAINS} domains")
        for entry in value:
            if not isinstance(entry, str) or not entry.strip() or len(entry) > MAX_DOMAIN_CHARS or "://" in entry or not entry.isprintable():
                raise PolicyError(f"web_search.{key} entries must be bare domains without a scheme")
        policy[key] = [entry.strip() for entry in value]
    if "allowed_domains" in policy and "blocked_domains" in policy:
        raise PolicyError("web_search accepts allowed_domains or blocked_domains, not both")
    return policy


def codex_settings(policy: dict) -> list[str]:
    """The `-c` values that switch Codex's own search on, bounded by the policy."""
    # A JSON string is a valid TOML string for the printable text allowed above.
    def text(value):
        return json.dumps(value, ensure_ascii=False)
    fields = []
    if "allowed_domains" in policy:
        fields.append(f"allowed_domains={text(policy['allowed_domains'])}")
    if "user_location" in policy:
        location = ",".join(f"{key}={text(value)}" for key, value in policy["user_location"].items())
        fields.append(f"location={{{location}}}")
    return ['web_search="live"', *([f"tools.web_search={{{','.join(fields)}}}"] if fields else [])]


def max_turns(policy: dict) -> int:
    # Each denied call still costs a turn, so leave room for the model to see
    # one denial and answer.
    return policy["max_uses"] + 2 if "max_uses" in policy else DEFAULT_MAX_TURNS


def prepare(home_dir: str, policy: dict) -> tuple[str, str]:
    """Write the hook policy and an empty MCP config; return (settings JSON, MCP path)."""
    policy_path = os.path.join(home_dir, POLICY_FILE)
    with open(policy_path, "w", encoding="utf-8") as fh:
        json.dump({**policy, "state": os.path.join(home_dir, STATE_FILE)}, fh)
    mcp_path = os.path.join(home_dir, "mcp.json")
    with open(mcp_path, "w", encoding="utf-8") as fh:
        fh.write('{"mcpServers":{}}')
    hook = " ".join(shlex.quote(part) for part in (sys.executable, "-I", os.path.abspath(__file__), "hook", policy_path))
    settings = {**no_tools.CLAUDE_SETTINGS, "hooks": {"PreToolUse": [{"matcher": TOOL_NAME, "hooks": [{"type": "command", "command": hook}]}]}}
    return json.dumps(settings), mcp_path


def build_command(
    cli_path: str,
    *,
    home_dir: str,
    policy: dict,
    model: Optional[str] = None,
    system_file: Optional[str] = None,
    stream_input: bool = False,
    partial: bool = False,
    effort: Optional[str] = None,
) -> list[str]:
    """`claude --print` with the native WebSearch tool as its only tool. The
    caller feeds the prompt as stdin: a conversation can outgrow one argument.
    `stream_input` reads it as a stream-json message (`claude.stream_input`);
    `partial` streams the text as it is written, for `claude_stream.StopWatch`."""
    settings, mcp_path = prepare(home_dir, policy)
    cmd = [cli_path, "--print"]
    if isinstance(model, str) and model.strip():
        cmd.extend(["--model", model.strip()])
    if effort:
        cmd.extend(["--effort", effort])
    if system_file:
        cmd.extend(["--system-prompt-file", system_file])
    cmd.extend([
        "--tools", TOOL_NAME,
        "--allowedTools", TOOL_NAME,
        "--strict-mcp-config", "--mcp-config", mcp_path,
        "--setting-sources", "",
        "--settings", settings,
        "--no-session-persistence",
        "--max-turns", str(max_turns(policy)),
        "--output-format", "stream-json",
        "--verbose",
    ])
    if stream_input:
        cmd.extend(["--input-format", "stream-json"])
    if partial:
        cmd.append("--include-partial-messages")
    return cmd


# ---------------------------------------------------------------------------
# PreToolUse hook
# ---------------------------------------------------------------------------

def hook_decision(policy: dict, tool_input: dict, calls_before: int) -> dict:
    """The hook's answer for one WebSearch call, given the calls already allowed."""
    max_uses = policy.get("max_uses")
    if max_uses is not None and calls_before >= max_uses:
        return {"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": DENY_REASON,
        }}
    # The request's domains replace the model's own: the Messages API tool
    # has no per-call domain input, so a model-chosen list must not apply.
    updated = {k: v for k, v in tool_input.items() if k not in ("allowed_domains", "blocked_domains")}
    for key in ("allowed_domains", "blocked_domains"):
        if key in policy:
            updated[key] = list(policy[key])
    return {"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "allow",
        "updatedInput": updated,
    }}


def hook_main(policy_path: str, stdin=None, stdout=None) -> int:
    stdin = stdin or sys.stdin
    stdout = stdout or sys.stdout
    try:
        decision = _hook_decide(policy_path, stdin)
    except Exception:  # fail closed: any failure denies the call
        decision = {"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": FAIL_REASON,
        }}
    stdout.write(json.dumps(decision))
    stdout.flush()
    return 0


def _hook_decide(policy_path: str, stdin) -> dict:
    with open(policy_path, encoding="utf-8") as fh:
        policy = json.load(fh)
    event = json.load(stdin)
    tool_input = event.get("tool_input") if isinstance(event, dict) else None
    if not isinstance(tool_input, dict):
        tool_input = {}
    # Parallel calls run their hooks concurrently: count under a lock.
    with open(policy["state"], "a+", encoding="utf-8") as state:
        fcntl.flock(state, fcntl.LOCK_EX)
        state.seek(0)
        text = state.read().strip()
        calls = int(text) if text.isdigit() else 0
        decision = hook_decision(policy, tool_input, calls)
        if decision["hookSpecificOutput"]["permissionDecision"] == "allow":
            state.seek(0)
            state.truncate()
            state.write(str(calls + 1))
            state.flush()
    return decision


# ---------------------------------------------------------------------------
# stream-json transcript
# ---------------------------------------------------------------------------

def _count(value: object) -> Optional[int]:
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def _links_from_text(text: str) -> list[list[dict]]:
    """One link list per search, from the `Links: [...]` lines of the model text."""
    searches = []
    for match in _LINKS.finditer(text or ""):
        try:
            links = json.loads(match.group(1))
        except (ValueError, RecursionError):
            continue
        if isinstance(links, list):
            searches.append([link for link in links if isinstance(link, dict)])
    return searches


def _hits(content: object) -> list[dict]:
    hits = []
    for hit in content if isinstance(content, list) else []:
        if isinstance(hit, dict) and isinstance(hit.get("url"), str):
            hits.append({"url": hit["url"], "title": hit["title"] if isinstance(hit.get("title"), str) else hit["url"]})
    return hits


def _searches(call: dict, tool_result: dict, structured: object) -> list[dict]:
    """The provider searches one CLI WebSearch call ran, in order."""
    text = tool_result.get("content")
    if isinstance(text, list):
        text = "\n".join(part.get("text", "") for part in text if isinstance(part, dict))
    text = text if isinstance(text, str) else ""
    query = call["query"]
    if tool_result.get("is_error"):
        code = "max_uses_exceeded" if DENY_MARKER in text else "unavailable"
        return [{"type": "web_search", "id": None, "query": query, "error_code": code}]
    entries = structured.get("results") if isinstance(structured, dict) else None
    if not isinstance(entries, list):
        # Several results in one message carry no structured copy: the model
        # text lists the links of the call's searches as one JSON array.
        links = _links_from_text(text)
        entries = [{"tool_use_id": None, "content": hits} for hits in links] if links else [text]
    out = []
    for entry in entries:
        if isinstance(entry, dict):
            tool_use_id = entry.get("tool_use_id")
            out.append({
                "type": "web_search",
                "id": tool_use_id if isinstance(tool_use_id, str) and tool_use_id.startswith("srvtoolu_") else None,
                "query": query,
                "results": _hits(entry.get("content")),
            })
        elif isinstance(entry, str) and entry.startswith(_ERROR_PREFIX):
            code = entry[len(_ERROR_PREFIX):].strip()
            out.append({"type": "web_search", "id": None, "query": query,
                        "error_code": code if code in _ERROR_CODES else "unavailable"})
    if not out:
        # Neither hits nor an error: the CLI's own session budget, or a call
        # that ended before the provider answered.
        budget = any(isinstance(entry, str) and entry.startswith(_BUDGET_PREFIX) for entry in entries)
        out.append({"type": "web_search", "id": None, "query": query,
                    "error_code": "too_many_requests" if budget else "unavailable"})
    return out


def _read_stream(stdout: str) -> Optional[tuple[list[dict], int, Optional[dict]]]:
    """(blocks, how many of them precede the last tool result's answer, `result` event)."""
    calls: dict[str, dict] = {}
    content: list[dict] = []
    answered = 0
    final = None
    for line in stdout.split("\n"):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            return None
        if not isinstance(event, dict):
            return None
        kind = event.get("type")
        if kind == "result":
            final = event
            continue
        if event.get("parent_tool_use_id") is not None:
            continue
        message = event.get("message")
        blocks = message.get("content") if isinstance(message, dict) else None
        if not isinstance(blocks, list):
            continue
        if kind == "assistant":
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                    content.append({"type": "text", "text": block["text"]})
                elif block.get("type") == "tool_use" and block.get("name") == TOOL_NAME and isinstance(block.get("id"), str):
                    tool_input = block.get("input") if isinstance(block.get("input"), dict) else {}
                    query = tool_input.get("query") if isinstance(tool_input.get("query"), str) else ""
                    call = {"query": query, "slot": len(content)}
                    calls[block["id"]] = call
                    # Placeholder replaced by the call's searches once its result arrives.
                    content.append({"type": "pending", "id": block["id"]})
        elif kind == "user":
            results = [b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_result"]
            for tool_result in results:
                call = calls.get(tool_result.get("tool_use_id"))
                if call is None or "searches" in call:
                    continue
                structured = event.get("tool_use_result") if len(results) == 1 else None
                call["searches"] = _searches(call, tool_result, structured)
            if results:
                answered = len(content)

    blocks_out: list[dict] = []
    before_answer = 0
    for at, block in enumerate(content):
        if at == answered:
            before_answer = len(blocks_out)
        if block["type"] != "pending":
            blocks_out.append(block)
            continue
        call = calls[block["id"]]
        # A call without a result never ran (the turn ended first).
        blocks_out.extend(call.get("searches") or [
            {"type": "web_search", "id": None, "query": call["query"], "error_code": "unavailable"},
        ])
    return blocks_out, before_answer if answered < len(content) else len(blocks_out), final


def transcript(blocks: list[dict]) -> dict:
    """The `web_search` object of a result; the API refuses an answer without it."""
    requests = sum(1 for block in blocks if block["type"] == "web_search" and "results" in block)
    return {"protocol": PROTOCOL, "requests": requests, "content": blocks}


def stopped_transcript(stdout: str, answer: str) -> dict:
    """The transcript of a run stopped at a stop text: the searches that ran,
    then the answer up to the stop (`claude_stream.StopWatch.answer`)."""
    # The stop can cut the last line short; a search turn has no other reason
    # for an unreadable one.
    read = _read_stream(stdout[:stdout.rfind("\n") + 1])
    blocks = read[0][:read[1]] if read is not None else []
    return transcript([*blocks, *([{"type": "text", "text": answer}] if answer.strip() else [])])


def parse_stream_result(stdout: str) -> Optional[dict]:
    """Parse `claude --print --output-format stream-json --verbose` stdout.

    Returns None when the stream is not the expected shape (unparseable line,
    no terminal `result` event): the caller fails closed, exactly like the
    `--output-format json` parser.
    """
    read = _read_stream(stdout)
    if read is None:
        return None
    blocks, _, final = read
    if not isinstance(final, dict) or not isinstance(final.get("result"), str):
        return None

    usage = final.get("usage") if isinstance(final.get("usage"), dict) else {}
    counts = {key: _count(usage.get(key)) for key in (
        "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens",
    )}
    details = usage.get("output_tokens_details")
    native_reason = final.get("stop_reason")
    if not isinstance(native_reason, str) or not native_reason.strip():
        native_reason = None
    finish_reason = {
        "end_turn": "stop", "stop_sequence": "stop", "max_tokens": "length",
        "model_context_window_exceeded": "length", "refusal": "content_filter",
    }.get(native_reason)
    subtype = final.get("subtype")
    return {
        "output": final["result"],
        "is_error": bool(final.get("is_error")) or subtype != "success",
        "error_subtype": subtype if subtype != "success" else None,
        "native_stop_reason": native_reason,
        "finish_reason": finish_reason,
        "usage_known": all(value is not None for value in counts.values()),
        "reasoning_tokens": _count(details.get("thinking_tokens")) if isinstance(details, dict) else None,
        **counts,
        "web_search": transcript(blocks),
    }


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "hook":
        try:
            sys.exit(hook_main(sys.argv[2]))
        except SystemExit:
            raise
        except BaseException:
            sys.exit(2)  # exit 2 blocks the tool call

    sys.stderr.write("usage: websearch.py hook <policy.json>\n")
    sys.exit(2)
