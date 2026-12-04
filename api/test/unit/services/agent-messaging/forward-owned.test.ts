import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../../../src/db/schema.js';
import type { Database } from '../../../../src/db/client.js';
import {
  OwnerStateSnapshot,
  OwnerStateStore,
  type PreparedOwnerState,
} from '../../../../src/control-plane/state/store.js';
import { CommandExecutor } from '../../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../../src/control-plane/deadlines.js';
import { ConnectionPresence, bindOwnerPresence } from '../../../../src/control-plane/presence.js';
import type { OwnerRuntime } from '../../../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../../../src/control-plane/persistence.js';
import type { StateSeed } from '../../../../src/control-plane/state/catalog.js';
import { sendOwnedMessage } from '../../../../src/services/agent-messaging/owned-send.js';
import { getOwnedMessage } from '../../../../src/services/agent-messaging/owned-read.js';
import { claimOwnedDelivery } from '../../../../src/services/agent-messaging/owned-claim.js';
import { newQueuedMessage } from '../../../../src/services/agent-messaging/views.js';
import { SERVER_ADDRESS_ID } from '../../../../src/services/agent-messaging/groups.js';
import { encrypt } from '../../../../src/security/secret-box.js';
import { sha256 } from '../../../../src/security/hash.js';
import { createDbFake } from '../../../helpers/db-fake.js';
import { testKeyring } from '../../../helpers/test-keyring.js';

