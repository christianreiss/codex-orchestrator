import assert from "node:assert/strict";
import { describe, it } from "node:test";

const textModule: string = "./changelog-text.ts";
const { kindWord, opening } = (await import(textModule)) as typeof import("./changelog-text");

describe("changelog entries in the timeline", () => {
  it("shows a short text whole", () => {
    assert.deepEqual(opening("The server order wins."), { text: "The server order wins.", more: false });
    assert.deepEqual(opening(""), { text: "", more: false });
  });

  it("shows the first prose of a long text and says that there is more", () => {
    const long = `## Why\n\n${"Two images drifted apart. ".repeat(4).trim()}\n\n\`\`\`\nGET /v2\n\`\`\`\n\nMore.`;
    assert.deepEqual(opening(long), { text: "Two images drifted apart. ".repeat(4).trim(), more: true });
  });

  it("cuts one long paragraph between words", () => {
    const { text, more } = opening("word ".repeat(200), 50);
    assert.equal(more, true);
    assert.match(text, /^(word )+word…$/);
    assert.ok(text.length <= 51);
  });

  it("writes the kind as a word", () => {
    assert.deepEqual(["fix", "ops", "decision"].map(kindWord), ["Fix", "Operations", "Decision"]);
  });
});
