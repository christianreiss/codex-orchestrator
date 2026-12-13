import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AgentRoomChat } from '../../../../src/services/agent-room-chat/index.js';
import { agentBusMessages, agentRoomEvents } from '../../../../src/db/schema.js';
import { encrypt } from '../../../../src/security/secret-box.js';
import { memoryOwner } from '../../../helpers/memory-owner.js';
import { testKeyring } from '../../../helpers/test-keyring.js';
import type { Env } from '../../../../src/env.js';
import type { AgentMessagingService } from '../../../../src/services/agent-messaging.js';

describe('group history follows immutable room identity', () => {
  for (const engine of ['codex', 'claude', 'grok', 'kimi']) {
    for (const [kind, publicationAt] of [
      ['old bound event', '2026-10-24T12:00:00.000Z'],
      ['unbound old publication', '2026-10-24T12:00:00.000Z'],
      ['unbound future publication', '2099-10-25T12:00:00.000Z'],
      ['unbound same-millisecond publication', '2026-10-25T12:00:00.000Z'],
    ] as const) {
      it(`${engine}: retains new room events and excludes ${kind} after slug reuse`, async () => {
        const keyring = testKeyring(),
          roomId = randomUUID(),
          previousRoomId = randomUUID();
        const publicationId = randomUUID(),
          messageId = randomUUID(),
          eventId = randomUUID();
        const createdAt = '2026-10-25T12:00:00.000Z';
        const privateText = 'private content from the previous group lifetime';
        const events = [
          {
            id: eventId,
            roomId,
            actor: 'agent:new-member',
            createdAt,
            bodyEnc: encrypt(
              JSON.stringify({ content: 'current group content', kind: 'publication' }),
              keyring,
            ),
          },
        ];
        if (kind === 'old bound event')
          events.push({
            id: publicationId,
            roomId: previousRoomId,
            actor: 'agent:old-member',
            createdAt: publicationAt,
            bodyEnc: encrypt(JSON.stringify({ content: privateText, kind: 'publication' }), keyring),
          });
        const memory = memoryOwner({
          versions: [{ name: 'agent_messaging_enabled', version: '1', updatedAt: createdAt }],
          agentBusGroups: [{ id: roomId, slug: 'reused', title: 'New group', description: '', createdByAddressId: 'server', createdAt, updatedAt: createdAt }],
          agentBusPublications: [
            {
              id: publicationId,
              topic: 'group:reused',
              createdAt: publicationAt,
              senderAddressId: randomUUID(),
              receipts: { deliveries: [{ message_id: messageId }] },
            },
          ],
        });
        // Event and message bodies live in the database only; the history reader pages them there.
        memory.fake.tables.set(agentRoomEvents, events);
        memory.fake.tables.set(agentBusMessages, [
          { id: messageId, contentEnc: encrypt(`PUBLICATION/1 old\n\n${privateText}`, keyring) },
        ]);
        const chat = new AgentRoomChat(
          memory.db,
          { DATA_ROOT: '/tmp' } as Env,
          keyring,
          {} as AgentMessagingService,
        );
        const result = await chat.read({ adminId: 1 }, { room_id: roomId });
        expect(result.events.map((event) => event.content)).toEqual(['current group content']);
        expect(result.events.map((event) => event.id)).toEqual([eventId]);
        memory.close();
      });
    }
  }
});
