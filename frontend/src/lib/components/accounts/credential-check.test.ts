import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { ProviderAccount } from "../../api/accounts";
import type { RunnerStatus } from "../../api/runner";

// Console modules import each other without extensions (Vite resolves them); node needs the `.ts`.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const mod: string = "./credential-check.ts";
const { engineCheck, signInExpiry } = (await import(mod)) as typeof import("./credential-check");

const T = "2026-12-14T10:00:00.000Z";
const runner = (patch: Partial<RunnerStatus> = {}, engines: RunnerStatus["engines"] = {}): RunnerStatus =>
  ({ configured: true, url: "http://runner.example.org", ready: true, detail: "", engines, ...patch });

describe("engine credential check on Accounts (D-9)", () => {
  it("names the engine's own verdict: OK plain, a failure in danger with the server's reason and time", () => {
    assert.deepEqual(engineCheck(runner({}, { codex: { state: "ok", last_check: T, last_ok: T } }), "codex"), { word: "OK", tone: "default", at: T, error: null, runnable: true });
    const failed = engineCheck(runner({}, { claude: { state: "fail", last_check: "2026-12-14T09:00:00.000Z", last_fail: T, last_error: "Claude 1 failed its check: invalid_grant" } }), "claude");
    assert.deepEqual(failed, { word: "Failed", tone: "danger", at: T, error: "Claude 1 failed its check: invalid_grant", runnable: true });
  });

  it("never calls an engine failed because the check service is down, and never dates an undated OK", () => {
    assert.equal(engineCheck(runner({ ready: false }), "grok").word, "Check service unavailable");
    assert.equal(engineCheck(runner({ ready: false }), "grok").tone, "muted");
    assert.equal(engineCheck(runner({ ready: false }), "grok").runnable, false);
    assert.equal(engineCheck(runner({ configured: false, ready: false }), "kimi").word, "Not configured");
    assert.deepEqual(engineCheck(runner({}, { codex: { state: "ok" } }), "codex"), { word: "Not checked yet", tone: "muted", at: null, error: null, runnable: true });
    assert.equal(engineCheck(runner({}, { codex: { state: "idle" } }), "codex").word, "Not checked yet");
    assert.equal(engineCheck(runner({}, { codex: { state: "ok", last_check: T } }), "codex", true).word, "Checking");
  });
});

describe("Claude sign-in expiry on Accounts (D-9)", () => {
  const account = (id: number, refresh: string | null, state = "enabled") => ({ id, label: `Claude ${id}`, state, refresh_expires_at: refresh }) as unknown as ProviderAccount;
  const accounts = [account(1, "2026-12-20T00:00:00.000Z"), account(2, "2026-12-16T08:00:20.000Z")];
  it("shows only an expired or expiring sign-in, naming the account whose refresh token it is", () => {
    assert.equal(signInExpiry({ state: "ok", expires_at: "2026-12-30T00:00:00.000Z", days_remaining: 16 }, accounts), null);
    assert.equal(signInExpiry({ state: "unknown", expires_at: null, days_remaining: null }, accounts), null);
    assert.equal(signInExpiry(undefined, accounts), null);
    const soon = signInExpiry({ state: "expiring", expires_at: "2026-12-16T08:00:00.000Z", days_remaining: 2 }, accounts);
    assert.deepEqual([soon?.tone, soon?.text, soon?.account?.id], ["warning", "Sign-in expires in 2 days", 2]);
    assert.equal(signInExpiry({ state: "expiring", expires_at: "2026-12-16T08:00:00.000Z", days_remaining: 1 }, accounts)?.text, "Sign-in expires in 1 day");
    const gone = signInExpiry({ state: "expired", expires_at: "2026-12-01T00:00:00.000Z", days_remaining: 0 }, accounts);
    assert.deepEqual([gone?.tone, gone?.text, gone?.account], ["danger", "Sign-in expired", null]);
    // An account being removed is no remedy.
    assert.equal(signInExpiry({ state: "expiring", expires_at: "2026-12-16T08:00:00.000Z", days_remaining: 2 }, [account(2, "2026-12-16T08:00:00.000Z", "removing")])?.account, null);
  });
});
