/**
 * The Graph speaks the Chats list's state words (audit AGENTS-14): from the agent's session row
 * and daemon link when the page has them, otherwise from the topology's presence.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { AgentSessionRow } from "../api/agentSessions";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const stateModule: string = "./agent-state.ts";
const fixturesModule: string = "../agents/test-fixtures.ts";
const daemonModule: string = "../agents/daemon.ts";
const modelModule: string = "./model.ts";
const { AGENT_STATE_ORDER, graphAgentState, presenceState, statusFilter } = (await import(stateModule)) as typeof import("./agent-state");
const { NOW, agent, holdingReceiver, host, remote } = (await import(fixturesModule)) as typeof import("../agents/test-fixtures");
const { joinDaemon } = (await import(daemonModule)) as typeof import("../agents/daemon");
const { filterGraph } = (await import(modelModule)) as typeof import("./model");

const node = (id: string, presence: string, relay_ready = true) => ({ id, presence, relay_ready });

describe("graph agent state", () => {
  it("maps presence alone to the nearest state word", () => {
    assert.equal(presenceState(node("a", "working")), "working");
    assert.equal(presenceState(node("a", "listening")), "ready");
    assert.equal(presenceState(node("a", "idle", false)), "paused");
    assert.equal(presenceState(node("a", "offline")), "offline");
    assert.equal(presenceState(node("a", "ended")), "ended");
    assert.equal(presenceState(node("a", "teleporting")), "offline");
  });

  it("uses the Chats row and daemon join when the page has them, so both views say the same word", () => {
    // A bound, resumable daemon conversation: the topology says offline, Chats says Sleeping.
    const sleeping = agent("s1", { liveness: "ended", read_only: true, relay_ready: false, upstream_session_id: "u1" });
    const busy = agent("b1", { presence: "idle", relay_ready: false, receiver: holdingReceiver });
    const join = joinDaemon([sleeping, busy], [host([remote("d1", { sessionId: "s1" })], { max_parallel: 4 })]);
    const rows = new Map(join.rows.map((row) => [row.id, row]));
    const source = { row: (id: string) => rows.get(id), link: (row: AgentSessionRow) => join.links.get(row.id) ?? null, now: NOW };
    assert.equal(graphAgentState(node("s1", "offline", false), source), "sleeping");
    assert.equal(graphAgentState(node("b1", "idle", false), source), "busy");
    // No row: presence decides.
    assert.equal(graphAgentState(node("x", "working"), source), "working");
    assert.equal(graphAgentState(node("s1", "offline", false), null), "offline");
  });

  it("filters by state word and drops a saved raw presence filter", () => {
    assert.deepEqual([...AGENT_STATE_ORDER], ["working", "ready", "busy", "paused", "sleeping", "offline", "ended"]);
    assert.equal(statusFilter("sleeping"), "sleeping");
    assert.equal(statusFilter("all"), "all");
    assert.equal(statusFilter("listening"), "all");
    assert.equal(statusFilter("idle"), "all");
    assert.equal(statusFilter(3), "all");
    const item = (id: string, presence: string) => ({ node: { id, presence, relay_ready: true, host_id: 1, engine: "claude", association: { parent_id: "server" } }, ghost: null, strength: 1 });
    const model = { communicators: [], agents: [item("a", "listening"), item("b", "working")] } as unknown as Parameters<typeof filterGraph>[0];
    const filters = { engine: "all", status: "ready", host: "all" };
    assert.deepEqual(filterGraph(model, filters, new Set()).agents.map((a) => a.node.id), ["a"]);
    assert.deepEqual(filterGraph(model, filters, new Set(), () => "sleeping").agents.map((a) => a.node.id), []);
  });
});
