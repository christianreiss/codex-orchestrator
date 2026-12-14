/**
 * Turning a host's VIP flag on is a host security transition.
 *
 * VIP makes the host a System Spawn source: while the fleet switch is on, its
 * agents may register new hosts and mint installers. Registering a host needs
 * `hosts.security_transition` (owner and admin), so granting VIP does too, in
 * both authorization modes. Turning VIP off stays an ordinary `hosts.manage`
 * edit and keeps its compatible-mode behavior.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { afterEach, describe, expect, it } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerAdminHostsRoutes } from '../../../src/routes/admin/hosts/index.js';
import type { HostManagementService } from '../../../src/services/host-management.js';
import type { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import type { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function build(role: string, mode: 'strict' | 'compatible') {
  const calls: boolean[] = [];
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(cookie);
  await app.register(requestIdPlugin);
  await registerCapabilityStack(app, { role, mode });
  await app.register(envelopePlugin);
  const hostService = {
    setVip: async (id: number, vip: boolean) => {
      calls.push(vip);
      return { id, fqdn: 'web01.example.org', vip: vip ? 1 : 0, engines: 'codex', status: 'active', secure: 1 };
    },
  } as unknown as HostManagementService;
  const ctx = { db: createDbFake() as never, env: { DEFAULT_HOST_ENGINES: 'codex' } as never, keyring: {} as never } as RouteContext;
  await registerAdminHostsRoutes(app, ctx, {
    hostService,
    insecure: {} as InsecureWindowAdminService,
    daemonService: {} as HostDaemonService,
  });
  await app.ready();
  const vip = (value: boolean) => app.inject({ method: 'POST', url: '/admin/hosts/42/vip', payload: { vip: value } });
  return { vip, calls };
}

describe('POST /admin/hosts/:id/vip', () => {
  for (const mode of ['strict', 'compatible'] as const) {
    it(`lets owner and admin turn VIP on (${mode})`, async () => {
      for (const role of ['owner', 'admin']) {
        const { vip, calls } = await build(role, mode);
        expect((await vip(true)).statusCode, role).toBe(200);
        expect((await vip(false)).statusCode, role).toBe(200);
        expect(calls).toEqual([true, false]);
      }
    });

    it(`refuses VIP on to every other role before the service runs (${mode})`, async () => {
      for (const role of ['fleet_operator', 'trusted_user', 'viewer', 'user']) {
        const { vip, calls } = await build(role, mode);
        const response = await vip(true);
        expect(response.statusCode, role).toBe(403);
        // Under strict a role without `hosts.manage` already stops at the route's floor.
        const floor = mode === 'strict' && role !== 'fleet_operator';
        expect(response.json(), role).toMatchObject({ required_capability: floor ? 'hosts.manage' : 'hosts.security_transition' });
        expect(calls, role).toEqual([]);
      }
    });
  }

  it('leaves turning VIP off with hosts.manage', async () => {
    const strict = await build('fleet_operator', 'strict');
    expect((await strict.vip(false)).statusCode).toBe(200);
    expect((await (await build('viewer', 'strict')).vip(false)).statusCode).toBe(403);
    // Compatible keeps the pre-matrix answer for the ordinary edit.
    expect((await (await build('viewer', 'compatible')).vip(false)).statusCode).toBe(200);
  });
});
