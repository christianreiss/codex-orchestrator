import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./plans-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const modelModule: string = "./plan-model.ts";
const { plansVerdict } = (await import(verdictModule)) as typeof import("./plans-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");
const { checkCounts, checksWords, decisionBatches, decisionSections, groupPlans, ledgerWords, liveStep, logWords, outcomeSource, outcomeWords, plansTotal, planState, reviewWords, startView, stepWord, TABS_ABOVE, takeoverDueAt } = (await import(modelModule)) as typeof import("./plan-model");
import type { PlanRow, PlanStep } from "../../api/plans";

const row = (changes: Partial<PlanRow> = {}): PlanRow => ({
  id: "p1", slug: "audit", title: "Audit", state: "active", outcome: null, standing: "working", revision: 3, project: null, current_step: "P7-SEC", steps: { accepted: 3, terminal: 3, total: 8 },
  operator_decisions: 0, coordinator: null, coordinator_connected: true, needs_operator: false, coordinator_lost: false,
  created_at: "2026-12-15T08:00:00.000Z", updated_at: "2026-12-15T09:00:00.000Z", completed_at: null, archived_at: null, ...changes,
});
const step = (changes: Partial<PlanStep> = {}): PlanStep => ({
  id: "s1", step_key: "P1", position: 1, kind: null, title: "T", goal: "G", depends_on: [], status: "pending", blocked_reason: null, revision: 1, assignee: null, branch: null, worktree: null, links: {},
  result: null, acceptance: null, drop_reason: null, checks_summary: null, handoffs: [], updated_at: "2026-12-15T09:00:00.000Z", ready: false, waiting_on: { steps: [], decisions: [] }, ...changes,
});

describe("plans list verdict", () => {
  it("counts the plans that need you, and nothing else", () => {
    assert.equal(verdictText(plansVerdict({ status: "ok", waiting: 2 })!), "2 plans need you");
    assert.equal(verdictText(plansVerdict({ status: "ok", waiting: 1 })!), "1 plan needs you");
    assert.equal(plansVerdict({ status: "ok", waiting: 2 })!.lead.tone, "warning");
  });
  it("is calm only after a read with nothing waiting", () => {
    const calm = plansVerdict({ status: "ok", waiting: 0 })!;
    assert.equal(verdictText(calm), "Nothing needs you");
    assert.deepEqual([calm.lead.tone, calm.lead.calm], ["ok", true]);
  });
  it("never reads an unread list as calm", () => {
    assert.equal(verdictText(plansVerdict({ status: "error" })!), "Could not check plans");
    assert.equal(verdictText(plansVerdict({ status: "pending" })!), "Checking what needs you…");
    assert.equal(plansVerdict({ status: "denied" }), null);
  });
});

describe("one plan in a phrase", () => {
  it("is calm where the plan is, and live only while its coordinator is there", () => {
    assert.deepEqual(planState(row()), { dot: "progress", text: "In progress, step P7-SEC", tone: "plain", group: "working" });
    assert.deepEqual(planState(row({ standing: "open", coordinator_connected: false })), { dot: null, text: "No agent, step P7-SEC", tone: "plain", group: "open" });
    assert.deepEqual(planState(row({ standing: "resting", coordinator_connected: false })), { dot: null, text: "No agent, step P7-SEC", tone: "plain", group: "resting" });
    assert.deepEqual([planState(row({ state: "paused", standing: "open" })).text, planState(row({ state: "paused", standing: "open" })).dot], ["Paused", null]);
    assert.equal(planState(row({ current_step: null })).text, "In progress");
    assert.deepEqual((["succeeded", "partial", "failed", "canceled"] as const).map((outcome) => planState(row({ state: "completed", standing: "finished", outcome })).text), ["Succeeded", "Partly done", "Failed", "Canceled"]);
    assert.equal(planState(row({ state: "completed", outcome: "succeeded" })).group, "finished");
  });
  it("says what waits for you, as a warning", () => {
    assert.deepEqual(planState(row({ operator_decisions: 2 })), { dot: "attention", text: "2 decisions", tone: "attention", group: "waiting" });
    assert.equal(planState(row({ operator_decisions: 1 })).text, "1 decision");
  });
  it("names a coordinator that is not connected, after the decisions when both wait", () => {
    assert.deepEqual(planState(row({ coordinator_lost: true })), { dot: "attention", text: "Coordinator not connected", tone: "attention", group: "waiting" });
    assert.equal(planState(row({ operator_decisions: 2, coordinator_lost: true })).text, "2 decisions, coordinator not connected");
  });
  it("groups what waits for you first and history last, each in the server's order", () => {
    const rows = [row({ id: "done", state: "completed", standing: "finished", outcome: "failed" }), row({ id: "old", standing: "resting" }), row({ id: "b", state: "paused", standing: "open" }), row({ id: "a" }), row({ id: "ask", operator_decisions: 1 }), row({ id: "a2" })];
    assert.deepEqual(groupPlans(rows).map(({ plan, state }) => [plan.id, state.group]), [["ask", "waiting"], ["a", "working"], ["a2", "working"], ["b", "open"], ["old", "resting"], ["done", "finished"]]);
  });
});

