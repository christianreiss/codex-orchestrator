import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { registerAdminProviderKeyRoutes } from '../../../src/routes/admin/provider-keys/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createGatewayUpstream } from '../../../src/services/gateway-upstream/index.js';
import { upstreamConfigFromEnv } from '../../../src/services/gateway-upstream/client.js';
import { SettingsService } from '../../../src/services/settings.js';
import { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { sha256Hex } from '../../../src/security/hash.js';

const KEY = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345678901';
const KEY_2 = 'sk-proj-ZYXWVUTSRQPONMLKJIHGFEDCBA987654321099';
const GATEWAY_KEY = `sk-cdx-${'a'.repeat(64)}`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeProvider(status: number) {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"Incorrect API key provided: sk-proj-ABCD"}}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

async function harness(settings: Array<[string, string]> = []) {
  const owner = memoryOwner({
    openaiApiKeys: [{ id: 1, name: 'gw', keyPrefix: 'sk-cdx-aaaa...', keyHash: sha256Hex(GATEWAY_KEY), isActive: 1, engine: 'codex' }],
    versions: settings.map(([name, version]) => ({ name, version, updatedAt: '2026-01-01T00:00:00Z' })),
  });
  cleanups.push(() => owner.close());
  const ctx = { db: owner.db, keyring: testKeyring(), env: {} } as unknown as RouteContext;
  const upstream = createGatewayUpstream(ctx, {
    config: upstreamConfigFromEnv({ GATEWAY_UPSTREAM_PRIVATE_HOSTS: '127.0.0.1' } as never),
  });
  cleanups.push(() => upstream.close());
  const app = await buildRouteApp();
  await registerAdminProviderKeyRoutes(app, ctx, { upstream });
  await app.ready();
  cleanups.push(() => app.close());
  const published: unknown[] = [];
  vi.spyOn(wsPublisher, 'publish').mockImplementation(((type: string, payload: unknown) => {
    published.push({ type, payload });
  }) as never);
  return { ...owner, app, published };
}

