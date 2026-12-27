import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerAdminOverviewRoutes } from '../../../src/routes/admin/overview/index.js';
import { hosts, insecureDomainAllows } from '../../../src/db/schema.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const at = '2026-09-23T00:00:00Z';
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const domain = (id: number, name: string, values: { enabledUntil: string | null; revokedAt?: string }) =>
  storedRow(insecureDomainAllows, { id, domain: name, windowMinutes: 30, createdAt: at, updatedAt: at, ...values });
const untrusted = (id: number, fqdn: string, until: Date | null, grace: Date | null = null) =>
  storedRow(hosts, {
    id, fqdn, apiKey: `key-${id}`, status: 'active', secure: 0, apiCalls: 1, lastContactAt: new Date().toISOString(),
    insecureEnabledUntil: until, insecureGraceUntil: grace, createdAt: at, updatedAt: at,
  });

describe('GET /admin/hosts/insecure', () => {
  it('lists what lets a host in now: open windows and domain rules, one without an end included', async () => {
    const db = createDbFake(new Map<unknown, Record<string, unknown>[]>([
      [hosts, [
        untrusted(1, 'open.example.test', inMinutes(20), inMinutes(80)),
        // Its window has ended; the grace time after it grants nothing.
        untrusted(2, 'grace.example.test', inMinutes(-5), inMinutes(55)),
        untrusted(3, 'closed.example.test', null),
      ]],
      [insecureDomainAllows, [
        domain(1, 'lab.example.test', { enabledUntil: null }),
        domain(2, 'ci.example.test', { enabledUntil: inMinutes(20).toISOString() }),
        domain(3, 'over.example.test', { enabledUntil: inMinutes(-1).toISOString() }),
        domain(4, 'gone.example.test', { enabledUntil: null, revokedAt: at }),
      ]],
    ]));
    const app = Fastify({ logger: false });
    await app.register(cookie); await app.register(requestIdPlugin); await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => undefined); app.decorate('resolveAdmin', async () => null);
    await registerAdminOverviewRoutes(app, { db: db as never, env: { ...loadTestEnv(), ADMIN_WS_ENABLED: false }, keyring: testKeyring() });
    const list = async () => (await app.inject({ method: 'GET', url: '/admin/hosts/insecure', headers: { accept: 'application/json' } })).json().data;
    try {
      const open = await list();
      expect(open).toMatchObject({ count: 1, active: 1, domains_active: 2 });
      expect(open.hosts.map((host: { fqdn: string }) => host.fqdn)).toEqual(['open.example.test']);
      expect(open.domains).toMatchObject([{ domain: 'ci.example.test' }, { domain: 'lab.example.test', active: true, enabled_until: null }]);

      // "Close all access" ends the rule without an end as well.
      const closed = await app.inject({ method: 'POST', url: '/admin/hosts/insecure/disable-all' });
      expect(closed.json().data).toMatchObject({ domains_expired: 2 });
      expect(await list()).toMatchObject({ count: 0, domains: [], domains_active: 0 });
    } finally { await app.close(); }
  });
});
