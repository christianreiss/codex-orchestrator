import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { makeClientIpPlugin } from '../../../src/http/plugins/client-ip.js';
import { installOwnerResponseBoundary } from '../../../src/http/plugins/owner-response.js';
import { withOwnerRequestScope } from '../../../src/control-plane/state/runtime.js';
import { ConnectionPresence, bindOwnerPresence } from '../../../src/control-plane/presence.js';
import { registerAdminAuthRoutes } from '../../../src/routes/admin/auth/index.js';
import { hash } from '../../../src/security/password.js';
import { logs } from '../../../src/db/schema.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';

/** The routes on the owner runtime, as production runs them. */
const PASSWORD = 'password-long-enough';
let app: FastifyInstance | undefined;
let memory: MemoryOwner | undefined;

afterEach(async () => {
  await app?.close();
  memory?.close();
  app = memory = undefined;
});

async function build() {
  const at = new Date().toISOString();
  memory = memoryOwner({
    adminUsers: [{
      id: 1, name: 'Owner', username: 'owner', email: 'owner@example.test', passwordHash: await hash(PASSWORD),
      accessLevel: 'owner', active: 1, lastLoginAt: null, createdAt: at, updatedAt: at,
    }],
  });
  bindOwnerPresence(memory.owner, new ConnectionPresence((error) => { throw error; }));
  const env = loadTestEnv();
  app = Fastify({ logger: false });
  app.addHook('onRequest', (_req, _reply, done) => withOwnerRequestScope(done));
  installOwnerResponseBoundary(app, memory.owner);
  await app.register(cookie);
  await app.register(envelopePlugin);
  await app.register(makeClientIpPlugin(env));
  app.decorate('requireAdmin', async () => undefined);
  await registerAdminAuthRoutes(app, { db: memory.db, env, keyring: testKeyring() });
  await app.ready();
}

const post = (url: string, payload: object, remoteAddress = '198.51.100.7') =>
  app!.inject({ method: 'POST', url: `/admin/auth/${url}`, payload, remoteAddress });

it('limits and logs failed sign-ins and lets another address in', async () => {
  await build();
  for (let i = 0; i < 10; i++) expect((await post('login', { username: 'owner', password: 'wrong-password' })).statusCode).toBe(401);
  expect((await post('login', { username: 'owner', password: PASSWORD })).statusCode).toBe(429);
  expect((await post('login', { username: 'owner', password: PASSWORD }, '203.0.113.5')).statusCode).toBe(200);
  await vi.waitFor(() => expect(persisted(memory!.fake, logs).filter((row) => row.action === 'admin.login_failed')).toHaveLength(11));
  expect(JSON.parse(String(persisted(memory!.fake, logs)[0]!.details))).toMatchObject({ username: 'owner', ip: '198.51.100.7' });
});

it('stores the reset and its mail after answering', async () => {
  await build();
  const answer = await post('password/request', { username: 'owner' });
  expect([answer.statusCode, answer.json()]).toEqual([200, expect.objectContaining({ delivered: true })]);
  await vi.waitFor(() => expect(memory!.state.snapshot().table('adminPasswordResets').size).toBe(1));
  expect(memory!.state.snapshot().table('controlPlaneOutbox').all().map((row) => row.kind)).toEqual(['admin.password.reset.email']);
});
