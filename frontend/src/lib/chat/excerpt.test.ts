import assert from "node:assert/strict";
import { test } from "node:test";
import { markWords } from "./excerpt.ts";

const hits = (text: string, query: string) => markWords(text, query).filter((p) => p.hit).map((p) => p.text);

test("marks every word, whatever its case and accents", () => {
  assert.deepEqual(hits("Überweisung an das Café, CAFE zu", "cafe uberweisung"), ["Überweisung", "Café", "CAFE"]);
  assert.deepEqual(hits("cafe\u0301 😀 backup", "café backup"), ["cafe\u0301", "backup"]);
  assert.equal(markWords("<b>x</b>", "b").map((p) => p.text).join(""), "<b>x</b>");
  assert.deepEqual(hits("abc", "zz"), []);
});
