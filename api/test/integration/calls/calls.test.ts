/** Calls of agents end to end: MCP tools on one side, the app's socket on the other, the real portal between them. */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, asc, eq, inArray } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { adminUsers, agentBusAddresses, agentEvents, agentMessages, agentPrompts, agentSessions, companionDevices, hosts } from '../../../src/db/schema.js';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { registerCompanionCalls } from '../../../src/routes/companion/calls.js';
import { decrypt, encrypt } from '../../../src/security/secret-box.js';
import { createAgentPortalService } from '../../../src/services/agent-portal.js';
import { CallService, type CallReply } from '../../../src/services/calls/service.js';
import { CALLS_ENABLED_FLAG, callsAvailable, Ring } from '../../../src/services/calls/ring.js';
import { CompanionDevices } from '../../../src/services/companion/devices.js';
import { FcmSendError, FcmTransport } from '../../../src/services/companion/fcm.js';
import { SettingsService } from '../../../src/services/settings.js';
import { registerWebsocketTransport } from '../../../src/ws/transport.js';
import { sha256Hex } from '../../../src/security/hash.js';
import { nowIso } from '../../../src/util/timestamp.js';
import { connectNativeAgent } from '../../helpers/native-agent.js';
import { connectNative } from '../../helpers/native-session.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();
type Order = Record<string, unknown> & { type: string };

