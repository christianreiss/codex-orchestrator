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
    assert.deepEqual(model.wipWords({ key: "c", title: "Coding", wip_limit: 3, count: 4 }), { text: "4 of 3", over: true });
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
});

describe("badges and the board's one warning", () => {
  it("shows a count only above zero and never one for a failed or pending read (NAV-4)", () => {
    // Questions waiting for an answer and decision points assigned: both wait for the operator.
    assert.equal(model.waitingBadge({ counts: { open_for_me: 2, waiting_for_you: 3 } }, false), 3);
    assert.equal(model.waitingBadge({ counts: { open_for_me: 0, waiting_for_you: 0 } }, false), undefined);
    assert.equal(model.waitingBadge(undefined, false), undefined);
    assert.equal(model.waitingBadge({ counts: { open_for_me: 3 } }, true), undefined);
  });

  it("says the Needs-you strip only when a card waits for the operator", () => {
    assert.equal(model.needsYouStrip([]), null);
    assert.equal(model.needsYouStrip(undefined), null);
    assert.equal(model.needsYouStrip([4]), "1 card waits for your answer");
    assert.equal(model.needsYouStrip([4, 9]), "2 cards wait for your answer");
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
  it("offers one to three choices as buttons unless the answer is text only (AGT-4)", () => {
    const choices = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
    assert.deepEqual(model.inlineChoices({ answer_mode: "choice", choices }), choices);
    assert.deepEqual(model.inlineChoices({ answer_mode: "text", choices }), []);
    assert.deepEqual(model.inlineChoices({ answer_mode: "choice_or_text", choices: [...choices, ...choices] }), []);
  });

  it("words recipient states and names console principals", () => {
    assert.deepEqual(["pending", "answered", "closed"].map(model.recipientWord), ["Pending", "Answered", "Closed"]);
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
    assert.equal(terms.over_limit!.en, "Over limit");
    assert.equal(terms.lapses!.en.replace(" {time}", ""), "Lapses");
  });
});
