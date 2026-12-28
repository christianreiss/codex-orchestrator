import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./overview-reads.ts";
const { isOverviewRead, oldestRead } = (await import(mod)) as typeof import("./overview-reads");

describe("Overview reads (OVERVIEW-15)", () => {
  it("covers Needs you, the notices and the sections, not the shell", () => {
    for (const key of [["overview"], ["overview", "insecure-approvals"], ["accounts"], ["accounts", "pace"], ["runner", "state"], ["settings", "engine-active"], ["hosts", "list"], ["agent-sessions", "list"], ["quota-stops"], ["keys", "openai", "list"], ["keys", "claude", "list"], ["keys", "grok", "list"], ["keys", "kimi", "list"], ["agent-messaging", "state"], ["schedules", "needs-operator"], ["board-inbox", "inbox"], ["setup", "status"]]) {
      assert.equal(isOverviewRead(key), true, key.join("/"));
    }
    for (const key of [["auth", "status"], ["hosts", "detail", "3"], ["settings"], ["feedback", "count"], ["keys", "openai", "state"], ["agent-messaging", "addresses"], ["schedules", "list"], ["board-inbox", "questions", "*"]]) assert.equal(isOverviewRead(key), false, key.join("/"));
  });
  it("dates the page by its oldest shown read and ignores reads without data", () => {
    const read = (queryKey: string[], dataUpdatedAt: number) => ({ queryKey, state: { dataUpdatedAt } });
    assert.equal(oldestRead([read(["overview"], 300), read(["quota-stops"], 100), read(["accounts"], 0), read(["auth", "status"], 5)]), 100);
    assert.equal(oldestRead([read(["accounts"], 0)]), 0);
  });
});
