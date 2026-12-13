import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentPrompts } from '../../../src/db/schema.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

afterEach(() => vi.restoreAllMocks());

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s projection clock', (engine) => {
  it.each([undefined, Date.parse('2026-09-08T07:00:00Z')])('observes after pending reads while preserving explicit clock %s', async (explicitTime) => {
    const started = Date.parse('2026-09-08T07:00:00Z'), id = randomUUID(), startedAt = new Date(started - 60_000).toISOString();
    let clock = started;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const memory = memoryOwner({
      hosts: [{ id: 1, fqdn: 'clock.example', status: 'active', secure: 1, engines: engine }],
      agentSessions: [{ id, hostId: 1, engine, status: 'active', bindingGeneration: 1, relayEnabled: 1, startedAt, endedAt: null, activeTurnId: null }],
      agentPrompts: [{ id: randomUUID(), sessionId: id, status: 'open', version: 1, createdAt: startedAt, questionEnc: encrypt('Continue?', testKeyring()) }],
    });
    // Hold the read of the question body, which is not kept in memory.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const select = memory.fake.select;
    vi.spyOn(memory.fake, 'select').mockImplementation((fields) => ({
      from: (table: unknown) => ({
        where: async (where: unknown) => {
          if (table === agentPrompts) await held;
          const query = select(fields) as { from(t: unknown): { where(w: unknown): unknown } };
          return query.from(table).where(where);
        },
      }),
    }));
    try {
      const service = new AgentPortalService(memory.db, loadTestEnv(), testKeyring());
      expect((await service.listLiveConnections())[0]).toMatchObject({ presence: 'offline' });
      const result = service.listAgentsSnapshot(explicitTime);
      await vi.waitFor(() => expect(memory.fake.select).toHaveBeenCalled());
      // The session connects while the read is still pending.
      clock += 2000;
      memory.presence.attach({
        connectionId: randomUUID(), hostId: 1, username: 'fixture',
        scope: { topic: 'session', session_id: id, binding_generation: 1, native_instance_id: randomUUID() },
      });
      release();
      const snapshot = await result;
      expect(snapshot.generated_at).toBe(new Date(explicitTime ?? clock).toISOString());
      // Presence is the connection itself, so a given clock does not change it.
      expect(snapshot.sessions[0]).toMatchObject({ engine, presence: 'listening', liveness: 'live', pending_prompt: { question: 'Continue?' } });
    } finally {
      memory.close();
    }
  });
});
