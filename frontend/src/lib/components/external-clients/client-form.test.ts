import assert from "node:assert/strict";
import { test } from "node:test";
import { clientForm, clientInput, refreshed, type ClientForm } from "./client-form.ts";

const opened: ClientForm = { name: "pager-bot", description: "", trust: "operator", enabled: true, remote: "", noProject: false };

test("a save sends only what was changed in the sheet", () => {
  // Trust and the switch may have been lowered elsewhere since: they must not come back with a new description.
  assert.deepEqual(clientInput({ ...opened, description: " Pages people " }, opened), { description: "Pages people" });
  assert.deepEqual(clientInput({ ...opened, enabled: false }, opened), { enabled: false });
  assert.deepEqual(clientInput({ ...opened, remote: " ssh://git.example/a.git " }, opened), { project_remote: "ssh://git.example/a.git" });
  assert.deepEqual(clientInput({ ...opened, remote: "ssh://git.example/a.git", noProject: true }, opened), { project_remote: null });
});

test("a new client is sent whole", () => {
  assert.deepEqual(clientInput({ ...clientForm(null), name: " bot " }, null), { name: "bot", description: "", trust: "untrusted", enabled: true });
});

test("what arrives fills the fields nobody touched", () => {
  assert.deepEqual(refreshed({ ...opened, description: "Pages people" }, opened, { ...opened, trust: "untrusted", description: "Theirs" }), { ...opened, trust: "untrusted", description: "Pages people" });
});
