import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { ProviderAccount } from "../../api/accounts";
import type { AgentSessionRow } from "../../api/agentSessions";

// Console modules import each other without extensions (Vite resolves them); node needs the `.ts`.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const overviewModule: string = "./overview.ts";
const stateModule: string = "../accounts/account-state.ts";
const overview = (await import(overviewModule)) as typeof import("./overview");
const { enginePools } = (await import(stateModule)) as typeof import("../accounts/account-state");
const runnerModule: string = "./runner-state.ts";
const { runnerHealth } = (await import(runnerModule)) as typeof import("./runner-state");

const NOW = Date.parse("2026-12-04T12:00:00Z");
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const noElapsed = () => null;

function account(id: number, engine: ProviderAccount["engine"], usage: Partial<ProviderAccount["usage"]> = {}, patch: Partial<ProviderAccount> = {}): ProviderAccount {
  return {
    id, engine, label: `${engine}-${id}`, state: "enabled", verification_state: "verified", verification_reason: null,
    verification_checked_at: null, generation: 1, sessions: [], login_health: "ok",
    usage: { supported: true, stale: false, fetched_at: at(-1), short_used_percent: null, short_resets_at: null, weekly_used_percent: null, weekly_resets_at: null, ...usage },
    ...patch,
  } as ProviderAccount;
}
const pool = (accounts: ProviderAccount[]) => enginePools(accounts)[0]!;

describe("engine windows", () => {
  it("puts Codex and Claude windows into the two columns as the pool mean", () => {
    const windows = overview.engineWindows(pool([
      account(1, "claude", { short_used_percent: 10, short_limit_seconds: 18000, weekly_used_percent: 40, weekly_limit_seconds: 604800, weekly_resets_at: at(20) }),
      account(2, "claude", { short_used_percent: 30, short_limit_seconds: 18000, weekly_used_percent: 60, weekly_limit_seconds: 604800, weekly_resets_at: at(70) }),
    ]), noElapsed, NOW);
    assert.equal(windows.short?.short, "5-hour");
    assert.equal(windows.short?.value, 20);
    assert.equal(windows.long?.short, "Weekly");
    assert.equal(windows.long?.value, 50);
    assert.equal(windows.long?.reset, at(20));
    assert.deepEqual(windows.extra, []);
    // The mean hides that one of them is further on: it is named beside it.
    assert.deepEqual(overview.coverage(windows.long!), { text: "average of 2", highest: { percent: 60, name: "claude-2" } });
  });

  it("keeps Kimi's monthly windows out of the columns, in one caption", () => {
    const kimi = account(8, "kimi", { windows: [
      { kind: "five_hour", used_percent: 0, resets_at: at(2) }, { kind: "weekly", used_percent: 12, resets_at: at(50) },
      { kind: "month_total", used_percent: 24, resets_at: at(400) }, { kind: "month_code", used_percent: 18, resets_at: at(400) },
    ] });
    const windows = overview.engineWindows(pool([kimi]), noElapsed, NOW);
    assert.equal(windows.short?.value, 0);
    assert.equal(windows.long?.short, "Weekly");
    assert.equal(overview.extraWindowsText(windows.extra), "Monthly 24% · code 18%");
    assert.equal(overview.coverage(windows.long!), null);
    // poolResets does not read Kimi's window list: the pool's own weekly window gives the reset, unnamed.
    assert.deepEqual(overview.engineNextReset(pool([kimi]), windows, NOW), { at: at(50), window: "Weekly", account: null });
  });

  it("draws Grok's one billing period in the long column and names its word", () => {
    const grok = account(7, "grok", { current_window: { used_percent: 38, period: "monthly", starts_at: null, resets_at: at(480), shared: true } });
    const windows = overview.engineWindows(pool([grok]), noElapsed, NOW);
    assert.equal(windows.short, null);
    assert.equal(windows.long?.short, "Monthly");
    assert.deepEqual(overview.engineNextReset(pool([grok]), windows, NOW), { at: at(480), window: "Billing period", account: "grok-7" });
  });

  it("shows Grok's emulated short window in the 5-hour column", () => {
    const grok = account(7, "grok", { current_window: { used_percent: 24, period: "weekly", starts_at: null, resets_at: at(100), shared: true } },
      { quota_snapshot: { short: { source: "emulated", used_percent: 109, limit_seconds: 28800, resets_at: at(1), status: "stale" } } } as Partial<ProviderAccount>);
    const windows = overview.engineWindows(pool([grok]), noElapsed, NOW);
    assert.equal(windows.short?.short, "Emulated 8-hour");
    assert.equal(windows.short?.value, 109);
    assert.equal(windows.long?.short, "Weekly");
  });

  it("never turns an unmeasured account into 0 %", () => {
    const windows = overview.engineWindows(pool([
      account(1, "codex", { weekly_used_percent: 40, weekly_limit_seconds: 604800 }),
      account(2, "codex", {}),
    ]), noElapsed, NOW);
    assert.equal(windows.long?.value, 40);
    assert.deepEqual(overview.coverage(windows.long!), { text: "1 of 2 accounts read", highest: null });
    assert.equal(windows.short, null);
    assert.equal(overview.noUsageText(pool([account(3, "codex", { supported: false })])), "Quota not reported");
    assert.equal(overview.noUsageText(pool([account(4, "codex")])), "No quota windows reported");
    assert.equal(overview.noUsageText(pool([account(5, "codex", { fetched_at: null })])), "No reading yet");
    assert.equal(overview.noUsageText(pool([account(6, "codex", { weekly_used_percent: 40, weekly_resets_at: at(-1) })])), "Not read since its reset");
  });

  it("names the fullest account only where the accounts differ, and says when one was not read", () => {
    const read = (...used: (number | null)[]) => overview.coverage(overview.engineWindows(pool(used.map((value, index) => account(index + 1, "codex", { weekly_used_percent: value }))), noElapsed, NOW).long!);
    assert.deepEqual(read(95, 40, 12), { text: "average of 3", highest: { percent: 95, name: "codex-1" } });
    assert.equal(read(40, 40.2), null);
    assert.deepEqual(read(40, 60, null), { text: "average of 2 of 3", highest: { percent: 60, name: "codex-2" } });
    assert.deepEqual(read(40, 40, null), { text: "average of 2 of 3", highest: null });
  });

  it("names the account that resets first, also one waiting for a sign-in", () => {
    const accounts = [
      account(1, "claude", { weekly_used_percent: 40, weekly_resets_at: at(70) }),
      account(2, "claude", { weekly_used_percent: 60, weekly_resets_at: at(20) }, { refresh_state: "login_required", login_health: "rejected" }),
    ];
    const windows = overview.engineWindows(pool(accounts), noElapsed, NOW);
    assert.deepEqual(overview.engineNextReset(pool(accounts), windows, NOW), { at: at(20), window: "Weekly", account: "claude-2" });
  });
});

