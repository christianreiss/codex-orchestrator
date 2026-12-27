import { describe, it } from "node:test";
import assert from "node:assert/strict";
const modulePath: string = "./helpers.ts";
const {newWorkflowDocument, validateDraft, moveTask, safeWorkflowUrl, dropBlankLines, mapServerIssues, canceledBeforeExecution, afterWords, slugFrom, recheckAt, formatDuration, controlErrorText, isHash, WORKFLOW_SLUG, WORKFLOW_LIMITS} = await import(modulePath) as typeof import("./helpers");
const valid = () => { const d = newWorkflowDocument(); d.title = "Verify"; d.goal.statement = "Produce a verified artifact"; d.goal.success_criteria[0].text = "Hash matches"; d.tasks[0].title = "Build"; d.tasks[0].instructions = "Build and hash"; d.tasks[0].acceptance_criteria = ["Hash recorded"]; return d; };
describe("workflow editing", () => {
  it("accepts no knowledge and one task, while requiring one verifiable goal", () => { assert.deepEqual(validateDraft(valid()), {}); const d=valid(); d.goal.success_criteria=[]; assert.ok(validateDraft(d).criteria); d.tasks=[]; assert.ok(validateDraft(d).tasks); });
  it("detects unknown dependencies and cycles without changing draft", () => { const d=valid(); d.tasks[0].depends_on=["missing"]; assert.match(validateDraft(d).tasks,/existing/); d.tasks.push({...d.tasks[0],id:"task-2",depends_on:["task-1"]}); d.tasks[0].depends_on=["task-2"]; const before=JSON.stringify(d); assert.match(validateDraft(d).tasks,/cycle/); assert.equal(JSON.stringify(d),before); });
  it("moves tasks through buttons while preserving dependency identities", () => { const d=valid(); d.tasks.push({...d.tasks[0],id:"task-2",depends_on:["task-1"]}); const moved=moveTask(d,1,-1); assert.equal(moved.tasks[0].id,"task-2"); assert.deepEqual(moved.tasks[0].depends_on,["task-1"]); assert.equal(d.tasks[0].id,"task-1"); });
  it("allows safe report links and rejects executable, relative and token-like schemes", () => { for (const uri of ["javascript:alert(1)","data:text/html,x","file:///tmp/a","//evil.example/path","/login","shared://notes"]) assert.equal(safeWorkflowUrl(uri),null,uri); assert.equal(safeWorkflowUrl("/admin/workflows/runs/a"),"/admin/workflows/runs/a"); assert.equal(safeWorkflowUrl("https://example.test/proof"),"https://example.test/proof"); });
  it("mirrors the server limits before publishing", () => {
    const d = valid(); d.title = "x".repeat(256); d.tasks[0].title = "t".repeat(256); d.tasks[0].instructions = "i".repeat(WORKFLOW_LIMITS.textBytes + 1);
    const errors = validateDraft(d); assert.ok(errors.title); assert.match(errors[`task-${d.tasks[0].id}`], /255 characters/); assert.match(errors[`task-${d.tasks[0].id}`], /64 KiB/);
    const many = valid(); many.inputs = Array.from({ length: 65 }, (_, i) => ({ key: `k${i}`, label: "Q", type: "string" as const, required: false })); assert.ok(validateDraft(many).inputs);
    const url = valid(); url.knowledge = [{ id: "k1", title: "Doc", reference: { uri: "https://" } }]; assert.ok(validateDraft(url)["source-uri-0"]);
    url.knowledge[0].reference!.uri = "https://example.test/doc"; assert.equal(validateDraft(url)["source-uri-0"], undefined);
  });
  it("drops blank lines instead of calling them a missing criterion", () => {
    const d = valid(); d.tasks[0].acceptance_criteria = ["Hash recorded", "", "  "];
    assert.ok(validateDraft(d)[`task-${d.tasks[0].id}`]); dropBlankLines(d); assert.deepEqual(d.tasks[0].acceptance_criteria, ["Hash recorded"]); assert.deepEqual(validateDraft(d), {});
    d.inputs = [{ key: "env", label: "Env", type: "enum", required: true, options: ["a", ""] }]; dropBlankLines(d); assert.deepEqual(d.inputs[0].options, ["a"]);
  });
  it("uses the server's slug rule, so a slug an agent created is valid", () => { for (const bad of ["-fix", "Up", "a".repeat(65), ""]) assert.equal(WORKFLOW_SLUG.test(bad), false, bad); for (const ok of ["deploy-v2", "deploy--v2", "fix-", "a".repeat(64)]) assert.ok(WORKFLOW_SLUG.test(ok), ok); });
  it("maps the server's dotted validation paths onto editor fields", () => {
    const d = valid(); d.tasks.push({ ...d.tasks[0], id: "second" }); d.inputs = [{ key: "a", label: "A", type: "string", required: false }];
    const mapped = mapServerIssues("document.tasks.1.title: Too big: expected string to have <=255 characters; document.inputs.0.label: Too big; document.goal.success_criteria.0.text: Must not be blank; slug: Invalid string; something else entirely", d);
    assert.match(mapped["task-second"], /^Task 2 title: Too big/); assert.match(mapped["input-label-0"], /^Input 1 label/); assert.match(mapped.criteria, /Must not be blank/); assert.match(mapped.slug, /^Slug: /);
    assert.deepEqual(Object.keys(mapped).sort(), ["criteria", "input-label-0", "slug", "task-second"]);
  });
  it("tells a run canceled before execution from one that was stopped (D-21)", () => {
    assert.equal(canceledBeforeExecution({ status: "completed", outcome: "canceled", started_at: null }), true);
    assert.equal(canceledBeforeExecution({ status: "completed", outcome: "canceled", started_at: "2026-12-01T10:00:00Z" }), false);
    assert.equal(canceledBeforeExecution({ status: "evaluating", outcome: "canceled", started_at: null }), false);
  });
  it("names what a task waits for by number and stays silent for a plain sequence", () => {
    const tasks = [{ id: "a", depends_on: [] }, { id: "b", depends_on: ["a"] }, { id: "c", depends_on: ["a"] }, { id: "d", depends_on: ["c", "b"] }, { id: "e", depends_on: [] }, { id: "f", depends_on: ["e", "a", "b"] }];
    assert.deepEqual(tasks.map((_, i) => afterWords(tasks, i)), ["", "", "after 1", "after 2 and 3", "can start right away", "after 1, 2 and 5"]);
  });
  it("derives a slug the server accepts from any title", () => {
    assert.equal(slugFrom("  Prüfe & signiere: Release v2.4 "), "prufe-signiere-release-v2-4"); assert.equal(slugFrom("…"), "");
    const long = slugFrom("a very long title ".repeat(10)); assert.ok(long.length <= 64 && WORKFLOW_SLUG.test(long) && !long.endsWith("-"));
  });
  it("knows a commit or another digest from a word and a number", () => {
    for (const hash of ["8c7d0cc", "0123456789abcdef0123456789abcdef01234567", "a1".repeat(32)]) assert.ok(isHash(hash), hash);
    for (const other of ["1234567", "defaced", "8c7d0c", "8C7D0CC", "a1".repeat(33), "release-42", "8c7d0cc is live", "", 1234567, null]) assert.equal(isHash(other), false, String(other));
  });
  it("formats an execution time in hours and minutes", () => { assert.equal(formatDuration(45), "45 sec"); assert.equal(formatDuration(125), "2 min 5 sec"); assert.equal(formatDuration(7500), "2 h 5 min"); });
  it("advises a reload only for a version conflict", () => {
    assert.match(controlErrorText("workflow_run_version_conflict", "x"), /Reload/); assert.match(controlErrorText("agent_messaging_binding_stale", "x"), /not connected/);
    assert.match(controlErrorText("workflow_wrapper_outdated", "x"), /cxx update/); assert.equal(controlErrorText("other", "raw"), "raw"); assert.match(controlErrorText("workflow_wrapper_outdated", "Update this agent"), /^Update this agent\. That agent/);
  });
});
describe("coordinator recheck (D-20)", () => {
  it("looks once at the earliest future instant, never without one", () => {
    const now = Date.parse("2026-10-20T10:00:00Z");
    assert.equal(recheckAt([null, undefined, "2026-10-20T09:59:00Z"], () => {}, now), undefined);
    assert.equal(recheckAt(undefined, () => {}, now), undefined);
    const realSet = globalThis.setTimeout;
    let calls = 0, delay = -1;
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms: number) => { delay = ms; fn(); return 0; }) as unknown;
    try {
      assert.equal(typeof recheckAt(["2026-10-20T10:05:00Z", "2026-10-20T10:02:00Z", null], () => { calls++; }, now), "function");
      assert.equal(delay, 121_000);
      assert.equal(calls, 1);
    } finally {
      globalThis.setTimeout = realSet;
    }
  });
});