describe.skipIf(!handle)('calls of agents', { timeout: 60_000 }, () => {
  const db = handle ? handle.db : null!, unique = `calls-${randomUUID().slice(0, 8)}`, keyring = testKeyring();
  let root: string, owner: SqlOwner, env: ReturnType<typeof loadTestEnv>, settings: SettingsService;
  let voice: Server, lines: WebSocketServer, app: FastifyInstance, page: string, calls: CallService;
  let userId: number, hostId: number, agent: Awaited<ReturnType<typeof connectNativeAgent>>, other: typeof agent;
  const warnings: unknown[] = [], phones: Array<{ id: string; token: string }> = [], orders: Order[] = [], open: WebSocket[] = [], pushes: Array<Record<string, string>> = [];
  let lastWords: string | null = null, push: () => 'sent' | Error, hear: (event: object) => void = () => {}, heardSound = 0, activity = 'working';

  const words = (text: string) => hear({ type: 'heard', text, final: true });
  const start = (extra: object = {}, who = agent) => who.as(() => calls.start({ reason: 'Datenbank steht', text: 'Hier ist Karlotta. Die Datenbank steht. Soll ich sie neu starten?', request_id: randomUUID(), wait_seconds: 0, ...extra }, { id: hostId }));
  const say = (args: object = {}, who = agent) => who.as(() => calls.say({ wait_seconds: 0, ...args }, { id: hostId }));
  const api = (method: 'GET' | 'POST', url: string, phone = phones[0]!) => app.inject({ method, url: `/companion/v1/calls${url}`, headers: { authorization: `Bearer ${phone.token}` } });
  const kinds = () => pushes.map((data) => [data.kind, data.device_id]);
  const events = async (type: string) =>
    (await db.select().from(agentEvents).where(and(eq(agentEvents.sessionId, agent.sessionId), eq(agentEvents.eventType, type))).orderBy(asc(agentEvents.id)))
      .map((row) => JSON.parse(decrypt(row.payloadEnc!, keyring)) as Record<string, unknown>);

  const phone = async (id: string, device = phones[0]!, plays = true) => {
    const seen: Order[] = [], socket = new WebSocket(`ws://${page}/companion/v1/calls/${id}/audio`, { headers: { authorization: `Bearer ${device.token}` } });
    open.push(socket);
    const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
    socket.on('message', (data: Buffer, binary) => {
      if (binary) return void seen.push({ type: 'sound', bytes: data.length });
      const event = JSON.parse(data.toString()) as Order;
      seen.push(event);
      if (event.type === 'audio' && plays) socket.send(JSON.stringify({ type: 'played', id: event.id }));
    });
    await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject));
    const spoken = () => seen.filter((event) => event.type === 'audio').map((event) => event.text);
    return { socket, seen, closed, spoken, send: (order: object) => socket.send(JSON.stringify(order)), has: (type: string) => vi.waitFor(() => expect(seen.map((event) => event.type)).toContain(type)) };
  };
  const service = (limits = {}) => {
    const transport = Object.assign(new FcmTransport({ ...env, COMPANION_FIREBASE_PROJECT_ID: 'p', COMPANION_FIREBASE_CREDENTIAL_FILE: '/unused' }), {
      send: async (_token: string, data: Record<string, string>) => {
        const result = push();
        if (result !== 'sent') throw result;
        pushes.push(data);
        return result;
      },
    });
    const ctx = { db: owner.db, env, keyring }, portal = createAgentPortalService(owner.db, env, keyring);
    return new CallService(ctx, { ring: new Ring(ctx, transport), limits: { tick: 20, handOver: 60, ...limits }, portal: Object.assign(portal, { activityOf: () => activity }) });
  };
  const listen = async (limits = {}) => {
    calls = service(limits);
    calls.log = { warn: (...args: unknown[]) => void warnings.push(args), error: (...args: unknown[]) => void warnings.push(args) } as never;
    const devices = new CompanionDevices({ db: owner.db, env, keyring } as never);
    app = Fastify();
    await app.register(envelopePlugin);
    await registerWebsocketTransport(app);
    registerCompanionCalls(app, calls, (req, capability) => devices.authenticate(req.headers.authorization, capability));
    page = new URL(await app.listen({ port: 0, host: '127.0.0.1' })).host;
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'calls-'));
    env = { ...loadTestEnv(), CHAT_VOICE_SOCKET: join(root, 'voice.sock') };
    const now = nowIso();
    const [user] = await db.insert(adminUsers).values({ name: 'Chris', username: unique, email: `${unique}@example.test`, passwordHash: 'x', accessLevel: 'owner', active: 1, createdAt: now, updatedAt: now });
    userId = user.insertId;
    const [host] = await db.insert(hosts).values({ fqdn: `${unique}.example.test`, apiKey: randomBytes(32).toString('hex'), secure: 1, status: 'active', engines: 'claude', createdAt: now, updatedAt: now });
    hostId = host.insertId;
    for (const name of ['Pixel', 'Tablet']) {
      const token = randomBytes(32).toString('hex'), id = randomUUID();
      phones.push({ id, token });
      await db.insert(companionDevices).values({ id, userId, name, tokenHash: sha256Hex(token), eventCursor: 0, createdAt: now, lastSeenAt: now, expiresAt: '2099-01-01T00:00:00Z', fcmTokenEnc: encrypt(`fcm-${name}`, keyring), pushProtocol: 5, notifications: 1 });
    }
    owner = await sqlOwner(db);
    settings = new SettingsService(owner.db);
    await settings.set('agent_portal_enabled', '1');
    await settings.set('agent_messaging_enabled', '1');
    const join_ = { hostId, engine: 'claude', username: 'chris' };
    agent = await connectNativeAgent(db, owner, { ...join_, worktree: '/tmp/a' });
    other = await connectNativeAgent(db, owner, { ...join_, worktree: '/tmp/b' });
    await db.update(agentBusAddresses).set({ launchName: 'Karlotta' }).where(eq(agentBusAddresses.id, agent.addressId));
    await db.update(agentSessions).set({ relayEnabled: 1 }).where(eq(agentSessions.id, agent.sessionId));
    await owner.sync();
    await connectNative(owner, agent.sessionId);
    voice = createServer((_req, res) => res.end(JSON.stringify({ state: 'ready', bytes: 1, done: 1, error: '', voices: ['F2'] })));
    lines = new WebSocketServer({ server: voice, path: '/session' });
    lines.on('connection', (socket) => {
      hear = (event) => socket.send(JSON.stringify(event));
      hear({ type: 'ready' });
      socket.on('message', (data: Buffer, binary) => {
        if (binary) return void (heardSound += data.length);
        const order = JSON.parse(data.toString()) as Order;
        orders.push(order);
        if (order.type === 'finish') {
          if (lastWords) hear({ type: 'heard', text: lastWords, final: true });
          hear({ type: 'finished' });
        }
        if (order.type !== 'say') return;
        hear({ type: 'audio', id: order.id, rate: 22050 });
        socket.send(Buffer.from([1, 0, 2, 0]), { binary: true });
      });
    });
    await new Promise<void>((resolve) => voice.listen(join(root, 'voice.sock'), resolve));
  });
  beforeEach(async () => {
    push = () => 'sent';
    lastWords = null;
    activity = 'working';
    heardSound = 0;
    pushes.length = orders.length = warnings.length = 0;
    await listen();
  });
  afterEach(async () => {
    expect(warnings).toEqual([]);
    for (const socket of open.splice(0)) socket.terminate();
    await calls.close();
    await app.close();
    await db.delete(agentPrompts).where(eq(agentPrompts.sessionId, agent.sessionId));
    await db.delete(agentMessages).where(eq(agentMessages.sessionId, agent.sessionId));
    await db.delete(agentEvents).where(eq(agentEvents.sessionId, agent.sessionId));
    await owner.sync();
  });
  afterAll(async () => {
    lines.close();
    voice.closeAllConnections();
    await new Promise((resolve) => voice.close(resolve));
    const sessions = [agent.sessionId, other.sessionId];
    await db.delete(companionDevices).where(eq(companionDevices.userId, userId));
    await db.delete(agentBusAddresses).where(inArray(agentBusAddresses.currentSessionId, sessions));
    await db.delete(agentSessions).where(inArray(agentSessions.id, sessions));
    await db.delete(hosts).where(eq(hosts.id, hostId));
    await db.delete(adminUsers).where(eq(adminUsers.id, userId));
    await settings.delete('agent_messaging_enabled');
    await owner.close();
    await rm(root, { recursive: true, force: true });
  });

  it('rings every phone, talks back and forth and leaves the words in the chat', async () => {
    const ringing = await start();
    expect(ringing).toMatchObject({ state: 'ringing', heard: null });
    expect(pushes).toEqual(expect.arrayContaining(phones.map(({ id }) => expect.objectContaining({ kind: 'call', device_id: id, call_id: ringing.call_id, agent_name: 'Karlotta', reason: 'Datenbank steht', target_id: agent.sessionId }))));
    expect((await api('GET', '/current')).json()).toMatchObject({ call: { call_id: ringing.call_id, state: 'ringing', agent_name: 'Karlotta' } });

    const pixel = await phone(ringing.call_id);
    await vi.waitFor(() => expect(pixel.spoken()).toEqual(['Hier ist Karlotta.', 'Die Datenbank steht.', 'Soll ich sie neu starten?']));
    expect(pixel.seen[0]).toMatchObject({ type: 'call', agent: 'Karlotta', reason: 'Datenbank steht' });
    await pixel.has('end');
    // The other phone stops ringing.
    await vi.waitFor(() => expect(kinds()).toContainEqual(['call_ended', phones[1]!.id]));

    pixel.socket.send(Buffer.alloc(1024), { binary: true });
    await vi.waitFor(() => expect(heardSound).toBe(1024));
    const listening = say({ wait_seconds: 10 });
    await pixel.has('agent');
    words('Ja, aber erst ein Dump.');
    expect(await listening).toMatchObject({ state: 'open', heard: 'Ja, aber erst ein Dump.' });
    // The phone fell silent when the speech began; without this it would stay so.
    await pixel.has('hush');
    await vi.waitFor(() => expect(pixel.seen.filter((event) => event.type === 'agent').at(-1)).toMatchObject({ listens: false }));

    const done = await say({ text: 'Der Dump läuft. Bis später!', hang_up: true, wait_seconds: 10 });
    expect(done).toMatchObject({ state: 'ended', outcome: 'agent_hung_up' });
    expect(pixel.spoken().slice(-2)).toEqual(['Der Dump läuft.', 'Bis später!']);
    expect(await pixel.closed).toEqual({ code: 1000, reason: 'agent_hung_up' });
    const [message] = await events('assistant_message');
    expect(message!.text).toMatch(/^\*\*Anruf, 0:0\d min:\*\* Datenbank steht\n\n\*\*Karlotta:\*\* Hier ist Karlotta\./);
    expect(message!.text).toContain('**Chris:** Ja, aber erst ein Dump.');
    expect((await api('GET', '/current')).json()).toMatchObject({ call: null });
  });

  it('puts the question in the portal when nobody answers or somebody declines', async () => {
    await calls.close();
    await app.close();
    await listen({ ring: 80 });
    const missed = await start({ wait_seconds: 10 });
    expect(missed).toMatchObject({ state: 'ended', outcome: 'missed' });
    expect(missed.next).toContain('do not ask it again');
    expect((await events('waiting_input'))[0]).toMatchObject({ answer_mode: 'text', question: expect.stringMatching(/^Karlotta hat angerufen und dich nicht erreicht\.\n\n\*\*Datenbank steht\*\*/) });
    await vi.waitFor(() => expect(kinds().filter(([kind]) => kind === 'call_ended')).toHaveLength(2));

    await calls.close();
    await app.close();
    await listen({ gap: 0 });
    // The question from before is still open and stays the only one.
    const second = await start();
    expect((await api('POST', `/${second.call_id}/decline`)).json()).toMatchObject({ declined: true });
    const declined = await say();
    expect(declined).toMatchObject({ state: 'ended', outcome: 'declined' });
    expect(declined.next).not.toContain('do not ask it again');
    expect(await events('waiting_input')).toHaveLength(1);
  });

  it('tells the agent what was not heard, and takes a yes during its last sentence as the answer', async () => {
    const { call_id } = await start(), pixel = await phone(call_id, phones[0]!, false);
    await vi.waitFor(() => expect(pixel.spoken()).toHaveLength(3));
    // "Mhm" while there is more to come means: go on.
    words('Mhm.');
    await pixel.has('resume');
    words('Stopp, nicht neu starten!');
    await pixel.has('hush');
    expect(await say()).toMatchObject({ heard: 'Stopp, nicht neu starten!', not_heard: 'Hier ist Karlotta. Die Datenbank steht. Soll ich sie neu starten?' });
    await say({ text: 'Ich fahre sie nur im Lesemodus hoch.' });
    await vi.waitFor(() => expect(pixel.spoken()).toHaveLength(4));
    words('Ja.');
    expect(await say({ wait_seconds: 5 })).toMatchObject({ heard: 'Ja.' });
  });

  it('never hangs up over words the agent has not read', async () => {
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    words('Warte noch.');
    await pixel.has('heard');
    expect(await say({ text: 'Tschüss!', hang_up: true, wait_seconds: 5 })).toMatchObject({ state: 'open', heard: 'Warte noch.' });
    expect(pixel.spoken()).not.toContain('Tschüss!');
    pixel.send({ type: 'hangup' });
    expect(await pixel.closed).toEqual({ code: 1000, reason: 'operator_hung_up' });
    expect(await say()).toMatchObject({ state: 'ended', outcome: 'operator_hung_up' });
  });

  it('gives the call to one phone and gives it back after a gap in the network', async () => {
    const { call_id } = await start(), pixel = await phone(call_id, phones[0]!, false);
    await vi.waitFor(() => expect(pixel.spoken()).toHaveLength(3));
    expect(await (await phone(call_id, phones[1]!)).closed).toEqual({ code: 4003, reason: 'call_taken' });
    expect((await api('GET', '/current', phones[1]!)).json()).toMatchObject({ call: null });
    pixel.socket.terminate();
    await pixel.closed;
    // The sentences it had not played to the end come again.
    const back = await phone(call_id);
    await vi.waitFor(() => expect(back.spoken()).toEqual(['Hier ist Karlotta.', 'Die Datenbank steht.', 'Soll ich sie neu starten?']));
    await back.has('end');
    expect((await say()).state).toBe('open');
  });

  it('ends a call whose phone stays away, and lets the agent call again at once', async () => {
    await calls.close();
    await app.close();
    await listen({ lost: 60 });
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    pixel.socket.terminate();
    expect(await say({ wait_seconds: 10 })).toMatchObject({ state: 'ended', outcome: 'connection_lost' });
    expect((await start()).state).toBe('ringing');
  });

  it('hands words to an agent that has ended its turn, but not to one that works', async () => {
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    words('Bist du noch da?');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await db.select().from(agentMessages).where(eq(agentMessages.sessionId, agent.sessionId))).toHaveLength(0);
    activity = 'idle';
    const [message] = await vi.waitFor(async () => {
      const rows = await db.select().from(agentMessages).where(eq(agentMessages.sessionId, agent.sessionId));
      expect(rows).toHaveLength(1);
      return rows;
    });
    expect(decrypt(message!.contentEnc, keyring)).toBe('Bist du noch da?\n\n(Said on your phone call. The line is still open: answer with call_say.)');
    expect(await say()).toMatchObject({ state: 'open', heard: null });
  });

  it('still understands a sentence somebody hangs up in', async () => {
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    hear({ type: 'speech' });
    await pixel.has('speech');
    lastWords = 'Ja, starte sie neu.';
    pixel.send({ type: 'hangup' });
    pixel.socket.close();
    expect(await say({ wait_seconds: 5 })).toMatchObject({ state: 'ended', outcome: 'operator_hung_up', heard: 'Ja, starte sie neu.' });
    expect((await events('assistant_message'))[0]!.text).toContain('**Chris:** Ja, starte sie neu.');
  });

  it('hangs up after a cough, and not over a sentence', async () => {
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    hear({ type: 'speech' });
    await pixel.has('speech');
    const goodbye = say({ text: 'Bis später.', hang_up: true, wait_seconds: 5 });
    await vi.waitFor(() => expect(pixel.spoken()).toContain('Bis später.'));
    expect((await say()).state).toBe('open');
    hear({ type: 'nothing' });
    expect(await pixel.closed).toEqual({ code: 1000, reason: 'agent_hung_up' });
    // The later call took the place of the one that waited, which returns empty-handed.
    expect(await goodbye).toMatchObject({ heard: null });
  });

  it('gives words to the wait that is still there, not to one whose turn was cut off', async () => {
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    const cutOff = say({ wait_seconds: 20 });
    await pixel.has('agent');
    const next = say({ wait_seconds: 20 });
    expect(await cutOff).toMatchObject({ state: 'open', heard: null });
    words('Hallo?');
    expect(await next).toMatchObject({ heard: 'Hallo?' });
  });

  it('never answers an open question of the agent with words from the call', async () => {
    const portal = createAgentPortalService(owner.db, env, keyring), prompt = randomUUID();
    await portal.addAgentEvent(agent.sessionId, `bridge-${agent.sessionId}`, { clientEventId: randomUUID(), type: 'waiting_input', source: 'bridge', payload: { question: 'Plan A or B?', prompt_id: prompt, answer_mode: 'text' } }, hostId);
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    activity = 'idle';
    words('Ja, mach das.');
    await vi.waitFor(async () => expect(await db.select().from(agentMessages).where(eq(agentMessages.sessionId, agent.sessionId))).toMatchObject([{ kind: 'message', promptId: null }]));
    expect(owner.runtime.state.snapshot().table('agentPrompts').get(prompt)?.status).toBe('open');
  });

  it('keeps the words of an agent that was ended during the call', async () => {
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    words('Und jetzt?');
    await pixel.has('heard');
    const { status } = owner.runtime.state.snapshot().sessions.get(agent.sessionId)!;
    await db.update(agentSessions).set({ endedAt: nowIso(), status: 'completed', expiresAt: '2099-01-01T00:00:00Z' }).where(eq(agentSessions.id, agent.sessionId));
    await owner.sync();
    expect(await pixel.closed).toEqual({ code: 1000, reason: 'agent_silent' });
    await vi.waitFor(async () => expect((await events('assistant_message'))[0]?.text).toContain('Und jetzt?'));
    await db.update(agentSessions).set({ endedAt: null, status, expiresAt: null }).where(eq(agentSessions.id, agent.sessionId));
    await owner.sync();
  });

  it('cuts the line when the agent stays silent', async () => {
    await calls.close();
    await app.close();
    await listen({ silent: 150 });
    const { call_id } = await start(), pixel = await phone(call_id);
    expect(await pixel.closed).toEqual({ code: 1000, reason: 'agent_silent' });
  });

  it('allows one call at a time and one in ten minutes per agent', async () => {
    const id = randomUUID(), first = await start({ request_id: id });
    expect(first.call_id).toBe(id);
    expect((await start({ request_id: id })).call_id).toBe(id);
    expect(pushes).toHaveLength(2);
    await expect(start({ request_id: id }, other)).rejects.toMatchObject({ code: 'call_request_conflict' });
    await expect(start({}, other)).rejects.toMatchObject({ code: 'call_busy' });
    await expect(start()).rejects.toMatchObject({ code: 'call_busy' });
    await expect(say({}, other)).rejects.toMatchObject({ code: 'call_not_found' });
    expect(await say({ hang_up: true })).toMatchObject({ state: 'ended', outcome: 'agent_hung_up' });
    // Nobody was asked anything: the agent took it back itself.
    expect(await events('waiting_input')).toHaveLength(0);
    await expect(start()).rejects.toMatchObject({ code: 'call_too_soon' });
    expect((await start({}, other)).state).toBe('ringing');
  });

  it('says a repeated text once', async () => {
    const { call_id } = await start(), pixel = await phone(call_id), request_id = randomUUID();
    await pixel.has('end');
    const replies: CallReply[] = await Promise.all([say({ text: 'Einmal.', request_id }), say({ text: 'Einmal.', request_id })]);
    expect(replies[0]).toEqual(replies[1]);
    await vi.waitFor(() => expect(pixel.spoken().filter((text) => text === 'Einmal.')).toHaveLength(1));
  });

  it('refuses at once when no phone can be reached', async () => {
    push = () => new FcmSendError('no', true);
    await expect(start()).rejects.toMatchObject({ code: 'call_push_failed' });
    // Not known whether it arrived: it may be ringing. This is what `fetch` throws after its time.
    push = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    expect((await start()).state).toBe('ringing');
    await say({ hang_up: true });
  });

  it('is only for agents, for phones that may answer, and while it is switched on', async () => {
    await expect(calls.start({ reason: 'x', text: 'y', request_id: randomUUID() }, { id: hostId })).rejects.toMatchObject({ code: 'call_agent_required' });
    const snapshot = () => owner.runtime.state.snapshot();
    expect(callsAvailable(snapshot())).toBe(true);
    expect((await api('GET', '/current', { id: '', token: 'f'.repeat(64) })).statusCode).toBe(401);
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    await calls.setEnabled(false, userId);
    expect(await pixel.closed).toEqual({ code: 1000, reason: 'stopped' });
    expect(calls.available()).toBe(false);
    expect(await calls.view()).toEqual({ enabled: false, voice: 'ready', phones: 2 });
    await expect(start({}, other)).rejects.toMatchObject({ code: 'calls_disabled' });
    await settings.delete(CALLS_ENABLED_FLAG);
    // An older app is never rung, and without another phone agents do not even see the tools.
    await db.update(companionDevices).set({ pushProtocol: 4 }).where(eq(companionDevices.userId, userId));
    await owner.sync();
    expect(callsAvailable(snapshot())).toBe(false);
    await expect(start({}, other)).rejects.toMatchObject({ code: 'call_no_phone' });
    await db.update(companionDevices).set({ pushProtocol: 5 }).where(eq(companionDevices.userId, userId));
    await owner.sync();
  });

  it('ends the call of a phone that is removed while it talks', async () => {
    const { call_id } = await start(), pixel = await phone(call_id);
    await pixel.has('end');
    await db.update(companionDevices).set({ revokedAt: nowIso() }).where(eq(companionDevices.id, phones[0]!.id));
    await owner.sync();
    expect(await pixel.closed).toEqual({ code: 1000, reason: 'stopped' });
    await db.update(companionDevices).set({ revokedAt: null }).where(eq(companionDevices.id, phones[0]!.id));
    await owner.sync();
  });
});
