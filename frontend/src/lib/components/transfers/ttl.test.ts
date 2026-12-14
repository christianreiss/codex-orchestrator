import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./ttl.ts";
const { ttlWords, grantedTtlSeconds, downloadBlock, deleteBlock } = (await import(modulePath)) as typeof import("./ttl");

describe("shared file deadlines and reasons", () => {
  it("writes lengths in whole units", () => {
    assert.equal(ttlWords(259200), "3 d");
    assert.equal(ttlWords(7200), "2 h");
    assert.equal(ttlWords(5400), "90 min");
    assert.equal(ttlWords(45), "45 s");
    assert.equal(ttlWords(null), "unknown");
  });
  it("derives the granted deadline", () => {
    assert.equal(grantedTtlSeconds({ created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-02T00:00:00Z" }), 86400);
  });
  it("says why a row cannot be used, matching its state", () => {
    assert.equal(downloadBlock("live"), undefined);
    assert.equal(downloadBlock("uploading"), "Still uploading; download when it is complete");
    assert.equal(downloadBlock("expired"), "This file is expired; its bytes are gone");
    assert.equal(deleteBlock("uploading"), "Deleting waits until the upload completes or expires");
    assert.equal(deleteBlock("deleted"), "This file is already deleted");
  });
});
