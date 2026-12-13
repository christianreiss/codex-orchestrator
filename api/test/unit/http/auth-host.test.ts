import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { makeAuthHostPlugin } from '../../../src/http/plugins/auth-host.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { loadTestEnv } from '../../helpers/test-keyring.js';
import { hosts as hostsTable, type Host } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { ApiError, UnauthorizedError } from '../../../src/http/errors.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';

/**
 * `requireHost` is the trust boundary in front of every wrapper-facing route:
 * which row a presented key resolves to, and whether a resolved host is allowed
 * through, decides who can read and write another machine's auth material. Both
 * halves are pinned here -- including hosts from before the hash column, whose
 * plaintext `api_key` the owner keeps only as a digest.
 */

function hostRow(overrides: Partial<Host> = {}): Host {
  return storedRow(hostsTable, {
    id: 7,
    fqdn: 'worker.example.com',
    apiKey: 'sk-codex-some-other-host',
    secure: 1,
    ...overrides,
  });
}

interface Probe {
  app: FastifyInstance;
  db: ReturnType<typeof createDbFake>;
  /** Errors escaping `requireHost`, captured so `instanceof` stays assertable. */
  errors: unknown[];
}

async function buildProbe(rows: Host[]): Promise<Probe> {
  const tables = new Map<unknown, Record<string, unknown>[]>();
  tables.set(hostsTable, rows as unknown as Record<string, unknown>[]);
  const db = createDbFake(tables);
  const errors: unknown[] = [];

  const app = Fastify({ logger: false });
  await app.register(makeAuthHostPlugin(db as unknown as Database, loadTestEnv()));
  // resolveHostFromKey has no gate of its own -- it only answers "which row?".
  app.get('/resolve', async (req) => ({ id: (await app.resolveHostFromKey(req))?.id ?? null }));
  app.get('/probe', { preHandler: app.requireHost }, async (req) => ({
    id: req.authHost?.id ?? null,
  }));
  app.setErrorHandler(async (err, _req, reply) => {
    errors.push(err);
    const status = err instanceof ApiError ? err.status : 500;
    const code = err instanceof ApiError ? err.code : 'unhandled';
    return reply.code(status).send({ code });
  });
  await app.ready();
  return { app, errors, db };
}

async function resolvedId(
  app: FastifyInstance,
  headers: Record<string, string> = {},
): Promise<number | null> {
  const res = await app.inject({ method: 'GET', url: '/resolve', headers });
  expect(res.statusCode).toBe(200);
  return (res.json() as { id: number | null }).id;
}

async function probe(
  app: FastifyInstance,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; body: { id?: number | null; code?: string } }> {
  const res = await app.inject({ method: 'GET', url: '/probe', headers });
  return { statusCode: res.statusCode, body: res.json() as { id?: number | null; code?: string } };
}

const KEY = 'sk-codex-live-key';

