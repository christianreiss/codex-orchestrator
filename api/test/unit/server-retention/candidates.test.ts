import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EntityView, OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { hasOwnerHistoryWork, ownerHistoryCandidates } from '../../../src/services/server-retention/ram.js';

const old = '2026-01-01T00:00:00.000Z',
  cutoff = '2026-06-01T00:00:00.000Z',
  now = '2026-12-01T00:00:00.000Z';
const snapshot = (seed: Record<string, unknown[]>) =>
  new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 1n }, seed as unknown as StateSeed);
const address = (id: string) => ({ id, hostId: 1, lastSeenAt: old, currentSessionId: null, enabled: 1 });

describe('owner history candidates', () => {
  it('keeps addresses that a conversation, conference or member still references', () => {
    const [free, inConversation, owner, member] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const conference = randomUUID();
    const state = snapshot({
      hosts: [{ id: 1, internalRole: null }],
      agentBusAddresses: [address(free), address(inConversation), address(owner), address(member)],
      agentBusConversations: [{ id: randomUUID(), addressAId: inConversation, addressBId: inConversation, lastActivityAt: now }],
      agentBusConferences: [{ id: conference, ownerAddressId: owner, status: 'open' }],
      agentBusConferenceMembers: [{ id: randomUUID(), conferenceId: conference, addressId: member, conversationId: null }],
    });
    expect(ownerHistoryCandidates(state, cutoff, now).addresses().map((a) => a.id)).toEqual([free]);
    expect(hasOwnerHistoryWork(state, 'addresses', cutoff, now)).toBe(true);
  });

  it('protects a relay holding leased work and a conversation in use', () => {
    const [idle, holding] = [randomUUID(), randomUUID()];
    const [kept, advised, conferenced] = [randomUUID(), randomUUID(), randomUUID()];
    const conference = randomUUID();
    const relay = (id: string) => ({ id, heartbeatAt: old, tokenExpiresAt: old });
    const conversation = (id: string) => ({ id, addressAId: randomUUID(), addressBId: randomUUID(), lastActivityAt: old });
    const state = snapshot({
      agentBusRelays: [relay(idle), relay(holding)],
      agentBusMessages: [
        { id: randomUUID(), status: 'accepted', leaseOwner: `relay:${holding}:3`, conversationId: kept },
        { id: randomUUID(), status: 'completed', leaseOwner: `relay:${idle}:1`, conversationId: kept },
      ],
      agentBusConversations: [conversation(kept), conversation(advised), conversation(conferenced)],
      advisorSessions: [{ id: randomUUID(), conversationId: advised, status: 'open' }],
      agentBusConferences: [{ id: conference, ownerAddressId: null, status: 'open' }],
      agentBusConferenceMembers: [{ id: randomUUID(), conferenceId: conference, addressId: randomUUID(), conversationId: conferenced }],
    });
    const candidates = ownerHistoryCandidates(state, cutoff, now, undefined, false);
    expect(candidates.relays().map((r) => r.id)).toEqual([idle]);
    expect(candidates.conversations().map((c) => c.id)).toEqual([kept]);
  });

  it('reads each referenced table once per candidate read, not once per row', () => {
    const addresses = Array.from({ length: 400 }, () => address(randomUUID()));
    const conversations = Array.from({ length: 800 }, (_, i) => ({
      id: randomUUID(),
      addressAId: addresses[i % 400]!.id,
      addressBId: addresses[(i * 7) % 400]!.id,
      lastActivityAt: now,
    }));
    const state = snapshot({
      hosts: [{ id: 1, internalRole: null }],
      agentBusAddresses: addresses,
      agentBusConversations: conversations,
    });
    const all = vi.spyOn(EntityView.prototype, 'all');
    try {
      expect(hasOwnerHistoryWork(state, 'addresses', cutoff, now)).toBe(false);
      const conversationReads = all.mock.contexts.filter((view) => (view as EntityView<'agentBusConversations'>).name === 'agentBusConversations').length;
      expect(conversationReads).toBe(1);
    } finally {
      all.mockRestore();
    }
  });
  it('offers released claims of ended sessions once they are past the history window', () => {
    const [ended, live] = [randomUUID(), randomUUID()];
    const claim = (sessionId: string, state: string, updatedAt: string) => ({ id: randomUUID(), sessionId, state, updatedAt });
    const due = claim(ended, 'released', old);
    const state = snapshot({
      agentSessions: [
        { id: ended, endedAt: old, expiresAt: now, heartbeatAt: old, agentBusAddressId: null, bindingGeneration: 1 },
        { id: live, endedAt: null, expiresAt: null, heartbeatAt: now, agentBusAddressId: null, bindingGeneration: 1 },
      ],
      agentResourceClaims: [
        due,
        claim(ended, 'released', now),
        claim(ended, 'uncertain', old),
        claim(live, 'released', old),
      ],
    });
    expect(ownerHistoryCandidates(state, cutoff, now).claims().map((c) => c.id)).toEqual([due.id]);
    expect(hasOwnerHistoryWork(state, 'portal', cutoff, now)).toBe(true);
  });
});

