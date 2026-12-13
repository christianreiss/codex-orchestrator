import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushGatewayKeyUsage, pendingGatewayKeyUse, recordGatewayKeyUse } from '../../../src/services/gateway-key-usage.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

/**
 * Gateway key `use_count`/`last_used_at` are display telemetry; the key list
 * adds the pending count itself. Production flushed them every 30 s (509
 * writes a day); five minutes keeps the list exact and writes a tenth.
 */
const open: Array<() => void> = [];
afterEach(() => {
  open.splice(0).forEach((close) => close());
  vi.useRealTimers();
});

describe('gateway key usage flush', () => {
  it('coalesces a key\'s uses for five minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-13T10:00:00.000Z'));
    const memory = memoryOwner({
      openaiApiKeys: [{ id: 4, name: 'fixture', engine: 'codex', useCount: 2, lastUsedAt: null, updatedAt: '2026-12-01T00:00:00Z' }],
    });
    open.push(memory.close);
    recordGatewayKeyUse(memory.db, 4);
    recordGatewayKeyUse(memory.db, 4);
    expect(memory.deadlines.next()).toBe(Date.parse('2026-12-13T10:05:00.000Z'));
    expect(pendingGatewayKeyUse(memory.owner, 4)?.count).toBe(2);
    await flushGatewayKeyUsage(memory.owner);
    expect(memory.state.snapshot().table('openaiApiKeys').get(4)?.useCount).toBe(4);
    expect(memory.deadlines.next()).toBeUndefined();
  });
});
