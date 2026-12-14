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
import { BANKED_EXPIRY_WARN_MS, liveGrants, loginNeedsRenewal, needsAttention } from "../accounts/account-state";
import { countNeedsOperator } from "../../agents/inbox";
import { failedRunnerEngines } from "./runner-state";

/**
 * Accounts of switched-on engines whose login needs attention, and the one to renew. Near quota is
 * not counted (owner decision 2026-12-04): a full account waits on its reset, not on a person, and
 * Quota by engine and Accounts show it.
 */
export function accountsSignal(accounts: readonly ProviderAccount[], isEnabled: (engine: Engine) => boolean, canLogin: boolean) {
  const listed = accounts.filter((account) => isEnabled(account.engine) && needsAttention(account));
  // One account whose login needs renewal: the row opens its renewal directly.
  const renew = listed.length === 1 && loginNeedsRenewal(listed[0]!) && canLogin ? listed[0]!.id : null;
  // The Accounts tab to land on: the first listed engine in tab order; the tab captions show the rest.
  const engine = ENGINES.find((candidate) => listed.some((account) => account.engine === candidate)) ?? null;
  return { attention: listed.length, renew, engine };
}

/** Claude banked resets of switched-on engines: resets expiring within 10 days (and the soonest of those ends), and resets the server advises using now. */
export function resetsSignal(accounts: readonly ProviderAccount[], isEnabled: (engine: Engine) => boolean, now = Date.now()) {
  let expiring = 0;
  let useNow = 0;
  let first = Infinity;
  for (const account of accounts) {
    if (!isEnabled(account.engine)) continue;
    for (const grant of liveGrants(account.banked_resets)) {
      const end = grant.ends_at ? Date.parse(grant.ends_at) : NaN;
      if (Number.isFinite(end) && end > now && end - now <= BANKED_EXPIRY_WARN_MS) {
        expiring += grant.resets_left;
        first = Math.min(first, end);
      }
      // Resets, not grants: one grant can hold several, and Accounts counts resets (OVERVIEW-14).
      if (grant.advice?.state === "use_now") useNow += grant.resets_left;
    }
  }
  return { expiring, useNow, firstExpiry: Number.isFinite(first) ? new Date(first).toISOString() : null };
}

/** Listed agents (live or sleeping) whose server `needs_operator` is set. */
export const agentsSignal = (sessions: readonly AgentSessionRow[]) => countNeedsOperator(sessions);

/** Switched-on engines whose credential check is failing. */
export const runnerSignal = (runner: RunnerStatus | null, enabled: readonly Engine[]) => failedRunnerEngines(runner, enabled).length;
