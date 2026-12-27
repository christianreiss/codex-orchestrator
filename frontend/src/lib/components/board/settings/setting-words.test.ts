import assert from "node:assert/strict";
import { describe, it } from "node:test";

const wordsModule: string = "./setting-words.ts";
const { laneFacts, laneKey, minutesWord } = (await import(wordsModule)) as typeof import("./setting-words");

describe("board settings in words", () => {
  it("says a duration in its largest whole unit", () => {
    assert.deepEqual([60, 1800, 3600, 5400, 86_400, 172_800].map(minutesWord), ["1 minute", "30 minutes", "1 hour", "90 minutes", "1 day", "2 days"]);
  });

  it("says what a lane is, how much fits in it and where a card goes next", () => {
    const columns = [{ key: "coding", title: "Coding" }, { key: "review", title: "Review" }];
    assert.equal(laneFacts({ title: "Coding", kind: "work", wip_limit: 3, next: "review", count: 1 }, columns), "Work, at most 3, then Review · 1 card");
    assert.equal(laneFacts({ title: "Shipped", kind: "terminal", wip_limit: null, next: null, count: 12 }, columns), "Done · 12 cards");
  });

  it("does not repeat a lane that is named like its kind", () => {
    assert.equal(laneFacts({ title: "Done", kind: "terminal", wip_limit: null, next: null, count: 4 }, []), "4 cards");
    assert.equal(laneFacts({ title: "Blocked", kind: "blocked", wip_limit: 2, next: null, count: 1 }, []), "At most 2 · 1 card");
  });

  it("derives a key the server accepts from the title", () => {
    assert.deepEqual(["In review", "Übergabe & Test", "2nd look", "   "].map(laneKey), ["in_review", "ubergabe_test", "nd_look", ""]);
  });
});
