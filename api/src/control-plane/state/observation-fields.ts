import type { OwnedTableName, StateRow } from './catalog.js';

/**
 * Fields that only record when something was last observed: contact and
 * heartbeat timestamps, the expiry they extend, and call counters. A write that
 * moves only these fields from one value to another changes no decision a
 * reconciler makes now; deadlines derived from them can only move later, and a
 * worker that wakes at the older deadline rescans and re-arms. A change to or
 * from null (a receiver that went away, a first contact) is not an observation.
 *
 * Reconcilers compare `semanticTableToken`, which ignores observation-only
 * writes. Streams and views that show these timestamps keep comparing the table
 * view itself, which still changes on every write.
 */
export const OBSERVATION_FIELDS: { readonly [K in OwnedTableName]?: readonly (keyof StateRow<K> & string)[] } = {
  agentSessions: ['heartbeatAt', 'receiveHeartbeatAt', 'relayHeartbeatAt', 'bridgeExpiresAt', 'updatedAt'],
  agentBusAddresses: ['lastSeenAt', 'receiveHeartbeatAt', 'updatedAt'],
  hosts: ['lastContactAt', 'apiCalls', 'updatedAt'],
  agentBusRelays: ['heartbeatAt', 'updatedAt'],
  gitWorktrees: ['heartbeatAt', 'updatedAt'],
  gitClones: ['lastSeenAt', 'updatedAt'],
};

/**
 * JSON fields where a repeat report moves only some keys. A same-state activity
 * report keeps `changed_at` and every decision key (state, wait reason,
 * generation, turn proof) and only advances these. A changed state, an expired
 * previous record or a new turn changes other keys and stays a change.
 */
export const OBSERVATION_SUBFIELDS: { readonly [K in OwnedTableName]?: { readonly [F in keyof StateRow<K> & string]?: readonly string[] } } = {
  agentSessions: { activity: ['sequence', 'received_at', 'expires_at', 'evidence_age_ms'] },
};
