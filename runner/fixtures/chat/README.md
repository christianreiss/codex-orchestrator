# Chat stream recordings

Real `--output-format stream-json --include-partial-messages` output of the pinned
CLI on a subscription account, for the tests of the planned chat runner (fleet
plan `iris-chat`). Paths and account identifiers are removed.

- `claude/`: Claude Code 2.1.358, recorded 2026-12-28. Built-in tools were off
  except `WebSearch`; `mcp-tool` called one tool of a local MCP server.
  `cancel` was stopped with SIGINT in mid-answer; `warm-three-turns` is one
  process that answered three messages.

Codex, Grok and Kimi are not recorded: the engines were switched off fleet-wide.
Record again when a CLI pin moves.
