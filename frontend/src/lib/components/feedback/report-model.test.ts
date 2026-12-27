import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FeedbackItem } from "../../api/feedback";

// See format.test.ts: node --test needs the ".ts" extension at runtime.
const modulePath: string = "./report-model.ts";
const { actorLabel, eventLine, feedbackRow, feedbackVerdict, reportFields } = (await import(modulePath)) as typeof import("./report-model");

function report(changes: Partial<FeedbackItem> = {}): FeedbackItem {
  return {
    id: "fb-1", type: "bug", title: "Wrapper hangs", component: "wrapper", priority: "high", status: "open",
    version: 1, source: {}, deployment: "unknown", deployment_ref: null, duplicate_of: null, claim_owner: null,
    claim_expires_at: null, created_at: "2026-10-19T09:00:00.000Z", updated_at: "2026-10-19T11:00:00.000Z",
    ...changes,
  };
}
const words = (changes: Partial<FeedbackItem> = {}) => feedbackRow(report(changes)).facts.map((fact) => fact.label);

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

  it("shows priority only when it is high or critical", () => {
    assert.deepEqual(words({ priority: "normal" }), ["Bug"]);
    assert.deepEqual(words({ priority: "low" }), ["Bug"]);
    assert.deepEqual(words({ priority: "high" }), ["High priority", "Bug"]);
    assert.deepEqual(feedbackRow(report({ priority: "critical" })).facts, [{ label: "Critical", strong: true }, { label: "Bug" }]);
  });

  it("says where a report stands only when it does not simply wait its turn", () => {
    const state = (changes: Partial<FeedbackItem>) => feedbackRow(report(changes)).state;
    assert.equal(state({ status: "open" }), undefined);
    assert.deepEqual(state({ status: "blocked" }), { label: "Needs a decision", dot: "attention" });
    assert.deepEqual(state({ status: "in_progress" }), { label: "In progress", dot: "working" });
    for (const [status, label] of [["resolved", "Resolved"], ["dismissed", "Dismissed"], ["duplicate", "Duplicate"]] as const) assert.deepEqual(state({ status }), { label });
  });

  it("keeps version, review and delivery states off the row unless a publication went wrong, and that stays plain", () => {
    const pipeline = (delivery_state: string) =>
      ({ version_state: "old_version", review_state: "needs_retest", delivery_state }) as unknown as FeedbackItem["pipeline"];
    const row = (state: string) => feedbackRow(report({ priority: "normal", pipeline: pipeline(state) }));
    for (const quiet of ["local", "pending", "sent"]) {
      assert.deepEqual(row(quiet).facts.map((fact) => fact.label), ["Bug"]);
      assert.equal(row(quiet).state, undefined);
    }
    assert.deepEqual(row("uncertain").state, { label: "Publication unclear" });
    assert.deepEqual(row("failed").state, { label: "Publication failed" });
  });

  it("names who works on it", () => {
    assert.equal(feedbackRow(report({ claim_owner: { kind: "system" } })).note, "The orchestrator");
    assert.equal(feedbackRow(report()).note, undefined);
  });
});

describe("actorLabel", () => {
  const names = { host: (id: string) => (id === "3" ? "forge.example.net" : undefined), me: "1" };
  it("puts people, agents and hosts into words", () => {
    assert.equal(actorLabel({ admin_user_id: 1 }, names), "You");
    assert.equal(actorLabel({ admin_user_id: 4 }, names), "Admin #4");
    assert.equal(actorLabel({ engine: "claude", host_id: 3 }, names), "Claude on forge.example.net");
    assert.equal(actorLabel({ engine: "codex", host_id: 9 }, names), "Codex on host #9");
    assert.equal(actorLabel({ agent_uuid: "a" }, names), "An agent");
    assert.equal(actorLabel(null, names), "Nobody");
  });
});

describe("feedbackVerdict", () => {
  it("asks for a decision only from somebody who can take it (D-8)", () => {
    const summary = { open: 3, in_progress: 1, blocked: 2 };
    assert.deepEqual(feedbackVerdict(summary, true).lead, { text: "2 reports need a decision", tone: "warning" });
    assert.deepEqual(feedbackVerdict(summary, true).parts.map((part) => part.text), ["1 in progress"]);
    const reader = feedbackVerdict(summary, false);
    assert.equal(reader.lead.calm, true);
    assert.deepEqual(reader.parts, [{ text: "2 wait for a decision", tone: "muted" }, { text: "1 in progress", tone: "muted" }]);
  });

  it("is silent when nothing waits and nobody works", () => {
    const quiet = feedbackVerdict({ in_progress: 0, blocked: 0 }, true);
    assert.equal(quiet.lead.calm, true);
    assert.deepEqual(quiet.parts, []);
  });
});

describe("reportFields", () => {
  it("orders the evidence for reading and leaves out what the page says elsewhere", () => {
    const fields = reportFields({ title: "T", type: "bug", versions: "1.1", expected: "works", description: "It hangs", retest: { endpoint: "health", pointer: "/ok", equals: true }, custom_note: "x", actual: "" });
    assert.deepEqual(fields.map((field) => [field.key, field.label]), [["description", ""], ["expected", "What should happen"], ["versions", "Versions"], ["retest", "Automatic retest"], ["custom_note", "Custom note"]]);
    assert.match(fields[3]!.text, /"pointer": "\/ok"/);
  });
});

describe("eventLine", () => {
  const line = (action: string, detail: Record<string, unknown> = {}) => eventLine({ action, detail });
  it("says what was done and keeps the words left with it", () => {
    assert.deepEqual(line("submitted", { report: {} }), { text: "reported it", body: "", routine: false });
    assert.deepEqual(line("updated", { note: "Seen again" }), { text: "added a note", body: "Seen again", routine: false });
    assert.deepEqual(line("updated", { status: "blocked", reason: "Which one?" }), { text: "asked for a decision", body: "Which one?", routine: false });
    assert.equal(line("updated", { deployment: "deployed", deployment_ref: "v1" }).text, "marked the fix as deployed (v1)");
    assert.equal(line("updated", { deployment: "not_deployed" }).text, "set the deployment to not deployed");
    assert.equal(line("updated", { title: "New", type: "bug", priority: "low" }).text, "changed the title, type and priority");
  });
  it("marks a claim renewal as routine and still says something about an unknown action", () => {
    assert.equal(line("claim_renewed").routine, true);
    assert.equal(line("github_published").text, "github published");
  });
});
