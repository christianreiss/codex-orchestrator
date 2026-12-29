"""The switches that make a native CLI turn inference-only.

Every runner turn answers someone else's text while a leased subscription
credential lies in the CLI's home. So no turn gets a built-in tool, and no CLI
may attach a local file because the text names it. A web search turn (Claude,
Codex) keeps exactly one tool, the engine's own search (`websearch.py`). Kimi carries its switches in `kimi.py`.

`probe_no_tools.py` proves the result with the real CLIs of the image; run it
whenever a CLI pin moves.
"""

import functools
import json
import os
import subprocess
import sys

# ---------------------------------------------------------------------------
# Codex
# ---------------------------------------------------------------------------

#: Written by the image build from the pinned CLI's own catalog.
CODEX_MODELS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "codex-models.json")

#: No execution environment: a file or shell handler that is called anyway has
#: nothing to act on.
CODEX_ENV = {"CODEX_EXEC_SERVER_URL": "none"}

_CODEX_FEATURES_OFF = (
    "shell_tool", "unified_exec", "multi_agent", "multi_agent_v2", "view_image", "apps",
    "plugins", "image_generation", "goals", "hooks", "tool_suggest",
)
CODEX_NO_SEARCH = ('web_search="disabled"',)


def _codex_switches(search: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(
        part for setting in (
            *(f"features.{name}=false" for name in _CODEX_FEATURES_OFF),
            "agents.enabled=false",
            # Codex waits for its analytics when it ends: 10 s after the answer
            # when they cannot be delivered (0.180.0).
            "analytics.enabled=false",
            "mcp_servers={}",
            *search,
            "tools.experimental_request_user_input={enabled=false}",
        ) for part in ("-c", setting)
    )


#: An unknown key makes Codex refuse to start, so a pin that renames one fails
#: the image build (see `write_codex_models`), not a request.
CODEX_SWITCHES = _codex_switches(CODEX_NO_SEARCH)

#: The model catalog names tools no setting can switch off (apply_patch, the
#: code-mode `exec`, the clock).
_CODEX_MODEL_WITHOUT_TOOLS = {
    "tool_mode": "direct",
    "shell_type": "disabled",
    "apply_patch_tool_type": None,
    "experimental_supported_tools": [],
    "supports_search_tool": False,
    "multi_agent_version": "disabled",
}


@functools.lru_cache(maxsize=1)
def _codex_catalog_models() -> frozenset:
    try:
        with open(CODEX_MODELS_FILE, encoding="utf-8") as handle:
            return frozenset(model["slug"] for model in json.load(handle)["models"])
    except FileNotFoundError:  # outside the image
        return frozenset()


def codex_args(model: str | None, search: list[str] | None = None) -> list[str]:
    """Switches for `codex exec`. A model newer than the pinned CLI keeps its
    online catalog entry: it may still name a tool, but none that can act.
    `search` (`websearch.codex_settings`) leaves Codex's web search as the only tool."""
    args = list(_codex_switches(tuple(search)) if search else CODEX_SWITCHES)
    if isinstance(model, str) and model.strip() in _codex_catalog_models():
        args.extend(["-c", f"model_catalog_json={json.dumps(CODEX_MODELS_FILE)}"])
    return args


def write_codex_models(target: str = CODEX_MODELS_FILE) -> None:
    """Image build: the pinned CLI's bundled catalog with every tool removed."""
    proc = subprocess.run(
        ["codex", *CODEX_SWITCHES, "debug", "models", "--bundled"],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        raise SystemExit(f"codex rejects the no-tools switches: {proc.stderr.strip()[-500:]}")
    catalog = json.loads(proc.stdout)
    # Some models leave a field out; one that no model has was renamed.
    unknown = set(_CODEX_MODEL_WITHOUT_TOOLS).difference(*catalog["models"])
    if unknown:
        raise SystemExit(f"codex's model catalog no longer has: {', '.join(sorted(unknown))}")
    for model in catalog["models"]:
        model.update(_CODEX_MODEL_WITHOUT_TOOLS)
    with open(target, "w", encoding="utf-8") as handle:
        json.dump(catalog, handle)


# ---------------------------------------------------------------------------
# Claude
# ---------------------------------------------------------------------------

#: `--tools ""` removes the tools, but Claude Code still reads a file the
#: prompt names as `@path`. This switch and the Read rule each stop that.
#: The second switch keeps the account's claude.ai connectors out of every
#: Claude process, Chatty's filtered environment included.
CLAUDE_ENV = {
    "CLAUDE_CODE_DISABLE_ATTACHMENTS": "1",
    "ENABLE_CLAUDEAI_MCP_SERVERS": "false",
    # Not a tool, but every Claude process needs it as well: the CLI sends
    # telemetry when it ends, and its exit waited about half a second for that
    # after the answer was complete (2.1.358).
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
}
CLAUDE_SETTINGS = {"permissions": {"deny": ["Read"]}}

#: Claude Code otherwise loads the account's own claude.ai connectors, which
#: `--tools ""` does not remove.
CLAUDE_SWITCHES = (
    "--tools", "",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--setting-sources", "",
    "--settings", json.dumps(CLAUDE_SETTINGS),
    "--no-session-persistence",
)

# ---------------------------------------------------------------------------
# Grok
# ---------------------------------------------------------------------------

#: Grok ignores an empty `--tools` list. An allowlist of one harmless tool
#: keeps out every other one, also one added later; the second list removes
#: that tool and the two that stay beside any allowlist. The deny rule also
#: stops `@path` attachments.
GROK_SWITCHES = (
    "--tools", "todo_write",
    "--disallowed-tools", "todo_write,search_tool,use_tool",
    "--deny", "*",
    "--no-memory",
)


if __name__ == "__main__":
    if sys.argv[1:] != ["write-codex-models"]:
        raise SystemExit("usage: no_tools.py write-codex-models")
    write_codex_models()
