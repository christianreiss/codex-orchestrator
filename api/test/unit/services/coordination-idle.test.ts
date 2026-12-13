import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { SCOPE_DISPATCH_PAGE } from '../../../src/control-plane/state/scope-history.js';
import { agentScopeEvents } from '../../../src/db/schema.js';
import { encrypt } from '../../../src/security/secret-box.js';
import type { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const owners: MemoryOwner[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const owner of owners.splice(0)) owner.close();
});

const ROOM = randomUUID();
const now = new Date().toISOString();
const bodyEnc = encrypt(JSON.stringify({ content: 'Build is green' }), testKeyring());
const scopeEvent = (index: number) => ({
  id: randomUUID(), scopeId: ROOM, sequence: index + 1, kind: 'chat', actor: 'admin:7', requestId: randomUUID(),
  bodyEnc, dispatched: 0, createdAt: new Date(Date.UTC(2026, 0, 1) + index).toISOString(),
});

function fixture(events = 0) {
  const memory = memoryOwner({
    versions: ['agent_coordination_enabled', 'agent_messaging_enabled'].map((name) => ({ name, version: '1', updatedAt: now })),
    agentScopes: [{ id: ROOM, scopeKey: 'host:1', kind: 'host', title: 'box', sequence: events, createdAt: now, oldestDispatchedAt: null }],
    agentScopeEvents: Array.from({ length: events }, (_, index) => scopeEvent(index)),
  });
  owners.push(memory);
  const execute = vi.spyOn(memory.owner, 'execute');
  return {
    memory,
    service: new AgentCoordination(memory.db, loadTestEnv(), testKeyring(), {} as AgentMessagingService),
    commands: () => execute.mock.calls.map(([command]) => command.kind),
    stored: () => persisted(memory.fake, agentScopeEvents).filter((row) => row.dispatched === 0).length,
    pending: () => memory.state.snapshot().table('agentScopeEvents').all().length,
  };
}

describe('coordination background tick', () => {
  it('drains more than one page and refills its working set from the stored queue', async () => {
    const h = fixture(SCOPE_DISPATCH_PAGE);
    // A start loads one page; the rest of the queue is only in the database.
    persisted(h.memory.fake, agentScopeEvents).push(scopeEvent(SCOPE_DISPATCH_PAGE));
    await h.service.tick();
    expect([h.stored(), h.pending()]).toEqual([1, 1]);
    await h.service.tick();
    expect([h.stored(), h.pending()]).toEqual([0, 0]);
    await h.service.tick();
    expect(h.commands()).toEqual(['coordination.events.dispatch', 'coordination.events.dispatch']);
  });

  it('runs no command while nothing is pending', async () => {
    const h = fixture();
    await h.service.tick();
    await h.service.tick();
    expect(h.commands()).toEqual([]);
  });

  it('coalesces overlapping local ticks into one dispatch', async () => {
    const h = fixture(2);
    await Promise.all([h.service.tick(), h.service.tick(), h.service.tick()]);
    expect(h.commands()).toEqual(['coordination.events.dispatch']);
    expect([h.stored(), h.pending()]).toEqual([0, 0]);
  });

  it('keeps the events pending when their transaction fails', async () => {
    const h = fixture(2);
    vi.spyOn(h.memory.fake, 'update').mockImplementationOnce(() => {
      throw new Error('commit failed');
    });
    await expect(h.service.tick()).rejects.toThrow('commit failed');
    expect([h.stored(), h.pending()]).toEqual([2, 2]);
    await h.service.tick();
    expect([h.stored(), h.pending()]).toEqual([0, 0]);
  });
});
