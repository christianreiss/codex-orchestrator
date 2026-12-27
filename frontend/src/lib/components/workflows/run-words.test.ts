import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./run-words.ts";
const { actorName, eventWords, foldedTasks, isTaskIssue, preparationSteps, runActions, taskStep, taskWord } = (await import(modulePath)) as typeof import("./run-words");

const task = (status: string) => ({ task_id: status, title: `Task ${status}`, status });
const prepared = (changes: Record<string, unknown> = {}) => ({ status: "pending", outcome: null, started_at: null, preparation: { phase: "clarifying", confirmation: null }, coordinator: null, ...changes }) as never;

describe("tasks of a run", () => {
  it("draws only what was observed: a blocked or unclear task is neither done nor failed", () => {
    assert.deepEqual(["succeeded", "running", "failed", "skipped", "blocked", "uncertain", "pending"].map((status) => taskStep(task(status) as never).state), ["done", "active", "failed", "skipped", "pending", "pending", "pending"]);
    assert.equal(taskWord("uncertain")?.text, "Outcome unclear");
    assert.equal(taskWord("running"), null);
    assert.deepEqual(["succeeded", "blocked", "uncertain", "failed", "skipped"].filter((status) => isTaskIssue(task(status) as never)), ["blocked", "uncertain", "failed"]);
  });
  it("folds the finished head of a long list and keeps the last two finished tasks in view", () => {
    const list = (done: number, open: number) => [...Array(done).fill(task("succeeded")), ...Array(open).fill(task("pending"))] as never;
    assert.equal(foldedTasks(list(9, 1)), 0);
    assert.equal(foldedTasks(list(12, 3)), 10);
    assert.equal(foldedTasks(list(12, 0)), 12);
    assert.equal(foldedTasks(list(3, 20)), 0);
  });
});

describe("preparation", () => {
  const states = (run: never) => preparationSteps(run).map((step) => [step.id, step.state]);
  it("moves from the questions over the summary to the start", () => {
    assert.deepEqual(states(prepared()), [["questions", "active"], ["summary", "pending"], ["work", "pending"], ["report", "pending"]]);
    assert.deepEqual(states(prepared({ preparation: { phase: "awaiting_confirmation", confirmation: null } })), [["questions", "done"], ["summary", "active"], ["work", "pending"], ["report", "pending"]]);
    assert.deepEqual(states(prepared({ preparation: { phase: "confirmed", confirmation: { time: "2026-12-01T10:00:00Z" } } })), [["questions", "done"], ["summary", "done"], ["work", "active"], ["report", "pending"]]);
  });
  it("says what is for a person to do: the questions, the summary, and finding an agent while none coordinates", () => {
    const waiting = (run: never) => preparationSteps(run).filter((step) => step.waiting).map((step) => step.id);
    assert.deepEqual(waiting(prepared()), ["questions", "summary", "work"]);
    assert.deepEqual(waiting(prepared({ coordinator: { address_id: "a1" } })), ["questions", "summary"]);
  });
  it("calls nothing done in a run that was canceled before it started (D-21)", () => {
    const steps = preparationSteps(prepared({ status: "completed", outcome: "canceled" }));
    assert.deepEqual(steps.map((step) => step.state), ["skipped", "skipped", "skipped"]);
    assert.equal(steps.at(-1)!.label, "Not executed");
  });
});

describe("what an operator may change", () => {
  const allowed = (changes: Record<string, unknown>) => Object.entries(runActions(prepared(changes))).filter(([, value]) => value).map(([key]) => key);
  it("offers only what the server accepts in this state", () => {
    assert.deepEqual(allowed({}), ["prepare_cancel"]);
    assert.deepEqual(allowed({ status: "running", preparation: null }), ["pause", "block", "request_cancel"]);
    assert.deepEqual(allowed({ status: "paused" }), ["block", "resume", "request_cancel"]);
    assert.deepEqual(allowed({ status: "blocked" }), ["resume", "request_cancel"]);
    assert.deepEqual(allowed({ status: "completed" }), []);
  });
});

describe("history", () => {
  const titles = (id: string) => ({ t1: "Sign the packages" })[id];
  it("reads an event as a sentence with the task's name and the reason", () => {
    assert.deepEqual(eventWords({ type: "task.acquire", detail: { task_id: "t1" } }, titles), { text: "took “Sign the packages”", note: undefined });
    assert.deepEqual(eventWords({ type: "task.result", detail: { task_id: "t1", status: "failed", reason: "No key" } }, titles), { text: "failed at “Sign the packages”", note: "No key" });
    assert.equal(eventWords({ type: "task.renew", detail: { task_id: "t9" } }, titles).text, "is still on “t9”");
    assert.equal(eventWords({ type: "run.pause", detail: {} }, titles).text, "paused the run");
  });
  it("keeps an event it does not know readable", () => {
    assert.equal(eventWords({ type: "run.new_kind", detail: null }, titles).text, "run new kind");
  });
  it("names who did it, and never invents a name", () => {
    assert.equal(actorName({ kind: "agent", name: "Claudia" }), "Claudia");
    assert.equal(actorName({ kind: "admin" }), "Operator");
    assert.equal(actorName({ kind: "agent" }), "An agent");
    assert.equal(actorName(null), "Somebody");
  });
});
