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
import type { PresenceTimings } from "../../portal/types";
import { loginNeedsRenewal, nearQuotaCounted, needsAttention } from "../accounts/account-state";
import { countAwaitingAnswer } from "../../portal/clients";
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

/** Agents in the Chats list waiting on the operator's answer. */
export const agentsSignal = (sessions: AgentSessionRow[], now: number, timings: PresenceTimings = {}) => countAwaitingAnswer(sessions, now, timings);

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
