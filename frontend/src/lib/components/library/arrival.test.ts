import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "#lib/api/client.ts";
import { arrival, isStaleSave } from "./arrival.ts";

const opened = { value: { text: "one" }, revision: "r1" };

test("a draft nobody changed follows what is stored", () => {
  assert.equal(arrival({ text: "" }, null, opened), "adopt");
  assert.equal(arrival({ text: "one" }, opened, { value: { text: "two" }, revision: "r2" }), "adopt");
});

test("a changed draft is never replaced: somebody else's text stands against it", () => {
  assert.equal(arrival({ text: "mine" }, opened, { value: { text: "theirs" }, revision: "r2" }), "conflict");
  // A server that names no revision is no reason to drop the draft.
  assert.equal(arrival({ text: "mine" }, { value: { text: "one" } }, { value: { text: "theirs" } }), "conflict");
});

test("the same text again is no conflict", () => {
  // The list was refreshed because another document changed.
  assert.equal(arrival({ text: "mine" }, opened, opened), "same");
  // Deleted elsewhere: the text is the same, but a save has to know.
  assert.equal(arrival({ text: "mine" }, opened, { value: { text: "one" }, revision: "r1-deleted" }), "keep");
  // Somebody stored exactly what stands here.
  assert.equal(arrival({ text: "mine" }, opened, { value: { text: "mine" }, revision: "r2" }), "keep");
});

test("the own save coming back in the server's spelling is no conflict either", () => {
  const saved = { value: { text: "two" }, revision: "r2" };
  const spelled = { value: { text: "two\n" }, revision: "r2" };
  assert.equal(arrival({ text: "two" }, saved, spelled), "same");
  assert.equal(arrival({ text: "two and more" }, saved, spelled), "same");
});

test("only the server's word for a save that came too late counts as one", () => {
  const refused = (code?: string) => new ApiError({ status: 409, message: "Refused", code });
  for (const code of ["revision_conflict", "already_exists", "memory_conflict"]) assert.equal(isStaleSave(refused(code)), true, code);
  assert.equal(isStaleSave(refused("managed_skill")), false);
  assert.equal(isStaleSave(refused()), false);
  assert.equal(isStaleSave(new Error("offline")), false);
});
