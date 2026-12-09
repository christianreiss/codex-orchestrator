import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { EntityView, OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { hasOwnerHistoryWork, ownerHistoryCandidates } from '../../../src/services/server-retention/ram.js';
import { protectedAddress, protectedSession } from '../../../src/services/server-retention/guards.js';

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
    const [kept, advised, conferenced, idleConversation] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const conference = randomUUID();
    const relay = (id: string) => ({ id, heartbeatAt: old, tokenExpiresAt: old });
    const conversation = (id: string) => ({ id, addressAId: randomUUID(), addressBId: randomUUID(), lastActivityAt: old });
    const state = snapshot({
      agentBusRelays: [relay(idle), relay(holding)],
      agentBusMessages: [
        { id: randomUUID(), status: 'accepted', leaseOwner: `relay:${holding}:3`, conversationId: kept },
        { id: randomUUID(), status: 'completed', leaseOwner: `relay:${idle}:1`, conversationId: kept },
      ],
      agentBusConversations: [conversation(kept), conversation(advised), conversation(conferenced), conversation(idleConversation)],
      advisorSessions: [{ id: randomUUID(), conversationId: advised, status: 'open' }],
      agentBusConferences: [{ id: conference, ownerAddressId: null, status: 'open' }],
      agentBusConferenceMembers: [{ id: randomUUID(), conferenceId: conference, addressId: randomUUID(), conversationId: conferenced }],
    });
    const candidates = ownerHistoryCandidates(state, cutoff, now, undefined, false);
    expect(candidates.relays().map((r) => r.id)).toEqual([idle]);
    // The accepted message holds its own conversation (`heldConversations`); only the idle one goes.
    expect(candidates.conversations().map((c) => c.id)).toEqual([idleConversation]);
  });

  it('judges the server address per conversation, so its queued notice keeps only its own thread', () => {
    const server = '00000000-0000-4000-8000-000000000001';
    const [agent, other, pendingThread, oldThread, agentThread, otherThread] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const state = snapshot({
      agentBusAddresses: [address(server), address(agent), address(other)],
      agentBusConversations: [
        { id: pendingThread, addressAId: server, addressBId: agent, lastActivityAt: old },
        { id: oldThread, addressAId: server, addressBId: other, lastActivityAt: old },
        { id: agentThread, addressAId: agent, addressBId: other, lastActivityAt: old },
        { id: otherThread, addressAId: other, addressBId: randomUUID(), lastActivityAt: old },
      ],
      agentBusMessages: [
        // A queued server notice: a live hold of the server and of `agent`.
        { id: randomUUID(), status: 'queued', taskResultStatus: null, senderAddressId: server, targetAddressId: agent, conversationId: pendingThread, createdAt: old },
        // A settled ambiguous delivery keeps its thread, not every thread of `other`.
        { id: randomUUID(), status: 'ambiguous', taskResultStatus: null, senderAddressId: other, targetAddressId: randomUUID(), conversationId: otherThread, createdAt: old },
      ],
    });
    const candidates = ownerHistoryCandidates(state, cutoff, now, undefined, false);
    // pendingThread: held message. agentThread: `agent` has a live hold. oldThread: free although the server is busy.
    expect(candidates.conversations().map((c) => c.id)).toEqual([oldThread]);
    // The addresses themselves stay protected as before.
    expect(candidates.facts.blockedAddress(server)).toBe(true);
    expect(candidates.facts.blockedAddress(other)).toBe(true);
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

  describe('settled-uncertain bus messages', () => {
    const session = (id: string, addressId: string) => ({
      id,
      endedAt: old,
      expiresAt: old,
      heartbeatAt: old,
      agentBusAddressId: addressId,
      bindingGeneration: 1,
    });
    const fixture = (message: { status: string; taskResultStatus: string | null }) => {
      const [sender, target, conversation, unrelated, delivery, senderSession, scope] = [
        randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(),
      ];
      const state = snapshot({
        hosts: [{ id: 1, internalRole: null }],
        agentBusAddresses: [address(sender), address(target)],
        agentBusConversations: [{ id: conversation, addressAId: sender, addressBId: target, lastActivityAt: old }],
        agentBusMessages: [
          {
            id: randomUUID(),
            ...message,
            senderAddressId: sender,
            targetAddressId: target,
            conversationId: conversation,
            deliverySessionId: delivery,
            createdAt: old,
          },
        ],
        agentSessions: [session(unrelated, target), session(delivery, target), session(senderSession, sender)],
        agentScopes: [{ id: scope, oldestDispatchedAt: old }],
        agentScopeMembers: [{ id: randomUUID(), scopeId: scope, sessionId: unrelated }],
      });
      return { state, conversation, unrelated, delivery, senderSession, scope };
    };

    it.each([
      ['an ambiguous delivery', { status: 'ambiguous', taskResultStatus: null }],
      ['a completed task whose result is unknown', { status: 'completed', taskResultStatus: 'unknown' }],
    ])('keeps %s and its delivery session, not every ended session of its addresses', (_, message) => {
      const { state, conversation, unrelated, delivery, senderSession, scope } = fixture(message);
      const candidates = ownerHistoryCandidates(state, cutoff, now, undefined, false);
      expect(candidates.portal().map((s) => s.id).sort()).toEqual([unrelated, senderSession].sort());
      expect(candidates.facts.protectedSessions.has(delivery)).toBe(true);
      // The message stays: its conversation and both addresses are still held.
      expect(candidates.conversations().map((c) => c.id)).not.toContain(conversation);
      expect(candidates.addresses()).toEqual([]);
      expect(candidates.facts.protectedScopes.has(scope)).toBe(false);
      expect(hasOwnerHistoryWork(state, 'portal', cutoff, now)).toBe(true);
    });

    it.each(['queued', 'accepted'])('still pins every session of the addresses while the message is %s', (status) => {
      const { state, conversation, scope } = fixture({ status, taskResultStatus: null });
      const candidates = ownerHistoryCandidates(state, cutoff, now, undefined, false);
      expect(candidates.portal()).toEqual([]);
      expect(candidates.conversations().map((c) => c.id)).not.toContain(conversation);
      expect(candidates.facts.protectedScopes.has(scope)).toBe(true);
    });

    it('splits the legacy SQL guard the same way', () => {
      const dialect = new MySqlDialect();
      const busClause = (statement: ReturnType<typeof sql>) =>
        dialect.sqlToQuery(statement).sql.match(/FROM agent_bus_messages m WHERE[^\n]*/)![0];
      const address = busClause(protectedAddress(sql`a.id`));
      const sessionGuard = busClause(protectedSession(sql`s.id`, sql`s.agent_bus_address_id`));
      expect(address).toContain("'ambiguous'");
      expect(address).toContain("task_result_status='unknown'");
      expect(sessionGuard).toContain("'accepted'");
      expect(sessionGuard).not.toContain("'ambiguous'");
      expect(sessionGuard).not.toContain('task_result_status');
    });
  });
});
