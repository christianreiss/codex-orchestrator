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
const { accessSignal, accountsSignal, agentsSignal, resetsSignal, runnerSignal } = (await import(signalsModule)) as typeof import("./needs-you-signals");
const { needsYou } = (await import(needsYouModule)) as typeof import("./needs-you");

const fixture = JSON.parse(readFileSync(new URL("../../../../../api/test/fixtures/needs-you-parity.json", import.meta.url), "utf8"));
const ok = <T>(value: T) => ({ status: "ok" as const, value });

describe("Needs you parity fixture", () => {
  it("derives the rows the API's starters assert", () => {
    const now = Date.parse(fixture.now);
    const enabled = fixture.enabled_engines;
    const agents = agentsSignal(fixture.agents.sessions);
    const access = accessSignal(fixture.access.hosts, fixture.access.fleet_window, now);
    const runner = runnerSignal(fixture.runner, enabled);
    const accounts = accountsSignal(fixture.accounts, (engine: string) => enabled.includes(engine), fixture.can_login);
    const resets = resetsSignal(fixture.accounts, (engine: string) => enabled.includes(engine), now);
    assert.deepEqual({ agents, access, runner, accounts, resets }, {
      agents: fixture.expected.agents, access: fixture.expected.access, runner: fixture.expected.runner, accounts: fixture.expected.accounts, resets: fixture.expected.resets,
    });
    const state = needsYou({
      approvals: ok(fixture.approvals), agents: ok(agents), access: ok(access), runner: ok(runner),
      accounts: ok(accounts), resets: ok(resets), stops: ok(fixture.stops), feedback: ok(fixture.feedback),
    });
    assert.deepEqual(state.rows, fixture.expected.rows);
  });
});