// A participant forwards an original message to a named peer (feedback
// 8625abd9): the recipient gets a server-attested copy, never a read right on
// the original, and the forwarder stays the sender.
function fixture(engine: string) {
  const keyring = testKeyring(),
    now = new Date().toISOString(),
    token = 'fixture-bridge',
    hostKey = 'fixture-host';
  const address = (name: string, sessionId: string | null) => {
    const id = randomUUID();
    return {
      id,
      address: `agent:${id}`,
      hostId: 1,
      username: name,
      engine,
      enabled: 1,
      archivedAt: null,
      currentSessionId: sessionId,
      bindingGeneration: 1,
      launchName: name,
      adapterCapabilities: {},
    } as unknown as schema.AgentBusAddress;
  };
  const sessionB = randomUUID(),
    sessionC = randomUUID(),
    instance = randomUUID(),
    generation = randomUUID();
  const a = address('Author', null),
    b = address('Forwarder', sessionB),
    c = address('Recipient', sessionC),
    d = address('Stranger', null);
  const session = (id: string, addr: schema.AgentBusAddress, receiver: unknown = null) => ({
    id,
    receiver,
    hostId: 1,
    engine,
    username: addr.username,
    cwd: '/fixture',
    agentBusAddressId: addr.id,
    bindingGeneration: 1,
    bridgeTokenHash: sha256(token),
    hostAuthFingerprint: sha256(hostKey),
    bridgeExpiresAt: '2099-01-01T00:00:00.000Z',
    expiresAt: null,
    endedAt: null,
  });
  let order = 0;
  const message = (from: schema.AgentBusAddress, to: schema.AgentBusAddress, kind: string, content: string) => ({
    ...newQueuedMessage({
      id: randomUUID(),
      conversationId: randomUUID(),
      sequence: 1,
      sender: from,
      senderSessionId: null,
      target: to,
      kind,
      content,
      contentEnc: encrypt(content, keyring),
      clientMessageId: randomUUID(),
      expiresAt: '2099-01-01T00:00:00.000Z',
      now,
    }),
    status: 'completed',
    dispatchOrder: ++order,
  });
  const original = message(a, b, 'request', 'several-kilobyte specification'),
    foreign = message(a, d, 'message', 'not yours'),
    notice = message(a, b, 'presence_notice', 'server notice'),
    roomQuestion = message({ ...a, id: SERVER_ADDRESS_ID } as schema.AgentBusAddress, b, 'message', 'room question');
  const seed = {
    hosts: [
      { id: 1, apiKey: hostKey, apiKeyHash: null, status: 'active', secure: 1, engines: engine, expiresAt: null },
    ],
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    agentSessions: [
      session(sessionB, b),
      session(sessionC, c, { generation, heartbeat_at: now, probes: { peer: {} } }),
    ],
    agentBusAddresses: [a, b, c, d],
    agentBusMessages: [original, foreign, notice, roomQuestion],
    agentNativeControls: [{ sessionId: sessionC, instanceId: instance, bindingGeneration: 1, status: 'ready' }],
  } as unknown as StateSeed;
  const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed));
  const fake = createDbFake(
    new Map<unknown, Record<string, unknown>[]>([[schema.agentBusMessages, structuredClone([original, foreign, notice, roomQuestion])]]),
  );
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
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(error) {
      throw error;
    },
    notificationError(error) {
      throw error;
    },
    committed() {},
    persistence: {
      async receipt() {
        return undefined;
      },
      async record() {},
      async transaction(run) {
        await run(fake as unknown as PersistenceTransaction);
      },
    },
  });
  const deadlines = new DeadlineQueue((error) => {
    throw error;
  });
  const payloads: unknown[] = [];
  const runtime = {
    state,
    deadlines,
    assertOwner() {},
    execute: (command) => {
      payloads.push((command as { payload?: unknown }).payload);
      return executor.execute(command);
    },
  } as OwnerRuntime;
  const presence = new ConnectionPresence((error) => {
    throw error;
  });
  bindOwnerPresence(runtime, presence);
  // The recipient's native and receiver connections: claim authority.
  presence.attach({
    connectionId: randomUUID(),
    hostId: 1,
    username: 'fixture',
    scope: { topic: 'session', session_id: sessionC, binding_generation: 1, native_instance_id: instance },
  });
  presence.attach({
    connectionId: randomUUID(),
    hostId: 1,
    username: 'fixture',
    scope: { topic: 'receiver', session_id: sessionC, binding_generation: 1, receiver_generation: generation },
  });
  const db = fake as unknown as Database;
  const send = (input: Record<string, unknown>) =>
    sendOwnedMessage(db, runtime, keyring, sessionB, token, {
      to: c.address,
      content: 'Please implement the forwarded plan.',
      clientMessageId: randomUUID(),
      ...input,
    } as never);
  const read = (sessionId: string, id: string) => getOwnedMessage(db, runtime, keyring, sessionId, token, id);
  return {
    a,
    b,
    c,
    original,
    foreign,
    notice,
    roomQuestion,
    payloads,
    send,
    read,
    sessionB,
    sessionC,
    generation,
    db,
    runtime,
    keyring,
    close: async () => {
      await executor.drain();
      deadlines.close();
    },
  };
}

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s participant forward', (engine) => {
  it('copies the original as attested context; the forwarder stays the sender', async () => {
    const f = fixture(engine);
    try {
      const receipt = (await f.send({ forwardMessageId: f.original.id })) as {
        created: boolean;
        message: Record<string, any>;
      };
      expect(receipt.created).toBe(true);
      expect(receipt.message.sender.id).toBe(f.b.id);
      expect(receipt.message.kind).toBe('message');
      expect(receipt.message.work_kind).toBeNull();
      expect(receipt.message.content).toBe('Please implement the forwarded plan.');
      expect(receipt.message.forwarded_message_id).toBe(f.original.id);
      expect(receipt.message.forwarded).toMatchObject({
        message_id: f.original.id,
        sender: { address: f.a.address, name: 'Author' },
        target: { address: f.b.address, name: 'Forwarder' },
        kind: 'request',
        created_at: f.original.createdAt,
        content: 'several-kilobyte specification',
        forwarded_by: { address: f.b.address, name: 'Forwarder' },
      });

      // The recipient reads the forward, never the original.
      const seen = (await f.read(f.sessionC, String(receipt.message.id))) as { message: Record<string, any> };
      expect(seen.message.forwarded.content).toBe('several-kilobyte specification');
      expect(seen.message.sender.id).toBe(f.b.id);
      await expect(f.read(f.sessionC, f.original.id)).rejects.toMatchObject({
        code: 'agent_messaging_message_not_found',
      });

      // Its delivery carries the block inline.
      const delivery = await claimOwnedDelivery(f.db as never, f.runtime, f.keyring, {
        targetAddressIds: [f.c.id],
        leaseOwner: `session:${f.sessionC}`,
        claimId: randomUUID(),
        relayGeneration: null,
        skipReceiveCapable: false,
        receiverGeneration: f.generation,
        informationalOnly: true,
        immediateOnly: false,
        deliveryTimingEnabled: true,
        smartQueue: false,
        peerBatch: false,
      } as never);
      expect(delivery?.message_id).toBe(receipt.message.id);
      expect((delivery as Record<string, any>)?.forwarded_message_id).toBe(f.original.id);
      expect((delivery as Record<string, any>)?.forwarded?.content).toBe('several-kilobyte specification');
    } finally {
      await f.close();
    }
  });

  it('refuses a non-participant with the existence-neutral not-found', async () => {
    const f = fixture(engine);
    try {
      for (const id of [f.foreign.id, randomUUID()])
        await expect(f.send({ forwardMessageId: id })).rejects.toMatchObject({
          code: 'agent_messaging_message_not_found',
          message: 'Message not found',
        });
    } finally {
      await f.close();
    }
  });

  it('refuses server-originated kinds, work requests and coalescing', async () => {
    const f = fixture(engine);
    try {
      await expect(f.send({ forwardMessageId: f.notice.id })).rejects.toMatchObject({ code: 'validation_failed' });
      // A server room question is kind message but never the participant's to hand on.
      await expect(f.send({ forwardMessageId: f.roomQuestion.id })).rejects.toMatchObject({
        code: 'validation_failed',
      });
      await expect(f.send({ forwardMessageId: f.original.id, kind: 'request' })).rejects.toMatchObject({
        code: 'validation_failed',
      });
      await expect(
        f.send({ forwardMessageId: f.original.id, queue: { delivery_class: 'progress', coalesce_key: 'k' } }),
      ).rejects.toMatchObject({ code: 'validation_failed' });
    } finally {
      await f.close();
    }
  });

  it('keeps the command payload of an ordinary send unchanged', async () => {
    const f = fixture(engine);
    try {
      await f.send({});
      await f.send({ forwardMessageId: f.original.id });
      expect(f.payloads[0]).not.toHaveProperty('forwardMessageId');
      expect(f.payloads[1]).toMatchObject({ forwardMessageId: f.original.id });
    } finally {
      await f.close();
    }
  });

  it('treats a reused client_message_id with a different forward as a conflict', async () => {
    const f = fixture(engine);
    try {
      const clientMessageId = randomUUID();
      const first = (await f.send({ clientMessageId, forwardMessageId: f.original.id })) as {
        message: Record<string, any>;
      };
      const replay = (await f.send({ clientMessageId, forwardMessageId: f.original.id })) as {
        created: boolean;
        message: Record<string, any>;
      };
      expect(replay.created).toBe(false);
      expect(replay.message.id).toBe(first.message.id);
      expect(replay.message.forwarded.content).toBe('several-kilobyte specification');
      await expect(f.send({ clientMessageId })).rejects.toMatchObject({
        code: 'agent_messaging_idempotency_conflict',
      });
    } finally {
      await f.close();
    }
  });
});
