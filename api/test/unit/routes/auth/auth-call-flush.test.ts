import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Host } from '../../../../src/db/schema.js';
import { flushAuthCalls, recordAuthCall } from '../../../../src/routes/auth/owner.js';
import { memoryOwner } from '../../../helpers/memory-owner.js';

/**
 * `hosts.api_calls` is display telemetry plus one rule: a host with no call yet
 * counts as never provisioned and is pruned after 30 minutes. Production wrote
 * it every 30 s (2,919 updates a day). Counted hosts are flushed every five
 * minutes; a first call is still flushed within 30 s.
 */
const open: Array<() => void> = [];
afterEach(() => {
  open.splice(0).forEach((close) => close());
  vi.useRealTimers();
});

function harness(apiCalls: number) {
  const memory = memoryOwner({ hosts: [{ id: 1, apiKey: 'key', status: 'active', apiCalls }] });
  open.push(memory.close);
  return { ...memory, host: { id: 1, apiCalls } as Host };
}

describe('auth call counter flush', () => {
  it('waits five minutes for a host that has been counted before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const { db, deadlines, host, owner } = harness(7);
    expect(await recordAuthCall(db, host)).toBe(8);
    expect(deadlines.next()).toBe(Date.parse('2026-12-13T10:05:00.000Z'));
    expect(await recordAuthCall(db, host)).toBe(9);
    expect(deadlines.next()).toBe(Date.parse('2026-12-13T10:05:00.000Z'));
    await flushAuthCalls(owner);
    expect(owner.state.snapshot().hosts.get(1)?.apiCalls).toBe(9);
  });

  it('flushes a first call within 30 s and brings an open flush forward for it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const memory = memoryOwner({
      hosts: [
        { id: 1, apiKey: 'key-1', status: 'active', apiCalls: 7 },
        { id: 2, apiKey: 'key-2', status: 'active', apiCalls: 0 },
      ],
    });
    open.push(memory.close);
    await recordAuthCall(memory.db, { id: 1, apiCalls: 7 } as Host);
    expect(memory.deadlines.next()).toBe(Date.parse('2026-12-13T10:05:00.000Z'));
    vi.setSystemTime(Date.parse('2026-12-13T10:01:00.000Z'));
    await recordAuthCall(memory.db, { id: 2, apiCalls: 0 } as Host);
    expect(memory.deadlines.next()).toBe(Date.parse('2026-12-13T10:01:30.000Z'));
    await flushAuthCalls(memory.owner);
    expect(memory.owner.state.snapshot().hosts.get(1)?.apiCalls).toBe(8);
    expect(memory.owner.state.snapshot().hosts.get(2)?.apiCalls).toBe(1);
    expect(memory.deadlines.next()).toBeUndefined();
  });
});
