import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./hosts-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const { hostsVerdict, hostDetailVerdict } = (await import(verdictModule)) as typeof import("./hosts-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

const counts = { total: 9, online: 5, offline: 3, attention: 2 };

describe("hosts verdict", () => {
  it("leads with the hosts that need attention, then offline and online as plain status", () => {
    const verdict = hostsVerdict({ status: "ok", counts })!;
    assert.equal(verdictText(verdict), "2 hosts need attention · 3 offline · 5 of 9 online");
    assert.equal(verdict.lead.tone, "warning");
    // Offline repairs itself when the host returns (C1): never a warning part.
    assert.deepEqual(verdict.parts.map((part) => part.tone), ["muted", "muted"]);
  });
  it("is calm only when nothing waits, and keeps offline hosts in the sentence", () => {
    const verdict = hostsVerdict({ status: "ok", counts: { ...counts, attention: 0 } })!;
    assert.equal(verdictText(verdict), "Nothing needs attention · 3 offline · 5 of 9 online");
    assert.equal(verdict.lead.tone, "ok");
  });
  it("never counts an unread list as 0", () => {
    // The list's error alert names the failure; no amber sentence repeats it above (P1-9).
    assert.equal(hostsVerdict({ status: "error" }), null);
    assert.equal(verdictText(hostsVerdict({ status: "pending" })!), "Checking what needs attention…");
    assert.equal(hostsVerdict({ status: "denied" }), null);
  });
  it("says there are no hosts instead of calling an empty fleet calm", () => {
    assert.equal(verdictText(hostsVerdict({ status: "ok", counts: { total: 0, online: 0, offline: 0, attention: 0 } })!), "No hosts yet");
  });
});

describe("host detail verdict", () => {
  const item = { id: "not-installed" as const, text: "Run the install command on the machine", action: "Show install command", hint: "", fix: "install" as const };
  it("counts each call to action, and nothing else", () => {
    assert.equal(verdictText(hostDetailVerdict([item], "ok")), "1 thing needs attention");
    assert.equal(verdictText(hostDetailVerdict([], "ok")), "Nothing needs attention");
  });
  it("names an access-request read that failed instead of calling the host calm", () => {
    assert.equal(verdictText(hostDetailVerdict([], "error")), "Could not check access requests");
    assert.equal(verdictText(hostDetailVerdict([], "denied")), "Nothing you can see needs attention");
  });
});
