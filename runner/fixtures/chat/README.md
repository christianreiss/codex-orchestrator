# Chat stream recordings

Real `--output-format stream-json --include-partial-messages` output of the pinned
CLI on a subscription account, for the tests of the chat runner
(`test_chat_engines.py`). Paths and account identifiers are removed.

- `claude/`: Claude Code 2.1.358, recorded 2026-12-28. Built-in tools were off
  except `WebSearch`; `mcp-tool` called one tool of a local MCP server.
  `cancel` was stopped with SIGINT in mid-answer; `warm-three-turns` is one
  process that answered three messages.

## Codex, Grok and Kimi: from a stand-in provider

`codex/turn.jsonl` (Codex 0.180.0, `app-server`), `grok/turn.jsonl` (Grok Build
1.0.116, `stream-json`) and `kimi/turn.jsonl` (Kimi Code 2.11.0, `acp`) were
recorded 2026-12-28 from the pinned CLIs talking to the stand-in of
`probe_no_tools.py`, **not** to OpenAI, xAI or Moonshot: the engines were
switched off fleet-wide. They show what the CLI writes, not what a real provider
sends (no rate limits, one-word answer). Each turn has one Iris tool call, one
web search, visible reasoning and a streamed answer.

Record again when a CLI pin moves.
