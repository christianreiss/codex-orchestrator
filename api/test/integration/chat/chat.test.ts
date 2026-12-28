import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminSessions, adminUsers, chatConversations, chatMessages, chatRuns, versions } from '../../../src/db/schema.js';
import { registerAdminChatRoutes } from '../../../src/routes/admin/chat/index.js';
import { ChatEngines } from '../../../src/services/chat/engines.js';
import type { MessageView } from '../../../src/services/chat/contracts.js';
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
  let owner: SqlOwner, app: FastifyInstance, root: string, me: number, other: number, third: number, acting: number;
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
    return { status: response.statusCode, data: (json.data ?? json) as any, code: json.code ?? json.error?.code };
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
      yield { type: 'tool_start', id: 't', name: 'remember', input: { text: 'Mag Tee' } };
      expect((await mcp(turn.mcp!.token, { method: 'tools/call', params: { name: 'remember', arguments: { text: 'Mag Tee' } } })).json().result).toMatchObject({ isError: false });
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
    expect(turns.at(-1)!.mcp!.tools).toEqual(['open_page']);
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