describe('auth-host key resolution', () => {
  it('reads no table to admit a host with a recent contact', async () => {
    const { app, db } = await buildProbe([hostRow({ apiKeyHash: hashApiKey(KEY), lastContactAt: new Date().toISOString() })]);
    const select = vi.spyOn(db, 'select');
    try {
      expect((await probe(app, { 'x-api-key': KEY })).statusCode).toBe(200);
      expect(select).not.toHaveBeenCalled();
      expect(db.updates).toEqual([]);
    } finally { select.mockRestore(); await app.close(); }
  });
  it('resolves a host by api_key_hash and populates req.authHost', async () => {
    const { app } = await buildProbe([hostRow({ apiKeyHash: hashApiKey(KEY) })]);

    expect(await resolvedId(app, { 'x-api-key': KEY })).toBe(7);
    expect(await probe(app, { 'x-api-key': KEY })).toEqual({ statusCode: 200, body: { id: 7 } });
    await app.close();
  });

  it('accepts the same key as a bearer token or an x-api-key header', async () => {
    const { app } = await buildProbe([hostRow({ apiKeyHash: hashApiKey(KEY) })]);

    expect((await probe(app, { authorization: `Bearer ${KEY}` })).body).toEqual({ id: 7 });
    expect((await probe(app, { 'x-api-key': KEY })).body).toEqual({ id: 7 });
    // Authorization wins over x-api-key when both are present.
    expect(
      (await probe(app, { authorization: `Bearer ${KEY}`, 'x-api-key': 'sk-codex-wrong' })).body,
    ).toEqual({ id: 7 });
    await app.close();
  });

  it('rejects a request with no credential at all as invalid_api_key', async () => {
    const { app, errors } = await buildProbe([hostRow({ apiKeyHash: hashApiKey(KEY) })]);

    expect(await resolvedId(app)).toBeNull();
    expect(await probe(app)).toEqual({ statusCode: 401, body: { code: 'invalid_api_key' } });
    expect(errors[0]).toBeInstanceOf(UnauthorizedError);
    expect(errors[0]).toMatchObject({ code: 'invalid_api_key', message: 'Invalid API key' });
    await app.close();
  });

  it('rejects a key that matches neither the hash nor the legacy column', async () => {
    const { app } = await buildProbe([hostRow({ apiKeyHash: hashApiKey(KEY) })]);

    expect(await resolvedId(app, { 'x-api-key': 'sk-codex-not-a-host' })).toBeNull();
    expect(await probe(app, { 'x-api-key': 'sk-codex-not-a-host' })).toEqual({
      statusCode: 401,
      body: { code: 'invalid_api_key' },
    });
    await app.close();
  });
});

describe('auth-host legacy plaintext fallback', () => {
  it('falls back to the plaintext api_key column for a host with no hash yet', async () => {
    const { app } = await buildProbe([hostRow({ apiKey: KEY, apiKeyHash: null })]);

    expect((await probe(app, { 'x-api-key': KEY })).body).toEqual({ id: 7 });
    await app.close();
  });

  it('refuses a stored digest presented as the key', async () => {
    // host-registration writes the digest into `api_key` too. Comparing a
    // presented key with that column would turn the digest into a credential.
    const hash = hashApiKey(KEY);
    const { app } = await buildProbe([hostRow({ apiKey: hash, apiKeyHash: hash })]);

    expect((await probe(app, { 'x-api-key': KEY })).body).toEqual({ id: 7 });
    expect(await resolvedId(app, { 'x-api-key': hash })).toBeNull();
    expect((await probe(app, { 'x-api-key': hash })).body).toEqual({ code: 'invalid_api_key' });
    await app.close();
  });
});

describe('auth-host status gate', () => {
  it('rejects a disabled host with host_disabled instead of admitting it', async () => {
    const { app, errors } = await buildProbe([
      hostRow({ apiKeyHash: hashApiKey(KEY), status: 'disabled' }),
    ]);

    // The row still resolves -- only requireHost applies the gate.
    expect(await resolvedId(app, { 'x-api-key': KEY })).toBe(7);
    expect(await probe(app, { 'x-api-key': KEY })).toEqual({
      statusCode: 401,
      body: { code: 'host_disabled' },
    });
    expect(errors[0]).toBeInstanceOf(UnauthorizedError);
    expect(errors[0]).toMatchObject({ message: 'Host disabled' });
    await app.close();
  });

  it('derives the error code from whatever non-active status the row carries', async () => {
    const { app } = await buildProbe([
      hostRow({ apiKeyHash: hashApiKey(KEY), status: 'retired' }),
    ]);

    expect(await probe(app, { 'x-api-key': KEY })).toEqual({
      statusCode: 401,
      body: { code: 'host_retired' },
    });
    await app.close();
  });

  it('admits an active host and refuses one with an empty status', async () => {
    const { app } = await buildProbe([
      hostRow({ apiKeyHash: hashApiKey(KEY), status: 'active' }),
      hostRow({ id: 8, apiKeyHash: hashApiKey('sk-codex-blank'), status: '' }),
    ]);

    expect((await probe(app, { 'x-api-key': KEY })).body).toEqual({ id: 7 });
    expect((await probe(app, { 'x-api-key': 'sk-codex-blank' })).body).toEqual({ code: 'invalid_api_key' });
    await app.close();
  });
});
