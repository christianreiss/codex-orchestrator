import assert from "node:assert/strict";
import { describe, it } from "node:test";
const presentationModule: string = "./presentation.ts";
const { needsYou, proposalExpired, timeline, turns, turnMeta, reasonText, noticeText, phaseOf, stateCaption, outcomeOf, previewOf, runSummary, retryText, isLive, LEGACY_STEP } =
  (await import(presentationModule)) as typeof import("./presentation");

const ev = (id: number, kind: string, body: Record<string, unknown>, runId: string | null = "run") => ({ id, kind, runId, createdAt: "2026-11-29T12:00:00Z", body });

describe("Chatty timeline", () => {
  it("collapses steps of one run and never shows a legacy raw tool name", () => {
    const items = timeline([
      ev(1, "user", { text: "Switch web01 to Claude only" }),
      ev(2, "status", { text: "tool_describe" }),
      ev(3, "status", { text: "Read host", activity: { kind: "read", label: "Read host web01.example.org" } }),
      ev(4, "status", { text: "Host not found", error: true }),
      ev(5, "answer", { text: "Done." }),
    ]);
    assert.deepEqual(items.map((i) => i.type), ["message", "activity", "message"]);
    const run = items[1] as Extract<(typeof items)[number], { type: "activity" }>;
    assert.deepEqual(run.steps.map((s) => s.label), [LEGACY_STEP, "Read host web01.example.org", "Problem: Host not found"]);
    assert.equal(run.steps[2]!.tone, "error");
    assert.equal(runSummary(run.steps), "Looked up 2 things · 1 step failed");
    for (const step of run.steps) assert.doesNotMatch(step.label, /\b[a-z]+_[a-z_]+\b/);
  });
  it("attaches receipts to their change card and keeps terminal states as notices", () => {
    const items = timeline([
      ev(1, "action", { id: "a1", status: "pending", description: "Set the engines" }),
      ev(2, "result", { id: "a1", status: "approved" }),
      ev(3, "result", { id: "a1", status: "succeeded", outcome: "applied", summary: ["Codex removed from web01"] }),
      ev(4, "result", { id: "gone", status: "failed" }),
      ev(5, "status", { status: "cancelled", text: "Stopped." }),
    ]);
    assert.deepEqual(items.map((i) => i.type), ["action", "result", "notice"]);
    const card = items[0] as Extract<(typeof items)[number], { type: "action" }>;
    assert.equal(outcomeOf(card.results)?.outcome, "applied");
    assert.equal(outcomeOf([ev(9, "result", { status: "failed" })])?.outcome, "refused");
    assert.equal((items[2] as { tone: string }).tone, "muted");
  });
  it("falls back to the human description for previews an older API did not build", () => {
    const legacy = previewOf(ev(1, "action", { id: "a", description: "Set vip for one host.", arguments: { id: 8 } }));
    assert.equal(legacy.title, "Set vip for one host.");
    assert.equal(legacy.legacy, true);
    assert.deepEqual(legacy.changes, []);
  });
  it("derives phase and captions, also from an older API", () => {
    assert.equal(phaseOf({ id: "r", status: "running", generation: 1, steps: 0 }), "thinking");
    assert.equal(phaseOf({ id: "r", status: "running", generation: 1, steps: 0, phase: "tool" }), "tool");
    assert.equal(phaseOf(null), null);
    assert.equal(stateCaption("waiting_confirmation", true), "Needs your OK");
    assert.equal(stateCaption(null, false), "Can't reach an AI");
    assert.equal(isLive("r", { id: "r", status: "running", generation: 1, steps: 0 }), true);
    assert.equal(isLive("r", { id: "r", status: "waiting_confirmation", generation: 1, steps: 0 }), false);
  });
  it("retries the request of the answered run", () => {
    const events = [ev(1, "user", { text: "First" }, "r1"), ev(2, "question", { text: "Which?" }, "r1"), ev(3, "user", { text: "web01" }, "r1"), ev(4, "answer", { text: "Ok" }, "r1")];
    assert.equal(retryText(events, 4), "First");
    assert.equal(retryText(events, 99), null);
  });
});