describe("the tabs", () => {
  const views = (progress: number, open: number, finished: number) => ({ progress: { total: progress, needs_operator: 0 }, open: { total: open, needs_operator: 0 }, finished: { total: finished, needs_operator: 0 } });
  it("count every plan, and stand from the eleventh on", () => {
    assert.equal(plansTotal(views(4, 17, 28)), 49);
    assert.equal(plansTotal(undefined), 0);
    assert.equal(TABS_ABOVE, 10);
  });
  it("open at the work under way, else at what is open, else at the history", () => {
    assert.deepEqual([startView(views(1, 9, 9)), startView(views(0, 1, 9)), startView(views(0, 0, 11)), startView(views(0, 0, 0))], ["progress", "open", "finished", "open"]);
  });
});

describe("C1: only the operator's two duties count", () => {
  it("takes nothing but the server's two flags as a warning", () => {
    for (const changes of [{ coordinator_connected: false }, { standing: "resting" }, { needs_operator: true }, { state: "closing" }, { state: "completed", outcome: "failed" }, { state: "completed", operator_decisions: 1, coordinator_lost: true }] as Partial<PlanRow>[]) {
      const state = planState(row(changes));
      assert.deepEqual([state.tone, state.dot === "attention"], ["plain", false], JSON.stringify(changes));
    }
  });
  it("words a failed check as a plain count without a warning word", () => {
    assert.equal(checksWords({ total: 6, fail: 3, error: 1 }), "6 checks · 4 fails");
    assert.equal(checksWords({ total: 1, fail: 1 }), "1 check · 1 fail");
    assert.equal(checksWords({ total: 4, pass: 4 }), "4 checks");
    assert.equal(checksWords(null), "No checks");
    assert.equal(checkCounts({ passed: 412, failed: 1, total: 413, duration_s: 96 }), "412 of 413 passed, 96 s");
    assert.equal(checkCounts({ passed: 3, failed: 2 }), "3 passed, 2 failed");
  });
  it("a step is never drawn as failed", () => {
    for (const status of ["pending", "in_progress", "blocked", "review", "accepted", "reopened", "dropped", "declined"] as const) {
      assert.notEqual(liveStep(step({ status, checks_summary: { total: 3, fail: 3 } })).state, "failed", status);
    }
    assert.equal(liveStep(step({ status: "accepted" })).state, "done");
    assert.equal(liveStep(step({ status: "reopened" })).state, "active");
    assert.equal(liveStep(step({ status: "declined" })).state, "skipped");
  });
  it("an expired log reference is plain words", () => {
    assert.deepEqual(logWords({ kind: "transfer", ref: "t1", expires_at: "2026-12-01T00:00:00.000Z" }, Date.parse("2026-12-15T00:00:00.000Z")), { text: "Log expired", expired: true });
    assert.equal(logWords({ kind: "transfer", ref: "t1", expires_at: "2027-01-01T00:00:00.000Z" }, Date.parse("2026-12-15T00:00:00.000Z"))?.expired, false);
  });
});

