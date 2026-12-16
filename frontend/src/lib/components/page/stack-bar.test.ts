import assert from "node:assert/strict";
import { describe, it } from "node:test";

const stackModule: string = "./stack-bar.ts";
const { stackWidths } = (await import(stackModule)) as typeof import("./stack-bar");

const sum = (parts: Array<{ width: number }>) => Math.round(parts.reduce((total, part) => total + part.width, 0));

describe("stack bar widths", () => {
  it("shares the bar by count and leaves an empty part out", () => {
    const parts = stackWidths([{ id: "a", count: 1 }, { id: "b", count: 0 }, { id: "c", count: 3 }])!;
    assert.deepEqual(parts.map((part) => [part.id, part.width]), [["a", 25], ["c", 75]]);
  });

  it("keeps a single item among many visible and still fills exactly the bar", () => {
    const parts = stackWidths([{ id: "online", count: 1 }, { id: "offline", count: 400 }])!;
    assert.equal(parts[0]!.width, 2);
    assert.equal(sum(parts), 100);
  });

  it("draws no bar for nothing at all", () => {
    assert.equal(stackWidths([{ id: "a", count: 0 }]), null);
    assert.equal(stackWidths([]), null);
  });
});
