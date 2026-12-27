import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./hosts-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const { hostsVerdict } = (await import(verdictModule)) as typeof import("./hosts-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

const counts = { total: 9, online: 5, offline: 3, attention: 2 };

describe("hosts verdict", () => {
  it("leads with the hosts that need you, then how many are offline as plain status", () => {
    const verdict = hostsVerdict({ status: "ok", counts })!;
    assert.equal(verdictText(verdict), "2 hosts need you · 3 of 9 offline");
    assert.equal(verdict.lead.tone, "warning");
    // Offline repairs itself when the host returns (C1): never a warning part.
    assert.deepEqual(verdict.parts.map((part) => part.tone), ["muted"]);
  });
  it("is calm only when nothing waits, and keeps offline hosts in the sentence", () => {
    const verdict = hostsVerdict({ status: "ok", counts: { ...counts, attention: 0 } })!;
    assert.equal(verdictText(verdict), "Nothing needs you · 3 of 9 offline");
    assert.equal(verdict.lead.tone, "ok");
  });
  it("counts the hosts online when none is offline", () => {
    assert.equal(verdictText(hostsVerdict({ status: "ok", counts: { total: 4, online: 3, offline: 0, attention: 1 } })!), "1 host needs you · 3 of 4 online");
  });
  it("never counts an unread list as 0", () => {
    // The list's error alert names the failure; no amber sentence repeats it above (P1-9).
    assert.equal(hostsVerdict({ status: "error" }), null);
    assert.equal(verdictText(hostsVerdict({ status: "pending" })!), "Checking what needs you…");
    assert.equal(hostsVerdict({ status: "denied" }), null);
  });
  it("says there are no hosts instead of calling an empty fleet calm", () => {
    assert.equal(verdictText(hostsVerdict({ status: "ok", counts: { total: 0, online: 0, offline: 0, attention: 0 } })!), "No hosts yet");
  });
});