describe("words of a step, a review and a resource", () => {
  it("adds a word only where the mark says too little", () => {
    assert.deepEqual((["accepted", "pending", "in_progress", "review", "reopened", "blocked", "declined"] as const).map((status) => stepWord(step({ status }))), [null, null, "In progress", "In review", "Reopened", "Blocked", "Declined"]);
    assert.equal(stepWord(step({ ready: true })), "Ready");
  });
  it("lets nothing move or wait in a closed plan", () => {
    const closed = (["accepted", "pending", "in_progress", "review", "blocked", "declined"] as const).map((status) => [stepWord(step({ status, ready: true }), true), liveStep(step({ status }), true).state]);
    assert.deepEqual(closed, [[null, "done"], ["Not started", "skipped"], ["Not finished", "skipped"], ["Not finished", "skipped"], ["Not finished", "skipped"], ["Declined", "skipped"]]);
  });
  it("says how independent a reviewer was", () => {
    assert.equal(reviewWords({ verdict: "accepted", independence: "human" }), "Accepted by a person");
    assert.equal(reviewWords({ verdict: "rejected", independence: "declared" }), "Rejected by a subagent of the coordinator");
  });
  it("says who checked that something is gone", () => {
    assert.equal(ledgerWords({ state: "verified", keep: null, verification: { method: "agent", evidence: "", by: null, at: "" } }), "Verified by an agent");
    assert.equal(ledgerWords({ state: "kept", keep: { reason_class: "pending_merge", text: "" }, verification: null }), "Kept, pending merge");
    assert.equal(ledgerWords({ state: "active", keep: null, verification: null }), "In use");
  });
});

describe("coordinator takeover timing", () => {
  const coordinator = { connected: false, detached_at: "2026-12-15T09:00:00.000Z", takeover_open: false, session_ended: false };
  it("schedules one re-read five minutes after the detach, and none otherwise", () => {
    assert.equal(takeoverDueAt({ state: "active", coordinator }), "2026-12-15T09:05:00.000Z");
    assert.equal(takeoverDueAt({ state: "active", coordinator: { ...coordinator, takeover_open: true } }), null);
    assert.equal(takeoverDueAt({ state: "active", coordinator: { ...coordinator, connected: true } }), null);
    assert.equal(takeoverDueAt({ state: "completed", coordinator }), null);
    assert.equal(takeoverDueAt({ state: "active", coordinator: null }), null);
  });
});

describe("decision sections", () => {
  const keys = (sections: ReturnType<typeof decisionSections>) => Object.fromEntries(Object.entries(sections).map(([key, value]) => [key, (value as { decision_key: string }[]).map((entry) => entry.decision_key)]));
  const decision = (key: string, state: string, batch?: string, group?: string) => ({ decision_key: key, state, batch_key: batch ?? null, board_batch_key: batch ? `p1:${batch}` : null, batch_group: group ?? null }) as never;
  it("separates what is asked from what an agent decided", () => {
    const decisions = [decision("A1", "asked"), decision("A2", "decided"), decision("A3", "answered"), decision("A4", "open"), decision("A5", "withdrawn")];
    assert.deepEqual(keys(decisionSections(decisions)), { asked: ["A1"], open: ["A4"], decided: ["A2"], answered: ["A3"], withdrawn: ["A5"] });
    // A plan that ended while a question was out: nobody waits for the answer, and it stays readable.
    assert.deepEqual(keys(decisionSections(decisions, true)), { asked: [], open: ["A1", "A4"], decided: ["A2"], answered: ["A3"], withdrawn: ["A5"] });
  });
  it("groups a batch under its label with the board's key for it, and leaves the unbatched last", () => {
    const batches = decisionBatches([decision("D1", "asked"), decision("A1", "asked", "audit", "A. Security"), decision("A2", "asked", "audit")]);
    assert.deepEqual(batches.map((batch) => [batch.key, batch.boardKey, batch.label, batch.decisions.length]), [["audit", "p1:audit", "A. Security", 2], ["", null, "", 1]]);
  });
});

describe("what was decided", () => {
  const options = [{ id: "keep", label: "Keep" }, { id: "drop", label: "Drop" }];
  const outcome = { choice_id: "keep", text: "Kept, it is cheap.", by: null, at: "2026-12-15T09:00:00.000Z", source: "agent" as const };
  it("reads the choice and the words that came with it, once", () => {
    assert.equal(outcomeWords({ options, outcome }), "Keep: Kept, it is cheap.");
    assert.equal(outcomeWords({ options, outcome: { ...outcome, text: "Keep" } }), "Keep");
    assert.equal(outcomeWords({ options, outcome: null }), "No outcome recorded");
  });
  it("says where the answer came from", () => {
    assert.equal(outcomeSource(outcome), "decided by an agent");
    assert.equal(outcomeSource({ ...outcome, source: "question", path: "portal", accepted_recommendation: true }), "answered in the portal, as recommended");
  });
});
