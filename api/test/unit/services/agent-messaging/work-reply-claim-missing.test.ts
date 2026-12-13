import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentBusMessages, type AgentBusMessage } from '../../../../src/db/schema.js';
import { replyOwnedMessage } from '../../../../src/services/agent-messaging/owned-reply.js';
import { memoryOwner } from '../../../helpers/memory-owner.js';
import { testKeyring } from '../../../helpers/test-keyring.js';
import { sha256Hex } from '../../../../src/security/hash.js';

// Feedback 1d137cb5 (2026-12-08): busy Claude peers that answered an
// agent_request without its delivery claim were told only "Task result requires
// the accepted delivery claim", gave up on task_result and sent plain messages,
// although the work was either not delivered yet or already finished. The
// refusal now names the work's state and the way forward.

const now = '2026-12-08T21:00:00.000Z';
const result = { status: 'succeeded' as const, summary: 'Measured fixture outcome' };

function fixture(engine: string, message: Partial<AgentBusMessage> | ((sessionId: string) => Partial<AgentBusMessage>)) {
  const sessionId = randomUUID(), senderId = randomUUID(), targetId = randomUUID();
  const token = 'fixture-bridge', hostKey = 'fixture-host';
  const row = {
    id: randomUUID(), claimId: null, workKind: 'request', kind: 'request', status: 'queued',
    sourceEngine: engine, targetEngine: engine, acceptedAt: null, completedAt: null,
    taskResultStatus: null, cancelRequestedAt: null, leaseOwner: null, attempts: 0,
    conversationId: randomUUID(), deliveryClass: 'coordination', expiresAt: '2099-01-01T00:00:00.000Z',
    targetAddressId: targetId, senderAddressId: senderId, targetBindingGeneration: 1,
    createdAt: now, updatedAt: now,
    ...(typeof message === 'function' ? message(sessionId) : message),
  } as AgentBusMessage;
  const seed = {
    agentBusMessages: [row],
    agentBusConversations: [{
      id: row.conversationId, status: 'open', addressAId: senderId, addressBId: targetId,
      nextSequence: 2, cancelReason: null, createdAt: now, updatedAt: now, lastActivityAt: now,
    }],
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    hosts: [{ id: 1, apiKey: hostKey, status: 'active', secure: 1, engines: engine }],
    agentBusAddresses: [senderId, targetId].map(id => ({
      id, hostId: 1, engine, enabled: 1, archivedAt: null, bindingGeneration: 1, username: 'fixture',
      address: `agent:${id}`, currentSessionId: id === targetId ? sessionId : null,
    })),
    agentSessions: [{
      id: sessionId, hostId: 1, engine, agentBusAddressId: targetId, bindingGeneration: 1,
      bridgeTokenHash: sha256Hex(token), hostAuthFingerprint: sha256Hex(hostKey),
      bridgeExpiresAt: '2099-01-01T00:00:00.000Z', endedAt: null,
    }],
  };
  const m = memoryOwner(seed as unknown as Record<string, Record<string, unknown>[]>);
  // MySQL hands a new message its numeric dispatch order; the fake echoes the UUID.
  const insert = m.fake.insert.bind(m.fake);
  let order = 100;
  m.fake.insert = ((table: unknown) => {
    const builder = insert(table) as { values(values: unknown): unknown };
    if (table !== agentBusMessages) return builder;
    return { ...builder, values: async (values: unknown) => {
      await builder.values(values);
      return [{ insertId: ++order, affectedRows: 1 }];
    } };
  }) as typeof m.fake.insert;
  const reply = (input: { claimId?: string; taskResult?: typeof result; content?: string }) =>
    replyOwnedMessage(m.db, m.owner, testKeyring(), { kind: 'session', id: sessionId, token }, row.id, {
      clientMessageId: randomUUID(), content: input.content ?? 'Done', ...input,
    });
  return { row, m, reply };
}

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s work reply without a delivery claim', (engine) => {
  it.each([true, false])('says work read before delivery is not accepted yet and how to get it (result %s)', async (withResult) => {
    const f = fixture(engine, { status: 'queued' });
    const before = f.m.state.snapshot();
    await expect(f.reply(withResult ? { taskResult: result } : {})).rejects.toMatchObject({
      status: 409,
      code: 'agent_task_result_not_accepted',
      message: expect.stringMatching(/not been delivered to you yet \(state: queued\).*agent_accept.*agent_task_result/),
      extra: { state: 'queued' },
    });
    expect(f.m.state.snapshot()).toBe(before);
    f.m.close();
  });

  it('names the durable result of work that is already finished and points follow-ups to agent_send', async () => {
    const f = fixture(engine, {
      status: 'completed', claimId: randomUUID(), acceptedAt: now, completedAt: now, taskResultStatus: 'succeeded',
    });
    const before = f.m.state.snapshot();
    await expect(f.reply({ taskResult: result })).rejects.toMatchObject({
      status: 409,
      code: 'agent_task_result_conflict',
      message: expect.stringMatching(/already finished with the durable result succeeded.*agent_send in the same conversation/),
      extra: { state: 'completed', task_result_status: 'succeeded' },
    });
    expect(f.m.state.snapshot()).toBe(before);
    f.m.close();
  });

  it('records a claimed plain reply as unknown, never succeeded, so the supervisor reports only explicit results', async () => {
    const claimId = randomUUID();
    const f = fixture(engine, (sessionId) => ({
      status: 'accepted', claimId, acceptedAt: now, leaseOwner: `session:${sessionId}`,
    }));
    const out = await f.reply({ claimId, content: 'Looked at it' });
    expect(out.task_result).toMatchObject({ status: 'unknown' });
    expect(f.m.state.snapshot().messages.get(f.row.id)).toMatchObject({ status: 'completed', taskResultStatus: 'unknown' });
    f.m.close();
  });

  it('keeps the claim refusal for held work and says how to recover without rerunning it', async () => {
    const f = fixture(engine, { status: 'accepted', claimId: randomUUID(), acceptedAt: now, leaseOwner: 'session:x' });
    await expect(f.reply({ taskResult: result })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/^Task result requires the accepted delivery claim.*Pass the claim_id of the original delivery.*do not rerun the work: send/),
    });
    await expect(f.reply({})).rejects.toMatchObject({
      code: 'agent_task_result_not_accepted',
      message: expect.stringMatching(/^Work replies require the accepted delivery claim.*do not rerun the work/),
    });
    f.m.close();
  });
});
