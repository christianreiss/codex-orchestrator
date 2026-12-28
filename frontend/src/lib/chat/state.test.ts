import assert from "node:assert/strict";
import { describe, it } from "node:test";

const drafts = "./drafts.ts";
const branches = "./branch.ts";
const selections = "./selection.ts";
const { draftKey, readDraft, writeDraft } = (await import(drafts)) as typeof import("./drafts");
const { branchOf } = (await import(branches)) as typeof import("./branch");
const { resolveSelection } = (await import(selections)) as typeof import("./selection");

describe("drafts", () => {
  it("belongs to one user and conversation and goes when empty", () => {
    const map = new Map<string, string>();
    const store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
    writeDraft(draftKey(1, "a"), "half", store);
    assert.equal(readDraft(draftKey(1, "a"), store), "half");
    assert.equal(readDraft(draftKey(1, null), store), "");
    assert.equal(readDraft(draftKey(2, "a"), store), "");
    writeDraft(draftKey(1, "a"), "", store);
    assert.equal(map.size, 0);
  });

  it("survives a storage that refuses", () => {
    const refuse = () => { throw new Error("quota"); };
    const store = { getItem: refuse, setItem: refuse, removeItem: refuse };
    assert.equal(readDraft("k", store), "");
    assert.doesNotThrow(() => writeDraft("k", "x", store));
  });
});

describe("branchOf", () => {
  it("says where a message stands and where the arrows lead", () => {
    assert.equal(branchOf({ id: "a", siblings: ["a"] }), null);
    assert.deepEqual(branchOf({ id: "b", siblings: ["a", "b", "c"] }), { position: 2, total: 3, previous: "a", next: "c" });
    assert.deepEqual(branchOf({ id: "c", siblings: ["a", "b", "c"] }), { position: 3, total: 3, previous: "b", next: null });
  });
});

describe("resolveSelection", () => {
  const model = (id: string) => ({ id, label: id, efforts: ["low", "high"], default_effort: "low" });
  const engine = (name: "claude" | "codex", available: boolean) => ({ engine: name, available, reason: null, images: true, documents: true, web_search: true, models: [model(`${name}-1`)] });
  const status = { engines: [engine("claude", true), engine("codex", false)], default: null };

  it("takes the first choice that can still answer, with an effort the model has", () => {
    assert.deepEqual(resolveSelection(status, { engine: "codex", model: "codex-1", effort: null }, { engine: "claude", model: "claude-1", effort: "max" }), { engine: "claude", model: "claude-1", effort: "low" });
    assert.deepEqual(resolveSelection(status, null), { engine: "claude", model: "claude-1", effort: "low" });
    assert.equal(resolveSelection({ engines: [engine("codex", false)], default: null }), null);
  });
});
