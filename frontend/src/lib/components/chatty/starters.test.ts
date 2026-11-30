import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
const startersModule: string = "./starters.ts";
const { pageQuestions } = (await import(startersModule)) as typeof import("./starters");

const fixture = JSON.parse(readFileSync(new URL("../../../../../api/test/fixtures/chatty-page-starters.json", import.meta.url), "utf8")) as {
  cases: Array<{ page: string; kind?: string; questions: string[] }>;
};

describe("Chatty page questions", () => {
  it("match the server's list (shared fixture)", () => {
    for (const { page, kind, questions } of fixture.cases) assert.deepEqual({ page, kind, questions: pageQuestions(page, kind) }, { page, kind, questions });
  });
});
