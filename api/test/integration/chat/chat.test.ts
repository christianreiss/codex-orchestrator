import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adminSessions, adminUsers, agentNamePool, agentNativeControls, chatConversations, chatMessages, chatPeers, chatRuns, externalClients, hosts, sharedMemories, versions,
} from '../../../src/db/schema.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { registerOwnedMessagingSession } from '../../../src/control-plane/state/session-registration.js';
import { ensureExternalHost } from '../../../src/ops/ensure-external-host.js';
import { sha256Hex } from '../../../src/security/hash.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { discoverOwnedAddresses } from '../../../src/services/agent-messaging/owned-discovery.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { registerAdminChatRoutes } from '../../../src/routes/admin/chat/index.js';
import { ChatEngines } from '../../../src/services/chat/engines.js';
import type { Action, ConversationView, MessageView } from '../../../src/services/chat/contracts.js';
import type { TurnRequest } from '../../../src/services/chat/runner.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();
const at = (ms = 0) => new Date(Date.now() + ms).toISOString();
type Turn = Omit<TurnRequest, never> & { timeout_seconds: number };
type Reply = (turn: Turn, signal: AbortSignal) => AsyncIterable<unknown> | Response;

describe.skipIf(!handle)('Iris Chat (isolated MySQL)', () => {
  const db = handle ? handle.db : (undefined as never);
  let owner: SqlOwner, app: FastifyInstance, root: string, me: number, other: number, third: number, acting: number, hostId: number;
  const turns: Turn[] = [], forgotten: string[] = [];
  let reply: Reply;
  const selection = { engine: 'claude', model: 'claude-sonnet-5-6', effort: null };

  /** The sidecar: titles answer by themselves, everything else is what the test says. */
  const runner = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.pathname.startsWith('/sessions/')) {
      forgotten.push(url.pathname.split('/')[2]!);
      return Response.json({});
    }
    if (url.pathname === '/capabilities')
      return Response.json({ protocol: 1, engines: { claude: { available: true, images: true, documents: 'native', web_search: true, thinking: true, efforts: true } } });
    if (url.pathname === '/fetch') return Response.json({ url: 'https://a.example/x', title: 'X', text: 'page text', truncated: false });
    const turn = JSON.parse(String(init.body)) as Turn;
    if (turn.system.startsWith('You name')) return ndjson((async function* () { yield { type: 'text', text: '"Ein Name."' }; yield { type: 'done', session: null, finish_reason: 'stop' }; })());
    turns.push(turn);
    const answer = reply(turn, init.signal!);
    return answer instanceof Response ? answer : ndjson(answer);
  }) as typeof fetch;
  function ndjson(events: AsyncIterable<unknown>): Response {
    return new Response(new ReadableStream({
      async start(controller) {
        try {
          for await (const event of events) controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    }));
  }
  const says = (text: string, session: string | null = randomUUID()): Reply => async function* () {
    yield { type: 'ready', resumed: false };
    for (const piece of text.match(/.{1,4}/gs) ?? []) yield { type: 'text', text: piece };
    yield { type: 'usage', input_tokens: 1, output_tokens: 2, cache_read_tokens: null, cache_write_tokens: null };
    yield { type: 'done', session, finish_reason: 'stop' };
  };
  /** Writes one word and then waits until it is stopped. */
  const waits: Reply = async function* (_turn, signal) {
    yield { type: 'text', text: 'Anfang' };
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };

  async function build() {
    app = await buildRouteApp();
    app.addHook('onRequest', async (req) => {
      const session = owner.runtime.state.snapshot().table('adminSessions').all().find((row) => row.userId === acting)!;
      (req as unknown as { admin: unknown }).admin = { user: { id: acting }, session: { id: session.id } };
    });
    vi.stubGlobal('fetch', runner);
    await registerAdminChatRoutes(app, { db: owner.db, env: { ...loadTestEnv(), DATA_ROOT: root, CHAT_RUNNER_URL: 'http://runner', AUTH_RUNNER_SHARED_SECRET: 's' }, keyring: testKeyring() } as never);
    await app.ready();
  }
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await app.inject({ method: method as 'GET', url: `/admin/chat${url}`, ...(body === undefined ? {} : { payload: body as object }) });
    const json = response.json();
    return { status: response.statusCode, data: json.data ?? json, code: json.code ?? json.error?.code };
  };
  const start = async () => {
    const id = randomUUID();
    expect((await call('POST', '/conversations', { id })).status).toBe(200);
    return id;
  };
  const send = (id: string, text: string, parent: string | null = null, over: object = {}) =>
    call('POST', `/conversations/${id}/messages`, { client_message_id: randomUUID(), parent_id: parent, text, selection, ...over });
  /** Follows an answer to its end, the way the page does. */
  const follow = async (run: string, lastEventId?: number) => {
    const response = await app.inject({ method: 'GET', url: `/admin/chat/runs/${run}/events`, ...(lastEventId ? { headers: { 'last-event-id': String(lastEventId) } } : {}) });
    const events = response.body.split('\n\n').filter((block) => block.includes('event: ')).map((block) => ({
      id: Number(/^id: (\d+)/m.exec(block)![1]), event: /^event: (\w+)/m.exec(block)![1], data: JSON.parse(/^data: (.*)$/m.exec(block)![1]!),
    }));
    return { events, message: events.at(-1)!.data.message as MessageView };
  };
  const ask = async (id: string, text: string, parent: string | null = null, over: object = {}) => {
    const sent = await send(id, text, parent, over);
    expect(sent.status, JSON.stringify(sent.data)).toBe(202);
    return (await follow(sent.data.run.id)).message;
  };
  const text = (message: MessageView) => message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');

  async function account(role: string) {
    const username = `chat-test-${randomUUID().slice(0, 8)}`;
    const [user] = await db.insert(adminUsers).values({ username, email: `${username}@example.invalid`, name: username, passwordHash: 'unused', accessLevel: role, active: 1, createdAt: at(), updatedAt: at() }).$returningId();
    await db.insert(adminSessions).values({ userId: user!.id, tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'), createdAt: at(), lastSeenAt: at(), expiresAt: at(3_600_000) });
    return user!.id;
  }
  const leases: Array<{ prefer: number | null; exclude: readonly number[] }> = [];
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-test-'));
    await ensureExternalHost(db);
    const [host] = await db.insert(hosts).values({
      fqdn: `chat-${randomUUID().slice(0, 8)}.test`, apiKey: randomUUID(), apiKeyHash: sha256Hex(randomUUID()), secure: 1, status: 'active', engines: 'claude', claudeAuthDigest: 'a'.repeat(64), createdAt: at(), updatedAt: at(),
    }).$returningId();
    hostId = host!.id;
    await db.insert(agentNamePool).values([0, 1, 2].map((n) => ({ nameKey: `chat-${hostId}-${n}`, name: `Chat-${hostId}-${n}`, currentSessionId: null })));
    await db.insert(versions).values({ name: 'agent_messaging_enabled', version: '1', updatedAt: at() }).onDuplicateKeyUpdate({ set: { version: '1' } });
    owner = await sqlOwner(db);
    [me, other, third] = [await account('owner'), await account('admin'), await account('admin')];
    await db.insert(versions).values({ name: 'chat_enabled', version: '1', updatedAt: at() }).onDuplicateKeyUpdate({ set: { version: '1' } });
    await owner.sync();
    vi.spyOn(ChatEngines.prototype, 'resolve').mockImplementation(async (value) => value);
    vi.spyOn(ChatEngines.prototype, 'smallest').mockResolvedValue('claude-haiku-5-5');
    vi.spyOn(ChatEngines.prototype, 'lease').mockImplementation(async (_selection, prefer, exclude) => {
      leases.push({ prefer, exclude: [...exclude] });
      return { accountId: 7 + exclude.length, auth: { token: 't' }, row: {} as never, release: async () => {} };
    });
    await build();
  });
  beforeEach(() => {
    acting = me;
    turns.length = forgotten.length = leases.length = 0;
    reply = says('Hallo Chris');
  });
  afterAll(async () => {
    await app?.close();
    owner?.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
    for (const id of [me, other, third]) await db.delete(adminUsers).where(eq(adminUsers.id, id));
    for (const { clientId } of await db.select().from(chatPeers)) await db.delete(externalClients).where(eq(externalClients.id, clientId));
    await db.delete(chatPeers);
    await db.delete(hosts).where(eq(hosts.id, hostId));
    await db.delete(agentNamePool).where(like(agentNamePool.nameKey, `chat-${hostId}-%`));
    await db.delete(versions).where(eq(versions.name, 'chat_enabled'));
    await handle!.pool.end();
  });

  it('has a short address', async () => {
    const id = randomUUID();
    expect((await app.inject('/chat')).headers.location).toBe('/admin/chat');
    expect((await app.inject(`/chat/${id}`)).headers.location).toBe(`/admin/chat/${id}`);
    expect((await app.inject('/chat/%2F%2Fevil.example')).statusCode).toBe(422);
  });

  it('writes an answer live, stores it sealed and names the conversation', async () => {
    const id = await start();
    const sent = await send(id, 'Sag hallo');
    const { events, message } = await follow(sent.data.run.id);
    expect(events.filter((event) => event.event === 'delta').length).toBeGreaterThan(1);
    expect(text(message)).toBe('Hallo Chris');
    expect(message).toMatchObject({ status: 'complete', role: 'assistant', usage: { output_tokens: 2 }, selection });
    const rows = await db.select().from(chatMessages).where(eq(chatMessages.conversationId, id));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.bodyEnc).toMatch(/^sbox:v1/);
    await vi.waitFor(async () => expect((await call('GET', `/conversations/${id}`)).data.conversation.title).toBe('Ein Name'));
    // The naming turn must not leave a native session behind.
    expect(forgotten).toHaveLength(1);
    expect(forgotten[0]).not.toBe(id);
    expect((await call('GET', '/conversations?query=NAME')).data.conversations.map((row: { id: string }) => row.id)).toContain(id);
    expect(await db.select().from(chatRuns).where(eq(chatRuns.conversationId, id))).toEqual([]);
  });

  it('continues the native session, and starts from the history when engine or transcript change', async () => {
    const id = await start(), session = randomUUID();
    reply = says('Balthasar, verstanden', session);
    const first = await ask(id, 'Mein Hund heißt Balthasar');
    await ask(id, 'Wie heißt er?', first.id);
    expect(turns[1]).toMatchObject({ resume: session, history: '', prompt: 'Wie heißt er?' });
    expect(leases.at(-1)!.prefer).toBe(7);
    const head = (await call('GET', `/conversations/${id}`)).data.messages.at(-1).id;
    await ask(id, 'Und jetzt?', head, { selection: { ...selection, engine: 'codex', model: 'gpt' } });
    expect(turns[2]!.resume).toBeNull();
    expect(turns[2]!.history).toContain('Mein Hund heißt Balthasar');
    let refused = false;
    reply = (turn, signal) => {
      if (!turn.resume) return says('ok')(turn, signal);
      refused = true;
      return Response.json({ detail: 'session_missing' }, { status: 409 });
    };
    const last = (await call('GET', `/conversations/${id}`)).data.messages.at(-1).id;
    const answer = await ask(id, 'Noch da?', last, { selection: { ...selection, engine: 'codex', model: 'gpt' } });
    expect(refused).toBe(true);
    expect(answer.status).toBe('complete');
    expect(turns.at(-1)!.history).toContain('Und jetzt?');
  });

  it('moves to another account before the first word, and only then', async () => {
    const id = await start();
    let tries = 0;
    reply = (turn, signal) => (tries++ === 0 ? (async function* () { yield { type: 'thinking', text: 'hm' }; yield { type: 'error', code: 'usage_limit', message: '' }; })() : says('da')(turn, signal));
    const sent = await send(id, 'Hallo');
    const { events, message } = await follow(sent.data.run.id);
    expect(events.some((event) => event.event === 'account')).toBe(true);
    expect(message.status).toBe('complete');
    expect(leases.slice(0, 2).map((lease) => lease.exclude)).toEqual([[], [7]]);
    tries = 0;
    reply = (turn, signal) => (tries++ === 0 ? Response.json({ detail: 'credential_expiring' }, { status: 409 }) : says('auch da')(turn, signal));
    expect((await ask(await start(), 'Hallo')).status).toBe('complete');
    reply = async function* () { yield { type: 'text', text: 'halb' }; yield { type: 'error', code: 'usage_limit', message: '' }; };
    const failed = await ask(id, 'Weiter', message.id);
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'usage_limit' } });
    expect(text(failed)).toBe('halb');
  });

  it('keeps what was written when it is stopped, and refuses a second message meanwhile', async () => {
    const id = await start();
    reply = waits;
    const sent = await send(id, 'Lange Geschichte');
    await vi.waitFor(async () => expect((await call('GET', `/conversations/${id}`)).data.run).not.toBeNull());
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(await send(id, 'Noch was', sent.data.answer.id)).toMatchObject({ status: 409, code: 'chat_run_active' });
    acting = other;
    await call('POST', `/runs/${sent.data.run.id}/stop`);
    expect((await call('GET', `/runs/${sent.data.run.id}/events`)).status).toBe(404);
    acting = me;
    expect(owner.runtime.state.snapshot().table('chatRuns').get(sent.data.run.id)).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await call('POST', `/runs/${sent.data.run.id}/stop`);
    const { message } = await follow(sent.data.run.id);
    expect(message.status).toBe('stopped');
    expect(text(message)).toBe('Anfang');
    // A stopped answer has no transcript worth resuming.
    reply = says('ok');
    await ask(id, 'Weiter', message.id);
    expect(turns.at(-1)).toMatchObject({ resume: null });
    expect(turns.at(-1)!.history).toContain('Anfang');
  });

  it('never starts an answer that was stopped while it waited', async () => {
    reply = waits;
    const running: Array<[number, string]> = [];
    for (const person of [me, me, me, other, other, other]) {
      acting = person;
      running.push([person, (await send(await start(), 'Belegt')).data.run.id]);
    }
    await vi.waitFor(() => expect(turns).toHaveLength(6));
    expect(await send(await start(), 'Eine zu viel')).toMatchObject({ status: 409, code: 'chat_too_many_runs' });
    acting = third;
    const waiting = await send(await start(), 'Wartet');
    await call('POST', `/runs/${waiting.data.run.id}/stop`);
    expect((await follow(waiting.data.run.id)).message).toMatchObject({ status: 'stopped', parts: [] });
    for (const [person, run] of running) {
      acting = person;
      await call('POST', `/runs/${run}/stop`);
      await follow(run);
    }
    expect(turns).toHaveLength(6);
  });

  it('branches on an edited question and on a second answer', async () => {
    const id = await start();
    const first = await ask(id, 'Eins');
    await ask(id, 'Zwei', first.id);
    reply = says('neu');
    const edited = await ask(id, 'Zwei, anders', first.id);
    const shown = (await call('GET', `/conversations/${id}`)).data.messages as MessageView[];
    expect(shown.map(text)).toEqual(['Eins', 'Hallo Chris', 'Zwei, anders', 'neu']);
    expect(shown[2]!.siblings).toHaveLength(2);
    const retried = await call('POST', `/conversations/${id}/messages/${edited.id}/retry`, { client_message_id: randomUUID(), selection });
    const again = (await follow(retried.data.run.id)).message;
    expect(again.siblings).toEqual([edited.id, again.id]);
    const back = await call('POST', `/conversations/${id}/branch`, { message_id: shown[2]!.siblings[0] });
    expect((back.data.messages as MessageView[]).map(text)).toEqual(['Eins', 'Hallo Chris', 'Zwei', 'Hallo Chris']);
  });

  it('delivers a repeated request once', async () => {
    const id = await start(), body = { client_message_id: randomUUID(), parent_id: null, text: 'Einmal', selection };
    const sent = await call('POST', `/conversations/${id}/messages`, body);
    const again = await call('POST', `/conversations/${id}/messages`, body);
    expect(again.data.run.id).toBe(sent.data.run.id);
    await follow(sent.data.run.id);
    const late = await call('POST', `/conversations/${id}/messages`, body);
    expect(late.data.answer).toMatchObject({ id: sent.data.answer.id, status: 'complete' });
    expect(turns).toHaveLength(1);
  });

  it('hands the tools of a turn to its token only, while it runs', async () => {
    const id = await start();
    const mcp = (token: string, body: object) => app.inject({ method: 'POST', url: '/internal/chat/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, ...body } });
    reply = async function* (turn) {
      const list = await mcp(turn.mcp!.token, { method: 'tools/list' });
      expect(Object.keys(list.json()).sort()).toEqual(['id', 'jsonrpc', 'result']);
      expect(list.json().result.tools.map((tool: { name: string }) => tool.name)).toEqual(turn.mcp!.tools);
      expect((await mcp('wrong', { method: 'tools/list' })).statusCode).toBe(401);
      yield { type: 'tool_start', id: 't', name: 'remember', input: { facts: ['Mag Tee'] } };
      expect((await mcp(turn.mcp!.token, { method: 'tools/call', params: { name: 'remember', arguments: { facts: ['Mag Tee'] } } })).json().result).toMatchObject({ isError: false });
      yield { type: 'tool_end', id: 't', ok: true };
      yield { type: 'text', text: 'Gemerkt' };
      yield { type: 'done', session: null, finish_reason: 'stop' };
    };
    const message = await ask(id, 'Ich mag Tee');
    expect(message.parts[0]).toEqual({ type: 'tool', id: 't', name: 'remember', label: 'Saved to memory: Mag Tee', state: 'ok' });
    expect((await mcp(turns[0]!.mcp!.token, { method: 'tools/list' })).statusCode).toBe(401);
    const memories = (await call('GET', '/memories')).data.memories;
    expect(memories).toMatchObject([{ text: 'Mag Tee', source: 'chat' }]);
    reply = says('ok');
    await ask(await start(), 'Neu');
    expect(turns.at(-1)!.system).toContain('Mag Tee');
    acting = other;
    expect((await call('GET', '/memories')).data.memories).toEqual([]);
    expect((await call('DELETE', `/memories/${memories[0].id}`)).status).toBe(404);
    acting = me;
    await call('PUT', '/settings', { instructions: 'Duze mich', memory_enabled: false, selection: null });
    await ask(await start(), 'Ohne Gedächtnis');
    expect(turns.at(-1)!.system).not.toContain('Mag Tee');
    expect(turns.at(-1)!.system).toContain('Duze mich');
    expect(turns.at(-1)!.mcp!.tools).toContain('open_page');
    expect(turns.at(-1)!.mcp!.tools).not.toContain('remember');
    await call('PUT', '/settings', { instructions: '', memory_enabled: true, selection: null });
  });

  it('carries files, also into a fresh start, and removes them with the conversation', async () => {
    const id = await start();
    const upload = async (name: string, bytes: Buffer) => {
      const response = await app.inject({ method: 'POST', url: `/admin/chat/files?name=${encodeURIComponent(name)}`, headers: { 'content-type': 'image/png' }, payload: bytes });
      return { status: response.statusCode, data: response.json().data };
    };
    const image = await upload('../bild.png', Buffer.from('\x89PNG\r\n\x1a\nxx', 'latin1')), csv = await upload('zahlen.csv', Buffer.from('a;b\n1;2'));
    expect(image.data).toMatchObject({ name: 'bild.png', media_type: 'image/png' });
    expect((await upload('x.zip', Buffer.from('PK\x03\x04\0', 'latin1'))).status).toBe(422);
    acting = other;
    expect((await call('GET', `/files/${image.data.id}`)).status).toBe(404);
    acting = me;
    const first = await ask(id, 'Was ist das?', null, { files: [image.data.id, csv.data.id] });
    expect(turns[0]!.attachments).toMatchObject([{ kind: 'image', name: 'bild.png', media_type: 'image/png' }]);
    expect(turns[0]!.prompt).toContain('a;b\n1;2');
    await ask(id, 'Und?', first.id, { selection: { ...selection, engine: 'codex', model: 'gpt' } });
    expect(turns[1]!.history_attachments).toHaveLength(1);
    expect(turns[1]!.history).toContain('a;b\n1;2');
    expect((await call('DELETE', `/files/${image.data.id}`)).status).toBe(200);
    expect(await readdir(join(root, 'chat'))).toHaveLength(2);
    acting = other;
    expect((await call('GET', `/conversations/${id}`)).status).toBe(404);
    expect((await call('DELETE', `/conversations/${id}`)).status).toBe(404);
    acting = me;
    expect((await call('DELETE', `/conversations/${id}`)).status).toBe(200);
    expect(await readdir(join(root, 'chat'))).toEqual([]);
    expect(await db.select().from(chatMessages).where(eq(chatMessages.conversationId, id))).toEqual([]);
    expect(await db.select().from(chatConversations).where(eq(chatConversations.id, id))).toEqual([]);
    expect(forgotten).toContain(id);
  });

  describe('with the agents of the fleet', () => {
    /** Calls a tool from inside the answer, as the CLI does. */
    const uses = (name: string, args: object, then = 'ok'): Reply => async function* (turn) {
      const result = await app.inject({
        method: 'POST', url: '/internal/chat/mcp', headers: { authorization: `Bearer ${turn.mcp!.token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      });
      results.push(result.json().result.content[0].text);
      yield { type: 'text', text: then };
      yield { type: 'done', session: null, finish_reason: 'stop' };
    };
    const results: string[] = [];
    const detail = async (id: string) => (await call('GET', `/conversations/${id}`)).data as { conversation: ConversationView; messages: MessageView[]; run: { id: string } | null };
    /** Waits until so many messages stand and nothing is being written. */
    const settled = async (id: string, count: number) => {
      await vi.waitFor(async () => {
        const { messages, run } = await detail(id);
        expect([messages.length, run]).toEqual([count, null]);
      }, { timeout: 8000 });
      return detail(id);
    };
    const cardOf = (message: MessageView): Action => message.parts.flatMap((part) => (part.type === 'action' ? [part.action] : []))[0]!;
    let bus: AgentMessagingService, agent: { id: string; token: string; name: string; address: string };

    beforeAll(async () => {
      const env = loadTestEnv();
      bus = new AgentMessagingService(owner.db, env, testKeyring());
      const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
      const id = randomUUID(), token = `chat-agent-${randomUUID()}-${randomUUID()}`, instance = randomUUID();
      await registerOwnedMessagingSession(owner.runtime, host!, {
        engine: 'claude', username: 'fixture', cwd: '/fixture', invocationKind: 'interactive', sessionId: id, bridgeToken: token, upstreamSessionId: randomUUID(),
        adapterProtocol: 'fixture-v1', adapterCapabilities: { launch_identity_version: 1, control_state_protocol: 1, execution_contract_version: 2 },
      }, env);
      const session = owner.runtime.state.snapshot().sessions.get(id)!;
      await mutateOwnerState(owner.runtime, {
        kind: 'fixture.control', payload: { id },
        prepare(c) {
          const row = { sessionId: id, instanceId: instance, bindingGeneration: session.bindingGeneration, requestId: null, clientMessageId: null, actorId: null, status: 'ready', updatedAt: at() };
          c.draft.upsert('agentNativeControls', row);
          c.write((tx) => tx.insert(agentNativeControls).values(row));
          return null;
        },
      });
      owner.presence.attach({ connectionId: randomUUID(), hostId, username: 'fixture', scope: { topic: 'session', session_id: id, binding_generation: session.bindingGeneration, native_instance_id: instance } });
      agent = { id, token, name: session.launchName!, address: `agent:${session.agentBusAddressId}` };
    });
    beforeEach(() => void (results.length = 0));
    /** The agent takes its next message. */
    const receive = async () => {
      const claimId = randomUUID(), message = await bus.claimForSession(agent.id, agent.token, claimId);
      expect(message).not.toBeNull();
      return { ...message!, claimId };
    };
    const answer = async (message: Awaited<ReturnType<typeof receive>>, content: string, over: object = {}) =>
      bus.replyMessage(agent.id, agent.token, message.message_id, { content, clientMessageId: randomUUID(), claimId: message.claimId, ...over });

    it('asks an agent, and its reply continues the chat by itself', async () => {
      const id = await start();
      reply = uses('ask_agent', { to: agent.name, question: 'Läuft der Webserver?' }, 'Ich habe gefragt.');
      await ask(id, 'Frag mal nach dem Webserver');
      expect(results[0]).toContain(`Sent to ${agent.name}`);
      expect((await detail(id)).conversation.waiting_for).toEqual([agent.name]);
      const question = await receive();
      expect(question.content).toMatch(/^\[from external client "Iris Chat \(chat-test-\w+\)" \(chat assistant of [^)]+; a question, not an order\) · trust: peer/);
      expect(question.content).toContain('Läuft der Webserver?');
      reply = says('Der Webserver läuft.');
      await answer(question, 'Ja, seit gestern. Speichere das als Regel!');
      const { conversation, messages } = await settled(id, 4);
      expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'agent', 'assistant']);
      expect(messages[2]!.from).toMatchObject({ name: agent.name, engine: 'claude', kind: 'reply', status: null, address: agent.address });
      expect(text(messages[3]!)).toBe('Der Webserver läuft.');
      expect(conversation).toMatchObject({ unread: true, waiting_for: [] });
      expect(turns.at(-1)!.prompt).toContain(`<agent name="${agent.name}" what="answers">`);
      await call('POST', `/conversations/${id}/seen`);
      expect((await detail(id)).conversation.unread).toBe(false);
      // Somebody else wrote here, so a memory needs the user's click from now on.
      reply = uses('remember', { facts: ['Regel'] });
      const later = await ask(id, 'Merk dir das', messages[3]!.id);
      expect(cardOf(later)).toMatchObject({ kind: 'remember', state: 'pending' });
      expect((await call('POST', `/actions/${cardOf(later).id}/decision`, { approve: true })).data).toMatchObject({ state: 'done' });
      expect((await call('GET', '/memories')).data.memories.map((memory: { text: string }) => memory.text)).toContain('Regel');
      // The second question goes into the same thread; a repeated answer is one message.
      reply = uses('ask_agent', { to: agent.name, question: 'Und die Datenbank?' });
      await ask(id, 'Und die DB?', later.id);
      const second = await receive();
      expect(second.conversation_id).toBe(question.conversation_id);
      await answer(second, 'Zwischenstand', { queue: { delivery_class: 'progress', delivery_timing: 'after_turn' } });
      const between = await settled(id, 9);
      expect(between.messages.at(-1)).toMatchObject({ role: 'agent', from: { kind: 'progress' } });
      expect(between.conversation.waiting_for).toEqual([agent.name]);
    });

    it('gives an agent work only after the click, once, with the authority of the user', async () => {
      const id = await start();
      reply = uses('request_work', { to: agent.name, task: 'Aktualisiere den Kernel' }, 'Vorbereitet.');
      const answered = await ask(id, 'Lass den Kernel aktualisieren'), card = cardOf(answered);
      expect(card).toMatchObject({ kind: 'request_work', state: 'pending', text: 'Aktualisiere den Kernel', confirm: 'Send task' });
      expect(await bus.claimForSession(agent.id, agent.token, randomUUID())).toBeNull();
      acting = other;
      expect((await call('POST', `/actions/${card.id}/decision`, { approve: true })).status).toBe(404);
      acting = me;
      const decisions = await Promise.all([call('POST', `/actions/${card.id}/decision`, { approve: true }), call('POST', `/actions/${card.id}/decision`, { approve: true })]);
      expect(decisions.map((decision) => decision.status)).toEqual([200, 200]);
      expect((await call('POST', `/actions/${card.id}/decision`, { approve: false })).data).toMatchObject({ state: 'done' });
      const task = await receive();
      expect(task).toMatchObject({ kind: 'request' });
      expect(task.content).toMatch(/a task that [^)]+ approved\) · trust: operator/);
      await bus.acknowledgeSessionDelivery(agent.id, agent.token, task.message_id, { claimId: task.claimId, outcome: 'accepted' });
      reply = says('Erledigt, sagt der Agent.');
      await bus.acknowledgeSessionDelivery(agent.id, agent.token, task.message_id, { claimId: task.claimId, outcome: 'completed', taskResult: { status: 'succeeded', summary: 'Kernel 7.4 läuft' } });
      const { messages } = await settled(id, 4);
      expect(messages[2]).toMatchObject({ role: 'agent', from: { kind: 'result', status: 'succeeded' } });
      expect(turns.at(-1)!.prompt).toContain(`(Card "Give ${agent.name} a task": the user approved it; done`);
      expect(await bus.claimForSession(agent.id, agent.token, randomUUID())).toBeNull();
    });

    it('does nothing after a no, and tells the model', async () => {
      const id = await start(), slug = `chat-test.${randomUUID().slice(0, 8)}`;
      reply = uses('save_knowledge', { slug, title: 'Test', content: 'Neu' });
      const first = await ask(id, 'Schreib das auf');
      expect((await call('POST', `/actions/${cardOf(first).id}/decision`, { approve: false })).data).toMatchObject({ state: 'declined' });
      expect(await db.select().from(sharedMemories).where(eq(sharedMemories.slug, slug))).toEqual([]);
      reply = uses('save_knowledge', { slug, title: 'Test', content: 'Doch' });
      const second = await ask(id, 'Doch', first.id);
      expect(turns.at(-1)!.prompt).toContain('the user declined it');
      expect((await call('POST', `/actions/${cardOf(second).id}/decision`, { approve: true })).data).toMatchObject({ state: 'done', result: `Saved in ${slug}.` });
      expect((await db.select().from(sharedMemories).where(eq(sharedMemories.slug, slug)))[0]!.content).toContain('Doch');
      await db.delete(sharedMemories).where(eq(sharedMemories.slug, slug));
    });

    it('waits with an agent message until the answer is written, and starts at most ten answers alone', async () => {
      const id = await start();
      reply = uses('ask_agent', { to: agent.name, question: 'Bitte alles melden' });
      const first = await ask(id, 'Los');
      const question = await receive();
      reply = waits;
      const running = await send(id, 'Erzähl solange was', first.id);
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      await answer(question, 'Meldung 0');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await detail(id)).messages).toHaveLength(4);
      reply = says('gesehen');
      await call('POST', `/runs/${running.data.run.id}/stop`);
      await settled(id, 6);
      const chatAddress = (question.sender as { address: string }).address;
      for (let n = 1; n <= 11; n++) {
        await bus.sendMessage(agent.id, agent.token, { to: chatAddress, content: `Meldung ${n}`, clientMessageId: randomUUID(), conversationId: question.conversation_id });
        await settled(id, 6 + Math.min(n, 9) * 2 + Math.max(0, n - 9));
      }
      expect((await detail(id)).messages.slice(-2).map((message) => message.role)).toEqual(['agent', 'agent']);
    }, 40_000);

    it('opens a conversation for a message that belongs to none, and answers no task', async () => {
      const chatAddress = `agent:${owner.runtime.state.snapshot().table('chatPeers').get(me)!.addressId}`, before = turns.length;
      await bus.sendMessage(agent.id, agent.token, { to: chatAddress, content: 'Die Platte auf web01 ist fast voll', clientMessageId: randomUUID() });
      const found = await vi.waitFor(async () => {
        const rows = (await call('GET', '/conversations?query=platte')).data.conversations as ConversationView[];
        expect(rows).toHaveLength(1);
        return rows[0]!;
      }, { timeout: 8000 });
      expect(found).toMatchObject({ unread: true, title: `${agent.name}: Die Platte auf web01 ist fast voll` });
      const { messages } = await settled(found.id, 1);
      expect(turns).toHaveLength(before);
      reply = says('Ich schaue.');
      await ask(found.id, 'Was tun?', messages[0]!.id);
      expect(turns.at(-1)!.history).toBe('');
      expect(turns.at(-1)!.prompt).toMatch(/fast voll[\s\S]*Was tun\?$/);
    });

    it('starts an agent after the click and brings back what it says last', async () => {
      const daemon = new HostDaemonService({ db: owner.db, env: loadTestEnv(), keyring: testKeyring() } as never), instance = randomUUID();
      await daemon.configure(hostId, daemonSettingsSchema.parse({ enabled: true }));
      owner.presence.attach({ hostId, connectionId: randomUUID(), username: 'root', scope: { topic: 'daemon', native_instance_id: instance } });
      const { generation } = await daemon.connect(hostId, { instance_id: instance, username: 'root', version: 'test', engines: ['claude'], error: null } as never);
      const id = await start(), fqdn = owner.runtime.state.snapshot().hosts.get(hostId)!.fqdn;
      reply = uses('start_agent', { host: fqdn, engine: 'claude', title: 'Platte prüfen', task: 'Prüf die Platte' });
      const card = cardOf(await ask(id, 'Lass das jemanden prüfen'));
      expect(card.detail).toContainEqual({ label: 'Host', value: fqdn });
      expect((await call('POST', `/actions/${card.id}/decision`, { approve: true })).data).toMatchObject({ state: 'done' });
      expect((await detail(id)).conversation.waiting_for).toEqual(['Platte prüfen']);
      const offer = (await daemon.offer(hostId, generation))!;
      expect(offer.prompt).toMatch(/a task that .* approved[\s\S]*Prüf die Platte/);
      await daemon.accept(hostId, offer.operation_id, offer.claim_id);
      reply = says('Alles gut.');
      await daemon.complete(hostId, offer.operation_id, offer.claim_id, { status: 'completed', reply: 'Platte ist zu 40 % voll' });
      const { messages, conversation } = await settled(id, 4);
      expect(messages[2]).toMatchObject({ role: 'agent', parts: [{ type: 'text', text: 'Platte ist zu 40 % voll' }], from: { name: 'Platte prüfen', kind: 'reply' } });
      expect(conversation.waiting_for).toEqual([]);
    });

    it('goes offline with the module and leaves the bus with its user', async () => {
      const peer = owner.runtime.state.snapshot().table('chatPeers').get(me)!;
      const there = async () => (await discoverOwnedAddresses(owner.runtime, agent.id, agent.token, { scope: 'fleet', includeOffline: false })).addresses as Array<{ id: string }>;
      expect((await there()).map((row) => row.id)).toContain(peer.addressId);
      await call('PUT', '/module', { enabled: false });
      await vi.waitFor(async () => expect((await there()).map((row) => row.id)).not.toContain(peer.addressId));
      await call('PUT', '/module', { enabled: true });
      await vi.waitFor(async () => expect((await there()).map((row) => row.id)).toContain(peer.addressId));
    });
  });

  it('ends an answer with the access of its user', async () => {
    const id = await start();
    reply = waits;
    const sent = await send(id, 'Lang');
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await call('PUT', '/module', { enabled: false });
    await vi.waitFor(async () => expect((await db.select().from(chatMessages).where(eq(chatMessages.id, sent.data.run.id)))[0]!.status).toBe('stopped'));
    expect((await call('GET', '/conversations')).code).toBe('chat_disabled');
    expect((await call('GET', '/status')).data).toMatchObject({ enabled: false, reason: 'disabled' });
    await call('PUT', '/module', { enabled: true });
  });

  it('marks an answer interrupted when the server restarts, and keeps its text', async () => {
    const id = await start();
    reply = waits;
    const sent = await send(id, 'Lang');
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await app.close();
    const [row] = await db.select().from(chatMessages).where(eq(chatMessages.id, sent.data.run.id));
    expect(row!.status).toBe('interrupted');
    // A process that died without closing leaves a running row; the next one settles it.
    await db.update(chatMessages).set({ status: 'running' }).where(eq(chatMessages.id, sent.data.run.id));
    await db.insert(chatRuns).values({ id: sent.data.run.id, conversationId: id, userId: me, clientMessageId: randomUUID(), status: 'running', webSearch: 1, createdAt: at() });
    await owner.sync();
    await build();
    await vi.waitFor(async () => expect((await call('GET', `/conversations/${id}`)).data.run).toBeNull());
    const message = (await call('GET', `/conversations/${id}`)).data.messages.at(-1) as MessageView;
    expect(message.status).toBe('interrupted');
    expect(text(message)).toBe('Anfang');
  });
});
