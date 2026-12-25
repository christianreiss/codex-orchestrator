import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../../src/db/schema.js';
import { replyOwnedMessage } from '../../../../src/services/agent-messaging/owned-reply.js';
import { sendOwnedMessage } from '../../../../src/services/agent-messaging/owned-send.js';
import { newQueuedMessage } from '../../../../src/services/agent-messaging/views.js';
import { sha256Hex } from '../../../../src/security/hash.js';
import { encrypt } from '../../../../src/security/secret-box.js';
import { memoryOwner } from '../../../helpers/memory-owner.js';
import { testKeyring } from '../../../helpers/test-keyring.js';

const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

/** A busy agent and a peer whose messages 2.. of one conversation are still queued for it (feedback 7ca4c81e). */
function fixture(engine: string, inbound: Record<string, unknown>[]) {
  const keyring = testKeyring(),
    now = new Date().toISOString(),
    token = 'fixture-bridge',
    hostKey = 'fixture-host',
    sessionId = randomUUID(),
    conversationId = randomUUID();
  const address = (name: string, currentSessionId: string | null) => {
    const id = randomUUID();
    return {
      id,
      address: `agent:${id}`,
      hostId: 1,
      username: name,
      engine,
      enabled: 1,
      archivedAt: null,
      currentSessionId,
      bindingGeneration: 1,
      launchName: name,
      adapterCapabilities: {},
    } as unknown as schema.AgentBusAddress;
  };
  const busy = address('Busy', sessionId),
    peer = address('Peer', null);
  let order = 0;
  const messages = [{ status: 'completed' }, ...inbound].map((changes) => ({
    ...newQueuedMessage({
      id: randomUUID(),
      conversationId,
      sequence: ++order,
      sender: peer,
      senderSessionId: null,
      target: busy,
      kind: 'message',
      deliveryClass: 'coordination',
      deliveryTiming: 'immediate',
      content: 'a correction',
      contentEnc: encrypt('a correction', keyring),
      clientMessageId: randomUUID(),
      expiresAt: '2099-01-01T00:00:00.000Z',
      now,
    }),
    dispatchOrder: order,
    ...changes,
  }));
  const { db, fake, owner: runtime, close } = memoryOwner({
    hosts: [{ id: 1, apiKey: hostKey, apiKeyHash: null, status: 'active', secure: 1, engines: engine, expiresAt: null }],
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    agentSessions: [
      {
        id: sessionId,
        receiver: null,
        hostId: 1,
        engine,
        username: 'Busy',
        cwd: '/fixture',
        agentBusAddressId: busy.id,
        bindingGeneration: 1,
        bridgeTokenHash: sha256Hex(token),
        hostAuthFingerprint: sha256Hex(hostKey),
        bridgeExpiresAt: '2099-01-01T00:00:00.000Z',
        expiresAt: null,
        endedAt: null,
      },
    ],
    agentBusAddresses: [busy, peer],
    agentBusConversations: [
      {
        id: conversationId,
        addressAId: peer.id,
        addressBId: busy.id,
        createdByAddressId: peer.id,
        nextSequence: order + 1,
        status: 'open',
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
    agentBusMessages: messages,
  } as unknown as Record<string, Record<string, unknown>[]>);
  closers.push(close);
  const insert = fake.insert.bind(fake);
  vi.spyOn(fake, 'insert').mockImplementation((table) => {
    const builder = insert(table) as { values(input: Record<string, unknown>): Promise<unknown> };
    return table !== schema.agentBusMessages
      ? builder
      : {
          values: async (input: Record<string, unknown>) => {
            await builder.values(input);
            return [{ insertId: ++order }];
          },
        };
  });
  return {
    messages,
    send: (input: Record<string, unknown> = {}) =>
      sendOwnedMessage(db, runtime, keyring, sessionId, token, {
        to: peer.address,
        content: 'my decision',
        clientMessageId: randomUUID(),
        conversationId,
        ...input,
      }),
    reply: (parentId: string) =>
      replyOwnedMessage(db, runtime, keyring, { kind: 'session', id: sessionId, token }, parentId, {
        content: 'my answer',
        clientMessageId: randomUUID(),
      }),
  };
}

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s receipts name waiting coordination', (engine) => {
  it('counts what is queued for the sender in this conversation and says how to read it', async () => {
    const f = fixture(engine, [{}, {}]);
    const receipt = await f.send();
    expect(receipt.waiting_coordination).toEqual({ count: 2, after: 1, last_sequence: 3 });
    expect(receipt.waiting_hint).toContain('agent_wait');
    expect(String(receipt.waiting_hint).length).toBeLessThan(260);
    // Answering a message that was already delivered reports the same backlog.
    expect((await f.reply(f.messages[0]!.id)).waiting_coordination).toEqual({ count: 2, after: 1, last_sequence: 3 });
    // A still queued message that is being answered has been read.
    expect((await f.reply(f.messages[1]!.id)).waiting_coordination).toEqual({ count: 1, after: 2, last_sequence: 3 });
  });
});

it.each<[string, Record<string, unknown>]>([
  ['information', { deliveryClass: 'information' }],
  ['an expired message', { expiresAt: '2020-01-01T00:00:00.000Z' }],
  ['a presented message', { status: 'accepted' }],
  ['a message of another conversation', { conversationId: randomUUID() }],
])('does not count %s', async (_name, changes) => {
  const receipt = await fixture('claude', [changes]).send();
  expect(receipt).not.toHaveProperty('waiting_coordination');
  expect(receipt).not.toHaveProperty('waiting_hint');
});

it('counts a batched message until its digest is presented', async () => {
  const digest = randomUUID(),
    member = { status: 'batched', digestId: digest },
    root = { id: digest, kind: 'digest', conversationId: randomUUID() };
  expect((await fixture('claude', [member, { ...root, status: 'queued' }]).send()).waiting_coordination).toEqual({
    count: 1,
    after: 1,
    last_sequence: 2,
  });
  expect(await fixture('claude', [member, { ...root, status: 'accepted' }]).send()).not.toHaveProperty(
    'waiting_coordination',
  );
});

it('says nothing about the old conversation on a send that opens a new one', async () => {
  expect(await fixture('claude', [{}]).send({ conversationId: null })).not.toHaveProperty('waiting_coordination');
});
