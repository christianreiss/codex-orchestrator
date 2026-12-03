import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAdminOverviewRoutes } from '../../../src/routes/admin/overview/index.js';
import { ChatGptUsageService } from '../../../src/services/chatgpt-usage.js';
import { ClientVersionsService } from '../../../src/services/client-versions.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const fetched = '2020-01-01T10:00:00Z';
const due = '2020-01-01T10:05:00Z';
const future = '2099-01-01T10:05:00Z';
const reading = { id: 1, accountId: null, status: 'ok', fetchedAt: fetched, nextEligibleAt: due,
  createdAt: fetched, primaryUsedPercent: 24, secondaryUsedPercent: 36, primaryResetAt: due };
const failure = { id: 2, accountId: null, status: 'error', fetchedAt: due, nextEligibleAt: future,
  createdAt: due, error: 'provider timed out' };

async function observe(seed: Record<string, Record<string, unknown>[]>) {
  const fixture = memoryOwner(seed);
  const app = Fastify();
  try {
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network request'));
    // The independent CLI release checker uses the network when its release cache is absent.
    vi.spyOn(ClientVersionsService.prototype, 'availableClientVersion').mockResolvedValue(null);
    const mutation = vi.spyOn(fixture.owner, 'execute');
    const latest = vi.spyOn(ChatGptUsageService.prototype, 'latest');
    app.decorate('requireAdmin', async () => {});
    await registerAdminOverviewRoutes(app, { db: fixture.db, env: loadTestEnv(), keyring: testKeyring() });
    await app.ready();
    const replies = await Promise.all(Array.from({ length: 5 }, () => app.inject('/admin/overview')));
    expect(network).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(replies.length);
    for (const reply of replies) {
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toEqual(replies[0]!.json());
    }
    return replies[0]!.json().data;
  } finally {
    await app.close();
    fixture.close();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('GET /admin/overview ChatGPT observation', () => {
  it('leaves history empty when a providerless fleet opens five dashboards', async () => {
    expect(await observe({})).toMatchObject({
      chatgpt_usage: null, chatgpt_usage_summary: null, chatgpt_cached: false, chatgpt_next_eligible_at: null,
    });
  });

  it.each([due, future])('returns the original observation and eligibility date %s', async (nextEligibleAt) => {
    expect(await observe({ chatgptUsageSnapshots: [{ ...reading, nextEligibleAt }] })).toMatchObject({
      chatgpt_usage: { id: 1, status: 'ok', fetched_at: fetched, primary_window: { used_percent: 24, reset_at: due } },
      chatgpt_usage_summary: { primary_used_percent: 24, secondary_used_percent: 36 },
      chatgpt_cached: true, chatgpt_next_eligible_at: nextEligibleAt,
    });
  });

  it('shows a stored failed attempt with its retry time when no usable observation exists', async () => {
    expect(await observe({ chatgptUsageSnapshots: [failure] })).toMatchObject({
      chatgpt_usage: { status: 'error', error: 'provider timed out', fetched_at: due },
      chatgpt_usage_summary: { primary_used_percent: null, secondary_used_percent: null },
      chatgpt_cached: true, chatgpt_next_eligible_at: future,
    });
  });

  const currentAccount = {
    authCanonicalHeads: [{ engine: 'codex', payloadId: 7 }],
    authPayloads: [{ id: 7, engine: 'codex', accountId: 19 }],
    providerAccounts: [{ id: 19, engine: 'codex', state: 'enabled' }],
  };
  it('projects the canonical account’s last usable observation and later failure from the same history', async () => {
    const data = await observe({ ...currentAccount, chatgptUsageSnapshots: [
      { ...reading, status: 'rate_limited', accountId: 19 }, { ...failure, accountId: 19 },
      { ...reading, id: 3, fetchedAt: future, primaryUsedPercent: 97 },
      { ...reading, id: 4, fetchedAt: future, accountId: 20, primaryUsedPercent: 98 },
    ] });
    expect(data).toMatchObject({
      chatgpt_usage: { account_id: 19, status: 'rate_limited', fetched_at: fetched, cached: true,
        refresh_attempted_at: due, refresh_error: 'provider timed out' },
      chatgpt_usage_summary: { primary_used_percent: 24, secondary_used_percent: 36 },
      chatgpt_cached: true, chatgpt_next_eligible_at: future,
    });
  });

  it('waits for the canonical account’s own first reading', async () => {
    expect(await observe({ ...currentAccount, chatgptUsageSnapshots: [reading, { ...reading, id: 3, accountId: 20 }] }))
      .toMatchObject({ chatgpt_usage: null, chatgpt_usage_summary: null, chatgpt_cached: false });
  });
});
