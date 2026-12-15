import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { supervisorFixture } from '../../../helpers/supervisor.js';
import { mutateOwnerState } from '../../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../../src/control-plane/state/rows.js';
import { stageQueuedMessage, stageServerAddress } from '../../../../src/control-plane/state/messages.js';
import { newQueuedMessage } from '../../../../src/services/agent-messaging/views.js';
import { agentBusConversations, agentBusMessages } from '../../../../src/db/schema.js';
import { decrypt, encrypt } from '../../../../src/security/secret-box.js';
import { replyOwnedMessage } from '../../../../src/services/agent-messaging/owned-reply.js';
import { waitOwnedMessages } from '../../../../src/services/agent-messaging/owned-read.js';
import { prepareOwnedPresentations } from '../../../../src/services/agent-messaging/owned-presentations.js';
import {
  processedOwnedWork,
  RECIPIENT_PROCESSED,
} from '../../../../src/services/agent-messaging/owned-processed.js';
import { workResultNoticeKey } from '../../../../src/services/agent-supervisor/dependencies.js';

// Feedback b42fd40d (v27, operator decision v31): a requester that read a work
// result with agent_wait was still woken once for every already-read reply and
// once more for the SUPERVISOR result notice. Reading stays lossless; the
// explicit agent_processed acknowledgement settles exactly those deliveries.
const BASE = Date.parse('2026-12-15T10:00:00.000Z');
const closers: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BASE);
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.useRealTimers();
});
const at = (seconds: number) => vi.setSystemTime(BASE + seconds * 1000);

function fixture(engine: string) {
  const f = supervisorFixture(engine);
  closers.push(f.close);
  const requester = f.agents[0]!,
    worker = f.agents[1]!;
  const session = (index: number) => ({
    kind: 'session' as const,
    id: f.agents[index]!.id,
    token: f.token,
  });
  return { ...f, requester, worker, session };
}
type Fixture = ReturnType<typeof fixture>;

async function request(f: Fixture) {
  const id = randomUUID(),
    claimId = randomUUID(),
    conversationId = randomUUID(),
    now = new Date().toISOString();
  await mutateOwnerState(f.owner, {
    kind: 'test.request',
    payload: { id },
    prepare: (ctx) => {
      stageServerAddress(ctx, now);
      const conversation = {
        id: conversationId,
        addressAId: f.requester.addressId,
        addressBId: f.worker.addressId,
        createdByAddressId: f.requester.addressId,
        nextSequence: 2,
        status: 'open',
        lastActivityAt: now,
        canceledAt: null,
        canceledBy: null,
        cancelReason: null,
        createdAt: now,
        updatedAt: now,
      };
      ctx.draft.upsert('agentBusConversations', conversation);
      ctx.write(async (tx) => tx.insert(agentBusConversations).values(conversation));
      stageQueuedMessage(ctx, {
        ...newQueuedMessage({
          id,
          conversationId,
          sequence: 1,
          sender: ctx.draft.table('agentBusAddresses').get(f.requester.addressId)!,
          senderSessionId: f.requester.id,
          target: ctx.draft.table('agentBusAddresses').get(f.worker.addressId)!,
          kind: 'request',
          content: 'review the change',
          contentEnc: encrypt('review the change', f.keyring),
          clientMessageId: randomUUID(),
          expiresAt: '2099-01-01T00:00:00Z',
          now,
        }),
        status: 'accepted',
        attempts: 1,
        acceptedAt: now,
        claimId,
        leaseOwner: `session:${f.worker.id}`,
        targetBindingGeneration: 1,
      });
      return null;
    },
  });
  return { id, claimId, conversationId };
}

/** The worker asks a question in the work's conversation with agent_send: never a reply to the work. */
async function question(f: Fixture, conversationId: string) {
  const id = randomUUID(),
    now = new Date().toISOString();
  await mutateOwnerState(f.owner, {
    kind: 'test.question',
    payload: { id },
    prepare: (ctx) => {
      const conversation = ctx.draft.table('agentBusConversations').get(conversationId)!;
      stageQueuedMessage(ctx, {
        ...newQueuedMessage({
          id,
          conversationId,
          sequence: conversation.nextSequence,
          sender: ctx.draft.table('agentBusAddresses').get(f.worker.addressId)!,
          senderSessionId: f.worker.id,
          target: ctx.draft.table('agentBusAddresses').get(f.requester.addressId)!,
          kind: 'message',
          content: 'Which branch?',
          contentEnc: encrypt('Which branch?', f.keyring),
          clientMessageId: randomUUID(),
          expiresAt: '2099-01-01T00:00:00Z',
          now,
        }),
        deliveryClass: 'coordination',
      });
      stageUpdate(ctx, 'agentBusConversations', conversationId, {
        nextSequence: conversation.nextSequence + 1,
      });
      return null;
    },
  });
  return id;
}

