import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { registerAdminProviderBillingRoutes } from '../../../src/routes/admin/provider-billing/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import type { BillingHttp } from '../../../src/services/provider-billing/fetch.js';
import {
  ProviderBillingService,
  providerBillingObligations,
} from '../../../src/services/provider-billing/index.js';
import { sha256 } from '../../../src/security/hash.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const OPENAI_ADMIN = 'sk-admin-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const ANTHROPIC_ADMIN = 'sk-ant-admin01-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123';
const ORDINARY = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345678901';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function harness() {
  const owner = memoryOwner({});
  cleanups.push(() => owner.close());
  const keyring = testKeyring();
  const ctx = { db: owner.db, keyring, env: {} } as unknown as RouteContext;
  let clock = new Date('2026-12-04T06:30:00Z');
  const answers: Array<{ status: number; json: unknown }> = [];
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const http: BillingHttp = async (url, headers) => {
    seen.push({ url, headers });
    return answers.shift() ?? { status: 500, json: null };
  };
  const now = () => clock;
  const app = await buildRouteApp();
  await registerAdminProviderBillingRoutes(app, ctx, { http, now });
  await app.ready();
  cleanups.push(() => app.close());
  const published: unknown[] = [];
  vi.spyOn(wsPublisher, 'publish').mockImplementation(((type: string, payload: unknown) => {
    published.push({ type, payload });
  }) as never);
  return {
    ...owner,
    app,
    answers,
    seen,
    published,
    service: new ProviderBillingService({ db: owner.db, keyring, http, now }),
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

const openaiPage = (value: number) => ({
  status: 200,
  json: { data: [{ start_time: Date.parse('2026-12-02T00:00:00Z') / 1000, results: [{ amount: { value, currency: 'usd' } }] }], has_more: false },
});

describe('/admin/provider-billing', () => {
  it('stores an org write-only, reads its spend at once and reports it against the budget', async () => {
    const h = await harness();
    h.answers.push(openaiPage(42.5));
    const created = await h.app.inject({
      method: 'POST',
      url: '/admin/provider-billing',
      payload: { provider: 'openai', label: 'Pro', admin_key: OPENAI_ADMIN, budget_usd: 200 },
    });
    expect(created.statusCode, created.body).toBe(200);
    const org = created.json().data;
    expect(org).toMatchObject({
      provider: 'openai',
      label: 'Pro',
      key_configured: true,
      admin_key_hint: 'sk-admin-…6789',
      verification_state: 'valid',
      budget_usd: 200,
      cycle_day: 1,
      period_start: '2026-12-01T00:00:00.000Z',
      period_end: '2027-01-01T00:00:00.000Z',
      spent_usd: 42.5,
      remaining_usd: 157.5,
      used_percent: 21.3,
      daily: [{ date: '2026-12-02', usd: 42.5 }],
      checked_at: '2026-12-04T06:30:00.000Z',
      next_due_at: '2026-12-04T07:30:00.000Z',
      error_reason: null,
    });
    expect(h.seen[0]!.headers.authorization).toBe(`Bearer ${OPENAI_ADMIN}`);

    const list = await h.app.inject('/admin/provider-billing');
    expect(list.json().data.orgs).toEqual([org]);

    const trail = JSON.stringify([
      created.body,
      list.body,
      h.published,
      persisted(h.fake, schema.adminEvents),
      persisted(h.fake, schema.logs),
    ]);
    expect(trail).not.toContain(OPENAI_ADMIN);
    expect(trail).not.toContain(sha256(OPENAI_ADMIN));
    expect(h.published).toEqual([
      { type: 'provider_billing.changed', payload: { id: org.id, action: 'created' } },
      { type: 'provider_billing.changed', payload: { id: org.id, action: 'read' } },
    ]);
  });

  it('validates input and refuses ordinary API keys and duplicates', async () => {
    const h = await harness();
    const post = (payload: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/admin/provider-billing', payload });
    expect((await post({ provider: 'xai', label: 'x' })).statusCode).toBe(400);
    expect((await post({ provider: 'openai', label: ' ' })).statusCode).toBe(400);
    const ordinary = await post({ provider: 'openai', label: 'x', admin_key: ORDINARY });
    expect(ordinary.statusCode).toBe(400);
    expect(ordinary.json().code).toBe('admin_key_required');
    expect(ordinary.body).not.toContain(ORDINARY);
    expect((await post({ provider: 'anthropic', label: 'x', admin_key: OPENAI_ADMIN })).json().code).toBe('admin_key_required');
    expect((await post({ provider: 'openai', label: 'x', budget_usd: -1 })).statusCode).toBe(400);
    expect((await post({ provider: 'openai', label: 'x', cycle_day: 32 })).statusCode).toBe(400);
    // Without a key: stored, nothing read.
    const bare = await post({ provider: 'anthropic', label: 'Max', budget_usd: 100, cycle_day: 15 });
    expect(bare.json().data).toMatchObject({ key_configured: false, verification_state: 'unverified', spent_usd: null, cycle_day: 15 });
    expect(h.seen).toHaveLength(0);
    h.answers.push({ status: 200, json: { data: [], has_more: false } });
    expect((await post({ provider: 'anthropic', label: 'a', admin_key: ANTHROPIC_ADMIN })).statusCode).toBe(200);
    const duplicate = await post({ provider: 'anthropic', label: 'b', admin_key: ANTHROPIC_ADMIN });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().code).toBe('provider_billing_duplicate');
  });

  it('marks a refused key invalid and stops reading it until the key changes', async () => {
    const h = await harness();
    h.answers.push({ status: 401, json: null });
    const org = (
      await h.app.inject({ method: 'POST', url: '/admin/provider-billing', payload: { provider: 'anthropic', label: 'Max', admin_key: ANTHROPIC_ADMIN } })
    ).json().data;
    expect(org).toMatchObject({ verification_state: 'invalid', verification_reason: 'unauthorized (HTTP 401)', error_reason: 'unauthorized', next_due_at: null, spent_usd: null });
    expect(providerBillingObligations(h.owner.state.snapshot())).toEqual([]);

    h.answers.push({ status: 200, json: { data: [{ starting_at: '2026-12-03T00:00:00Z', cost: { amount: '1234.000000', currency: 'USD' } }], has_more: false } });
    const rotated = await h.app.inject({
      method: 'PATCH',
      url: `/admin/provider-billing/${org.id}`,
      payload: { admin_key: `${ANTHROPIC_ADMIN}X`, budget_usd: 100 },
    });
    expect(rotated.json().data).toMatchObject({ verification_state: 'valid', spent_usd: 12.34, remaining_usd: 87.66, error_reason: null });
    expect(providerBillingObligations(h.owner.state.snapshot())).toEqual([
      expect.objectContaining({ key: String(org.id), dueAt: Date.parse('2026-12-04T07:30:00Z') }),
    ]);
  });

  it('keeps the last reading on a transient failure, rate-limits admin refreshes and deletes', async () => {
    const h = await harness();
    h.answers.push(openaiPage(5));
    const org = (
      await h.app.inject({ method: 'POST', url: '/admin/provider-billing', payload: { provider: 'openai', label: 'Pro', admin_key: OPENAI_ADMIN } })
    ).json().data;
    const tooSoon = await h.app.inject({ method: 'POST', url: `/admin/provider-billing/${org.id}/refresh` });
    expect(tooSoon.statusCode).toBe(429);

    h.advance(60 * 60_000);
    h.answers.push({ status: 503, json: null });
    await h.service.refresh(org.id, { background: true });
    const after = (await h.app.inject('/admin/provider-billing')).json().data.orgs[0];
    expect(after).toMatchObject({ verification_state: 'valid', spent_usd: 5, error_reason: 'upstream_error', next_due_at: '2026-12-04T08:00:00.000Z' });

    h.advance(60_000);
    h.answers.push(openaiPage(7));
    const refreshed = await h.app.inject({ method: 'POST', url: `/admin/provider-billing/${org.id}/refresh` });
    expect(refreshed.json().data).toMatchObject({ spent_usd: 7, error_reason: null });

    const removed = await h.app.inject({ method: 'PATCH', url: `/admin/provider-billing/${org.id}`, payload: { admin_key: null } });
    expect(removed.json().data).toMatchObject({ key_configured: false, admin_key_hint: null, spent_usd: null });
    expect((await h.app.inject({ method: 'POST', url: `/admin/provider-billing/${org.id}/refresh` })).json().code).toBe('provider_billing_key_missing');
    expect((await h.app.inject({ method: 'DELETE', url: `/admin/provider-billing/${org.id}` })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'DELETE', url: `/admin/provider-billing/${org.id}` })).statusCode).toBe(404);
  });
});
