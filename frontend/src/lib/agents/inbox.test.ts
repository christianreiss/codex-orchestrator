/**
 * Port of Android InboxBuilderTest.kt with S5-shaped rows. Approvals, sign-ins
 * and unknown starts are not in the web Needs you (PLAN §6 decision 2), and the
 * client derivation from prompts, notices and attention is gone (PLAN §0.3):
 * the inverse cases below hold that.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { AgentSessionRow } from "../api/agentSessions";
import type { ChatRoom } from "../api/roomChats";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const fixturesModule: string = "./test-fixtures.ts";
const inboxModule: string = "./inbox.ts";
const { NOW, at, agent, holdingReceiver, host, remote } = (await import(fixturesModule)) as typeof import("./test-fixtures");
const { buildInbox, countNeedsOperator, inlineChoices, needsOperatorListed, needsPaneText } = (await import(inboxModule)) as typeof import("./inbox");
const daemonModule: string = "./daemon.ts";
const { joinDaemon } = (await import(daemonModule)) as typeof import("./daemon");
type Model = ReturnType<typeof buildInbox>;
type Need = Extract<Model["needsYou"][number], { type: "agent" }>;

const keys = (entries: { key: string }[]) => entries.map((e) => e.key);
const inbox = (...agents: AgentSessionRow[]) => buildInbox({ agents });
const question = (extra: Partial<NonNullable<AgentSessionRow["needs_operator"]>> = {}) =>
  ({ kind: "question", since: at(NOW - 60_000), summary: "Ship it?", prompt_id: "p1", prompt_version: 3, answer_mode: "both", choices: ["Yes", "No"], ...extra });
const room = (id: string, extra: Partial<ChatRoom> = {}): ChatRoom =>
  ({ id, kind: "conference", title: id, description: "", status: "open", created_at: at(NOW - 60_000), members: [], ...extra });

describe("agents inbox", () => {
  it("lists only live and sleeping agents across engines", () => {
    for (const engine of ["codex", "claude", "grok", "kimi"] as const) {
      for (const live of ["live", "sleeping", "offline", "ended", undefined]) {
        const model = inbox(agent("a", { engine, liveness: live }));
        const listed = live === "live" || live === "sleeping";
        assert.equal(model.working.length + model.ready.length, listed ? 1 : 0, `${engine}/${live}`);
      }
    }
    assert.equal(inbox(agent("a", { read_only: true })).ready.length, 0);
    assert.equal(inbox(agent("", {})).recent.length, 0, "rows without an id are skipped");
  });

  it("sorts live agents into Working and Ready by state, with Busy and Paused in Ready", () => {
    const model = inbox(
      agent("ready"),
      agent("working", { presence: "working" }),
      agent("busy", { presence: "idle", relay_ready: false, receiver: holdingReceiver }),
      agent("paused", { presence: "idle", relay_ready: false }),
      agent("offline", { liveness: "offline" }),
      agent("ended", { liveness: "ended" }),
      agent("readonly", { read_only: true }),
    );
    assert.deepEqual(keys(model.working), ["agent:working"]);
    assert.deepEqual(new Set(keys(model.ready)), new Set(["agent:ready", "agent:busy", "agent:paused"]));
    const states = Object.fromEntries([...model.working, ...model.ready].map((r) => [r.key, r.type === "agent" ? r.state : null]));
    assert.deepEqual(states, { "agent:working": "working", "agent:ready": "ready", "agent:busy": "busy", "agent:paused": "paused" });
  });

  it("puts a question with any answer mode in Needs you, with inline choices unless it takes text", () => {
    for (const mode of ["buttons", "text", "both"]) {
      const model = inbox(agent("q", {
        needs_operator: question({ answer_mode: mode }),
        pending_prompt: { id: "p1", question: "Ship it?", options: [], answer_mode: mode as "buttons", choices: [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], version: 3, created_at: at(NOW - 60_000) },
      }));
      const item = model.needsYou[0] as Need;
      assert.equal(model.needsYou.length, 1, mode);
      assert.equal(item.kind, "question");
      assert.equal(item.summary, "Ship it?");
      assert.equal(item.needs.prompt_id, "p1");
      assert.equal(item.needs.prompt_version, 3);
      assert.equal(item.since, NOW - 60_000);
      assert.deepEqual(item.choices, mode === "text" ? [] : [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], mode);
      assert.equal(model.ready.length, 0);
    }
  });

  it("limits inline choices to three, falls back to options or the S5 labels", () => {
    const four = inbox(agent("a", { needs_operator: question({ choices: ["A", "B", "C", "D"] }) })).needsYou[0] as Need;
    assert.deepEqual(four.choices, [], "four choices open the chat instead");
    const three = inbox(agent("a", { needs_operator: question({ choices: ["A", "B", "C"] }) })).needsYou[0] as Need;
    assert.deepEqual(three.choices.map((c) => c.value), ["A", "B", "C"]);
    const options = inlineChoices({ pending_prompt: { id: "p", question: "", options: ["Go", "Stop"], version: 1, created_at: at(NOW) } }, question());
    assert.deepEqual(options, [{ label: "Go", value: "Go" }, { label: "Stop", value: "Stop" }]);
    assert.deepEqual(inlineChoices({ pending_prompt: null }, { kind: "blocker", since: null, choices: ["A"] }), []);
    assert.deepEqual(inlineChoices({ pending_prompt: null }, question({ choices: [" ", ""] })), []);
  });

  it("takes needs_operator from the server only: no derivation from prompts, notices or attention", () => {
    const model = inbox(
      agent("prompt-only", { pending_prompt: { id: "p", question: "Old?", options: [], version: 1, created_at: at(NOW) } }),
      agent("notice-only", { notices: [{ id: "n", severity: "blocker", summary: "Stuck", since: at(NOW) }] }),
      agent("attention-only", { attention: { since: at(NOW), summary: "look" } }),
      agent("server", { needs_operator: { kind: "notice", since: at(NOW), summary: "FYI", severity: "important" }, notices: [{ id: "n", severity: "blocker", summary: "ignored", since: at(NOW) }] }),
    );
    assert.deepEqual(keys(model.needsYou), ["agent:server"]);
    assert.equal(model.needsYou[0]!.kind, "notice");
    assert.equal(model.ready.length, 3);
  });

  it("ranks blockers first and keeps a future kind code as attention", () => {
    const model = inbox(
      agent("blocked", { needs_operator: { kind: "blocker", since: at(NOW), summary: "Disk full", severity: "critical" } }),
      agent("notice", { needs_operator: { kind: "notice", since: at(NOW - 9_000), summary: "Heads up", severity: "important" } }),
      agent("future", { needs_operator: { kind: "vote", since: at(NOW - 9_000), summary: "Pick" } }),
      agent("asked", { needs_operator: question() }),
    );
    assert.deepEqual(keys(model.needsYou), ["agent:blocked", "agent:asked", "agent:notice", "agent:future"]);
    assert.deepEqual(model.needsYou.map((n) => n.kind), ["blocker", "question", "notice", "attention"]);
    assert.equal((model.needsYou[0] as Need).summary, "Disk full");
  });

  it("shows a redacted need (viewer without transcript access) without text or choices", () => {
    // WA0: viewers get pending_prompt null, needs_operator {kind, since, severity?}, no notices, attention {since}.
    const model = inbox(
      agent("q", { needs_operator: { kind: "question", since: at(NOW - 5_000) }, pending_prompt: null, notices: [], attention: null }),
      agent("b", { needs_operator: { kind: "blocker", since: at(NOW - 1_000), severity: "blocker" }, notices: [], attention: { since: at(NOW - 1_000), summary: null } }),
    );
    assert.deepEqual(keys(model.needsYou), ["agent:b", "agent:q"]);
    for (const item of model.needsYou as Need[]) {
      assert.equal(item.summary, null);
      assert.deepEqual(item.choices, []);
    }
    assert.equal(model.needsYou[1]!.since, NOW - 5_000);
    assert.equal(countNeedsOperator([model.needsYou[0] as Need, model.needsYou[1] as Need].map((n) => n.agent)), 2);
  });

  it("keeps an offline agent with an open question out of Needs you and leads Recent with it", () => {
    const model = inbox(
      agent("off", { liveness: "offline", needs_operator: question(), last_event_at: at(NOW - 90_000) }),
      agent("gone", { liveness: "offline", needs_operator: { kind: "blocker", since: at(NOW), summary: "Stuck" }, last_event_at: at(NOW - 1_000) }),
      agent("ended", { liveness: "ended", needs_operator: { kind: "attention", since: at(NOW), summary: "Done" }, last_event_at: at(NOW - 5_000) }),
      agent("live", { last_event_at: at(NOW) }),
    );
    assert.equal(model.needsYou.length, 0);
    assert.deepEqual(keys(model.recent), ["agent:off", "agent:gone", "agent:ended"]);
    const marked = model.recent.filter((r) => r.type === "agent" && r.openQuestion);
    assert.deepEqual(keys(marked), ["agent:off"], "only an open question carries the marker");
  });

  it("lists a sleeping daemon conversation in Ready (and Recent) with its plan variant", () => {
    const bound = agent("p1", { liveness: "ended", ended_at: at(NOW - 3_600_000), read_only: true, relay_ready: false, upstream_session_id: "u1" });
    // The server's sleeping overlay marks the exactly bound waiting session "sleeping" (withSleepingLiveness).
    const plan = agent("p2", { liveness: "sleeping", read_only: true, relay_ready: false, upstream_session_id: "u2", needs_operator: question() });
    const hosts = [host([remote("d1", { sessionId: "p1" }), remote("d2", { sessionId: "p2", addressId: "a2", status: "waiting", permissionMode: "plan" })], { max_parallel: 4 })];
    const model = buildInbox({ agents: [bound, plan], daemonHosts: hosts });
    assert.deepEqual(keys(model.ready), ["agent:p1"]);
    assert.equal(model.ready[0]!.type === "agent" && model.ready[0]!.state, "sleeping");
    const need = model.needsYou[0] as Need;
    assert.equal(need.plan, true);
    assert.equal(need.canAnswer, true, "a sleeping conversation wakes on the answer");
    assert.deepEqual(new Set(keys(model.recent)), new Set(["agent:p1", "agent:p2"]));
    // Without the daemon rows the bound sessions are ended: Recent only.
    assert.equal(buildInbox({ agents: [bound] }).ready.length, 0);
  });

  it("disables inline answers while the agent is busy (answers are not held)", () => {
    const busy = inbox(agent("b", { relay_ready: false, receiver: holdingReceiver, needs_operator: question() })).needsYou[0] as Need;
    assert.equal(busy.canAnswer, false);
    assert.equal((inbox(agent("r", { needs_operator: question() })).needsYou[0] as Need).canAnswer, true);
  });

  it("trusts the live room view and lets activity decide the section", () => {
    const model = buildInbox({
      agents: [],
      rooms: [
        room("busy", { status: "closed", online_count: 2, member_count: 3, working_count: 1 }),
        room("quiet", { online_count: 1, member_count: 1, working_count: 0, unread: 4 }),
        room("emptied", { online_count: 0, member_count: 2 }),
        room("framed", { online_count: 1, working_count: 0 }),
        room("roster", { members: [{ id: "op", name: "op", engine: "server", session_id: null, reachable: true, role: "owner" }, { id: "m1", name: "m1", engine: "claude", session_id: "s", reachable: true, role: "member" }, { id: "m2", name: "m2", engine: "codex", session_id: null, reachable: false, role: "member" }] }),
      ],
      roomActivity: { framed: 2, busy: 0 },
      unreadRooms: { quiet: 1 },
    });
    assert.deepEqual(keys(model.working), ["room:framed"], "a live room_activity frame wins over the snapshot");
    assert.deepEqual(new Set(keys(model.ready)), new Set(["room:busy", "room:quiet", "room:roster"]));
    const rows = Object.fromEntries(model.ready.map((r) => [r.key, r]));
    const busy = rows["room:busy"]!;
    assert.ok(busy.type === "room" && busy.online === 2 && busy.members === 3 && busy.working === 0);
    assert.equal(rows["room:quiet"]!.unread, 1);
    const roster = rows["room:roster"]!;
    assert.ok(roster.type === "room" && roster.online === 1 && roster.members === 2, "the operator never counts");
  });

  it("orders Needs you by kind then age, and rows by unread then newest", () => {
    const model = buildInbox({
      agents: [
        agent("q-new", { needs_operator: question({ since: at(NOW - 1_000) }) }),
        agent("q-old", { needs_operator: question({ since: at(NOW - 9_000) }) }),
        agent("blocked", { needs_operator: { kind: "blocker", since: at(NOW) } }),
        agent("att", { needs_operator: { kind: "attention", since: null } }),
        agent("note", { needs_operator: { kind: "notice", since: at(NOW) } }),
        agent("old", { last_event_at: at(NOW - 50_000) }),
        agent("new", { last_event_at: at(NOW - 10_000) }),
        agent("unread", { last_event_at: at(NOW - 90_000) }),
      ],
      sendIssues: { old: "not_sent", new: "not_confirmed" },
      historyRooms: [room("closed-room", { status: "closed", last_activity_at: at(NOW - 20_000) })],
      unreadAgents: { unread: 2 },
    });
    // A send that did not go through is a line on the agent's own row, not a Needs-you item (AGENTS-07).
    assert.deepEqual(keys(model.needsYou), ["agent:blocked", "agent:q-old", "agent:q-new", "agent:note", "agent:att"]);
    assert.deepEqual(keys(model.ready), ["agent:unread", "agent:new", "agent:old"]);
    assert.deepEqual(model.ready.map((r) => r.type === "agent" ? r.sendIssue : null), [null, "not_confirmed", "not_sent"]);
    assert.equal(model.ready[0]!.unread, 2);
    assert.deepEqual(keys(model.recent), ["room:closed-room"]);
  });

  it("counts the listed agents that need the operator, one rule for Overview, Chatty and the nav badge", () => {
    const rows = [
      agent("live-question", { needs_operator: question() }),
      agent("live-blocker", { presence: "working", needs_operator: { kind: "blocker", since: at(NOW) } }),
      agent("sleeping-notice", { liveness: "sleeping", read_only: true, needs_operator: { kind: "notice", since: at(NOW) } }),
      agent("future-kind", { needs_operator: { kind: "vote", since: null } }),
      agent("read-only", { read_only: true, needs_operator: question() }),
      agent("offline", { liveness: "offline", needs_operator: question() }),
      agent("ended", { liveness: "ended", needs_operator: question() }),
      agent("no-liveness", { liveness: undefined, needs_operator: question() }),
      agent("prompt-only", { pending_prompt: { id: "p", question: "x", options: [], version: 1, created_at: at(NOW) } }),
      agent("quiet"),
    ];
    assert.equal(countNeedsOperator(rows), 4);
    assert.deepEqual(rows.filter(needsOperatorListed).map((r) => r.id), ["live-question", "live-blocker", "sleeping-notice", "future-kind"]);
    // The list's Needs you is the same set (AGENTS-05).
    assert.deepEqual(buildInbox({ agents: rows }).needsYou.map((item) => item.agent.id).sort(), rows.filter(needsOperatorListed).map((r) => r.id).sort());
  });

  it("counts a question only while the operator can answer it now; the others wait quietly under Working or Ready (D-13)", () => {
    const rows = [
      agent("ready", { needs_operator: question() }),
      agent("busy-text", { relay_ready: false, presence: "working", receiver: holdingReceiver, needs_operator: question({ answer_mode: "both" }) }),
      agent("busy-buttons", { relay_ready: false, presence: "working", receiver: holdingReceiver, needs_operator: question({ answer_mode: "buttons" }) }),
      agent("paused", { relay_ready: false, receiver: null, needs_operator: question({ answer_mode: "text" }) }),
      agent("paused-blocker", { relay_ready: false, receiver: null, needs_operator: { kind: "blocker", since: at(NOW) } }),
      agent("sleeping", { liveness: "sleeping", relay_ready: false, needs_operator: question({ answer_mode: "buttons" }) }),
    ];
    assert.deepEqual(rows.filter(needsOperatorListed).map((r) => r.id), ["ready", "busy-text", "paused-blocker", "sleeping"]);
    const model = buildInbox({ agents: rows });
    assert.deepEqual(model.needsYou.map((item) => item.agent.id).sort(), ["busy-text", "paused-blocker", "ready", "sleeping"]);
    // The unanswerable questions keep their place with the muted open-question marker and no count.
    const quiet = [...model.working, ...model.ready].filter((r) => r.type === "agent").map((r) => [r.agent.id, r.openQuestion]);
    assert.deepEqual(Object.fromEntries(quiet), { "busy-buttons": true, paused: true });
  });

  it("keeps Needs you empty while agent sessions are off, as the badge does (AGENTS-05e)", () => {
    const rows = [agent("q", { needs_operator: question() }), agent("w", { presence: "working" })];
    const model = buildInbox({ agents: rows, sessionsEnabled: false });
    assert.equal(model.needsYou.length, 0);
    assert.deepEqual(keys(model.ready), ["agent:q"]);
    assert.equal(buildInbox({ agents: rows }).needsYou.length, 1);
  });

  it("says where the agents that need you are when the list hides them (AGENTS-05c)", () => {
    assert.equal(needsPaneText(0, 0, "current"), "");
    assert.equal(needsPaneText(2, 2, "current"), "2 agents need you. They lead the list.");
    assert.equal(needsPaneText(1, 0, "current"), "1 agent needs you. Clear filters to see it.");
    assert.equal(needsPaneText(3, 1, "current"), "3 agents need you. Filters hide 2; clear them to see all.");
    assert.equal(needsPaneText(2, 2, "recent"), "2 agents need you. Show Current to see them.");
  });

  it("counts Needs you by the server's liveness even where the daemon join words the row otherwise (AGENTS-05)", () => {
    // (a) A running daemon session whose Portal session the server reads as offline: live on the client, not listed by the server.
    const running = agent("run", { liveness: "offline", relay_ready: false, needs_operator: question() });
    // (b) A daemon session bound by address to the newest earlier run (no exact session id): the server's
    // sleeping overlay does not apply, so the run stays ended there, while the client calls it sleeping.
    const earlier = agent("earlier", { liveness: "ended", read_only: true, relay_ready: false, upstream_session_id: "u9", needs_operator: question(), work: { ...agent("x").work, address: "agent:addr-9" } });
    const hosts = [host([remote("d-run", { sessionId: "run", status: "running" }), remote("d-wait", { sessionId: null, addressId: "addr-9", status: "waiting" })], { max_parallel: 4 })];
    const rows = [running, earlier, agent("asking", { needs_operator: question() })];
    // One join for list and conversation, as the workspace builds it.
    const join = joinDaemon(rows, hosts);
    const model = buildInbox({ agents: join.rows, daemonLinks: join.links });
    assert.equal(model.needsYou.length, countNeedsOperator(rows), "the list counts what the badge, Overview and Chatty count");
    assert.deepEqual(model.needsYou.map((item) => item.agent.id), ["asking"]);
    // The others keep their client words and place, with the muted open-question marker.
    const placed = Object.fromEntries([...model.working, ...model.ready].map((r) => [r.key, r.type === "agent" ? [r.state, r.openQuestion] : null]));
    assert.deepEqual(placed, { "agent:run": ["working", true], "agent:earlier": ["sleeping", true] });
  });
});
