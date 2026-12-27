import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { MemoryGraphNode } from "../../api/memories.ts";
import { layoutAtlas, type Box } from "./atlas-layout.ts";

const memory = (id: number, scope: "shared" | "project" | "host", owner = ""): MemoryGraphNode =>
  ({ id: `m${id}`, kind: "memory", label: `m${id}`, scope, host: scope === "host" ? owner : null, project_slug: scope === "project" ? owner : null });
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const memories = [
  ...Array.from({ length: 41 }, (_, i) => memory(i, "shared")),
  ...Array.from({ length: 9 }, (_, i) => memory(100 + i, "project", "checkout")),
  ...Array.from({ length: 7 }, (_, i) => memory(200 + i, "host", `host-${i}`)),
];

describe("memory map layout", () => {
  it("gives every owner one region, with all its memories inside", () => {
    const { regions, places } = layoutAtlas(memories, [], [], []);
    assert.equal(regions.length, 9);
    assert.deepEqual(regions.slice(0, 2).map((region) => [region.label, region.count]), [["Whole fleet", 41], ["checkout", 9]]);
    assert.equal(places.length, memories.length);
    for (const place of places) assert.equal(regions.filter((region) => overlaps(region, place)).length, 1);
  });

  it("lets nothing cover anything else, layers included", () => {
    const tags = Array.from({ length: 30 }, (_, i): MemoryGraphNode => ({ id: `t${i}`, kind: "tag", label: `t${i}` }));
    const { regions, places } = layoutAtlas(memories, [{ id: "e", kind: "engine", label: "claude" }], tags, tags.map((tag, i) => ({ id: `${i}`, source: `m${i}`, target: tag.id, type: "tagged_with" })));
    const pairs = (boxes: Box[]) => boxes.some((a, i) => boxes.slice(i + 1).some((b) => overlaps(a, b)));
    assert.equal(pairs(regions), false);
    assert.equal(pairs(places), false);
  });

  it("spreads the tags evenly when one column is not enough", () => {
    const tags = Array.from({ length: 13 }, (_, i): MemoryGraphNode => ({ id: `t${i}`, kind: "tag", label: `t${i}` }));
    const columns = Map.groupBy(layoutAtlas([memory(1, "shared")], [], tags, []).places.filter((place) => place.node.kind === "tag"), (place) => place.x);
    assert.deepEqual([...columns.values()].map((column) => column.length), [7, 6]);
  });
});
