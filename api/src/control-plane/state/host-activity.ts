import { communicatorRegistry } from '../../services/topology/communicator-registry.js';
import { legacyDrainFor } from '../legacy-drain.js';
import { ownerPresence } from '../presence.js';
import type { OwnerRuntime } from './runtime.js';
const registries = new WeakMap<OwnerRuntime, Map<number, number>>();
const stops = new WeakMap<OwnerRuntime, () => void>();
/** Operational activity only. It never extends an authorization deadline. */
export function trackHostActivity(owner: OwnerRuntime): void {
  if (registries.has(owner)) return;
  const last = new Map<number, number>();
  registries.set(owner, last);
  const presence = ownerPresence(owner);
  for (const attachment of presence.all()) last.set(attachment.hostId, Date.now());
  const stopPresence = presence.subscribe((change) => last.set(change.attachment.hostId, Date.now()));
  const stopConnections = communicatorRegistry.subscribeLifecycle((hostId) => last.set(hostId, Date.now()));
  const stopState = owner.state.subscribe((_snapshot, _persistence, changes) => {
    changes.forEach('hosts', (before, after) => {
      if (before && !after) last.delete(before.id);
    });
  });
  stops.set(owner, () => {
    stopPresence();
    stopConnections();
    stopState();
    last.clear();
    registries.delete(owner);
    stops.delete(owner);
  });
}
export function hostActivity(
  owner: OwnerRuntime,
  hostId: number,
): { connected: boolean; transportConnected: boolean; lastAt: number | null; observedAt: number | null } {
  trackHostActivity(owner);
  const legacy = legacyDrainFor(owner)?.hostActivity(hostId);
  const transportConnected = communicatorRegistry.hasHost(hostId) || ownerPresence(owner).hasHost(hostId);
  const connected = transportConnected || legacy?.connected === true;
  const lastAt = Math.max(registries.get(owner)!.get(hostId) ?? 0, legacy?.lastAt ?? 0);
  // A fresh legacy lease can imply live presence between real observations. Keep
  // its read-time clock separate from timestamps eligible for durable evidence.
  const observedAt = lastAt || null;
  return { connected, transportConnected, observedAt, lastAt: connected ? Date.now() : observedAt };
}

/** Observation is not a durable domain change and cannot extend authority. */
export function observeHostActivity(owner: OwnerRuntime, hostId: number, now = Date.now()): number {
  trackHostActivity(owner);
  const last = registries.get(owner)!;
  const lastAt = Math.max(last.get(hostId) ?? 0, now);
  last.set(hostId, lastAt);
  return lastAt;
}

export function stopHostActivity(owner: OwnerRuntime): void {
  stops.get(owner)?.();
}
