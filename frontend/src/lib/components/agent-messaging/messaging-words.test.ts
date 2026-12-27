import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const modulePath: string = "./messaging-words.ts";
const textModule: string = "../../verdict/verdict.ts";
const words = (await import(modulePath)) as typeof import("./messaging-words");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

const message = (over: Record<string, unknown> = {}) => ({ id: "m1", conversation_id: "c1", sequence: 1, kind: "message", status: "completed", last_error_code: null, redrive_of_message_id: null, created_at: "2026-10-09T10:00:00Z", sender: { id: "a", name: "Ada" }, target: { id: "b", name: "Therese" }, ...over }) as never;

describe("why a message is where it is", () => {
  it("is a failure only once the message has settled badly", () => {
    for (const status of ["dead", "ambiguous", "expired"]) assert.equal(words.deliveryNote(message({ status, last_error_code: "relay_instance_lost" }))?.failed, true, status);
    for (const status of ["queued", "leased", "batched"]) assert.equal(words.deliveryNote(message({ status, last_error_code: "relay_instance_lost" }))?.failed, false, status);
    assert.equal(words.deliveryNote(message({ status: "dead", last_error_code: "native_transcript_missing" }))?.text, "the agent's session is gone");
    assert.equal(words.deliveryNote(message({ status: "queued", last_error_code: "fresh_start_waiting_idle" }))?.text, "waits for the agent to be idle");
  });
  it("keeps an unknown code readable after a failure and calm while it is tried again", () => {
    assert.deepEqual(words.deliveryNote(message({ status: "dead", last_error_code: "receiver_gone" })), { text: "receiver_gone", failed: true });
    assert.deepEqual(words.deliveryNote(message({ status: "queued", last_error_code: "receiver_gone" })), { text: "tried again after a failed attempt", failed: false });
  });
  it("says nothing about an old error of a message that arrived", () => {
    assert.equal(words.deliveryNote(message({ status: "completed", last_error_code: "relay_instance_lost" })), null);
    assert.equal(words.deliveryNote(message({ status: "queued" })), null);
  });
});

describe("message states", () => {
  it("never calls a queued message delivered and never shows a raw code for a known status", () => {
    assert.equal(words.messageState(message({ status: "queued" })).group, "moving");
    assert.equal(words.messageState(message({ status: "batched" })).group, "moving");
    for (const { value, label } of words.DELIVERY_FILTERS) assert.notEqual(value, label);
    assert.equal(words.messageState(message({ status: "someday" })).words, "someday");
  });
  it("puts what needs the operator first, then what is stuck, then what moves, newest first", () => {
    const list = [
      message({ id: "done", created_at: "2026-10-09T12:00:00Z" }), message({ id: "moving", status: "queued", created_at: "2026-10-09T11:00:00Z" }),
      message({ id: "old", status: "dead", created_at: "2026-10-08T10:00:00Z" }), message({ id: "new", status: "expired", created_at: "2026-10-09T09:00:00Z" }),
      message({ id: "needs", status: "dead", needs_fresh_start: true, created_at: "2026-10-01T10:00:00Z" }),
    ];
    assert.deepEqual(words.sortDeliveries(list).map((item) => item.id), ["needs", "new", "old", "moving", "done"]);
  });
  it("treats a failed message that was sent again as settled", () => {
    const list = [message({ id: "first", status: "dead" }), message({ id: "second", status: "queued", redrive_of_message_id: "first" })];
    assert.deepEqual(words.conversationMarks(list).get("c1"), { needs: 0, failed: 0, moving: 1 });
    assert.equal(words.messageState(list[0]!, words.resentIds(list)).note, "sent again");
  });
  it("shows the task result only as the agent's own report", () => {
    assert.equal(words.taskReport(message()), null);
    assert.deepEqual(words.taskReport(message({ kind: "request" })), { words: "None reported", summary: null });
    assert.deepEqual(words.taskReport(message({ work_kind: "task", task_results: [{ task_result: { status: "blocked", summary: "" } }, { task_result: { status: "succeeded", summary: "suite passed" } }] })), { words: "Succeeded", summary: "suite passed" });
  });
  it("previews text on one line without its markdown", () => {
    assert.equal(words.firstWords("## Plan\n\n- **Merge** `main`\n- see [the notes](https://example.test)"), "Plan Merge main see the notes");
    assert.equal(words.firstWords("abcdef", 3), "abc…");
  });
});

