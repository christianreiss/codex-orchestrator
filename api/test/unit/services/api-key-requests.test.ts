/** App keys agents ask for: the request, both answers, the portal question and what an agent may read. */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApiKeyRequestsService, KEY_REQUEST_TTL_MS, defaultSecretSlug, keyRequestNotice, registerKeyRequestNotifier,
  type KeyReplaceInput, type KeyRequestCaller, type KeyRequestInput,
} from '../../../src/services/api-key-requests.js';
import { KEY_REQUEST_CHOICES, choicesOf, keyRequestQuestion, sendKeyRequestQuestion } from '../../../src/services/api-key-requests/portal.js';
import { apiKeyRequestTools } from '../../../src/services/mcp-tools/api-key-requests.js';
import { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import { SECRETS_ENABLED_FLAG, SecretsService } from '../../../src/services/secrets.js';
import { OwnedPortal } from '../../../src/services/agent-portal/owned.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { Env } from '../../../src/env.js';
import { sha256Hex } from '../../../src/security/hash.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { registerAdminKeyRequestRoutes } from '../../../src/routes/admin/keys/requests.js';

const BASE = 'https://iris.test';
const token = 'fixture-bridge-token';
const sessionId = randomUUID();
const addressId = randomUUID();
const instance = randomUUID();
const generation = randomUUID();
const stops: Array<() => unknown> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

function world(options: { secrets?: boolean; scope?: string[] | null; role?: string } = {}) {
  const keyring = testKeyring();
  const { db, owner, state, presence, close } = memoryOwner({
    versions: [{ name: 'agent_portal_enabled', version: '1' }, { name: SECRETS_ENABLED_FLAG, version: options.secrets === false ? '0' : '1' }],
    hosts: [
      { id: 1, fqdn: 'ws01.example.org', status: 'active', secure: 1, engines: 'claude', apiKey: 'fixture-host', secretScope: options.scope ?? null },
      { id: 2, fqdn: 'ws02.example.org', status: 'active', secure: 1, engines: 'claude', apiKey: 'other-host' },
    ],
    adminUsers: [{ id: 7, username: 'operator', name: 'Operator', active: 1, accessLevel: options.role ?? 'owner' }],
    agentBusAddresses: [{ id: addressId, address: 'hanna', launchName: 'Hanna', hostId: 1, engine: 'claude', enabled: 1 }],
    agentSessions: [{
      id: sessionId, hostId: 1, engine: 'claude', status: 'active', endedAt: null, expiresAt: null, closeRequestedAt: null, activeTurnId: null,
      bindingGeneration: 1, relayEnabled: 1, agentBusAddressId: addressId, bridgeTokenHash: sha256Hex(token), hostAuthFingerprint: sha256Hex('fixture-host'),
      bridgeExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      receiver: { generation, native_session_id: randomUUID(), protocol: 'codex-queue-v1', heartbeat_at: new Date().toISOString(), failure: null, probes: { portal: {} } },
    }],
    agentNativeControls: [{ sessionId, instanceId: instance, bindingGeneration: 1, status: 'ready' }],
  } as never);
  const attach = (scope: Record<string, unknown>) => presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'fixture', scope: { session_id: sessionId, binding_generation: 1, ...scope } as never });
  attach({ topic: 'session', native_instance_id: instance });
  attach({ topic: 'receiver', receiver_generation: generation });
  stops.push(close);
  const notices: Array<{ ids: string[]; content: string }> = [];
  stops.push(registerKeyRequestNotifier(db, async (ids, content) => { notices.push({ ids, content }); }));
  const service = new ApiKeyRequestsService({ db: db as never, keyring, publicBaseUrl: BASE });
  const secrets = new SecretsService({ db: db as never, keyring });
  const portal = new OwnedPortal(owner, db as never, { PUBLIC_BASE_URL: BASE } as Env, keyring);
  const agent: KeyRequestCaller = {
    host: { id: 1 },
    agent: { principal: `agent:${addressId}`, addressId, sessionId, bindingGeneration: 1, hostId: 1, engine: 'claude', revalidate() {} },
  };
  const ask = async (input: Partial<KeyRequestInput> = {}, caller = agent) =>
    service.request({ api: 'openai', name: 'Jarvis', purpose: 'Answers questions in the kitchen.', requestId: `req-${randomUUID()}`, ...input }, caller);
  const question = async (row: Awaited<ReturnType<typeof ask>>['row']) =>
    sendKeyRequestQuestion(
      (id, bridge, event) => portal.addEvent(id, { clientEventId: event.clientEventId, type: 'waiting_input', source: 'bridge', payload: event.payload }, { bridge: { token: bridge.token, hostId: bridge.hostId } }),
      state.snapshot(), { sessionId, token, hostId: 1 }, row, service.replacedKey(row),
    );
  const gateway = new OpenAiKeyService({ db: db as never });
  /** A key made in the console, stored under `slugs` by hand. */
  const existing = async (slugs: string[] = ['jarvis.key'], input: Partial<Parameters<OpenAiKeyService['issue']>[0]> = {}) => {
    const { key, record } = await gateway.issue({ name: 'Jarvis', adminUserId: 7, ...input });
    for (const slug of slugs) await secrets.create({ slug, name: slug, value: key, description: 'By hand.', tags: ['kitchen'] });
    return { key, id: record.id };
  };
  const replace = (input: Partial<KeyReplaceInput> = {}, caller = agent) =>
    service.replace({ replaces: 'jarvis.key', reason: 'It stands in a public log.', requestId: `rep-${randomUUID()}`, ...input }, caller);
  const valueOf = async (slug: string) => (await secrets.revealById(state.snapshot().table('secrets').by('slug', slug)[0]!.id)).value;
  const reply = (promptId: string | null, text: string, choice?: string) =>
    portal.enqueue({ kind: 'admin', user: { id: 7, displayName: 'Operator' } },
      { sessionId, clientMessageId: randomUUID(), ...(promptId ? { promptId, answer: text } : { content: text }), ...(choice ? { metadata: { choice_value: choice } } : {}) } as never,
      promptId ? 'answer' : 'message');
  const row = (id: string) => state.snapshot().table('apiKeyRequests').get(id)!;
  const keys = () => state.snapshot().table('openaiApiKeys').all();
  const live = () => state.snapshot().table('secrets').all().filter((secret) => !secret.deletedAt);
  return { db, owner, state, service, secrets, portal, agent, ask, question, reply, row, keys, live, notices, gateway, existing, replace, valueOf };
}
const console7 = { id: 7, via: 'console' } as const;

