import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RunnerStatus } from "../../api/runner";

const needsYouModule: string = "./needs-you.ts";
const runnerModule: string = "./runner-state.ts";
const { needsYou, NEEDS_YOU_LIMIT, NEEDS_YOU_ACTION } = (await import(needsYouModule)) as typeof import("./needs-you");
const { failedRunnerEngines, runnerToken } = (await import(runnerModule)) as typeof import("./runner-state");

type Input = import("./needs-you").NeedsYouInput;

const ok = <T>(value: T) => ({ status: "ok" as const, value });
const quiet: Input = {
  approvals: ok(0),
  agents: ok(0),
  runner: ok("ready"),
  accounts: ok({ attention: 0 }),
};

describe("needs you", () => {
  it("says nothing is pending only once every readable signal answered", () => {
    assert.deepEqual(needsYou(quiet), { rows: [], notices: [], failed: [], denied: [], pending: false, calm: true });
    assert.equal(needsYou({ ...quiet, agents: { status: "pending" } }).calm, false);
    assert.equal(needsYou({ ...quiet, agents: { status: "pending" } }).pending, true);
    // A signal this operator may not read is neither counted nor missing.
    assert.equal(needsYou({ ...quiet, runner: { status: "hidden" }, agents: { status: "hidden" } }).calm, true);
  });

  it("names a failed signal instead of counting it as zero", () => {
    const state = needsYou({ ...quiet, runner: { status: "error" }, approvals: ok(2) });
    assert.equal(state.calm, false);
    assert.deepEqual(state.failed, [{ id: "runner", label: "the credential runner" }]);
    assert.deepEqual(state.rows.map((entry) => entry.id), ["approvals"]);
  });

  it("names a refused signal as no access, apart from failures, and never calls the list calm", () => {
    const state = needsYou({ ...quiet, agents: { status: "denied" }, accounts: { status: "denied" }, resets: { status: "denied" } });
    assert.deepEqual(state.failed, []);
    assert.deepEqual(state.denied, [{ id: "agents", label: "waiting agents" }, { id: "accounts", label: "accounts" }]);
    assert.equal(state.calm, false);
  });

  it("opens the renewal of the one account whose login needs it", () => {
    const base = { approvals: ok(0), agents: ok(0), runner: ok("ready" as const) };
    const one = needsYou({ ...base, accounts: ok({ attention: 1, renew: 7 }) });
    assert.equal(one.rows[0]!.href, "/accounts?login=7");
    assert.equal(one.rows[0]!.text, "1 account sign-in needs attention");
    // Several accounts, or no renewal id: the tab of the first listed engine (OVERVIEW-10), else the list.
    assert.equal(needsYou({ ...base, accounts: ok({ attention: 2, renew: 7, engine: "kimi" }) }).rows[0]!.href, "/accounts?engine=kimi");
    assert.equal(needsYou({ ...base, accounts: ok({ attention: 1, renew: null, engine: "grok" }) }).rows[0]!.href, "/accounts?engine=grok");
    assert.equal(needsYou({ ...base, accounts: ok({ attention: 1, renew: null }) }).rows[0]!.href, "/accounts");
  });

  it("lists banked resets only on the server's advice, in the warning tone (D-11)", () => {
    const row = needsYou({ ...quiet, resets: ok({ useNow: 2, inWindow: 1 }) }).rows[0]!;
    assert.deepEqual(row, {
      id: "resets", count: 3, tone: "warning", href: "/accounts?engine=claude",
      text: "2 banked resets are worth using now", detail: "1 banked reset is worth using in its window",
    });
    const later = needsYou({ ...quiet, resets: ok({ useNow: 0, inWindow: 2 }) }).rows[0]!;
    assert.equal(later.text, "2 banked resets are worth using in their window");
    assert.equal(later.tone, "warning");
    // Nothing advised: no row, whatever expires (an unneeded reset lapses harmlessly).
    assert.deepEqual(needsYou({ ...quiet, resets: ok({ useNow: 0, inWindow: 0 }) }).rows, []);
  });

  it("lists one row per signal, in order, each with a count and its owning page", () => {
    const state = needsYou({
      approvals: ok(1),
      agents: ok(3),
      runner: ok("unavailable"),
      accounts: ok({ attention: 2 }),
    });
    assert.ok(state.rows.length <= NEEDS_YOU_LIMIT);
    assert.deepEqual(
      state.rows.map(({ id, count, href }) => [id, count, href]),
      [
        ["approvals", 1, "/hosts?insecure=1"],
        ["agents", 3, "/agents"],
        ["runner", 1, "/dashboard#runner"],
        ["accounts", 2, "/accounts"],
      ],
    );
    assert.equal(state.rows[0]!.text, "1 host is asking for access");
    assert.equal(state.rows[1]!.text, "3 agents need you");
    // Only logins that need attention: no "near quota" half and no split behind the count.
    assert.equal(state.rows[3]!.text, "2 account sign-ins need attention");
    assert.equal(state.rows[3]!.detail, undefined);
    assert.equal(state.rows[3]!.tone, "danger");
  });

  it("names the credential check only when the service itself cannot check (D-9)", () => {
    const down = needsYou({ ...quiet, runner: ok("unavailable") }).rows[0]!;
    assert.deepEqual(down, { id: "runner", count: 1, tone: "danger", href: "/dashboard#runner", text: "The credential check cannot run: new credentials cannot be stored" });
    // Not configured is how the installation is set up, not something waiting on a person: calm.
    assert.equal(needsYou({ ...quiet, runner: ok("unconfigured") }).calm, true);
    assert.deepEqual(needsYou({ ...quiet, runner: ok("none") }).rows, []);
  });

  it("turns what this operator may not act on into a neutral notice, keeping the list calm (D-8)", () => {
    const state = needsYou({ ...quiet, approvals: ok(1), agents: ok(2), accounts: ok({ attention: 1 }), act: { approvals: false, agents: false } });
    assert.deepEqual(state.rows.map((row) => row.id), ["accounts"]);
    assert.deepEqual(state.notices, [
      { id: "approvals", text: "1 host is asking an operator for access", href: "/hosts?insecure=1" },
      { id: "agents", text: "2 agents are waiting for an operator", href: "/agents" },
    ]);
    // Notices alone leave nothing that needs this operator.
    const only = needsYou({ ...quiet, agents: ok(1), act: { agents: false } });
    assert.equal(only.calm, true);
    assert.deepEqual(only.rows, []);
    assert.equal(only.notices[0]!.text, "1 agent is waiting for an operator");
    assert.equal(needsYou({ ...quiet, runner: ok("unavailable"), act: { runner: false } }).notices[0]!.text, "The credential check cannot run until an operator fixes it");
    // Every signal names the capability that acts on it.
    assert.deepEqual(Object.keys(NEEDS_YOU_ACTION).sort(), ["accounts", "agents", "approvals", "freshStarts", "keyRequests", "keys", "questions", "resets", "runner", "stops", "wakes"]);
  });

  it("lists work waiting for a fresh-start approval and stuck wake-ups only when readable (D-12)", () => {
    const state = needsYou({ ...quiet, agents: ok(1), stops: ok(1), freshStarts: ok(2), wakes: ok(1) });
    // Released work sits beside the agents it blocks; a stuck wake-up waits for its next due time, so it comes last.
    assert.deepEqual(state.rows.map(({ id, count, href, tone }) => [id, count, href, tone]), [
      ["agents", 1, "/agents", "warning"],
      ["freshStarts", 2, "/agent-messaging?view=deliveries&needs=fresh_start", "warning"],
      ["stops", 1, "/accounts#quota-stops", "warning"],
      ["wakes", 1, "/schedules", "warning"],
    ]);
    assert.equal(state.rows[1]!.text, "2 work items wait for a fresh-start approval");
    assert.equal(state.rows[3]!.text, "1 wake-up is stuck until you act");
    assert.equal(needsYou({ ...quiet, freshStarts: ok(1) }).rows[0]!.text, "1 work item waits for a fresh-start approval");
    assert.equal(needsYou({ ...quiet, wakes: ok(3) }).rows[0]!.text, "3 wake-ups are stuck until you act");
    // Nothing waiting, or an operator who may not release them: no row, and calm stays calm.
    assert.equal(needsYou({ ...quiet, freshStarts: ok(0), wakes: ok(0) }).calm, true);
    assert.equal(needsYou({ ...quiet, freshStarts: { status: "hidden" }, wakes: { status: "hidden" } }).calm, true);
    assert.deepEqual(needsYou({ ...quiet, freshStarts: { status: "error" }, wakes: { status: "error" } }).failed, [
      { id: "freshStarts", label: "fresh-start approvals" },
      { id: "wakes", label: "wake-ups" },
    ]);
  });

  it("lists board questions waiting for this operator right after the agents, only when readable (N5)", () => {
    const state = needsYou({ ...quiet, agents: ok(1), questions: ok(3), freshStarts: ok(1) });
    assert.deepEqual(state.rows.map(({ id, count, href, tone }) => [id, count, href, tone]), [
      ["agents", 1, "/agents", "warning"],
      ["questions", 3, "/project-questions", "warning"],
      ["freshStarts", 1, "/agent-messaging?view=deliveries&needs=fresh_start", "warning"],
    ]);
    assert.equal(state.rows[1]!.text, "3 questions wait for your answer");
    assert.equal(needsYou({ ...quiet, questions: ok(1) }).rows[0]!.text, "1 question waits for your answer");
    // Hidden (no projects.participate or the board off) is neither counted nor named; a failed read is named.
    assert.equal(needsYou({ ...quiet, questions: { status: "hidden" } }).calm, true);
    assert.deepEqual(needsYou({ ...quiet, questions: { status: "error" } }).failed, [{ id: "questions", label: "project questions" }]);
    assert.equal(NEEDS_YOU_ACTION.questions, "projects.participate");
    // Eleven kinds, eleven rows at most: the cap never hides a kind.
    const all = needsYou({ ...quiet, approvals: ok(1), agents: ok(1), questions: ok(1), runner: ok("unavailable"), accounts: ok({ attention: 1 }), keys: ok({ refused: 2, name: null }), resets: ok({ useNow: 1, inWindow: 0 }), stops: ok(1), freshStarts: ok(1), wakes: ok(1), keyRequests: ok(1) });
    assert.equal(all.rows.length, 11);
    assert.equal(NEEDS_YOU_LIMIT, 11);
  });

  it("lists agents asking for an API key, and only tells an operator who may not answer", () => {
    assert.deepEqual(needsYou({ ...quiet, keyRequests: ok(1) }).rows, [{ id: "keyRequests", count: 1, tone: "warning", href: "/api-keys", text: "1 agent asks for an API key" }]);
    assert.equal(needsYou({ ...quiet, keyRequests: ok(1), act: { keyRequests: false } }).notices[0]!.text, "1 API key request waits for an operator");
    assert.equal(needsYou({ ...quiet, keyRequests: { status: "hidden" } }).calm, true);
  });

  it("names the app key whose requests are refused, in red, and opens the keys", () => {
    assert.deepEqual(needsYou({ ...quiet, keys: ok({ refused: 1, name: "Jarvis" }) }).rows, [
      { id: "keys", count: 1, tone: "danger", href: "/api-keys", text: "Requests with the app key Jarvis are refused" },
    ]);
    assert.equal(needsYou({ ...quiet, keys: ok({ refused: 2, name: null }) }).rows[0]!.text, "Requests with 2 app keys are refused");
    assert.equal(needsYou({ ...quiet, keys: ok({ refused: 0, name: null }) }).calm, true);
    assert.equal(needsYou({ ...quiet, keys: { status: "hidden" } }).calm, true);
    assert.deepEqual(needsYou({ ...quiet, keys: { status: "error" } }).failed, [{ id: "keys", label: "app keys" }]);
    // Who may only look reads it as plain words (D-8).
    assert.deepEqual(needsYou({ ...quiet, keys: ok({ refused: 1, name: "Jarvis" }), act: { keys: false } }).notices, [
      { id: "keys", text: "1 app key with refused requests waits for an operator", href: "/api-keys" },
    ]);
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

  it("never lists open access: it closes by itself, so it is plain status on Hosts (C1)", () => {
    // The input has no open-access signal at all; a stray one is ignored.
    const withAccess = { ...quiet, access: ok({ windows: 2, fleetUntil: "2026-11-20T12:00:00Z" }) } as Input;
    const state = needsYou(withAccess);
    assert.deepEqual(state.rows, []);
    assert.equal(state.calm, true);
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
