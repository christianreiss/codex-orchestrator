/**
 * Port of Android LivenessTest.kt. The legacy branch (servers without S5 or the
 * connection shape) is gone by design (PLAN §0.3); its cases are kept where the
 * rule survives, as S5-shaped rows, plus the inverse: no `liveness`, not listed.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

// Console modules import each other without extensions (Vite resolves them); node needs the `.ts`.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const fixturesModule: string = "./test-fixtures.ts";
const livenessModule: string = "./liveness.ts";
const daemonModule: string = "./daemon.ts";
const { NOW, at, agent, holdingReceiver, host, remote } = (await import(fixturesModule)) as typeof import("./test-fixtures");
const { agentState, canAnswer, canAnswerText, isQueueable, isReachable, isWorking, liveness, sendability, workingSince } = (await import(livenessModule)) as typeof import("./liveness");
const { daemonLink } = (await import(daemonModule)) as typeof import("./daemon");

describe("liveness", () => {
  it("takes the server's S5 liveness and never guesses from presence", () => {
    assert.equal(liveness(agent("a", { liveness: "offline", presence: "listening" })), "offline");
    assert.equal(liveness(agent("a", { liveness: "live", read_only: true })), "offline");
    assert.equal(liveness(agent("a", { liveness: "live", presence: "offline" })), "live");
    assert.equal(liveness(agent("a", { liveness: "sleeping" })), "sleeping");
    assert.equal(liveness(agent("a", { liveness: "ended", presence: "listening" })), "ended");
    // No fallback for servers without S5: a missing or unknown code is not listed (shown as unknown, in Recent).
    assert.equal(liveness(agent("a", { liveness: undefined, presence: "working" })), "offline");
    assert.equal(liveness(agent("a", { liveness: "hibernating", presence: "working" })), "offline");
  });

  it("separates work from receiver readiness (connection shape trusted despite a stale heartbeat)", () => {
    const stale = at(NOW - 10 * 60_000);
    const working = agent("a", { presence: "working", relay_ready: false, activity: { state: "working", wait_reason: null, source: "connection", changed_at: null, expires_at: null },
      receiver: { ...holdingReceiver, heartbeat_at: stale } });
    assert.equal(isWorking(working), true);
    assert.equal(agentState(working), "working");
    assert.equal(isReachable(working), false);
    const listening = agent("b", { activity: { state: "idle", wait_reason: null, source: null, changed_at: null, expires_at: null } });
    assert.equal(isWorking(listening), false);
    assert.equal(agentState(listening), "ready");
    assert.equal(isWorking(agent("c", { presence: "listening", activity: { state: "working", wait_reason: null, source: null, changed_at: null, expires_at: null } })), true);
  });

  it("does not list an expired working report as Working (activity.expires_at)", () => {
    const report = (expires_at: string | null) => agent("e", { presence: "listening", activity: { state: "working", wait_reason: null, source: "hook", changed_at: null, expires_at } });
    assert.equal(isWorking(report(at(NOW + 60_000)), null, NOW), true, "still current");
    assert.equal(isWorking(report(at(NOW - 1)), null, NOW), false, "expired");
    assert.equal(agentState(report(at(NOW - 1)), null, NOW), "ready");
    assert.equal(isWorking(report("garbage"), null, NOW), false, "unreadable expiry");
    // Connection-owned evidence has no expiry; the server's presence still says working on its own.
    assert.equal(isWorking(report(null), null, NOW), true);
    assert.equal(isWorking(agent("p", { presence: "working", activity: { state: "idle", wait_reason: null, source: null, changed_at: null, expires_at: at(NOW - 1) } }), null, NOW), true);
  });

  it("does not advertise offline, ended or read-only agents as working", () => {
    for (const row of [agent("a", { liveness: "offline", presence: "working" }), agent("a", { liveness: "ended", presence: "working" }), agent("a", { read_only: true, presence: "working" })]) {
      assert.equal(isWorking(row), false);
      assert.equal(isReachable(row), false);
    }
    assert.equal(agentState(agent("a", { liveness: "ended" })), "ended");
    assert.equal(agentState(agent("a", { liveness: "offline" })), "offline");
  });

  it("names how a message would be handled: now, waits, no", () => {
    assert.equal(sendability(agent("a")), "now");
    const busy = agent("a", { presence: "idle", relay_ready: false, receiver: holdingReceiver });
    assert.equal(isQueueable(busy), true);
    assert.equal(sendability(busy), "waits");
    assert.equal(agentState(busy), "busy");
    // Kotlin's noReceiver → Busy becomes Paused: connected, but the server holds nothing for it.
    const noReceiver = agent("a", { presence: "idle", relay_ready: false });
    assert.equal(sendability(noReceiver), "no");
    assert.equal(agentState(noReceiver), "paused");
    const failed = agent("a", { relay_ready: false, receiver: { ...holdingReceiver, failure: "disconnected" } });
    assert.equal(agentState(failed), "paused");
    const noPortal = agent("a", { relay_ready: false, receiver: { ...holdingReceiver, sources: [{ ...holdingReceiver.sources[0]!, source: "peer" }] } });
    assert.equal(agentState(noPortal), "paused");
    assert.equal(sendability(agent("a", { liveness: "offline", relay_ready: true })), "no");
    assert.equal(sendability(agent("a", { liveness: "ended" })), "no");
    assert.equal(sendability(agent("a", { read_only: true })), "no");
  });

  it("lets answers through only when the agent takes them now or wakes (busy holds messages, not answers)", () => {
    assert.equal(canAnswer(agent("a")), true);
    assert.equal(canAnswer(agent("a", { relay_ready: false, receiver: holdingReceiver })), false);
    assert.equal(canAnswer(agent("a", { liveness: "sleeping" })), true);
    assert.equal(canAnswer(agent("a", { liveness: "offline" })), false);
  });

  it("derives daemon conversations from the daemon join, which wins over the ended bound session", () => {
    // After the CLI exits, the bound Portal session says ended; the idle resumable conversation sleeps.
    const bound = agent("p1", { liveness: "ended", ended_at: at(NOW - 3_600_000), read_only: true, upstream_session_id: "u1", relay_ready: false });
    const hosts = [host([remote("d1", { sessionId: "p1", status: "idle" })])];
    const link = daemonLink(bound, hosts);
    assert.equal(liveness(bound, link), "sleeping");
    assert.equal(sendability(bound, link), "wakes");
    assert.equal(agentState(bound, link), "sleeping");
    assert.equal(isQueueable(bound, link), false);
    // A running daemon whose Portal session cannot take messages yet is live and working on the host.
    const running = agent("p2", { liveness: "offline", relay_ready: false });
    const runningLink = daemonLink(running, [host([remote("d2", { sessionId: "p2", status: "running" })])]);
    assert.equal(liveness(running, runningLink), "live");
    assert.equal(agentState(running, runningLink), "working");
    assert.equal(sendability(running, runningLink), "no");
    for (const status of ["closed", "failed", "unknown"]) {
      const row = agent("p3", { liveness: "ended", upstream_session_id: "u3" });
      assert.equal(liveness(row, daemonLink(row, [host([remote("d3", { sessionId: "p3", status })])])), "ended", status);
    }
  });

  it("takes typed text for a busy agent's open question, never for a buttons-only one", () => {
    const busy = agent("a", { presence: "idle", relay_ready: false, receiver: holdingReceiver });
    assert.equal(canAnswer(busy), false);
    assert.equal(canAnswerText(busy, null, "both"), true);
    assert.equal(canAnswerText(busy, null, "text"), true);
    assert.equal(canAnswerText(busy, null, "buttons"), false);
    // A ready agent answers through the normal route; a paused or offline one holds nothing.
    assert.equal(canAnswerText(agent("a"), null, "both"), false);
    assert.equal(canAnswerText(agent("a", { liveness: "offline" }), null, "both"), false);
  });

  it("reads the turn start for 'Working 2m 10s'", () => {
    assert.equal(workingSince(agent("a", { active_turn_started_at: at(NOW - 130_000) })), NOW - 130_000);
    assert.equal(workingSince(agent("a", { active_turn_started_at: "broken" })), null);
    assert.equal(workingSince(agent("a")), null);
  });
});
