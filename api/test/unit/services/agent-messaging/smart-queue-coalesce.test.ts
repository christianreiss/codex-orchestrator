import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentBusMessages } from '../../../../src/db/schema.js';
import { AgentMessagingService } from '../../../../src/services/agent-messaging.js';
import { coalescedEventStats, type QueuePolicy } from '../../../../src/services/agent-messaging/smart-queue.js';
import { memoryOwner, persisted } from '../../../helpers/memory-owner.js';
import { bridgeSession, busAddress } from '../../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../../helpers/test-keyring.js';

describe('send-time coalescing', () => {
  const now = '2026-10-16T06:11:12.000Z';

  it('inherits the replaced event count and earliest first event', () => {
    expect(coalescedEventStats([], now)).toEqual({ eventCount: 1, eventFirstAt: now, eventLastAt: now });
    expect(
      coalescedEventStats(
        [
          { eventCount: 2, eventFirstAt: '2026-10-16T06:09:00.000Z', createdAt: '2026-10-16T06:10:00.000Z' },
          { eventCount: 1, eventFirstAt: null, createdAt: '2026-10-16T06:10:21.000Z' },
        ],
        now,
      ),
    ).toEqual({ eventCount: 4, eventFirstAt: '2026-10-16T06:09:00.000Z', eventLastAt: now });
  });

  it('replaces a queued repeat only under an explicit progress or notice key', async () => {
    const host = { id: 1, apiKey: 'fixture-1' };
    const [senderId, targetId, sessionId] = [randomUUID(), randomUUID(), randomUUID()];
    const { db, fake, close } = memoryOwner({
      versions: [{ name: 'agent_messaging_enabled', version: '1' }],
      hosts: [{ ...host, fqdn: 'h1.example', status: 'active', secure: 1, engines: 'codex' }],
      agentSessions: [{ ...bridgeSession(sessionId, 'bridge', host, { agentBusAddressId: senderId }) }],
      agentBusAddresses: [
        { ...busAddress(senderId, 1, { currentSessionId: sessionId, bindingGeneration: 1 }) },
        { ...busAddress(targetId, 1) },
      ],
    });
    try {
      const service = new AgentMessagingService(db, loadTestEnv(), testKeyring());
      const statuses = async (queue: QueuePolicy | undefined) => {
        const before = persisted(fake, agentBusMessages).length;
        for (let i = 0; i < 2; i++)
          await service.sendMessage(sessionId, 'bridge', { to: targetId, content: `event ${i}`, clientMessageId: randomUUID(), queue });
        return persisted(fake, agentBusMessages).slice(before).map((row) => row.status);
      };
      for (const queue of [undefined, { delivery_class: 'progress' }, { delivery_class: 'notice' }, { delivery_class: 'coordination' }] as const)
        expect(await statuses(queue), JSON.stringify(queue)).toEqual(['queued', 'queued']);
      for (const deliveryClass of ['progress', 'notice'] as const)
        expect(await statuses({ delivery_class: deliveryClass, coalesce_key: 'build' }), deliveryClass).toEqual(['superseded', 'queued']);
    } finally {
      close();
    }
  });
});
