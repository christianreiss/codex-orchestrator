import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { ROUTE_CAPABILITIES } from '../../../src/security/route-capabilities.js';
import { isAlwaysEnforced } from '../../../src/security/authorization-mode.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { consoleOrderViewer } from '../../../src/routes/admin/plans.js';
import { consoleOrderVisible } from '../../../src/services/plans/console.js';

// Plans (card #2) are new surfaces: every route is enforced by its capability in
// both modes (phase 7 decision S-02), through the production onRoute guards.
const PLAN_ROUTES = Object.entries(ROUTE_CAPABILITIES)
  .filter(([key]) => /^[A-Z]+ \/admin\/plans(\/|$)/.test(key))
  .map(([key, guard]) => {
    const [method, url] = key.split(' ') as ['GET' | 'PUT' | 'POST', string];
    if (guard.kind !== 'capability') throw new Error(`${key} must be capability-gated`);
    return { method, url, capability: guard.capability };
  });

const HOLDS: Record<string, ReadonlySet<string>> = {
  viewer: new Set(['plans.read']),
  user: new Set(['plans.read']),
  trusted_user: new Set(['plans.read', 'plans.review']),
  fleet_operator: new Set(['plans.read', 'plans.review']),
  admin: new Set(['plans.read', 'plans.review', 'plans.manage']),
  owner: new Set(['plans.read', 'plans.review', 'plans.manage']),
};

describe('plan route inventory', () => {
  it('gates every plan route by a plans.* capability that compatible mode never relaxes', () => {
    expect(PLAN_ROUTES.length).toBe(15);
    for (const route of PLAN_ROUTES) {
      expect(route.capability).toMatch(/^plans\.(read|review|manage)$/);
      expect(isAlwaysEnforced(route.capability)).toBe(true);
    }
    const reads = PLAN_ROUTES.filter((route) => route.method === 'GET');
    expect(reads.every((route) => route.capability === 'plans.read')).toBe(true);
    expect(PLAN_ROUTES.filter((route) => route.method !== 'GET').every((route) => route.capability !== 'plans.read')).toBe(true);
  });
});

describe.each(['strict', 'compatible'] as const)('plan authorization in %s mode', (mode) => {
  it.each([['viewer'], ['user'], ['trusted_user'], ['fleet_operator'], ['admin'], ['owner'], [null]] as const)(
    'enforces read, review and manage for %s',
    async (role) => {
      const app = Fastify({ logger: false });
      let handled = 0;
      await registerCapabilityStack(app, { role, mode });
      await app.register(envelopePlugin);
      for (const route of PLAN_ROUTES)
        app.route({ method: route.method, url: route.url, preHandler: app.requireAdmin, handler: async () => (handled++, { ok: true }) });
      try {
        let expected = 0;
        for (const route of PLAN_ROUTES) {
          const allowed = role !== null && HOLDS[role]!.has(route.capability);
          if (allowed) expected++;
          const url = route.url.replace(':id', 'plan-1').replace(':step', 'P1').replace(':key', 'D-1').replace(':rev', '1');
          const response = await app.inject({ method: route.method, url, payload: route.method === 'GET' ? undefined : {} });
          expect(response.statusCode, `${role} ${route.method} ${route.url}`).toBe(allowed ? 200 : role === null ? 401 : 403);
        }
        expect(handled).toBe(expected);
      } finally {
        await app.close();
      }
    },
  );
});

// Coordinator decision: the decrypted order goes to plans.manage and the plan's
// console requester only, in both modes; every other reader gets it redacted.
describe.each(['strict', 'compatible'] as const)('plan order visibility in %s mode', (mode) => {
  it.each([
    ['viewer', false],
    ['user', false],
    ['trusted_user', false],
    ['fleet_operator', false],
    ['admin', true],
    ['owner', true],
  ] as const)('decrypts the order for %s: %s, and always for its own request', async (role, manage) => {
    const app = Fastify({ logger: false });
    await registerCapabilityStack(app, { role, mode, userId: 31 });
    await app.register(envelopePlugin);
    app.get('/admin/plans/:id', { preHandler: app.requireAdmin }, async (req) => {
      const viewer = await consoleOrderViewer(app, req);
      return {
        foreign: consoleOrderVisible({ requester: { kind: 'admin', id: '99' } }, viewer),
        own: consoleOrderVisible({ requester: { kind: 'admin', id: '31' } }, viewer),
        agent: consoleOrderVisible({ requester: { kind: 'agent', id: '31' } }, viewer),
      };
    });
    try {
      const response = await app.inject({ method: 'GET', url: '/admin/plans/plan-1' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ foreign: manage, own: true, agent: manage });
    } finally {
      await app.close();
    }
  });
});
