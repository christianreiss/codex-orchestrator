import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./delivery-notes.ts";
const { deliveryErrorNote, conversationNote } = (await import(modulePath)) as typeof import("./delivery-notes");

describe("delivery notes", () => {
  it("is red only for settled failures", () => {
    assert.deepEqual(deliveryErrorNote("dead", "native_transcript_missing"), { text: "Transcript missing: approve a fresh start or redrive", tone: "failed" });
    assert.equal(deliveryErrorNote("ambiguous", "relay_instance_lost")?.tone, "failed");
  });
  it("words the codes a waiting message carries, without red", () => {
    assert.deepEqual(deliveryErrorNote("queued", "fresh_start_waiting_idle"), { text: "Waits for the agent to be idle", tone: "waiting" });
    assert.equal(deliveryErrorNote("queued", "session_holder_lost")?.tone, "waiting");
    assert.equal(deliveryErrorNote("queued", "something_new")?.tone, "waiting");
  });
  it("says nothing without a code or after completion", () => {
    assert.equal(deliveryErrorNote("queued", null), null);
    assert.equal(deliveryErrorNote("completed", "relay_instance_lost"), null);
  });
  it("notes only canceled conversations", () => {
    assert.equal(conversationNote("canceled"), "Canceled");
    assert.equal(conversationNote("open"), null);
    assert.equal(conversationNote("active"), null);
  });
});
