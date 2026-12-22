import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openConversationFields } from '../../../../src/services/agent-messaging/open-conversation.js';
import { memoryOwner, type MemoryOwner } from '../../../helpers/memory-owner.js';

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const [ruth, hannelore, other] = [randomUUID(), randomUUID(), randomUUID()];
const owners: MemoryOwner[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
});

type Row = { a?: string; b?: string; kind?: string; status?: string; active?: number; created?: number; conference?: boolean };
/** The conversation just opened by Ruth's send, plus the given earlier ones. */
function setup(rows: Row[]) {
  const sent = { conversationId: randomUUID(), senderAddressId: ruth, targetAddressId: hannelore };
  const all = [{ id: sent.conversationId, active: 0, created: 0 } as Row & { id: string }, ...rows.map((row) => ({ id: randomUUID(), ...row }))];
  const owner = memoryOwner({
    agentBusConversations: all.map((row) => ({
      id: row.id,
      addressAId: row.a ?? ruth,
      addressBId: row.b ?? hannelore,
      createdByAddressId: row.a ?? ruth,
      nextSequence: 2,
      status: row.status ?? 'open',
      lastActivityAt: ago(row.active ?? 60),
      createdAt: ago(row.created ?? 600),
      updatedAt: ago(row.active ?? 60),
    })),
    // Finished openings: the database has them, the owner's memory does not.
    agentBusMessages: all.map((row, index) => ({
      id: randomUUID(),
      conversationId: row.id,
      sequence: 1,
      dispatchOrder: index + 1,
      kind: row.kind ?? 'message',
      status: 'completed',
      senderAddressId: row.a ?? ruth,
      targetAddressId: row.b ?? hannelore,
      clientMessageId: randomUUID(),
    })),
    agentBusConferenceMembers: all
      .filter((row) => row.conference)
      .map((row) => ({ id: randomUUID(), conferenceId: randomUUID(), addressId: hannelore, conversationId: row.id })),
  });
  owners.push(owner);
  return { owner, ids: all.slice(1).map((row) => row.id), read: () => openConversationFields(owner.db, owner.state.snapshot(), sent) };
}

describe('open conversation on a send receipt', () => {
  it('names the most recently active open conversation of the pair, whoever opened it', async () => {
    const h = setup([{ active: 900 }, { a: hannelore, b: ruth, active: 120 }]);
    const fields = await h.read();
    expect(fields.open_conversation?.conversation_id).toBe(h.ids[1]);
    expect(fields.conversation_hint).toContain(h.ids[1]);
    expect(fields.conversation_hint).toContain('Do not resend');
  });

  it.each<[string, Row]>([
    ['a canceled conversation', { status: 'canceled' }],
    ['one idle for more than a day', { active: 25 * 3600, created: 26 * 3600 }],
    ['one opened after this send (a retried receipt)', { active: -30, created: -30 }],
    ['one with another agent', { b: other }],
    ['a conference thread', { conference: true }],
    ['a publication', { kind: 'publication' }],
    ['a presence notice', { kind: 'presence_notice' }],
  ])('ignores %s', async (_name, row) => {
    expect(await setup([row]).read()).toEqual({});
  });

  it('reads nothing from the database when no other conversation is open', async () => {
    const h = setup([]);
    const select = vi.spyOn(h.owner.fake, 'select');
    expect(await h.read()).toEqual({});
    expect(select).not.toHaveBeenCalled();
  });
});
