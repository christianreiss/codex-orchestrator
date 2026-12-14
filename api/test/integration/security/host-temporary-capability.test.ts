/**
 * Keeping a temporary host (D-7) is an ordinary host edit: `hosts.manage`, like the sibling host
 * flags. A role without it is refused before the service runs.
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

async function keep(role: string) {
  const calls: number[] = [];
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(cookie);
  await app.register(requestIdPlugin);
  await registerCapabilityStack(app, { role, mode: 'strict' });
  await app.register(envelopePlugin);
  const hostService = {
    keepTemporaryHost: async (id: number) => {
      calls.push(id);
      return { id, fqdn: 'vm.example.org', expiresAt: null, engines: 'codex', status: 'active', secure: 1 };
    },
  } as unknown as HostManagementService;
  const ctx = { db: createDbFake() as never, env: { DEFAULT_HOST_ENGINES: 'codex' } as never, keyring: {} as never } as RouteContext;
  await registerAdminHostsRoutes(app, ctx, {
    hostService,
    insecure: {} as InsecureWindowAdminService,
    daemonService: {} as HostDaemonService,
  });
  await app.ready();
  const response = await app.inject({ method: 'POST', url: '/admin/hosts/42/temporary', payload: { temporary: false } });
  return { response, calls };
}

describe('POST /admin/hosts/:id/temporary', () => {
  it('lets every role with hosts.manage keep a temporary host', async () => {
    for (const role of ['owner', 'admin', 'fleet_operator']) {
      const { response, calls } = await keep(role);
      expect(response.statusCode, role).toBe(200);
      expect(calls, role).toEqual([42]);
    }
  });

  it('refuses a role without hosts.manage before the service runs', async () => {
    const { response, calls } = await keep('viewer');
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ required_capability: 'hosts.manage' });
    expect(calls).toEqual([]);
  });
});