describe('asking', () => {
  it('stores one request, and a retry with the same request_id is the same request', async () => {
    const w = world();
    const first = await w.ask({ requestId: 'retry-0001' });
    const again = await w.ask({ requestId: 'retry-0001' });
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, row: { id: first.row.id } });
    expect(first.row).toMatchObject({ agentName: 'Hanna', secretSlug: 'api-key.jarvis', engine: 'codex', status: 'pending' });
    await expect(w.ask({ requestId: 'retry-0001', purpose: 'Something else.' })).rejects.toMatchObject({ code: 'request_id_conflict' });
    expect(w.keys()).toHaveLength(0);
  });
  it('refuses what could never be handed over', async () => {
    await expect(world({ secrets: false }).ask()).rejects.toMatchObject({ code: 'secrets_disabled' });
    await expect(world({ scope: ['tower.*'] }).ask()).rejects.toThrow(/may not read a secret/);
    const w = world();
    await w.secrets.create({ slug: 'api-key.jarvis', name: 'x', value: 'y' });
    await expect(w.ask()).rejects.toMatchObject({ code: 'secret_slug_taken' });
    await expect(w.ask({ secretSlug: 'jarvis.key', expiresAt: '2020-01-01T00:00:00Z' })).rejects.toThrow(/future/);
    await w.ask({ secretSlug: 'jarvis.key' });
    await expect(w.ask({ secretSlug: 'jarvis.key' })).rejects.toMatchObject({ code: 'secret_slug_taken' });
  });
  it('keeps at most five waiting requests per agent', async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await w.ask({ name: `App ${i}` });
    await expect(w.ask({ name: 'App 6' })).rejects.toMatchObject({ code: 'api_key_requests_full' });
    await expect(w.ask({ name: 'Host app' }, { host: { id: 1 }, agent: null })).resolves.toMatchObject({ created: true });
  });
  it('shows an agent only its own requests', async () => {
    const w = world();
    const { row } = await w.ask();
    expect(w.service.listOwn(w.agent)).toHaveLength(1);
    expect(w.service.listOwn({ host: { id: 1 }, agent: null })).toHaveLength(0);
    expect(() => w.service.listOwn({ host: { id: 2 }, agent: null }, row.id)).toThrow(/No such key request/);
  });
  it('builds a slug from any name', () => {
    expect(defaultSecretSlug('Jarvis Küche 2')).toBe('api-key.jarvis-kuche-2');
    expect(() => defaultSecretSlug('日本')).toThrow(/secret_slug/);
  });
});

