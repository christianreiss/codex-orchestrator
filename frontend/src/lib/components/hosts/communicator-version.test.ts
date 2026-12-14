import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { communicatorUnsupported } from "./communicator-version.ts";

describe("communicatorUnsupported", () => {
  it("flags only a reported version older than 0.9.71", () => {
    assert.equal(communicatorUnsupported("0.9.70"), true);
    assert.equal(communicatorUnsupported("0.8.200"), true);
    assert.equal(communicatorUnsupported("0.9.71"), false);
    assert.equal(communicatorUnsupported("0.10.0"), false);
    assert.equal(communicatorUnsupported("1.0.0"), false);
  });
  it("says nothing for an unknown version", () => {
    assert.equal(communicatorUnsupported(null), false);
    assert.equal(communicatorUnsupported(""), false);
    assert.equal(communicatorUnsupported("unknown"), false);
  });
});
