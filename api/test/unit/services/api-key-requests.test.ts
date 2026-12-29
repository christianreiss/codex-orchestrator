/** App keys agents ask for: the request, both answers, the portal question and what an agent may read. */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApiKeyRequestsService, KEY_REQUEST_TTL_MS, defaultSecretSlug, keyRequestNotice, registerKeyRequestNotifier,
  type KeyRequestCaller, type KeyRequestInput,
} from '../../../src/services/api-key-requests.js';
import { KEY_REQUEST_CHOICES, keyRequestQuestion, sendKeyRequestQuestion } from '../../../src/services/api-key-requests/portal.js';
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
      state.snapshot(), { sessionId, token, hostId: 1 }, row,
    );
  const reply = (promptId: string | null, text: string, choice?: string) =>
    portal.enqueue({ kind: 'admin', user: { id: 7, displayName: 'Operator' } },
      { sessionId, clientMessageId: randomUUID(), ...(promptId ? { promptId, answer: text } : { content: text }), ...(choice ? { metadata: { choice_value: choice } } : {}) } as never,
      promptId ? 'answer' : 'message');
  const row = (id: string) => state.snapshot().table('apiKeyRequests').get(id)!;
  const keys = () => state.snapshot().table('openaiApiKeys').all();
  const live = () => state.snapshot().table('secrets').all().filter((secret) => !secret.deletedAt);
  return { db, owner, state, service, secrets, portal, agent, ask, question, reply, row, keys, live, notices };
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
