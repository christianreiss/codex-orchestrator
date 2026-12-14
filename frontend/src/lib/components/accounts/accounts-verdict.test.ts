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
    assert.deepEqual(engineTabState(pool({ attention: 1, nearQuota: true }), NOW), { word: "1 needs you", tone: "danger", reset: "resets in 2d" });
    assert.deepEqual(engineTabState(pool({ nearQuota: true }), NOW), { word: "No room left", tone: "warning", reset: "resets in 2d" });
    assert.equal(engineTabState(pool({ nearQuota: true, pooled: false }), NOW).word, "Near quota");
    assert.deepEqual(engineTabState(pool({ pace: "hot" }), NOW), { word: "Too hot", tone: "warning", reset: "resets in 2d" });
    assert.deepEqual(engineTabState(pool(), NOW), { word: "On course", tone: "muted", reset: "resets in 2d" });
  });
  it("leaves the word out while the pace is unread, and has no reset without one ahead", () => {
    assert.deepEqual(engineTabState(pool({ pace: null, nextReset: null }), NOW), { word: null, tone: "muted", reset: null });
    assert.deepEqual(engineTabState(pool({ accounts: 0, usable: 0 }), NOW), { word: "No accounts", tone: "muted", reset: null });
  });
  it("writes the reset short", () => {
    assert.equal(untilCompact(NOW + 40 * 60_000, NOW), "40m");
    assert.equal(untilCompact(NOW + (8 * 60 + 40) * 60_000, NOW), "8h 40m");
    assert.equal(untilCompact(NOW + 38 * 3_600_000, NOW), "1d 14h");
  });
});

describe("accounts verdict", () => {
  it("leads with sign-ins that need you, then quota, then usable accounts", () => {
    const verdict = accountsVerdict({ status: "ok", pools: [pool({ attention: 1, usable: 1 }), pool({ engine: "grok", label: "Grok", accounts: 1, usable: 1, nearQuota: true, pooled: false })] })!;
    assert.equal(verdictText(verdict), "1 sign-in needs you · Grok near quota · 2 of 3 accounts usable");
    assert.equal(verdict.parts[0].href, "/accounts?engine=grok");
  });
  it("is calm only with every pool read and nothing waiting", () => {
    assert.equal(verdictText(accountsVerdict({ status: "ok", pools: [pool()] })!), "Nothing needs you · quota on course · 2 of 2 accounts usable");
    assert.equal(verdictText(accountsVerdict({ status: "error" })!), "Could not check accounts");
    assert.equal(verdictText(accountsVerdict({ status: "pending" })!), "Checking what needs you…");
    assert.equal(accountsVerdict({ status: "denied" }), null);
    assert.equal(verdictText(accountsVerdict({ status: "ok", pools: [pool({ accounts: 0, usable: 0 })] })!), "No accounts yet");
  });
});
