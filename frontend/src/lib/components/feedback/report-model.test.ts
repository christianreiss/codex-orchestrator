import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FeedbackItem } from "../../api/feedback";

// See format.test.ts: node --test needs the ".ts" extension at runtime.
const modulePath: string = "./report-model.ts";
const { feedbackRow } = (await import(modulePath)) as typeof import("./report-model");

function report(changes: Partial<FeedbackItem> = {}): FeedbackItem {
  return {
    id: "fb-1", type: "bug", title: "Wrapper hangs", component: "wrapper", priority: "high", status: "open",
    version: 1, source: {}, deployment: "unknown", deployment_ref: null, duplicate_of: null, claim_owner: null,
    claim_expires_at: null, created_at: "2026-10-19T09:00:00.000Z", updated_at: "2026-10-19T11:00:00.000Z",
    ...changes,
  };
}

describe("feedbackRow", () => {
  it("ages a report from its creation time, not its last update", () => {
    assert.equal(feedbackRow(report()).created, "2026-10-19T09:00:00.000Z");
  });

  it("keeps meta as plain text so the relative time is rendered by the Timestamp component", () => {
    const row = feedbackRow(report());
    assert.equal(row.meta, "wrapper");
    assert.doesNotMatch(row.meta ?? "", /[<>$]/);
  });

  it("passes a missing or invalid creation time through for Timestamp to show as unknown", () => {
    assert.equal(feedbackRow(report({ created_at: "" })).created, "");
    assert.equal(feedbackRow(report({ created_at: "not-a-date" })).created, "not-a-date");
  });

  it("maps priority, type and status to badges and the claim owner to the note", () => {
    const row = feedbackRow(report({ priority: "critical", status: "resolved", claim_owner: { kind: "system" } }));
    assert.deepEqual(row.badges.map((b) => [b.label, b.variant]), [["critical", "destructive"], ["bug", undefined], ["resolved", "success"]]);
    assert.equal(row.note, "System");
  });

  it("shows priority only when it is high or critical", () => {
    assert.deepEqual(feedbackRow(report({ priority: "normal" })).badges.map((b) => b.label), ["bug", "open"]);
    assert.deepEqual(feedbackRow(report({ priority: "low" })).badges.map((b) => b.label), ["bug", "open"]);
    assert.deepEqual(feedbackRow(report({ priority: "high" })).badges.map((b) => b.label), ["high", "bug", "open"]);
  });

  it("keeps version, review and delivery states off the row unless the operator must act", () => {
    const pipeline = (delivery_state: string) =>
      ({ version_state: "old_version", review_state: "needs_retest", delivery_state }) as unknown as FeedbackItem["pipeline"];
    const labels = (state: string) => feedbackRow(report({ priority: "normal", pipeline: pipeline(state) })).badges.map((b) => b.label);
    for (const quiet of ["local", "pending", "sent"]) assert.deepEqual(labels(quiet), ["bug", "open"]);
    assert.deepEqual(labels("uncertain"), ["bug", "Needs reconcile", "open"]);
    assert.deepEqual(labels("failed"), ["bug", "Check failed", "open"]);
  });
});
