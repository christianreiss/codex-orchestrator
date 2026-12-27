import assert from "node:assert/strict";
import { test } from "node:test";
import { slugProblem } from "./new-document.ts";

const skill = { singular: "skill", word: "slug" };
const stored = [{ slug: "review", deletedAt: null }, { slug: "Old-One", deletedAt: "2026-08-01T08:00:00Z" }];

test("a name somebody uses is refused, whatever its case, and a deleted document keeps its own", () => {
  assert.equal(slugProblem("review", skill, stored), "A skill with this slug exists already.");
  assert.equal(slugProblem("REVIEW", { singular: "command", word: "name" }, stored), "A command with this name exists already.");
  assert.equal(slugProblem("old-one", skill, stored), "A deleted skill has this slug. Restore it instead.");
  assert.equal(slugProblem("review-2", skill, stored), undefined);
});

test("a name needs a letter or number first and no spaces", () => {
  assert.equal(slugProblem("", skill, stored), "Give it a slug.");
  for (const slug of ["-x", "a b", "ä"]) assert.equal(slugProblem(slug, skill, stored), "Use letters, numbers, hyphens, periods or underscores.");
});
