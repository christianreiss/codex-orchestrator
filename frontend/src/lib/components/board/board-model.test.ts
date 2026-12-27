import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const modelModule: string = "./board-model.ts";
const model = (await import(modelModule)) as typeof import("./board-model");

const base = () => ({ id: "c1", number: 1, column: "coding", prio: "normal", asking: false, waiting_for: [] as string[], waits_on: [] as number[], lease: null as null | { holder_id: string; connection_bound: boolean; disconnected_at: string | null; expires_at: string } });

describe("board writes", () => {
  it("retries a transport failure once with the same request, and never a server answer", async () => {
    const sent: string[] = [];
    let calls = 0;
    const id = model.newRequestId();
    assert.match(id, /^[A-Za-z0-9._:-]{8,64}$/);
    const result = await model.sendWrite(async () => {
      sent.push(id);
      if (calls++ === 0) throw new TypeError("network");
      return "ok";
    }, (error) => error instanceof TypeError);
    assert.equal(result, "ok");
    assert.deepEqual(sent, [id, id]);

    let refused = 0;
    await assert.rejects(model.sendWrite(async () => { refused++; throw new Error("version_conflict"); }, (error) => error instanceof TypeError));
    assert.equal(refused, 1);
    // A second transport failure is the caller's uncertain outcome, not a third send.
    let lost = 0;
    await assert.rejects(model.sendWrite(async () => { lost++; throw new TypeError("network"); }, (error) => error instanceof TypeError));
    assert.equal(lost, 2);
  });
});

describe("card tile words (C1)", () => {
  const me = "admin:1";
  it("says Waiting for you only to a recipient, and a muted count to everyone else", () => {
    assert.equal(model.waitingWords({ ...base(), asking: false, waiting_for: [me] }, me), null);
    assert.deepEqual(model.waitingWords({ ...base(), asking: true, waiting_for: ["agent:a", me] }, me), { text: "Waiting for you", mine: true });
    assert.deepEqual(model.waitingWords({ ...base(), asking: true, waiting_for: [me] }, me, [], 2), { text: "2 questions wait for you", mine: true });
    assert.deepEqual(model.waitingWords({ ...base(), asking: true, waiting_for: ["agent:a"] }, me, [{ id: "agent:a", name: "Vivien" }], 2), { text: "Waiting for Vivien", mine: false });
    assert.deepEqual(model.waitingWords({ ...base(), asking: true, waiting_for: ["agent:a", "agent:b"] }, me), { text: "Waiting for 2", mine: false });
    assert.deepEqual(model.waitingWords({ ...base(), asking: true, waiting_for: ["agent:a"] }, me, [{ id: "agent:a", name: "Vivien" }]), { text: "Waiting for Vivien", mine: false });
  });

  it("names the holder, says when a detached or timed lease lapses, and calls a free card Free", () => {
    const members = [{ id: "agent:a", name: "Vivien" }];
    assert.deepEqual(model.holderWords(null, members, me), { text: "Free", lapsesAt: null, free: true });
    const bound = { holder_id: "agent:a", connection_bound: true, disconnected_at: null, expires_at: "2026-12-15T14:30:00Z" };
    assert.deepEqual(model.holderWords(bound, members, me), { text: "Vivien", lapsesAt: null, free: false });
    assert.equal(model.holderWords({ ...bound, disconnected_at: "2026-12-15T13:30:00Z" }, members, me).lapsesAt, "2026-12-15T14:30:00Z");
    assert.equal(model.holderWords({ ...bound, connection_bound: false, holder_id: me }, members, me).text, "You");
  });

  it("words only urgent and someday, WIP as an advisory, and unmet dependencies", () => {
    assert.equal(model.prioWord("normal"), null);
    assert.equal(model.prioWord("urgent"), "Urgent");
    assert.equal(model.prioWord("someday"), "Someday");
    assert.deepEqual(model.wipWords({ key: "c", title: "Coding", wip_limit: 3, count: 3 }), { text: "3 of 3", over: false });
    assert.deepEqual(model.wipWords({ key: "c", title: "Coding", wip_limit: 3, count: 4 }), { text: "4 cards, limit 3", over: true });
    assert.equal(model.wipWords({ key: "c", title: "Coding", wip_limit: null, count: 4 }), null);
    assert.equal(model.waitsOnWords({ waits_on: [4, 7] }), "Waits on #4, #7");
    assert.equal(model.waitsOnWords({ waits_on: [] }), null);
  });

  it("puts cards with an open question in the Questions lane, the others in their own lane", () => {
    const cards = [{ ...base(), id: "a", column: "coding" }, { ...base(), id: "b", column: "review", asking: true }, { ...base(), id: "c", column: "gone" }];
    const grouped = model.groupCards([{ key: "coding" }, { key: "review" }], cards);
    assert.deepEqual(grouped.questions.map((entry) => entry.id), ["b"]);
    assert.deepEqual([...grouped.lanes].map(([key, list]) => [key, list.map((entry) => entry.id)]), [["coding", ["a"]], ["review", []]]);
  });

  it("leads the Questions lane with what waits for the operator", () => {
    const asking = (id: string, waiting_for: string[]) => ({ ...base(), id, asking: true, waiting_for });
    const grouped = model.groupCards([{ key: "coding" }], [asking("other", ["agent:a"]), asking("mine", ["agent:a", "admin:1"])], "admin:1");
    assert.deepEqual(grouped.questions.map((entry) => entry.id), ["mine", "other"]);
  });
});

