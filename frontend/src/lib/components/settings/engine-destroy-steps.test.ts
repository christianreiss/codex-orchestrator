import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { destroyGroups, destroyHostSteps, destroySummary, purgeSummary, type DestroyHost } from "./engine-destroy-steps.ts";

const host = (fqdn: string, status: string, residue: string[] = []): DestroyHost =>
  ({ host_id: fqdn.length, fqdn, status, residue, reported_at: status === "pending" ? null : "2026-12-15T11:58:00Z" });
const shape = (status: string) => destroyHostSteps(host("a.example.test", status)).map((s) => `${s.label}:${s.state}`);

describe("destroyHostSteps", () => {
  it("never shows a host that has not picked the request up as removing", () => {
    assert.deepEqual(shape("pending"), ["Requested:done", "Picked up:active", "Removed:pending"]);
    assert.equal(destroyHostSteps(host("a", "pending"))[1]!.detail, "at the host's next sync");
  });
  it("shows a running host as picked up at its report and removing", () => {
    const steps = destroyHostSteps(host("a", "running"));
    assert.deepEqual(steps.map((s) => `${s.label}:${s.state}`), ["Requested:done", "Picked up:done", "Removing:active"]);
    assert.equal(steps[1]!.at, "2026-12-15T11:58:00Z");
  });
  it("puts the final report time on the removed or failed step", () => {
    assert.deepEqual(shape("done"), ["Requested:done", "Picked up:done", "Removed:done"]);
    assert.deepEqual(shape("failed"), ["Requested:done", "Picked up:done", "Not removed:failed"]);
    assert.equal(destroyHostSteps(host("a", "failed"))[2]!.at, "2026-12-15T11:58:00Z");
  });
  it("keeps one active step per row and stable ids across states", () => {
    for (const status of ["pending", "running", "done", "failed", "paused"]) {
      const steps = destroyHostSteps(host("a", status));
      assert.deepEqual(steps.map((s) => s.id), ["requested", "started", "removed"]);
      assert.ok(steps.filter((s) => s.state === "active").length <= 1);
    }
  });
  it("names an unknown status in words instead of guessing", () => {
    const steps = destroyHostSteps(host("a", "paused"));
    assert.equal(steps[1]!.state, "active");
    assert.equal(steps[1]!.detail, "host reported “paused”");
    assert.equal(steps[2]!.state, "pending");
  });
});

describe("destroyGroups", () => {
  it("lists failed, then running, then waiting hosts and collapses finished ones", () => {
    const groups = destroyGroups([
      host("d.example.test", "done"),
      host("p2.example.test", "pending"),
      host("r.example.test", "running"),
      host("f.example.test", "failed", ["~/.grok: busy"]),
      host("b.example.test", "done"),
      host("p1.example.test", "pending"),
      host("x.example.test", "paused"),
    ]);
    assert.deepEqual(groups.open.map((h) => h.fqdn), ["f.example.test", "r.example.test", "p1.example.test", "p2.example.test", "x.example.test"]);
    assert.deepEqual(groups.done.map((h) => h.fqdn), ["b.example.test", "d.example.test"]);
  });
  it("does not reorder the input", () => {
    const hosts = [host("b", "done"), host("a", "done")];
    destroyGroups(hosts);
    assert.deepEqual(hosts.map((h) => h.fqdn), ["b", "a"]);
  });
});

describe("destroySummary", () => {
  it("counts the whole request and leaves zero counts out", () => {
    assert.equal(destroySummary({ pending: 4, running: 2, done: 3, failed: 1 }), "3 of 10 hosts removed · 2 removing · 4 waiting for their next sync · 1 failed");
    assert.equal(destroySummary({ pending: 1, running: 0, done: 0, failed: 0 }), "0 of 1 host removed · 1 waiting for its next sync");
    assert.equal(destroySummary({ pending: 0, running: 0, done: 5, failed: 0 }), "5 of 5 hosts removed");
  });
  it("says so when no host carries the engine", () => {
    assert.equal(destroySummary({ pending: 0, running: 0, done: 0, failed: 0 }), "No host carries this engine.");
  });
});

describe("purgeSummary", () => {
  it("names what the server deleted, and says when there was nothing", () => {
    assert.equal(purgeSummary({ accounts: 3, hosts_unassigned: 2 }, "Grok"), "3 Grok accounts deleted on the server · taken off 2 hosts");
    assert.equal(purgeSummary({ accounts: 1, hosts_unassigned: 0 }, "Grok"), "1 Grok account deleted on the server");
    assert.equal(purgeSummary({ accounts: 0, hosts_unassigned: 1 }, "Grok"), "No Grok account was left on the server · taken off 1 host");
  });
});
