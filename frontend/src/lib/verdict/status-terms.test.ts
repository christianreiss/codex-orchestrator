/**
 * The shared status vocabulary (docs/contracts/status-terms.json) keeps operator rule C1: a glyph or
 * a warning tone only where the operator must act. The console, Android and terminal read this file.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

type Term = { en: string; glyph: string | null; tone: string | null };
const contract = JSON.parse(readFileSync(new URL("../../../../docs/contracts/status-terms.json", import.meta.url), "utf8")) as { groups: Record<string, Record<string, Term>> };
const { groups } = contract;

describe("status-terms contract: C1", () => {
  it("states that resolve themselves are plain or muted, never a warning", () => {
    for (const [group, key] of [["attention", "nothing"], ["host_state", "online"], ["host_state", "offline"], ["access", "open"], ["access", "open_fleet"], ["pace", "tight"]] as const) {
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
  it("spells the quota windows once", () => {
    assert.deepEqual(Object.values(groups.quota_window ?? {}).map((term) => term.en), ["5-hour", "Weekly", "Monthly"]);
  });
});