describe("engine logins", () => {
  it("reports problems first and healthy logins as plain words", () => {
    assert.deepEqual(overview.engineLogins(pool([account(1, "codex"), account(2, "codex")])), { text: "2 of 2 OK", tone: "default", problem: false });
    assert.deepEqual(overview.engineLogins(pool([account(1, "codex")])), { text: "OK", tone: "default", problem: false });
    const broken = pool([account(1, "codex", {}, { refresh_state: "login_required", login_health: "rejected" }), account(2, "codex")]);
    assert.deepEqual(overview.engineLogins(broken), { text: "1 sign-in needs attention", tone: "danger", problem: true });
    const none = pool([account(1, "codex", {}, { state: "paused" })]);
    assert.deepEqual(overview.engineLogins(none), { text: "No usable account", tone: "warning", problem: true });
  });

  it("warns only for sign-ins whose renewal failed, linking to the engine's Accounts tab (2026-12-15)", () => {
    const stale = account(2, "claude", {}, { login_health: "unchecked", proven: false, proof_gap: "check_stale" });
    const pending = account(3, "claude", {}, { login_health: "pending", verification_state: "pending", proven: false, proof_gap: "not_verified" });
    assert.deepEqual(overview.engineLogins(pool([account(1, "claude"), stale, pending])), { text: "1 of 3 OK", tone: "default", problem: false });
    const expired = (renewal: ProviderAccount["renewal"]) => account(4, "claude", {}, { login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: at(-5), renewal });
    // A planned renewal (scheduled, or pending past its time) heals by itself: plain words, no count.
    for (const renewal of [{ state: "scheduled", due_at: at(5), failure: null }, { state: "overdue", due_at: at(-30), failure: null }, null] as ProviderAccount["renewal"][])
      assert.deepEqual(overview.engineLogins(pool([account(1, "claude"), stale, expired(renewal)])), { text: "1 of 3 OK", tone: "default", problem: false });
    const failed = expired({ state: "failed", due_at: at(-20), failure: { code: "runner_unavailable", at: at(-1), reason: null, attempts: 3 } });
    assert.deepEqual(overview.engineLogins(pool([account(1, "claude"), stale, failed])), {
      text: "1 not usable as a switch target", tone: "warning", problem: true, href: "accounts?engine=claude",
    });
  });
});

describe("pace headline", () => {
  const said = (headline: string, verdictLabel: string, counted = 1, verdict = "", nearQuota = false) =>
    overview.paceDetail({ verdict, accounts: Array(counted), text: { headline } } as never, verdictLabel, nearQuota);
  it("keeps what follows the verdict word, in the words of the bars", () => {
    assert.equal(said("Too hot: dry in 2 d 17 h", "Too hot"), "full in 2 d 17 h");
    assert.equal(said("Too hot: dry in 2 d 17 h", "Too hot", 3), "all accounts full in 2 d 17 h");
    assert.equal(said("Too hot: dry now", "Too hot", 3), "all accounts full now");
    assert.equal(said("On course", "On course"), "");
    assert.equal(said("Room to spare: 52 points expire unused", "Room to spare"), "52% will go unused");
    // The server adds the accounts up, so a pool can lose more than one account's whole quota.
    assert.equal(said("Room to spare: 108 points expire unused", "Room to spare", 3), "108% of one account will go unused");
    // C-4: near quota beside a pace that fits is explained once, by the row's "Resets before it runs
    // out"; the headline does not say it a second (or third) time.
    assert.equal(said("On course", "On course", 1, "on_course", true), "");
    assert.equal(said("Room to spare: 52 points expire unused", "Room to spare", 1, "room", true), "");
    assert.equal(said("Too hot: dry in 2 d", "Too hot", 1, "hot", true), "full in 2 d");
  });
});

