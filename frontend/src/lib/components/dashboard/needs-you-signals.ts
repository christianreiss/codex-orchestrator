/**
 * The "Needs you" signals as numbers, from the rows each owning page reads.
 * NeedsYou.svelte wraps them in query states; the API ports the same rules for
 * Chatty's starters (api/src/services/chatty/needs-you.ts). Both are held to
 * one parity fixture (api/test/fixtures/needs-you-parity.json): change one rule
 * and that fixture tells you to change the other.
 *
 * Runtime imports are pure modules only, so `node --test` can load this.
 */
import type { ProviderAccount } from "../../api/accounts";
import type { AgentSessionRow } from "../../api/agentSessions";
import type { RunnerStatus } from "../../api/runner";
import { ENGINES, type Engine } from "../../constants/engines";
import { accountExpiry } from "../accounts/credential-check";
import { liveGrants, loginNeedsRenewal, needsAttention } from "../accounts/account-state";
import { countNeedsOperator } from "../../agents/inbox";
import { runnerHealth, type RunnerHealth } from "./runner-state";

/** App keys whose requests this server refuses: the API keys page's own rule. */
export { keysSignal } from "../api-keys/key-refusals";

/**
 * Accounts of switched-on engines whose login needs attention, and the one to renew. Near quota is
 * not counted (owner decision 2026-12-04): a full account waits on its reset, not on a person, and
 * Usage and Accounts show it.
 */
export function accountsSignal(accounts: readonly ProviderAccount[], isEnabled: (engine: Engine) => boolean, canLogin: boolean) {
  const listed = accounts.filter((account) => isEnabled(account.engine) && (needsAttention(account) || accountExpiry(account)));
  // One account whose login needs renewal: the row opens its renewal directly.
  const renew = listed.length === 1 && (loginNeedsRenewal(listed[0]!) || accountExpiry(listed[0]!)) && canLogin ? listed[0]!.id : null;
  // The Accounts tab to land on: the first listed engine in tab order; the tab captions show the rest.
  const engine = ENGINES.find((candidate) => listed.some((account) => account.engine === candidate)) ?? null;
  return { attention: listed.length, renew, engine };
}

/** The switched-on engines with an account in that sign-in row: a Too hot pace of one is not counted twice (C-16). */
export function signInEngines(accounts: readonly ProviderAccount[], isEnabled: (engine: Engine) => boolean): Engine[] {
  return ENGINES.filter((engine) => accounts.some((account) => account.engine === engine && isEnabled(engine) && needsAttention(account)));
}

/**
 * Claude banked resets of switched-on engines the server advises spending: `useNow` (advice
 * `use_now`) and `inWindow` (advice `window`, a recommended corridor). Counted in resets, not
 * grants, as Accounts counts them (OVERVIEW-14). An expiry alone is not counted: a reset the pool
 * does not need lapses harmlessly (operator decision D-11, 2026-12-14).
 */
export function resetsSignal(accounts: readonly ProviderAccount[], isEnabled: (engine: Engine) => boolean) {
  let useNow = 0;
  let inWindow = 0;
  for (const account of accounts) {
    if (!isEnabled(account.engine)) continue;
    for (const grant of liveGrants(account.banked_resets)) {
      if (grant.advice?.state === "use_now") useNow += grant.resets_left;
      else if (grant.advice?.state === "window") inWindow += grant.resets_left;
    }
  }
  return { useNow, inWindow };
}

/** Listed agents (live or sleeping) whose server `needs_operator` is set. */
export const agentsSignal = (sessions: readonly AgentSessionRow[]) => countNeedsOperator(sessions);

/**
 * Whether the credential check service runs (operator decision D-9, 2026-12-14): a runner that is
 * not configured or cannot run blocks storing every new credential, which needs a person. An
 * engine's failed check is not counted here: it fails that account's verification, so the accounts
 * row already lists it, with its repair on Accounts. With no engine switched on nothing is stored.
 */
export const runnerSignal = (runner: RunnerStatus | null, enabled: readonly Engine[]): RunnerHealth => (enabled.length ? runnerHealth(runner) : "ready");
