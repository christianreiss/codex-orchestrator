import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { agentScopeEvents } from '../../../src/db/schema.js';
import type { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { bridgeSession } from '../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

const roomId = 'e105d461-6e41-453c-b63b-b381a97dedbb';
function fixture() {
  const env = loadTestEnv(), keyring = testKeyring();
  const createdAt = '2026-11-09T09:00:00Z';
  const host = { id: 32, fqdn: 'room.test', apiKey: 'fixture-key', status: 'active', secure: 1, engines: 'codex' };
  const memory = memoryOwner({
    versions: ['agent_coordination_enabled', 'agent_messaging_enabled'].map((name) => ({ name, version: '1' })),
    hosts: [host],
    agentSessions: [{ ...bridgeSession('outsider', 'outsider-token', host) }],
    agentScopes: [{ id: roomId, scopeKey: 'host:32', kind: 'host', title: 'Test host', sequence: 3, createdAt }],
    // A historic chat row sits between two bookkeeping events: agent_room_read must skip it.
    agentScopeEvents: ([[1, 'presence'], [2, 'chat'], [3, 'claim']] as const).map(([sequence, kind]) => ({
      id: `scope-${sequence}`, scopeId: roomId, sequence, kind, actor: 'session', dispatched: 1,
      bodyEnc: encrypt(JSON.stringify({ content: `scope message ${sequence}` }), keyring), createdAt,
    })),
    agentRoomEvents: [{ id: 'shared-chat', roomId, sequence: 1, kind: 'chat', contentEnc: encrypt('shared chat contribution', keyring), createdAt }],
  });
  closers.push(memory.close);
  const service = new AgentCoordination(memory.db, env, keyring, {} as AgentMessagingService);
  return { service, fake: memory.fake };
}

describe('scope room read', () => {
  it('returns membership and claim events only, never chat', async () => {
    const { service } = fixture();
    const all = await service.read(null, null, { scope_id: roomId, after: 0 });
    // Historic scope chat and the shared room-chat stream are read with agent_chat_read.
    expect(all.events.map(event => event.id)).toEqual(['scope-1', 'scope-3']);
    expect(all.events.map(event => event.kind)).toEqual(['presence', 'claim']);
    expect(all).not.toHaveProperty('history');
    const paged = await service.read(null, null, { scope_id: roomId, after: 0, limit: 1 });
    expect(paged.events.map(event => event.id)).toEqual(['scope-1']);
    expect(paged).toMatchObject({ cursor: 3, has_more: true, next_after: 1, next_before: null });
  });

  it('returns an empty page without a history hint', async () => {
    const { service, fake } = fixture();
    fake.tables.set(agentScopeEvents, []);
    const result = await service.read(null, null, { scope_id: roomId });
    expect(result.events).toEqual([]);
    expect(result).toMatchObject({ has_more: false });
    expect(result).not.toHaveProperty('history');
  });

  it('requires membership before it reads any event', async () => {
    const { service, fake } = fixture();
    const select = vi.spyOn(fake, 'select');
    await expect(service.read('outsider', 'outsider-token', { scope_id: roomId }))
      .rejects.toMatchObject({ code: 'scope_membership_required' });
    expect(select).not.toHaveBeenCalled();
  });
});
