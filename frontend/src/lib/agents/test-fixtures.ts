/**
 * Server-shaped rows for the agents domain tests (the Android Fixtures.kt).
 * Only tests import this module.
 */
import type { AgentSessionRow } from "../api/agentSessions";
import type { DaemonHost, RemoteSession } from "../api/hostDaemons";

export const NOW = Date.parse("2026-10-11T12:00:00Z");
export const at = (ms: number) => new Date(ms).toISOString();

/** A live, listening, writable owned-path agent with no need; override what a case is about. */
export function agent(id: string, overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  return {
    id, engine: "claude", host: "build-02.example.test", host_id: 2, username: "op", cwd: "/repo", status: "active",
    presence: "listening", presence_source: "connection", relay_ready: true, liveness: "live", needs_operator: null,
    active_turn_started_at: null, active_turn_id: null, started_at: at(NOW - 3_600_000), heartbeat_at: at(NOW),
    last_event_at: null, ended_at: null, expires_at: null, read_only: false, attention: null, notices: [],
    close_requested_at: null, close: null, pending_prompt: null, invocation_kind: "interactive", upstream_session_id: null,
    work: { task: null, branch: null, target_branch: null, declared_paths: [], worktree_path: null, address: null, address_alias: null },
    ...overrides,
  };
}

/** A receiver that holds messages (owned `assertMessageHoldable`). */
export const holdingReceiver = {
  generation: "g", protocol: "p", native_session_id: "n", state: "busy", failure: null, heartbeat_at: at(NOW),
  sources: [{ source: "portal" as const, state: "busy", delivery_id: null, delivered_at: null, acknowledged_at: null, latency_ms: null }],
};

export function remote(id: string, overrides: Partial<RemoteSession> = {}): RemoteSession {
  return { id, title: "Task", engine: "claude", cwd: "/repo", status: "idle", sessionId: null, addressId: "addr-1", ...overrides };
}

/** A startable host: enabled, green, Claude ready, free slots. */
export function host(sessions: RemoteSession[], overrides: Partial<DaemonHost> = {}): DaemonHost {
  return {
    host_id: 2, fqdn: "build-02.example.test", enabled: true, username: "op", default_cwd: "/repo", max_parallel: 2,
    idle_minutes: 60, question_minutes: 1440, engines: ["claude", "codex"],
    health: { state: "green", reasons: [], heartbeat_at: at(NOW), evaluated_at: at(NOW), used_slots: 0, max_slots: 2 },
    sessions, ...overrides,
  };
}
