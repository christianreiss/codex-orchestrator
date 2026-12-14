import type { Host } from '../db/schema.js';
import type { OwnerRuntime } from '../control-plane/state/runtime.js';
import { isRescueMediaHost } from './rescue-identity.js';

type HostRow = Omit<Host, 'apiKey' | 'apiKeyEnc'> & { registrationAt?: string | null };
export const HOST_CHECKPOINTS_SINCE = 'host_activity_checkpoints_since';
export const OPEN_HOST_TRANSPORT = 'open';
export const UNPROVISIONED_HOST_MS = 30 * 60_000;
const reconnectGrace = new WeakMap<OwnerRuntime, number>();

export function awaitHostReconnects(owner: OwnerRuntime): void {
  reconnectGrace.set(owner, Infinity);
}
export function hostListenerReady(owner: OwnerRuntime, now = Date.now()): void {
  reconnectGrace.set(owner, now + 150_000);
}
export function hostPruneGrace(owner: OwnerRuntime): number {
  return reconnectGrace.get(owner) ?? 0;
}

export function hostProvisioned(host: HostRow): boolean {
  return (
    Number(host.apiCalls ?? 0) > 0 ||
    [
      host.clientVersion,
      host.wrapperVersion,
      host.authDigest,
      host.lastRefresh,
      host.claudeClientVersion,
      host.claudeWrapperVersion,
      host.claudeAuthDigest,
      host.claudeLastRefresh,
      host.grokClientVersion,
      host.grokWrapperVersion,
      host.grokAuthDigest,
      host.grokLastRefresh,
      host.kimiClientVersion,
      host.kimiWrapperVersion,
      host.kimiAuthDigest,
      host.kimiLastRefresh,
    ].some(Boolean)
  );
}

export function hostCheckpointInterval(host: HostRow): number {
  return hostProvisioned(host) ? 6 * 3_600_000 : 5 * 60_000;
}

/** Hosts whose open connection is marked durably, so that a lost owner cannot prune them by mistake. */
export function needsHostTransportGuard(host: HostRow): boolean {
  return !host.internalRole && !host.expiresAt && host.status === 'active';
}

/** All callers, including the final command under the owner fence, use the same deadlines. */
export function hostPruneDeadlines(
  host: HostRow,
  days: number,
  lastAt: number | null,
  grace: number,
  since: string | null,
) {
  const deadlines = { expired: Infinity, inactive: Infinity, never_provisioned: Infinity };
  if (host.internalRole) return deadlines;
  if (host.expiresAt) deadlines.expired = Date.parse(host.expiresAt);
  if (isRescueMediaHost(host)) return deadlines;
  const created = Date.parse(host.createdAt);
  const persisted = Date.parse(host.lastContactAt ?? host.createdAt);
  const epoch = Date.parse(since ?? '');
  // An open transport is never age-pruned. A closed/recovered transport carries an
  // explicit upper bound. Only coarse HTTP evidence needs the unflushed interval.
  const guard = !host.expiresAt ? host.transportPruneGuard : null;
  const exactBound = Date.parse(guard ?? '');
  const open = guard === OPEN_HOST_TRANSPORT && needsHostTransportGuard(host);
  const unflushed = !host.expiresAt && !Number.isFinite(exactBound) && host.lastContactAt &&
    Number.isFinite(epoch) && persisted >= epoch ? hostCheckpointInterval(host) : 0;
  const activity = Math.max(lastAt ?? -Infinity, persisted + unflushed,
    !host.expiresAt && Number.isFinite(epoch) ? epoch : -Infinity,
    Number.isFinite(exactBound) ? exactBound : -Infinity, open ? Infinity : -Infinity);
  const after = Math.max(grace, (Date.parse(host.registrationAt ?? '') || -Infinity) + UNPROVISIONED_HOST_MS);
  if (days > 0) deadlines.inactive = Math.max(after, activity + days * 86_400_000 + 1);
  if (!hostProvisioned(host))
    deadlines.never_provisioned = Math.max(after, Math.max(activity, created) + UNPROVISIONED_HOST_MS + 1);
  return deadlines;
}

/** `inactivity_window_days` as pruning reads it: default 30, clamped 0..60 (0 turns inactivity pruning off). */
export function pruneWindowDays(raw: unknown): number {
  const days = Number(raw ?? 30);
  return Number.isFinite(days) ? Math.max(0, Math.min(60, days)) : 30;
}

export type HostPruneRule = keyof ReturnType<typeof hostPruneDeadlines>;

/**
 * The rules that can remove this host, in the order pruning checks them. An open connection keeps a
 * host until it expires: only the temporary-host expiry removes a connected host. Rules that cannot
 * fire (no deadline, reconnect grace, open transport) are left out.
 */
export function hostPruneRules(
  host: HostRow,
  days: number,
  activity: { connected: boolean; lastAt: number | null },
  grace: number,
  since: string | null,
): Array<{ rule: HostPruneRule; at: number }> {
  const deadlines = hostPruneDeadlines(host, days, activity.lastAt, grace, since);
  return (Object.keys(deadlines) as HostPruneRule[])
    .filter((rule) => Number.isFinite(deadlines[rule]) && (rule === 'expired' || !activity.connected))
    .map((rule) => ({ rule, at: deadlines[rule] }));
}

/** How the host detail names each rule (`removal_reason`). */
export const HOST_REMOVAL_REASON = {
  expired: 'temporary',
  inactive: 'inactive',
  never_provisioned: 'not_installed',
} as const satisfies Record<HostPruneRule, string>;

/** When pruning removes this host if nothing changes, and under which rule; null when no rule applies. */
export function hostRemovalForecast(
  host: HostRow,
  days: number,
  activity: { connected: boolean; lastAt: number | null },
  grace: number,
  since: string | null,
): { rule: HostPruneRule; at: number } | null {
  let next: { rule: HostPruneRule; at: number } | null = null;
  for (const candidate of hostPruneRules(host, days, activity, grace, since))
    if (!next || candidate.at < next.at) next = candidate;
  return next;
}
