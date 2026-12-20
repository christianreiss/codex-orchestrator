import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAdminAccountsRoutes } from '../../../src/routes/admin/accounts/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { logs, providerAccounts } from '../../../src/db/schema.js';
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.unstubAllGlobals();
});
async function build(role: string | null) {
  const db = createDbFake();
  const app = Fastify();
  apps.push(app);
  await app.register(envelopePlugin);
  await registerCapabilityStack(app, { role });
  await registerAdminAccountsRoutes(app, {
    db: db as never,
    keyring: testKeyring(),
    env: {
      AUTH_RUNNER_URL: 'https://runner.example/verify',
      AUTH_RUNNER_TIMEOUT: 2,
      STATIC_ROOT: '',
    } as never,
  });
  return { app, db };
}
describe('admin provider account routes', () => {
  it('requires admin authentication and auth.manage for mutations', async () => {
    const anonymous = await build(null);
    expect((await anonymous.app.inject({ method: 'GET', url: '/admin/accounts' })).statusCode).toBe(401);
    const viewer = await build('viewer');
    expect((await viewer.app.inject({ method: 'GET', url: '/admin/accounts' })).statusCode).toBe(200);
    for (const [method, url] of [
      ['POST', '/admin/accounts'],
      ['PATCH', '/admin/accounts/1'],
      ['DELETE', '/admin/accounts/1'],
      ['POST', '/admin/accounts/1/credentials'],
      ['POST', '/admin/accounts/1/verify'],
    ] as const) {
      expect(
        (await viewer.app.inject({ method, url, payload: method === 'DELETE' ? undefined : {} })).statusCode,
      ).toBe(403);
    }
    expect(viewer.db.tables.get(providerAccounts) ?? []).toHaveLength(0);
  });
  it('returns only metadata for validated creation and replacement and checks identities', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 })),
    );
    const { app } = await build('owner');
    const token = 'sk-ant-api03-private-provider-account-test';
    const creation = await app.inject({
      method: 'POST',
      url: '/admin/accounts',
      payload: { engine: 'claude', label: 'Work Claude', payload: token },
    });
    expect(creation.statusCode).toBe(200);
    expect(creation.json()).toMatchObject({ account_id: 1, verification_state: 'verified' });
    expect(creation.payload).not.toContain(token);
    const listing = await app.inject({
      method: 'GET',
      url: '/admin/accounts',
      headers: { accept: 'application/json' },
    });
    expect(listing.json().accounts[0]).toMatchObject({
      engine: 'claude',
      label: 'Work Claude',
      state: 'enabled',
    });
    expect(listing.payload).not.toMatch(/api_key|auths|sk-ant-api03|identity_key|fingerprint/);
    const replacement = await app.inject({
      method: 'POST',
      url: '/admin/accounts/1/credentials',
      payload: { payload: token },
    });
    expect(replacement.statusCode).toBe(200);
    expect(replacement.payload).not.toContain(token);
    expect(
      (await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { state: 'unknown' } }))
        .statusCode,
    ).toBe(422);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/accounts',
          payload: { engine: 'codex', payload: 'not JSON' },
        })
      ).statusCode,
    ).toBe(422);
  });
  it('persists a pause, audits the state change with its actor once, and answers what changed (#9)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 })));
    const { app, db } = await build('owner');
    await app.inject({ method: 'POST', url: '/admin/accounts', payload: { engine: 'claude', label: 'Bay', payload: 'sk-ant-api03-private-provider-account-pause' } });
    const paused = await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { state: 'paused' } });
    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toMatchObject({ state: 'paused', state_changed: true });
    expect((db.tables.get(providerAccounts) ?? [])[0]).toMatchObject({ state: 'paused' });
    const again = await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { state: 'paused' } });
    expect(again.json()).toMatchObject({ state: 'paused', state_changed: false });
    const audits = (db.tables.get(logs) ?? []).filter((r) => (r as { action: string }).action === 'provider_account.state_changed');
    expect(audits).toHaveLength(1);
    expect(JSON.parse((audits[0] as { details: string }).details)).toMatchObject({ engine: 'claude', account_id: 1, from: 'enabled', to: 'paused' });
  });
  it('sets a quota reserve within 0-50, audits a real change once and lists it with raw use and score', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 })));
    const { app, db } = await build('owner');
    await app.inject({ method: 'POST', url: '/admin/accounts', payload: { engine: 'claude', label: 'Private', payload: 'sk-ant-api03-private-provider-account-reserve' } });
    expect((await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { reserve_percent: 51 } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { reserve_percent: 2.5 } })).statusCode).toBe(422);
    const set = await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { reserve_percent: 20 } });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ reserve_percent: 20, reserve_changed: true, state_changed: false });
    expect((db.tables.get(providerAccounts) ?? [])[0]).toMatchObject({ reservePercent: 20 });
    const again = await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { reserve_percent: 20 } });
    expect(again.json()).toMatchObject({ reserve_percent: 20, reserve_changed: false });
    const audits = (db.tables.get(logs) ?? []).filter((r) => (r as { action: string }).action === 'provider_account.reserve_changed');
    expect(audits).toHaveLength(1);
    expect(JSON.parse((audits[0] as { details: string }).details)).toMatchObject({ engine: 'claude', account_id: 1, from: 0, to: 20 });
    const listing = (await app.inject({ method: 'GET', url: '/admin/accounts', headers: { accept: 'application/json' } })).json();
    expect(listing.accounts[0]).toMatchObject({ reserve_percent: 20, pool: { reserve_percent: 20 } });
    expect(listing.accounts[0].pool).toHaveProperty('used');
  });
  it('marks a Claude account CVP-verified, audits a real change once, lists it, and refuses the flag elsewhere', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 })));
    const { app, db } = await build('owner');
    await app.inject({ method: 'POST', url: '/admin/accounts', payload: { engine: 'claude', label: 'Sec', payload: 'sk-ant-api03-private-provider-account-cvp' } });
    const before = (await app.inject({ method: 'GET', url: '/admin/accounts', headers: { accept: 'application/json' } })).json();
    expect(before.accounts[0]).toMatchObject({ cvp_verified: false });
    expect((await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { cvp_verified: 'yes' } })).statusCode).toBe(422);
    const set = await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { cvp_verified: true } });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ cvp_verified: true, cvp_changed: true, state_changed: false, reserve_changed: false });
    expect((db.tables.get(providerAccounts) ?? [])[0]).toMatchObject({ cvpVerified: 1 });
    expect((await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { cvp_verified: true } })).json()).toMatchObject({ cvp_verified: true, cvp_changed: false });
    const audits = (db.tables.get(logs) ?? []).filter((r) => (r as { action: string }).action === 'provider_account.cvp_changed');
    expect(audits).toHaveLength(1);
    expect(JSON.parse((audits[0] as { details: string }).details)).toMatchObject({ engine: 'claude', account_id: 1, from: false, to: true });
    const listing = (await app.inject({ method: 'GET', url: '/admin/accounts', headers: { accept: 'application/json' } })).json();
    expect(listing.accounts[0]).toMatchObject({ cvp_verified: true });
    const cleared = await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { cvp_verified: false } });
    expect(cleared.json()).toMatchObject({ cvp_verified: false, cvp_changed: true });
    await app.inject({ method: 'POST', url: '/admin/accounts', payload: { engine: 'codex', label: 'Codex', payload: JSON.stringify({ OPENAI_API_KEY: 'sk-private-provider-account-cvp-codex' }) } });
    const codex = (db.tables.get(providerAccounts) ?? []).find((r) => (r as { engine: string }).engine === 'codex') as { id: number } | undefined;
    expect(codex).toBeDefined();
    expect((await app.inject({ method: 'PATCH', url: `/admin/accounts/${codex!.id}`, payload: { cvp_verified: true } })).statusCode).toBe(422);
  });
  it('Verify runs a live check and reports its outcome, also for a paused account (#20)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: 'ok', reachable: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { app } = await build('owner');
    await app.inject({ method: 'POST', url: '/admin/accounts', payload: { engine: 'claude', label: 'Live', payload: 'sk-ant-api03-private-provider-account-verify' } });
    const calls = fetchMock.mock.calls.length;
    const verified = await app.inject({ method: 'POST', url: '/admin/accounts/1/verify', payload: {} });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({ verification_state: 'verified', live_check: { ok: true, code: 'proven' } });
    // The quota read after the check: an API key has no subscription quota to read, and that never fails the verify.
    expect(verified.json().usage).toEqual({ outcome: 'skipped', reason: 'no_credentials' });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    await app.inject({ method: 'PATCH', url: '/admin/accounts/1', payload: { state: 'paused' } });
    const paused = await app.inject({ method: 'POST', url: '/admin/accounts/1/verify', payload: {} });
    expect(paused.json()).toMatchObject({ verification_state: 'verified', live_check: { code: 'proven' } });
    expect(paused.json().usage).toEqual({ outcome: 'skipped', reason: 'not_enabled' });
  });
});
