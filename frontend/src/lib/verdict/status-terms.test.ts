/**
 * The shared status vocabulary (docs/contracts/status-terms.json) keeps operator rule C1: a glyph or
 * a warning tone only where the operator must act. The console, Android and terminal read this file.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

type Term = { en: string; glyph: string | null; tone: string | null; note?: string };
const contract = JSON.parse(readFileSync(new URL("../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as { groups: Record<string, Record<string, Term>>; rules: Record<string, string> };
const { groups, rules } = contract;

describe("status-terms contract: C1", () => {
  it("states that resolve themselves are plain or muted, never a warning", () => {
    for (const [group, key] of [["attention", "nothing"], ["host_state", "online"], ["host_state", "offline"], ["access", "open"], ["access", "open_fleet"], ["pace", "tight"], ["sign_in", "ok"]] as const) {
      const term = groups[group]?.[key];
      assert.ok(term, `missing ${group}.${key}`);
      assert.equal(term.glyph, null, `${group}.${key} carries a glyph`);
      assert.ok(term.tone === null || term.tone === "muted", `${group}.${key} has tone ${term.tone}`);
    }
  });
  it("keeps the warning for what waits on the operator", () => {
    assert.equal(groups.access?.request?.tone, "warning");
    assert.equal(groups.attention?.needs_you?.tone, "warning");
    // D-17: Too hot runs dry within 24 h or before the next weekly reset, so the operator acts.
    assert.equal(groups.pace?.hot?.tone, "warning");
    assert.equal(groups.pace?.hot?.glyph, "warning");
  });
  it("names hosts that need the operator with the Hosts page's one term", () => {
    assert.equal(groups.host_state?.needs_you?.en, "Needs attention");
  });
  it("keeps the Ready tick for the launch card's verdict word only (D-R1)", () => {
    assert.equal(groups.launch?.ready?.glyph, "tick");
    assert.match(groups.launch?.ready?.note ?? "", /verdict word in the terminal launch card's title line only/);
    assert.match(groups.launch?.ready?.note ?? "", /plain text in the text ink/);
    // The rule agrees with the note instead of contradicting it.
    assert.match(rules.engine_dot ?? "", /Ready in plain text in the text ink/);
    assert.match(rules.engine_dot ?? "", /launch\.ready/);
  });
  it("gives a host that is not installed yet the tone of its Needs attention verdict", () => {
    assert.equal(groups.host_state?.not_installed?.tone, groups.host_state?.needs_you?.tone);
  });
  it("words what an account carries now: In use with its count, At limit muted (2026-12-15)", () => {
    assert.equal(groups.account_now?.in_use?.en, "In use · {count} sessions");
    assert.equal(groups.account_now?.at_limit?.en, "At limit · back {time}");
    for (const key of ["in_use", "at_limit", "usage_silent"]) {
      const term = groups.account_now?.[key];
      assert.ok(term, `missing account_now.${key}`);
      assert.equal(term.glyph, null, `account_now.${key} carries a glyph`);
      assert.ok(term.tone === null || term.tone === "muted", `account_now.${key} has tone ${term.tone}`);
    }
    // The pool rule decides the warning, and the quota rule names the same words.
    assert.match(groups.account_now?.at_limit?.note ?? "", /no other usable account of the engine has room/);
    assert.match(rules.quota_colour ?? "", /At limit · back \{time\}/);
  });
  it("warns on the board only for what waits for the signed-in operator", () => {
    assert.equal(groups.board?.waiting_for_you?.tone, "warning");
    assert.equal(groups.board?.waiting_for_you?.glyph, "warning");
    assert.equal(groups.board?.questions_wait?.tone, "warning");
    for (const key of ["waiting_for", "lapses", "over_limit"]) {
      assert.equal(groups.board?.[key]?.glyph, null, `board.${key} carries a glyph`);
      assert.equal(groups.board?.[key]?.tone, "muted", `board.${key} is not muted`);
    }
  });
  it("spells the quota windows once", () => {
    assert.deepEqual(Object.values(groups.quota_window ?? {}).map((term) => term.en), ["5-hour", "Weekly", "Monthly"]);
  });
});
