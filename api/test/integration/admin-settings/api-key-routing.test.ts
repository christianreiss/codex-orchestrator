import { beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { openaiApiKeys, versions } from '../../../src/db/schema.js';
import { registerAdminOpenAiKeyRoutes } from '../../../src/routes/admin/keys/openai.js';
import { registerAdminClaudeKeyRoutes } from '../../../src/routes/admin/keys/claude.js';
import { registerAdminKimiRoutes } from '../../../src/routes/admin/kimi/index.js';
import { registerAdminGrokRoutes } from '../../../src/routes/admin/grok/index.js';
import { createClaudeKeyResolver } from '../../../src/services/claude-key-resolver.js';
import { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import Fastify from 'fastify';
import type { RouteContext } from '../../../src/routes/index.js';
import { sha256Hex } from '../../../src/security/hash.js';

const require = createRequire(import.meta.url);
const sodium = require('libsodium-wrappers') as typeof import('libsodium-wrappers');
beforeAll(async () => { await sodium.ready; });

async function harness() {
  const app = await buildRouteApp();
  const db = createDbFake(new Map([[versions, [{ name: 'grok_engine_disabled', version: '1' }]]]));
  const ctx = { db, keyring: testKeyring(), env: {} } as unknown as RouteContext;
  await registerAdminOpenAiKeyRoutes(app, ctx);
  await registerAdminClaudeKeyRoutes(app, ctx);
  await registerAdminGrokRoutes(app, ctx);
  await registerAdminKimiRoutes(app, ctx);
  return { app, db, ctx };
}

/** Who `/anthropic/v1` takes a key for: the resolver's preHandler on a real request. */
async function claudeKeyContext(keys: OpenAiKeyService, key: string) {
  const app = Fastify();
  try {
    app.get('/', { preHandler: createClaudeKeyResolver(keys).preHandler }, async (req) => req.claudeApiKey);
    return (await app.inject({ url: '/', headers: { 'x-api-key': key } })).json();
  } finally { await app.close(); }
}

describe('per-key engine creation across API formats', () => {
  for (const namespace of ['openai', 'claude', 'grok', 'kimi']) {
    it(`${namespace}: persists the assigned engine in creation, listing and authentication`, async () => {
      const { app, db, ctx } = await harness();
      try {
        const reply = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'independent', backend_engine: 'claude' } });
        expect(reply.statusCode, reply.body).toBe(200);
        const body = reply.json();
        expect(body.record).toMatchObject({ backend_engine: 'claude', name: 'independent' });
        if (namespace === 'kimi') expect(body.key).toMatch(/^sk-ckx-[a-f0-9]{64}$/);
        const stored = db.tables.get(openaiApiKeys)![0]!;
        expect(stored).toMatchObject({ backendEngine: 'claude', engine: namespace === 'openai' ? 'codex' : namespace });
        expect(stored.keyHash).toBe(sha256Hex(body.key));
        const list = await app.inject(`/admin/${namespace}/keys`);
        expect(list.json().data[0]).toMatchObject({ backend_engine: 'claude' });
        expect(list.body).not.toContain(body.key);
        if (namespace === 'claude') {
          const resolved = await claudeKeyContext(new OpenAiKeyService({ db: ctx.db }), body.key);
          expect(resolved.backendEngine).toBe('claude');
        } else {
          const resolved = await new OpenAiKeyService({ db: ctx.db }).findActiveByBearer(body.key, namespace === 'openai' ? 'codex' : namespace as 'grok' | 'kimi');
          expect(resolved?.backendEngine).toBe('claude');
        }
      } finally { await app.close(); }
    });
    it(`${namespace}: can pin Kimi as its backend`, async () => {
      const { app } = await harness();
      try {
        const reply = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'kimi-backend', backend_engine: 'kimi' } });
        expect(reply.statusCode, reply.body).toBe(200);
        expect(reply.json().record.backend_engine).toBe('kimi');
      } finally { await app.close(); }
    });
    it(`${namespace}: legacy callers keep endpoint-default routing`, async () => {
      const { app } = await harness();
      try {
        const reply = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'legacy' } });
        expect(reply.statusCode, reply.body).toBe(200);
        expect(reply.json().record.backend_engine).toBeNull();
      } finally { await app.close(); }
    });
    it(`${namespace}: rejects invalid or disabled assignments before creating a key`, async () => {
      const { app, db } = await harness();
      try {
        for (const backend of ['invalid', '', null, 3]) {
          const reply = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'invalid', backend_engine: backend } });
          expect(reply.statusCode, reply.body).toBe(400);
        }
        const disabled = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'disabled', backend_engine: 'grok' } });
        expect(disabled.statusCode, disabled.body).toBe(409);
        expect(disabled.json()).toMatchObject({ code: 'engine_disabled', engine: 'grok' });
        expect(db.tables.get(openaiApiKeys) ?? []).toHaveLength(0);
      } finally { await app.close(); }
    });
    it(`${namespace}: pins the source or follows the surface default`, async () => {
      const { app, db } = await harness();
      try {
        const pinned = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'upstream', source: 'upstream' } });
        expect(pinned.statusCode, pinned.body).toBe(200);
        expect(pinned.json().record).toMatchObject({ source: 'upstream', backend_engine: null });
        const followed = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'default', source: null } });
        expect(followed.json().record.source).toBeNull();
        expect(db.tables.get(openaiApiKeys)!.map((row) => row.source)).toEqual(['upstream', null]);
        const list = await app.inject(`/admin/${namespace}/keys`);
        expect(list.json().data.map((row: { source: string | null }) => row.source).sort()).toEqual([null, 'upstream'].sort());
        for (const source of ['proxy', '', 1]) {
          const reply = await app.inject({ method: 'POST', url: `/admin/${namespace}/keys`, payload: { name: 'bad', source } });
          expect(reply.statusCode, reply.body).toBe(400);
          expect(reply.json()).toMatchObject({ code: 'invalid_request', message: expect.stringContaining('source') });
        }
        expect(db.tables.get(openaiApiKeys)).toHaveLength(2);
      } finally { await app.close(); }
    });
  }
});
