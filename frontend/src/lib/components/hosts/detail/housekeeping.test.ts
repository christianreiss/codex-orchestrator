import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { describeRule, describeRun, housekeepingSummary, type EffectiveHousekeeping, type HostHousekeeping } from "./housekeeping.ts";

const fleet = { enabled: true, retention_days: 30, max_bytes: 5 * 1024 ** 3, min_age_days: 7 };
const inherit: EffectiveHousekeeping = { ...fleet, source: "fleet", override: null, fleet };
const own: EffectiveHousekeeping = { ...fleet, retention_days: 14, source: "host", override: { ...fleet, retention_days: 14 }, fleet };
const data = (over: Partial<Record<"codex" | "claude" | "grok" | "kimi", EffectiveHousekeeping>>): HostHousekeeping => ({
  policies: { codex: inherit, claude: inherit, grok: inherit, kimi: inherit, ...over },
});

describe("housekeepingSummary", () => {
  it("says the host inherits when no shown engine has its own rule", () => {
    assert.equal(housekeepingSummary(data({}), ["codex", "claude"]), "All engines inherit the fleet default");
  });
  it("ignores an override on an engine the host does not run", () => {
    assert.equal(housekeepingSummary(data({ grok: own }), ["codex"]), "All engines inherit the fleet default");
  });
  it("names one overriding engine and counts several", () => {
    assert.equal(housekeepingSummary(data({ claude: own }), ["codex", "claude"]), "Claude overrides the fleet default");
    assert.equal(housekeepingSummary(data({ claude: own, codex: own }), ["codex", "claude"]), "2 engines override the fleet default");
  });
});

describe("describeRule and describeRun", () => {
  it("words the rule", () => {
    assert.equal(describeRule(fleet), "Keeps 30 days · 5 GiB budget");
    assert.equal(describeRule({ ...fleet, enabled: false }), "Off");
  });
  it("words the last report, a skip with its reason", () => {
    assert.equal(describeRun(null), null);
    assert.deepEqual(describeRun({ observed_at: "t", skipped_since: "s", reason: "native_process_active" }), { text: "Last cleanup skipped: native process active", at: "t" });
    assert.deepEqual(describeRun({ observed_at: "t", outcome: "completed", freed_bytes: 2048 }), { text: "Last cleanup completed, freed 2.0 KB", at: "t" });
  });
});
