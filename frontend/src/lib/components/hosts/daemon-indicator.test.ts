import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { daemonIndicator } from "./daemon-indicator.ts";

const view = (state: "green" | "yellow" | "red", reasons: string[] = [], stale = false, accessBlocked = false) => daemonIndicator({ state, reasons, stale, accessBlocked });

describe("daemon indicator (C1, engine_dot)", () => {
  it("says ready in plain words, with no tone", () => {
    assert.deepEqual(view("green"), { state: "green", label: "ready", tone: null });
  });
  it("mutes a daemon whose slots are all in use: it frees itself", () => {
    assert.deepEqual(view("yellow", ["busy"]), { state: "yellow", label: "busy", tone: "muted" });
  });
  it("mutes the other self-settling states and an unknown live status", () => {
    for (const reasons of [["reconnecting"], ["installation_pending"], ["engines_partially_ready", "busy"]]) assert.equal(view("yellow", reasons).tone, "muted");
    assert.deepEqual(view("green", [], true), { state: "yellow", label: "limited", tone: "muted" });
    assert.deepEqual(view("green", [], false, true), { state: "green", label: "need open access", tone: "muted" });
  });
  it("calls a daemon that is gone offline, and a fault only while its host is there", () => {
    const gone = (hostOnline?: boolean) => daemonIndicator({ state: "red", reasons: ["heartbeat_expired"], stale: false, accessBlocked: false, hostOnline });
    assert.deepEqual(gone(true), { state: "red", label: "offline", tone: "danger" });
    assert.deepEqual(gone(false), { state: "red", label: "offline", tone: "muted" });
    assert.equal(gone().tone, "danger");
  });
  it("keeps a tone only for a fault the operator has to fix", () => {
    assert.deepEqual(view("red", ["no_engine_ready"]), { state: "red", label: "unavailable", tone: "danger" });
    assert.equal(view("red", ["service_user_mismatch"], false, true).tone, "danger");
  });
});