describe("a card's next step", () => {
  const columns = [
    { key: "backlog", kind: "intake", next: "coding" },
    { key: "planning", kind: "work", next: null },
    { key: "coding", kind: "work", next: null },
    { key: "done", kind: "terminal", next: null },
    { key: "blocked", kind: "blocked", next: null },
  ];
  const move = (to: string, rule = "move", reopens = false) => ({ to, rule, reopens });
  const all = columns.map((column) => move(column.key));

  it("is the lane the board names as next, else the lane that follows", () => {
    assert.equal(model.nextStep(columns, "backlog", all)?.to, "coding");
    assert.equal(model.nextStep(columns, "planning", all)?.to, "coding");
    assert.equal(model.nextStep(columns, "planning", [move("backlog")]), null);
  });

  it("is none for a finished or a blocked card, and never the blocked lane", () => {
    assert.equal(model.nextStep(columns, "done", all), null);
    assert.equal(model.nextStep(columns, "blocked", all), null);
    assert.equal(model.nextStep([columns[2]!, columns[4]!], "coding", all), null);
  });

  it("is a rule that goes on, not one that opens the card again", () => {
    assert.equal(model.nextStep(columns, "done", [move("backlog", "reject", true), move("qa", "start_qa")])?.rule, "start_qa");
  });
});

describe("who may move a card", () => {
  it("somebody who only takes part moves cards out of the lanes a rule names them for", () => {
    const free = { transitions: [{ from: "*", roles: ["manage", "agent"] }, { from: "archive", roles: ["manage", "agent"] }] };
    assert.equal(model.participantMayMove(free, "coding"), false);
    const evidence = { transitions: [{ from: ["open"], roles: ["manage", "agent"] }, { from: ["to_test"], roles: ["manage", "agent", "participate"] }] };
    assert.deepEqual(["open", "to_test", null].map((lane) => model.participantMayMove(evidence, lane)), [false, true, false]);
    assert.equal(model.participantMayMove({ transitions: [{ from: "*", roles: ["participate"] }] }, "coding"), true);
    assert.equal(model.participantMayMove(undefined, "to_test"), false);
  });

  it("offers a correction only into the lanes the server names", () => {
    const lanes = [{ key: "open" }, { key: "done" }, { key: "qa" }];
    const actions = [{ to: "open", allowed: true, correction: false }, { to: "done", allowed: false, correction: true }, { to: "qa", allowed: true, correction: true }];
    assert.deepEqual(model.correctionLanes(lanes, actions).map((lane) => lane.key), ["qa"]);
    assert.deepEqual(model.correctionLanes(lanes, undefined), []);
  });
});

describe("a card's history", () => {
  it("names the lane a card moved to and keeps an unknown event's own name", () => {
    assert.equal(model.eventWords({ type: "card.moved", data: { to: "coding" } }, [{ key: "coding", title: "Coding" }]), "moved the card to Coding");
    assert.equal(model.eventWords({ type: "claim.expired", data: {} }, []), "lost the card: the hold ended");
    assert.equal(model.eventWords({ type: "card.folded", data: {} }, []), "card.folded");
  });

  it("keeps what was shown when a new event pushes it off the newest page", () => {
    const page = (...ids: number[]) => ids.map((id) => ({ id }));
    assert.deepEqual(model.withEarlier(page(6, 5, 4), page(5, 4, 3, 2)), page(6, 5, 4, 3, 2));
    assert.deepEqual(model.withEarlier(page(2, 1), []), page(2, 1));
  });
});

describe("badges", () => {
  it("shows a count only above zero and never one for a failed or pending read (NAV-4)", () => {
    // Questions waiting for an answer and decision points assigned: both wait for the operator.
    assert.equal(model.waitingBadge({ counts: { open_for_me: 2, waiting_for_you: 3 } }, false), 3);
    assert.equal(model.waitingBadge({ counts: { open_for_me: 0, waiting_for_you: 0 } }, false), undefined);
    assert.equal(model.waitingBadge(undefined, false), undefined);
    assert.equal(model.waitingBadge({ counts: { open_for_me: 3 } }, true), undefined);
  });
  it("splits the Board tab's number over the cards, a decision as one of them", () => {
    const at = (number: number) => ({ card: { number } });
    assert.deepEqual([...model.waitingPerCard({ open_for_me: [at(31), at(38), { card: null }], decisions_for_me: [at(31)] })], [[31, 2], [38, 1]]);
    assert.equal(model.waitingPerCard(undefined).size, 0);
  });
});

