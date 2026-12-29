import type { OwnerRuntime } from './runtime.js';

/** A rescue medium silent for this long was started again; closer starts are one run of the same launcher. */
const RESCUE_RUN_BREAK_MS = 2 * 60_000;

interface Interest {
  lastAt: Map<number, number>;
  /** Per rescue host: when its current run of starts began, and its latest start. */
  rescueRuns: Map<number, { since: number; last: number }>;
  listeners: Set<() => void>;
}
const interests = new WeakMap<OwnerRuntime, Interest>();
function registry(owner: OwnerRuntime): Interest {
  let state = interests.get(owner);
  if (!state) {
    state = { lastAt: new Map(), rescueRuns: new Map(), listeners: new Set() };
    interests.set(owner, state);
    const owned = state;
    owner.state.subscribe(() => {
      const requests = owner.state.snapshot().table('insecureAuthRequests');
      for (const id of owned.lastAt.keys())
        if (requests.get(id)?.status !== 'pending') owned.lastAt.delete(id);
      for (const id of owned.rescueRuns.keys()) if (!owner.state.snapshot().hosts.get(id)) owned.rescueRuns.delete(id);
    });
  }
  return state;
}
/** Volatile waiter activity is not an authorization grant and never survives restart. */
export function admissionInterestAt(owner: OwnerRuntime, requestId: number): number | undefined {
  return interests.get(owner)?.lastAt.get(requestId);
}
export function observeAdmissionInterest(owner: OwnerRuntime, requestId: number, at = Date.now()): boolean {
  owner.assertOwner();
  const state = registry(owner);
  const first = !state.lastAt.has(requestId);
  state.lastAt.set(requestId, Math.max(state.lastAt.get(requestId) ?? 0, at));
  for (const listener of state.listeners) listener();
  return first;
}
/**
 * Records a rescue medium's `start` and returns when its current run of starts
 * began. `unknownSince` answers for a host this process has not seen yet.
 */
export function observeRescueStart(owner: OwnerRuntime, hostId: number, at: number, unknownSince: () => number): number {
  owner.assertOwner();
  const { rescueRuns } = registry(owner);
  const run = rescueRuns.get(hostId);
  const since = !run ? unknownSince() : at - run.last >= RESCUE_RUN_BREAK_MS ? at : run.since;
  rescueRuns.set(hostId, { since, last: at });
  return since;
}
export function subscribeAdmissionInterest(owner: OwnerRuntime, listener: () => void): () => void {
  const state = registry(owner);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}
export function pendingWithInterest<T extends { id: number; updatedAt: string }>(
  owner: OwnerRuntime,
  request: T,
): T {
  const at = admissionInterestAt(owner, request.id);
  return at === undefined
    ? request
    : { ...request, updatedAt: new Date(Math.max(at, Date.parse(request.updatedAt) || 0)).toISOString() };
}
