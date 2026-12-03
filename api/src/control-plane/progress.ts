import type { OwnerRuntime } from './state/runtime.js';

/**
 * Watchdog progress is an observation of a live client, not durable state.
 * Wrappers report it while their agent works; a client that is gone reports
 * nothing, and one that returns reports again within seconds. Writing it as an
 * owner command rebuilt owner state and wrote MySQL on every tool call, so it
 * lives here, per owner runtime, like connection presence. The durable row keeps
 * the progress of its last state transition (failure, stop).
 *
 * After an API restart this map is empty. A live watchdog then counts as having
 * progressed at boot, so no reminder fires earlier than it would have.
 */
interface ProgressRegistry {
  readonly bootAt: string;
  readonly byWatchdog: Map<string, string>;
}
const registries = new WeakMap<OwnerRuntime, ProgressRegistry>();
/** Entries for watchdogs that are no longer live are pruned past this size. */
const PRUNE_AT = 4096;

function registry(owner: OwnerRuntime): ProgressRegistry {
  let found = registries.get(owner);
  if (!found) {
    found = { bootAt: new Date().toISOString(), byWatchdog: new Map() };
    registries.set(owner, found);
  }
  return found;
}

/** Start the boot clock with the owner, not at the first progress report. */
export function startWatchdogProgress(owner: OwnerRuntime): void {
  registry(owner);
}

export function noteWatchdogProgress(
  owner: OwnerRuntime,
  watchdogId: string,
  at: string,
  isLive: (watchdogId: string) => boolean,
): void {
  const { byWatchdog } = registry(owner);
  const prior = byWatchdog.get(watchdogId);
  if (prior !== undefined && Date.parse(prior) >= Date.parse(at)) return;
  byWatchdog.set(watchdogId, at);
  if (byWatchdog.size > PRUNE_AT) for (const id of byWatchdog.keys()) if (!isLive(id)) byWatchdog.delete(id);
}

/** The newest progress known for a watchdog: RAM, durable transition, or boot for a live one. */
export function watchdogProgressAt(
  owner: OwnerRuntime | undefined,
  row: { readonly id: string; readonly lastProgressAt: string; readonly status: string },
): string {
  if (!owner) return row.lastProgressAt;
  const found = registry(owner);
  const live = ['watching', 'recovering', 'capacity_wait'].includes(row.status);
  if (!live) return row.lastProgressAt;
  let best = row.lastProgressAt;
  for (const candidate of [found.byWatchdog.get(row.id), found.bootAt])
    if (candidate !== undefined && !(Date.parse(candidate) <= Date.parse(best))) best = candidate;
  return best;
}
