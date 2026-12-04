import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LoginAttemptSummary, LoginOverview } from "../../api/logins";

const mod: string = "./login-flow.ts";
const {
  endedNotice, failureView, isTerminalLogin, loginCapability, loginHintFor, openAdds, openAttemptFor, openRenewals, parseLoginParam, providerName,
  signInSupported, startRefusal, unavailableNotice,
} = (await import(mod)) as typeof import("./login-flow");

function summary(patch: Partial<LoginAttemptSummary>): LoginAttemptSummary {
  return {
    attempt_id: "a1", mode: "renew", engine: "claude", account_id: 3, state: "awaiting_user", created_at: "2026-11-28T20:00:00Z",
    updated_at: "2026-11-28T20:00:00Z", mine: true, failure_code: null, ...patch,
  };
}

function overview(attempts: LoginAttemptSummary[] = []): LoginOverview {
  return {
    service: { configured: true, reachable: true },
    engines: {
      codex: { available: true, reason: null, cli_version: "0.172.0" },
      claude: { available: true, reason: null, cli_version: "2.1.332" },
      grok: { available: false, reason: "not_available_yet", cli_version: null },
      kimi: { available: false, reason: "not_available_yet", cli_version: null },
    },
    limits: { max_open_attempts: 4 },
    attempts,
  };
}

const context = { engineName: "Claude", provider: "Claude", accountName: "ops@example.test" };

describe("login availability", () => {
  it("leads with Sign in here only when the overview says the engine has a console sign-in", () => {
    assert.equal(signInSupported(overview(), "claude"), true);
    assert.equal(signInSupported(overview(), "grok"), false);
    // An unknown or malformed overview (an older API, a test fixture's `{}`) keeps Upload first.
    assert.equal(signInSupported(undefined, "claude"), false);
    assert.equal(signInSupported({} as LoginOverview, "claude"), false);
    assert.equal(loginCapability({} as LoginOverview, "codex"), null);
    // A supported engine whose service is down still leads; its tab explains the outage.
    const down = overview();
    down.engines.claude = { available: false, reason: "service_unavailable", cli_version: null };
    assert.equal(signInSupported(down, "claude"), true);
  });

  it("names each unavailable reason", () => {
    assert.equal(unavailableNotice({ available: true, reason: null, cli_version: null }, "Claude"), null);
    assert.match(unavailableNotice({ available: false, reason: "not_available_yet", cli_version: null }, "Grok")!.title, /Grok sign-in is not available yet/);
    assert.match(unavailableNotice({ available: false, reason: "service_unavailable", cli_version: null }, "Claude")!.body, /Upload and the one-time command still work/);
    assert.match(unavailableNotice({ available: false, reason: "cli_missing", cli_version: null }, "Codex")!.body, /does not include the Codex CLI/);
    assert.match(unavailableNotice(null, "Claude")!.title, /unknown/);
  });

  it("calls the Codex account ChatGPT and keeps the other engine names", () => {
    assert.equal(providerName("codex", "Codex"), "ChatGPT");
    assert.equal(providerName("claude", "Claude"), "Claude");
  });
});

describe("open attempts", () => {
  it("finds the running attempt for an account or an engine's add, never a final one", () => {
    const list = overview([
      summary({ attempt_id: "done", state: "stored" }),
      summary({ attempt_id: "renew", state: "verifying" }),
      summary({ attempt_id: "add", mode: "add", account_id: null, engine: "codex", mine: false }),
    ]);
    assert.equal(openAttemptFor(list, { mode: "renew", accountId: 3 })?.attempt_id, "renew");
    assert.equal(openAttemptFor(list, { mode: "renew", accountId: 4 }), null);
    assert.equal(openAttemptFor(list, { mode: "add", engine: "codex" })?.mine, false);
    assert.equal(openAttemptFor(list, { mode: "add", engine: "claude" }), null);
    assert.deepEqual([...openRenewals(list).keys()], [3]);
    assert.deepEqual(openAdds(list).map((attempt) => attempt.attempt_id), ["add"]);
    assert.equal(openAttemptFor({} as LoginOverview, { mode: "add", engine: "codex" }), null);
  });

  it("treats only stored, failed, expired, cancelled and interrupted as final", () => {
    assert.deepEqual(
      (["starting", "awaiting_user", "verifying", "stored", "failed", "expired", "cancelled", "interrupted"] as const).filter(isTerminalLogin),
      ["stored", "failed", "expired", "cancelled", "interrupted"],
    );
  });
});

