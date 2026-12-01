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
import type { Engine } from "../../constants/engines";
import { BANKED_EXPIRY_WARN_MS, liveGrants, loginNeedsRenewal, nearQuotaCounted, needsAttention } from "../accounts/account-state";
import { countNeedsOperator } from "../../agents/inbox";
import { isInsecureWindowActive } from "../../api/insecure-window";
import { failedRunnerEngines } from "./runner-state";

/** Accounts of switched-on engines: needing attention, near quota (pool-aware), either, and the one to renew. */
export function accountsSignal(accounts: readonly ProviderAccount[], isEnabled: (engine: Engine) => boolean, canLogin: boolean) {
  const rows = accounts.filter((account) => isEnabled(account.engine));
  // Pool-aware like the Accounts page: a high account is not waiting on anyone while another usable account of its engine has headroom.
  const high = new Set(nearQuotaCounted(rows).map((account) => account.id));
  const listed = rows.filter((account) => needsAttention(account) || high.has(account.id));
  // One account whose login needs renewal: the row opens its renewal directly.
  const renew = listed.length === 1 && loginNeedsRenewal(listed[0]!) && canLogin ? listed[0]!.id : null;
  return { attention: rows.filter(needsAttention).length, nearQuota: high.size, either: listed.length, renew };
}

/** An off-schedule reset is listed this long (server quota-reset-early.ts `EARLY_RESET_SHOW_MS`). */
export const EARLY_RESET_SHOW_MS = 24 * 3_600_000;

/** Claude banked resets of switched-on engines (and off-schedule resets of any engine): resets expiring within 72 h, and grants the server advises using now. */
export function resetsSignal(accounts: readonly ProviderAccount[], isEnabled: (engine: Engine) => boolean, now = Date.now()) {
  let expiring = 0;
  let useNow = 0;
  const earlyEngines: string[] = [];
  for (const account of accounts) {
    if (!isEnabled(account.engine)) continue;
    for (const grant of liveGrants(account.banked_resets)) {
      const end = grant.ends_at ? Date.parse(grant.ends_at) : NaN;
      if (Number.isFinite(end) && end > now && end - now <= BANKED_EXPIRY_WARN_MS) expiring += grant.resets_left;
      if (grant.advice?.state === "use_now") useNow += 1;
    }
    // A reset before the window's schedule (server quota-reset-early.ts), shown for a day.
    const at = account.early_reset ? Date.parse(account.early_reset.detected_at) : NaN;
    if (Number.isFinite(at) && now - at <= EARLY_RESET_SHOW_MS) earlyEngines.push(account.engine);
  }
  const engines = [...new Set(earlyEngines)];
  return { expiring, useNow, early: earlyEngines.length, earlyEngine: engines.length === 1 ? engines[0]! : null };
}

/** Listed agents (live or sleeping) whose server `needs_operator` is set. */
export const agentsSignal = (sessions: readonly AgentSessionRow[]) => countNeedsOperator(sessions);

/** Open per-host temporary access windows, and the fleet-wide window's deadline. */
export function accessSignal(
  hosts: ReadonlyArray<{ secure?: boolean; insecure_enabled_until?: string | null }>,
  fleetWindow: { open?: boolean; until?: string | null } | null | undefined,
  now = Date.now(),
) {
  return {
    windows: hosts.filter((host) => isInsecureWindowActive(host, now)).length,
    fleetUntil: fleetWindow?.open ? (fleetWindow.until ?? null) : null,
  };
}

/** Switched-on engines whose login verification is failing. */
export const runnerSignal = (runner: RunnerStatus | null, enabled: readonly Engine[]) => failedRunnerEngines(runner, enabled).length;
