/**
 * "Renew key…" (D-3) breaks the installed host until its new install command
 * runs, like registering it again did. It needs exactly what registering a
 * host needs, `hosts.security_transition`, in both authorization modes. So does
 * the media identity of a rescue host, which derives from that key.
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
  const calls: string[] = [];
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(cookie);
  await app.register(requestIdPlugin);
  await registerCapabilityStack(app, { role, mode });
  await app.register(envelopePlugin);
  const result = {
    host: { id: 42, fqdn: 'web01.example.org', engines: 'codex', status: 'active', secure: 1 },
    apiKeyPlain: 'sk-codex-new',
    installer: { token: 't', mode: 'codex', label: 'Codex', url: 'https://example.org/install/t', command: 'curl …', expires_at: '2026-12-15T00:00:00Z' },
  };
  const hostService = {
    rotateKey: async (id: number, fqdn: string) => { calls.push(`rotate:${id}:${fqdn}`); return result; },
    register: async () => { calls.push('register'); return result; },
    issueRescueIdentity: async (id: number) => { calls.push(`identity:${id}`); return { host: 'rescue-owl', base_url: 'https://example.org', token: 't' }; },
  } as unknown as HostManagementService;
  const ctx = { db: createDbFake() as never, env: { DEFAULT_HOST_ENGINES: 'codex' } as never, keyring: {} as never } as RouteContext;
  await registerAdminHostsRoutes(app, ctx, { hostService, insecure: {} as InsecureWindowAdminService, daemonService: {} as HostDaemonService });
  await app.ready();
  return {
    calls,
    rotate: () => app.inject({ method: 'POST', url: '/admin/hosts/42/rotate-key', payload: { fqdn: 'web01.example.org' } }),
    identity: () => app.inject({ method: 'POST', url: '/admin/hosts/42/rescue-identity' }),
    register: () => app.inject({ method: 'POST', url: '/admin/hosts/register', payload: { fqdn: 'web02.example.org' } }),
  };
}

describe('POST /admin/hosts/:id/rotate-key', () => {
  for (const mode of ['strict', 'compatible'] as const) {
    it(`is allowed exactly where registering a host is (${mode})`, async () => {
      for (const role of ['owner', 'admin', 'fleet_operator', 'trusted_user', 'viewer', 'user']) {
        const { rotate, register, calls } = await build(role, mode);
        const [rotated, registered] = [await rotate(), await register()];
        expect(rotated.statusCode, role).toBe(registered.statusCode);
        if (['owner', 'admin'].includes(role)) {
          expect(rotated.statusCode, role).toBe(200);
          expect(calls[0], role).toBe('rotate:42:web01.example.org');
        } else {
          expect(rotated.statusCode, role).toBe(403);
          expect(calls.filter((call) => call.startsWith('rotate')), role).toEqual([]);
        }
      }
    });
  }
});

describe('POST /admin/hosts/:id/rescue-identity', () => {
  for (const mode of ['strict', 'compatible'] as const) {
    it(`is allowed exactly where renewing the key is (${mode})`, async () => {
      for (const role of ['owner', 'admin', 'fleet_operator', 'trusted_user', 'viewer', 'user']) {
        const { identity, calls } = await build(role, mode);
        const response = await identity();
        const allowed = ['owner', 'admin'].includes(role);
        expect(response.statusCode, role).toBe(allowed ? 200 : 403);
        expect(calls, role).toEqual(allowed ? ['identity:42'] : []);
      }
    });
  }
});
