import assert from "node:assert/strict";
import { describe, it } from "node:test";

const eventsModule: string = "./project-events.ts";
const { eventSentence, plainEvent, recordedName } = (await import(eventsModule)) as typeof import("./project-events");

const names = { card: (id: string) => (id === "c1" ? "#31 Rotate the staging signing keys" : undefined), lane: (key: string) => (key === "review" ? "Review" : undefined) };
const say = (event: Parameters<typeof eventSentence>[0]) => plainEvent(eventSentence(event, names));

describe("a project's event log in words", () => {
  it("names the thing that changed by what the payload calls it", () => {
    assert.equal(say({ eventType: "note", action: "update", payloadJson: { header: "Cutover plan" } }), "Note Cutover plan updated");
    assert.equal(say({ eventType: "file", action: "create", payloadJson: { stored_name: "docs/rollout.md" } }), "File docs/rollout.md added");
    assert.equal(say({ eventType: "feedback", action: "create", payloadJson: { title: "Refund fails" } }), "Report Refund fails added");
    assert.equal(say({ eventType: "todo", action: "updated", entityId: 1, payloadJson: { done: false } }), "To-do #1 updated");
    assert.equal(say({ eventType: "note", action: "delete", entityId: 4, payloadJson: { id: 4 } }), "Note deleted");
    assert.equal(say({ eventType: "project", action: "unarchive", payloadJson: null }), "Project reopened");
  });

  it("links the card of a board event and names the lane it moved to", () => {
    const parts = eventSentence({ eventType: "board", action: "card.moved", entityType: "card", entityId: "c1", cardId: "c1", payloadJson: { from: "coding", to: "review" } }, names);
    assert.deepEqual(parts, [{ text: "#31 Rotate the staging signing keys", card: "c1" }, " moved to ", "Review"]);
    assert.equal(say({ eventType: "board", action: "question.created", entityType: "question", entityId: "q1", cardId: "c1", payloadJson: {} }), "Question asked on #31 Rotate the staging signing keys");
    assert.equal(say({ eventType: "board", action: "question.created", entityType: "question", entityId: "q1", payloadJson: {} }), "Question asked");
    assert.equal(say({ eventType: "board", action: "claim.expired", cardId: "gone", payloadJson: {} }), "The lease on a card lapsed");
  });

  it("reads the first board's events the same way", () => {
    assert.equal(say({ eventType: "card", action: "move", entityType: "card", entityId: "old", payloadJson: { card_number: 7, title: "Old card", to: "review" } }), "#7 Old card moved to Review");
  });

  it("keeps an event it does not know readable and always knows its recorded name", () => {
    const unknown = { eventType: "slop_job", action: "run_completed", payloadJson: {} };
    assert.equal(say(unknown), "Slop job run completed");
    assert.equal(recordedName(unknown), "slop_job.run_completed");
    assert.equal(recordedName({ eventType: "board", action: "card.moved" }), "card.moved");
    assert.equal(recordedName({ eventType: "todo", action: "updated" }), "todo.updated");
  });
});
