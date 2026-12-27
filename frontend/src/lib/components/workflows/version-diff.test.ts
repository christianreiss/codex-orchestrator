import { describe, it } from "node:test";
import assert from "node:assert/strict";
const modulePath: string = "./version-diff.ts";
const { changeLines, valueLines } = (await import(modulePath)) as typeof import("./version-diff");

describe("version diff", () => {
  it("writes a task as lines without quotes and braces", () => {
    assert.deepEqual(valueLines([{ id: "build", title: "Build", acceptance_criteria: ["Packages exist", "Log attached"], depends_on: [] }]), ["• ID: build", "  Title: Build", "  Acceptance criteria:", "    • Packages exist", "    • Log attached"]);
    assert.deepEqual(valueLines("One\n\nTwo"), ["One", "Two"]);
    assert.deepEqual(valueLines(null), []);
  });
  it("shows only what changed, with its neighbours", () => {
    const steps = (last: string) => ["one", "two", "three", "four", last];
    assert.deepEqual(changeLines(steps("five"), steps("six")).map((line) => `${line.kind}:${line.text}`), ["same:• four", "removed:• five", "added:• six"]);
  });
  it("marks what stayed the same between two changes", () => {
    const lines = changeLines(["a", "b", "c", "d", "e", "f"], ["A", "b", "c", "d", "e", "F"]).map((line) => line.kind);
    assert.deepEqual(lines, ["removed", "added", "same", "gap", "same", "removed", "added"]);
  });
  it("says nothing about equal values", () => assert.deepEqual(changeLines(["a"], ["a"]), []));
});
