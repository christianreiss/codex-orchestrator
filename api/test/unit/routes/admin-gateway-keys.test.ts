/**
 * `/admin/{openai,claude,grok,kimi}/keys` are one admin surface over the
 * `openai_api_keys` table, told apart only by `engine`, and the admin UI drives
 * all four through one client (`frontend/src/lib/api/keys.ts`). They used to be
 * four implementations that disagreed (2026-11-20, API-AUTH-04): OpenAI coerced
 * any toggle body to a boolean (`{}` meant "disable") and took any
 * `expires_at` string, Claude answered a toggle with no id and audited
 * `enable`/`disable`, Grok and Kimi answered 422 and omitted `admin_user_id`.
 * Every case here runs against all four registrations.
 *
 * Every store holds rows of the other engines too, so a dropped engine filter
 * has to fail a test rather than leak across surfaces.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { adminEvents, logs, openaiApiKeys, providerApiKeys, versions } from '../../../src/db/schema.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { registerAdminClaudeKeyRoutes } from '../../../src/routes/admin/keys/claude.js';
import { registerAdminOpenAiKeyRoutes } from '../../../src/routes/admin/keys/openai.js';
import { registerAdminGrokRoutes } from '../../../src/routes/admin/grok/index.js';
import { registerAdminKimiRoutes } from '../../../src/routes/admin/kimi/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';

type Row = Record<string, unknown>;

const SURFACES = [
  { surface: 'openai', engine: 'codex', prefix: 'sk-cdx-' },
  { surface: 'claude', engine: 'claude', prefix: 'sk-ant-' },
  { surface: 'grok', engine: 'grok', prefix: 'sk-cgx-' },
  { surface: 'kimi', engine: 'kimi', prefix: 'sk-ckx-' },
] as const;

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

const openApps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

async function buildApp(seed: Row[] = []) {
  const app = await buildRouteApp();
  openApps.push(app);
  const db = withOrderBy(createDbFake());
  db.tables.set(openaiApiKeys, seed);
  const ctx = { db, keyring: testKeyring(), env: {} } as unknown as RouteContext;
  await registerAdminOpenAiKeyRoutes(app, ctx);
  await registerAdminClaudeKeyRoutes(app, ctx);
  await registerAdminGrokRoutes(app, ctx);
  await registerAdminKimiRoutes(app, ctx);
  return { app, db };
}

function keyRow(overrides: Row): Row {
  return {
    name: 'seeded',
    keyPrefix: 'sk-xxx-000000000...',
    keyHash: sha256Hex(`seed-${String(overrides.id)}`),
    adminUserId: null,
    isActive: 1,
    useCount: 0,
    lastUsedAt: null,
    expiresAt: null,
    backendEngine: null,
    createdAt: '2026-07-01T00:00:00Z',
    updatedAt: '2026-07-01T00:00:00Z',
    ...overrides,
  };
}

describe.each(SURFACES)('/admin/$surface/keys', ({ surface, engine, prefix }) => {
  const base = `/admin/${surface}/keys`;

  it.each([
    ['POST', base, {}, 'name'],
    ['POST', base, { name: '   ' }, 'name'],
    ['POST', base, { name: 'x'.repeat(256) }, 'name'],
    ['POST', base, { name: 'k', expires_at: 'tomorrow' }, 'expires_at'],
    ['POST', base, { name: 'k', expires_at: '2026-13-01T00:00:00Z' }, 'expires_at'],
    ['POST', base, { name: 'k', expires_at: 1767225600 }, 'expires_at'],
    ['POST', base, ['k'], undefined],
    ['POST', `${base}/1/toggle`, {}, 'active'],
    ['POST', `${base}/1/toggle`, { active: 'maybe' }, 'active'],
    ['POST', `${base}/1x/toggle`, { active: true }, 'id'],
    ['POST', `${base}/0/toggle`, { active: true }, 'id'],
    ['DELETE', `${base}/abc`, undefined, 'id'],
    ['DELETE', `${base}/1.5`, undefined, 'id'],
    ['POST', base, { name: 'k', fallback: 'upstream' }, 'fallback'],
    ['POST', base, { name: 'k', fallback: 'emulated' }, 'fallback'],
    ['POST', base, { name: 'k', source: 'emulated', fallback: 'emulated' }, 'fallback'],
    ['PATCH', `${base}/1`, {}, 'at least one'],
    ['PATCH', `${base}/1`, { name: '  ' }, 'name'],
    ['PATCH', `${base}/1`, { backend_engine: 'gpt' }, 'backend_engine'],
    ['PATCH', `${base}/1`, { source: 'both' }, 'source'],
    ['PATCH', `${base}/1`, { fallback: 'upstream' }, 'fallback'],
    ['PATCH', `${base}/1`, { fallback: 'emulated' }, 'fallback'],
    ['PATCH', `${base}/1`, { source: 'emulated', fallback: 'emulated' }, 'fallback'],
    ['PATCH', `${base}/x`, { name: 'n' }, 'id'],
  ] as const)('answers %s %s %j with 400 invalid_request', async (method, url, payload, param) => {
    const seeded = keyRow({ id: 1, engine });
    const { app, db } = await buildApp([seeded]);
    const reply = await app.inject({ method, url, payload: payload as never });
    expect(reply.statusCode).toBe(400);
    const body = reply.json();
    expect(body).toMatchObject({ code: 'invalid_request' });
    // The standard admin envelope carries no `param`; the message names it.
    expect(body.message).toContain(param ?? 'JSON object');
    expect(db.tables.get(openaiApiKeys)).toEqual([seeded]);
  });

  it('issues, lists, toggles and deletes a key with the shared record and responses', async () => {
    const { app, db } = await buildApp([keyRow({ id: 90, engine: engine === 'codex' ? 'claude' : 'codex' })]);

    const created = await app.inject({
      method: 'POST',
      url: base,
      payload: { name: '  release  ', expires_at: ' 2027-01-01T00:00:00Z ' },
    });
    expect(created.statusCode).toBe(200);
    const { key, record } = created.json().data as { key: string; record: Row & { id: number } };
    expect(key.startsWith(prefix)).toBe(true);
    expect(key).toHaveLength(prefix.length + 64);
    expect(record).toEqual({
      id: expect.any(Number),
      name: 'release',
      key_prefix: `${key.slice(0, 16)}...`,
      admin_user_id: null,
      is_active: true,
      use_count: 0,
      last_used_at: null,
      expires_at: '2027-01-01T00:00:00Z',
      engine,
      backend_engine: null,
      source: null,
      fallback: null,
      provider_key_id: null,
      created_at: expect.any(String),
      updated_at: expect.any(String),
    });
    const stored = db.tables.get(openaiApiKeys)!.find((row) => row.id === record.id)!;
    expect(stored).toMatchObject({ engine, keyHash: sha256Hex(key) });
    // Nothing the key could be read back from is stored.
    expect(Object.keys(stored).filter((column) => /enc/i.test(column) && column !== 'backendEngine')).toEqual([]);
    expect(JSON.stringify(stored)).not.toContain(key);

    expect((await app.inject(base)).json().data).toEqual([record]);

    const toggled = await app.inject({ method: 'POST', url: `${base}/${record.id}/toggle`, payload: { active: false } });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json().data).toEqual({ id: record.id, active: false, message: 'Key disabled' });
    expect((await app.inject(base)).json().data[0].is_active).toBe(false);

    const removed = await app.inject({ method: 'DELETE', url: `${base}/${record.id}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().data).toEqual({ id: record.id, message: 'Key deleted' });
    expect((await app.inject(base)).json().data).toEqual([]);

    expect((db.tables.get(logs) ?? []).map((row) => [row.action, row.engine])).toEqual([
      [`${surface}.key.create`, engine],
      [`${surface}.key.toggle`, engine],
      [`${surface}.key.delete`, engine],
    ]);
  });

  it('issues a key pinned upstream with the emulated fallback', async () => {
    const { app } = await buildApp();
    const reply = await app.inject({ method: 'POST', url: base, payload: { name: 'n', source: 'upstream', fallback: 'emulated' } });
    expect(reply.statusCode).toBe(200);
    expect(reply.json().data.record).toMatchObject({ source: 'upstream', fallback: 'emulated' });
    const plain = await app.inject({ method: 'POST', url: base, payload: { name: 'n', source: 'upstream', fallback: null } });
    expect(plain.json().data.record).toMatchObject({ source: 'upstream', fallback: null });
  });

  it('pins a provider key of its own API beside upstream and clears it with the source', async () => {
    const provider = { codex: 'openai', claude: 'anthropic', grok: 'xai', kimi: 'moonshot' }[engine];
    const { app, db } = await buildApp([keyRow({ id: 1, engine, source: null, fallback: null })]);
    db.tables.set(providerApiKeys, [
      { id: 7, provider, state: 'active', verificationState: 'valid' },
      { id: 8, provider: provider === 'openai' ? 'anthropic' : 'openai', state: 'active', verificationState: 'valid' },
      { id: 9, provider, state: 'paused', verificationState: 'valid' },
    ]);
    const patch = (payload: Row) => app.inject({ method: 'PATCH', url: `${base}/1`, payload });

    for (const [payload, status] of [
      [{ provider_key_id: 7 }, 400],
      [{ source: 'emulated', provider_key_id: 7 }, 400],
      [{ source: 'upstream', provider_key_id: 0 }, 400],
      [{ source: 'upstream', provider_key_id: 8 }, 400],
      [{ source: 'upstream', provider_key_id: 9 }, 409],
    ] as const) {
      const refused = await patch(payload);
      expect(refused.statusCode, JSON.stringify(payload)).toBe(status);
      if (status === 400) {
        expect(refused.json()).toMatchObject({ code: 'invalid_request' });
        expect(refused.json().message).toContain('provider_key_id');
      }
      else expect(refused.json().code).toBe('provider_key_not_usable');
    }
    expect((await patch({ source: 'upstream', provider_key_id: 7 })).json().data).toMatchObject({ source: 'upstream', provider_key_id: 7 });
    expect((await patch({ name: 'kept' })).json().data).toMatchObject({ provider_key_id: 7 });
    expect((await patch({ source: 'emulated' })).json().data).toMatchObject({ source: 'emulated', provider_key_id: null });
  });

  it('edits name and routing, audits the changed fields and publishes apikey.updated', async () => {
    const publish = vi.spyOn(wsPublisher, 'publish');
    const { app, db } = await buildApp([keyRow({ id: 1, engine, source: null, fallback: null })]);
    const patch = (payload: Row) => app.inject({ method: 'PATCH', url: `${base}/1`, payload });

    const pinned = await patch({ name: ' renamed ', source: 'upstream', fallback: 'emulated', backend_engine: 'claude' });
    expect(pinned.statusCode).toBe(200);
    expect(pinned.json().data).toMatchObject({
      id: 1, name: 'renamed', engine, source: 'upstream', fallback: 'emulated', backend_engine: 'claude',
    });
    // Omitted fallback stays while the source stays upstream...
    expect((await patch({ name: 'again' })).json().data).toMatchObject({ source: 'upstream', fallback: 'emulated' });
    // ...and is cleared when the source no longer allows it; null follows the API default.
    expect((await patch({ source: null, backend_engine: null })).json().data).toMatchObject({
      source: null, fallback: null, backend_engine: null,
    });
    // An unchanged edit writes and publishes nothing.
    const updatesBefore = db.updates.length;
    expect((await patch({ name: 'again' })).statusCode).toBe(200);
    expect(db.updates).toHaveLength(updatesBefore);

    const audits = (db.tables.get(logs) ?? []).filter((row) => row.action === `${surface}.key.update`);
    expect(audits.map((row) => JSON.parse(String(row.details)))).toEqual([
      {
        key_id: 1,
        changes: {
          name: { from: 'seeded', to: 'renamed' },
          backend_engine: { from: null, to: 'claude' },
          source: { from: null, to: 'upstream' },
          fallback: { from: null, to: 'emulated' },
        },
      },
      { key_id: 1, changes: { name: { from: 'renamed', to: 'again' } } },
      {
        key_id: 1,
        changes: {
          backend_engine: { from: 'claude', to: null },
          source: { from: 'upstream', to: null },
          fallback: { from: 'emulated', to: null },
        },
      },
    ]);
    expect(publish.mock.calls.filter(([type]) => type === 'apikey.updated')).toEqual([
      ['apikey.updated', { id: 1, engine, fields: ['name', 'backend_engine', 'source', 'fallback'] }],
      ['apikey.updated', { id: 1, engine, fields: ['name'] }],
      ['apikey.updated', { id: 1, engine, fields: ['backend_engine', 'source', 'fallback'] }],
    ]);
  });

  it('refuses to route a key onto a fleet-disabled engine with 409, but keeps or clears such a pin', async () => {
    const { app, db } = await buildApp([keyRow({ id: 1, engine, backendEngine: 'grok' })]);
    db.tables.set(versions, [{ name: 'kimi_engine_disabled', version: '1' }, { name: 'grok_engine_disabled', version: '1' }]);
    const refused = await app.inject({ method: 'PATCH', url: `${base}/1`, payload: { backend_engine: 'kimi' } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'engine_disabled' });
    expect((await app.inject({ method: 'PATCH', url: `${base}/1`, payload: { backend_engine: 'grok', name: 'kept' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: `${base}/1`, payload: { backend_engine: null } })).json().data.backend_engine).toBeNull();
  });

  it('treats a blank or null expires_at as never expiring', async () => {
    const { app } = await buildApp();
    for (const expires_at of ['', '  ', null]) {
      const reply = await app.inject({ method: 'POST', url: base, payload: { name: 'n', expires_at } });
      expect(reply.statusCode).toBe(200);
      expect(reply.json().data.record.expires_at).toBeNull();
    }
  });

  it('lists, toggles and deletes only keys of its own namespace', async () => {
    // Out of createdAt order so the list has to sort; `openai` is a stray
    // spelling the column (free-form varchar) can hold and no surface owns.
    const seed = [
      keyRow({ id: 1, name: 'own-old', engine, createdAt: '2026-07-01T00:00:00Z' }),
      keyRow({ id: 2, name: 'other', engine: engine === 'codex' ? 'claude' : 'codex', createdAt: '2026-07-02T00:00:00Z' }),
      keyRow({ id: 3, name: 'own-new', engine, createdAt: '2026-07-03T00:00:00Z' }),
      keyRow({ id: 4, name: 'stray', engine: 'openai', createdAt: '2026-07-04T00:00:00Z' }),
      keyRow({ id: 5, name: 'own-mid', engine, createdAt: '2026-07-02T12:00:00Z' }),
    ];
    const { app, db } = await buildApp(structuredClone(seed));

    expect((await app.inject(base)).json().data.map((row: Row) => row.name)).toEqual(['own-new', 'own-mid', 'own-old']);
    for (const id of [2, 4]) {
      expect((await app.inject({ method: 'POST', url: `${base}/${id}/toggle`, payload: { active: false } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `${base}/${id}` })).statusCode).toBe(404);
      expect((await app.inject({ method: 'PATCH', url: `${base}/${id}`, payload: { name: 'stolen' } })).statusCode).toBe(404);
    }
    expect(db.updates).toHaveLength(0);
    expect(db.deletes).toHaveLength(0);
    expect(db.tables.get(openaiApiKeys)).toEqual(seed);
  });
});

/**
 * `createDbFake` ignores `.orderBy(...)`; apply the `desc(column)` it carries
 * so dropping or flipping the list ORDER BY actually fails.
 */
