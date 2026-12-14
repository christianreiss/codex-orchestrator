import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./schedule-state.ts";
const { scheduleAttention, pauseNote, actionFirst, runStatusWord, runReasonWord } = (await import(modulePath)) as typeof import("./schedule-state");

const base = { enabled: true, persistent: true };

describe("schedule state", () => {
  it("flags a recovery limit and the blocks that repeat until configuration changes", () => {
    assert.equal(scheduleAttention({ ...base, enabled: false, pause_reason: "recovery_limit_reached" })?.kind, "enable_again");
    assert.equal(scheduleAttention({ ...base, last_run: { status: "blocked", reason: "schedule_host_not_persistent", at: "x" } })?.kind, "host");
    assert.equal(scheduleAttention({ ...base, last_run: { status: "blocked", reason: "native_session_missing", at: "x" } })?.kind, "edit");
  });
  it("stays quiet for what resolves itself", () => {
    assert.equal(scheduleAttention({ ...base, last_run: { status: "capacity_wait", reason: "quota", at: "x" } }), null);
    assert.equal(scheduleAttention({ ...base, enabled: false, pause_reason: "agent_gone" }), null);
    assert.equal(scheduleAttention({ ...base, last_run: { status: "blocked", reason: "supervisor_budget", at: "x" } }), null);
  });
  it("words pause reasons", () => {
    assert.equal(pauseNote("agent_gone", true), "Agent is back");
    assert.equal(pauseNote("quota_stop_dismissed", false), "Paused when the quota stop was dismissed");
  });
  it("lists rows needing action first, keeping the rest in order", () => {
    const rows = [{ ...base, id: "a" }, { ...base, id: "b", enabled: false, pause_reason: "recovery_limit_reached" }, { ...base, id: "c" }];
    assert.deepEqual(actionFirst(rows).map((row) => row.id), ["b", "a", "c"]);
  });
  it("maps run statuses and reasons to words", () => {
    assert.equal(runStatusWord("capacity_wait"), "Waiting for capacity");
    assert.equal(runReasonWord("schedule_transcript_missing"), "transcript gone");
    assert.equal(runReasonWord(null), null);
  });
});
