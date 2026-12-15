import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CxxUpdateView } from "#lib/api/types.ts";
import { cxxUpdateDoneText, cxxUpdateKind, cxxUpdateSteps } from "./cxx-update-steps.ts";

const T = (n: number) => `2026-12-15T10:0${n}:00.000Z`;
const base: CxxUpdateView = {
  attempt_id: "a", target_version: "1.2.0", from_version: "1.1.0", status: "started",
  reached: { started: T(0), downloaded: null, verified: null, swapped: null },
  failed_after: null, reason: null, started_at: T(0), updated_at: T(0), stalled: false,
};
const view = (o: Partial<CxxUpdateView>): CxxUpdateView => ({ ...base, ...o });
const states = (u: CxxUpdateView) => cxxUpdateSteps(u).map((s) => `${s.id}:${s.state}`).join(" ");

describe("cxx update steps", () => {
  it("in flight: reported steps done, the next one active, the rest pending", () => {
    assert.equal(states(base), "started:done downloaded:active verified:pending swapped:pending running:pending");
    assert.equal(cxxUpdateKind(base), "inflight");
  });

  it("after the swap the new version is awaited, then running", () => {
    const swapped = view({ status: "swapped", reached: { started: T(0), downloaded: T(1), verified: T(2), swapped: T(3) } });
    assert.equal(states(swapped), "started:done downloaded:done verified:done swapped:done running:active");
    const running = { ...swapped, status: "running" as const };
    assert.equal(states(running), "started:done downloaded:done verified:done swapped:done running:done");
    assert.equal(cxxUpdateKind(running), "done");
    assert.equal(cxxUpdateDoneText(running), "Updated to cxx 1.2.0");
  });

  it("a failure marks the step after the last one reached and carries the reason", () => {
    const failed = view({ status: "failed", failed_after: "downloaded", reason: "sha256 mismatch", updated_at: T(2),
      reached: { started: T(0), downloaded: T(1), verified: null, swapped: null } });
    assert.equal(states(failed), "started:done downloaded:done verified:failed swapped:skipped running:skipped");
    assert.equal(cxxUpdateSteps(failed).find((s) => s.state === "failed")?.detail, "sha256 mismatch");
    assert.equal(cxxUpdateKind(failed), "failed");
  });

  it("draws no step the host did not report between two it did", () => {
    const gap = view({ reached: { started: T(0), downloaded: null, verified: T(2), swapped: null } });
    assert.equal(states(gap), "started:done verified:done swapped:active running:pending");
  });

  it("says when a step went quiet instead of pretending it moves", () => {
    assert.match(cxxUpdateSteps(view({ stalled: true })).find((s) => s.state === "active")?.detail ?? "", /no report/);
  });
});
