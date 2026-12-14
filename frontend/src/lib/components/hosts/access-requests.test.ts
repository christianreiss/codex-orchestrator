import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./access-requests.ts";
const { actionableRequests, isActionableRequest } = (await import(mod)) as typeof import("./access-requests");

const NOW = Date.parse("2026-11-29T14:00:00Z");
const request = (extra: Record<string, unknown> = {}): { id?: number; status: string; live?: boolean; expires_at?: string | null } => ({ status: "pending", live: true, expires_at: "2026-11-29T14:03:00Z", ...extra });

describe("access request rule (OVERVIEW-04)", () => {
  it("counts a pending request whose host still waits, before its auto-deny time", () => {
    assert.equal(isActionableRequest(request(), NOW), true);
  });
  it("leaves out a request nobody waits on, an expired, an answered or a malformed one", () => {
    for (const extra of [{ live: false }, { live: undefined }, { expires_at: "2026-11-29T14:00:00Z" }, { expires_at: null }, { expires_at: "broken" }, { status: "approved" }]) {
      assert.equal(isActionableRequest(request(extra), NOW), false, JSON.stringify(extra));
    }
  });
  it("filters a listing and tolerates a missing one", () => {
    assert.deepEqual(actionableRequests([request({ id: 1 }), request({ id: 2, live: false })], NOW).map((r) => r.id), [1]);
    assert.deepEqual(actionableRequests(undefined, NOW), []);
  });
});