describe("refusals beside their control (INT-5)", () => {
  it("reads a version conflict with the current revision, who changed it and when", () => {
    const error = { code: "version_conflict", message: "The card changed", details: { current_revision: 8, updated_by: "agent:a", updated_at: "2026-12-15T14:02:00Z" } };
    assert.deepEqual(model.conflictOf(error), { currentRevision: 8, by: "agent:a", at: "2026-12-15T14:02:00Z" });
    assert.equal(model.conflictOf({ code: "claim_busy", message: "x" }), null);
  });

  it("names the holder of a busy card and when to try again", () => {
    const error = { code: "claim_busy", message: "Someone else holds the lease", retry_after: 90, details: { claim: { holder_id: "agent:a" }, next_step: "Retry later" } };
    assert.deepEqual(model.busyOf(error), { holder: "agent:a", retryAfter: 90, nextStep: "Retry later" });
    assert.equal(model.refusalSentence(error, () => "Vivien"), "Vivien is working on this card. Try again in 90 s.");
    assert.equal(model.refusalSentence({ code: "forbidden", message: "Not for you." }), "Not for you.");
  });

  it("puts field errors on the field they name, with the next step", () => {
    assert.deepEqual(
      model.fieldErrorMap([
        { field: "params.release_version", message: "Required.", next_step: "Name the version." },
        { field: "patch.goal", message: "Too long." },
        { field: "title", message: "Required." },
      ]),
      { release_version: "Required. Name the version.", goal: "Too long.", title: "Required." },
    );
  });
});

describe("questions", () => {
  it("offers every choice, however many, unless the answer is text only", () => {
    const choices = ["a", "b", "c", "d", "e"].map((id) => ({ id, label: id }));
    assert.deepEqual(model.answerChoices({ answer_mode: "choice", choices }), choices);
    assert.deepEqual(model.answerChoices({ answer_mode: "choice_or_text", choices: choices.slice(0, 1) }), choices.slice(0, 1));
    assert.deepEqual(model.answerChoices({ answer_mode: "text", choices }), []);
  });

  it("leads with the recommended answer and keeps the order of the others", () => {
    const choices = ["a", "b", "c"].map((id) => ({ id }));
    assert.deepEqual(model.answerChoices({ answer_mode: "choice", choices, recommended: { choice_id: "b" } }).map((choice) => choice.id), ["b", "a", "c"]);
    assert.deepEqual(model.answerChoices({ answer_mode: "choice", choices, recommended: null }).map((choice) => choice.id), ["a", "b", "c"]);
  });

  it("names console principals", () => {
    assert.equal(model.consolePrincipal({ id: 7 }), "admin:7");
    assert.equal(model.consolePrincipal(null), null);
    assert.equal(model.principalName("agent:0123456789ab", []), "Agent 01234567");
  });
});


describe("card forms", () => {
  it("sends only the fields that changed, empty optional text as null", () => {
    const card = { title: "Old", description: "Text", goal: null };
    assert.deepEqual(model.changedFields(card, { title: "Old", description: "", goal: "Ship it" }), { description: null, goal: "Ship it" });
    assert.deepEqual(model.changedFields(card, { title: "Old", description: "Text", goal: "" }), {});
  });

  it("names the card fields a refused transition misses, ignoring parameters", () => {
    assert.deepEqual(
      model.missingCardFields([
        { field: "solution", message: "Required." },
        { field: "patch.fixed_in", message: "Required." },
        { field: "params.release_version", message: "Required." },
        { field: "solution", message: "Too short." },
      ]),
      ["solution", "fixed_in"],
    );
  });
});

describe("the shared status words (docs/contracts/status-terms.json, group board)", () => {
  const terms = (JSON.parse(readFileSync(new URL("../../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as { groups: { board: Record<string, { en: string }> } }).groups.board;
  it("says what the contract says", () => {
    assert.equal(model.waitingWords({ asking: true, waiting_for: ["admin:1"] }, "admin:1")!.text, terms.waiting_for_you!.en);
    assert.equal(model.waitingWords({ asking: true, waiting_for: ["agent:a"] }, "admin:1", [{ id: "agent:a", name: "Vivien" }])!.text, terms.waiting_for!.en.replace("{who}", "Vivien"));
    assert.equal(terms.lapses!.en, "Hold ends {time}");
    assert.equal(model.wipWords({ key: "c", title: "Coding", wip_limit: 1, count: 2 })!.text, terms.over_limit!.en.replace("{count}", "2").replace("{limit}", "1"));
  });
});
