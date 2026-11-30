/**
 * Port of Android DeliveryMergeTest.kt: the S6 server delivery and the local
 * states. The 0.x receipt fallback (receiptIndex) is not ported on purpose
 * (PLAN §0.3): without a server delivery and without a local state the
 * delivery is unknown.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { EventRow } from "../portal/types";
import type { DeliveryKind, DeliveryView } from "./types";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const fixturesModule: string = "./test-fixtures.ts";
const deliveryModule: string = "./delivery.ts";
const { NOW, at } = (await import(fixturesModule)) as typeof import("./test-fixtures");
const { alwaysLabelled, deliveryIndex, locallyFailed, mergeDelivery, serverDelivery, terminal, withdrawable } = (await import(deliveryModule)) as typeof import("./delivery");

const view = (state: string, extra: Partial<DeliveryView> = {}): DeliveryView => ({
  state, reason: null, attempts: 0, max_attempts: 12, retry_at: null, waiting_for_receiver: false,
  accepted_at: null, read_at: null, processing_at: null, replied_at: null, updated_at: at(NOW), ...extra,
});
const event = (type: string, payload: Record<string, unknown>, cursor = 1): EventRow =>
  ({ cursor, session_id: "a", type, source: "portal", payload, created_at: at(NOW) });

const ALL: DeliveryKind[] = ["sending", "not_sent", "queued", "waiting", "delivering", "retrying", "delivered", "read", "working", "replied", "withdrawn", "expired", "failed"];

describe("own message delivery", () => {
  it("lets the server win and finds it by message or client id", () => {
    const events = [
      event("user_message", { message_id: "m1", client_message_id: "c1", text: "hi", delivery: view("delivered", { accepted_at: at(NOW - 5_000), updated_at: at(NOW - 5_000) }) }),
      event("message_read", { message_id: "m1" }, 2),
    ];
    const server = deliveryIndex(events, [{ message_id: null, client_message_id: "c2", delivery: view("read", { read_at: at(NOW - 1_000), updated_at: at(NOW - 1_000) }) }]);
    // The receipt event says "read" for m1; the server's state is what counts.
    const first = mergeDelivery("m1", "c1", server)!;
    assert.equal(first.kind, "delivered");
    assert.equal(first.since, NOW - 5_000);
    assert.equal(mergeDelivery(null, "c1", server)?.kind, "delivered");
    // A bubble still in flight shows the server's state once the server has it.
    const local = mergeDelivery(null, "c2", server, { state: "in_flight" })!;
    assert.equal(local.kind, "read");
    assert.equal(local.since, NOW - 1_000);
  });

  it("keeps the newest update between embedded and page deliveries; unknown states never show", () => {
    const embedded = (state: string, updated: number) => [event("user_message", { message_id: "m", delivery: view(state, { updated_at: at(updated) }) })];
    const listed = (state: string, updated: number) => [{ message_id: "m", client_message_id: null, delivery: view(state, { updated_at: at(updated), replied_at: at(updated) }) }];
    assert.equal(deliveryIndex(embedded("queued", NOW - 9_000), listed("replied", NOW)).get("m")?.state, "replied");
    assert.equal(deliveryIndex(embedded("working", NOW), listed("queued", NOW - 9_000)).get("m")?.state, "working");
    assert.equal(deliveryIndex(embedded("working", NOW), listed("replied", NOW)).get("m")?.state, "replied", "ties go to the page's list");
    const unknown = deliveryIndex(embedded("teleported", NOW), null);
    assert.equal(unknown.size, 0);
    assert.equal(mergeDelivery("m", null, unknown, { state: "in_flight" })?.kind, "sending");
    assert.equal(serverDelivery(view("teleported")), null);
    assert.equal(deliveryIndex([event("user_message", { message_id: "m", delivery: "broken" })]).size, 0);
  });

  it("keeps server reasons, attempts and retry times", () => {
    const retrying = serverDelivery(view("retrying", { reason: "busy", attempts: 2, retry_at: at(NOW + 30_000), updated_at: at(NOW) }));
    assert.deepEqual(retrying, { kind: "retrying", reason: "busy", attempts: 2, retryAt: NOW + 30_000, since: NOW });
    const waiting = serverDelivery(view("waiting", { reason: "receiver_not_ready" }))!;
    assert.equal(waiting.kind, "waiting");
    assert.equal(waiting.reason, "receiver_not_ready");
    const failed = serverDelivery(view("failed", { reason: "attempts_exhausted" }))!;
    assert.ok(alwaysLabelled(failed.kind) && terminal(failed.kind) && !withdrawable(failed.kind));
    assert.equal(serverDelivery(view("working", { processing_at: at(NOW - 7_000) }))!.since, NOW - 7_000);
    assert.equal(serverDelivery(view("replied", { replied_at: at(NOW - 3_000) }))!.since, NOW - 3_000);
  });

  it("covers only what the server has not confirmed locally, and nothing else", () => {
    assert.deepEqual(mergeDelivery(null, "c", new Map(), { state: "in_flight" }), { kind: "sending", reason: null, attempts: 0, retryAt: null, since: null });
    const rejected = mergeDelivery(null, "c", new Map(), { state: "rejected", code: "agent_offline" })!;
    assert.deepEqual(rejected, { kind: "not_sent", reason: "agent_offline", attempts: 0, retryAt: null, since: null });
    assert.ok(locallyFailed(rejected.kind) && alwaysLabelled(rejected.kind));
    assert.equal(locallyFailed("sending"), false);
    // No receipt reconstruction: transcript receipts alone give no state.
    assert.equal(mergeDelivery("m", null, deliveryIndex([event("message_accepted", { message_id: "m" })])), null);
    assert.equal(mergeDelivery(null, null, new Map()), null);
  });

  it("offers withdraw only while the server still holds the message", () => {
    assert.deepEqual(ALL.filter(withdrawable), ["queued", "waiting", "retrying"]);
    assert.deepEqual(ALL.filter(alwaysLabelled), ["not_sent", "withdrawn", "expired", "failed"]);
    assert.deepEqual(ALL.filter(terminal), ["not_sent", "replied", "withdrawn", "expired", "failed"]);
  });
});
