import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentSessionRow, AgentSessionsResponse } from "../api/agentSessions";

// `node --test` resolves specifiers verbatim: the runtime import needs ".ts".
const modulePath: string = "./directory.ts";
const { clientClock, matchingAgents } = (await import(modulePath)) as typeof import("./directory");

const NOW = Date.parse("2026-09-08T12:00:00Z");
function row(id: string, overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  return { id, engine: "codex", host_id: 1, host: "crane", username: "operator", cwd: "/repo", status: "active", invocation_kind: "interactive", upstream_session_id: null, active_turn_id: null, active_turn_started_at: null, presence: "listening", relay_ready: true, started_at: new Date(NOW - 60_000).toISOString(), heartbeat_at: new Date(NOW - 5_000).toISOString(), last_event_at: null, ended_at: null, expires_at: null, read_only: false, attention: null, close_requested_at: null, close: null, pending_prompt: null, work: { task: "Inspect auth recovery", branch: "fix/refresh", target_branch: "main", declared_paths: ["api/auth"], worktree_path: "/repo/worktree", address: "agent-1", address_alias: "quiet-fox" }, ...overrides } as AgentSessionRow;
}

describe("agent directory search", () => {
  it("filters Grok and Kimi agents and finds the cgx and ckx commands", () => {
    const rows = [row("grok", { engine: "grok" }), row("kimi", { engine: "kimi" }), row("codex")];
    assert.deepEqual(matchingAgents(rows, "cgx", "grok").map((r) => r.id), ["grok"]);
    assert.deepEqual(matchingAgents(rows, "ckx", "all").map((r) => r.id), ["kimi"]);
    assert.deepEqual(matchingAgents(rows, "", "all").map((r) => r.id), ["grok", "kimi", "codex"]);
  });
  it("searches across work identity and filters engines without mutating source rows", () => {
    const rows = [row("codex"), row("claude", { engine: "claude" })];
    assert.deepEqual(matchingAgents(rows, "QUIET-FOX api/auth", "claude").map((r) => r.id), ["claude"]);
    assert.deepEqual(matchingAgents(rows, "nothing-like-this", "all"), []);
    assert.deepEqual(rows.map((r) => r.id), ["codex", "claude"]);
  });
  it("uses server snapshot time despite a browser clock several hours ahead", () => {
    const snapshot = { generated_at: new Date(NOW).toISOString() } as AgentSessionsResponse;
    assert.equal(clientClock(snapshot, NOW + 3_600_000, NOW + 3_610_000), NOW + 10_000);
    assert.equal(clientClock({ generated_at: "invalid" } as AgentSessionsResponse, NOW, NOW + 1_000), NOW + 1_000);
  });
});
