import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./hosts-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const { hostsVerdict, hostDetailVerdict } = (await import(verdictModule)) as typeof import("./hosts-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

const counts = { total: 9, online: 5, offline: 3, needsYou: 2, notInstalled: 1 };

describe("hosts verdict", () => {
  it("leads with the hosts that need you, then offline, not installed and online", () => {
    const verdict = hostsVerdict({ status: "ok", counts })!;
    assert.equal(verdictText(verdict), "2 hosts need you · 3 offline · 1 not installed yet · 5 of 9 online");
    assert.equal(verdict.lead.tone, "warning");
  });
  it("is calm only when nothing waits, and keeps offline hosts in the sentence", () => {
    const verdict = hostsVerdict({ status: "ok", counts: { ...counts, needsYou: 0 } })!;
    assert.equal(verdictText(verdict), "Nothing needs you · 3 offline · 1 not installed yet · 5 of 9 online");
    assert.equal(verdict.lead.tone, "ok");
  });
  it("never counts an unread list as 0", () => {
    assert.equal(verdictText(hostsVerdict({ status: "error" })!), "Could not check hosts");
    assert.equal(verdictText(hostsVerdict({ status: "pending" })!), "Checking what needs you…");
    assert.equal(hostsVerdict({ status: "denied" }), null);
  });
  it("says there are no hosts instead of calling an empty fleet calm", () => {
    assert.equal(verdictText(hostsVerdict({ status: "ok", counts: { total: 0, online: 0, offline: 0, needsYou: 0, notInstalled: 0 } })!), "No hosts yet");
  });
});

describe("host detail verdict", () => {
  const item = (id: string, tone: "warning" | "info") => ({ id, tone, text: id });
  it("counts warnings as what needs you and the rest as suggested steps", () => {
    assert.equal(verdictText(hostDetailVerdict([item("offline", "warning"), item("auth-stale", "info"), item("agent-drift", "info")], "ok")), "1 thing needs you · 2 suggested steps");
    assert.equal(verdictText(hostDetailVerdict([], "ok")), "Nothing needs you");
  });
  it("names an access-request read that failed instead of calling the host calm", () => {
    assert.equal(verdictText(hostDetailVerdict([], "error")), "Could not check access requests");
    assert.equal(verdictText(hostDetailVerdict([], "denied")), "Nothing you can see needs you");
  });
});
