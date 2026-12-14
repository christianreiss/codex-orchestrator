import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stepMark, type StepMarkContext } from "./step-marks.ts";

const base: StepMarkContext = {
  passed: true,
  skipped: new Set(),
  opened: new Set(),
  ownerCreated: true,
  criticalComplete: true,
  enginesAnswered: true,
  credentialsVerified: false,
  fleetDefaultsSaved: false,
  hostCount: 0,
};

describe("stepMark", () => {
  it("marks nothing for a step not yet passed", () => {
    assert.equal(stepMark("owner", { ...base, passed: false }), null);
  });
  it("ticks only what exists on the server", () => {
    assert.equal(stepMark("auth", base), "skipped");
    assert.equal(stepMark("auth", { ...base, credentialsVerified: true }), "done");
    assert.equal(stepMark("defaults", base), "skipped");
    assert.equal(stepMark("defaults", { ...base, fleetDefaultsSaved: true }), "done");
    assert.equal(stepMark("host", base), "skipped");
    assert.equal(stepMark("host", { ...base, hostCount: 1 }), "done");
    assert.equal(stepMark("engines", { ...base, enginesAnswered: false }), "skipped");
  });
  it("reads a pressed Skip as skipped even when a default was saved", () => {
    assert.equal(
      stepMark("defaults", { ...base, fleetDefaultsSaved: true, skipped: new Set(["defaults"]) }),
      "skipped",
    );
  });
  it("gives steps without server truth a neutral mark only when opened", () => {
    assert.equal(stepMark("policy", base), null);
    assert.equal(stepMark("policy", { ...base, opened: new Set(["policy"]) }), "visited");
    assert.equal(stepMark("modules", { ...base, skipped: new Set(["modules"]) }), "skipped");
  });
});
