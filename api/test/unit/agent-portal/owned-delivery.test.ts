import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import {
  AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS,
  AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS,
} from '../../../src/services/agent-portal.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { cleanupOwnedPortalFixtures, fixture, operator, token } from '../../helpers/owned-portal-fixture.js';

afterEach(cleanupOwnedPortalFixtures);

type Fixture = ReturnType<typeof fixture>;
const bridge = { bridge: { token, hostId: 1 } };
const event = (f: Fixture, type: string, payload: Record<string, unknown>) =>
  f.portal.addEvent(f.id, { clientEventId: randomUUID(), type: type as never, source: 'engine', payload }, bridge);
/** Claim and accept the oldest message; the receiver acks with `upstream_id = message_id`. */
async function deliver(f: Fixture) {
  f.aliasBodies();
  const claimId = randomUUID();
  const offer = await f.portal.claim(f.id, token, claimId, 1, f.generation);
  if (!offer) throw new Error('nothing offered');
  await f.portal.ack(f.id, token, { messageId: offer.message_id, leaseOwner: claimId, outcome: 'accepted', upstreamId: offer.message_id }, 1);
  return offer.message_id;
}
const snapshotOf = async (f: Fixture) => (await f.portal.list()).sessions.find((s) => s.id === f.id)!;
const deliveryOf = (f: Fixture, messageId: string) => f.portal.deliveries(f.id).find((d) => d.message_id === messageId)?.delivery;
const notices = (f: Fixture) =>
  f.events().filter((e) => e.type === 'message_canceled').map((e) => e.payload as Record<string, unknown>);

