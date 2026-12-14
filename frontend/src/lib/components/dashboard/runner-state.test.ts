import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { RunnerStatus } from "../../api/runner";

// Console modules import each other without extensions (Vite resolves them); node needs the `.ts`.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const stateModule: string = "./runner-state.ts";
const { runnerToken, runnerCheckedAt, failedRunnerEngines } = (await import(stateModule)) as typeof import("./runner-state");

const runner = (engines: RunnerStatus["engines"]): RunnerStatus => ({ configured: true, ready: true, engines } as RunnerStatus);

describe("credential check state", () => {
  it("never pairs a verdict with no check time: an undated OK is not checked yet", () => {
    assert.equal(runnerToken(runner({ codex: { state: "ok" } }), "codex"), "idle");
    assert.equal(runnerToken(runner({ codex: { state: "ok", last_check: "2026-12-14T10:00:00Z" } }), "codex"), "ok");
    // A success the server dated counts as the evidence even without a separate check time.
    assert.equal(runnerToken(runner({ codex: { state: "ok", last_ok: "2026-12-14T10:00:00Z" } }), "codex"), "ok");
  });

  it("keeps a failure a failure, dated or not", () => {
    assert.equal(runnerToken(runner({ codex: { state: "fail" } }), "codex"), "fail");
    assert.deepEqual(failedRunnerEngines(runner({ codex: { state: "fail" }, claude: { state: "ok" } }), ["codex", "claude"]), ["codex"]);
  });

  it("names the newest evidence for the age line", () => {
    assert.equal(runnerCheckedAt(null), null);
    assert.equal(runnerCheckedAt({ last_run: "r", last_ok: "o" }), "r");
    assert.equal(runnerCheckedAt({ last_check: "c", last_run: "r" }), "c");
  });
});
