import { describe, it } from "node:test";
import assert from "node:assert/strict";
const modulePath: string = "./run-state.ts";
const { runState, groupRuns, latestRuns, outcomeWord } = (await import(modulePath)) as typeof import("./run-state");

const base = { status: "running", outcome: null, coordinator: { address_id: "a", generation: 1 } } as const;
const phase = (value: string) => ({ phase: value }) as never;

describe("run state", () => {
  it("asks for the operator only where a run cannot go on alone", () => {
    assert.deepEqual([runState({ ...base, attention: "coordinator_not_connected" }).tone, runState({ ...base, attention: "coordinator_not_connected" }).text], ["attention", "Coordinator not connected"]);
    assert.equal(runState({ ...base, status: "pending", preparation: phase("clarifying") }).text, "Questions open");
    assert.equal(runState({ ...base, status: "pending", preparation: phase("awaiting_confirmation") }).text, "Summary to confirm");
    assert.equal(runState({ ...base, status: "pending", coordinator: null, preparation: phase("ready") }).group, "waiting");
    assert.equal(runState({ ...base, status: "blocked" }).group, "waiting");
    for (const quiet of [base, { ...base, status: "paused" }, { ...base, status: "evaluating", outcome: "succeeded" }, { ...base, status: "pending", preparation: phase("ready") }] as const) {
      assert.equal(runState(quiet).tone, "plain", quiet.status);
      assert.equal(runState(quiet).group, "active", quiet.status);
    }
  });
  it("marks only what moves, waits for the operator or failed", () => {
    const dot = (run: Partial<Parameters<typeof runState>[0]>) => runState({ ...base, ...run }).dot;
    assert.deepEqual([dot({}), dot({ attention: "coordinator_not_connected" }), dot({ status: "completed", outcome: "failed" }), dot({ status: "evaluating", outcome: "failed" })], ["working", "attention", "failed", "failed"]);
    for (const [status, outcome] of [["completed", "succeeded"], ["completed", "canceled"], ["evaluating", "succeeded"], ["paused", null]] as const) assert.equal(dot({ status, outcome }), null, `${status} ${outcome}`);
  });
  it("names the outcome of a finished run and marks only a failed one", () => {
    const started_at = "2026-12-01T10:00:00Z";
    assert.deepEqual(["succeeded", "partial", "failed", "canceled", "unknown"].map((outcome) => runState({ status: "completed", outcome, started_at }).text), ["Succeeded", "Partly succeeded", "Failed", "Canceled", "Outcome unknown"]);
    assert.deepEqual(["succeeded", "partial", "failed"].map((outcome) => runState({ status: "completed", outcome }).tone), ["plain", "plain", "failed"]);
    assert.equal(runState({ ...base, status: "evaluating", outcome: "succeeded" }).text, "Awaiting evaluation (succeeded)");
    // D-21: a run canceled before execution never ran, so nothing of it waits for an evaluation.
    assert.equal(runState({ status: "completed", outcome: "canceled", started_at: null, evaluation: { status: "final" } }).text, "Canceled before it started");
    assert.equal(runState({ ...base, status: "evaluating", outcome: "partial", evaluation: { status: "draft" } }).text, "Evaluation drafted (partly succeeded)");
    assert.equal(runState({ ...base, status: "evaluating" }).text, "Awaiting evaluation");
    assert.equal(outcomeWord(null), "No outcome yet");
  });
  it("lists what waits first and keeps the server's order inside a group", () => {
    const runs = [{ ...base, id: 1 }, { ...base, id: 2, status: "completed", outcome: "succeeded" }, { ...base, id: 3, attention: "coordinator_not_connected" }, { ...base, id: 4, status: "paused" }] as never[];
    assert.deepEqual(groupRuns(runs).map(({ run }) => (run as { id: number }).id), [3, 1, 4, 2]);
  });
  it("finds the newest run per workflow whatever the order", () => {
    const latest = latestRuns([{ workflow_id: "a", created_at: "2026-01-01" }, { workflow_id: "a", created_at: "2026-03-01" }, { workflow_id: "b", created_at: "2026-02-01" }]);
    assert.deepEqual([latest.get("a")?.created_at, latest.get("b")?.created_at, latest.has("c")], ["2026-03-01", "2026-02-01", false]);
  });
});