async function reply(f: Fixture, work: { id: string; claimId: string }, result: boolean) {
  const out = await replyOwnedMessage(f.db, f.owner, f.keyring, f.session(1), work.id, {
    content: result ? 'Review done: no findings.' : 'Half of the files reviewed.',
    clientMessageId: randomUUID(),
    claimId: work.claimId,
    ...(result
      ? {
          taskResult: {
            status: 'succeeded' as const,
            summary: 'Review done',
          },
        }
      : { queue: { delivery_class: 'progress' as const } }),
  });
  return String((out.message as { id: string }).id);
}

const row = (f: Fixture, id: string) => f.state.snapshot().messages.get(id)!;
/** Every delivery still waiting to wake the requester. */
const waiting = (f: Fixture) =>
  f.state
    .snapshot()
    .messages.by('targetAddressId', f.requester.addressId)
    .filter((m) => ['queued', 'batched'].includes(m.status))
    .map((m) => m.id);
function resultNotices(f: Fixture, work: string) {
  const body = (id: string) =>
    String(
      f.fake.inserts.map((i) => i.values as Record<string, unknown>).find((v) => v.id === id)!.contentEnc,
    );
  return f.state
    .snapshot()
    .messages.by('targetAddressId', f.requester.addressId)
    .filter((m) => m.kind === 'presence_notice')
    .map((m) => ({
      id: m.id,
      status: m.status,
      key: m.coalesceKey,
      text: decrypt(body(m.id), f.keyring),
    }))
    .filter((m) => m.text.includes(`Work ${work} has a durable result`));
}

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s agent_processed', (engine) => {
  it('reproduces the redundant wakes, then settles exactly the read result and its notice', async () => {
    const f = fixture(engine);
    const work = await request(f);
    await f.service.tick();
    const progress = await reply(f, work, false);
    const ask = await question(f, work.conversationId);
    const result = await reply(f, work, true);
    // Reading is lossless: everything stays queued.
    const read = await waitOwnedMessages(
      f.db,
      f.owner,
      f.keyring,
      f.requester.id,
      f.token,
      work.conversationId,
    );
    expect((read.messages as Array<{ id: string }>).map((m) => m.id)).toEqual([progress, ask, result]);
    at(1);
    await f.service.tick();
    const [notice] = resultNotices(f, work.id);
    expect(notice).toMatchObject({
      status: 'queued',
      key: workResultNoticeKey(work.id),
    });
    // The legacy behaviour: four separate wakes, three of them for what was already read.
    expect(waiting(f).sort()).toEqual([progress, ask, result, notice!.id].sort());

    const out = await processedOwnedWork(f.db, f.owner, f.requester.id, f.token, work.id);
    expect(out).toMatchObject({
      message_id: work.id,
      task_result_status: 'succeeded',
      in_flight_message_ids: [],
    });
    expect((out.settled_message_ids as string[]).sort()).toEqual([progress, result, notice!.id].sort());
    for (const id of [progress, result, notice!.id])
      expect(row(f, id)).toMatchObject({
        status: 'completed',
        lastErrorCode: RECIPIENT_PROCESSED,
      });
    // The question the worker sent with agent_send is not part of the result.
    expect(waiting(f)).toEqual([ask]);
    expect(row(f, ask).status).toBe('queued');
    // The acknowledgement is audited.
    expect(
      f.fake.inserts.some((i) => (i.values as { type?: string }).type === 'agent_messaging.processed'),
    ).toBe(true);

    for (const seconds of [2, 602, 1210]) {
      at(seconds);
      await f.service.tick();
    }
    expect(resultNotices(f, work.id)).toHaveLength(1);
    // Idempotent: a repeat settles nothing.
    expect(await processedOwnedWork(f.db, f.owner, f.requester.id, f.token, work.id)).toMatchObject({
      settled_message_ids: [],
    });
  });

  it('refuses before a result, and for anyone but the requester, without changing anything', async () => {
    const f = fixture(engine);
    const work = await request(f);
    const progress = await reply(f, work, false);
    await expect(processedOwnedWork(f.db, f.owner, f.requester.id, f.token, work.id)).rejects.toMatchObject({
      code: 'agent_messaging_work_result_pending',
    });
    expect(row(f, progress).status).toBe('queued');
    await reply(f, work, true);
    await expect(processedOwnedWork(f.db, f.owner, f.worker.id, f.token, work.id)).rejects.toMatchObject({
      code: 'agent_messaging_message_not_found',
    });
    await expect(processedOwnedWork(f.db, f.owner, f.agents[2]!.id, f.token, work.id)).rejects.toMatchObject({
      code: 'agent_messaging_message_not_found',
    });
    expect(row(f, progress).status).toBe('queued');
  });

  it.each(['dependency edge', 'explicit wait'])(
    'an acknowledgement before the next scan stages no result notice (%s)',
    async (path) => {
      const f = fixture(engine);
      const work = await request(f);
      if (path === 'explicit wait')
        await f.service.report(f.requester.id, f.token, {
          state: 'waiting_agent',
          message_id: work.id,
        });
      else await f.service.tick();
      const result = await reply(f, work, true);
      await processedOwnedWork(f.db, f.owner, f.requester.id, f.token, work.id);
      for (const seconds of [1, 602, 1210]) {
        at(seconds);
        await f.service.tick();
      }
      expect(resultNotices(f, work.id)).toEqual([]);
      expect(row(f, result).status).toBe('completed');
      // Only the requester's own ten-minute status reminder may remain: it is not about this result.
      expect(waiting(f).map((id) => row(f, id).coalesceKey)).toEqual(
        path === 'explicit wait' ? [] : ['supervisor-reminder'],
      );
    },
  );

  it('leaves a delivery a receiver already holds, and other work, alone', async () => {
    const f = fixture(engine);
    const work = await request(f),
      other = await request(f);
    const held = await reply(f, work, false);
    const result = await reply(f, work, true);
    const otherResult = await reply(f, other, true);
    await mutateOwnerState(f.owner, {
      kind: 'test.lease',
      payload: { held },
      prepare: (ctx) => {
        stageUpdate(ctx, 'agentBusMessages', held, {
          status: 'leased',
          attempts: 1,
          claimId: randomUUID(),
          leaseOwner: `session:${f.requester.id}`,
        });
        return null;
      },
    });
    const out = await processedOwnedWork(f.db, f.owner, f.requester.id, f.token, work.id);
    expect(out).toMatchObject({
      settled_message_ids: [result],
      in_flight_message_ids: [held],
    });
    expect(row(f, held).status).toBe('leased');
    expect(row(f, otherResult).status).toBe('queued');
  });

  it('takes an unseen batch apart and requeues the rest of it', async () => {
    const f = fixture(engine);
    const work = await request(f);
    await f.service.tick();
    await reply(f, work, true);
    const ask = await question(f, work.conversationId);
    at(1);
    await f.service.tick();
    const [notice] = resultNotices(f, work.id);
    at(120);
    await prepareOwnedPresentations(f.db, f.owner, f.keyring, [f.requester.addressId], {
      smart: true,
      peer: true,
      relay: false,
    });
    const digest = row(f, notice!.id).digestId;
    expect(digest).toBeTruthy();
    expect(row(f, ask)).toMatchObject({
      status: 'batched',
      digestId: digest,
    });
    const out = await processedOwnedWork(f.db, f.owner, f.requester.id, f.token, work.id);
    expect(out.settled_message_ids).toContain(notice!.id);
    expect(row(f, digest!)).toMatchObject({
      status: 'canceled',
      lastErrorCode: RECIPIENT_PROCESSED,
    });
    expect(row(f, ask)).toMatchObject({ status: 'queued', digestId: null });
    expect(row(f, notice!.id)).toMatchObject({
      status: 'completed',
      digestId: null,
    });
    expect(f.fake.tables.get(agentBusMessages)?.some((m) => m.id === digest)).toBe(true);
  });

  it('settles every reply of one unseen batch, even two in the same digest', async () => {
    const f = fixture(engine);
    const work = await request(f);
    const first = await reply(f, work, false),
      second = await reply(f, work, false);
    at(120);
    await prepareOwnedPresentations(f.db, f.owner, f.keyring, [f.requester.addressId], {
      smart: true,
      peer: false,
      relay: false,
    });
    const digest = row(f, first).digestId;
    expect(digest).toBeTruthy();
    expect(row(f, second).digestId).toBe(digest);
    const result = await reply(f, work, true);
    const out = await processedOwnedWork(f.db, f.owner, f.requester.id, f.token, work.id);
    expect((out.settled_message_ids as string[]).sort()).toEqual([first, second, result].sort());
    expect(out.in_flight_message_ids).toEqual([]);
    expect(row(f, digest!).status).toBe('canceled');
    expect(waiting(f)).toEqual([]);
  });
});
