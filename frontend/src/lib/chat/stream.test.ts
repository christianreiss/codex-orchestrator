import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunState, SseEvent } from "./stream";

const module_ = "./stream.ts";
const { emptyRun, followRun, parseSse, reduceRun } = (await import(module_)) as typeof import("./stream");

const event = (id: number, name: string, data: unknown): SseEvent => ({ id, event: name, data: JSON.stringify(data) });
const fold = (events: SseEvent[]) => events.reduce(reduceRun, emptyRun());
const frame = (id: number, name: string, data: unknown) => `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

describe("parseSse", () => {
  it("keeps what has no blank line yet, and ignores comments and retry", () => {
    const { events, rest } = parseSse('retry: 1000\n\n: ping\n\nid: 3\nevent: delta\ndata: {"a":1}\n\nid: 4\nevent: del');
    assert.deepEqual(events, [{ id: 3, event: "delta", data: '{"a":1}' }]);
    assert.equal(rest, "id: 4\nevent: del");
  });
});

describe("reduceRun", () => {
  it("appends deltas, creates parts and sets whole parts", () => {
    const state = fold([
      event(1, "delta", { part: 0, type: "thinking", text: "hm" }),
      event(2, "part", { part: 1, value: { type: "tool", id: "t", name: "open_page", label: "Opened a page", state: "running" } }),
      event(3, "delta", { part: 2, type: "text", text: "Hel" }),
      event(4, "delta", { part: 2, type: "text", text: "lo" }),
      event(5, "part", { part: 1, value: { type: "tool", id: "t", name: "open_page", label: "Opened a page", state: "ok" } }),
      event(6, "account", { reason: "usage_limit" }),
    ]);
    assert.deepEqual(state.parts.map((p) => (p.type === "tool" ? p.state : "text" in p ? p.text : "")), ["hm", "ok", "Hello"]);
    assert.equal(state.account, true);
    assert.equal(state.lastId, 6);
  });

  it("counts an event once and nothing after done; done's parts replace what was collected", () => {
    const first = fold([event(1, "delta", { part: 0, type: "text", text: "a" })]);
    assert.equal(reduceRun(first, event(1, "delta", { part: 0, type: "text", text: "a" })), first);
    const done: RunState = reduceRun(first, event(2, "done", { message: { parts: [{ type: "text", text: "A." }] } }));
    assert.deepEqual(done.parts, [{ type: "text", text: "A." }]);
    assert.equal(reduceRun(done, event(3, "delta", { part: 0, type: "text", text: "x" })), done);
  });
});

/** Answers each request with the next of `bodies`, cut into small chunks. */
function server(bodies: Array<string | number>) {
  const asked: Array<string | undefined> = [];
  const request = (async (_url: string, init: { headers: Record<string, string> }) => {
    asked.push(init.headers["Last-Event-ID"]);
    const body = bodies.shift();
    if (typeof body !== "string") return new Response("", { status: body ?? 404 });
    const bytes = new TextEncoder().encode(body);
    return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } }));
  }) as unknown as typeof fetch;
  return { asked, request };
}

describe("followRun", () => {
  it("reconnects after the last event, skips repeats and ends at done", async () => {
    const { asked, request } = server([
      frame(1, "delta", { part: 0, type: "text", text: "é " }),
      500,
      frame(1, "delta", { part: 0, type: "text", text: "é " }) + frame(2, "delta", { part: 0, type: "text", text: "two" }) + frame(3, "done", { message: { parts: [] } }),
    ]);
    const seen: Array<number | null> = [];
    await new Promise<void>((resolve) => {
      followRun({ url: "/events", fetch: request, delay: async () => {}, onEvent: (e) => { seen.push(e.id); if (e.event === "done") resolve(); } });
    });
    assert.deepEqual(seen, [1, 2, 3]);
    assert.deepEqual(asked, [undefined, "1", "1"]);
  });

  it("gives up when the server no longer knows the run", async () => {
    const { asked, request } = server([404]);
    const status = await new Promise<number>((resolve) => followRun({ url: "/events", fetch: request, delay: async () => {}, onEvent: () => {}, onGone: resolve }));
    assert.equal(status, 404);
    assert.equal(asked.length, 1);
  });
});
