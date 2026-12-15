import type { FastifyInstance } from 'fastify';
import type { Database } from '../../src/db/client.js';
import { adminPasskeys, adminSessions, adminUsers } from '../../src/db/schema.js';
import type { Env } from '../../src/env.js';
import { registerAdminAuthAndUsersRoutes } from '../../src/routes/admin-auth-users/index.js';
import { buildAppWithDb } from './build-app.js';
import { createDbFake } from './db-fake.js';
import { sha256Hex } from '../../src/security/hash.js';

type Row = Record<string, unknown>;

export interface AdminTestApp {
  app: FastifyInstance;
  env: Env;
  db: Database;
  /** The stored rows of one table. */
  rows<T extends { $inferSelect: object }>(table: T): T['$inferSelect'][];
  /** Stores rows behind the API's back, as if they were there at its start. */
  add<T extends { $inferInsert: object }>(table: T, row: T['$inferInsert']): number;
  /** An account; `owner` with the hash `h` unless said otherwise. Returns its id. */
  addUser(user?: Partial<typeof adminUsers.$inferInsert>): number;
  /** A passkey of that user. Returns the credential id. */
  addPasskey(userId: number, bytes?: number): string;
  /** A signed-in session of that user. Returns the cookie header. */
  addSession(userId: number): string;
}

/** The sign-in, setup and user routes with the production plugins, over an owner in memory. */
export async function buildAdminTestApp(envPatch: Partial<Env> = {}): Promise<AdminTestApp> {
  const fake = createDbFake();
  const db = fake as unknown as Database;
  const app = await buildAppWithDb(db, { env: { PUBLIC_BASE_URL: undefined, ...envPatch } });
  const { env, keyring } = app;
  await registerAdminAuthAndUsersRoutes(app, { db, env, keyring });

  const add = (table: unknown, row: object): number => {
    const stored = fake.tables.get(table) ?? [];
    // A table keyed by a string (companion devices, connector records) keeps it.
    const given = (row as Row).id;
    if (typeof given === 'string') {
      fake.tables.set(table, [...stored, { ...row }]);
      fake.syncOwner();
      return Number.NaN;
    }
    const id = Number(given ?? Math.max(0, ...stored.map((r) => Number(r.id))) + 1);
    fake.tables.set(table, [...stored, { ...row, id }]);
    fake.syncOwner();
    return id;
  };
  const now = () => new Date().toISOString();
  let tokens = 0;
  return {
    app,
    env,
    db,
    rows: (table) => (fake.tables.get(table) ?? []) as never,
    add,
    addUser: ({ username = 'owner', ...user } = {}) =>
      add(adminUsers, {
        name: username, username, email: `${username}@example.test`, passwordHash: 'h', accessLevel: 'owner',
        active: 1, lastLoginAt: null, createdAt: now(), updatedAt: now(), ...user,
      }),
    addPasskey(userId, bytes = 20) {
      const raw = Buffer.alloc(bytes, userId);
      const credentialId = raw.toString('base64url');
      add(adminPasskeys, {
        userId, credentialId, credentialIdHash: sha256Hex(raw), publicKeyPem: 'cose:test', coseAlg: -7, signCount: 0,
        name: 'key', transports: 'internal,hybrid', aaguid: null, createdAt: now(), lastUsedAt: null,
      });
      return credentialId;
    },
    addSession(userId) {
      const token = `test-token-${userId}-${++tokens}`;
      add(adminSessions, {
        userId, tokenHash: sha256Hex(token), ip: null, userAgent: null, createdAt: now(), lastSeenAt: now(),
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
      return `${env.ADMIN_SESSION_COOKIE}=${token}`;
    },
  };
}