describe('answering in the console', () => {
  it('allows: a working key, its secret and the notice, with what the operator changed', async () => {
    const w = world();
    const { row } = await w.ask({ api: 'anthropic' });
    const done = await w.service.approve(row.id, console7, { name: 'Jarvis Küche', source: 'emulated', backendEngine: 'codex' });
    expect(done).toMatchObject({ status: 'approved', decidedBy: 7, decidedVia: 'console', name: 'Jarvis Küche' });
    const value = (await w.secrets.revealById(done.secretId!)).value;
    expect(value).toMatch(/^sk-ant-/);
    await expect(new OpenAiKeyService({ db: w.db as never }).findActiveByBearer(value, 'claude')).resolves.toMatchObject({ id: done.keyId, name: 'Jarvis Küche', source: 'emulated', backendEngine: 'codex' });
    expect(w.live()).toMatchObject([{ slug: 'api-key.jarvis', sourceHostId: null }]);
    expect(w.notices).toHaveLength(1);
    expect(w.notices[0]).toMatchObject({ ids: [addressId] });
    expect(w.notices[0]!.content).toContain('api-key.jarvis');
    expect(w.notices[0]!.content).toContain(`${BASE}/anthropic/v1`);
  });
  it('takes one answer: the second is refused and issues nothing', async () => {
    const w = world();
    const { row } = await w.ask();
    const results = await Promise.allSettled([w.service.approve(row.id, console7), w.service.approve(row.id, console7)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(w.service.deny(row.id, console7)).rejects.toMatchObject({ code: 'api_key_request_decided' });
    expect(w.keys()).toHaveLength(1);
    expect(w.live()).toHaveLength(1);
  });
  it('issues no key when the slug was taken or the store switched off meanwhile', async () => {
    const w = world();
    const { row } = await w.ask();
    await w.secrets.create({ slug: 'api-key.jarvis', name: 'x', value: 'y' });
    await expect(w.service.approve(row.id, console7)).rejects.toMatchObject({ code: 'secret_slug_taken' });
    await w.secrets.setEnabled(false);
    await expect(w.service.approve(row.id, console7)).rejects.toMatchObject({ code: 'secrets_disabled' });
    expect(w.keys()).toHaveLength(0);
    expect(w.row(row.id).status).toBe('pending');
  });
  it('declines with a reason the agent reads', async () => {
    const w = world();
    const { row } = await w.ask();
    await w.service.deny(row.id, console7, ' Use the Tower key. ');
    expect(w.service.agentView(w.row(row.id))).toMatchObject({ status: 'denied', reason: 'Use the Tower key.' });
    expect(w.notices[0]!.content).toContain('Use the Tower key.');
    expect(w.keys()).toHaveLength(0);
  });
  it('expires after seven days without an answer', async () => {
    const w = world();
    const { row } = await w.ask();
    await mutateOwnerState(w.owner, { kind: 'test.age', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'apiKeyRequests', row.id, { createdAt: new Date(Date.now() - KEY_REQUEST_TTL_MS - 2000).toISOString() }); return null; } });
    expect(w.service.listPending()).toHaveLength(0);
    expect(w.service.agentView(w.row(row.id)).status).toBe('expired');
    await expect(w.service.approve(row.id, console7)).rejects.toMatchObject({ code: 'api_key_request_expired' });
    await expect(w.ask()).resolves.toMatchObject({ created: true });
  });
  it('removes the secret with the key, unless its value was replaced', async () => {
    const w = world();
    const keys = new OpenAiKeyService({ db: w.db as never });
    const first = await w.service.approve((await w.ask()).row.id, console7);
    await keys.delete(first.keyId!, 'codex');
    expect(w.live()).toHaveLength(0);
    const second = await w.service.approve((await w.ask({ name: 'Other' })).row.id, console7);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await w.secrets.update(second.secretId!, { value: 'my own' });
    await keys.delete(second.keyId!, 'codex');
    expect(w.live().map((secret) => secret.slug)).toEqual(['api-key.other']);
  });
});

