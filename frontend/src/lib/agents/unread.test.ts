import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const unreadModule: string = "./unread.ts";
const { baseline, markSeen, readSeen, replyAt, seenKey, unreadAgents, writeSeen } = (await import(unreadModule)) as typeof import("./unread");

const row = (id: string, at: string | null) => ({ id, preview: at ? { summary: "s", cursor: 1, created_at: at } : null });

describe("local unread for direct conversations", () => {
  it("treats a session seen for the first time as read", () => {
    const rows = [row("a", "2026-11-30T10:00:00Z"), row("b", null)];
    const seen = baseline({}, rows)!;
    assert.deepEqual(unreadAgents(seen, rows), {});
    assert.equal(baseline(seen, rows), null);
  });

  it("marks a newer reply unread until the conversation is seen", () => {
    const seen = baseline({}, [row("a", "2026-11-30T10:00:00Z")])!;
    const later = [row("a", "2026-11-30T10:05:00Z")];
    assert.deepEqual(unreadAgents(seen, later), { a: 1 });
    const read = markSeen(seen, later[0])!;
    assert.deepEqual(unreadAgents(read, later), {});
    assert.equal(markSeen(read, later[0]), null);
    assert.equal(replyAt(row("x", "nonsense")), null);
  });

  it("survives broken or blocked storage and keys per operator", () => {
    const broken = { getItem: () => "{not json", setItem: () => { throw new Error("quota"); } };
    assert.deepEqual(readSeen(broken, seenKey(1)), {});
    assert.doesNotThrow(() => writeSeen(broken, seenKey(1), { a: 1 }));
    assert.deepEqual(readSeen(null, seenKey(1)), {});
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    writeSeen(storage, seenKey(1), { a: 5, b: Number.NaN });
    assert.deepEqual(readSeen(storage, seenKey(1)), { a: 5 });
    assert.deepEqual(readSeen(storage, seenKey(2)), {});
  });
});
