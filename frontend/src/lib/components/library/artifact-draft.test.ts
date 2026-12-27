import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactFields, readArtifact } from "./artifact-draft.ts";

/** A command as `GET /admin/claude/commands/:slug` answers it: the keys of its head are hyphenated. */
const command = {
  body: "---\ndescription: Ship it\nargument-hint: \"[branch]\"\nallowed-tools:\n  - Read\n  - \"Bash(git diff:*, git log:*)\"\nmodel: opus\n---\n\nGo.\n",
  description: "Ship it",
  model: "opus",
  frontmatter: { description: "Ship it", "argument-hint": "[branch]", "allowed-tools": ["Read", "Bash(git diff:*, git log:*)"], model: "opus" },
};

test("a command shows its allowed tools and its argument hint", () => {
  const draft = readArtifact("commands", command);
  assert.equal(draft.tools, "Read, Bash(git diff:*, git log:*)");
  assert.equal(draft.argumentHint, "[branch]");
  assert.equal(readArtifact("commands", { ...command, frontmatter: { "allowed-tools": "Read, Bash(git diff:*, git log:*)", "argument-hint": ["branch"] } }).tools, draft.tools);
  assert.equal(readArtifact("commands", { ...command, frontmatter: { "argument-hint": ["branch"] } }).argumentHint, "[branch]");
});

test("saving a new text leaves the allowed tools alone", () => {
  const opened = readArtifact("commands", command);
  const body = `${command.body}Then rest.\n`;
  assert.deepEqual(artifactFields("commands", { ...opened, body }, opened), { body });
});

test("a field that was emptied is sent as null, so that it goes from the head too", () => {
  const opened = readArtifact("commands", command);
  assert.deepEqual(artifactFields("commands", { ...opened, model: "", argumentHint: " ", tools: "" }, opened), { body: command.body, model: null, argument_hint: null, allowed_tools: null });

  const subagent = readArtifact("subagents", { body: "---\nname: a\ndescription: b\ncolor: red\n---\n\nGo.\n", description: "b", model: null, frontmatter: { name: "a", description: "b", color: "red" } });
  assert.deepEqual(artifactFields("subagents", { ...subagent, color: "", tools: "Read, Grep" }, subagent), { body: subagent.body, color: null, tools: ["Read", "Grep"] });
});

test("a text without a head gets every field its kind has", () => {
  const draft = { body: "Be brief.", description: "Short", model: "", color: "", tools: "Read", argumentHint: "" };
  assert.deepEqual(artifactFields("output-styles", draft, draft), { body: "Be brief.", description: "Short" });
  assert.deepEqual(artifactFields("subagents", draft, draft), { body: "Be brief.", description: "Short", model: null, color: null, tools: ["Read"] });
  assert.deepEqual(artifactFields("commands", draft, draft), { body: "Be brief.", description: "Short", model: null, allowed_tools: ["Read"], argument_hint: null });
});
