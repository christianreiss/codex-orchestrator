import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ownedScopeChanges, presenceChangeScopes } from '../../../src/services/companion/live.js';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { ConnectionPresence, type PresenceChange } from '../../../src/control-plane/presence.js';

/**
 * The Android app answers every `changed[agents]` frame with a full
 * POST /companion/v1/agents (production: about nine a minute). A heartbeat,
 * a contact time, a call counter or a second connection of an agent that is
 * already online changes nothing the app shows, so it wakes no scope; a real
 * change and an online/offline flip still do.
 */
const SESSION = randomUUID();
const at = (minute: number) => `2026-12-13T10:${String(minute).padStart(2, '0')}:00Z`;

function store() {
  return new OwnerStateStore(
    new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      agentSessions: [{
        id: SESSION, hostId: 1, status: 'active', heartbeatAt: at(0), bridgeExpiresAt: at(15), updatedAt: at(0),
        activity: { state: 'working', changed_at: at(0), sequence: 1, received_at: at(0), expires_at: at(2) },
      }],
      hosts: [{ id: 1, fqdn: 'fixture', lastContactAt: at(0), apiCalls: 3, updatedAt: at(0) }],
    } as unknown as StateSeed),
  );
}
function scopesOf(mutate: (draft: ReturnType<OwnerStateStore['begin']>) => void): string[] {
  const state = store();
  const before = state.snapshot();
  let result: string[] = [];
  state.subscribe((next, _persistence, changes) => {
    result = [...ownedScopeChanges(before, next, changes)].sort();
  });
  const draft = state.begin();
  mutate(draft);
  state.publish(draft.seal({ ...state.revision(), sequence: 1n }));
  // The snapshot diff (no change list) agrees.
  expect([...ownedScopeChanges(before, state.snapshot())].sort()).toEqual(result);
  return result;
}

describe('owned rows: observation-only writes wake nothing the app reloads', () => {
  it('a heartbeat or bridge-expiry write of a session wakes no scope; a status change wakes agents', () => {
    expect(scopesOf((d) => d.upsert('agentSessions', {
      ...d.table('agentSessions').get(SESSION)!, heartbeatAt: at(5), bridgeExpiresAt: at(20), updatedAt: at(5),
    }))).toEqual([]);
    expect(scopesOf((d) => d.upsert('agentSessions', {
      ...d.table('agentSessions').get(SESSION)!, status: 'reboot_wait', updatedAt: at(5),
    }))).toEqual(['agents']);
    // A renewed activity record is shown with its expiry: it still wakes agents.
    expect(scopesOf((d) => d.upsert('agentSessions', {
      ...d.table('agentSessions').get(SESSION)!,
      activity: { state: 'working', changed_at: at(0), sequence: 2, received_at: at(1), expires_at: at(3) },
    }))).toEqual(['agents']);
  });

  it('a host call counter or contact time wakes nothing; a real host change wakes its views', () => {
    expect(scopesOf((d) => d.upsert('hosts', { ...d.table('hosts').get(1)!, apiCalls: 9, updatedAt: at(5) }))).toEqual([]);
    expect(scopesOf((d) => d.upsert('hosts', { ...d.table('hosts').get(1)!, lastContactAt: at(5), updatedAt: at(5) })))
      .toEqual([]);
    expect(scopesOf((d) => d.upsert('hosts', { ...d.table('hosts').get(1)!, fqdn: 'renamed', updatedAt: at(5) })))
      .toEqual(['agents', 'approvals', 'hosts']);
  });
});

describe('presence: only an online/offline flip wakes scopes', () => {
  it('a second connection of a connected session and dropping one of two wake nothing', () => {
    const presence = new ConnectionPresence((error) => { throw error; });
    const seen: string[][] = [];
    presence.subscribe((change: PresenceChange) => seen.push(presenceChangeScopes(change, presence)), { metadata: true });
    const identity = (connectionId: string) => ({
      connectionId, hostId: 1, username: 'fixture',
      scope: { topic: 'session' as const, session_id: SESSION, binding_generation: 1 },
    });
    const first = presence.attach(identity('a'));
    const second = presence.attach(identity('b'));
    first.detach();
    presence.update(second.attachment.id, { activity: 'working' });
    second.detach();
    expect(seen).toEqual([['agents', 'rooms'], [], [], ['agents', 'rooms'], ['agents', 'rooms']]);
  });
});