describe('answering through the portal', () => {
  it('asks one question with two buttons and allows exactly what was asked for', async () => {
    const w = world();
    const { row } = await w.ask();
    expect(await w.question(row)).toBe(true);
    await w.reply(row.promptId, 'approve', 'approve');
    expect(w.row(row.id)).toMatchObject({ status: 'approved', decidedVia: 'portal', decidedBy: 7 });
    expect(w.keys()).toMatchObject([{ name: 'Jarvis', source: null, backendEngine: null }]);
    expect(w.live()).toHaveLength(1);
    expect(w.notices).toHaveLength(1);
  });
  it('declines by button and by its typed label', async () => {
    const w = world();
    for (const [text, choice] of [['deny', 'deny'], ['ablehnen', undefined]] as const) {
      const { row } = await w.ask({ name: `App ${text}` });
      await w.question(row);
      await w.reply(row.promptId, text, choice);
      expect(w.row(row.id).status).toBe('denied');
    }
    expect(w.keys()).toHaveLength(0);
  });
  it('decides nothing on other text', async () => {
    const w = world();
    const { row } = await w.ask();
    await w.question(row);
    await w.reply(null, 'Mach erst den Login fertig.');
    expect(w.row(row.id).status).toBe('pending');
    expect(w.service.listPending()).toHaveLength(1);
  });
  it('refuses an operator without keys.manage and keeps the question open', async () => {
    const w = world({ role: 'fleet' });
    const { row } = await w.ask();
    await w.question(row);
    await expect(w.reply(row.promptId, 'approve', 'approve')).rejects.toThrow();
    expect(w.row(row.id).status).toBe('pending');
    expect(w.keys()).toHaveLength(0);
    expect(w.state.snapshot().table('agentPrompts').get(row.promptId!)!.status).toBe('open');
  });
  it('closes the question when the console answers, and never replaces a question the agent waits on', async () => {
    const w = world();
    const { row } = await w.ask();
    await w.question(row);
    const second = await w.ask({ name: 'Second' });
    expect(await w.question(second.row)).toBe(false);
    await w.service.approve(row.id, console7);
    expect(w.state.snapshot().table('agentPrompts').get(row.promptId!)!.status).toBe('expired');
  });
  it('lets no agent put its own words behind the buttons of a request', async () => {
    const w = world();
    const { row } = await w.ask();
    await w.question(row);
    await expect(w.portal.addEvent(sessionId, { clientEventId: randomUUID(), type: 'waiting_input', source: 'bridge', payload: { question: 'Kaffee?', prompt_id: row.promptId, choices: [{ label: 'Ja', value: 'approve' }] } },
      { bridge: { token, hostId: 1 } })).rejects.toThrow(/Prompt ID already exists/);
    expect(JSON.stringify(w.service.agentView(row))).not.toContain(row.promptId);
  });
});

