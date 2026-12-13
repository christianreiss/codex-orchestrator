import { parseRfc3339Millis } from '../util/timestamp.js';

/**
 * Derived presence for an Agent Messaging address.
 *
 * Presence is computed from a recent timestamp; it is never read out of a
 * stored state column. That is not a style preference, it is the lesson this
 * codebase already paid for once. `AGENT_PRESENCE_STATES` in `agent-portal.ts`
 * exists because `agent_sessions.status` was written at registration and never
 * updated, so every open terminal reported `active` whether or not it could be
 * reached. A stored flag can only be wrong in one direction — it latches on the
 * last write, and the write that would clear it is exactly the one you never
 * get when a wrapper is SIGKILLed, a laptop sleeps, or an SSH session drops.
 *
 * `agent_bus_addresses.readiness` is the same trap, and worse: it only moves
 * when a caller passes `receive_capable`, which only the `agent_listen` bind
 * path ever does. For an ordinary session it is written once at registration as
 * 'resumable' and never again until finish — which also writes 'resumable'. For
 * most of the fleet it is a constant carrying no information, which is why
 * `agent_list(online: true)` used to return agents last seen a month earlier.
 *
 * The signal comes from the session, not the address, because
 * `agent_bus_addresses.last_seen_at` is bumped on state change rather than on
 * contact — and one of those state changes is `finishSession`. A logout that
 * stamps a liveness field is the bug this module exists to remove.
 */

/** Ordered most-alive first. */
export const AGENT_ADDRESS_PRESENCE_STATES = ['listening', 'online', 'resumable', 'offline', 'disabled'] as const;
export type AgentAddressPresence = (typeof AGENT_ADDRESS_PRESENCE_STATES)[number];

const PRESENT: ReadonlySet<string> = new Set<AgentAddressPresence>(['listening', 'online']);

/**
 * Is there a wrapper behind this address right now?
 *
 * 'resumable' is deliberately absent: it means a session ended and could be
 * resumed, not that anyone is home. Treating it as present is what made a
 * crashed agent look online to its peers while the operator console showed it
 * offline over the same rows.
 */
export function isPresent(presence: AgentAddressPresence): boolean {
  return PRESENT.has(presence);
}

/** Reachable first, then resumable, then gone. Used to order peer listings. */
export const AGENT_PRESENCE_RANK: Record<AgentAddressPresence, number> = {
  listening: 0,
  online: 1,
  resumable: 2,
  offline: 3,
  disabled: 4,
};

/** A timestamp proves contact only within the observation window, never ahead of it. */
export function isFreshPresenceTimestamp(value: string | null | undefined, cutoffMs: number, nowMs: number): boolean {
  const instant = typeof value === 'string' ? parseRfc3339Millis(value) : null;
  return instant != null && instant > cutoffMs && instant <= nowMs;
}
