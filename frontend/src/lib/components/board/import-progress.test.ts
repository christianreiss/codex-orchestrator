import assert from "node:assert/strict";
import { describe, it } from "node:test";

const progressModule: string = "./import-progress.ts";
const { reduceImport, runSteps } = (await import(progressModule)) as typeof import("./import-progress");

const project = (slug: string, id = 1) => ({ id, slug });

describe("board import as live steps (board.import.progress)", () => {
  it("adds a step per project as the server reports it, active then done, failed or skipped", () => {
    let run = reduceImport(null, { run_id: "r1", trigger: "boot", dry_run: false, step: "started", total: 3 });
    run = reduceImport(run, { run_id: "r1", step: "project", index: 1, project: project("alpha") });
    assert.deepEqual(runSteps(run)[0], { id: "alpha", label: "Import alpha", state: "active", detail: "Project 1 of 3" });
    run = reduceImport(run, { run_id: "r1", step: "imported", index: 1, project: project("alpha"), counts: { cards_created: 4, cards_unchanged: 2, conflicts: 0 } });
    run = reduceImport(run, { run_id: "r1", step: "project", index: 2, project: project("beta", 2) });
    run = reduceImport(run, { run_id: "r1", step: "conflicts", index: 2, project: project("beta", 2), counts: { cards_updated: 1, conflicts: 2 } });
    run = reduceImport(run, { run_id: "r1", step: "project", index: 3, project: project("gamma", 3) });
    run = reduceImport(run, { run_id: "r1", step: "done", summary: { imported: 1, conflicts: 1, failed: 0 } });
    assert.deepEqual(runSteps(run).map((step) => [step.id, step.state, step.detail]), [
      ["alpha", "done", "created 4 cards, 2 unchanged"],
      ["beta", "done", "updated 1; 2 conflicts to check"],
      ["gamma", "skipped", "Not reached"],
    ]);
    assert.equal(run.finished, true);
  });

  it("says a preview in conditional words and a failure in the server's words", () => {
    let run = reduceImport(null, { dry_run: true, step: "started", total: 1 });
    run = reduceImport(run, { step: "imported", project: project("alpha"), counts: { cards_created: 1 } });
    assert.deepEqual(runSteps(run)[0], { id: "alpha", label: "Preview alpha", state: "done", detail: "would create 1 card" });
    const failed = reduceImport(reduceImport(null, { step: "started", total: 1 }), { step: "failed", project: project("beta"), error: { code: "precondition_failed", message: "Lane keys clash." } });
    assert.deepEqual([runSteps(failed)[0]!.state, runSteps(failed)[0]!.detail], ["failed", "Lane keys clash."]);
  });

  it("joins the server's run to the one the console began, and starts afresh for a new run", () => {
    let run = reduceImport(null, { step: "started", dry_run: false, total: 1 });
    run = reduceImport(run, { step: "project", project: project("alpha") });
    run = reduceImport(run, { run_id: "server-1", step: "started", total: 1 });
    run = reduceImport(run, { run_id: "server-1", step: "project", index: 1, project: project("alpha") });
    assert.equal(run.run_id, "server-1");
    assert.equal(runSteps(run).length, 1);
    const next = reduceImport(run, { run_id: "server-2", step: "started", total: 1 });
    assert.deepEqual(runSteps(next), []);
  });
});