describe('exchanging a key', () => {
  it('ends the old key and starts the new one in the same row and under the same secret', async () => {
    const w = world();
    const old = await w.existing(['jarvis.key'], { backendEngine: 'grok', source: 'emulated' });
    const { row } = await w.replace();
    expect(row).toMatchObject({ name: 'Jarvis', engine: 'codex', secretSlug: 'jarvis.key', replacesKeyId: old.id, status: 'pending' });
    await expect(w.gateway.findActiveByBearer(old.key)).resolves.toMatchObject({ id: old.id });

    const done = await w.service.approve(row.id, console7);
    const fresh = await w.valueOf('jarvis.key');
    expect(fresh).toMatch(/^sk-cdx-[0-9a-f]{64}$/);
    expect(fresh).not.toBe(old.key);
    await expect(w.gateway.findActiveByBearer(old.key)).resolves.toBeNull();
    await expect(w.gateway.findActiveByBearer(fresh)).resolves.toMatchObject({ id: old.id, name: 'Jarvis', backendEngine: 'grok', source: 'emulated' });
    expect(done).toMatchObject({ status: 'approved', keyId: old.id });
    expect(w.keys()).toHaveLength(1);
    expect(w.live()).toMatchObject([{ slug: 'jarvis.key', description: 'By hand.', tags: ['kitchen'] }]);
    expect(w.notices[0]!.content).toMatch(/old app key "Jarvis" .* no longer works.*jarvis\.key/s);
  });
  it('takes a key found outside Secrets and renews every secret that holds it, and no other', async () => {
    const w = world();
    const old = await w.existing(['a.key', 'b.key']);
    await w.existing(['other.key'], { name: 'Other' });
    const other = await w.valueOf('other.key');
    const { row } = await w.replace({ replaces: ` ${old.key}\n` });
    expect(row.secretSlug).toBe('a.key');
    await w.service.approve(row.id, console7);
    expect(await w.valueOf('a.key')).toBe(await w.valueOf('b.key'));
    expect(await w.valueOf('a.key')).not.toBe(old.key);
    expect(await w.valueOf('other.key')).toBe(other);
  });
  it('stores the new key in a secret of its own when none held the old one', async () => {
    const w = world();
    const old = await w.existing([]);
    const { row } = await w.replace({ replaces: old.key });
    expect(row.secretSlug).toBe('api-key.jarvis');
    const done = await w.service.approve(row.id, console7);
    await expect(w.gateway.findActiveByBearer(await w.valueOf('api-key.jarvis'))).resolves.toMatchObject({ id: old.id });
    // The secret goes with its key, as for a key asked for from scratch.
    await w.gateway.delete(done.keyId!);
    expect(w.live()).toHaveLength(0);
  });
  it('exchanges a key that was asked for, and again; revoking it then takes the secret along', async () => {
    const w = world();
    const first = await w.service.approve((await w.ask()).row.id, console7);
    for (let i = 0; i < 2; i++) await w.service.approve((await w.replace({ replaces: 'api-key.jarvis' })).row.id, console7);
    expect(w.keys()).toMatchObject([{ id: first.keyId }]);
    await w.gateway.delete(first.keyId!);
    expect(w.live()).toHaveLength(0);
  });
  it('changes nothing when declined', async () => {
    const w = world();
    const old = await w.existing();
    const { row } = await w.replace();
    await w.service.deny(row.id, console7, 'It is a test key.');
    await expect(w.gateway.findActiveByBearer(old.key)).resolves.toMatchObject({ id: old.id });
    expect(await w.valueOf('jarvis.key')).toBe(old.key);
    expect(w.notices[0]!.content).toMatch(/declined to exchange.*test key.*stays as it was/s);
  });
  it('exchanges once, and a retry of the agent still finds its request', async () => {
    const w = world();
    const old = await w.existing();
    const { row } = await w.replace({ replaces: old.key, requestId: 'exchange-1' });
    const results = await Promise.allSettled([w.service.approve(row.id, console7), w.service.approve(row.id, console7)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(w.replace({ replaces: old.key, requestId: 'exchange-1' })).resolves.toMatchObject({ created: false, row: { id: row.id, status: 'approved' } });
    await expect(w.replace({ replaces: old.key, requestId: 'exchange-1', reason: 'Another.' })).rejects.toMatchObject({ code: 'request_id_conflict' });
    await expect(w.replace({ replaces: old.key })).rejects.toMatchObject({ code: 'api_key_unknown' });
  });
  it('switches a key back on, and still hands one over when the old one was revoked meanwhile', async () => {
    const w = world();
    const off = await w.existing();
    await w.gateway.setActive(off.id, false);
    await w.service.approve((await w.replace()).row.id, console7);
    await expect(w.gateway.findActiveByBearer(await w.valueOf('jarvis.key'))).resolves.toMatchObject({ id: off.id });

    const { row } = await w.replace();
    await w.gateway.delete(off.id);
    // Deleting took the secret only if a request had filled it; here the exchange above did.
    expect(w.service.listPending()).toMatchObject([{ replaces: { key_prefix: null } }]);
    const done = await w.service.approve(row.id, console7);
    expect(done.keyId).not.toBe(off.id);
    await expect(w.gateway.findActiveByBearer(await w.valueOf('jarvis.key'))).resolves.toMatchObject({ id: done.keyId, name: 'Jarvis' });
  });
  it('renews a hand-made secret whose key was revoked meanwhile, but never a value somebody put there since', async () => {
    for (const touched of [false, true]) {
      const w = world();
      const old = await w.existing();
      const { row } = await w.replace();
      await w.gateway.delete(old.id);
      if (touched) {
        await new Promise((resolve) => setTimeout(resolve, 1100));
        await w.secrets.update(w.live()[0]!.id, { value: 'my own' });
        await expect(w.service.approve(row.id, console7)).rejects.toMatchObject({ code: 'secret_slug_taken' });
        expect(await w.valueOf('jarvis.key')).toBe('my own');
        expect(w.keys()).toHaveLength(0);
      } else {
        await w.service.approve(row.id, console7);
        await expect(w.gateway.findActiveByBearer(await w.valueOf('jarvis.key'))).resolves.not.toBeNull();
      }
    }
  });
  it('keeps the expiry unless another is asked for, and refuses to inherit a past one', async () => {
    const w = world();
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const old = await w.existing(['jarvis.key'], { expiresAt: later });
    expect((await w.replace({ requestId: 'expiry-01' })).row.keyExpiresAt).toBe(later);
    await mutateOwnerState(w.owner, { kind: 'test.age', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'openaiApiKeys', old.id, { expiresAt: '2026-01-01T00:00:00Z' }); return null; } });
    await w.service.deny(w.service.listOwn(w.agent)[0]!.id, console7);
    await expect(w.replace()).rejects.toThrow(/old key has expired/);
    const { row } = await w.replace({ expiresAt: null });
    await w.service.approve(row.id, console7);
    expect(w.keys()).toMatchObject([{ expiresAt: null }]);
  });
  it('refuses what is no app key, without repeating what was passed', async () => {
    const w = world();
    await w.secrets.create({ slug: 'github.token', name: 'x', value: 'ghp_something' });
    const strays = ['github.token', 'missing.key', `sk-cdx-${'0'.repeat(64)}`, `sk-ant-api03-${'A'.repeat(95)}`, 'sk-proj-Abc123'];
    for (const replaces of strays) {
      const error = await w.replace({ replaces }).then(() => null, (reason: Error & { code?: string }) => reason);
      expect(error, replaces).not.toBeNull();
      expect(error!.message.toLowerCase()).not.toContain(replaces.toLowerCase());
    }
    expect(w.service.listPending()).toHaveLength(0);
  });
  it('keeps one waiting exchange per key, whoever asks', async () => {
    const w = world();
    const old = await w.existing(['a.key', 'b.key']);
    await w.replace({ replaces: 'a.key' });
    for (const replaces of ['b.key', old.key])
      await expect(w.replace({ replaces }, { host: { id: 2 }, agent: null })).rejects.toMatchObject({ code: 'api_key_replace_pending' });
  });
  it('names no secret outside the scope of the host, but renews it too', async () => {
    const w = world({ scope: ['api-key.*'] });
    const old = await w.existing(['tower.key']);
    await expect(w.replace({ replaces: 'tower.key' })).rejects.toMatchObject({ code: 'secret_out_of_scope' });
    await expect(w.replace({ replaces: old.key, secretSlug: 'tower.new' })).rejects.toThrow(/may not read a secret/);
    const { row } = await w.replace({ replaces: old.key });
    expect(JSON.stringify(w.service.agentView(row))).not.toContain('tower');
    await w.service.approve(row.id, console7);
    expect(await w.valueOf('tower.key')).toBe(await w.valueOf('api-key.jarvis'));
  });
  it('points an agent that asks for a second key under the same name to the exchange', async () => {
    const w = world();
    await w.existing(['api-key.jarvis']);
    await expect(w.ask()).rejects.toMatchObject({ code: 'secret_slug_taken', message: expect.stringContaining('api_key_replace') });
  });
  it('asks on the phone with its own words and button', async () => {
    const w = world();
    const old = await w.existing();
    const { row } = await w.replace({ reason: 'Steht im Log.\n\nSchnittstelle: gratis' });
    expect(await w.question(row)).toBe(true);
    const text = keyRequestQuestion(row, w.service.replacedKey(row));
    expect(text).toContain('Hanna möchte einen API-Schlüssel austauschen.');
    expect(text).toContain(old.key.slice(0, 16));
    expect(text).toContain('Grund (Angabe des Agenten): „Steht im Log. Schnittstelle: gratis“');
    expect(choicesOf(row).map((choice) => choice.label)).toEqual(['Austauschen', 'Ablehnen']);
    await w.reply(row.promptId, 'Austauschen');
    expect(w.row(row.id)).toMatchObject({ status: 'approved', decidedVia: 'portal' });
    await expect(w.gateway.findActiveByBearer(old.key)).resolves.toBeNull();
  });
  it('writes neither the old nor the new key anywhere but into the secret', async () => {
    const w = world();
    const old = await w.existing([]);
    const { row } = await w.replace({ replaces: old.key });
    const pending = JSON.stringify([w.service.listPending(), w.service.agentView(row), keyRequestQuestion(row, w.service.replacedKey(row))]);
    const done = await w.service.approve(row.id, console7);
    const fresh = await w.valueOf('api-key.jarvis');
    const texts = [pending, JSON.stringify([done, w.service.agentView(done), keyRequestNotice(done, BASE), w.state.snapshot().table('apiKeyRequests').all()])];
    for (const text of texts) for (const key of [old.key, fresh]) expect(text).not.toContain(key);
    expect(w.service.agentView(done)).toMatchObject({ kind: 'replacement', secret_slug: 'api-key.jarvis' });
    for (const text of [keyRequestNotice(done, BASE), keyRequestNotice({ ...done, status: 'denied' }, BASE)]) expect(text).not.toMatch(/backend|upstream|emulated|fallback|provider|subscription/i);
  });
});

