import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

// The module under test only borrows mutations (svelte-query 6 results: plain objects) and the API client. They are
// answered by stubs so each mechanism can succeed, fail or be uncertain.
const STUBS: Record<string, string> = {
  "./client": "stub:client",
  "./agentSessions": "stub:sessions",
  "./topology": "stub:topology",
};
const source: Record<string, string> = {
  "stub:client": `export const api = { get: async () => ({}) };`,
  "stub:sessions": `
    export const calls = [];
    export const behaviour = { close: null, force: null };
    const mutation = (name) => ({ mutateAsync: async (v) => { calls.push([name, v]); const b = behaviour[name]; if (b instanceof Error) throw b; return b ?? (name === "force" ? { forced: true } : {}); } });
    export const requestCloseMutation = () => mutation("close");
    export const forceCloseMutation = () => mutation("force");
  `,
  "stub:topology": `
    import { calls, behaviour } from "stub:sessions";
    behaviour.daemon = null; behaviour.native = null;
    const mutation = (name, fallback) => ({ mutateAsync: async (v) => { calls.push([name, v]); const b = behaviour[name]; if (b instanceof Error) throw b; return b ?? fallback; } });
    export const stopDaemonSessionMutation = () => mutation("daemon", { id: "d", status: "stopping" });
    export const stopNativeSessionMutation = () => mutation("native", { status: "requested" });
  `,
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUBS[specifier]) return { url: STUBS[specifier], shortCircuit: true };
    if (specifier in source) return { url: specifier, shortCircuit: true };
    if (specifier.startsWith(".") && !/\.[a-z]+$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (source[url]) return { format: "module", shortCircuit: true, source: source[url] };
    return nextLoad(url, context);
  },
});

const sessionsModule: string = "stub:sessions";
const { calls, behaviour } = (await import(sessionsModule)) as { calls: unknown[][]; behaviour: Record<string, unknown> };
const stopModule: string = "./agent-stop.ts";
const stop = (await import(stopModule)) as typeof import("./agent-stop");
const writeModule: string = "./session-write.ts";
const { UncertainSessionWrite } = (await import(writeModule)) as typeof import("./session-write");

const NATIVE_CONTROL = { instance_id: "i", binding_generation: 1, status: "ready", request_id: null, available: true, updated_at: "2026-11-30T00:00:00Z" };
const plain = { id: "a1", name: "Rebecca", host: "worker.test" };
const native = { ...plain, native_control: NATIVE_CONTROL };
const daemon = { ...plain, daemon: { session_id: "d1" } };
const remote = { id: "d2", title: "Review", host: "worker.test" };

function reset() {
  calls.length = 0;
  for (const key of Object.keys(behaviour)) behaviour[key] = null;
}

describe("mechanism", () => {
  it("follows the agent, daemon first", () => {
    assert.equal(stop.stopMechanism(plain), "close");
    assert.equal(stop.stopMechanism(native), "native");
    assert.equal(stop.stopMechanism({ ...plain, native_control: { ...NATIVE_CONTROL, available: false } }), "close");
    assert.equal(stop.stopMechanism(daemon), "daemon");
    assert.equal(stop.stopMechanism({ ...daemon, native_control: NATIVE_CONTROL }), "daemon");
    assert.equal(stop.stopMechanism(null, remote), "daemon");
    assert.equal(stop.daemonSessionId(null, remote), "d2");
    assert.equal(stop.daemonSessionId(daemon), "d1");
  });
});

describe("daemon stop", () => {
  it("succeeds", async () => {
    reset();
    const outcome = await stop.createAgentStop().stop(daemon);
    assert.equal(outcome.tone, "success");
    assert.deepEqual(calls, [["daemon", { daemonSessionId: "d1" }]]);
  });
  it("stops a remote session that has no agent", async () => {
    reset();
    await stop.createAgentStop().stop(null, remote);
    assert.deepEqual(calls, [["daemon", { daemonSessionId: "d2" }]]);
  });
  it("is uncertain when the daemon session is not stopping", async () => {
    reset();
    behaviour.daemon = { id: "d1", status: "running" };
    assert.equal((await stop.createAgentStop().stop(daemon)).tone, "warning");
  });
  it("fails with the server's message and says a lost response is not confirmed", async () => {
    reset();
    behaviour.daemon = Object.assign(new Error("Daemon refused"), { status: 409 });
    await assert.rejects(stop.createAgentStop().stop(daemon), (error) => {
      assert.deepEqual(stop.stopFailure(error), { uncertain: false, message: "Daemon refused" });
      return true;
    });
    assert.equal(stop.stopFailure(new UncertainSessionWrite("late")).uncertain, true);
    assert.equal(stop.stopFailure(new TypeError("Failed to fetch")).uncertain, true);
    assert.match(stop.stopFailure(Object.assign(new Error("x"), { status: 404 })).message, /already gone/);
  });
});

describe("native stop", () => {
  it("requests the stop with the process-control identity", async () => {
    reset();
    const outcome = await stop.createAgentStop().stop(native);
    assert.equal(outcome.tone, "success");
    assert.deepEqual(calls, [["native", native]]);
  });
  it("reads the receipt: exited is success, refused and unknown are not", () => {
    assert.equal(stop.nativeReceiptOutcome("exited")?.tone, "success");
    assert.equal(stop.nativeReceiptOutcome("refused")?.tone, "warning");
    assert.equal(stop.nativeReceiptOutcome("unknown")?.tone, "warning");
    assert.equal(stop.nativeReceiptOutcome("requested"), null);
  });
  it("fails", async () => {
    reset();
    behaviour.native = Object.assign(new Error("Native process control is unavailable."), { status: 409 });
    await assert.rejects(stop.createAgentStop().stop(native), /unavailable/);
  });
});

describe("ask to close and force end", () => {
  it("queues a close request without force", async () => {
    reset();
    const outcome = await stop.createAgentStop().stop(plain);
    assert.equal(outcome.title, "Close request queued");
    assert.deepEqual(calls, [["close", { id: "a1" }]]);
  });
  it("fails", async () => {
    reset();
    behaviour.close = Object.assign(new Error("Session not found"), { status: 404 });
    await assert.rejects(stop.createAgentStop().stop(plain));
  });
  it("force end is record only and says when nothing changed", async () => {
    reset();
    assert.equal((await stop.createAgentStop().forceEnd(plain)).title, "Session record ended");
    behaviour.force = { forced: false };
    assert.equal((await stop.createAgentStop().forceEnd(plain)).title, "Already ended");
  });
});

describe("requestCloseOf", () => {
  it("mirrors the server rule: ended, already requested, not listening", () => {
    assert.deepEqual(stop.requestCloseOf({ ended_at: "2026-11-30T00:00:00Z", relay_ready: true }), { allowed: false, reason: "session_ended" });
    assert.deepEqual(stop.requestCloseOf({ close: { state: "pending" }, relay_ready: true }), { allowed: false, reason: "close_already_requested" });
    assert.deepEqual(stop.requestCloseOf({ relay_ready: false }), { allowed: false, reason: "agent_not_listening" });
    assert.deepEqual(stop.requestCloseOf({ relay_ready: true }), { allowed: true, reason: null });
  });
});
