import assert from "node:assert/strict";
import { test } from "node:test";
import { secretValue } from "./secret-value.ts";

test("a value of several lines stays as it was pasted, its last line break included", () => {
  const key = "-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----\n";
  assert.equal(secretValue(key), key);
  assert.equal(secretValue("user\npassword"), "user\npassword");
});

test("a single line loses only the line break behind it", () => {
  assert.equal(secretValue("token-1\n"), "token-1");
  assert.equal(secretValue(" token 1 \n\n"), " token 1 ");
  assert.equal(secretValue("\n"), "");
});
