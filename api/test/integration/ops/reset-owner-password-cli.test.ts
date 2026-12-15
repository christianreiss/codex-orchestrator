import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { ControlPlaneOwnership } from '../../../src/control-plane/owner.js';
import {
  adminEvents,
  adminPasskeys,
  adminPasswordResets,
  adminSessions,
  adminUsers,
  companionDevices,
  companionPairings,
  connectorRecords,
} from '../../../src/db/schema.js';
import { verify as verifyPassword } from '../../../src/security/password.js';

/**
 * D-1: `bin/install.sh reset-owner-password` runs this tool in the API image.
 * It needs the database credentials of the server and refuses a running API.
 */
const config = readDbConfig();
let fixture: Awaited<ReturnType<typeof createIsolatedTestDb>>;
let environment: NodeJS.ProcessEnv;

beforeAll(async () => {
  if (!config) return;
  fixture = await createIsolatedTestDb('reset');
  environment = {
    ...process.env, DB_HOST: config.host, DB_PORT: String(config.port ?? 3306), DB_USERNAME: config.user, DB_PASSWORD: config.password,
    DB_DATABASE: fixture.database, ENCRYPTION_ACTIVE_KEY: randomBytes(32).toString('base64'),
  };
}, isolatedDbSetupTimeoutMs);
afterAll(async () => { await fixture?.close(); }, isolatedDbTeardownTimeoutMs);

const at = '2026-12-14T10:00:00.000Z';
async function seed(): Promise<void> {
  const { db } = fixture;
  for (const table of [companionDevices, companionPairings, connectorRecords, adminEvents, adminPasskeys, adminPasswordResets, adminSessions, adminUsers]) await db.delete(table);
  const user = (id: number, username: string, accessLevel: string) =>
    ({ id, name: username, username, email: `${username}@example.org`, passwordHash: 'old', accessLevel, active: 1, createdAt: at, updatedAt: at });
  await db.insert(adminUsers).values([user(1, 'ada', 'owner'), user(2, 'bob', 'operator')]);
  await db.insert(adminPasskeys).values({ userId: 1, credentialId: 'cred', credentialIdHash: 'a'.repeat(64), publicKeyPem: 'pem', coseAlg: -7, createdAt: at });
  await db.insert(adminSessions).values({ userId: 1, tokenHash: 'b'.repeat(64), createdAt: at, lastSeenAt: at, expiresAt: '2099-01-01T00:00:00.000Z' });
  await db.insert(adminPasswordResets).values({ userId: 1, tokenHash: 'c'.repeat(64), expiresAt: '2099-01-01T00:00:00.000Z', createdAt: at });
  const device = (id: string, userId: number) => ({ id, userId, name: id, tokenHash: id.padEnd(64, '0'), fcmTokenEnc: 'sbox', createdAt: at, lastSeenAt: at, expiresAt: '2099-01-01T00:00:00.000Z' });
  await db.insert(companionDevices).values([device('d1', 1), device('d2', 2)]);
  await db.insert(companionPairings).values({ tokenHash: 'e'.repeat(64), userId: 1, expiresAt: '2099-01-01T00:00:00.000Z' });
  const grant = (id: string, userId: number) => ({ id: `grant:${id}`, kind: 'grant', bodyJson: JSON.stringify({ id, userId }), createdAt: at });
  await db.insert(connectorRecords).values([grant('g1', 1), grant('g2', 2)]);
}

function run(password: string, ...args: string[]) {
  return new Promise<{ code: number; stdout: string; error: string }>((resolve) => {
    const child = execFile(process.execPath, ['--import', 'tsx', 'src/ops/reset-owner-password.ts', ...args], { env: environment },
      (failure, stdout, stderr) => resolve({ code: failure ? Number(failure.code) : 0, stdout, error: stderr }));
    child.stdin!.end(`${password}\n`);
  });
}

beforeEach(async () => { if (config) await seed(); });

it.skipIf(!config)('resets the owner like a consumed reset link: new password, no passkeys, sessions or open links', async () => {
  const result = await run('a-new-password-1234');
  expect(result).toMatchObject({ code: 0 });
  expect(JSON.parse(result.stdout)).toEqual({ ok: true, username: 'ada', passkeys_removed: 1, sessions_ended: 1 });
  const [owner] = await fixture.db.select().from(adminUsers).where(eq(adminUsers.id, 1));
  expect((await verifyPassword(owner!.passwordHash, 'a-new-password-1234')).ok).toBe(true);
  expect(await fixture.db.select().from(adminPasskeys)).toEqual([]);
  expect(await fixture.db.select().from(adminSessions)).toEqual([]);
  expect((await fixture.db.select().from(adminPasswordResets))[0]?.usedAt).not.toBeNull();
  expect((await fixture.db.select().from(adminEvents)).map((e) => e.type)).toEqual(['admin.auth.password.reset']);
  // Paired phones, open pairing codes and connector grants of the owner end with it.
  const devices = await fixture.db.select().from(companionDevices);
  expect(devices.find((d) => d.id === 'd1')).toMatchObject({ revokedAt: expect.any(String), fcmTokenEnc: null });
  expect(await fixture.db.select().from(companionPairings)).toEqual([]);
  expect((await fixture.db.select().from(connectorRecords)).map((r) => r.id)).toEqual(['grant:g2']);
  // The operator account is untouched.
  expect((await fixture.db.select().from(adminUsers).where(eq(adminUsers.id, 2)))[0]?.passwordHash).toBe('old');
  expect(devices.find((d) => d.id === 'd2')).toMatchObject({ revokedAt: null });
}, 120_000);

it.skipIf(!config)('refuses while the API owns the database', async () => {
  const owner = new ControlPlaneOwnership(fixture.pool, fixture.database);
  await owner.acquire();
  try {
    const result = await run('a-new-password-1234');
    expect(result.code).not.toBe(0);
    expect(result.error).toContain('Another control-plane owner');
  } finally {
    await owner.close();
  }
  expect((await fixture.db.select().from(adminUsers).where(eq(adminUsers.id, 1)))[0]?.passwordHash).toBe('old');
}, 120_000);

it.skipIf(!config)('refuses a non-owner, an unknown name and a short password', async () => {
  expect((await run('a-new-password-1234', '--user', 'bob')).error).toContain('no active owner is named "bob"');
  expect((await run('short')).error).toContain('at least 12');
  expect((await run('a-new-password-1234', '--password', 'x')).error).toContain('usage');
  expect((await fixture.db.select().from(adminUsers).where(eq(adminUsers.id, 1)))[0]?.passwordHash).toBe('old');
}, 120_000);

it.skipIf(!config)('asks which owner when there are several', async () => {
  await fixture.db.insert(adminUsers).values({ id: 3, name: 'cy', username: 'cy', email: 'cy@example.org', passwordHash: 'old', accessLevel: 'owner', active: 1, createdAt: at, updatedAt: at });
  expect((await run('a-new-password-1234')).error).toContain('name one with --user');
  expect(await run('a-new-password-1234', '--user', 'CY')).toMatchObject({ code: 0 });
  expect((await fixture.db.select().from(adminUsers).where(eq(adminUsers.id, 1)))[0]?.passwordHash).toBe('old');
}, 120_000);
