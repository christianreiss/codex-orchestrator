/** Iris Chat through the door of the Android app (routes/companion/chat.ts): a paired device instead of a session. */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { adminEvents, adminUsers, chatPeers, companionDevices, externalClients, versions } from '../../../src/db/schema.js';
import { registerAdminChatRoutes } from '../../../src/routes/admin/chat/index.js';
import { APP_CHAT_ROUTES } from '../../../src/routes/companion/chat.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { sha256Hex } from '../../../src/security/hash.js';
import { ChatActions } from '../../../src/services/chat/actions.js';
import { ChatEngines } from '../../../src/services/chat/engines.js';
import { ChatSandbox } from '../../../src/services/chat/sandbox.js';
import type { MessageView } from '../../../src/services/chat/contracts.js';
import { CompanionDevices } from '../../../src/services/companion/devices.js';
import { FcmTransport } from '../../../src/services/companion/fcm.js';
import { ensureExternalHost } from '../../../src/ops/ensure-external-host.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();
const at = (ms = 0) => new Date(Date.now() + ms).toISOString();

describe.skipIf(!handle)('Iris Chat in the app (isolated MySQL)', () => {
  const db = handle ? handle.db : (undefined as never), keyring = testKeyring(), selection = { engine: 'claude', model: 'claude-sonnet-5-6', effort: null };
  let owner: SqlOwner, app: FastifyInstance, root: string, page: string, voice: Server, lines: WebSocketServer;
  let me: number, other: number, viewer: number, phone: Device, gone: Device, theirs: Device, watching: Device;
  /** The rest of each answer waits here for the test. */
  const held: Array<() => void> = [];
  let hear: (event: object) => void = () => {};
  const pushes: Array<Record<string, string>> = [], open: WebSocket[] = [], routes: string[] = [];
  interface Device { id: string; token: string }

  /** The sidecar says one word at once and the rest when the test lets it. */
  const runner = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.pathname === '/capabilities') return Response.json({ protocol: 1, engines: { claude: { available: true, images: true, documents: 'native', web_search: true, thinking: true, efforts: true } } });
    if (url.pathname.startsWith('/sessions/')) return Response.json({});
    const turn = JSON.parse(String(init.body)) as { system: string };
    const naming = turn.system.startsWith('You name'), rest = naming ? Promise.resolve() : new Promise<void>((resolve) => held.push(resolve));
    return new Response(new ReadableStream({
      async start(controller) {
        const line = (event: object) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
        line({ type: 'text', text: naming ? 'Ein Name' : 'Hallo' });
        await rest;
        line({ type: 'text', text: naming ? '' : ' Chris' });
        line({ type: 'done', session: null, finish_reason: 'stop' });
        controller.close();
      },
    }));
  }) as typeof fetch;

  const call = async (method: string, url: string, body?: unknown, device: Device | null = phone, headers: Record<string, string> = {}) => {
    const response = await app.inject({ method: method as 'GET', url: `/companion/v1/chat${url}`, headers: { ...(device ? { authorization: `Bearer ${device.token}` } : {}), ...headers }, ...(body === undefined ? {} : { payload: body as object }) });
    const json = response.json();
    return { status: response.statusCode, data: json.data ?? json, code: json.code ?? json.error?.code };
  };
  const start = async (device = phone) => {
    const id = randomUUID();
    expect((await call('POST', '/conversations', { id }, device)).status).toBe(200);
    return id;
  };
  const send = async (id: string) => {
    const sent = await call('POST', `/conversations/${id}/messages`, { client_message_id: randomUUID(), parent_id: null, text: 'Hallo?', selection });
    expect(sent.status, JSON.stringify(sent.data)).toBe(202);
    return sent.data.run.id as string;
  };
  /** Follows an answer over the network, as the app does. */
  const follow = async (run: string, device = phone, headers: Record<string, string> = {}) => {
    const abort = new AbortController(), response = await realFetch(`http://${page}/companion/v1/chat/runs/${run}/events`, { headers: { authorization: `Bearer ${device.token}`, ...headers }, signal: abort.signal });
    let seen = '';
    const ended = (async () => { for await (const part of response.body!) seen += Buffer.from(part).toString(); })().catch(() => {});
    return { status: response.status, seen: () => seen, ended, stop: () => abort.abort() };
  };
  const realFetch = globalThis.fetch;

  async function account(role: string): Promise<number> {
    const username = `chat-app-${randomUUID().slice(0, 8)}`;
    const [user] = await db.insert(adminUsers).values({ username, email: `${username}@example.invalid`, name: username, passwordHash: 'unused', accessLevel: role, active: 1, createdAt: at(), updatedAt: at() }).$returningId();
    return user!.id;
  }
  async function pair(userId: number, pushProtocol: number): Promise<Device> {
    const token = randomBytes(32).toString('hex'), id = randomUUID();
    await db.insert(companionDevices).values({ id, userId, name: 'Pixel', tokenHash: sha256Hex(token), eventCursor: 0, createdAt: at(), lastSeenAt: at(), expiresAt: '2099-01-01T00:00:00Z', fcmTokenEnc: encrypt(`fcm-${id}`, keyring), pushProtocol, notifications: 1 });
    return { id, token };
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-app-'));
    await ensureExternalHost(db);
    [me, other, viewer] = [await account('owner'), await account('admin'), await account('viewer')];
    [phone, gone, theirs, watching] = [await pair(me, 6), await pair(me, 5), await pair(other, 6), await pair(viewer, 6)];
    await db.insert(versions).values({ name: 'chat_enabled', version: '1', updatedAt: at() }).onDuplicateKeyUpdate({ set: { version: '1' } });
    owner = await sqlOwner(db);
    vi.spyOn(ChatSandbox.prototype, 'available').mockResolvedValue(false);
    vi.spyOn(ChatEngines.prototype, 'resolve').mockImplementation(async (value) => value);
    vi.spyOn(ChatEngines.prototype, 'smallest').mockResolvedValue('claude-haiku-5-5');
    vi.spyOn(ChatEngines.prototype, 'lease').mockResolvedValue({ accountId: 7, auth: { token: 't' }, row: {} as never, release: async () => {} });
    vi.spyOn(FcmTransport.prototype, 'send').mockImplementation(async (_token, data) => { pushes.push(data); return 'sent'; });
    vi.stubGlobal('fetch', runner);
    voice = createServer((_req, res) => res.end(JSON.stringify({ state: 'ready', bytes: 1, done: 1, error: '', voices: ['F2'] })));
    lines = new WebSocketServer({ server: voice, path: '/session' });
    lines.on('connection', (socket) => {
      hear = (event) => socket.send(JSON.stringify(event));
      hear({ type: 'ready' });
    });
    await new Promise<void>((resolve) => voice.listen(join(root, 'voice.sock'), resolve));
    app = await buildRouteApp();
    app.addHook('onRoute', (route) => { for (const method of [route.method].flat()) if (route.url.startsWith('/companion/') && method !== 'HEAD') routes.push(`${method} ${route.url.replace('/companion/v1/chat', '')}`); });
    await registerAdminChatRoutes(app, { db: owner.db, env: { ...loadTestEnv(), DATA_ROOT: root, CHAT_SANDBOX_SOCKET: join(root, 'sandbox.sock'), CHAT_VOICE_SOCKET: join(root, 'voice.sock'), CHAT_RUNNER_URL: 'http://runner', AUTH_RUNNER_SHARED_SECRET: 's', COMPANION_FIREBASE_PROJECT_ID: 'p', COMPANION_FIREBASE_CREDENTIAL_FILE: '/unused' }, keyring } as never);
    page = new URL(await app.listen({ port: 0, host: '127.0.0.1' })).host;
  });
  beforeEach(() => { pushes.length = 0; });
  afterEach(() => { for (const socket of open.splice(0)) socket.terminate(); });
  afterAll(async () => {
    lines?.close();
    await app?.close();
    voice?.close();
    owner?.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
    for (const { clientId } of await db.select().from(chatPeers).where(inArray(chatPeers.userId, [me, other, viewer]))) await db.delete(externalClients).where(eq(externalClients.id, clientId));
    await db.delete(chatPeers).where(inArray(chatPeers.userId, [me, other, viewer]));
    await db.delete(adminUsers).where(inArray(adminUsers.id, [me, other, viewer]));
    await db.delete(versions).where(eq(versions.name, 'chat_enabled'));
    await handle!.pool.end();
  });

  it('has every listed route of the console, the voice, and nothing else', async () => {
    expect([...routes].sort()).toEqual([...APP_CHAT_ROUTES, 'GET /voice/session'].sort());
    for (const path of ['/module', '/push']) expect((await app.inject({ url: `/companion/v1/chat${path}`, headers: { authorization: `Bearer ${phone.token}` } })).statusCode).toBe(404);
  });

  it('opens for a paired device whose user may chat, and only to their own conversations', async () => {
    expect((await call('GET', '/status', undefined, null)).code).toBe('device_required');
    expect((await call('GET', '/status', undefined, { id: '', token: 'f'.repeat(64) })).code).toBe('device_revoked');
    expect((await call('GET', '/status', undefined, watching)).code).toBe('capability_required');
    expect((await call('GET', '/status', undefined, phone, { origin: 'https://evil.example' })).code).toBe('native_only');
    expect((await call('GET', '/status')).data).toMatchObject({ enabled: true });
    const id = await start();
    expect((await call('PATCH', `/conversations/${id}`, { title: 'Einkauf' })).status).toBe(200);
    expect((await call('GET', `/conversations/${id}`)).data.conversation.title).toBe('Einkauf');
    expect((await call('GET', `/conversations/${id}`, undefined, theirs)).status).toBe(404);
    expect((await call('GET', '/conversations', undefined, theirs)).data.conversations).toEqual([]);
  });

  /** Writes the rest of the answer that waits. */
  const goOn = async () => {
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    held.shift()!();
  };

  it('streams an answer, also from where a lost connection stopped', async () => {
    const id = await start(), run = await send(id), lost = await follow(run);
    await vi.waitFor(() => expect(lost.seen()).toContain('Hallo'));
    // The phone lost its network and comes back: its old stream ends, the new one goes on behind the last event.
    const seen = await follow(run, phone, { 'last-event-id': '1' });
    await lost.ended;
    await goOn();
    await seen.ended;
    expect(lost.seen()).toMatch(/^id: 1$/m);
    expect(lost.seen()).not.toContain('event: done');
    expect(seen.seen()).not.toMatch(/^id: 1$/m);
    expect(seen.seen()).toContain('event: done');
    const { messages } = (await call('GET', `/conversations/${id}`)).data as { messages: MessageView[] };
    expect(messages.at(-1)!.parts).toEqual([{ type: 'text', text: 'Hallo Chris' }]);
    await call('POST', `/conversations/${id}/seen`);
  });

  it('tells the phones that know the chat, unless somebody says that they saw the end', async () => {
    const seen = await start(), followed = await follow(await send(seen));
    await goOn();
    await followed.ended;
    expect((await call('POST', `/conversations/${seen}/seen`)).status).toBe(200);

    // An open stream alone proves nothing: the phone may have no network, the tab may be hidden.
    const open = await start(), left = await follow(await send(open));
    await goOn();
    await left.ended;
    expect(pushes).toEqual([]);

    const alone = await start();
    await send(alone);
    await goOn();
    await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 8000 });
    // No word of the answer goes through Google, and nothing to the app that does not know the chat.
    expect(pushes).toEqual([alone, open].map((conversation) => ({ kind: 'chat', notification_id: expect.any(String), conversation_id: conversation, title: expect.any(String), event: 'answer', device_id: phone.id })));
    expect(JSON.stringify(pushes)).not.toContain('Hallo Chris');
  }, 20_000);

  it('repeats a push that ended unclearly under its number, and forgets an address Google does not know', async () => {
    const tell = async () => { await send(await start()); await goOn(); };
    vi.mocked(FcmTransport.prototype.send).mockImplementationOnce(async (_token, data) => { pushes.push(data); throw new Error('timeout'); });
    await tell();
    await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 5000 });
    expect(pushes[1]).toEqual(pushes[0]);
    const address = async () => (await db.select({ token: companionDevices.fcmTokenEnc }).from(companionDevices).where(eq(companionDevices.id, phone.id)))[0]!.token, before = await address();
    expect(before).not.toBeNull();
    vi.mocked(FcmTransport.prototype.send).mockImplementationOnce(async () => 'invalid');
    await tell();
    await vi.waitFor(async () => expect(await address()).toBeNull());
    await mutateOwnerState(owner.runtime, { kind: 'fixture.address', payload: {}, prepare: (c) => { stageUpdate(c, 'companionDevices', phone.id, { fcmTokenEnc: before }); return null; } });
  });

  it('takes a file, and says which device decided a card', async () => {
    const id = await start();
    const file = await app.inject({ method: 'POST', url: '/companion/v1/chat/files?name=plan.txt', headers: { authorization: `Bearer ${phone.token}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from('Milch') });
    expect(file.statusCode, file.body).toBe(200);
    expect((await app.inject({ url: `/companion/v1/chat/files/${file.json().data.id}`, headers: { authorization: `Bearer ${phone.token}` } })).body).toBe('Milch');
    expect((await call('GET', `/files/${file.json().data.id}`, undefined, theirs)).status).toBe(404);

    await send(id);
    await goOn();
    await vi.waitFor(async () => expect((await call('GET', `/conversations/${id}`)).data.run).toBeNull());
    const answer = (await call('GET', `/conversations/${id}`)).data.messages.at(-1).id as string;
    const card = await new ChatActions(db, keyring, owner.runtime).add({ id: answer, conversationId: id, userId: me }, { kind: 'remember_fleet', title: 'Remember', detail: [], text: 'x', confirm: 'Save', change: null, args: {} } as never);
    expect((await call('POST', `/actions/${card.id}/decision`, { approve: false }, theirs)).status).toBe(404);
    expect((await call('POST', `/actions/${card.id}/decision`, { approve: false })).data.state).toBe('declined');
    const [event] = await db.select().from(adminEvents).where(eq(adminEvents.type, 'chat.action')).orderBy(desc(adminEvents.id)).limit(1);
    expect(event!.payload).toMatchObject({ user_id: me, action_id: card.id, approved: false, device_id: phone.id });
  });

  it('closes with the module, except for the question whether it is open', async () => {
    const flag = (version: string) => mutateOwnerState(owner.runtime, { kind: 'fixture.flag', payload: { version }, prepare: (c) => { c.draft.upsert('versions', { name: 'chat_enabled', version, updatedAt: at() }); return null; } });
    const was = await db.select().from(versions).where(eq(versions.name, 'chat_enabled'));
    expect(was).toHaveLength(1);
    await flag('0');
    expect((await call('GET', '/status')).data).toMatchObject({ enabled: false });
    expect((await call('GET', '/conversations')).status).toBeGreaterThanOrEqual(400);
    await flag('1');
    expect((await call('GET', '/conversations')).status).toBe(200);
  });

  it('lets go of the stream and the microphone when the device is unpaired', async () => {
    const id = await start(gone), run = await send(id), seen = await follow(run, gone);
    await vi.waitFor(() => expect(seen.seen()).toContain('Hallo'));
    const socket = new WebSocket(`ws://${page}/companion/v1/chat/voice/session`, { headers: { authorization: `Bearer ${gone.token}` } });
    open.push(socket);
    const closed = new Promise<number>((resolve) => socket.on('close', resolve)), events: Array<{ type: string; text?: string }> = [];
    socket.on('message', (data: Buffer) => void events.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject));
    socket.send(JSON.stringify({ type: 'start', mode: 'dictate' }));
    await vi.waitFor(() => expect(events.map((event) => event.type)).toContain('ready'));
    hear({ type: 'heard', text: 'Liebe Anna,', final: true });
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'heard', text: 'Liebe Anna,' }));
    await new CompanionDevices({ db: owner.db, env: loadTestEnv(), keyring } as never).revoke(me, gone.id);
    expect(await closed).toBe(4001);
    held.shift()!();
    await seen.ended;
    expect(seen.seen()).not.toContain('event: done');
    expect((await call('GET', '/status', undefined, gone)).code).toBe('device_revoked');
  });

  it('refuses a voice without a device', async () => {
    const socket = new WebSocket(`ws://${page}/companion/v1/chat/voice/session`);
    open.push(socket);
    await expect(new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject))).rejects.toThrow('401');
  });
});
