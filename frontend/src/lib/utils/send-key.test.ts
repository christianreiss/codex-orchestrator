import assert from "node:assert/strict";
import test from "node:test";
import { isSendKey } from "./send-key.ts";

const key = (extra: Partial<Parameters<typeof isSendKey>[0]> = {}) => ({ key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...extra });

test("Enter sends and Shift+Enter adds a line", () => {
  assert.equal(isSendKey(key(), false), true);
  assert.equal(isSendKey(key({ shiftKey: true }), false), false);
});

test("Ctrl and Command Enter send on every pointer", () => {
  for (const coarse of [false, true]) {
    assert.equal(isSendKey(key({ ctrlKey: true }), coarse), true);
    assert.equal(isSendKey(key({ metaKey: true }), coarse), true);
  }
});

test("a touch keyboard's Enter adds a line", () => {
  assert.equal(isSendKey(key(), true), false);
});

test("an Enter that confirms an input method composition never sends", () => {
  assert.equal(isSendKey(key({ isComposing: true }), false), false);
  assert.equal(isSendKey(key({ isComposing: true, ctrlKey: true }), false), false);
});

test("other keys never send", () => {
  assert.equal(isSendKey(key({ key: "a", ctrlKey: true }), false), false);
});
