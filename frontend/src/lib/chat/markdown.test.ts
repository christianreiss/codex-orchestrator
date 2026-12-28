import assert from "node:assert/strict";
import { describe, it } from "node:test";

const module_ = "./markdown.ts";
const { blockSplitter, renderBlock } = (await import(module_)) as typeof import("./markdown");

const ANSWER = [
  "# Title", "", "A paragraph", "over two lines.", "", "- one", "", "- two", "", "```js", "const a = 1;", "", "const b = 2;", "```", "",
  "| a | b |", "| - | - |", "| 1 | 2 |", "", "$$", "x^2", "", "y", "$$", "", "The end.",
].join("\n");

describe("blockSplitter", () => {
  it("cuts a finished answer into blocks that together are the answer", () => {
    const blocks = blockSplitter()(ANSWER, false);
    assert.ok(blocks.length >= 7);
    for (const block of blocks) assert.equal(ANSWER.slice(block.start, block.start + block.raw.length), block.raw);
    assert.equal(blocks.map((b) => renderBlock(b.raw).html).join(""), renderBlock(ANSWER).html);
  });

  it("streams to the same blocks, keeping finished ones identical", () => {
    const split = blockSplitter();
    let before = split("", true);
    for (let end = 1; end <= ANSWER.length; end++) {
      const now = split(ANSWER.slice(0, end), true);
      // Everything but the open last block is the very object of the call before.
      for (let i = 0; i < before.length - 1; i++) assert.equal(now[i], before[i], `block ${i} changed at ${end}`);
      before = now;
    }
    const whole = blockSplitter()(ANSWER, false);
    assert.equal(split(ANSWER, false).map((b) => renderBlock(b.raw).html).join(""), whole.map((b) => renderBlock(b.raw).html).join(""));
  });

  it("holds back a half-written closing fence and a list that may go on", () => {
    const split = blockSplitter();
    assert.doesNotMatch(renderBlock(split("```\ncode\n``", true).at(-1)!.raw).html, /``/);
    const list = blockSplitter();
    list("- a\n\n-", true);
    assert.equal(list("- a\n\n- b\n\nAfter\n", true)[0].raw.includes("- b"), true);
  });

  it("starts again when the text is replaced", () => {
    const split = blockSplitter();
    split("one\n\ntwo\n\nthree\n", true);
    assert.deepEqual(split("other", false).map((b) => b.raw), ["other"]);
  });

  it("stays quick for a long answer", () => {
    const text = "Some words in a paragraph that goes on.\n\n".repeat(500);
    const split = blockSplitter();
    const started = performance.now();
    for (let end = 0; end <= text.length; end += 40) split(text.slice(0, end), true);
    assert.ok(performance.now() - started < 2000);
  });
});

describe("renderBlock", () => {
  it("shows raw HTML as text and turns remote images into links", () => {
    assert.match(renderBlock('<script>alert(1)</script> <img src="https://x.test/p">').html, /&lt;script&gt;/);
    const image = renderBlock("![chart](https://x.test/c.png)").html;
    assert.doesNotMatch(image, /<img/);
    assert.match(image, /<a href="https:\/\/x\.test\/c\.png"/);
    assert.doesNotMatch(renderBlock("[x](javascript:alert(1))").html, /href/);
  });

  it("labels fenced code and asks for the highlighter only for a named language", () => {
    const named = renderBlock("```py\nprint()\n```");
    assert.match(named.html, /<span>py<\/span>.*data-copy-code/);
    assert.equal(named.needsHighlight, true);
    assert.equal(renderBlock("```\nx\n```").needsHighlight, false);
    assert.match(renderBlock("```py\nx\n```", { highlight: () => "<b>x</b>" }).html, /<code><b>x<\/b><\/code>/);
  });

  it("finds math, not dollar amounts, and leaves unfinished math as text", () => {
    const math = { math: (tex: string) => `[${tex}]` };
    assert.match(renderBlock("is $a+b$ and \\(c\\)", math).html, /\[a\+b\].*\[c\]/);
    assert.match(renderBlock("$$\nx\n$$", math).html, /<div class="chat-math">\[x\]/);
    assert.equal(renderBlock("costs $5 or $10 today", math).needsMath, false);
    const open = renderBlock("$$\nx = ", math);
    assert.equal(open.needsMath, false);
    assert.match(open.html, /chat-tex/);
  });
});
