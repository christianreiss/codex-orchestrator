import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./plans-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const modelModule: string = "./plan-model.ts";
const { planRead, planVerdict, plansVerdict } = (await import(verdictModule)) as typeof import("./plans-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");
const { checksWords, coordinatorWords, liveStep, logWords, takeoverDueAt, decisionSections, decisionBatches } = (await import(modelModule)) as typeof import("./plan-model");
import type { PlanDetail, PlanRow, PlanStep } from "../../api/plans";

const row = (changes: Partial<PlanRow> = {}): PlanRow => ({
  id: "p1", slug: "audit", title: "Audit", state: "active", outcome: null, revision: 3, project: null, current_step: "P7-SEC", steps: { accepted: 3, terminal: 3, total: 8 },
  operator_decisions: 0, coordinator: null, coordinator_connected: true, needs_operator: false, coordinator_lost: false,
  created_at: "2026-12-15T08:00:00.000Z", updated_at: "2026-12-15T09:00:00.000Z", completed_at: null, archived_at: null, ...changes,
});
const step = (changes: Partial<PlanStep> = {}): PlanStep => ({
  id: "s1", step_key: "P1", position: 1, kind: null, title: "T", goal: "G", depends_on: [], status: "pending", blocked_reason: null, revision: 1, assignee: null, branch: null, worktree: null, links: {},
  result: null, acceptance: null, drop_reason: null, checks_summary: null, handoffs: [], updated_at: "2026-12-15T09:00:00.000Z", ready: false, waiting_on: { steps: [], decisions: [] }, ...changes,
});

describe("plans list verdict", () => {
  it("counts the plans that wait on you, then the active ones", () => {
    assert.equal(verdictText(plansVerdict({ status: "ok", waiting: 2, active: 3 })!), "2 plans waiting on you · 3 active");
    assert.equal(verdictText(plansVerdict({ status: "ok", waiting: 1, active: 1 })!), "1 plan waiting on you · 1 active");
    assert.equal(plansVerdict({ status: "ok", waiting: 2, active: 3 })!.lead.tone, "warning");
  });
  it("is calm only after a read with nothing waiting", () => {
    const calm = plansVerdict({ status: "ok", waiting: 0, active: 3 })!;
    assert.equal(verdictText(calm), "Nothing needs you · 3 active");
    assert.equal(calm.lead.tone, "ok");
    assert.equal(verdictText(plansVerdict({ status: "ok", waiting: 0, active: 0 })!), "Nothing needs you · no plan active");
  });
  it("never reads an unread list as calm", () => {
    assert.equal(verdictText(plansVerdict({ status: "error" })!), "Could not check plans");
    assert.equal(verdictText(plansVerdict({ status: "pending" })!), "Checking what needs you…");
    assert.equal(plansVerdict({ status: "denied" }), null);
    assert.equal(verdictText(plansVerdict({ status: "off" })!), "Plans are off");
  });
});

describe("plan verdict", () => {
  it("is calm where the plan is", () => {
    const calm = planVerdict({ status: "ok", plan: row() })!;
    assert.equal(verdictText(calm), "Active · step P7-SEC · 3 of 8 steps accepted");
    assert.equal(calm.lead.tone, "ok");
    assert.equal(verdictText(planVerdict({ status: "ok", plan: row({ state: "completed", outcome: "succeeded", current_step: null }) })!), "Completed · succeeded · 3 of 8 steps accepted");
    assert.equal(verdictText(planVerdict({ status: "ok", plan: row({ state: "paused", current_step: null, steps: { accepted: 0, terminal: 0, total: 0 } }) })!), "Paused");
  });
  it("says what waits on you, as a warning", () => {
    const needs = planVerdict({ status: "ok", plan: row({ operator_decisions: 2, needs_operator: true }) })!;
    assert.equal(needs.lead.text, "Waiting on you: 2 decisions");
    assert.equal(needs.lead.tone, "warning");
    assert.equal(planVerdict({ status: "ok", plan: row({ operator_decisions: 1 }) })!.lead.text, "Waiting on you: 1 decision");
  });
  it("names a coordinator that is not connected", () => {
    const lost = planVerdict({ status: "ok", plan: row({ coordinator_lost: true, needs_operator: true }) })!;
    assert.equal(lost.lead.text, "Coordinator not connected");
    assert.equal(lost.lead.tone, "warning");
    // Both at once: decisions lead, the coordinator follows as the second warning.
    const both = planVerdict({ status: "ok", plan: row({ operator_decisions: 2, coordinator_lost: true }) })!;
    assert.equal(both.lead.text, "Waiting on you: 2 decisions");
    assert.deepEqual(both.parts.filter((part) => part.tone === "warning").map((part) => part.text), ["Coordinator not connected"]);
  });
  it("names a failed read instead of reading calm", () => {
    assert.equal(verdictText(planVerdict({ status: "error" })!), "Could not check this plan");
    assert.equal(verdictText(planVerdict({ status: "pending" })!), "Checking what needs you…");
  });
});

