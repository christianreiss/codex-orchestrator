/**
 * The Sleeping rule of api/src/services/companion/remote.ts (`resumable`,
 * `hostStartable`, `daemonLiveness`) applied to the console's
 * `/admin/host-daemons` rows, plus the Android daemon cases of LivenessTest.kt.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const fixturesModule: string = "./test-fixtures.ts";
const daemonModule: string = "./daemon.ts";
const { agent, host, remote } = (await import(fixturesModule)) as typeof import("./test-fixtures");
const { daemonLink, daemonLiveness, daemonSleeping, hostStartable, remoteForAgent } = (await import(daemonModule)) as typeof import("./daemon");

const bound = agent("p1", { liveness: "ended", read_only: true, relay_ready: false, upstream_session_id: "u1" });

describe("daemon conversations", () => {
  it("call a host startable only when enabled, with an engine, a free slot and no blocking reason", () => {
    assert.equal(hostStartable(host([])), true);
    assert.equal(hostStartable(undefined), false);
    assert.equal(hostStartable(host([], { enabled: false })), false);
    assert.equal(hostStartable(host([], { deadline_expired: true })), false);
    assert.equal(hostStartable(host([], { engines: [] })), false);
    assert.equal(hostStartable(host([], { health: { ...host([]).health, reasons: ["engines_partially_ready"] } })), true);
    for (const reason of ["heartbeat_expired", "busy", "host_access_blocked", "something_new"]) {
      assert.equal(hostStartable(host([], { health: { ...host([]).health, reasons: [reason] } })), false, reason);
    }
    // Queued sessions take a slot, as on the server (health.used_slots leaves them out).
    assert.equal(hostStartable(host([remote("a", { status: "queued" }), remote("b", { status: "running" })], { max_parallel: 2 })), false);
    assert.equal(hostStartable(host([remote("a", { status: "queued" }), remote("b", { status: "closed" })], { max_parallel: 2 })), true);
  });

  it("sleeps when idle or waiting, addressed, bound with an upstream session, on a startable host with the engine", () => {
    for (const status of ["idle", "waiting"]) assert.equal(daemonSleeping(remote("d", { status }), bound, host([])), true, status);
    for (const status of ["queued", "running", "stopping", "closed", "failed", "unknown"]) {
      assert.equal(daemonSleeping(remote("d", { status }), bound, host([])), false, status);
    }
    assert.equal(daemonSleeping(remote("d", { addressId: null }), bound, host([])), false, "no address");
    assert.equal(daemonSleeping(remote("d"), { ...bound, upstream_session_id: null }, host([])), false, "no upstream session");
    assert.equal(daemonSleeping(remote("d"), undefined, host([])), false, "no bound session");
    assert.equal(daemonSleeping(remote("d", { engine: "kimi" }), bound, host([])), false, "engine not on the host");
    assert.equal(daemonSleeping(remote("d"), bound, host([], { enabled: false })), false, "host not startable");
  });

  it("derives the daemon's liveness like the remote projection", () => {
    assert.equal(daemonLiveness(remote("d", { status: "idle" }), bound, host([])), "sleeping");
    assert.equal(daemonLiveness(remote("d", { status: "idle" }), bound, host([], { enabled: false })), "offline", "not resumable");
    assert.equal(daemonLiveness(remote("d", { status: "running" }), bound, host([])), "live");
    assert.equal(daemonLiveness(remote("d", { status: "stopping" }), bound, host([])), "live");
    assert.equal(daemonLiveness(remote("d", { status: "queued" }), bound, host([], { health: { ...host([]).health, reasons: ["heartbeat_expired"] } })), "offline", "daemon unreachable");
    assert.equal(daemonLiveness(remote("d", { status: "running" }), bound, host([], { health: { ...host([]).health, state: "disabled" } })), "offline");
    for (const status of ["closed", "failed", "unknown"]) assert.equal(daemonLiveness(remote("d", { status }), bound, host([])), "ended", status);
    // A running daemon whose writable Portal session went offline follows that session's presence.
    const writable = agent("p1", { relay_ready: true, presence: "offline" });
    assert.equal(daemonLiveness(remote("d", { status: "running" }), writable, host([])), "offline");
  });

  it("joins by the bound session id and marks open plan-mode sessions", () => {
    const hosts = [host([remote("d1", { sessionId: "p1", permissionMode: "plan" }), remote("d2", { sessionId: "other" })])];
    const link = daemonLink(bound, hosts)!;
    assert.equal(link.remote.id, "d1");
    assert.equal(link.sleeping, true);
    assert.equal(link.plan, true);
    assert.equal(daemonLink(agent("nobody"), hosts), null);
    assert.equal(daemonLink(bound, null), null);
    assert.equal(daemonLink(bound, [host([remote("d1", { sessionId: "p1", permissionMode: "plan", status: "closed" })])])!.plan, false);
  });

  it("finds the daemon session for display by session id or registered address", () => {
    const sessions = [remote("d1", { sessionId: "x" }), remote("d2", { addressId: "42" })];
    assert.equal(remoteForAgent(agent("x"), sessions)?.id, "d1");
    assert.equal(remoteForAgent(agent("y", { work: { ...agent("y").work, address: "agent:42" } }), sessions)?.id, "d2");
    assert.equal(remoteForAgent(agent("z"), sessions), undefined);
    assert.equal(remoteForAgent(undefined, sessions), undefined);
  });
});
