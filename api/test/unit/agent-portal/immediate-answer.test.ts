import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupOwnedPortalFixtures, fixture, token } from '../../helpers/owned-portal-fixture.js';

afterEach(cleanupOwnedPortalFixtures);

/**
 * A busy receiver claims with `immediate_only`. From the Portal it may take the
 * answer to its own `agent_portal_ask` question, never an instruction
 * (FB-C918-INTURN).
 */
const timed = { delivery_timing_v1: true };
const busyClaim = (f: ReturnType<typeof fixture>, claimId = randomUUID()) =>
  f.portal.claim(f.id, token, claimId, 1, f.generation, true);

/** An instruction queued first, then a text question and the operator's answer to it. */
async function instructionThenAnswer(f: ReturnType<typeof fixture>) {
  const instruction = String((await f.send('refactor the parser')).message_id);
  const promptId = f.seedPrompt('text');
  const answer = await f.send('82 cm');
  expect(answer).toMatchObject({ kind: 'answer', prompt_id: promptId });
  f.aliasBodies();
  return { instruction, answer: String(answer.message_id), promptId };
}

describe('owned portal: immediate claim of a question answer', () => {
  it('offers the answer ahead of an older instruction and leaves the instruction untouched', async () => {
    const f = fixture({ receiver: timed, receiverAttached: true });
    const { instruction, answer, promptId } = await instructionThenAnswer(f);
    const before = f.message(instruction);

    const claimId = randomUUID();
    const offer = await busyClaim(f, claimId);

    expect(offer).toMatchObject({ message_id: answer, kind: 'answer', prompt_id: promptId, content: '82 cm', lease_owner: claimId, attempts: 1 });
    expect(f.message(answer)).toMatchObject({ status: 'leased', leaseOwner: claimId });
    expect(f.message(instruction)).toEqual(before);
    // The ordinary claim at the turn boundary still takes the instruction next.
    await f.portal.ack(f.id, token, { messageId: answer, leaseOwner: claimId, outcome: 'accepted', upstreamId: answer }, 1);
    expect(await f.claim()).toMatchObject({ message_id: instruction, kind: 'message' });
  });

  it('offers no instruction and changes nothing when no answer is queued', async () => {
    const f = fixture({ receiver: timed, receiverAttached: true });
    const instruction = String((await f.send('refactor the parser')).message_id);
    f.aliasBodies();
    const before = f.message(instruction);

    expect(await busyClaim(f)).toBeNull();
    expect(f.message(instruction)).toEqual(before);
  });

  it('offers nothing while an instruction is on offer to this session', async () => {
    const f = fixture({ receiver: timed, receiverAttached: true });
    const { instruction, answer } = await instructionThenAnswer(f);
    // The instruction was offered by an ordinary claim; its acceptance is still out.
    expect(await f.claim()).toMatchObject({ message_id: instruction });

    expect(await busyClaim(f)).toBeNull();
    expect(f.message(answer)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('keeps at-least-once delivery: a lost offer of the answer is offered again after the grace', async () => {
    const f = fixture({ receiver: timed, receiverAttached: true });
    const { answer } = await instructionThenAnswer(f);
    const lost = randomUUID(), next = randomUUID();
    await busyClaim(f, lost);
    expect(await busyClaim(f, next)).toBeNull();

    f.upsert('agentMessages', { ...f.message(answer)!, updatedAt: new Date(Date.now() - 31_000).toISOString() });
    f.aliasBodies();
    expect(await busyClaim(f, next)).toMatchObject({ message_id: answer, attempts: 2, lease_owner: next });
    await expect(
      f.portal.ack(f.id, token, { messageId: answer, leaseOwner: lost, outcome: 'accepted', upstreamId: answer }, 1),
    ).rejects.toMatchObject({ code: 'agent_message_lease_lost' });
  });

  it('refuses a receiver that did not negotiate delivery timing', async () => {
    const f = fixture({ receiverAttached: true });
    const { answer } = await instructionThenAnswer(f);

    await expect(busyClaim(f)).rejects.toMatchObject({ code: 'delivery_timing_unsupported' });
    expect(f.message(answer)).toMatchObject({ status: 'queued', attempts: 0 });
  });
});
