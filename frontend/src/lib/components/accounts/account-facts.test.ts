import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { ProviderAccount } from "../../api/accounts";
import type { SignInExpiry } from "./credential-check";

// Console modules import each other without extensions (Vite resolves them); node needs the `.ts`.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const mod: string = "./account-facts.ts";
const { accountFacts } = (await import(mod)) as typeof import("./account-facts");

const now = Date.parse("2026-12-20T08:00:00Z");
const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
function account(patch: Partial<ProviderAccount> & { id: number }): ProviderAccount {
  return {
    engine: "claude", label: `Account ${patch.id}`, state: "enabled", verification_state: "verified", verification_reason: null, verification_checked_at: at(-0.2), login_checked_at: at(-0.2),
    login_health: "ok", proven: true, proof_gap: null, generation: 1, refresh_state: "idle", sessions: [],
    usage: { supported: true, fetched_at: at(-0.1), stale: false, short_used_percent: 10, short_resets_at: at(3), weekly_used_percent: 30, weekly_resets_at: at(80) },
    ...patch,
  } as ProviderAccount;
}
const session = (id: string): ProviderAccount["sessions"][number] => ({ id, host_id: 1, expires_at: at(1), scope_id: "s" });
const facts = (subject: ProviderAccount, context: Partial<Parameters<typeof accountFacts>[1]> = {}) =>
  accountFacts(subject, { engineOn: true, hostNames: new Map([[1, "web.test"]]), poolCovered: false, peers: [subject], ...context }, now);
const words = (subject: ProviderAccount, context?: Partial<Parameters<typeof accountFacts>[1]>) => facts(subject, context).parts.map((part) => `${part.tone}: ${part.text}`);
const ending = (whose: ProviderAccount | null, tone: "warning" | "danger" = "warning"): SignInExpiry =>
  ({ tone, text: tone === "danger" ? "Sign-in has expired" : "Sign-in ends in 2 days", at: at(48), account: whose });

describe("the account row's second line", () => {
  it("says nothing about a sign-in that works, only what the account is doing", () => {
    assert.deepEqual(words(account({ id: 1 })), ["muted: Idle"]);
    const busy = facts(account({ id: 1, sessions: [session("a"), session("b")] }));
    assert.deepEqual(busy.parts.map((part) => [part.key, part.tone, part.live]), [["usage", "muted", true]]);
    assert.match(busy.parts[0]!.text, /2 sessions/);
    assert.deepEqual([busy.problem, busy.remedy, busy.ends], [false, null, null]);
  });

  it("puts a broken sign-in first, in red, with a new sign-in as its remedy", () => {
    const broken = facts(account({ id: 1, login_health: "rejected", refresh_state: "login_required" }));
    assert.deepEqual([broken.parts[0]!.key, broken.parts[0]!.text, broken.parts[0]!.tone], ["sign-in", "Sign-in needed", "danger"]);
    assert.deepEqual([broken.problem, broken.remedy], [true, "sign-in"]);
  });

  it("offers nothing on an account that is being removed or whose engine is off", () => {
    const broken = account({ id: 1, login_health: "rejected", refresh_state: "login_required" });
    assert.equal(facts({ ...broken, state: "removing" }).remedy, null);
    assert.equal(facts(broken, { engineOn: false }).remedy, null);
  });
});

describe("a sign-in that is about to end", () => {
  const mine = account({ id: 2, sessions: [session("a")] });
  it("is the state of the account it concerns, with its time and the sign-in that renews it", () => {
    const soon = facts(mine, { expiry: ending(mine) });
    assert.deepEqual([soon.parts[0]!.key, soon.parts[0]!.text, soon.parts[0]!.tone, soon.parts[0]!.at], ["sign-in", "Sign-in ends in 2 days", "warning", at(48)]);
    assert.equal(soon.parts[1]!.key, "usage", "what it is doing still follows");
    assert.deepEqual([soon.problem, soon.remedy, soon.ends?.text], [false, "sign-in", "Sign-in ends in 2 days"]);
    assert.equal(facts(mine, { expiry: ending(mine, "danger") }).parts[0]!.tone, "danger");
  });

  it("is never said on another account, nor beside a sign-in that is already broken", () => {
    assert.deepEqual(words(account({ id: 1 }), { expiry: ending(mine) }), ["muted: Idle"]);
    assert.deepEqual(words(account({ id: 1 }), { expiry: ending(null) }), ["muted: Idle"]);
    const broken = { ...mine, login_health: "rejected" as const, refresh_state: "login_required" as const };
    const both = facts(broken, { expiry: ending(broken) });
    assert.deepEqual([both.ends, both.parts.filter((part) => part.key === "sign-in").map((part) => part.text)], [null, ["Sign-in needed"]]);
    assert.equal(facts({ ...mine, state: "removing" }, { expiry: ending(mine) }).ends, null);
  });
});

describe("the one step that repairs a sign-in", () => {
  const full = account({ id: 1, usage: { ...account({ id: 1 }).usage, weekly_used_percent: 100 } });
  const unproven = account({ id: 2, login_health: "unchecked", proven: false, proof_gap: "access_expired", access_expires_at: at(-30) });
  const renewal = (code: string) => ({ state: "failed" as const, due_at: at(-29), failure: { code, at: at(-29), reason: null, attempts: 1 } });
  it("is a check while the sign-in is only unproven and holds the pool's last room", () => {
    const stranded = facts(unproven, { peers: [full, unproven] });
    assert.deepEqual([stranded.stranded, stranded.remedy, stranded.parts[0]!.tone], [true, "verify", "warning"]);
    // With room elsewhere nothing waits on it.
    assert.equal(facts(unproven, { peers: [account({ id: 3 }), unproven] }).remedy, null);
  });
  it("is a new sign-in once the server's renewal was refused, and a check while only the check service was away", () => {
    const peers = [account({ id: 3 })];
    assert.equal(facts({ ...unproven, renewal: renewal("refresh_rejected") }, { peers }).remedy, "sign-in");
    assert.equal(facts({ ...unproven, renewal: renewal("runner_unavailable") }, { peers }).remedy, "verify");
    // A session may still hold the token: a check now could spend it.
    assert.equal(facts({ ...unproven, renewal: renewal("runner_unavailable"), sessions: [session("a")] }, { peers }).remedy, null);
  });
});

it("warns at a limit only when no other account of the engine has room", () => {
  const refused = account({ id: 1, quota_exhausted: { at: at(-0.5), until: at(3), window: "short", source: "host" } });
  const tone = (peers: ProviderAccount[]) => facts(refused, { peers }).parts.find((part) => part.key === "usage")?.tone;
  assert.equal(tone([refused]), "warning");
  assert.equal(tone([refused, account({ id: 2 })]), "muted");
});
