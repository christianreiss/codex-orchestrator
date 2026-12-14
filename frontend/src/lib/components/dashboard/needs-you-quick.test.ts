import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { AgentSessionRow } from "../../api/agentSessions";

// Console modules import each other without extensions (Vite resolves them); node needs the `.ts`.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const quickModule: string = "./needs-you-quick.ts";
const fixturesModule: string = "../../agents/test-fixtures.ts";
const { quickAccess, quickAnswer, QUICK_QUESTION_LIMIT } = (await import(quickModule)) as typeof import("./needs-you-quick");
const { NOW, at, agent } = (await import(fixturesModule)) as typeof import("../../agents/test-fixtures");

const request = (extra: Record<string, unknown> = {}) => ({ id: 7, host_id: 3, fqdn: "edge.example.net", request_ip: "203.0.113.9", requested_at: at(NOW - 30_000), updated_at: at(NOW), status: "pending", live: true, expires_at: at(NOW + 60_000), ...extra });
const asking = (question = "Merge now?", extra: Partial<AgentSessionRow> = {}): AgentSessionRow => agent("a1", {
  needs_operator: { kind: "question", since: at(NOW - 60_000), summary: question, prompt_id: "p1", prompt_version: 2, answer_mode: "both", choices: ["Yes", "No"] },
  pending_prompt: { id: "p1", question, options: [], version: 2, created_at: at(NOW - 60_000), choices: [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }] },
  ...extra,
});

describe("Needs you: access request in place", () => {
  it("offers Allow and Deny for the only actionable request", () => {
    assert.equal(quickAccess([request()], NOW)?.request.fqdn, "edge.example.net");
  });
  it("sends several, expired, answered or abandoned requests to the access panel", () => {
    assert.equal(quickAccess([request(), request({ id: 8 })], NOW), null);
    assert.equal(quickAccess([request({ expires_at: at(NOW - 1) })], NOW), null);
    assert.equal(quickAccess([request({ status: "approved" })], NOW), null);
    assert.equal(quickAccess([request({ live: false })], NOW), null);
    assert.equal(quickAccess([], NOW), null);
  });
  it("answers the one waiting request in place beside one nobody waits on, as the row counts it (OVERVIEW-04)", () => {
    assert.equal(quickAccess([request({ id: 8, live: false }), request()], NOW)?.request.id, 7);
    assert.equal(quickAccess([request(), request({ id: 9, expires_at: at(NOW - 1) })], NOW)?.request.id, 7);
  });
});

describe("Needs you: agent answer in place", () => {
  it("answers the only waiting agent's short question with its choices", () => {
    const quick = quickAnswer([asking(), agent("a2")], true);
    assert.deepEqual(quick && { id: quick.agent.id, question: quick.question, prompt: quick.prompt, choices: quick.choices }, {
      id: "a1", question: "Merge now?", prompt: { id: "p1", version: 2 }, choices: [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }],
    });
  });
  it("opens the conversation instead when the answer does not fit the row", () => {
    assert.equal(quickAnswer([asking()], false), null, "viewer may not answer");
    assert.equal(quickAnswer([asking(), asking("Other?", { id: "a2" })], true), null, "two agents wait");
    assert.equal(quickAnswer([asking("x".repeat(QUICK_QUESTION_LIMIT + 1))], true), null, "long question");
    const text = asking();
    text.needs_operator = { ...text.needs_operator!, answer_mode: "text" };
    assert.equal(quickAnswer([text], true), null, "text answer");
    const stale = asking();
    stale.pending_prompt = { ...stale.pending_prompt!, id: "p0" };
    assert.equal(quickAnswer([stale], true), null, "the open prompt is not the one the need names");
    assert.equal(quickAnswer([asking("Merge now?", { relay_ready: false, presence: "offline" })], true), null, "agent cannot take an answer now");
    assert.equal(quickAnswer([agent("a1", { needs_operator: { kind: "blocker", since: at(NOW), summary: "Stuck" } })], true), null, "a blocker");
  });
});