describe('owned portal: per-message delivery state (S6)', () => {
  it('returns delivery on enqueue and stamps read, processing and reply once each', async () => {
    const f = fixture();
    const sent = await f.send('do it');
    expect(sent.delivery).toMatchObject({ state: 'waiting', reason: 'receiver_not_ready', waiting_for_receiver: true, attempts: 0, max_attempts: 12 });
    f.attachReceiver();
    const messageId = await deliver(f);
    expect(messageId).toBe(sent.message_id);
    expect(deliveryOf(f, messageId)).toMatchObject({ state: 'delivered', accepted_at: expect.any(String) });
    await event(f, 'message_read', { message_id: messageId });
    await event(f, 'message_read', { message_id: messageId });
    const read = f.message(messageId)!;
    expect(deliveryOf(f, messageId)).toMatchObject({ state: 'read', read_at: read.readAt });
    await event(f, 'message_processing', { message_id: messageId });
    expect(deliveryOf(f, messageId)).toMatchObject({ state: 'working', read_at: read.readAt, processing_at: expect.any(String) });
    await event(f, 'assistant_message', { text: 'done', message_id: messageId, summary: 'Done' });
    const replied = f.message(messageId)!;
    expect(replied.repliedAt).toEqual(expect.any(String));
    await event(f, 'assistant_message', { text: 'again', message_id: messageId });
    expect(f.message(messageId)!.repliedAt).toBe(replied.repliedAt);
    expect(deliveryOf(f, messageId)).toMatchObject({ state: 'replied', replied_at: replied.repliedAt });
    // The snapshot names the newest operator message with the same delivery.
    expect((await snapshotOf(f)).last_operator_message).toEqual({
      message_id: messageId,
      client_message_id: sent.client_message_id,
      created_at: sent.created_at,
      delivery: expect.objectContaining({ state: 'replied' }),
    });
  });

  it('stamps the reply on the active turn when the reply names no message', async () => {
    const f = fixture({ receiverAttached: true });
    await f.send();
    const messageId = await deliver(f);
    await event(f, 'waiting_input', { question: 'Which one?', prompt_id: randomUUID() });
    expect(deliveryOf(f, messageId)?.state).toBe('replied');
  });

  it('reports the active turn start and a busy wait for the next message', async () => {
    const f = fixture({ receiverAttached: true });
    await f.send('first');
    const first = await deliver(f);
    expect((await snapshotOf(f)).active_turn_started_at).toBe(f.message(first)!.acceptedAt);
    const next = await f.send('second');
    expect(next.delivery).toMatchObject({ state: 'waiting', reason: 'busy', waiting_for_receiver: false });
  });

  it('shows delivering while leased and retrying with the backoff deadline', async () => {
    const f = fixture({ receiverAttached: true });
    const sent = await f.send();
    f.aliasBodies();
    const claimId = randomUUID();
    await f.portal.claim(f.id, token, claimId, 1, f.generation);
    expect(deliveryOf(f, String(sent.message_id))).toMatchObject({ state: 'delivering', attempts: 1 });
    await f.portal.ack(f.id, token, { messageId: String(sent.message_id), leaseOwner: claimId, outcome: 'retry', error: 'busy' }, 1);
    const row = f.message(String(sent.message_id))!;
    expect(deliveryOf(f, String(sent.message_id))).toMatchObject({ state: 'retrying', retry_at: row.nextAttemptAt, attempts: 1 });
  });

  it('records refused and attempts_exhausted acks with matching notices', async () => {
    const f = fixture({ receiverAttached: true });
    const refused = await f.send('refused');
    f.aliasBodies();
    let claimId = randomUUID();
    await f.portal.claim(f.id, token, claimId, 1, f.generation);
    await f.portal.ack(f.id, token, { messageId: String(refused.message_id), leaseOwner: claimId, outcome: 'failed', error: 'no' }, 1);
    expect(f.message(String(refused.message_id))).toMatchObject({ status: 'dead', terminalReason: 'refused' });
    expect(deliveryOf(f, String(refused.message_id))).toMatchObject({ state: 'failed', reason: 'refused' });
    const exhausted = await f.send('exhausted');
    f.upsert('agentMessages', { ...f.message(String(exhausted.message_id))!, attempts: AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS - 1 });
    f.aliasBodies();
    claimId = randomUUID();
    await f.portal.claim(f.id, token, claimId, 1, f.generation);
    await f.portal.ack(f.id, token, { messageId: String(exhausted.message_id), leaseOwner: claimId, outcome: 'retry', error: 'busy' }, 1);
    expect(f.message(String(exhausted.message_id))).toMatchObject({ status: 'dead', terminalReason: 'attempts_exhausted' });
    expect(notices(f)).toEqual([
      expect.objectContaining({ message_id: refused.message_id, reason: 'refused', summary: 'The agent refused this message.' }),
      expect.objectContaining({ message_id: exhausted.message_id, reason: 'attempts_exhausted', summary: 'Delivery failed after 12 attempts.' }),
    ]);
  });

  it('ends an accepted instruction that never reached the model as not delivered and frees the session', async () => {
    const f = fixture({ receiverAttached: true });
    await f.send('first');
    f.aliasBodies();
    const claimId = randomUUID();
    const offer = (await f.portal.claim(f.id, token, claimId, 1, f.generation))!;
    const ack = (outcome: 'accepted' | 'undelivered', leaseOwner = claimId) =>
      f.portal.ack(f.id, token, { messageId: offer.message_id, leaseOwner, outcome, upstreamId: offer.message_id, error: 'native queue closed' }, 1);
    await ack('accepted');
    expect((await f.send('second')).delivery).toMatchObject({ state: 'waiting', reason: 'busy' });
    await expect(ack('undelivered', randomUUID())).rejects.toMatchObject({ code: 'agent_message_lease_lost' });
    await ack('undelivered');
    await ack('undelivered');
    expect(f.message(offer.message_id)).toMatchObject({ status: 'dead', terminalReason: 'not_delivered', attempts: 1 });
    expect(deliveryOf(f, offer.message_id)).toMatchObject({ state: 'failed', reason: 'not_delivered' });
    expect(notices(f)).toEqual([expect.objectContaining({ message_id: offer.message_id, reason: 'not_delivered' })]);
    // The next instruction goes out; the first is not repeated.
    f.aliasBodies();
    expect((await f.claim())?.message_id).not.toBe(offer.message_id);
  });

  it('offers an instruction again when the answer to its claim was lost', async () => {
    const f = fixture({ receiverAttached: true });
    const sent = await f.send();
    const messageId = String(sent.message_id);
    f.aliasBodies();
    const lostClaim = randomUUID(), next = randomUUID();
    await f.portal.claim(f.id, token, lostClaim, 1, f.generation);
    expect(await f.portal.claim(f.id, token, next, 1, f.generation)).toBeNull();
    f.upsert('agentMessages', { ...f.message(messageId)!, updatedAt: new Date(Date.now() - 31_000).toISOString() });
    f.aliasBodies();
    expect(await f.portal.claim(f.id, token, next, 1, f.generation)).toMatchObject({ message_id: messageId, attempts: 2, lease_owner: next });
    const accept = (leaseOwner: string) =>
      f.portal.ack(f.id, token, { messageId, leaseOwner, outcome: 'accepted', upstreamId: messageId }, 1);
    await expect(accept(lostClaim)).rejects.toMatchObject({ code: 'agent_message_lease_lost' });
    await accept(next);
    expect(f.message(messageId)).toMatchObject({ status: 'accepted', attempts: 2 });
  });

  it('returns an offer to the queue when the acceptance never arrived', async () => {
    const f = fixture({ receiverAttached: true });
    const sent = await f.send();
    f.aliasBodies();
    const claimId = randomUUID();
    await f.portal.claim(f.id, token, claimId, 1, f.generation);
    await f.portal.ack(f.id, token, { messageId: String(sent.message_id), leaseOwner: claimId, outcome: 'undelivered' }, 1);
    expect(f.message(String(sent.message_id))).toMatchObject({ status: 'queued', leaseOwner: null });
    expect(notices(f)).toEqual([]);
  });

  it('names the claim-time cancel reason in order: operator inactive, attempts, expiry', async () => {
    const f = fixture({ receiverAttached: true });
    const old = new Date(Date.now() - (AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS + 60) * 1000).toISOString();
    const orphan = f.seedQueued(old, 'orphan');
    f.upsert('agentMessages', { ...f.message(orphan)!, adminUserId: null });
    const tired = f.seedQueued(old, 'tired');
    f.upsert('agentMessages', { ...f.message(tired)!, attempts: AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS });
    const stale = f.seedQueued(old, 'stale');
    f.aliasBodies();
    expect(await f.claim()).toBeNull();
    expect([orphan, tired, stale].map((m) => f.message(m)!.terminalReason)).toEqual(['operator_inactive', 'attempts_exhausted', 'expired']);
    expect(deliveryOf(f, stale)).toMatchObject({ state: 'expired', reason: null });
    expect(deliveryOf(f, orphan)).toMatchObject({ state: 'failed', reason: 'operator_inactive' });
    expect(notices(f).map((n) => n.summary)).toEqual([
      'Not delivered: the operator session is no longer active.',
      'Delivery failed after 12 attempts.',
      'Not delivered within 24 h; it expired.',
    ]);
  });

  it('marks a lazily expired message on the next send as expired', async () => {
    const f = fixture();
    const stale = f.seedQueued(new Date(Date.now() - (AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS + 60) * 1000).toISOString());
    await f.send('fresh');
    expect(f.message(stale)).toMatchObject({ status: 'canceled', terminalReason: 'expired' });
    expect(notices(f)).toEqual([expect.objectContaining({ message_id: stale, reason: 'expired' })]);
  });

  it('marks an operator cancel as withdrawn, keeping its event text', async () => {
    const f = fixture();
    const sent = await f.send();
    await f.portal.cancelMessage(operator, { sessionId: f.id, messageId: String(sent.message_id) });
    expect(deliveryOf(f, String(sent.message_id))).toMatchObject({ state: 'withdrawn' });
    expect(notices(f)).toEqual([
      expect.objectContaining({ canceled_by: 'operator', reason: 'withdrawn', summary: 'Canceled by Operator before delivery.' }),
    ]);
  });

  it('marks messages pending at session end as session_ended', async () => {
    const f = fixture();
    const sent = await f.send();
    await f.portal.forceClose(operator, { sessionId: f.id, clientMessageId: randomUUID(), note: 'bye' });
    expect(f.message(String(sent.message_id))).toMatchObject({ status: 'canceled', terminalReason: 'session_ended' });
    expect(deliveryOf(f, String(sent.message_id))).toMatchObject({ state: 'failed', reason: 'session_ended' });
    expect(notices(f)).toEqual([
      expect.objectContaining({ reason: 'session_ended', summary: 'The session ended before this was delivered.' }),
    ]);
  });

  it('lists recent terminal and all open deliveries, newest first, and decorates user_message events', async () => {
    const f = fixture();
    const a = await f.send('a'),
      b = await f.send('b');
    await f.portal.cancelMessage(operator, { sessionId: f.id, messageId: String(a.message_id) });
    expect(f.portal.deliveries(f.id).map((d) => d.message_id)).toEqual([b.message_id, a.message_id]);
    // Ten minutes later only the open message is left.
    expect(f.portal.deliveries(f.id, Date.now() + 11 * 60_000).map((d) => d.message_id)).toEqual([b.message_id]);
    const decorated = f.portal.decorateEvents(f.id, [
      { type: 'user_message', payload: { message_id: b.message_id, text: 'b' } },
      { type: 'assistant_message', payload: { message_id: b.message_id } },
    ]);
    expect(decorated[0]!.payload).toMatchObject({ client_message_id: b.client_message_id, delivery: { state: 'waiting' } });
    expect(decorated[1]!.payload).not.toHaveProperty('delivery');
  });

  it('answers 409 agent_offline when no owning instance remains', async () => {
    const f = fixture();
    f.sessionAttachment.detach();
    await expect(f.send()).rejects.toMatchObject({ status: 409, code: 'agent_offline' });
  });

  it('publishes a session hint after delivery changes, but not for an empty claim', async () => {
    const f = fixture({ receiverAttached: true });
    const published = vi.spyOn(wsPublisher, 'publish');
    try {
      expect(await f.claim()).toBeNull();
      expect(published).not.toHaveBeenCalled();
      await f.send();
      await deliver(f);
      const hinted = published.mock.calls.filter(([type]) => type === 'agent_portal.sessions.changed');
      expect(hinted.length).toBeGreaterThanOrEqual(3); // enqueue, claim, ack
      expect(hinted.every(([, payload]) => (payload as { session_id: string }).session_id === f.id)).toBe(true);
    } finally {
      published.mockRestore();
    }
  });

  it('publishes no session change for progress or terminal output, but for receipts, replies, attention and naming', async () => {
    const f = fixture({ receiverAttached: true });
    await f.send();
    const messageId = await deliver(f);
    const published = vi.spyOn(wsPublisher, 'publish');
    const hinted = () => published.mock.calls.filter(([type]) => type === 'agent_portal.sessions.changed').length;
    try {
      await event(f, 'progress', { summary: 'step 1' });
      await event(f, 'terminal_block', { text: 'npm test' });
      expect(hinted()).toBe(0);
      // The transcript still advanced, so the companion hint comes from the event cursor.
      expect(f.events().map((e) => e.type)).toEqual(expect.arrayContaining(['progress', 'terminal_block']));
      for (const [type, payload] of [
        ['message_read', { message_id: messageId }],
        ['message_processing', { message_id: messageId }],
        ['assistant_message', { text: 'done', message_id: messageId }],
        ['attention', { summary: 'Look' }],
        ['session_named', { name: 'Task' }],
      ] as const) {
        const before = hinted();
        await event(f, type, payload);
        expect(hinted(), type).toBe(before + 1);
      }
    } finally {
      published.mockRestore();
    }
  });
});