describe('/admin/provider-keys', () => {
  it('stores a key write-only and lists metadata with the provider rows', async () => {
    const h = await harness();
    const created = await h.app.inject({
      method: 'POST',
      url: '/admin/provider-keys',
      payload: { provider: 'openai', label: 'Primary', key: KEY },
    });
    expect(created.statusCode, created.body).toBe(200);
    const record = created.json().data;
    expect(record).toEqual({
      id: expect.any(Number),
      provider: 'openai',
      label: 'Primary',
      key_hint: 'sk-proj-…8901',
      base_url: null,
      effective_base_url: 'https://api.openai.com/v1',
      sort_order: 0,
      state: 'active',
      verification_state: 'unverified',
      verification_reason: null,
      verification_checked_at: null,
      last_used_at: null,
      last_error_at: null,
      last_error_status: null,
      last_error_reason: null,
      credit_supported: true,
      credit: null,
      created_by_admin_user_id: null,
      created_at: expect.any(String),
      updated_at: expect.any(String),
    });

    const list = await h.app.inject('/admin/provider-keys');
    expect(list.statusCode).toBe(200);
    const body = list.json().data;
    expect(body.keys).toEqual([{ ...record, pinned_by: { surface: false, gateway_keys: 0 } }]);
    expect(body.providers).toEqual([
      expect.objectContaining({ provider: 'openai', label: 'OpenAI', engine: 'codex', engine_enabled: true, surface: 'openai', base_path: '/v1', source: 'emulated', default_base_url: 'https://api.openai.com/v1', counts: { total: 1, active: 1, usable: 1 }, credit_supported: true, key_order: [record.id], current_key_id: record.id }),
      expect.objectContaining({ provider: 'anthropic', engine: 'claude', surface: 'anthropic', counts: { total: 0, active: 0, usable: 0 } }),
      expect.objectContaining({ provider: 'xai', engine: 'grok', surface: 'grok', credit_supported: false }),
      expect.objectContaining({ provider: 'moonshot', engine: 'kimi', surface: 'kimi' }),
    ]);
    expect(h.published).toEqual([{ type: 'provider_key.changed', payload: { id: record.id, provider: 'openai', action: 'created' } }]);

    const trail = JSON.stringify([created.body, list.body, h.published, persisted(h.fake, schema.adminEvents), persisted(h.fake, schema.logs)]);
    expect(trail).not.toContain(KEY);
    expect(trail).not.toContain(sha256Hex(KEY));
  });

  it('validates input and refuses gateway keys, duplicates and unsafe base URLs', async () => {
    const h = await harness();
    const post = (payload: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload });
    expect((await post({ provider: 'gemini', label: 'x', key: KEY })).json()).toMatchObject({ code: 'invalid_request' });
    expect((await post({ provider: 'openai', label: ' ', key: KEY })).statusCode).toBe(400);
    expect((await post({ provider: 'openai', label: 'x', key: 'short' })).statusCode).toBe(400);
    const own = await post({ provider: 'openai', label: 'x', key: GATEWAY_KEY });
    expect(own.statusCode).toBe(400);
    expect(own.json().code).toBe('gateway_key_not_allowed');
    expect(own.body).not.toContain(GATEWAY_KEY);
    for (const base_url of ['http://api.example.com/v1', 'https://user:pw@api.example.com', 'https://10.0.0.1/v1', 'https://api.example.com/v1?x=1']) {
      const reply = await post({ provider: 'openai', label: 'x', key: KEY, base_url });
      expect(reply.statusCode, base_url).toBe(400);
      expect(reply.json().code).toBe('invalid_base_url');
    }
    expect((await post({ provider: 'openai', label: 'x', key: KEY })).statusCode).toBe(200);
    const duplicate = await post({ provider: 'openai', label: 'again', key: KEY });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().code).toBe('provider_key_duplicate');
    expect((await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: [] })).statusCode).toBe(400);
  });

  it('updates, pauses, verifies, reorders and deletes', async () => {
    const h = await harness();
    const provider = await fakeProvider(200);
    const create = async (key: string) =>
      (await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'openai', label: 'k', key, base_url: provider.base } })).json().data;
    const a = await create(KEY);
    const b = await create(KEY_2);
    expect(b.sort_order).toBe(1);

    const verified = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${a.id}/verify` });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json().data).toMatchObject({ verification_state: 'valid', verification_reason: 'ok (HTTP 200)' });
    expect(provider.seen[0]?.authorization).toBe(`Bearer ${KEY}`);

    const patched = await h.app.inject({ method: 'PATCH', url: `/admin/provider-keys/${a.id}`, payload: { label: 'renamed', base_url: null } });
    expect(patched.json().data).toMatchObject({ label: 'renamed', base_url: null, effective_base_url: 'https://api.openai.com/v1', verification_state: 'unverified' });
    expect((await h.app.inject({ method: 'PATCH', url: `/admin/provider-keys/${a.id}`, payload: {} })).statusCode).toBe(400);
    const missing = await h.app.inject({ method: 'PATCH', url: '/admin/provider-keys/999', payload: { label: 'x' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('provider_key_not_found');

    const paused = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${b.id}/state`, payload: { state: 'paused' } });
    expect(paused.json().data.state).toBe('paused');
    expect((await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${b.id}/state`, payload: { state: 'off' } })).statusCode).toBe(400);

    const reordered = await h.app.inject({ method: 'POST', url: '/admin/provider-keys/order', payload: { provider: 'openai', ids: [b.id, a.id] } });
    expect(reordered.json().data.keys.map((k: { id: number; sort_order: number }) => [k.id, k.sort_order])).toEqual([[b.id, 0], [a.id, 1]]);
    const mismatch = await h.app.inject({ method: 'POST', url: '/admin/provider-keys/order', payload: { provider: 'openai', ids: [a.id] } });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().code).toBe('provider_key_order_mismatch');

    const deleted = await h.app.inject({ method: 'DELETE', url: `/admin/provider-keys/${b.id}` });
    expect(deleted.json().data).toMatchObject({ id: b.id });
    expect((await h.app.inject({ method: 'DELETE', url: `/admin/provider-keys/${b.id}` })).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'POST', url: '/admin/provider-keys/abc/verify' })).statusCode).toBe(400);
    expect(h.published.map((event) => (event as { payload: { action: string } }).payload.action)).toEqual([
      'created',
      'created',
      'verified',
      'updated',
      'state',
      'reordered',
      'deleted',
    ]);
  });

  it('shows and sets the current key of each provider', async () => {
    const h = await harness();
    const create = async (key: string) =>
      (await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'openai', label: 'k', key } })).json().data;
    const currentOf = async () =>
      (await h.app.inject('/admin/provider-keys')).json().data.providers.map((row: { provider: string; current_key_id: number | null }) => [
        row.provider,
        row.current_key_id,
      ]);
    expect(await currentOf()).toEqual([['openai', null], ['anthropic', null], ['xai', null], ['moonshot', null]]);
    const a = await create(KEY);
    const b = await create(KEY_2);
    // Nothing stored yet: the first usable key in failover order.
    expect((await currentOf())[0]).toEqual(['openai', a.id]);

    const set = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${b.id}/current` });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().data).toEqual({ provider: 'openai', current_key_id: b.id });
    expect((await currentOf())[0]).toEqual(['openai', b.id]);
    expect(persisted(h.fake, schema.adminEvents)).toContainEqual(
      expect.objectContaining({ type: 'provider_key.current' }),
    );
    expect(h.published.at(-1)).toEqual({ type: 'provider_key.changed', payload: { id: b.id, provider: 'openai', action: 'current' } });

    // A paused current key no longer counts; it cannot be chosen either.
    await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${b.id}/state`, payload: { state: 'paused' } });
    expect((await currentOf())[0]).toEqual(['openai', a.id]);
    const refused = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${b.id}/current` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('provider_key_not_usable');
    expect((await h.app.inject({ method: 'POST', url: '/admin/provider-keys/999/current' })).statusCode).toBe(404);
  });

  it('records an invalid key without echoing the provider body', async () => {
    const h = await harness();
    const provider = await fakeProvider(401);
    const created = (
      await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'xai', label: 'x', key: 'xai-ABCDEFGHIJKLMNOPQRSTUVWXYZ', base_url: provider.base } })
    ).json().data;
    const verified = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${created.id}/verify` });
    expect(verified.json().data).toMatchObject({ verification_state: 'invalid', verification_reason: 'unauthorized (HTTP 401)' });
    expect(verified.body).not.toContain('Incorrect API key');
    const list = (await h.app.inject('/admin/provider-keys')).json().data;
    expect(list.providers.find((p: { provider: string }) => p.provider === 'xai').counts).toEqual({ total: 1, active: 1, usable: 0 });
  });

  it('switches a surface source only with a usable key and an enabled engine', async () => {
    const h = await harness();
    const set = (surface: string, source: unknown) =>
      h.app.inject({ method: 'POST', url: `/admin/api/surfaces/${surface}/source`, payload: { source } });
    const anthropic = (
      await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'anthropic', label: 'k', key: 'sk-ant-api03-ABCDEFGHIJKLMNOP' } })
    ).json().data;
    await new SettingsService(h.db).setFlag('claude_engine_disabled', true);

    const none = await set('openai', 'upstream');
    expect(none.statusCode).toBe(409);
    expect(none.json().code).toBe('provider_key_missing');
    await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'openai', label: 'k', key: KEY } });
    const upstream = await set('openai', 'upstream');
    expect(upstream.statusCode, upstream.body).toBe(200);
    expect(upstream.json().data).toMatchObject({ surface: 'openai', source: 'upstream', provider: 'openai', provider_keys: { active: 1, usable: 1 } });
    expect(h.state.snapshot().setting('api_surface_source_openai')).toBe('upstream');
    expect((await set('openai', 'emulated')).json().data.source).toBe('emulated');

    const off = await set('anthropic', 'upstream');
    expect(off.statusCode).toBe(409);
    expect(off.json()).toMatchObject({ code: 'engine_disabled', engine: 'claude' });
    // A suspended engine makes no provider call, not even a verification, and
    // takes no new or rotated key; the rest of the key's lifecycle still works.
    const refused = [
      await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${anthropic.id}/verify` }),
      await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'anthropic', label: 'k2', key: 'sk-ant-api03-QRSTUVWXYZABCDEF' } }),
      await h.app.inject({ method: 'PATCH', url: `/admin/provider-keys/${anthropic.id}`, payload: { key: 'sk-ant-api03-QRSTUVWXYZABCDEF' } }),
    ];
    for (const reply of refused) {
      expect(reply.statusCode, reply.body).toBe(409);
      expect(reply.json()).toMatchObject({ code: 'engine_disabled', engine: 'claude' });
    }
    expect((await h.app.inject({ method: 'PATCH', url: `/admin/provider-keys/${anthropic.id}`, payload: { label: 'renamed' } })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${anthropic.id}/state`, payload: { state: 'paused' } })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'PATCH', url: '/admin/provider-keys/999', payload: { key: 'sk-ant-api03-QRSTUVWXYZABCDEF' } })).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'POST', url: '/admin/provider-keys/999/verify' })).statusCode).toBe(404);
    expect((await set('anthropic', 'emulated')).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'DELETE', url: `/admin/provider-keys/${anthropic.id}` })).statusCode).toBe(200);

    expect((await set('claude', 'upstream')).statusCode).toBe(400);
    expect((await set('openai', 'proxy')).statusCode).toBe(400);
    const actions = persisted(h.fake, schema.logs).map((row) => [row.action, JSON.parse(String(row.details))]);
    expect(actions).toEqual([
      ['admin.api.surface_source', { surface: 'openai', source: 'upstream', previous: 'emulated', fallback: null, previous_fallback: null, provider_key_id: null, previous_provider_key_id: null }],
      ['admin.api.surface_source', { surface: 'openai', source: 'emulated', previous: 'upstream', fallback: null, previous_fallback: null, provider_key_id: null, previous_provider_key_id: null }],
    ]);
  });

  it('sets the surface fallback beside upstream, keeps it while omitted and clears it with emulated', async () => {
    const h = await harness();
    await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'openai', label: 'k', key: KEY } });
    const post = (payload: Record<string, unknown>) =>
      h.app.inject({ method: 'POST', url: '/admin/api/surfaces/openai/source', payload });
    const setting = () => h.state.snapshot().setting('api_surface_fallback_openai');

    for (const payload of [{ source: 'emulated', fallback: 'emulated' }, { source: 'upstream', fallback: 'upstream' }, { source: 'upstream', fallback: 1 }]) {
      const refused = await post(payload);
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ code: 'invalid_request' });
      expect(refused.json().message).toContain('fallback');
    }
    expect(setting()).toBeNull();

    const both = await post({ source: 'upstream', fallback: 'emulated' });
    expect(both.statusCode, both.body).toBe(200);
    expect(both.json().data).toMatchObject({ source: 'upstream', fallback: 'emulated', provider_engine: 'codex' });
    expect(setting()).toBe('emulated');
    // Omitted: kept while the source stays upstream.
    expect((await post({ source: 'upstream' })).json().data).toMatchObject({ source: 'upstream', fallback: 'emulated' });
    const listed = (await h.app.inject('/admin/provider-keys')).json().data.providers.find((row: { provider: string }) => row.provider === 'openai');
    expect(listed).toMatchObject({ source: 'upstream', fallback: 'emulated' });
    // Explicit null clears it; emulated clears it too.
    expect((await post({ source: 'upstream', fallback: null })).json().data).toMatchObject({ source: 'upstream', fallback: null });
    expect(setting()).toBe('none');
    await post({ source: 'upstream', fallback: 'emulated' });
    expect((await post({ source: 'emulated' })).json().data).toMatchObject({ source: 'emulated', fallback: null });
    expect(setting()).toBe('none');
    // Back to upstream without a fallback named: none, the cleared value is not revived.
    expect((await post({ source: 'upstream' })).json().data).toMatchObject({ source: 'upstream', fallback: null });

    const actions = persisted(h.fake, schema.logs).map((row) => JSON.parse(String(row.details)));
    expect(actions).toEqual([
      { surface: 'openai', source: 'upstream', previous: 'emulated', fallback: 'emulated', previous_fallback: null, provider_key_id: null, previous_provider_key_id: null },
      { surface: 'openai', source: 'upstream', previous: 'upstream', fallback: null, previous_fallback: 'emulated', provider_key_id: null, previous_provider_key_id: null },
      { surface: 'openai', source: 'upstream', previous: 'upstream', fallback: 'emulated', previous_fallback: null, provider_key_id: null, previous_provider_key_id: null },
      { surface: 'openai', source: 'emulated', previous: 'upstream', fallback: null, previous_fallback: 'emulated', provider_key_id: null, previous_provider_key_id: null },
      { surface: 'openai', source: 'upstream', previous: 'emulated', fallback: null, previous_fallback: null, provider_key_id: null, previous_provider_key_id: null },
    ]);
  });

  it('drains monthly credit only where a usable key carries one', async () => {
    const h = await harness();
    const post = (surface: string, payload: Record<string, unknown>) =>
      h.app.inject({ method: 'POST', url: `/admin/api/surfaces/${surface}/source`, payload });
    const create = async (provider: string, key: string) =>
      (await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider, label: 'k', key } })).json().data.id as number;
    const id = await create('openai', KEY);
    await create('xai', 'xai-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD');

    const xai = await post('grok', { source: 'upstream', fallback: 'credit_drain' });
    expect([xai.statusCode, xai.json().code]).toEqual([400, 'credit_not_supported']);
    const none = await post('openai', { source: 'upstream', fallback: 'credit_drain' });
    expect([none.statusCode, none.json().code]).toEqual([409, 'provider_key_no_credit']);
    expect(h.state.snapshot().setting('api_surface_source_openai')).toBeNull();

    await h.app.inject({ method: 'PATCH', url: `/admin/provider-keys/${id}`, payload: { credit_cents: 500, credit_reset_day: 3 } });
    expect((await post('openai', { source: 'upstream', fallback: 'credit_drain' })).json().data).toMatchObject({ source: 'upstream', fallback: 'credit_drain' });
    // Chosen once, it stays while the credit goes: the subscription then answers.
    await h.app.inject({ method: 'PATCH', url: `/admin/provider-keys/${id}`, payload: { credit_cents: null } });
    expect((await post('openai', { source: 'upstream' })).json().data).toMatchObject({ fallback: 'credit_drain' });
  });

  it('pins the API to one usable provider key, keeps it while omitted, and a delete clears every pin on it', async () => {
    const h = await harness();
    const create = async (provider: string, key: string) =>
      (await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider, label: 'k', key } })).json().data;
    const a = await create('openai', KEY);
    const b = await create('openai', KEY_2);
    const other = await create('anthropic', 'sk-ant-api03-PPPPPPPPPPPPPPPPPPPPPPPP');
    const post = (payload: Record<string, unknown>) =>
      h.app.inject({ method: 'POST', url: '/admin/api/surfaces/openai/source', payload });
    const pin = () => h.state.snapshot().setting('api_surface_provider_key_openai');

    // A pin needs upstream, a key of this API's provider, and a usable key.
    for (const [payload, status, code] of [
      [{ source: 'emulated', provider_key_id: a.id }, 400, 'invalid_request'],
      [{ source: 'upstream', provider_key_id: 'x' }, 400, 'invalid_request'],
      [{ source: 'upstream', provider_key_id: other.id }, 400, 'invalid_request'],
      [{ source: 'upstream', provider_key_id: 9999 }, 400, 'invalid_request'],
    ] as const) {
      const refused = await post(payload);
      expect(refused.statusCode, JSON.stringify(payload)).toBe(status);
      expect(refused.json().code).toBe(code);
    }
    await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${a.id}/state`, payload: { state: 'paused' } });
    const paused = await post({ source: 'upstream', provider_key_id: a.id });
    expect(paused.statusCode).toBe(409);
    expect(paused.json().code).toBe('provider_key_not_usable');
    expect(pin()).toBeNull();

    const pinned = await post({ source: 'upstream', provider_key_id: b.id });
    expect(pinned.statusCode, pinned.body).toBe(200);
    expect(pinned.json().data).toMatchObject({ source: 'upstream', provider_key_id: b.id });
    expect(pin()).toBe(String(b.id));
    // Omitted keeps it under upstream; emulated clears it.
    expect((await post({ source: 'upstream', fallback: 'emulated' })).json().data).toMatchObject({ fallback: 'emulated', provider_key_id: b.id });
    expect((await post({ source: 'emulated' })).json().data).toMatchObject({ source: 'emulated', provider_key_id: null });
    expect(pin()).toBe('none');
    await post({ source: 'upstream', provider_key_id: b.id });

    // A gateway key pins the same key; the list says where it is pinned.
    await new OpenAiKeyService({ db: h.db }).update(1, 'codex', { source: 'upstream', providerKeyId: b.id });
    const listed = (await h.app.inject('/admin/provider-keys')).json().data.keys;
    expect(listed.find((k: { id: number }) => k.id === b.id).pinned_by).toEqual({ surface: true, gateway_keys: 1 });
    expect(listed.find((k: { id: number }) => k.id === a.id).pinned_by).toEqual({ surface: false, gateway_keys: 0 });

    expect((await h.app.inject({ method: 'DELETE', url: `/admin/provider-keys/${b.id}` })).statusCode).toBe(200);
    expect(pin()).toBe('none');
    expect(h.state.snapshot().table('openaiApiKeys').get(1)).toMatchObject({ source: 'upstream', providerKeyId: null });
    const surface = (await h.app.inject({ method: 'POST', url: '/admin/api/surfaces/openai/source', payload: { source: 'upstream' } })).json().data;
    expect(surface.provider_key_id).toBeNull();
  });

  describe('monthly credit', () => {
    const KEY_3 = 'sk-proj-QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
    afterEach(() => vi.useRealTimers());

    it('sets a credit on a key, orders keys by reset and refuses the pointer for a credit key', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
      const h = await harness();
      const create = async (key: string, extra: Record<string, unknown> = {}) =>
        (await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'openai', label: 'k', key, ...extra } })).json()
          .data;
      const plain = await create(KEY);
      const late = await create(KEY_2, { credit_cents: 20_000, credit_reset_day: 20 });
      const soon = await create(KEY_3);
      expect(late.credit).toEqual({
        amount_cents: 20_000,
        reset_day: 20,
        period_start: '2026-11-20T00:00:00.000Z',
        next_reset_at: '2026-12-20T00:00:00.000Z',
        spent_cents: 0,
        remaining_cents: 20_000,
        exhausted: false,
        provider_refused_at: null,
        unmetered_requests: 0,
        unpriced_model: null,
        adjusted_at: null,
        // Entered mid-cycle: metered from its creation, so this cycle does not measure the estimate.
        metered_from: '2026-12-04T12:00:00.000Z',
        fully_metered: false,
        refused_estimate_cents: null,
        estimate_error_percent: null,
        renewed_at: null,
      });

      const patched = await h.app.inject({
        method: 'PATCH',
        url: `/admin/provider-keys/${soon.id}`,
        payload: { credit_cents: 20_000, credit_reset_day: 12 },
      });
      expect(patched.statusCode, patched.body).toBe(200);
      expect(patched.json().data.credit).toMatchObject({ amount_cents: 20_000, reset_day: 12, next_reset_at: '2026-12-12T00:00:00.000Z' });
      const audit = persisted(h.fake, schema.adminEvents).filter((e) => e.type === 'provider_key.updated');
      expect(JSON.stringify(audit)).toContain('"credit_cents":20000');

      const providers = (await h.app.inject('/admin/provider-keys')).json().data.providers;
      // Soonest reset first, then the later reset, then the key without a credit.
      expect(providers[0]).toMatchObject({ provider: 'openai', key_order: [soon.id, late.id, plain.id], current_key_id: soon.id });

      const refused = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${late.id}/current` });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().code).toBe('provider_key_credit_ordered');

      // Removing the credit puts the key back among the plain keys.
      const cleared = await h.app.inject({ method: 'PATCH', url: `/admin/provider-keys/${soon.id}`, payload: { credit_cents: null } });
      expect(cleared.json().data.credit).toBeNull();
      expect((await h.app.inject('/admin/provider-keys')).json().data.providers[0].key_order).toEqual([late.id, plain.id, soon.id]);
    });

    it('uses a preferred key first while its credit lasts, then the normal order, and clears it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
      const h = await harness();
      const create = async (key: string, extra: Record<string, unknown> = {}) =>
        (await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'openai', label: 'k', key, ...extra } })).json()
          .data;
      const soon = await create(KEY, { credit_cents: 20_000, credit_reset_day: 12 });
      const late = await create(KEY_2, { credit_cents: 20_000, credit_reset_day: 20 });
      const plain = await create(KEY_3);
      const openai = async () => (await h.app.inject('/admin/provider-keys')).json().data.providers[0];
      const prefer = (payload: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/admin/provider-keys/preferred', payload });
      expect(await openai()).toMatchObject({ key_order: [soon.id, late.id, plain.id], preferred_key_id: null, preferred_leads: false });

      const set = await prefer({ provider: 'openai', key_id: late.id });
      expect(set.statusCode, set.body).toBe(200);
      expect(set.json().data).toEqual({ provider: 'openai', preferred_key_id: late.id });
      expect(await openai()).toMatchObject({ key_order: [late.id, soon.id, plain.id], current_key_id: late.id, preferred_key_id: late.id, preferred_leads: true });
      expect(persisted(h.fake, schema.adminEvents)).toContainEqual(expect.objectContaining({ type: 'provider_key.preferred' }));
      expect(h.published.at(-1)).toEqual({ type: 'provider_key.changed', payload: { id: late.id, provider: 'openai', action: 'preferred' } });

      // Used up: the normal order applies and the choice stays for after the renewal.
      await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${late.id}/credit`, payload: { remaining_cents: 0 } });
      expect(await openai()).toMatchObject({ key_order: [soon.id, plain.id, late.id], current_key_id: soon.id, preferred_key_id: late.id, preferred_leads: false });
      await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${late.id}/credit`, payload: { remaining_cents: 5_000 } });
      expect(await openai()).toMatchObject({ key_order: [late.id, soon.id, plain.id], preferred_leads: true });

      // Used up and first anyway (every other key paused): still on hold, not leading.
      await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${late.id}/credit`, payload: { remaining_cents: 0 } });
      for (const id of [soon.id, plain.id]) await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${id}/state`, payload: { state: 'paused' } });
      expect(await openai()).toMatchObject({ key_order: [late.id], current_key_id: late.id, preferred_leads: false });
      for (const id of [soon.id, plain.id]) await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${id}/state`, payload: { state: 'active' } });
      await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${late.id}/credit`, payload: { remaining_cents: 5_000 } });

      // A paused key cannot be chosen; another provider's key and bad bodies are refused.
      await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${plain.id}/state`, payload: { state: 'paused' } });
      const paused = await prefer({ provider: 'openai', key_id: plain.id });
      expect(paused.statusCode).toBe(409);
      expect(paused.json().code).toBe('provider_key_not_usable');
      expect((await prefer({ provider: 'anthropic', key_id: soon.id })).statusCode).toBe(404);
      expect((await prefer({ provider: 'openai', key_id: 'x' })).statusCode).toBe(400);
      expect((await prefer({ provider: 'openai' })).statusCode).toBe(400);

      const cleared = await prefer({ provider: 'openai', key_id: null });
      expect(cleared.json().data).toEqual({ provider: 'openai', preferred_key_id: null });
      expect(await openai()).toMatchObject({ key_order: [soon.id, late.id], preferred_key_id: null, preferred_leads: false });

      // Deleting the preferred key clears the choice.
      await prefer({ provider: 'openai', key_id: soon.id });
      expect((await h.app.inject({ method: 'DELETE', url: `/admin/provider-keys/${soon.id}` })).statusCode).toBe(200);
      expect(h.state.snapshot().setting('provider_key_preferred_openai')).toBe('none');
      expect((await openai()).preferred_key_id).toBeNull();
    });

    it('validates credit fields and refuses providers without a price table', async () => {
      const h = await harness();
      const post = (payload: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload });
      const noDay = await post({ provider: 'openai', label: 'k', key: KEY, credit_cents: 20_000 });
      expect(noDay.statusCode).toBe(400);
      expect(noDay.body).toContain('credit_reset_day');
      const badDay = await post({ provider: 'openai', label: 'k', key: KEY, credit_cents: 20_000, credit_reset_day: 32 });
      expect(badDay.statusCode).toBe(400);
      const badCents = await post({ provider: 'openai', label: 'k', key: KEY, credit_cents: 12.5, credit_reset_day: 1 });
      expect(badCents.statusCode).toBe(400);
      expect(badCents.body).toContain('credit_cents');
      const xai = await post({ provider: 'xai', label: 'x', key: 'xai-ABCDEFGHIJKLMNOPQRSTUVWXYZ', credit_cents: 20_000, credit_reset_day: 1 });
      expect(xai.statusCode).toBe(400);
      expect(xai.json().code).toBe('credit_not_supported');
      expect(persisted(h.fake, schema.providerApiKeys)).toHaveLength(0);
    });

    it('corrects the spend of this cycle and audits it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
      const h = await harness();
      const key = (
        await h.app.inject({
          method: 'POST',
          url: '/admin/provider-keys',
          payload: { provider: 'anthropic', label: 'a', key: 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ', credit_cents: 20_000, credit_reset_day: 12 },
        })
      ).json().data;
      const spent = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${key.id}/credit`, payload: { spent_cents: 5_700 } });
      expect(spent.statusCode, spent.body).toBe(200);
      expect(spent.json().data.credit).toMatchObject({ spent_cents: 5_700, remaining_cents: 14_300, exhausted: false });

      const remaining = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${key.id}/credit`, payload: { remaining_cents: 0 } });
      expect(remaining.json().data.credit).toMatchObject({ spent_cents: 20_000, remaining_cents: 0, exhausted: true });

      const both = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${key.id}/credit`, payload: { spent_cents: 1, remaining_cents: 1 } });
      expect(both.statusCode).toBe(400);
      const events = persisted(h.fake, schema.adminEvents).filter((e) => e.type === 'provider_key.credit_adjusted');
      expect(events).toHaveLength(2);
      expect(h.published.at(-1)).toEqual({ type: 'provider_key.changed', payload: { id: key.id, provider: 'anthropic', action: 'credit' } });

      const plain = (await h.app.inject({ method: 'POST', url: '/admin/provider-keys', payload: { provider: 'openai', label: 'k', key: KEY } })).json().data;
      const none = await h.app.inject({ method: 'POST', url: `/admin/provider-keys/${plain.id}/credit`, payload: { spent_cents: 1 } });
      expect(none.statusCode).toBe(409);
      expect(none.json().code).toBe('provider_key_no_credit');
    });
  });
});
