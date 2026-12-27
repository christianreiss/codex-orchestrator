import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STEP_WORDS, stepAnnouncement, stepWords, stepsFromMilestones, type LiveStep } from "./live-steps.ts";

const install = (fetched: string | null, installed: string | null, synced: string | null) =>
  stepsFromMilestones([
    { id: "fetched", label: "Installer fetched", at: fetched, hint: "Run the command above on the host." },
    { id: "installed", label: "Wrapper installed", at: installed, hint: "The installer reports in." },
    { id: "synced", label: "First sync", at: synced, hint: "Happens on the first credential fetch." },
  ]);

describe("stepsFromMilestones", () => {
  it("waits on the first step, with its hint, and leaves the rest pending", () => {
    assert.deepEqual(install(null, null, null).map((s) => [s.state, s.detail]), [
      ["active", "Run the command above on the host."],
      ["pending", null],
      ["pending", null],
    ]);
  });
  it("marks a reached step done with its time and moves the wait to the next one", () => {
    const steps = install("2026-12-15T11:56:00Z", null, null);
    assert.deepEqual(steps[0], { id: "fetched", label: "Installer fetched", state: "done", at: "2026-12-15T11:56:00Z", detail: null });
    assert.equal(steps[1]!.state, "active");
    assert.equal(steps[2]!.state, "pending");
  });
  it("keeps a later step done when the server reports it before an earlier one", () => {
    // A host installed by an older command: no used-at, but it reports in and syncs.
    assert.deepEqual(install(null, "t2", "t3").map((s) => s.state), ["active", "done", "done"]);
  });
  it("has no active step once every milestone is reached", () => {
    assert.deepEqual(install("t1", "t2", "t3").map((s) => s.state), ["done", "done", "done"]);
  });
  it("has a word for every state, so no state depends on colour alone", () => {
    assert.deepEqual(Object.keys(STEP_WORDS).sort(), ["active", "done", "failed", "pending", "skipped"]);
    for (const word of Object.values(STEP_WORDS)) assert.ok(word.length > 0);
  });
});

describe("stepWords", () => {
  it("says who an active step waits for, and only while it is active", () => {
    assert.equal(stepWords({ state: "active", waiting: true }), "waiting for you");
    assert.equal(stepWords({ state: "active" }), "in progress");
    assert.deepEqual((["pending", "done", "failed", "skipped"] as const).map((state) => stepWords({ state, waiting: true })), ["pending", "done", "failed", "skipped"]);
  });
});

describe("stepAnnouncement", () => {
  const steps = (...states: LiveStep["state"][]): LiveStep[] =>
    states.map((state, i) => ({ id: `s${i}`, label: `Step ${i + 1}`, state }));

  it("is silent on the first render", () => {
    assert.equal(stepAnnouncement(null, steps("active", "pending")), "");
  });
  it("is silent when nothing moved, even for a fresh array", () => {
    assert.equal(stepAnnouncement(steps("done", "active"), steps("done", "active")), "");
  });
  it("names each step that moved, in list order", () => {
    assert.equal(
      stepAnnouncement(steps("done", "active", "pending"), steps("done", "done", "active")),
      "Step 2: done. Step 3: in progress.",
    );
  });
  it("announces a failure and a skip in words", () => {
    assert.equal(stepAnnouncement(steps("active", "pending"), steps("failed", "skipped")), "Step 1: failed. Step 2: skipped.");
  });
  it("announces that a step waits for you", () => {
    assert.equal(stepAnnouncement(steps("pending"), [{ ...steps("active")[0]!, waiting: true }]), "Step 1: waiting for you.");
  });
  it("announces a step that appears for the first time", () => {
    assert.equal(stepAnnouncement(steps("done"), steps("done", "active")), "Step 2: in progress.");
  });
});
