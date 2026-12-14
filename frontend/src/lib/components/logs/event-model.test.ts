import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./event-model.ts";
const model = (await import(modulePath)) as typeof import("./event-model");

describe("url parsing", () => {
  it("falls back to safe defaults", () => {
    assert.equal(model.parseWindow("bogus"), "all");
    assert.equal(model.parseWindow("7d"), "7d");
    assert.equal(model.parseHost("12"), "12");
    assert.equal(model.parseHost("system"), "system");
    assert.equal(model.parseHost("abc"), "all");
  });
});

describe("paging", () => {
  it("clamps the page and counts at least one", () => {
    const items = Array.from({ length: 120 }, (_, i) => i);
    assert.equal(model.pageCountFor(0), 1);
    assert.equal(model.pageCountFor(120), 3);
    assert.equal(model.paginate(items, 3).length, 20);
    assert.equal(model.paginate(items, 99).length, 20);
    assert.equal(model.paginate(items, 0).length, 50);
  });

  it("stringifies and truncates details", () => {
    assert.equal(model.detailsToString('{"a":1}'), '{"a":1}');
    assert.equal(model.detailsToString(null), "");
    assert.equal(model.truncate("abcdef", 4), "abc…");
  });
});