function withOrderBy(db: DbFake): DbFake {
  type Ordered = { orderBy(...args: unknown[]): Promise<Row[]> };
  type Filtered = { where(condition: unknown): Ordered };
  const baseSelect = db.select.bind(db);
  db.select = (fields?: unknown) => {
    const chain = baseSelect(fields) as { from(table: unknown): Filtered };
    return {
      from(table: unknown) {
        const builder = chain.from(table);
        const baseWhere = builder.where.bind(builder);
        builder.where = (condition: unknown) => {
          const filtered = baseWhere(condition);
          const baseOrderBy = filtered.orderBy.bind(filtered);
          filtered.orderBy = async (...args: unknown[]) => sortRows(await baseOrderBy(...args), args[0]);
          return filtered;
        };
        return builder;
      },
    };
  };
  return db;
}

function sortRows(rows: Row[], order: unknown): Row[] {
  const chunks = (order as { queryChunks?: unknown[] } | undefined)?.queryChunks;
  if (!Array.isArray(chunks)) return rows;
  const column = chunks.find(
    (chunk): chunk is { name: string } => !!chunk && typeof chunk === 'object' && 'table' in chunk && 'name' in chunk,
  );
  if (!column) return rows;
  const descending = /\bdesc\b/i.test(chunks.map(chunkText).join(''));
  const camel = column.name.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());
  return rows.slice().sort((a, b) => {
    const left = String(a[camel] ?? '');
    const right = String(b[camel] ?? '');
    return descending ? right.localeCompare(left) : left.localeCompare(right);
  });
}

