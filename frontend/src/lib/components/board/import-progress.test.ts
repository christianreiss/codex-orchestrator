import assert from "node:assert/strict";
import { describe, it } from "node:test";

const progressModule: string = "./import-progress.ts";
const { reduceImport, runSteps } = (await import(progressModule)) as typeof import("./import-progress");

describe("board import as live steps", () => {
  it("shows one step per project moving from pending through active to done, failed or skipped", () => {
    let run = reduceImport(null, { run_id: "r1", mode: "import", phase: "started", projects: ["alpha", "beta", "gamma"] });
    assert.deepEqual(runSteps(run).map((step) => [step.label, step.state]), [["Import alpha", "pending"], ["Import beta", "pending"], ["Import gamma", "pending"]]);
    run = reduceImport(run, { run_id: "r1", phase: "project", project: "alpha", index: 1, total: 3 });
    assert.deepEqual(runSteps(run)[0], { id: "alpha", label: "Import alpha", state: "active", detail: "Project 1 of 3" });
    run = reduceImport(run, { run_id: "r1", phase: "imported", project: "alpha", counts: { cards_created: 4, cards_unchanged: 2 } });
    run = reduceImport(run, { run_id: "r1", phase: "conflicts", project: "beta", counts: { cards_updated: 1 }, conflicts: 2 });
    run = reduceImport(run, { run_id: "r1", phase: "done" });
    assert.deepEqual(runSteps(run).map((step) => [step.state, step.detail]), [
      ["done", "created 4 cards, 2 unchanged"],
      ["done", "updated 1; 2 conflicts to check"],
      ["skipped", undefined],
    ]);
    assert.equal(run.finished, true);
  });

  it("says a preview in conditional words and a failure in the server's words", () => {
    let run = reduceImport(null, { mode: "preview", phase: "started", projects: ["alpha"] });
    run = reduceImport(run, { phase: "imported", project: "alpha", counts: { cards_created: 1 } });
    assert.deepEqual(runSteps(run)[0], { id: "alpha", label: "Preview alpha", state: "done", detail: "would create 1 card" });
    const failed = reduceImport(reduceImport(null, { phase: "started", projects: ["beta"] }), { phase: "failed", project: "beta", message: "Lane keys clash." });
    assert.deepEqual([runSteps(failed)[0]!.state, runSteps(failed)[0]!.detail], ["failed", "Lane keys clash."]);
  });

  it("lets the server's events and the console's own answer update the same project, and starts afresh for a new run", () => {
    let run = reduceImport(null, { phase: "started", mode: "import", projects: ["alpha"] });
    run = reduceImport(run, { run_id: "server-1", phase: "project", project: "alpha", index: 1, total: 1 });
    assert.equal(runSteps(run).length, 1);
    assert.equal(runSteps(run)[0]!.state, "active");
    const next = reduceImport(run, { run_id: "server-2", phase: "started", projects: ["beta"] });
    assert.deepEqual(runSteps(next).map((step) => step.id), ["beta"]);
  });
});
