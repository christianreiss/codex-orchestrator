import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { peekOwnedMailbox } from '../../../src/services/agent-messaging/owned-read.js';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import type { OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { sha256Hex } from '../../../src/security/hash.js';

function fixture(
  options: { portal?: boolean; active?: number; status?: string; due?: string; messages?: Record<string, unknown>[]; peers?: Record<string, unknown>[] } = {},
) {
  const id = randomUUID(),
    token = 'mailbox-test',
    addressId = randomUUID();
  const seed = {
    versions: [
      { name: 'agent_messaging_enabled', version: '1' },
      { name: 'agent_portal_enabled', version: options.portal === false ? '0' : '1' },
    ],
    hosts: [
      { id: 1, status: 'active', secure: 1, engines: 'kimi', apiKeyHash: 'a'.repeat(64), expiresAt: null },
    ],
    agentSessions: [
      {
        id,
        hostId: 1,
        engine: 'kimi',
        endedAt: null,
        bridgeTokenHash: sha256Hex(token),
        bridgeExpiresAt: '2099-01-01T00:00:00.000Z',
        hostAuthFingerprint: sha256Hex('a'.repeat(64)),
        agentBusAddressId: addressId,
        bindingGeneration: 1,
      },
    ],
    agentBusAddresses: [
      {
        id: addressId,
        hostId: 1,
        engine: 'kimi',
        enabled: 1,
        archivedAt: null,
        currentSessionId: id,
        bindingGeneration: 1,
      },
      ...(options.peers ?? []),
    ],
    agentBusMessages: (options.messages ?? []).map((row) => ({ targetAddressId: addressId, ...row })),
    adminUsers: [{ id: 7, name: 'Operator', active: options.active ?? 1 }],
    agentMessages: [
      {
        id: 1,
        sessionId: id,
        messageId: 'portal-command',
        adminUserId: 7,
        status: options.status ?? 'queued',
        nextAttemptAt: options.due ?? '2000-01-01T00:00:00.000Z',
        contentEnc: 'must not be read',
        attempts: 0,
        leaseOwner: null,
      },
    ],
  } as unknown as StateSeed;
  const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed));
  const execute = vi.fn();
  const runtime = { state, assertOwner() {}, execute } as unknown as OwnerRuntime;
  return { state, execute, peek: () => peekOwnedMailbox(runtime, id, token) };
}

describe('owner portal mailbox ring', () => {
  it('returns only metadata and leaves queue and owner revision untouched', () => {
    const h = fixture(),
      before = h.state.revision(),
      row = h.state.snapshot().table('agentMessages').get(1);
    for (let i = 0; i < 2; i++) {
      expect(h.peek()).toEqual({
        pending: [
          {
            source: 'portal',
            kind: 'portal',
            message_id: 'portal-command',
            from: { address: 'admin:7', alias: 'Operator', engine: 'operator', fqdn: null },
            expires_at: null,
          },
        ],
        missed: [],
      });
    }
    expect(h.state.revision()).toEqual(before);
    expect(h.state.snapshot().table('agentMessages').get(1)).toEqual(row);
    expect(h.execute).not.toHaveBeenCalled();
  });
  it.each([
    { portal: false },
    { active: 0 },
    { status: 'leased' },
    { status: 'accepted' },
    { due: '2099-01-01T00:00:00.000Z' },
  ])('does not ring ineligible Portal commands (%j)', (options) => {
    expect(fixture(options).peek()).toEqual({ pending: [], missed: [] });
  });
});

describe('missed calls in the mailbox ring', () => {
  const SERVER = '00000000-0000-4000-8000-000000000001',
    PEER = randomUUID();
  const peers = [
    { id: SERVER, address: `agent:${SERVER}`, displayAlias: 'Server', engine: 'server', hostId: null },
    { id: PEER, address: `agent:${PEER}`, displayAlias: 'Peer', engine: 'codex', hostId: 1 },
  ];
  const expiredAt = () => new Date(Date.now() - 60_000).toISOString();
  let order = 0;
  const expired = (senderAddressId: string, kind: string, deliveryClass: string) => ({
    id: randomUUID(),
    dispatchOrder: ++order,
    senderAddressId,
    kind,
    deliveryClass,
    status: 'expired',
    expiresAt: expiredAt(),
    expiredAt: expiredAt(),
  });

  // Feedback 903f1b88 / 25cdd6f6: server notices that expired during a long
  // turn rang as "a peer tried to reach this session".
  it('reports a peer call and an operator room question, never server notices or digests', () => {
    const question = expired(SERVER, 'message', 'coordination');
    const call = expired(PEER, 'message', 'information');
    const box = fixture({
      portal: false,
      peers,
      messages: [
        expired(SERVER, 'presence_notice', 'notice'),
        // SUPERVISOR/1 reminders and some Git Director events are coordination-class notices.
        expired(SERVER, 'presence_notice', 'coordination'),
        expired(SERVER, 'digest', 'information'),
        expired(SERVER, 'publication', 'information'),
        expired(PEER, 'message', 'progress'),
        expired(PEER, 'message', 'notice'),
        question,
        call,
      ],
    }).peek();
    const missed = box.missed as Array<{ from: { address: string } }>;
    expect(missed.map((entry) => entry.from.address)).toEqual([`agent:${SERVER}`, `agent:${PEER}`]);
  });

  it('does not let a burst of expired notices crowd a real missed call off the page', () => {
    const notices = Array.from({ length: 25 }, () => expired(SERVER, 'presence_notice', 'notice'));
    const box = fixture({ portal: false, peers, messages: [...notices, expired(PEER, 'message', 'information')] }).peek();
    expect((box.missed as Array<{ from: { address: string } }>).map((entry) => entry.from.address)).toEqual([`agent:${PEER}`]);
  });
});