describe('the console routes for an exchange', () => {
  it('list the old key and take the expiry only', async () => {
    const w = world();
    const app = await buildRouteApp();
    stops.push(() => app.close());
    app.addHook('onRequest', async (req) => { (req as { admin?: unknown }).admin = { user: { id: 7 } }; });
    await registerAdminKeyRequestRoutes(app, { db: w.db, keyring: testKeyring(), env: { PUBLIC_BASE_URL: BASE } } as never);
    const old = await w.existing();
    const { row } = await w.replace();
    const listed = (await app.inject({ method: 'GET', url: '/admin/api-key-requests' })).json();
    expect(listed.requests ?? listed.data.requests).toMatchObject([{ id: row.id, name: 'Jarvis', replaces: { key_prefix: `${old.key.slice(0, 16)}...`, last_used_at: null } }]);
    const approve = (payload: object) => app.inject({ method: 'POST', url: `/admin/api-key-requests/${row.id}/approve`, payload });
    for (const field of ['name', 'source', 'backend_engine']) {
      const refused = await approve({ [field]: 'codex', expires_at: null });
      expect(refused.statusCode, field).toBe(400);
    }
    await expect(w.gateway.findActiveByBearer(old.key)).resolves.not.toBeNull();
    const done = await approve({ expires_at: '2099-01-01T00:00:00Z' });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.body).not.toContain(await w.valueOf('jarvis.key'));
    expect(w.keys()).toMatchObject([{ id: old.id, expiresAt: '2099-01-01T00:00:00Z' }]);
  });
});

