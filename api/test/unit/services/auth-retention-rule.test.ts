import { describe, expect, it } from 'vitest';
import { authRetentionContext, authRowDueAt, type AuthRetentionRow } from '../../../src/services/auth-retention-rule.js';

const DAY = 86_400_000;
const T = Date.parse('2026-12-01T00:00:00.000Z');
const iso = (at: number) => new Date(at).toISOString();
const row = (over: Partial<AuthRetentionRow> = {}): AuthRetentionRow => ({
  id: 5, accountId: 1, engine: 'kimi', generation: 5, sourceKind: 'kimi_refresh', createdAt: iso(T - DAY), accessExpiresAt: iso(T), supersededAt: iso(T), purgeAfter: iso(T + 180 * DAY), ...over,
});
const context = (over: Partial<Parameters<typeof authRetentionContext>[0]> = {}, state = 'enabled') =>
  authRetentionContext({ heads: [{ payloadId: 9 }], accounts: [{ id: 1, state, payloadId: 9, generation: 9 }], refreshes: [], ...over });

describe('when a stored login may be deleted', () => {
  it.each(['grok', 'kimi'])('deletes a replaced %s login after 7 days, whatever deadline the row carries', (engine) => {
    expect(authRowDueAt(row({ engine, sourceKind: `${engine}_refresh` }), context())).toBe(T + 7 * DAY);
  });
  it.each(['claude', 'codex'])('keeps a replaced %s login until its stored deadline', (engine) => {
    expect(authRowDueAt(row({ engine, sourceKind: 'host' }), context())).toBe(T + 180 * DAY + 1);
    expect(authRowDueAt(row({ engine, sourceKind: 'host', supersededAt: null, purgeAfter: null }), context())).toBeNull();
  });
  it('keeps a login whose access is still valid', () => {
    expect(authRowDueAt(row({ accessExpiresAt: iso(T + 30 * DAY) }), context())).toBe(T + 30 * DAY);
  });
  it('counts a renewal that never became the head from its creation', () => {
    expect(authRowDueAt(row({ supersededAt: null, purgeAfter: null }), context())).toBe(T + 6 * DAY);
  });
  it('keeps the heads, a renewal newer than the head, and what a refresh in flight names', () => {
    expect(authRowDueAt(row({ id: 9, generation: 9 }), context())).toBeNull();
    expect(authRowDueAt(row(), context({ heads: [{ payloadId: 5 }] }))).toBeNull();
    expect(authRowDueAt(row({ generation: 10, supersededAt: null, purgeAfter: null }), context())).toBeNull();
    expect(authRowDueAt(row(), context({ refreshes: [{ basePayloadId: 5, pendingPayloadId: null }] }))).toBeNull();
    expect(authRowDueAt(row(), context({ refreshes: [{ basePayloadId: null, pendingPayloadId: 5 }] }))).toBeNull();
  });
  it('keeps the uploaded login of a removed account, which refuses that login later, and deletes its renewals', () => {
    const removed = context({ accounts: [{ id: 1, state: 'removed', payloadId: null, generation: null }] });
    expect(authRowDueAt(row({ sourceKind: 'admin' }), removed)).toBeNull();
    expect(authRowDueAt(row(), removed)).toBe(T + 7 * DAY);
    expect(authRowDueAt(row({ engine: 'claude', sourceKind: 'host' }), removed)).toBeNull();
  });
  it('never deletes a row with an unreadable timestamp', () => {
    expect(authRowDueAt(row({ supersededAt: 'x' }), context())).toBeNull();
  });
});
