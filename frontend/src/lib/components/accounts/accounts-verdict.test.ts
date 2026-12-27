import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./accounts-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const { accountsVerdict, engineTabState, untilCompact } = (await import(verdictModule)) as typeof import("./accounts-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

const NOW = Date.parse("2026-12-14T12:00:00Z");
const pool = (over: Partial<import("./accounts-verdict").PoolFacts> = {}) => ({
  engine: "claude", label: "Claude", accounts: 2, usable: 2, attention: 0, nearQuota: false, pooled: true, pace: "on_course" as const, nextReset: NOW + 53 * 3_600_000, ...over,
});

describe("engine tab state", () => {
  it("says what needs you first, then whether quota runs out, then the pace word, with the next reset", () => {
    assert.deepEqual(engineTabState(pool({ attention: 1, nearQuota: true }), NOW), { word: "1 needs you", tone: "warning", reset: "resets in 2 d 5 h" });
    // Colour by consequence (quota_colour, C1): near quota that lasts until the reset is muted words.
    assert.deepEqual(engineTabState(pool({ nearQuota: true }), NOW), { word: "Near quota", tone: "muted", reset: "resets in 2 d 5 h" });
    assert.deepEqual(engineTabState(pool({ nearQuota: true, pooled: false, pace: null }), NOW), { word: "Near quota", tone: "muted", reset: "resets in 2 d 5 h" });
    // It warns when the forecast runs out before the reset, or when no account has room at all.
    assert.deepEqual(engineTabState(pool({ nearQuota: true, pace: "hot" }), NOW), { word: "Runs out before the reset", tone: "warning", reset: "resets in 2 d 5 h" });
    assert.deepEqual(engineTabState(pool({ nearQuota: true, atLimit: true }), NOW), { word: "No account has room", tone: "warning", reset: "resets in 2 d 5 h" });
    assert.deepEqual(engineTabState(pool({ nearQuota: true, atLimit: true, pooled: false, accounts: 1, usable: 1 }), NOW), { word: "At limit", tone: "warning", reset: "resets in 2 d 5 h" });
    // Too hot runs dry within 24 h or before the next weekly reset (D-17): the operator acts; Tight does not yet.
    assert.deepEqual(engineTabState(pool({ pace: "hot" }), NOW), { word: "Too hot", tone: "warning", reset: "resets in 2 d 5 h" });
    assert.deepEqual(engineTabState(pool({ pace: "tight" }), NOW), { word: "Tight", tone: "muted", reset: "resets in 2 d 5 h" });
    assert.deepEqual(engineTabState(pool(), NOW), { word: "On course", tone: "muted", reset: "resets in 2 d 5 h" });
  });
  it("leaves the word out while the pace is unread, and has no reset without one ahead", () => {
    assert.deepEqual(engineTabState(pool({ pace: null, nextReset: null }), NOW), { word: null, tone: "muted", reset: null });
    assert.deepEqual(engineTabState(pool({ accounts: 0, usable: 0 }), NOW), { word: "No accounts", tone: "muted", reset: null });
  });
  it("writes the reset short", () => {
    assert.equal(untilCompact(NOW + 40 * 60_000, NOW), "40 min");
    assert.equal(untilCompact(NOW + (8 * 60 + 40) * 60_000, NOW), "8 h 40 min");
    assert.equal(untilCompact(NOW + 38 * 3_600_000, NOW), "1 d 14 h");
    assert.equal(untilCompact(NOW + 96 * 3_600_000, NOW), "4 d");
  });
});

describe("accounts verdict", () => {
  it("leads with sign-ins that need you, then quota, then usable accounts", () => {
    const verdict = accountsVerdict({ status: "ok", pools: [pool({ attention: 1, usable: 1 }), pool({ engine: "grok", label: "Grok", accounts: 1, usable: 1, nearQuota: true, pooled: false })] })!;
    assert.equal(verdictText(verdict), "1 sign-in needs you · Grok near quota · 2 of 3 accounts usable");
    // Amber waits for the operator (VIS-4); red stays with the row that failed.
    assert.equal(verdict.lead.tone, "warning");
    assert.equal(verdict.parts[0].href, "/accounts?engine=grok");
    // A single account at 95 % that lasts until the reset is muted words, not a warning (review 2, P1-1).
    assert.equal(verdict.parts[0].tone, "muted");
  });
  it("counts everything that waits on the page, and names it while it is of one kind", () => {
    const lead = (pools: ReturnType<typeof pool>[], stops = 0) => accountsVerdict({ status: "ok", pools, stops })!.lead.text;
    assert.equal(lead([pool({ attention: 2 })]), "2 sign-ins need you");
    assert.equal(lead([pool()], 1), "1 stopped session needs you");
    assert.equal(lead([pool({ resets: 1 })]), "1 banked reset is worth using");
    assert.equal(lead([pool({ attention: 1, resets: 1 }), pool({ engine: "codex", attention: 1 })], 2), "5 things need you");
    // The tabs and the stopped sessions add up to the sentence.
    assert.equal(engineTabState(pool({ attention: 1, resets: 1 }), NOW).word, "2 need you");
  });
  it("is calm only with every pool read and nothing waiting", () => {
    assert.equal(verdictText(accountsVerdict({ status: "ok", pools: [pool()] })!), "Nothing needs you · quota on course · 2 of 2 accounts usable");
    // Only the calm lead is marked calm: the console leaves it out and starts with the first fact (2026-12-16).
    assert.equal(accountsVerdict({ status: "ok", pools: [pool()] })!.lead.calm, true);
    assert.equal(accountsVerdict({ status: "ok", pools: [pool({ attention: 1 })] })!.lead.calm, undefined);
    assert.equal(accountsVerdict({ status: "pending" })!.lead.calm, undefined);
    assert.equal(accountsVerdict({ status: "error" })!.lead.calm, undefined);
    assert.equal(verdictText(accountsVerdict({ status: "error" })!), "Could not check accounts");
    assert.equal(verdictText(accountsVerdict({ status: "pending" })!), "Checking what needs you…");
    assert.equal(accountsVerdict({ status: "denied" }), null);
    assert.equal(verdictText(accountsVerdict({ status: "ok", pools: [pool({ accounts: 0, usable: 0 })] })!), "No accounts yet");
  });
});
