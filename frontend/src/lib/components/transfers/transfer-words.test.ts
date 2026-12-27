import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./transfer-words.ts";
const { deleteBlock, downloadBlock, fromUnit, inUnit, keptSeconds, poolUse, sizeOf, sizeWords, SIZE_UNITS, TIME_UNITS } = (await import(modulePath)) as typeof import("./transfer-words");
const MIB = 1024 * 1024;

describe("shared file words", () => {
  it("writes sizes in the unit a person would pick", () => {
    assert.equal(sizeWords(0), "0 B");
    assert.equal(sizeWords(82 * 1024), "82 KiB");
    assert.equal(sizeWords(1.1 * MIB), "1.1 MiB");
    assert.equal(sizeWords(412 * MIB), "412 MiB");
    assert.equal(sizeWords(2048 * MIB), "2 GiB");
    assert.equal(sizeOf(96 * MIB, 240 * MIB), "96 of 240 MiB");
    assert.equal(sizeOf(412 * MIB, 10240 * MIB), "412 MiB of 10 GiB");
  });
  it("derives how long a file is kept, to the minute", () => {
    assert.equal(keptSeconds({ created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-02T00:00:00Z" }), 86400);
    assert.equal(keptSeconds({ created_at: "2026-01-01T00:00:01.400Z", expires_at: "2026-01-02T00:00:00Z" }), 86400);
    assert.equal(keptSeconds({ created_at: "broken", expires_at: "2026-01-02T00:00:00Z" }), null);
  });
  it("says why a file cannot be used, matching its state", () => {
    assert.equal(downloadBlock("live"), undefined);
    assert.equal(downloadBlock("uploading"), "Still uploading; download when it is complete");
    assert.equal(downloadBlock("expired"), "This file is expired; its bytes are gone");
    assert.equal(deleteBlock("uploading"), "Deleting waits until the upload completes or expires");
    assert.equal(deleteBlock("deleted"), "This file is already deleted");
  });
});

describe("the pool", () => {
  it("speaks up from 80 percent, because a full pool refuses uploads", () => {
    assert.deepEqual(poolUse({ used_bytes: 1229 * MIB, quota_bytes: 10240 * MIB }), { percent: 12, words: "1.2 of 10 GiB used", alarm: null });
    assert.equal(poolUse({ used_bytes: 8192 * MIB, quota_bytes: 10240 * MIB }).alarm, "The pool is almost full");
    assert.equal(poolUse({ used_bytes: 11000 * MIB, quota_bytes: 10240 * MIB }).alarm, "The pool is full, uploads are refused");
  });
  it("draws no bar without a limit", () => {
    assert.deepEqual(poolUse({ used_bytes: 412 * MIB, quota_bytes: 0 }), { percent: null, words: "412 MiB used", alarm: null });
  });
});

describe("limits in the editor", () => {
  it("shows a stored limit in the largest unit it fills evenly, and turns it back", () => {
    assert.deepEqual(inUnit(86400, TIME_UNITS), { amount: 1, unit: "days" });
    assert.deepEqual(inUnit(5400, TIME_UNITS), { amount: 90, unit: "minutes" });
    assert.deepEqual(inUnit(2048 * MIB, SIZE_UNITS), { amount: 2, unit: "GiB" });
    assert.deepEqual(inUnit(0, SIZE_UNITS), { amount: 0, unit: "MiB" });
    assert.equal(fromUnit(1.5, "GiB", SIZE_UNITS), 1536 * MIB);
  });
  it("never turns an emptied field into 0, which would lift the limit", () => {
    for (const empty of ["", null, undefined]) assert.ok(Number.isNaN(fromUnit(empty, "MiB", SIZE_UNITS)));
  });
});
