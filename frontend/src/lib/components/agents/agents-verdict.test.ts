import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const verdictModule: string = "./agents-verdict.ts";
const textModule: string = "../../verdict/verdict.ts";
const { agentsVerdict } = (await import(verdictModule)) as typeof import("./agents-verdict");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

describe("agents verdict", () => {
  it("leads with the agents that need you, then who is working", () => {
    assert.equal(verdictText(agentsVerdict({ status: "ok", needs: 1, live: 5, working: 3 })!), "1 agent needs you · 3 agents working · 5 online");
    assert.equal(verdictText(agentsVerdict({ status: "ok", needs: 0, live: 0, working: 0 })!), "Nothing needs you · no agent online");
  });
  it("says the connections in the Graph, and what is unusual about them", () => {
    const ok = { status: "ok" as const, needs: 1, live: 5, working: 3 };
    assert.equal(verdictText(agentsVerdict({ ...ok, links: { agents: 9, connections: 4, quiet: 0, unattributed: 0 } })!), "1 agent needs you · 9 agents on 4 connections");
    assert.equal(verdictText(agentsVerdict({ ...ok, links: { agents: 1, connections: 1, quiet: 0, unattributed: 1 } })!), "1 agent needs you · 1 agent on 1 connection · 1 without a known connection");
    // At most two facts (VRD-1): a quiet link comes before an agent nobody can place.
    assert.equal(verdictText(agentsVerdict({ ...ok, links: { agents: 9, connections: 4, quiet: 2, unattributed: 1 } })!), "1 agent needs you · 9 agents on 4 connections · 2 gone quiet");
    // Not read yet: activity, never zero connections (INT-6).
    assert.equal(verdictText(agentsVerdict({ ...ok, links: null })!), "1 agent needs you · 3 agents working · 5 online");
  });
  it("stays calm only with rooms read, every send confirmed and a live link", () => {
    const ok = { status: "ok" as const, needs: 0, live: 2, working: 1 };
    assert.equal(verdictText(agentsVerdict({ ...ok, list: { roomsFailed: false, notSent: 0, current: true } })!), "Nothing needs you · 1 agent working · 2 online");
    assert.equal(verdictText(agentsVerdict({ ...ok, list: { roomsFailed: true, notSent: 0, current: true } })!), "Could not check rooms · 1 agent working · 2 online");
    assert.equal(verdictText(agentsVerdict({ ...ok, list: { roomsFailed: false, notSent: 1, current: true } })!), "Nothing needs you as of the last read · 1 not sent · 1 agent working · 2 online");
    assert.equal(agentsVerdict({ ...ok, list: { roomsFailed: false, notSent: 0, current: false } })!.lead.text, "Nothing needs you as of the last read");
    // A lost response is "not confirmed", never "not sent" (AGENTS-07).
    assert.equal(verdictText(agentsVerdict({ ...ok, list: { roomsFailed: false, notSent: 0, notConfirmed: 1, current: true } })!), "Nothing needs you as of the last read · 1 not confirmed · 1 agent working · 2 online");
  });
  it("never reads an unloaded list as calm", () => {
    assert.equal(verdictText(agentsVerdict({ status: "error", alerted: false })!), "Could not check agents");
    // The Chats list shows its own failure alert; the verdict does not repeat it (P1-9).
    assert.equal(agentsVerdict({ status: "error", alerted: true }), null);
    assert.equal(verdictText(agentsVerdict({ status: "pending" })!), "Checking what needs you…");
    assert.equal(verdictText(agentsVerdict({ status: "off" })!), "Agent sessions are off");
    assert.equal(agentsVerdict({ status: "denied" }), null);
  });
});