describe("pace pictures", () => {
  it("reach equally far back, so now stands in one line", () => {
    const [codex, grok] = [{ engine: "codex", history: true }, { engine: "grok", history: false }];
    assert.deepEqual(overview.onOneAxis({ codex, grok, kimi: null }), { codex, grok: { engine: "grok", history: true } });
    // Alone, an engine without history keeps its shorter span: nothing stands beside it.
    assert.deepEqual(overview.onOneAxis({ grok }), { grok });
    assert.deepEqual(overview.onOneAxis(undefined), {});
  });
});

describe("fleet tier", () => {
  it("counts live agents and working turns as the Agents list does", () => {
    const row = (liveness: string, extra: Partial<AgentSessionRow> = {}) => ({ id: liveness, liveness, read_only: false, ...extra }) as AgentSessionRow;
    const counts = overview.agentCounts([
      row("live", { presence: "working" } as Partial<AgentSessionRow>), row("live"), row("live", { read_only: true }), row("sleeping"), row("ended"),
    ], NOW);
    assert.deepEqual(counts, { live: 2, working: 1 });
  });

  it("splits hosts into online, offline and not installed for the status bar", () => {
    const hosts = overview.hostBreakdown(["online", "offline", "online", "not-installed", "offline", "offline"]);
    assert.equal(hosts.total, 6);
    assert.equal(hosts.online, 2);
    assert.deepEqual(hosts.segments.map((s) => [s.id, s.count]), [["online", 2], ["offline", 3], ["not-installed", 1]]);
    assert.deepEqual(overview.hostBreakdown([]).segments.map((s) => s.count), [0, 0, 0]);
  });

  it("splits live agents into working, waiting for you and ready; the parts add up to live", () => {
    const row = (liveness: string, extra: Partial<AgentSessionRow> = {}) => ({ id: liveness, liveness, read_only: false, ...extra }) as AgentSessionRow;
    const agents = overview.agentBreakdown([
      row("live", { presence: "working" } as Partial<AgentSessionRow>),
      row("live", { needs_operator: { kind: "approval" } } as Partial<AgentSessionRow>),
      // Mid-turn but waiting on an approval: it waits on the operator, as Needs you counts it.
      row("live", { presence: "working", needs_operator: { kind: "approval" } } as Partial<AgentSessionRow>),
      row("live"),
      row("sleeping", { needs_operator: { kind: "approval" } } as Partial<AgentSessionRow>),
      row("ended"),
    ], NOW);
    assert.equal(agents.live, 4);
    assert.equal(agents.working, 1);
    assert.deepEqual(agents.segments.map((s) => [s.id, s.count]), [["working", 1], ["needs-you", 2], ["ready", 1]]);
    assert.equal(agents.segments.reduce((sum, s) => sum + s.count, 0), agents.live);
  });

  it("says only whether the credential check service runs (D-9)", () => {
    const runner = { configured: true, ready: true, url: null, detail: "", engines: { codex: { state: "fail", last_check: at(-1) } } };
    assert.equal(runnerHealth(runner), "ready", "an engine's failed check is Accounts' business, not the runner's health");
    assert.equal(runnerHealth({ ...runner, configured: false }), "unconfigured");
    assert.equal(runnerHealth({ ...runner, ready: false }), "unavailable");
    // No runner status at all is unknown, not "not configured".
    assert.equal(runnerHealth(null), "none");
  });

  it("counts accounts, usable ones, login problems and paused ones", () => {
    const pools = enginePools([
      account(1, "codex"), account(2, "claude", {}, { state: "paused" }), account(3, "claude", {}, { refresh_state: "login_required", login_health: "rejected" }),
    ]);
    assert.deepEqual(overview.accountCounts(pools), { total: 3, usable: 1, attention: 1, paused: 1 });
  });

  it("does not count an account whose sign-in needs attention as usable (C-3)", () => {
    // The server's pool can still call it usable (an expired refresh token is not `login_required`),
    // but the strip must not say "4 of 4 usable" beside "1 account sign-in needs attention".
    const pools = enginePools([
      account(1, "codex", {}, { login_health: "rejected", pool: { score: 10, usable: true } } as Partial<ProviderAccount>),
      account(2, "codex"), account(3, "claude", {}, { verification_state: "failed", login_health: "failed" }), account(4, "grok"),
    ]);
    assert.deepEqual(overview.accountCounts(pools), { total: 4, usable: 2, attention: 2, paused: 0 });
  });
});
