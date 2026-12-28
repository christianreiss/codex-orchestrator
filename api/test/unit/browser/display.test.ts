import type { AddressInfo } from 'node:net';
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { adminSessions, adminUsers } from '../../../src/db/schema.js';
import { registerBrowserDisplay } from '../../../src/routes/admin/browser/display.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { sha256Hex } from '../../../src/security/hash.js';
import type { BrowserService } from '../../../src/services/browser.js';
import { asDatabase, createDbFake, type DbFake } from '../../helpers/db-fake.js';

const at = '2026-01-01T00:00:00Z';
const user = (accessLevel: string) => ({ id: 1, name: 'Ada', username: 'ada', email: 'ada@example.org', accessLevel, active: 1, passwordHash: '', createdAt: at, updatedAt: at });
const session = { id: 1, userId: 1, tokenHash: sha256Hex('cookie'), expiresAt: '2099-01-01T00:00:00Z', createdAt: at, updatedAt: at, lastSeenAt: at };

describe('the browser screen in the console', () => {
  let app: FastifyInstance;
  let neo: WebSocketServer;
  let db: DbFake;
  let open: () => Promise<WebSocket>;
  const neoUrl = () => `ws://127.0.0.1:${(neo.address() as AddressInfo).port}`;

  async function start(accessLevel = 'owner') {
    db = createDbFake(new Map<unknown, never[]>([[adminUsers, [user(accessLevel)] as never[]], [adminSessions, [session] as never[]]]));
    app = Fastify();
    await app.register(cookie);
    app.decorate('requireAdmin', async (req: { admin?: unknown }) => { req.admin = { user: { id: 1 } }; });
    const browser = { openDisplay: () => open() } as unknown as BrowserService;
    await registerBrowserDisplay(app, { db: asDatabase(db), env: { ADMIN_SESSION_COOKIE: 'sid', PUBLIC_BASE_URL: 'https://iris.example.org' } } as unknown as RouteContext, browser);
    await app.listen({ port: 0, host: '127.0.0.1' });
  }
  const connect = (origin = 'https://iris.example.org') =>
    new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/admin/browser/display?mode=control`, 'binary', { headers: { cookie: 'sid=cookie', origin } });
  const closed = (socket: WebSocket) => new Promise<number>((resolve) => { socket.on('close', resolve); socket.on('error', () => {}); });

  beforeEach(async () => {
    neo = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => neo.once('listening', resolve));
    neo.on('connection', (socket) => { socket.send(Buffer.from('RFB 003.008\n')); socket.on('message', (data) => socket.send(data)); });
    open = async () => new WebSocket(neoUrl());
  });
  afterEach(async () => {
    await app?.close();
    for (const client of neo.clients) client.terminate();
    await new Promise((resolve) => neo.close(resolve));
  });

  it('passes frames both ways and hands Neo\'s "given back" on', async () => {
    await start();
    const socket = connect();
    const frames: string[] = [];
    await new Promise<void>((resolve) => socket.on('message', (data) => { frames.push(data.toString()); if (frames.length === 1) socket.send(Buffer.from('key')); else resolve(); }));
    expect(frames).toEqual(['RFB 003.008\n', 'key']);
    const end = closed(socket);
    for (const client of neo.clients) client.close(4002, 'released');
    expect(await end).toBe(4002);
  });

  it('survives a console that leaves while the browser is still being reached', async () => {
    await start();
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { reached = resolve; });
    let upstream: WebSocket | undefined;
    open = async () => { await gate; return (upstream = new WebSocket(neoUrl())); };
    const socket = connect();
    await new Promise((resolve) => socket.once('open', resolve));
    const end = closed(socket);
    socket.close();
    await end;
    // Ending a socket that still connects emits an error; unheard it would end the whole API.
    reached();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(upstream!.listenerCount('error')).toBeGreaterThan(0);
    expect(upstream!.readyState).toBe(WebSocket.CLOSED);
  });

  it('refuses another origin and a role without browser.control', async () => {
    await start();
    expect(await new Promise((resolve) => { const socket = connect('https://evil.example'); socket.on('unexpected-response', (_req, res) => resolve(res.statusCode)); socket.on('error', () => {}); })).toBe(403);
    await app.close();
    await start('viewer');
    expect(await closed(connect())).toBe(4001);
  });

  it('says so when the browser cannot be reached', async () => {
    await start();
    open = async () => { throw new Error('down'); };
    expect(await closed(connect())).toBe(1011);
  });
});
