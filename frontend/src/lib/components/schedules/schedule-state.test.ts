import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./schedule-state.ts";
const { pauseNote, runLine, runReasonWord, scheduleAttention, sortWakes, wakeGroup, wakeVerdict } = (await import(modulePath)) as typeof import("./schedule-state");
const { verdictText } = (await import("#lib/verdict/verdict.ts" as string)) as typeof import("../../verdict/verdict");

const base = { enabled: true, persistent: true };
const run = (over: object) => ({ status: "completed", task_result_status: null, recovery_count: 0, last_error: null, delivery_reason: null, next_attempt_at: "2026-10-08T12:05:00Z", ...over });

describe("a wake-up in the list", () => {
  it("needs the operator after too many crashes, or when its configuration blocks it every time", () => {
    assert.equal(scheduleAttention({ ...base, enabled: false, pause_reason: "recovery_limit_reached" })?.kind, "enable_again");
    assert.equal(scheduleAttention({ ...base, last_run: { status: "blocked", reason: "schedule_host_not_persistent", at: "x" } })?.kind, "host");
    assert.equal(scheduleAttention({ ...base, last_run: { status: "blocked", reason: "native_session_missing", at: "x" } })?.kind, "edit");
    assert.equal(scheduleAttention({ ...base, last_run: { status: "blocked", reason: "schedule_transcript_missing", at: "x" } })?.kind, "edit");
  });
  it("stays quiet for what resolves itself", () => {
    assert.equal(scheduleAttention({ ...base, last_run: { status: "capacity_wait", reason: "quota", at: "x" } }), null);
    assert.equal(scheduleAttention({ ...base, enabled: false, pause_reason: "agent_gone" }), null);
    assert.equal(scheduleAttention({ ...base, last_run: { status: "blocked", reason: "supervisor_budget", at: "x" } }), null);
  });
  it("says why it is paused", () => {
    assert.equal(pauseNote("agent_gone", true), "Its agent is back");
    assert.equal(pauseNote("agent_gone", false), "Its agent has been gone for a day");
    assert.equal(pauseNote("quota_stop_dismissed", false), "Paused with the dismissed quota stop");
  });
  it("belongs to one group", () => {
    assert.equal(wakeGroup({ ...base, kind: "cron", next_due_at: "2026-10-08" }), "on");
    assert.equal(wakeGroup({ ...base, enabled: false }), "paused");
    assert.equal(wakeGroup({ ...base, enabled: false, pause_reason: "agent_gone" }), "gone");
    assert.equal(wakeGroup({ ...base, enabled: false, pause_reason: "agent_gone" }, true), "paused");
    const once = { ...base, kind: "once", next_due_at: null };
    assert.equal(wakeGroup({ ...once, last_run: { status: "completed", reason: null, at: "x" } }), "done");
    // Still at work, or waiting for its agent: it is not done.
    assert.equal(wakeGroup({ ...once, last_run: { status: "accepted", reason: null, at: "x" } }), "on");
    assert.equal(wakeGroup({ ...once, last_run: { status: "queued", reason: null, at: "x" } }), "on");
  });
  it("comes in the order of what needs the operator, then of what wakes next", () => {
    const rows = [
      { ...base, id: "late", next_due_at: "2026-10-09T00:00:00Z" }, { ...base, id: "off", enabled: false }, { ...base, id: "soon", next_due_at: "2026-10-08T00:00:00Z" },
      { ...base, id: "none", next_due_at: null }, { ...base, id: "stuck", enabled: false, pause_reason: "recovery_limit_reached" }, { ...base, id: "gone", enabled: false, pause_reason: "agent_gone" },
    ];
    assert.deepEqual(sortWakes(rows).map((row) => row.id), ["stuck", "soon", "late", "none", "off", "gone"]);
    assert.deepEqual(sortWakes(rows, (row) => row.id === "gone").map((row) => row.id), ["stuck", "soon", "late", "none", "off", "gone"]);
  });
  it("adds up to one line, which counts what is stuck on other pages too", () => {
    const line = (...input: Parameters<typeof wakeVerdict>) => { const verdict = wakeVerdict(...input); return verdict && verdictText(verdict); };
    assert.equal(line(["needs", "on", "on", "paused"], 1), "1 wake-up needs you");
    assert.equal(line(["on"], 3), "3 wake-ups need you");
    assert.equal(line(["on", "gone"], 0), null);
    assert.equal(line([], 0), null);
  });
});

describe("a past run", () => {
  const words = (over: object) => { const line = runLine(run(over)); return [line.words, ...line.notes].join(" · "); };
  it("never calls finished work a success the agent did not report", () => {
    assert.equal(words({ task_result_status: "succeeded" }), "Succeeded");
    assert.equal(words({}), "Finished · no result reported");
    assert.equal(words({ task_result_status: "unknown" }), "Finished · no result reported");
    assert.equal(words({ task_result_status: "failed" }), "Agent reports a failure");
    assert.equal(words({ status: "accepted" }), "Running");
  });
  it("says what it waits for and how often it was started again", () => {
    const line = runLine(run({ status: "capacity_wait", recovery_count: 1, last_error: "schedule_capacity" }));
    assert.deepEqual([line.words, line.notes, line.next], ["Waits for the provider", ["restarted once"], "2026-10-08T12:05:00Z"]);
    assert.equal(words({ status: "recovering", recovery_count: 3 }), "Starts again · restarted 3 times");
  });
  it("names the reason of a failure once, and keeps a code nobody has words for", () => {
    assert.equal(words({ status: "blocked", last_error: "schedule_host_not_persistent" }), "Did not start · host keeps no agent running");
    assert.equal(words({ status: "dead", last_error: "recovery_limit", delivery_reason: "recovery_limit_reached" }), "Failed · too many crashes");
    assert.equal(runReasonWord("some_new_code"), "some_new_code");
    assert.equal(runReasonWord(null), null);
    assert.equal(words({ status: "dead", last_error: "dead" }), "Failed");
  });
});
