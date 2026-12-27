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
const { daemonLadder, daemonLink, daemonLiveness, daemonSleeping, hostStartable, joinDaemon, remoteForAgent, remoteState, resumeBlockReason, rowForRemote, startHosts } = (await import(daemonModule)) as typeof import("./daemon");
const livenessModule: string = "./liveness.ts";
const { agentState, sendability } = (await import(livenessModule)) as typeof import("./liveness");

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

  it("offers the hosts that take remote starts and names the ones that do not", () => {
    const on = host([]);
    const off = host([], { host_id: 3, fqdn: "off.example.test", enabled: false });
    const over = host([], { host_id: 4, fqdn: "over.example.test", deadline_expired: true });
    // A host nobody turned remote starts on for has no daemon row: only the fleet's list knows it.
    const fleet = [{ id: 2, fqdn: on.fqdn! }, { id: 3, fqdn: "off.example.test" }, { id: 5, fqdn: "never.example.test" }];
    const offer = startHosts([on, off, over], fleet, 0);
    assert.deepEqual(offer.listed.map((row) => row.host_id), [2]);
    assert.deepEqual(offer.off, [{ id: 3, fqdn: "off.example.test" }, { id: 4, fqdn: "over.example.test" }, { id: 5, fqdn: "never.example.test" }]);
    // The host a link asked for stays, so its reason can stand under it.
    assert.deepEqual(startHosts([on, off], fleet, 3), { listed: [on, off], off: [{ id: 5, fqdn: "never.example.test" }] });
    // Every host takes them, or the fleet's list may not be read: nothing is missing.
    assert.deepEqual(startHosts([on], [], 0).off, []);
  });

  it("sleeps when idle or waiting, addressed, bound with an upstream session, on a startable host with the engine", () => {
    for (const status of ["idle", "waiting"]) assert.equal(daemonSleeping(remote("d", { status }), bound, host([])), true, status);
    for (const status of ["queued", "running", "stopping", "closed", "failed", "unknown"]) {
      assert.equal(daemonSleeping(remote("d", { status }), bound, host([])), false, status);
    }
    // A standing agent sleeps in every resting state: the next message wakes it even after a close.
    for (const status of ["closed", "failed", "unknown"])
      assert.equal(daemonSleeping(remote("d", { status, standingName: "Daniele" }), bound, host([])), true, `standing ${status}`);
    assert.equal(daemonSleeping(remote("d", { status: "running", standingName: "Daniele" }), bound, host([])), false, "standing running");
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

  it("lists each daemon conversation once: bound run, folded earlier runs, stand-ins for unbound sessions", () => {
    const address = (id: string, at: string) => agent(id, { last_event_at: at, work: { ...agent(id).work, address: "agent:addr-1" } });
    const old = address("run-1", "2026-11-30T09:00:00Z");
    const latest = address("run-2", "2026-11-30T10:00:00Z");
    const plain = agent("plain");
    const hosts = [host([
      remote("d1", { status: "closed", sessionId: null }),
      remote("queued", { status: "queued", sessionId: null, addressId: null }),
      remote("gone", { status: "idle", sessionId: "expired-portal", addressId: "other" }),
    ])];
    const join = joinDaemon([old, latest, plain], hosts);
    assert.deepEqual(join.rows.map((row) => row.id), ["run-2", "plain", "queued"]);
    assert.equal(join.links.get("run-2")?.remote.id, "d1");
    assert.equal(join.links.get("run-2")?.continuable, true);
    assert.equal(join.links.get("queued")?.standIn, true);
    assert.equal(join.links.has("plain"), false);
    assert.equal(rowForRemote(join, "d1")?.id, "run-2");
    assert.equal(rowForRemote(join, "queued")?.id, "queued");
    // A queued stand-in is working on the host; it takes no message yet.
    const standIn = join.rows.find((row) => row.id === "queued")!;
    assert.equal(agentState(standIn, join.links.get("queued")), "working");
    assert.equal(sendability(standIn, join.links.get("queued")), "no");
    // Without daemon data the rows pass unchanged.
    assert.deepEqual(joinDaemon([old, plain], null).rows.map((row) => row.id), ["run-1", "plain"]);
  });

  it("keeps ended sessions with a native transcript continuable on a host that takes work (decision 8)", () => {
    const ended = agent("p1", { liveness: "ended", read_only: true, relay_ready: false });
    for (const status of ["closed", "failed"]) {
      const link = daemonLink(ended, [host([remote("d1", { sessionId: "p1", status })])])!;
      assert.equal(link.continuable, true, status);
      assert.equal(agentState(ended, link), "ended");
      assert.equal(sendability(ended, link), "restarts");
    }
    assert.equal(daemonLink(ended, [host([remote("d1", { sessionId: "p1", status: "closed", addressId: null })])])!.continuable, false, "no transcript");
    assert.equal(daemonLink(ended, [host([remote("d1", { sessionId: "p1", status: "closed" })], { enabled: false })])!.continuable, false, "host disabled");
    assert.equal(daemonLink(ended, [host([remote("d1", { sessionId: "p1", status: "unknown" })])])!.continuable, false, "outcome unknown");
    assert.equal(sendability(ended, daemonLink(ended, [host([remote("d1", { sessionId: "p1", status: "closed", addressId: null })])])), "no");
  });

  it("says why a daemon conversation cannot resume", () => {
    assert.equal(resumeBlockReason(remote("d", { status: "idle" }), host([])), "");
    assert.equal(resumeBlockReason(remote("d", { status: "closed" }), host([])), "");
    assert.match(resumeBlockReason(remote("d", { status: "queued" }), host([])), /current work/);
    assert.match(resumeBlockReason(remote("d", { status: "unknown" }), host([])), /unknown/);
    assert.match(resumeBlockReason(remote("d", { addressId: null }), host([])), /No native transcript/);
    assert.match(resumeBlockReason(remote("d"), host([], { enabled: false })), /off on this host/);
  });

  it("walks the resume ladder from the daemon status, not from S6", () => {
    const own = [{ type: "assistant_message" as const, cursor: 1 }, { type: "user_message" as const, cursor: 2 }];
    assert.equal(daemonLadder("queued", own), "waking");
    assert.equal(daemonLadder("running", own), "working");
    assert.equal(daemonLadder("stopping", own), "working");
    // Idle right after the resume is still waking: only a reply after the own message is "Replied".
    assert.equal(daemonLadder("idle", own), "waking");
    assert.equal(daemonLadder("waiting", [...own, { type: "assistant_message" as const, cursor: 3 }]), "replied");
    assert.equal(daemonLadder("closed", own), null);
    assert.equal(daemonLadder("queued", [{ type: "assistant_message" as const, cursor: 1 }]), null);
  });
  it("names a stand-in's daemon status in words; an unknown status is never a guess", () => {
    assert.equal(remoteState("closed").label, "Ended");
    assert.equal(remoteState("queued").label, "Queued");
    assert.equal(remoteState("unrecognized").label, "Outcome unknown");
  });
});
