import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { ROUTE_CAPABILITIES } from '../../../src/security/route-capabilities.js';
import { isAlwaysEnforced } from '../../../src/security/authorization-mode.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';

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