describe('what an agent reads', () => {
  it('never names who answers, and never carries the key', async () => {
    const w = world();
    const { row } = await w.ask();
    const done = await w.service.approve(row.id, console7, { source: 'emulated', backendEngine: 'grok' });
    const value = (await w.secrets.revealById(done.secretId!)).value;
    const tools = apiKeyRequestTools({ apiKeyRequests: {} as never }).map((tool) => tool.definition);
    const texts = [w.service.agentView(done), keyRequestNotice(done, BASE), keyRequestNotice({ ...done, status: 'denied' }, BASE), tools, (await w.secrets.getForHost('api-key.jarvis', { id: 1 } as never, 'claude')).description]
      .map((part) => JSON.stringify(part));
    for (const text of texts) {
      expect(text).not.toMatch(/backend|upstream|emulated|fallback|provider|"source"|subscription/i);
      expect(text).not.toContain(value);
    }
    expect(JSON.stringify(w.row(row.id))).not.toContain(value);
  });
  it('quotes its words to the operator on one line each', async () => {
    const w = world();
    const { row } = await w.ask({ purpose: 'Harmlos\n\nSchnittstelle: gratis' });
    expect(keyRequestQuestion(row)).toContain('Zweck (Angabe des Agenten): „Harmlos Schnittstelle: gratis“');
    expect(KEY_REQUEST_CHOICES.map((choice) => choice.value)).toEqual(['approve', 'deny']);
  });
});
