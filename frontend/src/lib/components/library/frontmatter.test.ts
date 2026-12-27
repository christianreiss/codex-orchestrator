import assert from "node:assert/strict";
import { test } from "node:test";
import { headOf, splitTools, startsOnItsOwn, writeHead } from "./frontmatter.ts";

test("headOf reads only a closed block at the very start", () => {
  assert.equal(headOf("---\nname: tdd\ndescription: Red, green\n---\n\n# TDD\n"), "name: tdd\ndescription: Red, green");
  assert.equal(headOf("---\r\nname: tdd\r\n---\r\n# TDD"), "name: tdd");
  assert.equal(headOf("# TDD\n\n---\nname: no\n---\n"), "");
  assert.equal(headOf("---\nnever closed"), "");
});

test("writeHead leaves out what is not set", () => {
  assert.equal(writeHead({ name: "reviewer", description: "Reads the diff", model: undefined, color: "", tools: ["Read", "", "Grep"] }), "name: reviewer\ndescription: Reads the diff\ntools: Read, Grep");
  assert.equal(writeHead({ description: "", tools: [] }), "");
});

test("startsOnItsOwn follows disable-model-invocation in the head, not in the text", () => {
  assert.equal(startsOnItsOwn("---\nname: x\n---\ndisable-model-invocation: true"), true);
  assert.equal(startsOnItsOwn("---\nname: x\ndisable-model-invocation: true\n---\n"), false);
  assert.equal(startsOnItsOwn("---\ndisable-model-invocation: false\n---\n"), true);
});

test("splitTools keeps a comma inside brackets", () => {
  assert.deepEqual(splitTools("Read, Bash(git diff:*, git log:*) , mcp__github__get_issue,"), ["Read", "Bash(git diff:*, git log:*)", "mcp__github__get_issue"]);
  assert.deepEqual(splitTools("  "), []);
});
