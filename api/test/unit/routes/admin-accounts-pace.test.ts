import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { registerAdminAccountPaceRoutes } from '../../../src/routes/admin/accounts/pace.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { ENGINE_DISABLED_FLAGS } from '../../../src/services/engine-switch.js';
import * as inputs from '../../../src/services/quota-pace/inputs.js';
import { readEnginePace, resetPaceCache, writeEnginePace } from '../../../src/services/quota-pace/cache.js';
import { buildEnginePace, type EnginePace } from '../../../src/services/quota-pace.js';
import { buildPaceChart, type PaceChart } from '../../../src/services/quota-pace/chart.js';
import type { Engine } from '../../../src/util/engine.js';
import { ROUTE_CAPABILITIES } from '../../../src/security/route-capabilities.js';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const pace = (engine: Engine, computedAt = NOW): EnginePace =>
  buildEnginePace({ engine, now: computedAt, target_percent: 95, mode: 'auto', strategy: 'balanced', accounts: [] }, null);
const account = (id: number, engine: Engine, state = 'enabled') => ({
  id, engine, state, label: `${engine}-${id}`, identityKey: null, mergedIntoAccountId: null, payloadId: null, generation: null,
  lastSelectedAt: null, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
});

let app: FastifyInstance | undefined;
let owner: MemoryOwner | undefined;
beforeEach(() => resetPaceCache());
afterEach(async () => {
  await app?.close();
  owner?.close();
  app = undefined;
  owner = undefined;
  vi.restoreAllMocks();
  resetPaceCache();
});

async function build() {
  owner = memoryOwner({
    providerAccounts: [account(1, 'claude'), account(2, 'codex'), account(3, 'grok'), account(4, 'kimi', 'removed')],
    versions: [{ name: ENGINE_DISABLED_FLAGS.grok, version: '1', updatedAt: '2026-11-01T00:00:00Z' }],
  });
  app = await buildRouteApp();
  await registerAdminAccountPaceRoutes(app, { db: owner.db, keyring: testKeyring(), env: {} } as unknown as RouteContext);
  return app;
}

describe('GET /admin/accounts/pace', () => {
  it('is gated like the other read-only account routes', () => {
    expect(ROUTE_CAPABILITIES['GET /admin/accounts/pace']).toEqual(ROUTE_CAPABILITIES['GET /admin/accounts/scopes']);
  });

  it('serves the cache, omits switched-off engines and engines without accounts', async () => {
    const compute = vi.spyOn(inputs, 'computeEnginePace');
    writeEnginePace('claude', pace('claude'));
    writeEnginePace('codex', pace('codex'));
    writeEnginePace('grok', pace('grok'));
    const r = await (await build()).inject({ method: 'GET', url: '/admin/accounts/pace' });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { computed_at: string; engines: Record<string, EnginePace> };
    expect(Object.keys(body.engines).sort()).toEqual(['claude', 'codex']);
    expect(body.engines.claude).toMatchObject({ engine: 'claude', verdict: 'unknown', text: { statusline: 'pool ?' } });
    expect(typeof body.computed_at).toBe('string');
    expect(compute).not.toHaveBeenCalled();
  });

  it('computes once on a cold cache and keeps the result', async () => {
    const compute = vi.spyOn(inputs, 'computeEnginePace').mockImplementation(async (_db, _keyring, engine) => pace(engine));
    const server = await build();
    const first = (await server.inject({ method: 'GET', url: '/admin/accounts/pace' })).json() as { engines: Record<string, EnginePace> };
    expect(Object.keys(first.engines).sort()).toEqual(['claude', 'codex']);
    expect(compute.mock.calls.map((c) => c[2]).sort()).toEqual(['claude', 'codex']);
    expect(readEnginePace('claude')).not.toBeNull();
    await server.inject({ method: 'GET', url: '/admin/accounts/pace' });
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe('GET /admin/accounts/pace/chart', () => {
  const withChart = (engine: Engine): EnginePace => {
    const input = { engine, now: NOW, target_percent: 95, mode: 'auto', strategy: 'balanced', accounts: [] };
    const p = buildEnginePace(input, null);
    return { ...p, chart: buildPaceChart(input, p) };
  };

  it('is gated like the pace itself', () => {
    expect(ROUTE_CAPABILITIES['GET /admin/accounts/pace/chart']).toEqual(ROUTE_CAPABILITIES['GET /admin/accounts/pace']);
  });

  it('serves the cached charts, while the pace itself leaves them out', async () => {
    const compute = vi.spyOn(inputs, 'computeEnginePace');
    writeEnginePace('claude', withChart('claude'));
    writeEnginePace('codex', withChart('codex'));
    const server = await build();
    const chart = (await server.inject({ method: 'GET', url: '/admin/accounts/pace/chart' })).json() as { engines: Record<string, PaceChart> };
    expect(Object.keys(chart.engines).sort()).toEqual(['claude', 'codex']);
    expect(chart.engines.claude).toMatchObject({ engine: 'claude', history: true, accounts: [], summary: [{ text: 'Usage unavailable: no account is counted.' }] });
    const paced = (await server.inject({ method: 'GET', url: '/admin/accounts/pace' })).json() as { engines: Record<string, EnginePace> };
    expect(paced.engines.claude).not.toHaveProperty('chart');
    expect(compute).not.toHaveBeenCalled();
  });
});