describe("conversations and agents", () => {
  it("say only what differs from normal", () => {
    assert.deepEqual(words.conversationState("open", undefined), { dot: null, words: null });
    assert.deepEqual(words.conversationState("active", undefined), { dot: null, words: null });
    assert.deepEqual(words.conversationState("open", { needs: 0, failed: 2, moving: 1 }), { dot: "failed", words: "2 not delivered" });
    assert.deepEqual(words.conversationState("canceled", { needs: 0, failed: 2, moving: 0 }), { dot: null, words: "Canceled" });
    // Work that waits for an approval is what the operator can do something about; it outranks everything else.
    assert.deepEqual(words.conversationState("canceled", { needs: 1, failed: 2, moving: 1 }), { dot: "attention", words: "1 task needs you" });
  });
  it("name the server and fall back from name to alias to address", () => {
    assert.equal(words.routeLabel({ id: words.SERVER_ADDRESS_ID, address: words.SERVER_TOPIC }), "Server");
    assert.equal(words.routeLabel({ alias: "agent:review", address: "agent:x" }), "agent:review");
    assert.equal(words.routeLabel(undefined), "unknown");
  });
  it("say why an agent cannot be reached before what its session does", () => {
    assert.deepEqual(words.presenceState({ enabled: true, presence: "listening" } as never, "Not reachable: engine is off for this host"), { dot: "off", words: "Not reachable", note: "engine is off for this host" });
    assert.equal(words.presenceState({ enabled: true, presence: "listening", receiver: { state: "verifying" } } as never, null).words, "Connecting");
    assert.equal(words.presenceState({ enabled: false, presence: "listening" } as never, null).words, "Switched off");
    assert.equal(words.presenceState({ enabled: true } as never, null).words, "State unknown");
  });
});

describe("what agents can follow", () => {
  const groups = [{ id: "g", slug: "release", title: "Release review", description: null, topic: "group:release", member_count: 2 }] as never;
  const follow = (topic: string, id: string) => ({ topic, subscriber_address_id: id, subscriber_address: `agent:${id}`, subscriber_engine: "codex", created_at: "2026-10-09T10:00:00Z" });
  const list = words.audiences(groups, [follow("group:release", "a"), follow("agent:b", "a"), follow("agent:b", "c")] as never, (id) => id.toUpperCase());
  it("lists groups, the server and every followed agent once", () => {
    assert.deepEqual(list.map((item) => [item.kind, item.name, item.count]), [["group", "Release review", 2], ["server", "Updates from the server", 0], ["agent", "Updates from B", 2]]);
    assert.equal(words.matchesAudience(list[2]!, "c"), true);
  });
  it("derives a valid short name from a title", () => {
    assert.equal(words.slugOf("  Release Review: Überblick! "), "release-review-uberblick");
    assert.equal(words.validSlug(words.slugOf("Release review")), true);
    assert.equal(words.validSlug("Release"), false);
  });
});

describe("messaging verdict", () => {
  const state = (over: Record<string, unknown> = {}) => ({ enabled: true, addresses: 8, live_addresses: 4, needs_fresh_start: 0, messages: { queued: 3, leased: 1, accepted: 2, reboot_hold: 1, dead: 14, ambiguous: 3 }, ...over }) as never;
  it("puts the work only an operator can release first, with a link to exactly that work", () => {
    const verdict = words.messagingVerdict(state({ needs_fresh_start: 2 }))!;
    assert.equal(verdictText(verdict), "2 tasks wait for a fresh-start approval · Review them · 5 on the way · 4 of 8 agents listening");
    assert.equal(verdict.parts[0]!.href, "/agent-messaging?view=deliveries&needs=fresh_start");
    assert.match(verdictText(words.messagingVerdict(state({ needs_fresh_start: 1 }))!), /^1 task waits for a fresh-start approval · Review it/);
  });
  it("counts neither retained failures nor what an agent already works on as on the way", () => {
    assert.equal(verdictText(words.messagingVerdict(state())!), "5 messages on the way · 4 of 8 agents listening");
    assert.equal(words.messagingVerdict(state({ in_flight: 2, messages: { queued: 0, leased: 0, accepted: 2, dead: 14, ambiguous: 3 } }))!.lead.text, "No message is waiting");
  });
  it("reads an older server without the reboot count and stays silent while the module is off", () => {
    assert.match(verdictText(words.messagingVerdict(state({ messages: { queued: 1, leased: 1, accepted: 0, dead: 0, ambiguous: 0 } }))!), /^2 messages on the way/);
    assert.equal(words.messagingVerdict(state({ enabled: false })), null);
  });
});
