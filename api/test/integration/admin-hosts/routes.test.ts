import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import { describe, it, expect } from 'vitest';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerAdminHostsRoutes } from '../../../src/routes/admin/hosts/index.js';
import { UnauthorizedError } from '../../../src/http/errors.js';
import type { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import type { HostManagementService } from '../../../src/services/host-management.js';
import type { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { adminEvents, type Host } from '../../../src/db/schema.js';
import { createDbFake, type DbFake } from '../../helpers/db-fake.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { HOST_AGENTS_EXTRA_MAX_BYTES, normalizeHostAgentsExtra } from '../../../src/services/host-agents-extra.js';
import { normalizeSecretScope } from '../../../src/services/secret-scope.js';

function fakeHost(overrides: Partial<Host> = {}): Host {
  return {
    id: 42,
    fqdn: 'vm.example.com',
    apiKey: 'a'.repeat(64),
    apiKeyHash: 'a'.repeat(64),
    apiKeyEnc: null,
    status: 'active',
    secure: 0,
    allowRoamingIps: 0,
    reverseDnsMode: null,
    lastRefresh: null,
    authDigest: null,
    ip4: null,
    ip6: null,
    clientVersion: null,
    clientVersionOverride: null,
    wrapperVersion: null,
    agentsDocumentIdOverride: null,
    apiCalls: 0,
    insecureEnabledUntil: null,
    insecureGraceUntil: null,
    insecureWindowMinutes: null,
    curlInsecure: 0,
    browserosMcpEnabled: 0, browserAccess: 1,
    expiresAt: null,
    vip: 0,
    lanePreference: null,
    modelOverride: null,
    reasoningEffortOverride: null,
    autoUpdateOverride: null,
    lastCronCheck: null,
    engines: 'codex',
    claudeClientVersion: null,
    claudeClientVersionOverride: null,
    claudeWrapperVersion: null,
    claudeAuthDigest: null,
    claudeModelOverride: null,
    claudeReasoningEffortOverride: null,
    claudeLastRefresh: null,
    configVersion: 0,
    wrapperCanary: 0, internalRole: null,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    ...overrides,
  } as Host;
}

interface ServiceCall {
  method: string;
  args: unknown[];
}

function makeMocks() {
  const calls: ServiceCall[] = [];
  const installer = {
    token: 'tok-deadbeef',
    mode: 'codex' as const,
    label: 'Codex',
    url: 'https://orch.example.com/install/tok-deadbeef',
    command: 'curl -fsSL https://orch.example.com/install/tok-deadbeef | sh',
    expires_at: '2024-01-01T01:00:00Z',
  };
  const hostService = {
    register: async (req: unknown) => {
      calls.push({ method: 'register', args: [req] });
      return {
        host: fakeHost({ fqdn: (req as { fqdn: string }).fqdn }),
        apiKeyPlain: 'sk-codex-aaaaa',
        installer,
      };
    },
    quickRegister: async (req: unknown) => {
      calls.push({ method: 'quickRegister', args: [req] });
      return {
        host: fakeHost({ fqdn: 'tmp-x' }),
        apiKeyPlain: 'sk-codex-bbbbb',
        installer,
      };
    },
    mintInstaller: async (id: number, additionalEngines?: string[], options?: { curlInsecure?: boolean }) => {
      calls.push({ method: 'mintInstaller', args: [id, additionalEngines, options] });
      return {
        host: fakeHost({ id }),
        installer,
      };
    },
    issueRescueIdentity: async (id: number) => {
      calls.push({ method: 'issueRescueIdentity', args: [id] });
      return { host: 'rescue-owl', base_url: 'https://orch.example.com', token: 'rescue1.42.fixture' };
    },
    requireById: async (id: number) => {
      calls.push({ method: 'requireById', args: [id] });
      return fakeHost({ id });
    },
    delete: async (id: number) => {
      calls.push({ method: 'delete', args: [id] });
      return { host: fakeHost({ id }) };
    },
    releaseIpBinding: async (id: number) => {
      calls.push({ method: 'releaseIpBinding', args: [id] });
      return fakeHost({ id, ip4: null, ip6: null });
    },
    keepTemporaryHost: async (id: number) => {
      calls.push({ method: 'keepTemporaryHost', args: [id] });
      return fakeHost({ id, expiresAt: null });
    },
    setRoaming: async (id: number, allow: boolean) => {
      calls.push({ method: 'setRoaming', args: [id, allow] });
      return fakeHost({ id, allowRoamingIps: allow ? 1 : 0 });
    },
    setSecure: async (id: number, secure: boolean, gm: number | null) => {
      calls.push({ method: 'setSecure', args: [id, secure, gm] });
      return fakeHost({ id, secure: secure ? 1 : 0 });
    },
    setVip: async (id: number, vip: boolean) => {
      calls.push({ method: 'setVip', args: [id, vip] });
      return fakeHost({ id, vip: vip ? 1 : 0 });
    },
    setAutoUpdateOverride: async (id: number, override: boolean | null) => {
      calls.push({ method: 'setAutoUpdateOverride', args: [id, override] });
      return fakeHost({
        id,
        autoUpdateOverride: override === null ? null : override ? 1 : 0,
      });
    },
    setLaunchPickerOverride: async (id: number, override: boolean | null) => {
      calls.push({ method: 'setLaunchPickerOverride', args: [id, override] });
      return fakeHost({ id, launchPickerOverride: override === null ? null : override ? 1 : 0 });
    },
    setCurlInsecure: async (id: number, allow: boolean) => {
      calls.push({ method: 'setCurlInsecure', args: [id, allow] });
      return fakeHost({ id, curlInsecure: allow ? 1 : 0 });
    },
    setBrowserAccess: async (id: number, enabled: boolean) => {
      calls.push({ method: 'setBrowserAccess', args: [id, enabled] });
      return fakeHost({ id, browserAccess: enabled ? 1 : 0 });
    },
    setEngines: async (id: number, engines: string[]) => {
      calls.push({ method: 'setEngines', args: [id, engines] });
      return fakeHost({ id, engines: engines.join(',') });
    },
    setReverseDnsMode: async (id: number, mode: string) => {
      calls.push({ method: 'setReverseDnsMode', args: [id, mode] });
      return fakeHost({
        id,
        reverseDnsMode: mode === 'enabled' ? 1 : mode === 'disabled' ? 0 : null,
      });
    },
    setModelOverrides: async (id: number, payload: unknown) => {
      calls.push({ method: 'setModelOverrides', args: [id, payload] });
      return fakeHost({ id });
    },
    setVersionOverride: async (id: number, engine: string, sel: string | null) => {
      calls.push({ method: 'setVersionOverride', args: [id, engine, sel] });
      const column = engine === 'codex' ? 'clientVersionOverride' : `${engine}ClientVersionOverride`;
      return fakeHost({ id, [column]: sel });
    },
    setAgentsExtra: async (id: number, content: unknown) => {
      calls.push({ method: 'setAgentsExtra', args: [id, content] });
      // The real service owns size/content validation; mirror it so the route
      // test sees the same 400 an operator would.
      return fakeHost({ id, agentsExtra: normalizeHostAgentsExtra(content) });
    },
    setSecretScope: async (id: number, scope: unknown) => {
      calls.push({ method: 'setSecretScope', args: [id, scope] });
      // Mirror the real service's validation so the route sees its 422.
      return fakeHost({ id, secretScope: normalizeSecretScope(scope, 'scope') });
    },
    setAgentsDocumentOverride: async (id: number, sel: string | number | null) => {
      calls.push({ method: 'setAgentsDocumentOverride', args: [id, sel] });
      return fakeHost({
        id,
        agentsDocumentIdOverride: typeof sel === 'number' ? sel : null,
      });
    },
  } as unknown as HostManagementService;

  const insecure = {
    enable: async (id: number, minutes: number | null) => {
      calls.push({ method: 'insecure.enable', args: [id, minutes] });
      return fakeHost({ id, secure: 0 });
    },
    disable: async (id: number) => {
      calls.push({ method: 'insecure.disable', args: [id] });
      return fakeHost({ id });
    },
    listPending: async () => {
      calls.push({ method: 'insecure.listPending', args: [] });
      return [
        {
          id: 1,
          host_id: 42,
          fqdn: 'vm.example.com',
          request_ip: '1.2.3.4',
          requested_at: '2024-01-01T00:00:00Z',
          resolved_at: null,
          updated_at: '2024-01-01T00:00:00Z',
          status: 'pending',
          expires_at: new Date(Date.now() + 120_000).toISOString(),
          live: true,
        },
        // Listed for the access box, but nobody waits on it any more: no call to action.
        { id: 2, host_id: 43, fqdn: 'gone.example.com', request_ip: '192.0.2.4', requested_at: '2024-01-01T00:00:00Z', resolved_at: null, updated_at: '2024-01-01T00:00:00Z', status: 'pending', expires_at: new Date(Date.now() + 120_000).toISOString(), live: false },
        // Past its auto-deny time, before the sweep retired it.
        { id: 3, host_id: 44, fqdn: 'late.example.com', request_ip: '192.0.2.5', requested_at: '2024-01-01T00:00:00Z', resolved_at: null, updated_at: '2024-01-01T00:00:00Z', status: 'pending', expires_at: new Date(Date.now() - 1_000).toISOString(), live: true },
      ];
    },
    approve: async (id: number, minutes: number | null) => {
      calls.push({ method: 'insecure.approve', args: [id, minutes] });
      return {
        requestId: id,
        host: fakeHost(),
        enabledUntil: '2024-01-01T01:00:00Z',
        graceUntil: '2024-01-01T02:00:00Z',
        windowMinutes: 60,
      };
    },
    deny: async (id: number) => {
      calls.push({ method: 'insecure.deny', args: [id] });
      return { requestId: id, host: fakeHost() };
    },
    allowDomain: async (
      id: number,
      domain: string | null,
      minutes: number | null,
      permanent = false,
    ) => {
      calls.push({ method: 'insecure.allowDomain', args: [id, domain, minutes, permanent] });
      return {
        requestId: id,
        host: fakeHost(),
        domain: {
          id: 7,
          domain: 'example.com',
          window_minutes: 30,
          enabled_until: '2024-01-01T00:30:00Z',
          revoked_at: null,
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z',
        },
        enabledUntil: '2024-01-01T00:30:00Z',
        graceUntil: null,
        windowMinutes: 30,
        clearedRequestIds: [id],
      };
    },
    openFleetWindow: async (durationMinutes: number | null) => {
      calls.push({ method: 'insecure.openFleetWindow', args: [durationMinutes] });
      return {
        until: new Date('2024-01-01T08:00:00Z'),
        windowMinutes: durationMinutes ?? 480,
        hostsOpened: 3,
        approvalsResolved: 2,
      };
    },
    closeFleetWindow: async (reason: string) => {
      calls.push({ method: 'insecure.closeFleetWindow', args: [reason] });
      return { closed: true, hosts: 3, domains: 1 };
    },
    revokeDomain: async (id: number) => {
      calls.push({ method: 'insecure.revokeDomain', args: [id] });
      return {
        id,
        domain: 'example.com',
        window_minutes: 30,
        enabled_until: null,
        revoked_at: '2024-01-01T00:30:00Z',
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      };
    },
  } as unknown as InsecureWindowAdminService;

  return { calls, db: createDbFake(), hostService, insecure };
}

interface BuildOptions {
  daemonService?: Pick<HostDaemonService, 'configureEnabled'>;
  authenticated?: boolean;
  hostService?: HostManagementService;
  insecure?: InsecureWindowAdminService;
}

async function build(options: BuildOptions): Promise<{ app: FastifyInstance; calls: ServiceCall[]; db: DbFake }> {
  const mocks = makeMocks();
  const hostService = options.hostService ?? mocks.hostService;
  const insecure = options.insecure ?? mocks.insecure;
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(requestIdPlugin);
  await app.register(envelopePlugin);

  app.decorate('requireAdmin', async function requireAdmin(req: FastifyRequest) {
    if (options.authenticated) {
      req.admin = {
        user: { id: 1, accessLevel: 'owner' } as never,
        session: { id: 1 } as never,
      };
      return;
    }
    throw new UnauthorizedError('Admin session required', 'admin_required');
  });
  // We need a fake env on the ctx for register
  const ctx: RouteContext = {
    db: mocks.db as never,
    env: { DEFAULT_HOST_ENGINES: 'codex' } as never,
    keyring: {} as never,
  };
  const daemonService = options.daemonService ?? {
    configureEnabled: async (id: number, enabled: boolean) => {
      mocks.calls.push({ method: 'configureEnabled', args: [id, enabled] });
      return { ...daemonSettingsSchema.parse({ enabled }), host_id: id } as Awaited<ReturnType<HostDaemonService['configureEnabled']>>;
    },
  };
  await registerAdminHostsRoutes(app, ctx, { hostService, insecure, daemonService });
  return { app, calls: mocks.calls, db: mocks.db };
}

describe('admin hosts routes', () => {
  describe('auth gating', () => {
    it('returns 401 when no admin session is present', async () => {
      const { app } = await build({ authenticated: false });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/register',
        payload: { fqdn: 'x.example.com' },
      });
      expect(r.statusCode).toBe(401);
      const body = JSON.parse(r.payload);
      expect(body.status).toBe('error');
      expect(body.code).toBe('admin_required');
      await app.close();
    });
  });

  describe('POST /admin/hosts/register', () => {
    it('rejects when fqdn is missing', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/register', payload: {} });
      expect(r.statusCode).toBe(422);
      expect(JSON.parse(r.payload).code).toBe('validation_failed');
      await app.close();
    });

    it('hands the request through to the service and returns the installer', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/register',
        payload: { fqdn: 'vm.example.com', secure: false, engines: 'codex,claude' },
      });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.status).toBe('ok');
      expect(body.host).toMatchObject({
        id: 42,
        fqdn: 'vm.example.com',
        api_key: 'sk-codex-aaaaa',
      });
      expect(body.installer.token).toBe('tok-deadbeef');
      expect(calls.find((c) => c.method === 'register')).toBeTruthy();
      await app.close();
    });

    it.each([true, false])('stores daemon_enabled=%s before returning the installer and audits it', async (enabled) => {
      const { app, calls, db } = await build({ authenticated: true });
      const response = await app.inject({
        method: 'POST', url: '/admin/hosts/register',
        payload: { fqdn: 'vm.example.com', daemon_enabled: enabled },
      });
      expect(response.statusCode).toBe(200);
      expect(calls.map((call) => call.method)).toEqual(['register', 'configureEnabled']);
      expect(calls[1]!.args).toEqual([42, enabled]);
      expect(db.tables.get(adminEvents)).toHaveLength(1);
      expect(db.tables.get(adminEvents)![0]).toMatchObject({
        type: 'host.daemon.configured', hostId: 42,
        payload: { settings: { enabled, username: 'root' }, admin_user_id: 1 },
      });
      expect(response.json().installer.token).toBe('tok-deadbeef');
      await app.close();
    });

    it('leaves daemon configuration unchanged when the field is omitted', async () => {
      const { app, calls } = await build({ authenticated: true });
      expect((await app.inject({ method: 'POST', url: '/admin/hosts/register', payload: { fqdn: 'vm.example.com' } })).statusCode).toBe(200);
      expect(calls.map((call) => call.method)).toEqual(['register']);
      await app.close();
    });

    it.each(['true', 1, null])('rejects non-boolean daemon_enabled=%s before registration', async (enabled) => {
      const { app, calls } = await build({ authenticated: true });
      const response = await app.inject({ method: 'POST', url: '/admin/hosts/register', payload: { fqdn: 'vm.example.com', daemon_enabled: enabled } });
      expect(response.statusCode).toBe(422);
      expect(calls).toEqual([]);
      await app.close();
    });

    it('does not return registration success or the installer when daemon storage fails', async () => {
      const { app } = await build({ authenticated: true, daemonService: {
        configureEnabled: async () => { throw new Error('daemon storage failed'); },
      } });
      const response = await app.inject({ method: 'POST', url: '/admin/hosts/register', payload: { fqdn: 'vm.example.com', daemon_enabled: true } });
      expect(response.statusCode).toBe(500);
      expect(response.json()).not.toHaveProperty('installer');
      await app.close();
    });

    it('rejects invalid reverse_dns_mode', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/register',
        payload: { fqdn: 'vm.example.com', reverse_dns_mode: 'maybe' },
      });
      expect(r.statusCode).toBe(422);
      expect(JSON.parse(r.payload).message).toMatch(/reverse_dns_mode/);
      await app.close();
    });
  });

  describe('POST /admin/hosts/quick-register', () => {
    it('returns installer for the auto-generated FQDN', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/quick-register',
        payload: { engines: 'claude' },
      });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.host.fqdn).toBe('tmp-x');
      expect(calls.find((c) => c.method === 'quickRegister')).toBeTruthy();
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/installer', () => {
    it('returns a fresh installer for the existing host', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/installer' });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.installer.command).toContain('/install/tok-deadbeef');
      const args = calls.find((c) => c.method === 'mintInstaller')?.args;
      expect(args?.[0]).toBe(42);
      expect(args?.[1]).toBeUndefined();
      expect(args?.[2]).toEqual({ curlInsecure: undefined });
      await app.close();
    });

    it('forwards requested engines when the body specifies them', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/installer',
        payload: { engines: ['claude'] },
      });
      expect(r.statusCode).toBe(200);
      const args = calls.find((c) => c.method === 'mintInstaller')?.args;
      expect(args?.[0]).toBe(42);
      expect(args?.[1]).toEqual(['claude']);
      expect(args?.[2]).toEqual({ curlInsecure: undefined });
      await app.close();
    });

    it('forwards the current curl-insecure value with installer mints', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/installer',
        payload: { curl_insecure: true },
      });
      expect(r.statusCode).toBe(200);
      const args = calls.find((c) => c.method === 'mintInstaller')?.args;
      expect(args?.[0]).toBe(42);
      expect(args?.[1]).toBeUndefined();
      expect(args?.[2]).toEqual({ curlInsecure: true });
      await app.close();
    });

    it('accepts a comma-separated engines string and normalises it', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/installer',
        payload: { engines: 'codex,claude' },
      });
      expect(r.statusCode).toBe(200);
      const args = calls.find((c) => c.method === 'mintInstaller')?.args;
      expect(args?.[1]).toEqual(['codex', 'claude']);
      expect(args?.[2]).toEqual({ curlInsecure: undefined });
      await app.close();
    });

    it('ignores unrecognised engine names', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/installer',
        payload: { engines: ['mystery'] },
      });
      expect(r.statusCode).toBe(200);
      const args = calls.find((c) => c.method === 'mintInstaller')?.args;
      // empty array filters down → service receives undefined
      expect(args?.[1]).toBeUndefined();
      expect(args?.[2]).toEqual({ curlInsecure: undefined });
      await app.close();
    });

    it('rejects a non-numeric host id', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/nope/installer' });
      expect(r.statusCode).toBe(422);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/rescue-identity', () => {
    it('answers the media identity alone, and no cache keeps it', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/rescue-identity' });
      expect(r.statusCode).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(r.payload).data).toEqual({ host: 'rescue-owl', base_url: 'https://orch.example.com', token: 'rescue1.42.fixture' });
      expect(calls).toEqual([{ method: 'issueRescueIdentity', args: [42] }]);
      await app.close();
    });

    it('needs a session', async () => {
      const { app, calls } = await build({ authenticated: false });
      expect((await app.inject({ method: 'POST', url: '/admin/hosts/42/rescue-identity' })).statusCode).toBe(401);
      expect(calls).toEqual([]);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/engines', () => {
    it('persists a normalized non-empty engine list', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/engines',
        payload: { engines: 'claude,codex,claude' },
      });
      expect(r.statusCode).toBe(200);
      const args = calls.find((c) => c.method === 'setEngines')?.args;
      expect(args).toEqual([42, ['claude', 'codex']]);
      await app.close();
    });

    it('rejects a request that would leave the host with no engines', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/engines',
        payload: { engines: [] },
      });
      expect(r.statusCode).toBe(422);
      expect(JSON.parse(r.payload).code).toBe('validation_failed');
      await app.close();
    });
  });

  describe('DELETE /admin/hosts/:id', () => {
    it('responds with deleted id', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'DELETE', url: '/admin/hosts/42' });
      expect(r.statusCode).toBe(200);
      expect(JSON.parse(r.payload).deleted).toBe(42);
      expect(calls.find((c) => c.method === 'delete')).toBeTruthy();
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/release-ip-binding', () => {
    it('releases both static IP bindings without requiring a request body', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/release-ip-binding' });
      expect(r.statusCode).toBe(200);
      expect(JSON.parse(r.payload).host.id).toBe(42);
      expect(calls.find((c) => c.method === 'releaseIpBinding')?.args).toEqual([42]);
      await app.close();
    });

    it('rejects a non-numeric host id', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/not-a-host/release-ip-binding' });
      expect(r.statusCode).toBe(422);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/secure', () => {
    it('accepts the secure toggle + optional grace_minutes', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/secure',
        payload: { secure: true, grace_minutes: 15 },
      });
      expect(r.statusCode).toBe(200);
      const setSecureCall = calls.find((c) => c.method === 'setSecure');
      expect(setSecureCall?.args).toEqual([42, true, 15]);
      await app.close();
    });

    it('rejects bad secure payload', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/secure',
        payload: {},
      });
      expect(r.statusCode).toBe(422);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/auto-update (tri-state)', () => {
    it.each([
      [{ override: true }, true],
      [{ override: false }, false],
      [{ override: null }, null],
      [{}, null],
    ])('maps payload %j -> %s', async (payload, expected) => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/auto-update',
        payload,
      });
      expect(r.statusCode).toBe(200);
      const call = calls.find((c) => c.method === 'setAutoUpdateOverride');
      expect(call?.args).toEqual([42, expected]);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/launch-picker (tri-state)', () => {
    it.each([
      [{ override: true }, true],
      [{ override: false }, false],
      [{ override: null }, null],
    ])('maps payload %j -> %s and returns it', async (payload, expected) => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/launch-picker', payload });
      expect(r.statusCode).toBe(200);
      expect(calls.find((c) => c.method === 'setLaunchPickerOverride')?.args).toEqual([42, expected]);
      expect(r.json().host.launch_picker_override).toBe(expected);
      await app.close();
    });

    it('refuses a body without override instead of clearing it', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/launch-picker', payload: {} });
      expect(r.statusCode).toBe(422);
      expect(calls.find((c) => c.method === 'setLaunchPickerOverride')).toBeUndefined();
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/insecure/{enable,disable}', () => {
    it('enable accepts duration_minutes within range', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/insecure/enable',
        payload: { duration_minutes: 45 },
      });
      expect(r.statusCode).toBe(200);
      const call = calls.find((c) => c.method === 'insecure.enable');
      expect(call?.args).toEqual([42, 45]);
      await app.close();
    });

    it('enable rejects out-of-range duration_minutes', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/insecure/enable',
        payload: { duration_minutes: 9999 },
      });
      expect(r.statusCode).toBe(422);
      await app.close();
    });

    it('disable does not require a body', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/insecure/disable' });
      expect(r.statusCode).toBe(200);
      expect(calls.find((c) => c.method === 'insecure.disable')).toBeTruthy();
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/browser', () => {
    it('lets agents on a host use the browser, or not', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/browser',
        payload: { browser_access: true },
      });
      expect(r.statusCode).toBe(200);
      expect(JSON.parse(r.payload).host.browser_access).toBe(true);
      expect(calls.find((c) => c.method === 'setBrowserAccess')?.args).toEqual([42, true]);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/temporary', () => {
    it('keeps a temporary host and answers with its cleared expiry', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/temporary', payload: { temporary: false } });
      expect(r.statusCode).toBe(200);
      expect(JSON.parse(r.payload).host).toMatchObject({ id: 42, expires_at: null });
      expect(calls.find((c) => c.method === 'keepTemporaryHost')?.args).toEqual([42]);
      await app.close();
    });

    it('refuses to make a host temporary, or a body without the flag, before the service runs', async () => {
      const { app, calls } = await build({ authenticated: true });
      for (const payload of [{ temporary: true }, {}]) {
        const r = await app.inject({ method: 'POST', url: '/admin/hosts/42/temporary', payload });
        expect(r.statusCode, JSON.stringify(payload)).toBe(422);
      }
      expect(calls.find((c) => c.method === 'keepTemporaryHost')).toBeUndefined();
      await app.close();
    });
  });

  describe('insecure approval flow', () => {
    it('GET /admin/insecure-approvals/pending', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({ method: 'GET', url: '/admin/insecure-approvals/pending' });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      // Every pending request is listed; only the one whose host still waits, unexpired, needs the operator (OVERVIEW-04).
      expect(body.requests.map((request: { id: number }) => request.id)).toEqual([1, 2, 3]);
      expect(body.requests[0].host_id).toBe(42);
      expect(body.needs_operator).toBe(1);
      await app.close();
    });

    it('POST /admin/insecure-approvals/:id/approve', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/insecure-approvals/7/approve',
        payload: { duration_minutes: 30 },
      });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.request).toEqual({ id: 7, status: 'approved' });
      expect(calls.find((c) => c.method === 'insecure.approve')?.args).toEqual([7, 30]);
      await app.close();
    });

    it('POST /admin/insecure-approvals/:id/deny', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/insecure-approvals/9/deny' });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.request).toEqual({ id: 9, status: 'denied' });
      expect(calls.find((c) => c.method === 'insecure.deny')?.args).toEqual([9]);
      await app.close();
    });

    it('POST /admin/insecure-approvals/:id/allow-domain', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/insecure-approvals/3/allow-domain',
        payload: { domain: 'example.com' },
      });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.request).toEqual({ id: 3, status: 'approved' });
      expect(body.domain).toMatchObject({ domain: 'example.com' });
      expect(calls.find((c) => c.method === 'insecure.allowDomain')?.args).toEqual([
        3,
        'example.com',
        null,
        false,
      ]);
      await app.close();
    });

    it('POST /admin/insecure-approvals/:id/allow-domain forwards permanent', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/insecure-approvals/3/allow-domain',
        payload: { domain: 'example.com', permanent: true },
      });
      expect(r.statusCode).toBe(200);
      expect(calls.find((c) => c.method === 'insecure.allowDomain')?.args).toEqual([
        3,
        'example.com',
        null,
        true,
      ]);
      await app.close();
    });

    it('POST /admin/insecure-domain-allows/:id/revoke', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/insecure-domain-allows/2/revoke',
      });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.domain).toMatchObject({ id: 2, domain: 'example.com' });
      expect(calls.find((c) => c.method === 'insecure.revokeDomain')?.args).toEqual([2]);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/reverse-dns', () => {
    it.each([
      ['global', null],
      ['enabled', 'enabled'],
      ['disabled', 'disabled'],
    ])('accepts mode=%s -> service mode=%s', async (mode, _expected) => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/reverse-dns',
        payload: { mode },
      });
      expect(r.statusCode).toBe(200);
      const call = calls.find((c) => c.method === 'setReverseDnsMode');
      expect(call?.args[0]).toBe(42);
      expect(call?.args[1]).toBe(mode);
      await app.close();
    });

    it('rejects unknown mode', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/reverse-dns',
        payload: { mode: 'sometimes' },
      });
      expect(r.statusCode).toBe(422);
      await app.close();
    });
  });

  describe('POST /admin/hosts/:id/model', () => {
    it('passes Codex model overrides through with canonical field names', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/model',
        payload: { model_override: 'gpt-5.6-terra', reasoning_effort_override: 'ultra' },
      });
      expect(r.statusCode).toBe(200);
      const call = calls.find((c) => c.method === 'setModelOverrides');
      expect(call?.args).toEqual([
        42,
        {
          model_override: 'gpt-5.6-terra',
          reasoning_effort_override: 'ultra',
          claude_model_override: undefined,
          includeClaudeOverride: false,
        },
      ]);
      await app.close();
    });

    it('lets a stored Claude effort pin be cleared, and refuses to set one', async () => {
      const { app, calls } = await build({ authenticated: true });
      const cleared = await app.inject({ method: 'POST', url: '/admin/hosts/42/model', payload: { claude_reasoning_effort_override: null } });
      expect(cleared.statusCode).toBe(200);
      expect(calls.find((c) => c.method === 'setModelOverrides')?.args[1]).toMatchObject({ clear_claude_reasoning_effort_override: true });
      const set = await app.inject({ method: 'POST', url: '/admin/hosts/42/model', payload: { claude_reasoning_effort_override: 'high' } });
      expect(set.statusCode).toBe(422);
      await app.close();
    });
  });

  describe('version override routes', () => {
    it('codex-version accepts a semver', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/codex-version',
        payload: { selection: '0.125.0' },
      });
      expect(r.statusCode).toBe(200);
      const call = calls.find((c) => c.method === 'setVersionOverride');
      expect(call?.args).toEqual([42, 'codex', '0.125.0']);
      await app.close();
    });

    it('codex-version global clears override', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/codex-version',
        payload: { selection: 'global' },
      });
      expect(r.statusCode).toBe(200);
      const call = calls.find((c) => c.method === 'setVersionOverride');
      expect(call?.args).toEqual([42, 'codex', null]);
      await app.close();
    });

    it('claude-version accepts numeric body shape (legacy alias)', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/claude-version',
        payload: { claude_client_version_override: '1.2.3' },
      });
      expect(r.statusCode).toBe(200);
      const call = calls.find((c) => c.method === 'setVersionOverride');
      expect(call?.args).toEqual([42, 'claude', '1.2.3']);
      await app.close();
    });

    it.each(['codex', 'claude', 'grok', 'kimi'])('%s-version routes its own engine and aliases', async (engine) => {
      const { app, calls } = await build({ authenticated: true });
      const field = engine === 'codex' ? 'client_version_override' : `${engine}_client_version_override`;
      const r = await app.inject({ method: 'POST', url: `/admin/hosts/42/${engine}-version`, payload: { [field]: '1.2.3' } });
      expect(r.statusCode).toBe(200);
      expect(calls.find((c) => c.method === 'setVersionOverride')?.args).toEqual([42, engine, '1.2.3']);
      await app.close();
    });

    it.each(['codex', 'claude', 'grok', 'kimi'])('%s-version rejects a non-string selection', async (engine) => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: `/admin/hosts/42/${engine}-version`, payload: { selection: 5 } });
      expect(r.statusCode).toBe(422);
      expect(JSON.parse(r.payload).code).toBe('validation_failed');
      expect(calls.find((c) => c.method === 'setVersionOverride')).toBeUndefined();
      await app.close();
    });

    it('agents-version accepts an id and "global"', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r1 = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/agents-version',
        payload: { selection: '17' },
      });
      expect(r1.statusCode).toBe(200);
      const r2 = await app.inject({
        method: 'POST',
        url: '/admin/hosts/42/agents-version',
        payload: { selection: 'global' },
      });
      expect(r2.statusCode).toBe(200);
      const ids = calls.filter((c) => c.method === 'setAgentsDocumentOverride').map((c) => c.args[1]);
      expect(ids).toEqual(['17', null]);
      await app.close();
    });

    it('agents-extra reads, sets and clears the host instructions', async () => {
      const { app, calls } = await build({ authenticated: true });
      const read = await app.inject({ method: 'GET', url: '/admin/hosts/42/agents-extra' });
      expect(read.statusCode).toBe(200);
      expect(read.json()).toMatchObject({
        host_id: 42,
        fqdn: 'vm.example.com',
        content: null,
        size_bytes: 0,
        sha256: null,
        max_bytes: HOST_AGENTS_EXTRA_MAX_BYTES,
      });
      const set = await app.inject({
        method: 'PUT',
        url: '/admin/hosts/42/agents-extra',
        payload: { content: '  Use staging only.\n' },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ host_id: 42, content: 'Use staging only.', size_bytes: 17 });
      expect(set.json().sha256).toMatch(/^[0-9a-f]{64}$/);
      const cleared = await app.inject({ method: 'PUT', url: '/admin/hosts/42/agents-extra', payload: { content: null } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toMatchObject({ content: null, sha256: null });
      expect(calls.filter((c) => c.method === 'setAgentsExtra').map((c) => c.args)).toEqual([
        [42, '  Use staging only.\n'],
        [42, null],
      ]);
      await app.close();
    });

    it('agents-extra rejects oversized text, a missing or wrongly typed content and stray keys', async () => {
      const { app } = await build({ authenticated: true });
      for (const payload of [
        { content: 'x'.repeat(HOST_AGENTS_EXTRA_MAX_BYTES + 1) },
        {},
        { content: 42 },
        { content: 'ok', extra: true },
      ]) {
        const r = await app.inject({ method: 'PUT', url: '/admin/hosts/42/agents-extra', payload });
        expect(r.statusCode, JSON.stringify(payload).slice(0, 40)).toBe(422);
        expect(r.json().error?.code ?? r.json().code).toBe('validation_failed');
      }
      const badId = await app.inject({ method: 'GET', url: '/admin/hosts/abc/agents-extra' });
      expect(badId.statusCode).toBe(422);
      await app.close();
    });

    it('secret-scope reads unrestricted, restricts, empties and lifts the scope', async () => {
      const { app, calls } = await build({ authenticated: true });
      const read = await app.inject({ method: 'GET', url: '/admin/hosts/42/secret-scope' });
      expect(read.statusCode).toBe(200);
      expect(read.json()).toMatchObject({ host_id: 42, fqdn: 'vm.example.com', restricted: false, scope: null });
      const set = await app.inject({ method: 'PUT', url: '/admin/hosts/42/secret-scope', payload: { scope: ['Tower.*', 'gh-pat'] } });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ restricted: true, scope: ['gh-pat', 'tower.*'] });
      const none = await app.inject({ method: 'PUT', url: '/admin/hosts/42/secret-scope', payload: { scope: [] } });
      expect(none.json()).toMatchObject({ restricted: true, scope: [] });
      const lifted = await app.inject({ method: 'PUT', url: '/admin/hosts/42/secret-scope', payload: { scope: null } });
      expect(lifted.json()).toMatchObject({ restricted: false, scope: null });
      expect(calls.filter((c) => c.method === 'setSecretScope').map((c) => c.args)).toEqual([
        [42, ['Tower.*', 'gh-pat']],
        [42, []],
        [42, null],
      ]);
      for (const payload of [{}, { scope: 'tower.*' }, { scope: ['*'] }, { scope: [], extra: 1 }]) {
        const r = await app.inject({ method: 'PUT', url: '/admin/hosts/42/secret-scope', payload });
        expect(r.statusCode, JSON.stringify(payload)).toBe(422);
      }
      await app.close();
    });

    it('agents-extra requires an admin session', async () => {
      const { app, calls } = await build({ authenticated: false });
      for (const method of ['GET', 'PUT'] as const) {
        const r = await app.inject({ method, url: '/admin/hosts/42/agents-extra', payload: method === 'PUT' ? { content: 'x' } : undefined });
        expect(r.statusCode).toBe(401);
      }
      expect(calls.filter((c) => c.method === 'setAgentsExtra')).toEqual([]);
      await app.close();
    });
  });
  describe('fleet insecure window', () => {
    it('opens with the requested duration and reports what it touched', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/insecure/window',
        payload: { duration_minutes: 600 },
      });

      expect(r.statusCode).toBe(200);
      expect(calls).toContainEqual({ method: 'insecure.openFleetWindow', args: [600] });
      expect(r.json().fleet_window).toMatchObject({
        open: true,
        window_minutes: 600,
        hosts_opened: 3,
        approvals_resolved: 2,
      });
    });

    it('falls back to a working day when no duration is given', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/insecure/window' });

      expect(r.statusCode).toBe(200);
      expect(calls).toContainEqual({ method: 'insecure.openFleetWindow', args: [480] });
    });

    it('rejects a duration past the 24-hour ceiling', async () => {
      const { app } = await build({ authenticated: true });
      const r = await app.inject({
        method: 'POST',
        url: '/admin/hosts/insecure/window',
        payload: { duration_minutes: 5000 },
      });

      expect(r.statusCode).toBe(422);
    });

    it('closes and says how much it shut', async () => {
      const { app, calls } = await build({ authenticated: true });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/insecure/window/close' });

      expect(r.statusCode).toBe(200);
      expect(calls).toContainEqual({ method: 'insecure.closeFleetWindow', args: ['manual'] });
      expect(r.json().fleet_window).toMatchObject({
        open: false,
        hosts_disabled: 3,
        domains_expired: 1,
      });
    });

    it('needs an admin session like every other mutation here', async () => {
      const { app } = await build({ authenticated: false });
      const r = await app.inject({ method: 'POST', url: '/admin/hosts/insecure/window' });
      expect(r.statusCode).toBe(401);
    });
  });
});
