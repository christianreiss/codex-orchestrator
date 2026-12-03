import type { Host } from '../db/schema.js';
import type { OwnerRuntime } from '../control-plane/state/runtime.js';
import { isRescueMediaHost } from './rescue-identity.js';

type HostRow = Omit<Host, 'apiKey' | 'apiKeyEnc'> & { registrationAt?: string | null };
export const HOST_CHECKPOINTS_SINCE = 'host_activity_checkpoints_since';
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
  // Before the first checkpoint old database rows had unknown freshness. Apply a single
  // migration floor. A restart cannot move it. Account for an unflushed interval on crash.
  const conservative =
    !host.expiresAt && Number.isFinite(epoch)
      ? Math.max(
          epoch,
          persisted + (host.lastContactAt && persisted >= epoch ? hostCheckpointInterval(host) : 0),
        )
      : persisted;
  const activity = Math.max(lastAt ?? -Infinity, conservative);
  const after = Math.max(grace, (Date.parse(host.registrationAt ?? '') || -Infinity) + 1_800_000);
  if (days > 0) deadlines.inactive = Math.max(after, activity + days * 86_400_000 + 1);
  if (!hostProvisioned(host))
    deadlines.never_provisioned = Math.max(after, Math.max(activity, created) + 1_800_001);
  return deadlines;
}