describe('owned portal: agent snapshot (S5)', () => {
  it('derives liveness live, offline and ended', async () => {
    const f = fixture();
    expect((await snapshotOf(f)).liveness).toBe('live');
    f.sessionAttachment.detach();
    expect((await snapshotOf(f)).liveness).toBe('offline');
    const g = fixture();
    await g.portal.forceClose(operator, { sessionId: g.id, clientMessageId: randomUUID(), note: 'bye' });
    expect((await snapshotOf(g)).liveness).toBe('ended');
  });

  it('starts without a turn, an operator message or a need', async () => {
    const f = fixture();
    expect(await snapshotOf(f)).toMatchObject({ active_turn_started_at: null, last_operator_message: null, needs_operator: null });
  });

  it('asks a question for a pending prompt of any answer mode, ahead of notices', async () => {
    const f = fixture();
    seedNotice(f, 'blocker', 'Blocked on credentials');
    const promptId = randomUUID();
    await event(f, 'waiting_input', {
      prompt_id: promptId,
      question: '  Deploy\n now?  ' + 'x'.repeat(300),
      answer_mode: 'both',
      choices: [{ label: 'Yes', value: 'y' }, { label: 'No', value: 'n' }],
    });
    const needs = (await snapshotOf(f)).needs_operator as Record<string, unknown>;
    expect(needs).toMatchObject({ kind: 'question', prompt_id: promptId, prompt_version: 1, answer_mode: 'both', choices: ['Yes', 'No'] });
    expect([...String(needs.summary)].length).toBe(200);
    expect(String(needs.summary).startsWith('Deploy now? x')).toBe(true);
  });

  it.each([
    ['blocker', 'blocker'],
    ['critical', 'blocker'],
  ])('maps an unresolved %s notice to %s', async (severity, kind) => {
    const f = fixture();
    seedNotice(f, severity, 'Needs a look');
    expect((await snapshotOf(f)).needs_operator).toEqual({ kind, since: expect.any(String), summary: 'Needs a look', severity });
  });

  it('asks nothing for an important notice: supervision housekeeping stays in the snapshot only', async () => {
    const f = fixture();
    seedNotice(f, 'important', 'Task supervision needs attention: handoff unanswered');
    const snap = await snapshotOf(f);
    expect(snap.needs_operator).toBeNull();
    expect(snap.notices).toHaveLength(1);
  });

  it('still reports plain attention beside an important notice', async () => {
    const f = fixture();
    seedNotice(f, 'important', 'minor');
    await event(f, 'attention', { summary: 'Look here' });
    expect((await snapshotOf(f)).needs_operator).toEqual({ kind: 'attention', since: expect.any(String), summary: 'Look here' });
  });

  it('prefers a blocking notice over an older important one', async () => {
    const f = fixture();
    seedNotice(f, 'important', 'minor');
    seedNotice(f, 'critical', 'major');
    expect((await snapshotOf(f)).needs_operator).toMatchObject({ kind: 'blocker', summary: 'major' });
  });

  it('reports plain attention; attention with a severity is inlined as a message and needs nothing', async () => {
    const f = fixture();
    await event(f, 'attention', { summary: 'Look here' });
    expect((await snapshotOf(f)).needs_operator).toEqual({ kind: 'attention', since: expect.any(String), summary: 'Look here' });
    const g = fixture();
    await event(g, 'attention', { summary: 'Loud', severity: 'important' });
    expect((await snapshotOf(g)).needs_operator).toBeNull();
  });
});

function seedNotice(f: Fixture, severity: string, summary: string) {
  const id = randomUUID(),
    createdAt = new Date().toISOString(),
    payloadEnc = encrypt(JSON.stringify({ summary }), f.keyring);
  const rows = (f.db.tables.get(schema.agentChatNotices) ?? []) as Array<Record<string, unknown>>;
  rows.push({ id, sessionId: f.id, severity, payloadEnc, createdAt, resolvedAt: null });
  f.db.tables.set(schema.agentChatNotices, rows);
  f.upsert('agentChatNotices', { id, sessionId: f.id, severity, createdAt, resolvedAt: null });
}
