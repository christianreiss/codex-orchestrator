/** The draft every Library editor writes into, while others store the same document. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRunes } from "#lib/agents/test-runes.ts";

loadRunes({});
type Value<T> = { readonly value: T };
type Answer = { text: string; revision: string };
const [svelte, drafts]: string[] = ["svelte/internal/client", "./document-draft.svelte.ts"];
const { effect_root, flush, get, set, state } = (await import(svelte!)) as {
  effect_root: (run: () => void) => void; flush: () => void; state: <T>(first: T) => Value<T>; get: <T>(from: Value<T>) => T; set: <T>(to: Value<T>, value: T) => void;
};
const { DocumentDraft } = (await import(drafts!)) as typeof import("./document-draft.svelte");

function open(text: string) {
  const stored = state<Answer>({ text, revision: "r1" });
  const saving = state(false);
  let doc!: InstanceType<typeof DocumentDraft<{ text: string }, Answer>>;
  effect_root(() => { doc = new DocumentDraft({ text: "" }, () => get(stored), (answer: Answer) => ({ value: { text: answer.text }, revision: answer.revision }), () => get(saving)); });
  flush();
  return { doc, busy: (now: boolean) => { set(saving, now); flush(); }, others: (next: string, revision: string) => { set(stored, { text: next, revision }); flush(); } };
}

test("nobody has written yet: the draft follows what is stored", () => {
  const { doc, others } = open("one");
  others("two", "r2");
  assert.deepEqual([doc.draft.text, doc.base?.revision, doc.dirty, doc.theirs], ["two", "r2", false, null]);
});

test("a draft stays whatever others store, and saving it replaces only what was looked at", () => {
  const { doc, others } = open("one");
  doc.draft.text = "mine";
  others("two", "r2");
  assert.deepEqual([doc.draft.text, doc.base?.revision, doc.theirs?.value.text], ["mine", "r1", "two"]);
  others("three", "r3");
  doc.keepMine();
  assert.deepEqual([doc.draft.text, doc.base?.revision, doc.dirty, doc.theirs, doc.mine], ["mine", "r3", true, null, null]);
});

test("their version can be looked at, and the own words come back", () => {
  const { doc, others } = open("one");
  doc.draft.text = "mine";
  others("two", "r2");
  doc.showTheirs();
  assert.deepEqual([doc.draft.text, doc.dirty, doc.mine], ["two", false, { text: "mine" }]);
  doc.backToMine();
  assert.deepEqual([doc.draft.text, doc.base?.revision, doc.dirty, doc.mine], ["mine", "r2", true, null]);
  doc.undo();
  assert.deepEqual([doc.draft.text, doc.dirty], ["two", false]);
});

test("what arrives during a save waits until it is known whose it is", () => {
  const { doc, busy, others } = open("one");
  doc.draft.text = "mine";
  busy(true);
  others("mine, tidied up", "r2");
  assert.equal(doc.theirs, null);
  doc.saved({ text: "mine" }, "r2");
  busy(false);
  assert.deepEqual([doc.draft.text, doc.dirty, doc.theirs], ["mine", false, null]);
});
