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

/** Legacy liveness expires on a timer. Only an authenticated lasting transport can hold this marker. */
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
