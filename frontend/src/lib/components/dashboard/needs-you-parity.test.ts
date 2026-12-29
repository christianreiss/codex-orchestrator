/**
 * Parity gate between the Overview's "Needs you" and Chatty's starters: the API
 * ports these rules (api/src/services/chatty/needs-you.ts) and asserts the same
 * fixture in api/test/unit/chatty/needs-you.test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

// Console modules import each other without extensions (Vite resolves them); node needs the `.ts`.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const signalsModule: string = "./needs-you-signals.ts";
const needsYouModule: string = "./needs-you.ts";
const accessModule: string = "../hosts/access-requests.ts";
const { accountsSignal, agentsSignal, keysSignal, resetsSignal, runnerSignal } = (await import(signalsModule)) as typeof import("./needs-you-signals");
const { needsYou } = (await import(needsYouModule)) as typeof import("./needs-you");
const { actionableRequests } = (await import(accessModule)) as typeof import("../hosts/access-requests");

const fixture = JSON.parse(readFileSync(new URL("../../../../../api/test/fixtures/needs-you-parity.json", import.meta.url), "utf8"));
const ok = <T>(value: T) => ({ status: "ok" as const, value });

describe("Needs you parity fixture", () => {
  it("derives the rows the API's starters assert", () => {
    const now = Date.parse(fixture.now);
    const enabled = fixture.enabled_engines;
    // Access requests: the rule every console count of "hosts asking for access" uses (OVERVIEW-04).
    const approvals = actionableRequests(fixture.approvals.requests, now).length;
    assert.equal(approvals, fixture.expected.approvals);
    const agents = agentsSignal(fixture.agents.sessions);
    const runner = runnerSignal(fixture.runner, enabled);
    const accounts = accountsSignal(fixture.accounts, (engine: string) => enabled.includes(engine), fixture.can_login);
    const resets = resetsSignal(fixture.accounts, (engine: string) => enabled.includes(engine));
    const keys = keysSignal(fixture.keys, now);
    assert.deepEqual({ agents, runner, accounts, keys, resets }, {
      agents: fixture.expected.agents, runner: fixture.expected.runner, accounts: fixture.expected.accounts, keys: fixture.expected.keys, resets: fixture.expected.resets,
    });
    const state = needsYou({
      approvals: ok(approvals), agents: ok(agents), runner: ok(runner),
      accounts: ok(accounts), keys: ok(keys), resets: ok(resets), stops: ok(fixture.stops),
      freshStarts: ok(fixture.fresh_starts), wakes: ok(fixture.wakes), questions: ok(fixture.questions), keyRequests: ok(fixture.key_requests),
    });
    assert.deepEqual(state.rows, fixture.expected.rows);
    // D-8: what this role may not act on is a neutral notice, never a row.
    const limited = needsYou({
      approvals: ok(approvals), agents: ok(agents), runner: ok(runner),
      accounts: ok(accounts), keys: ok(keys), resets: ok(resets), stops: ok(fixture.stops),
      freshStarts: ok(fixture.fresh_starts), wakes: ok(fixture.wakes), questions: ok(fixture.questions), keyRequests: ok(fixture.key_requests), act: fixture.without_action.act,
    });
    assert.deepEqual(limited.rows.map((row) => row.id), fixture.without_action.rows);
    assert.deepEqual(limited.notices, fixture.without_action.notices);
  });
});
