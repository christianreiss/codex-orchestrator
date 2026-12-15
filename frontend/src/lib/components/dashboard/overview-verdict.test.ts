import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./overview-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const { overviewVerdict } = (await import(verdictModule)) as typeof import("./overview-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

type Input = Parameters<typeof overviewVerdict>[0];
const calm: Input["needs"] = { rows: [], failed: [], denied: [], pending: false };
const base: Input = {
  needs: calm,
  hosts: { status: "ok", value: { total: 8, online: 5 } },
  agents: { status: "ok", value: { live: 2, working: 1 } },
  quota: { status: "ok", value: [{ label: "Codex", verdict: "on_course", noRoom: false }] },
};
const row = (count: number, tone: "warning" | "danger" = "warning") => ({ id: "agents" as const, count, tone, text: "", href: "/agents" });

describe("Overview verdict", () => {
  it("leads with the Needs you count, then quota, then activity", () => {
    const verdict = overviewVerdict({
      ...base,
      needs: { ...calm, rows: [row(1), row(2)] },
      quota: { status: "ok", value: [{ label: "Claude", verdict: "hot", noRoom: false }, { label: "Codex", verdict: "on_course", noRoom: false }] },
    });
    // Two rows of 1 and 2, and Claude's Too hot pace once (C-16).
    assert.equal(verdictText(verdict), "4 things need you · Claude pace too hot · 5 of 8 hosts online · 1 agent working");
    assert.equal(verdict.lead.tone, "warning");
  });
  it("counts a Too hot pace once per engine, never Tight, and never says Nothing needs you beside it (C-16)", () => {
    const hotOnly = overviewVerdict({ ...base, quota: { status: "ok", value: [{ label: "Claude", verdict: "hot", noRoom: false }, { label: "Codex", verdict: "tight", noRoom: false }] } });
    assert.equal(verdictText(hotOnly), "1 thing needs you · Claude pace too hot · Codex pace tight · 5 of 8 hosts online · 1 agent working");
    assert.equal(hotOnly.lead.tone, "warning");
    const tightOnly = overviewVerdict({ ...base, quota: { status: "ok", value: [{ label: "Codex", verdict: "tight", noRoom: false }] } });
    assert.equal(tightOnly.lead.text, "Nothing needs you");
    // Two hot engines are two things; a hot engine with no room still counts once.
    const two = overviewVerdict({ ...base, quota: { status: "ok", value: [{ label: "Claude", verdict: "hot", noRoom: true }, { label: "Kimi Code", verdict: "hot", noRoom: false }] } });
    assert.equal(two.lead.text, "2 things need you");
    // An engine already in the counted sign-in row is not counted again for its pace.
    const signedIn = overviewVerdict({
      ...base,
      needs: { ...calm, rows: [{ id: "accounts" as const, count: 1, tone: "danger" as const, text: "", href: "/accounts" }] },
      quota: { status: "ok", value: [{ label: "Claude", verdict: "hot", noRoom: false, signIn: true }] },
    });
    assert.equal(signedIn.lead.text, "1 thing needs you");
    assert.equal(signedIn.lead.tone, "danger");
  });
  it("takes the danger tone when any row is a failure", () => {
    assert.equal(overviewVerdict({ ...base, needs: { ...calm, rows: [row(1, "danger")] } }).lead.tone, "danger");
  });
  it("is calm only when every readable signal answered and none waits", () => {
    const verdict = overviewVerdict(base);
    assert.equal(verdict.lead.text, "Nothing needs you");
    assert.equal(verdict.lead.tone, "ok");
    assert.equal(verdictText(verdict), "Nothing needs you · quota on course · 5 of 8 hosts online · 1 agent working");
  });
  it("names an unreadable signal instead of claiming calm", () => {
    const verdict = overviewVerdict({ ...base, needs: { ...calm, failed: [{ id: "approvals", label: "access requests" }, { id: "agents", label: "waiting agents" }] } });
    assert.equal(verdict.lead.text, "Could not check access requests and waiting agents");
    assert.equal(verdict.lead.tone, "warning");
  });
  it("never claims calm past a refused read", () => {
    const verdict = overviewVerdict({ ...base, needs: { ...calm, denied: [{ id: "accounts", label: "accounts" }] } });
    assert.equal(verdict.lead.text, "Nothing you can see needs you");
    assert.notEqual(verdict.lead.tone, "ok");
  });
  it("says it is still checking while a signal is pending", () => {
    assert.equal(overviewVerdict({ ...base, needs: { ...calm, pending: true } }).lead.text, "Checking what needs you…");
  });
  it("names quota by consequence, worst first, once per engine", () => {
    const verdict = overviewVerdict({ ...base, quota: { status: "ok", value: [
      { label: "Grok", verdict: "on_course", noRoom: true },
      { label: "Kimi Code", verdict: "hot", noRoom: true },
      { label: "Claude", verdict: "hot", noRoom: false },
      { label: "Codex", verdict: "on_course", noRoom: true, atLimit: true, pooled: true },
      { label: "Spare", verdict: "tight", noRoom: false },
    ] } });
    assert.deepEqual(verdict.parts.slice(0, 5).map((part) => part.text), ["Codex has no room left", "Kimi Code runs out before the reset", "Claude pace too hot", "Grok near quota", "Spare pace tight"]);
    // One tone source (quota_colour, C1, D-17): no room at all, a forecast that runs out before the
    // reset and a Too hot pace warn; near quota that lasts until the reset and a Tight pace do not.
    assert.deepEqual(verdict.parts.slice(0, 5).map((part) => part.tone), ["warning", "warning", "warning", "muted", "muted"]);
  });
  it("keeps a single account at 95 % that lasts until the reset out of the warning tone (review 2, P1-1)", () => {
    for (const verdict of ["on_course", "room", "unknown", null] as const) {
      const parts = overviewVerdict({ ...base, quota: { status: "ok", value: [{ label: "Grok", verdict, noRoom: true, pooled: false }] } }).parts;
      assert.deepEqual(parts.filter((part) => part.text.startsWith("Grok")).map((part) => [part.text, part.tone]), [["Grok near quota", "muted"]], String(verdict));
    }
  });
  it("never shows a zero for what it could not read", () => {
    const verdict = overviewVerdict({ ...base, hosts: { status: "error" }, agents: { status: "error" }, quota: { status: "error" } });
    assert.equal(verdictText(verdict), "Nothing needs you · quota unavailable · hosts unavailable · agents unavailable");
    assert.doesNotMatch(verdictText(verdict), /\b0\b/);
  });
  it("leaves out what is pending, refused or hidden", () => {
    const verdict = overviewVerdict({ ...base, hosts: { status: "pending" }, agents: { status: "denied" }, quota: { status: "hidden" } });
    assert.equal(verdictText(verdict), "Nothing needs you");
  });
  it("leaves out agents when none is live and says when there are no hosts", () => {
    const verdict = overviewVerdict({ ...base, hosts: { status: "ok", value: { total: 0, online: 0 } }, agents: { status: "ok", value: { live: 0, working: 0 } } });
    assert.equal(verdictText(verdict), "Nothing needs you · quota on course · no hosts yet");
  });
});