function chunkText(chunk: unknown): string {
  if (!chunk || typeof chunk !== 'object' || chunk.constructor?.name !== 'StringChunk') return '';
  const raw = (chunk as { value?: unknown }).value;
  return Array.isArray(raw) ? raw.join('') : typeof raw === 'string' ? raw : '';
}

/**
 * Production edits go through the control-plane owner, where the pair check
 * runs inside the mutation against the owner snapshot.
 */
describe('PATCH /admin/<surface>/keys/:id on the owner', () => {
  it('validates the final pair, scopes to the namespace and audits the edit', async () => {
    const owner = memoryOwner({
      openaiApiKeys: [
        keyRow({ id: 1, engine: 'codex', source: 'upstream', fallback: 'emulated' }),
        keyRow({ id: 2, engine: 'claude', source: null, fallback: null }),
      ],
    });
    const app = await buildRouteApp();
    openApps.push(app);
    app.addHook('onClose', async () => owner.close());
    const ctx = { db: owner.db, keyring: testKeyring(), env: {} } as unknown as RouteContext;
    await registerAdminOpenAiKeyRoutes(app, ctx);
    await registerAdminClaudeKeyRoutes(app, ctx);
    const patch = (url: string, payload: Row) => app.inject({ method: 'PATCH', url, payload });

    const invalid = await patch('/admin/claude/keys/2', { fallback: 'emulated' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'invalid_request' });
    expect((await patch('/admin/claude/keys/1', { name: 'stolen' })).statusCode).toBe(404);
    expect(owner.state.snapshot().table('openaiApiKeys').get(1)).toMatchObject({ name: 'seeded', fallback: 'emulated' });

    // Omitted fallback beside a source that no longer allows it is cleared.
    const edited = await patch('/admin/openai/keys/1', { source: 'emulated' });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().data).toMatchObject({ id: 1, source: 'emulated', fallback: null });
    expect(owner.state.snapshot().table('openaiApiKeys').get(1)).toMatchObject({ source: 'emulated', fallback: null });
    const events = persisted(owner.fake, adminEvents).filter((row) => row.type === 'gateway.key.updated');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toEqual({
      key_id: 1, engine: 'codex', changes: { source: { from: 'upstream', to: 'emulated' }, fallback: { from: 'emulated', to: null } },
    });
    expect(persisted(owner.fake, logs).map((row) => row.action)).toEqual(['openai.key.update']);
  });
});
