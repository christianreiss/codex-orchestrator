import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionPresence } from '../../../src/control-plane/presence.js';
import { EntityView, OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { hasOwnerHistoryWork, ownerHistoryCandidates, readOwnerRetentionClock } from '../../../src/services/server-retention/ram.js';

const old = '2026-01-01T00:00:00.000Z',
  cutoff = '2026-06-01T00:00:00.000Z',
  now = '2026-12-01T00:00:00.000Z';
const snapshot = (seed: Record<string, unknown[]>) =>
  new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 1n }, seed as unknown as StateSeed);
const address = (id: string) => ({ id, hostId: 1, lastSeenAt: old, currentSessionId: null, enabled: 1 });

/** No receiver is connected, so only the stored rows decide. */
let presence = disconnected();
function disconnected() {
  return new ConnectionPresence((error) => { throw error; });
}
afterEach(() => {
  presence.close();
  presence = disconnected();
});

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
    expect(ownerHistoryCandidates(state, cutoff, now, presence).addresses().map((a) => a.id)).toEqual([free]);
    expect(hasOwnerHistoryWork(state, 'addresses', cutoff, now, presence)).toBe(true);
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
    const candidates = ownerHistoryCandidates(state, cutoff, now, presence, false);
    expect(candidates.relays().map((r) => r.id)).toEqual([idle]);
    // The accepted message holds its own conversation (`heldConversations`); only the idle one goes.
    expect(candidates.conversations().map((c) => c.id)).toEqual([idleConversation]);
  });

  it('takes an unknown daemon session as history only when it was an advisor', () => {
    const [advisor, helper, failed] = [randomUUID(), randomUUID(), randomUUID()];
    const session = (id: string, status: string) => ({ id, hostId: 1, status, lastActivityAt: old, standingName: null, addressId: null });
    const op = (sessionId: string, status: string) => ({ id: randomUUID(), hostId: 1, sessionId, status });
    const state = snapshot({
      hostDaemonSessions: [session(advisor, 'unknown'), session(helper, 'unknown'), session(failed, 'failed')],
      // A daemon restart mid-turn leaves the operation unknown too.
      hostDaemonOperations: [op(advisor, 'unknown'), op(helper, 'unknown'), op(failed, 'unknown')],
      advisorSessions: [{ id: randomUUID(), daemonSessionId: advisor, status: 'failed', conversationId: null }],
    });
    // An advisor is never resumed; a remote helper's unknown end may still be reconciled.
    expect(ownerHistoryCandidates(state, cutoff, now, presence).daemons().map((d) => d.id)).toEqual([advisor]);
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
    const candidates = ownerHistoryCandidates(state, cutoff, now, presence, false);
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
      expect(hasOwnerHistoryWork(state, 'addresses', cutoff, now, presence)).toBe(false);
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
    expect(ownerHistoryCandidates(state, cutoff, now, presence).claims().map((c) => c.id)).toEqual([due.id]);
    expect(hasOwnerHistoryWork(state, 'portal', cutoff, now, presence)).toBe(true);
  });

  describe('operator (portal) messages of ended sessions', () => {
    const fixture = (status: string) => {
      const [ended, live, scope] = [randomUUID(), randomUUID(), randomUUID()];
      const state = snapshot({
        agentSessions: [
          { id: ended, endedAt: old, expiresAt: old, heartbeatAt: old, agentBusAddressId: null, bindingGeneration: 1 },
          { id: live, endedAt: null, expiresAt: null, heartbeatAt: now, agentBusAddressId: null, bindingGeneration: 1 },
        ],
        agentMessages: [
          { id: 1, messageId: randomUUID(), sessionId: ended, status },
          { id: 2, messageId: randomUUID(), sessionId: live, status },
        ],
        agentScopes: [{ id: scope, oldestDispatchedAt: old }],
        agentScopeMembers: [{ id: randomUUID(), scopeId: scope, sessionId: ended }],
      });
      return { state, ended, scope };
    };

    // The bridge accepted the message: final. Nothing completes it once its session ended.
    it('lets an ended session go once its message was accepted', () => {
      const { state, ended, scope } = fixture('accepted');
      const candidates = ownerHistoryCandidates(state, cutoff, now, presence, false);
      expect(candidates.portal().map((s) => s.id)).toEqual([ended]);
      expect(candidates.facts.protectedSessions.has(ended)).toBe(false);
      expect(candidates.facts.protectedScopes.has(scope)).toBe(false);
      expect(hasOwnerHistoryWork(state, 'portal', cutoff, now, presence)).toBe(true);
    });

    // An offered (leased) instruction waits for a late receipt and a queued one for a
    // claim, but a session that ended for good never claims again, and a receipt may
    // never come: like an accepted one, they keep it for history_hours only.
    it.each(['queued', 'leased'])('lets a session that ended for good go while its message is %s', (status) => {
      const { state, ended, scope } = fixture(status);
      const candidates = ownerHistoryCandidates(state, cutoff, now, presence, false);
      expect(candidates.portal().map((s) => s.id)).toEqual([ended]);
      expect(candidates.facts.protectedSessions.has(ended)).toBe(false);
      expect(candidates.facts.protectedScopes.has(scope)).toBe(false);
    });

    // The reboot handoff settles it (resumed, or dead when the handoff fails or expires).
    it('keeps an ended session while its message is reboot_hold', () => {
      const { state, ended, scope } = fixture('reboot_hold');
      const candidates = ownerHistoryCandidates(state, cutoff, now, presence, false);
      expect(candidates.portal()).toEqual([]);
      expect(candidates.facts.protectedSessions.has(ended)).toBe(true);
      expect(candidates.facts.protectedScopes.has(scope)).toBe(true);
    });
  });

  // An abandoned session (the server lost its connection, e.g. a laptop asleep mid-turn) can
  // come back: its own process re-registers and answers the instruction it accepted.
  describe('abandoned operator sessions with an accepted instruction', () => {
    const day = 86_400_000,
      ended = '2026-11-29T00:00:00.000Z',
      at = (days: number) => new Date(Date.parse(ended) + days * day).toISOString();
    const fixture = (session: Record<string, unknown> = {}, message: Record<string, unknown> = {}, versions: unknown[] = []) => {
      const id = randomUUID();
      const state = snapshot({
        versions,
        agentSessions: [{
          id, hostId: 1, engine: 'claude', status: 'failed', closeRequestedAt: null, invocationKind: 'interactive',
          // history_hours (24 h) after it was last seen
          endedAt: ended, expiresAt: at(1), heartbeatAt: ended, agentBusAddressId: null, bindingGeneration: 1, ...session,
        }],
        agentMessages: [{ id: 1, messageId: randomUUID(), sessionId: id, status: 'accepted', repliedAt: null, ...message }],
      });
      return { state, id };
    };
    const portal = (state: OwnerStateSnapshot, now: string) =>
      ownerHistoryCandidates(state, cutoff, now, presence, false).portal().map((s) => s.id);

    it('keeps it until the host housekeeping retention_days after it ended, then offers it', () => {
      const { state, id } = fixture();
      expect(portal(state, at(2))).toEqual([]);
      expect(ownerHistoryCandidates(state, cutoff, at(2), presence, false).facts.protectedSessions.has(id)).toBe(true);
      expect(portal(state, at(29))).toEqual([]);
      // The fleet default is 30 days.
      expect(portal(state, at(30))).toEqual([id]);
    });

    it('follows the effective housekeeping rule of the session\'s host and engine', () => {
      const rule = (days: number) => JSON.stringify({ enabled: true, retention_days: days, max_bytes: 1024 ** 3, min_age_days: 1 });
      const { state, id } = fixture({}, {}, [
        { name: 'session_housekeeping_claude', version: rule(5) },
        { name: 'session_housekeeping_claude_host_1', version: rule(60) },
      ]);
      expect(portal(state, at(45))).toEqual([]);
      expect(portal(state, at(60))).toEqual([id]);
    });

    // An offered instruction may still get its late receipt, a retried one its claim.
    it.each(['leased', 'queued'])('holds it the same way while its instruction is %s', (status) => {
      const { state, id } = fixture({}, { status });
      expect(portal(state, at(29))).toEqual([]);
      expect(portal(state, at(30))).toEqual([id]);
    });

    it('wakes the portal clock when the hold ends', () => {
      const { state } = fixture();
      expect(readOwnerRetentionClock(state, 'portal', Date.parse(at(2)), 24)).toEqual({ past: true, next: Date.parse(at(30)) });
    });

    it.each([
      ['ended for good by its wrapper', { status: 'completed' }, {}],
      ['closed by an operator', { closeRequestedAt: at(0) }, {}],
      ['a headless delivery turn', { invocationKind: 'headless' }, {}],
    ])('keeps the 24 h rule for a session %s', (_, session, message) => {
      const { state, id } = fixture(session, message);
      expect(portal(state, at(2))).toEqual([id]);
    });

    // replied_at is stamped by the first interim line of a turn, so it does not end the hold.
    it('keeps it after a first reply line as well', () => {
      const { state } = fixture({}, { repliedAt: at(0) });
      expect(portal(state, at(2))).toEqual([]);
    });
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
      const candidates = ownerHistoryCandidates(state, cutoff, now, presence, false);
      expect(candidates.portal().map((s) => s.id).sort()).toEqual([unrelated, senderSession].sort());
      expect(candidates.facts.protectedSessions.has(delivery)).toBe(true);
      // The message stays: its conversation and both addresses are still held.
      expect(candidates.conversations().map((c) => c.id)).not.toContain(conversation);
      expect(candidates.addresses()).toEqual([]);
      expect(candidates.facts.protectedScopes.has(scope)).toBe(false);
      expect(hasOwnerHistoryWork(state, 'portal', cutoff, now, presence)).toBe(true);
    });

    it.each(['queued', 'accepted'])('still pins every session of the addresses while the message is %s', (status) => {
      const { state, conversation, scope } = fixture({ status, taskResultStatus: null });
      const candidates = ownerHistoryCandidates(state, cutoff, now, presence, false);
      expect(candidates.portal()).toEqual([]);
      expect(candidates.conversations().map((c) => c.id)).not.toContain(conversation);
      expect(candidates.facts.protectedScopes.has(scope)).toBe(true);
    });
  });
});