describe("C1: only the operator's two duties count", () => {
  const noisy = {
    list: row(),
    complaints: [{ complaint_key: "AC-01", state: "open" }, { complaint_key: "AC-02", state: "open" }],
    ledger: [{ state: "active", kind: "worktree" }, { state: "removed", kind: "dir" }],
    steps: [step({ status: "review", checks_summary: { total: 6, fail: 3, error: 1 } }), step({ step_key: "P2", status: "blocked" })],
    decisions: [{ state: "decided" }, { state: "open" }],
    blockers: { steps: [{}], complaints: [{}], decisions: [{}], criteria: [{}], ledger: [{}] },
  } as unknown as PlanDetail;
  const quiet = { ...noisy, complaints: [], ledger: [], decisions: [], blockers: null, steps: [] } as unknown as PlanDetail;

  it("open complaints, an uncleared ledger and failed checks change nothing in the sentence", () => {
    const verdict = planVerdict(planRead(noisy))!;
    assert.deepEqual(verdict, planVerdict(planRead(quiet)));
    assert.equal(verdict.lead.tone, "ok");
    assert.ok(verdict.parts.every((part) => part.tone === "muted"));
    // No count anywhere but the step progress.
    assert.ok(!/complaint|ledger|check|fail|decided/i.test(verdictText(verdict)));
  });
  it("words a failed check as a plain count without a warning word", () => {
    assert.equal(checksWords({ total: 6, fail: 3, error: 1 }), "6 checks · 4 fails");
    assert.equal(checksWords({ total: 1, fail: 1 }), "1 check · 1 fail");
    assert.equal(checksWords({ total: 4, pass: 4 }), "4 checks");
    assert.equal(checksWords(null), "No checks");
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
  it("only the server's lost-coordinator flag words a row", () => {
    assert.equal(coordinatorWords(row({ coordinator_lost: true })), "Coordinator not connected");
    assert.equal(coordinatorWords(row({ coordinator_connected: false })), null);
    assert.equal(coordinatorWords(row({ coordinator_lost: true, state: "completed" })), null);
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
  const decision = (key: string, state: string, batch?: string, group?: string) => ({ decision_key: key, state, batch_key: batch ?? null, batch_group: group ?? null }) as never;
  it("separates what is asked from what an agent decided", () => {
    const sections = decisionSections([decision("A1", "asked"), decision("A2", "decided"), decision("A3", "answered"), decision("A4", "open"), decision("A5", "withdrawn")]);
    assert.deepEqual(Object.fromEntries(Object.entries(sections).map(([key, value]) => [key, (value as { decision_key: string }[]).map((entry) => entry.decision_key)])), { asked: ["A1"], open: ["A4"], decided: ["A2"], answered: ["A3"], withdrawn: ["A5"] });
  });
  it("groups a batch under its label and leaves the unbatched last", () => {
    const batches = decisionBatches([decision("D1", "asked"), decision("A1", "asked", "audit", "A. Security"), decision("A2", "asked", "audit")]);
    assert.deepEqual(batches.map((batch) => [batch.key, batch.label, batch.decisions.length]), [["audit", "A. Security", 2], ["", "", 1]]);
  });
});