describe("Chatty turns", () => {
  it("puts one run's steps, cards, notices and answer under one Chatty turn", () => {
    const events = [
      ev(1, "user", { text: "Switch web01" }, "r1"),
      ev(2, "status", { activity: { kind: "read", label: "Read host web01" }, engine: "codex" }, "r1"),
      ev(3, "action", { id: "a1", status: "pending" }, "r1"),
      ev(4, "answer", { text: "Done.", engine: "claude", fallback: true }, "r1"),
      ev(5, "user", { text: "Thanks" }, "r2"),
      ev(6, "status", { status: "failed", text: "Chatty request failed. Check availability and retry after inspecting completed receipts." }, "r2"),
    ];
    const result = turns(timeline(events));
    assert.deepEqual(result.map((t) => t.type), ["user", "chatty", "user", "chatty"]);
    const first = result[1] as Extract<(typeof result)[number], { type: "chatty" }>;
    assert.deepEqual(first.items.map((i) => i.type), ["activity", "action", "message"]);
    assert.deepEqual(turnMeta(first, events), { createdAt: "2026-11-29T12:00:00Z", engine: "claude", fallback: true });
    const failed = (result[3] as Extract<(typeof result)[number], { type: "chatty" }>).items[0] as { text: string };
    assert.doesNotMatch(failed.text, /receipts|availability/);
  });
  it("words unavailability reasons and terminal notices for people", () => {
    assert.equal(reasonText("runner_unavailable"), "the AI runner is not reachable");
    assert.equal(reasonText("something_new"), "something new");
    assert.equal(reasonText(null), "");
    assert.equal(noticeText("A server message."), "A server message.");
    const failed = "Chatty request failed. Check availability and retry after inspecting completed receipts.";
    assert.match(noticeText(failed, true), /Changes I already made/);
    assert.equal(noticeText(failed, false), "I couldn't finish this request. Nothing was changed.");
    const run = (status: string) => timeline([
      { id: 1, kind: "action", runId: "r", createdAt: "2026-11-29T12:00:00Z", body: { id: "a", status: "pending" } },
      { id: 2, kind: "result", runId: "r", createdAt: "2026-11-29T12:00:01Z", body: { id: "a", status } },
      { id: 3, kind: "status", runId: "r", createdAt: "2026-11-29T12:00:02Z", body: { status: "failed", text: failed } },
    ] as never).at(-1) as { text: string };
    assert.match(run("succeeded").text, /Changes I already made/);
    assert.equal(run("failed").text, "I couldn't finish this request. Nothing was changed.");
    // Only an unknown outcome: never "Changes I already made", never "Nothing was changed".
    assert.doesNotMatch(run("unknown").text, /already made|Nothing was changed/);
    assert.match(run("unknown").text, /can't tell whether the change/);
  });
});

describe("needsYou: one rule for the Current row, the header and the launcher", () => {
  it("counts a question and a live proposal, never an expired one or a running request", () => {
    assert.equal(needsYou("waiting_input"), true);
    assert.equal(needsYou("waiting_input", true), true);
    assert.equal(needsYou("waiting_confirmation"), true);
    assert.equal(needsYou("waiting_confirmation", true), false);
    for (const phase of ["queued", "thinking", "tool", null] as const) assert.equal(needsYou(phase), false, String(phase));
  });
  it("finds an expired proposal from the events, as the panel does", () => {
    const active = { id: "run", status: "waiting_confirmation", phase: "waiting_confirmation", pending_action_id: "a1", generation: 1, steps: 0 } as never;
    const events = [ev(1, "action", { id: "a1", status: "pending", description: "Set the engines", expires_at: "2026-11-29T12:05:00Z" })] as never;
    assert.equal(proposalExpired(events, active, Date.parse("2026-11-29T12:04:00Z")), false);
    assert.equal(proposalExpired(events, active, Date.parse("2026-11-29T12:06:00Z")), true);
    assert.equal(proposalExpired([], active, Date.now()), false);
  });
});
