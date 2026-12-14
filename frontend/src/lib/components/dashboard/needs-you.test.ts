import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunnerStatus } from "../../api/runner";

const needsYouModule: string = "./needs-you.ts";
const runnerModule: string = "./runner-state.ts";
const { needsYou, NEEDS_YOU_LIMIT } = (await import(needsYouModule)) as typeof import("./needs-you");
const { failedRunnerEngines, runnerToken } = (await import(runnerModule)) as typeof import("./runner-state");

type Input = import("./needs-you").NeedsYouInput;

const ok = <T>(value: T) => ({ status: "ok" as const, value });
const quiet: Input = {
  approvals: ok(0),
  agents: ok(0),
  access: ok({ windows: 0, fleetUntil: null }),
  runner: ok(0),
  accounts: ok({ attention: 0 }),
};

describe("needs you", () => {
  it("says nothing is pending only once every readable signal answered", () => {
    assert.deepEqual(needsYou(quiet), { rows: [], failed: [], denied: [], pending: false, calm: true });
    assert.equal(needsYou({ ...quiet, agents: { status: "pending" } }).calm, false);
    assert.equal(needsYou({ ...quiet, agents: { status: "pending" } }).pending, true);
    // A signal this operator may not read is neither counted nor missing.
    assert.equal(needsYou({ ...quiet, runner: { status: "hidden" }, agents: { status: "hidden" } }).calm, true);
  });

  it("names a failed signal instead of counting it as zero", () => {
    const state = needsYou({ ...quiet, runner: { status: "error" }, approvals: ok(2) });
    assert.equal(state.calm, false);
    assert.deepEqual(state.failed, [{ id: "runner", label: "engine credentials" }]);
    assert.deepEqual(state.rows.map((entry) => entry.id), ["approvals"]);
  });

  it("names a refused signal as no access, apart from failures, and never calls the list calm", () => {
    const state = needsYou({ ...quiet, agents: { status: "denied" }, accounts: { status: "denied" }, resets: { status: "denied" } });
    assert.deepEqual(state.failed, []);
    assert.deepEqual(state.denied, [{ id: "agents", label: "waiting agents" }, { id: "accounts", label: "accounts" }]);
    assert.equal(state.calm, false);
  });

  it("opens the renewal of the one account whose login needs it", () => {
    const base = { approvals: ok(0), agents: ok(0), access: ok({ windows: 0, fleetUntil: null }), runner: ok(0) };
    const one = needsYou({ ...base, accounts: ok({ attention: 1, renew: 7 }) });
    assert.equal(one.rows[0]!.href, "/accounts?login=7");
    assert.equal(one.rows[0]!.text, "1 account sign-in needs attention");
    // Several accounts, or no renewal id: the list itself.
    assert.equal(needsYou({ ...base, accounts: ok({ attention: 2, renew: 7 }) }).rows[0]!.href, "/accounts");
    assert.equal(needsYou({ ...base, accounts: ok({ attention: 1, renew: null }) }).rows[0]!.href, "/accounts");
  });

  it("names banked resets that expire within 10 days and carries the soonest end", () => {
    const row = needsYou({ ...quiet, resets: ok({ expiring: 2, useNow: 1, firstExpiry: "2026-12-06T10:00:00.000Z" }) }).rows[0]!;
    assert.deepEqual(row, {
      id: "resets", count: 2, tone: "warning", href: "/accounts?engine=claude",
      text: "2 banked resets expire within 10 days", detail: "1 banked reset is worth using now", until: "2026-12-06T10:00:00.000Z", untilLead: "the first",
    });
    // One reset has no "first": the sentence continues with the time alone.
    const single = needsYou({ ...quiet, resets: ok({ expiring: 1, useNow: 0, firstExpiry: "2026-12-06T10:00:00.000Z" }) }).rows[0]!;
    assert.equal(single.text, "1 banked reset expires within 10 days");
    assert.equal(single.until, "2026-12-06T10:00:00.000Z");
    assert.equal("untilLead" in single, false);
    // Nothing expiring: the row leads with the advice and names no end.
    const advice = needsYou({ ...quiet, resets: ok({ expiring: 0, useNow: 1, firstExpiry: null }) }).rows[0]!;
    assert.equal(advice.text, "1 banked reset is worth using now");
    assert.equal(advice.tone, "info");
    assert.equal("until" in advice, false);
  });

  it("lists one row per signal, in order, each with a count and its owning page", () => {
    const state = needsYou({
      approvals: ok(1),
      agents: ok(3),
      access: ok({ windows: 2, fleetUntil: null }),
      runner: ok(1),
      accounts: ok({ attention: 2 }),
    });
    assert.ok(state.rows.length <= NEEDS_YOU_LIMIT);
    assert.deepEqual(
      state.rows.map(({ id, count, href }) => [id, count, href]),
      [
        ["approvals", 1, "/hosts?insecure=1"],
        ["agents", 3, "/agents"],
        ["access", 2, "/hosts?insecure=1"],
        ["runner", 1, "/dashboard?tab=runner"],
        ["accounts", 2, "/accounts"],
      ],
    );
    assert.equal(state.rows[0]!.text, "1 host is asking for access");
    assert.equal(state.rows[1]!.text, "3 agents are waiting for your answer");
    assert.equal(state.rows[2]!.text, "Open access on 2 hosts");
    // Only logins that need attention: no "near quota" half and no split behind the count.
    assert.equal(state.rows[4]!.text, "2 account sign-ins need attention");
    assert.equal(state.rows[4]!.detail, undefined);
    assert.equal(state.rows[4]!.tone, "danger");
  });

  it("lists open quota stops after accounts, and leaves them out when hidden", () => {
    const state = needsYou({ ...quiet, accounts: ok({ attention: 1 }), stops: ok(2) });
    assert.deepEqual(state.rows.map(({ id, count, href }) => [id, count, href]), [
      ["accounts", 1, "/accounts"],
      ["stops", 2, "/accounts#quota-stops"],
    ]);
    assert.equal(state.rows[1]!.text, "2 sessions stopped at a usage limit wait for a resume");
    assert.equal(needsYou({ ...quiet, stops: ok(1) }).rows[0]!.text, "1 session stopped at a usage limit waits for a resume");
    assert.equal(needsYou({ ...quiet, stops: { status: "hidden" } }).calm, true);
    assert.deepEqual(needsYou({ ...quiet, stops: { status: "error" } }).failed, [{ id: "stops", label: "stopped sessions" }]);
  });

  it("puts open access for all hosts in the open access row", () => {
    const fleetOnly = needsYou({ ...quiet, access: ok({ windows: 0, fleetUntil: "2026-11-20T12:00:00Z" }) }).rows[0]!;
    assert.equal(fleetOnly.text, "Open access for all hosts");
    assert.equal(fleetOnly.tone, "danger");
    const both = needsYou({ ...quiet, access: ok({ windows: 1, fleetUntil: "2026-11-20T12:00:00Z" }) }).rows[0]!;
    assert.equal(both.text, "Open access for all hosts, plus 1 host");
    assert.equal(both.count, 2);
  });
});

describe("runner state", () => {
  const base: RunnerStatus = { configured: true, url: "http://runner", ready: true, detail: "" };

  it("fails an engine the runner reported failing, and every engine when it is unreachable", () => {
    const runner = { ...base, engines: { codex: { state: "fail" }, claude: { state: "ok" } } };
    assert.deepEqual(failedRunnerEngines(runner, ["codex", "claude", "grok", "kimi"]), ["codex"]);
    assert.deepEqual(failedRunnerEngines({ ...base, ready: false }, ["codex", "claude"]), ["codex", "claude"]);
  });

  it("does not count a runner that is not configured or not yet read as failing", () => {
    assert.equal(runnerToken({ ...base, configured: false }, "codex"), "unconfigured");
    assert.equal(runnerToken(null, "codex"), "idle");
    assert.deepEqual(failedRunnerEngines({ ...base, configured: false, ready: false }, ["codex"]), []);
  });

  it("reads the older combined result when an engine has no entry of its own", () => {
    assert.equal(runnerToken({ ...base, last_result: { claude: { state: "fail" } } }, "claude"), "fail");
  });
});
