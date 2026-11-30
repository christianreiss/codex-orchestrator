import assert from "node:assert/strict";
import { describe, it } from "node:test";
const slashModule: string = "./slash.ts";
const { parseSlash, slashMatches, SLASH_COMMANDS } = (await import(slashModule)) as typeof import("./slash");

describe("Chatty slash commands", () => {
  it("keeps local commands local", () => {
    for (const name of ["new", "clear", "wide", "help"]) assert.deepEqual(parseSlash(`/${name}`), { kind: "local", command: name });
    assert.deepEqual(parseSlash("/model claude"), { kind: "local", command: "model", engine: "claude" });
    assert.deepEqual(parseSlash("/model auto"), { kind: "local", command: "model", engine: null });
    assert.equal(parseSlash("/model gpt")?.kind, "error");
  });
  it("expands prompt templates into plain questions", () => {
    assert.deepEqual(parseSlash("/status"), { kind: "prompt", text: "What needs my attention right now?" });
    assert.match((parseSlash("/quota claude") as { text: string }).text, /^How much Claude quota is left/);
    assert.match((parseSlash("/quota") as { text: string }).text, /each engine/);
    assert.equal(parseSlash("/quota nope")?.kind, "error");
    assert.match((parseSlash("/host web01.example.org") as { text: string }).text, /host web01\.example\.org\.$/);
    assert.equal(parseSlash("/host")?.kind, "error");
    assert.match((parseSlash("/why Carolina") as { text: string }).text, /agent Carolina stuck/);
  });
  it("sends anything that is not a command word as typed", () => {
    assert.equal(parseSlash("Why is web01 offline?"), null);
    assert.equal(parseSlash("/admin/hosts is slow"), null);
    assert.equal(parseSlash("/unknown")?.kind, "error");
  });
  it("offers menu entries only for a bare command word", () => {
    assert.equal(slashMatches("/").length, SLASH_COMMANDS.length);
    assert.deepEqual(slashMatches("/st").map((c) => c.name), ["status"]);
    assert.deepEqual(slashMatches("/status now"), []);
    assert.deepEqual(slashMatches("hello"), []);
    // The nearest command first: the shortest completion of the typed prefix.
    assert.deepEqual(slashMatches("/c").map((c) => c.name), ["clear"]);
    assert.deepEqual(slashMatches("/new").map((c) => c.name), ["new"]);
    assert.deepEqual(slashMatches("/w").map((c) => c.name), ["why", "wide"]);
  });
});