describe("failures and final states", () => {
  it("says which account was signed in when it is the wrong one", () => {
    const view = failureView({ code: "account_identity_mismatch", message: "x", retryable: false, signed_in_as: "b@example.test" }, context);
    assert.equal(view.title, "Wrong account");
    assert.match(view.body, /^You signed in as b@example\.test; this account is ops@example\.test\. Nothing was changed\./);
    assert.equal(view.retry, false);
    assert.equal(view.restart, true);
  });

  it("offers a retry only for retryable failures, and the output for unrecognised ones", () => {
    assert.equal(failureView({ code: "runner_unreachable", message: "m", retryable: true }, context).retry, true);
    assert.equal(failureView({ code: "runner_unreachable", message: "m", retryable: true }, context).title, "Verification is unavailable");
    assert.equal(failureView({ code: "runner_unreachable", message: "m", retryable: true, runner_reachable: true }, context).title, "Verification was inconclusive");
    assert.equal(failureView({ code: "verification_failed", message: "m", retryable: false }, context).retry, false);
    assert.equal(failureView({ code: "prompt_unrecognized", message: "m", retryable: false }, context).transcript, true);
    assert.match(failureView({ code: "provider_error", message: "device code login is not enabled", retryable: false }, context).body, /Upload stays available/);
  });

  it("names a login the CLI could not save, keeps its reason and offers the output", () => {
    const view = failureView({ code: "save_failed", message: "The CLI said: Couldn't save your login.", retryable: false }, context);
    assert.equal(view.title, "The sign-in could not be saved");
    assert.match(view.body, /^The CLI said: Couldn't save your login\. Nothing was changed\. Start a new sign-in/);
    assert.equal(view.transcript, true);
    assert.equal(view.retry, false);
    assert.equal(view.restart, true);
  });

  it("says nothing changed when a sign-in expired, was cancelled or interrupted", () => {
    assert.match(endedNotice({ state: "expired", failure: null })!.body, /Nothing was changed/);
    assert.equal(endedNotice({ state: "cancelled", failure: null })!.title, "Sign-in cancelled");
    assert.match(endedNotice({ state: "interrupted", failure: null })!.title, /restart/);
    assert.equal(endedNotice({ state: "stored", failure: null }), null);
  });
});

describe("start refusals", () => {
  it("resumes the operator's own sign-in and names another admin's", () => {
    assert.deepEqual(startRefusal({ status: 409, code: "login_in_progress", body: { status: "error", attempt_id: "a9", mine: true } }, "Claude"), { kind: "resume", attemptId: "a9" });
    assert.deepEqual(startRefusal({ status: 409, code: "login_in_progress", body: { status: "error", attempt_id: "a9", mine: false } }, "Claude"), { kind: "other_admin", attemptId: "a9" });
  });

  it("maps capacity, unavailable engines and an unreachable service to notices", () => {
    const capacity = startRefusal({ status: 409, code: "login_capacity", message: "At most 4 sign-ins may run at once" }, "Claude");
    assert.equal(capacity.kind === "notice" && capacity.notice.title, "Too many sign-ins at once");
    const grok = startRefusal({ status: 422, code: "login_engine_unavailable", body: { engine: "grok", reason: "not_available_yet" } }, "Grok");
    assert.equal(grok.kind === "notice" && grok.notice.title, "Grok sign-in is not available yet");
    const down = startRefusal({ status: 503, code: "login_service_unreachable" }, "Claude");
    assert.equal(down.kind === "notice" && down.notice.title, "The sign-in service is not available");
  });
});

describe("inputs", () => {
  it("offers a Claude account's e-mail as the sign-in hint and nothing else", () => {
    assert.equal(loginHintFor("claude", "ops@example.test"), "ops@example.test");
    assert.equal(loginHintFor("claude", "Claude account"), undefined);
    assert.equal(loginHintFor("codex", "ops@example.test"), undefined);
  });

  it("reads the Accounts ?login= parameter", () => {
    assert.deepEqual(parseLoginParam("new"), { kind: "new" });
    assert.deepEqual(parseLoginParam("12"), { kind: "renew", accountId: 12 });
    assert.equal(parseLoginParam("0"), null);
    assert.equal(parseLoginParam("abc"), null);
    assert.equal(parseLoginParam(null), null);
  });
});
