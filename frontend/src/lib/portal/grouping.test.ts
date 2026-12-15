import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EventRow } from "./types";

// `node --test` strips types but resolves specifiers verbatim, so the runtime
// import needs the ".ts" extension TypeScript rejects on a static import.
const groupingModule: string = "./grouping.ts";
const { buildTimeline, dayLabel, eventText, isImportant, listTime, roleFor, settledImportant, visibleTimeline } = (await import(groupingModule)) as typeof import("./grouping");

let cursor = 0;
function event(type: string, at: string, payload: Record<string, unknown> = {}): EventRow {
  cursor += 1;
  return { cursor, session_id: "a", type, source: "engine", payload, created_at: at };
}

const T = (minute: number, second = 0) =>
  `2026-08-01T12:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

describe("roleFor", () => {
  // The original bug: attention shared a bucket with progress, so the one thing
  // demanding a human rendered exactly like the noise around it.
  it("separates attention from routine status", () => {
    assert.equal(roleFor(event("attention", T(0))), "attention");
    assert.equal(roleFor(event("progress", T(0))), "status");
    assert.notEqual(roleFor(event("attention", T(0))), roleFor(event("progress", T(0))));
  });

  it("maps each signal to its own presentation", () => {
    assert.equal(roleFor(event("user_message", T(0))), "you");
    assert.equal(roleFor(event("assistant_message", T(0))), "agent");
    assert.equal(roleFor(event("waiting_input", T(0))), "prompt");
    assert.equal(roleFor(event("close_requested", T(0))), "close");
    assert.equal(roleFor(event("completed", T(0))), "lifecycle");
    assert.equal(roleFor(event("attention_resolved", T(0))), "lifecycle");
    assert.equal(roleFor(event("terminal_block", T(0))), "status");
  });
});

describe("eventText", () => {
  it("reads text for messages and summary for everything else", () => {
    assert.equal(eventText(event("assistant_message", T(0), { text: "hi" })), "hi");
    assert.equal(eventText(event("attention", T(0), { summary: "look" })), "look");
    assert.equal(eventText(event("waiting_input", T(0), { question: "ok?" })), "ok?");
    assert.equal(eventText(event("message_accepted", T(0))), "Instruction accepted by the running agent.");
    assert.equal(eventText(event("terminal_block", T(0))), "terminal block");
    assert.equal(eventText(event("attention_resolved", T(0))), "Attention resolved.");
    assert.equal(eventText(event("attention_resolved", T(0), { summary: "Local reply received" })), "Attention resolved — Local reply received");
  });
});

describe("buildTimeline", () => {
  it("keeps historic highlighted notices in order as agent messages", () => {
    const rows = [event("user_message", T(0)), event("attention", T(1), { severity: "important", summary: "Review" }), event("assistant_message", T(2))];
    assert.deepEqual(visibleTimeline(rows, null), rows);
    assert.equal(roleFor(rows[1]!), "agent");
  });
  it("hides attention records and the current question without altering stored events", () => {
    const prompt = { id: "current", version: 2, question: "Continue?", options: ["Yes"], created_at: T(2) };
    const events = [
      event("attention", T(0)), event("attention_resolved", T(1)),
      event("waiting_input", T(2), { prompt_id: "current", prompt_version: 1 }),
      event("waiting_input", T(3), { prompt_id: "current", prompt_version: 2 }),
    ];
    assert.deepEqual(visibleTimeline(events, prompt), [events[2]]);
    assert.deepEqual(visibleTimeline(events, null), [events[2], events[3]]);
    assert.equal(events.length, 4);
    assert.deepEqual(buildTimeline(visibleTimeline(events.slice(0, 2), null)), []);
  });
  it("opens with a day separator and labels today and yesterday", () => {
    const now = new Date("2026-08-01T13:00:00.000Z");
    const items = buildTimeline([event("assistant_message", T(0), { text: "a" })], now);
    assert.equal(items[0]!.kind, "day");
    assert.equal(dayLabel(T(0), now), "Today");
    assert.equal(dayLabel("2026-07-31T12:00:00.000Z", now), "Yesterday");
  });

  it("groups consecutive same-sender bubbles and tails only the last", () => {
    const items = buildTimeline([
      event("assistant_message", T(0), { text: "one" }),
      event("assistant_message", T(1), { text: "two" }),
      event("user_message", T(2), { text: "reply" }),
    ]);
    const bubbles = items.filter((i) => i.kind === "event") as Extract<typeof items[number], { kind: "event" }>[];
    assert.deepEqual(bubbles.map((b) => [b.role, b.startsGroup, b.endsGroup]), [
      ["agent", true, false],
      ["agent", false, true],
      ["you", true, true],
    ]);
  });

  it("breaks a group when the gap exceeds five minutes", () => {
    const items = buildTimeline([
      event("assistant_message", T(0), { text: "one" }),
      event("assistant_message", T(30), { text: "much later" }),
    ]);
    const bubbles = items.filter((i) => i.kind === "event") as Extract<typeof items[number], { kind: "event" }>[];
    assert.ok(bubbles.every((b) => b.startsGroup && b.endsGroup));
  });

  // This collapse is what physically stops attention from drowning in noise.
  it("collapses a run of three or more status events", () => {
    const items = buildTimeline([
      event("progress", T(0)), event("progress", T(1)), event("progress", T(2)), event("progress", T(3)),
      event("assistant_message", T(4), { text: "done" }),
    ]);
    const run = items.find((i) => i.kind === "run") as Extract<typeof items[number], { kind: "run" }> | undefined;
    assert.ok(run, "expected a collapsed run");
    assert.equal(run!.events.length, 4);
  });

  it("leaves short runs inline", () => {
    const items = buildTimeline([
      event("progress", T(0)), event("progress", T(1)),
      event("assistant_message", T(2), { text: "done" }),
    ]);
    assert.equal(items.find((i) => i.kind === "run"), undefined);
  });

  // Live progress must stay readable while you are watching it happen.
  it("keeps a trailing run expanded", () => {
    const items = buildTimeline([
      event("assistant_message", T(0), { text: "working" }),
      event("progress", T(1)), event("progress", T(2)), event("progress", T(3)), event("progress", T(4)),
    ]);
    assert.equal(items.find((i) => i.kind === "run"), undefined);
  });

  it("never collapses attention or a prompt into a run", () => {
    const items = buildTimeline([
      event("progress", T(0)), event("progress", T(1)),
      event("attention", T(2), { summary: "needs you" }),
      event("progress", T(3)), event("progress", T(4)), event("progress", T(5)), event("progress", T(6)),
      event("assistant_message", T(7), { text: "x" }),
    ]);
    const roles = items.filter((i) => i.kind === "event").map((i) => (i as { role: string }).role);
    assert.ok(roles.includes("attention"), "attention survived the collapse");
  });

  it("keeps resolved attention visible between runs without turning it into an alert", () => {
    const items = buildTimeline([
      event("progress", T(0)), event("progress", T(1)), event("progress", T(2)),
      event("attention_resolved", T(3)),
      event("progress", T(4)), event("progress", T(5)), event("progress", T(6)),
      event("assistant_message", T(7)),
    ]);
    const resolution = items.find((item) => item.kind === "event" && item.event.type === "attention_resolved");
    assert.ok(resolution && resolution.kind === "event");
    assert.equal(resolution.role, "lifecycle");
    assert.equal(items.filter((item) => item.kind === "run").length, 2);
  });
});

describe("time gaps", () => {
  it("labels a same-day pause of fifteen minutes or more", () => {
    const items = buildTimeline([
      event("assistant_message", T(0), { text: "a" }),
      event("assistant_message", T(10), { text: "b" }),
      event("assistant_message", T(30), { text: "c" }),
    ], new Date(T(59)));
    assert.deepEqual(items.map((item) => item.kind), ["day", "event", "event", "time", "event"]);
  });
});

describe("listTime", () => {
  const now = new Date("2026-08-10T15:00:00.000Z");

  it("is empty for a missing or unparseable time", () => {
    assert.equal(listTime(null, now), "");
    assert.equal(listTime("nope", now), "");
  });

  it("uses a clock time today, a weekday this week, a date beyond", () => {
    assert.match(listTime("2026-08-10T12:34:00.000Z", now), /\d{1,2}:\d{2}/);
    assert.equal(listTime("2026-08-07T12:00:00.000Z", now), new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(new Date("2026-08-07T12:00:00.000Z")));
    assert.doesNotMatch(listTime("2026-07-01T12:00:00.000Z", now), /:/);
  });
});

describe("important messages", () => {
  // 2026-12-15: an important message stayed red for good; nothing could end it.
  it("settles only with an explicit acknowledgement or a resolved notice", () => {
    const important = event("assistant_message", T(0), { text: "Read this first", important: true });
    const notice = event("assistant_message", T(1), { text: "Disk nearly full", severity: "critical", notice_id: "n1" });
    const plain = event("assistant_message", T(2), { text: "Routine" });
    const reply = event("user_message", T(3), { text: "Seen" });
    assert.equal(isImportant(important), true);
    assert.equal(isImportant(notice), true);
    assert.equal(isImportant(plain), false);

    // Reading and replying acknowledge nothing.
    const before = settledImportant([important, notice, plain, reply]);
    assert.equal(before.acknowledged.size, 0);
    assert.equal(before.resolvedNotices.size, 0);

    const ack = event("important_acknowledged", T(4), { event_cursor: important.cursor });
    const resolved = event("attention_resolved", T(5), { notice_id: "n1" });
    const after = settledImportant([important, notice, plain, reply, ack, resolved]);
    assert.deepEqual([...after.acknowledged], [important.cursor]);
    assert.deepEqual([...after.resolvedNotices], ["n1"]);
  });

  it("never shows the acknowledgement receipt in the conversation", () => {
    const important = event("assistant_message", T(0), { text: "Read this first", important: true });
    const ack = event("important_acknowledged", T(1), { event_cursor: important.cursor });
    assert.deepEqual(visibleTimeline([important, ack], null), [important]);
  });
});
