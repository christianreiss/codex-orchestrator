import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_PORTAL_MAX_WAITING_MESSAGES,
  AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS,
} from '../../../src/services/agent-portal.js';
import { cleanupOwnedPortalFixtures, fixture, operator } from '../../helpers/owned-portal-fixture.js';

afterEach(cleanupOwnedPortalFixtures);

describe('owned portal: messages wait for a connected receiver', () => {
  it('accepts a message while the receiver is connected but not ready and reports the wait', async () => {
    const f = fixture();
    const result = await f.send();
    expect(result).toMatchObject({ status: 'queued', kind: 'message', waiting_for_receiver: true });
    expect(f.message(String(result.message_id))).toMatchObject({ status: 'queued', attempts: 0 });
    expect(f.events().map((e) => e.type)).toEqual(['user_message']);
  });

  it('reports no wait when the receiver is ready, and delivers the held message once it is', async () => {
    const f = fixture();
    const held = await f.send('held');
    f.attachReceiver();
    expect(await f.send('direct')).toMatchObject({ waiting_for_receiver: false });
    f.aliasBodies();
    expect(await f.claim()).toMatchObject({ message_id: held.message_id, content: 'held', attempts: 1 });
  });

  it('refuses with agent_offline when the native session presence is gone', async () => {
    const f = fixture();
    f.sessionAttachment.detach();
    await expect(f.send()).rejects.toMatchObject({ code: 'agent_offline', status: 409 });
  });

  it.each([
    ['a failed receiver', { failure: 'adapter_disconnected' }],
    ['a portal-closed receiver', { portal_closed: true, probes: {} }],
  ])('still refuses %s', async (_label, receiver) => {
    const f = fixture({ receiver });
    await expect(f.send()).rejects.toMatchObject({ code: 'agent_relay_not_ready' });
  });

  it('still refuses a session without receiver state whose relay is not open', async () => {
    const f = fixture({ receiver: null });
    await expect(f.send()).rejects.toMatchObject({ code: 'agent_relay_not_ready' });
  });

  it('keeps the strict readiness check for answers and close requests', async () => {
    const f = fixture();
    await expect(f.send('', 'close', { note: 'bye' })).rejects.toMatchObject({ code: 'agent_relay_not_ready' });
    await expect(f.send('', 'answer', { answer: 'yes', promptId: randomUUID() })).rejects.toMatchObject({
      code: 'agent_relay_not_ready',
    });
  });

  it(`refuses message ${AGENT_PORTAL_MAX_WAITING_MESSAGES + 1} with agent_queue_full while not ready`, async () => {
    const f = fixture();
    for (let i = 0; i < AGENT_PORTAL_MAX_WAITING_MESSAGES; i++) await f.send(`m${i}`);
    await expect(f.send('overflow')).rejects.toMatchObject({
      code: 'agent_queue_full',
      status: 409,
    });
    // Ready receivers keep the previous, uncapped behaviour.
    f.attachReceiver();
    await expect(f.send('ready')).resolves.toMatchObject({ waiting_for_receiver: false });
  });

  it('cancels a queued message older than the TTL at claim time and delivers the next one', async () => {
    const f = fixture({ receiverAttached: true });
    const stale = f.seedQueued(new Date(Date.now() - (AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS + 60) * 1000).toISOString());
    const fresh = f.seedQueued(new Date().toISOString(), 'fresh');
    f.aliasBodies();
    expect(await f.claim()).toMatchObject({ message_id: fresh, content: 'fresh' });
    expect(f.message(stale)).toMatchObject({ status: 'canceled', attempts: 0 });
    expect(f.events()).toContainEqual(
      expect.objectContaining({
        type: 'message_canceled',
        id: `server:message-dead:${stale}`,
        payload: expect.objectContaining({ message_id: stale, delivery_status: 'canceled' }),
      }),
    );
  });

  it('expired rows do not count toward the cap', async () => {
    const f = fixture();
    const old = new Date(Date.now() - (AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS + 60) * 1000).toISOString();
    const stale = Array.from({ length: AGENT_PORTAL_MAX_WAITING_MESSAGES }, () => f.seedQueued(old));
    await expect(f.send('after expiry')).resolves.toMatchObject({ waiting_for_receiver: true });
    for (const id of stale) expect(f.message(id)?.status).toBe('canceled');
  });

  it('lets the operator cancel a queued message, idempotently, with a non-attention event', async () => {
    const f = fixture();
    const sent = await f.send();
    const messageId = String(sent.message_id);
    await expect(f.portal.cancelMessage(operator, { sessionId: f.id, messageId })).resolves.toMatchObject({
      message_id: messageId,
      status: 'canceled',
      already_canceled: false,
    });
    await expect(f.portal.cancelMessage(operator, { sessionId: f.id, messageId })).resolves.toMatchObject({
      status: 'canceled',
      already_canceled: true,
    });
    const canceled = f.events().filter((e) => e.type === 'message_canceled');
    expect(canceled).toEqual([
      {
        type: 'message_canceled',
        id: `portal:message-cancel:${messageId}`,
        payload: expect.objectContaining({ message_id: messageId, delivery_status: 'canceled', canceled_by: 'operator' }),
      },
    ]);
    expect(f.events().some((e) => e.type === 'attention')).toBe(false);
    // A canceled message is never offered.
    f.attachReceiver();
    expect(await f.claim()).toBeNull();
  });

  it('refuses to cancel a leased message and reports its status', async () => {
    const f = fixture({ receiverAttached: true });
    const sent = await f.send();
    f.aliasBodies();
    expect(await f.claim()).toMatchObject({ message_id: sent.message_id });
    await expect(
      f.portal.cancelMessage(operator, { sessionId: f.id, messageId: String(sent.message_id) }),
    ).rejects.toMatchObject({ code: 'agent_message_not_cancelable', status: 409, extra: { status: 'leased', kind: 'message' } });
  });

  it('answers 404 for an unknown message or one from another session', async () => {
    const f = fixture(),
      other = fixture();
    const sent = await other.send();
    await expect(f.portal.cancelMessage(operator, { sessionId: f.id, messageId: randomUUID() })).rejects.toMatchObject({
      code: 'agent_message_not_found',
      status: 404,
    });
    await expect(
      f.portal.cancelMessage(operator, { sessionId: f.id, messageId: String(sent.message_id) }),
    ).rejects.toMatchObject({ status: 404 });
  });

  // A plain message that answers the open question is stored as kind `answer`
  // (feedback c9185295). Queued while the receiver is down, it must follow the
  // message rules: the waiting cap, the 24 h expiry with its notice, and on
  // expiry the question reopens as it does when the answer is withdrawn.
  describe('a message that answered the open question', () => {
    const old = () => new Date(Date.now() - (AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS + 60) * 1000).toISOString();
    const staleAnswer = (f: ReturnType<typeof fixture>) => {
      const promptId = f.seedPrompt('text');
      const messageId = f.seedQueued(old(), '82 cm', { kind: 'answer', promptId });
      f.upsert('agentPrompts', { ...f.prompt(promptId)!, status: 'answered', answerMessageId: messageId, answeredByUserId: 7, answeredAt: old(), version: 2 });
      return { promptId, messageId };
    };
    const notice = (messageId: string) =>
      expect.objectContaining({
        type: 'message_canceled',
        id: `server:message-dead:${messageId}`,
        payload: expect.objectContaining({ message_id: messageId, delivery_status: 'canceled', reason: 'expired' }),
      });

    it('counts toward the waiting cap', async () => {
      const f = fixture();
      const promptId = f.seedPrompt('text');
      await expect(f.send('82 cm')).resolves.toMatchObject({ kind: 'answer', prompt_id: promptId, status: 'queued' });
      for (let i = 1; i < AGENT_PORTAL_MAX_WAITING_MESSAGES; i++) await f.send(`m${i}`);
      await expect(f.send('overflow')).rejects.toMatchObject({ code: 'agent_queue_full', status: 409 });
    });

    it('expires after the TTL when the next message is sent, with a notice, and reopens the question', async () => {
      const f = fixture();
      const { promptId, messageId } = staleAnswer(f);
      const next = await f.send('91 cm');
      expect(f.message(messageId)).toMatchObject({ status: 'canceled', terminalReason: 'expired' });
      expect(f.events()).toContainEqual(notice(messageId));
      // The question is open again, so the new message answers it.
      expect(next).toMatchObject({ kind: 'answer', prompt_id: promptId });
      expect(f.prompt(promptId)).toMatchObject({ status: 'answered', answerMessageId: next.message_id });
    });

    it('expires at claim time with a notice and reopens the question', async () => {
      const f = fixture({ receiverAttached: true });
      const { promptId, messageId } = staleAnswer(f);
      f.aliasBodies();
      expect(await f.claim()).toBeNull();
      expect(f.message(messageId)).toMatchObject({ status: 'canceled', terminalReason: 'expired', attempts: 0 });
      expect(f.events()).toContainEqual(notice(messageId));
      expect(f.prompt(promptId)).toMatchObject({ status: 'open', answerMessageId: null, answeredByUserId: null });
    });
  });
});
