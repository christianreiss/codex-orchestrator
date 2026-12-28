import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Action, Part } from "../api/chat";

const actions = "./actions.ts";
const agents = "./agents.ts";
const stream = "./stream.ts";
const { actionLine, latestAction, mergeActions } = (await import(actions)) as typeof import("./actions");
const { agentLine, folded, waitingLine } = (await import(agents)) as typeof import("./agents");
const { emptyRun, reduceRun } = (await import(stream)) as typeof import("./stream");

const card = (state: Action["state"], id = "a"): Action => ({ id, kind: "request_work", title: "t", detail: [], text: "x", confirm: "Send task", state, result: null });

describe("cards", () => {
  it("only move forward, wherever they are read from", () => {
    assert.equal(latestAction(card("pending"), card("done"), card("running")).state, "done");
    assert.equal(latestAction(card("declined"), card("pending")).state, "declined");
    assert.equal(latestAction(card("pending"), card("done", "other")).state, "pending");
    const live: Part[] = [{ type: "text", text: "x" }, { type: "action", action: card("pending") }];
    const merged = mergeActions(live, [{ type: "action", action: card("done") }]);
    assert.deepEqual(merged.map((p) => (p.type === "action" ? p.action.state : p.type)), ["text", "done"]);
  });

  it("arrive and change through the stream as whole parts", () => {
    const set = (id: number, state: Action["state"]) => ({ id, event: "part", data: JSON.stringify({ part: 0, value: { type: "action", action: card(state) } }) });
    const state = [set(1, "pending"), set(2, "done")].reduce(reduceRun, emptyRun());
    assert.equal(state.parts.length, 1);
    assert.equal(state.parts[0].type === "action" && state.parts[0].action.state, "done");
  });

  it("say in one line what became of them", () => {
    assert.equal(actionLine(card("pending")), null);
    assert.equal(actionLine(card("declined")), "You declined. Nothing was sent.");
    assert.equal(actionLine({ kind: "save_knowledge", state: "expired" }), "This expired. Nothing was saved.");
  });
});

describe("agent messages", () => {
  const from = { address: "a", name: "Sabina", engine: "claude" };
  it("say who did what", () => {
    assert.equal(agentLine({ ...from, kind: "reply", status: null }), "Sabina answered");
    assert.equal(agentLine({ ...from, kind: "result", status: "succeeded" }), "Sabina finished the task");
    assert.equal(agentLine({ ...from, kind: "result", status: "blocked" }), "Sabina could not do it");
    assert.equal(agentLine({ ...from, kind: "result", status: "unknown" }), "Sabina ended the task");
    assert.equal(agentLine({ ...from, kind: "progress", status: null }), "Sabina: progress");
    assert.equal(agentLine(null), "An agent wrote to you");
  });

  it("fold only when long, at a line end", () => {
    assert.equal(folded("short"), null);
    const long = `${"a line of words\n".repeat(120)}`;
    const head = folded(long)!;
    assert.ok(head.length <= 1202 && head.endsWith("words …"));
  });

  it("name everybody the chat waits for", () => {
    assert.equal(waitingLine(["Sabina"]), "Waiting for Sabina. The answer appears here by itself.");
    assert.match(waitingLine(["Sabina", "Kai"]), /^Waiting for Sabina and Kai\./);
  });
});
