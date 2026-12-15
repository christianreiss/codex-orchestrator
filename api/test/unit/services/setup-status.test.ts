import { createReadStream, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { registerHealthRoutes } from '../../../src/routes/health.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../src/env.js';
import type { Keyring } from '../../../src/security/keyring.js';
import { SetupStatusService } from '../../../src/services/setup-status.js';
import { DEFAULT_SERVER_RETENTION, RETENTION_POLICY_KEY } from '../../../src/services/server-retention/policy.js';
import { SETUP_WIZARD_STATE_KEY } from '../../../src/services/setup-wizard.js';
import { OwnerUnavailableError } from '../../../src/control-plane/commands.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { SUPPORTED_WRAPPER_PLATFORMS } from '../../../src/services/wrapper-bin-registry.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

let dir: string;
const owners: MemoryOwner[] = [];

beforeEach(() => {
  vi.mocked(createReadStream).mockClear();
  dir = mkdtempSync(join(tmpdir(), 'setup-status-'));
});

afterEach(() => {
  for (const memory of owners.splice(0)) memory.close();
  rmSync(dir, { recursive: true, force: true });
});

function installation(...args: Parameters<typeof memoryOwner>): MemoryOwner {
  const memory = memoryOwner(...args);
  owners.push(memory);
  return memory;
}

function service({ db }: MemoryOwner, env: Partial<Env> = {}): SetupStatusService {
  return new SetupStatusService(
    db,
    { MIGRATIONS_DIR: dir, DATA_ROOT: dir, PUBLIC_BASE_URL: 'https://o.example', ...env } as Env,
    {} as Keyring,
  );
}

function wizardRow(engines: string[] | null) {
  return {
    name: SETUP_WIZARD_STATE_KEY,
    version: JSON.stringify({ completed_at: null, dismissed_at: null, last_step: 'engines', engines }),
    updatedAt: '2026-09-23T00:00:00Z',
  };
}

function installWrapperFixture() {
  const binary = 'verified-wrapper';
  const sha256 = createHash('sha256').update(binary).digest('hex');
  for (const platform of SUPPORTED_WRAPPER_PLATFORMS) {
    const root = join(dir, 'wrapper', 'v2', 'bin', 'cxx', platform);
    mkdirSync(join(root, 'v1.0.0'), { recursive: true });
    writeFileSync(join(root, 'v1.0.0', 'cxx'), binary);
    const [os, arch] = platform.split('-');
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({
      engine: 'cxx', os, arch, current: '1.0.0',
      builds: [{ version: '1.0.0', sha256, size_bytes: Buffer.byteLength(binary) }],
    }));
  }
  return binary;
}

describe('SetupStatusService', () => {
  it('uses only critical checks and retains verified digests across public readiness requests', async () => {
    installWrapperFixture();
    const { db } = installation();
    const app = Fastify();
    try {
      await registerHealthRoutes(app, {
        db,
        env: { MIGRATIONS_DIR: dir, DATA_ROOT: dir, PUBLIC_BASE_URL: 'https://o.example' } as Env,
        keyring: {} as Keyring,
      } as RouteContext);
      for (let i = 0; i < 2; i++) {
        const response = await app.inject({ method: 'GET', url: '/readyz' });
        const checks = response.json().checks;
        expect(checks.map((check: { id: string }) => check.id)).toEqual([
          'database', 'migrations', 'runner', 'signer', 'wrappers', 'public_base_url',
        ]);
        expect(checks).toContainEqual(expect.objectContaining({ id: 'wrappers', ok: true }));
      }
      expect(createReadStream).toHaveBeenCalledTimes(SUPPORTED_WRAPPER_PLATFORMS.length);
    } finally {
      await app.close();
    }
  });

  it('reuses verified wrapper digests between polls and rechecks changed binaries', async () => {
    const binary = installWrapperFixture();
    const checker = service(installation());
    const wrappers = async () => (await checker.status()).checks.find(check => check.id === 'wrappers');
    expect(await wrappers()).toMatchObject({ ok: true });
    expect(createReadStream).toHaveBeenCalledTimes(SUPPORTED_WRAPPER_PLATFORMS.length);
    expect(await wrappers()).toMatchObject({ ok: true });
    expect(createReadStream).toHaveBeenCalledTimes(SUPPORTED_WRAPPER_PLATFORMS.length);

    const path = join(dir, 'wrapper', 'v2', 'bin', 'cxx', SUPPORTED_WRAPPER_PLATFORMS[0]!, 'v1.0.0', 'cxx');
    writeFileSync(path, 'corrupt!-wrapper'); // Same size; mtime must invalidate the cached digest.
    utimesSync(path, 1_800_000_000, 1_800_000_000);
    expect(await wrappers()).toMatchObject({ ok: false, detail: expect.stringContaining('checksum mismatch') });
    expect(createReadStream).toHaveBeenCalledTimes(SUPPORTED_WRAPPER_PLATFORMS.length + 1);
    writeFileSync(path, binary);
    utimesSync(path, 1_800_000_001, 1_800_000_001);
    expect(await wrappers()).toMatchObject({ ok: true });
    expect(createReadStream).toHaveBeenCalledTimes(SUPPORTED_WRAPPER_PLATFORMS.length + 2);
    // Release tools may atomically replace an artifact while preserving its build timestamp.
    const replacement = path + '.new';
    writeFileSync(replacement, 'corrupt!-wrapper');
    utimesSync(replacement, 1_800_000_001, 1_800_000_001);
    renameSync(replacement, path);
    expect(await wrappers()).toMatchObject({ ok: false, detail: expect.stringContaining('checksum mismatch') });
    expect(createReadStream).toHaveBeenCalledTimes(SUPPORTED_WRAPPER_PLATFORMS.length + 3);
  });

  it('builds auth next actions from configured engines and adds fleet defaults before the first host', async () => {
    const db = installation();
    const status = await service(db, { DEFAULT_HOST_ENGINES: 'codex' }).status();

    expect(status.default_engines).toEqual(['codex']);
    expect(status.next_actions.map((action) => action.id)).toEqual([
      'auth_codex',
      'fleet_defaults',
      'first_host',
      'server_cleanup',
    ]);
    expect(status.next_actions.find((action) => action.id === 'fleet_defaults')).toEqual({
      id: 'fleet_defaults',
      complete: false,
      label: 'Save fleet model defaults',
      href: '/admin/setup?step=defaults',
    });
    expect(status.checks[0]).toMatchObject({ id: 'database', ok: true });
  });

  it('prefers the wizard engine answer over configured engines', async () => {
    const db = installation({ versions: [wizardRow(['claude'])] });
    const status = await service(db, { DEFAULT_HOST_ENGINES: 'codex' }).status();

    expect(status.configured_engines).toEqual(['codex']);
    expect(status.default_engines).toEqual(['claude']);
    expect(status.next_actions.filter((action) => action.id.startsWith('auth_')).map((a) => a.id)).toEqual([
      'auth_claude',
    ]);
  });

  it('includes Grok auth readiness without requiring the other provider logins', async () => {
    const db = installation({ versions: [wizardRow(['grok'])] });
    const status = await service(db).status();
    expect(status.default_engines).toEqual(['grok']);
    expect(status.next_actions.filter(action => action.id.startsWith('auth_')).map(action => action.id)).toEqual(['auth_grok']);
    expect(status.canonical_auth.grok).toBe(false);
  });

  it('treats an empty wizard answer as "no engines yet" and asks for no credential', async () => {
    const db = installation({ versions: [wizardRow([])] });
    const status = await service(db, { DEFAULT_HOST_ENGINES: 'codex,claude' }).status();

    expect(status.default_engines).toEqual([]);
    expect(status.next_actions.filter((action) => action.id.startsWith('auth_'))).toEqual([]);
    expect(status.next_actions.map((action) => action.id)).toContain('fleet_defaults');
  });

  it('labels the sign-in action in the operator vocabulary', async () => {
    const status = await service(installation(), { DEFAULT_HOST_ENGINES: 'codex' }).status();
    expect(status.next_actions.find((action) => action.id === 'auth_codex')?.label).toBe('Sign in to Codex');
  });

  it('names the fix in the origin mismatch warning', async () => {
    const status = await service(installation(), { PUBLIC_BASE_URL: 'https://console.example.org' }).status('https://other.example.org');
    expect(status.warnings.find((warning) => warning.startsWith('Browser origin'))).toContain('bin/install.sh --only urls');
  });

  it('marks fleet defaults complete only for a Codex client config row', async () => {
    const at = '2026-09-23T00:00:00Z';
    const config = (engine: string) => ({
      clientConfigDocuments: [
        { id: 1, engine, sha256: 'a'.repeat(64), body: '', settings: null, sourceHostId: null, createdAt: at, updatedAt: at },
      ],
    });

    const pick = (status: Awaited<ReturnType<SetupStatusService['status']>>) =>
      status.next_actions.find((action) => action.id === 'fleet_defaults')?.complete;
    expect(pick(await service(installation(config('claude'))).status())).toBe(false);
    expect(pick(await service(installation(config('codex'))).status())).toBe(true);
  });

  it('leaves an engine switched off with a padded value out of the runner check', async () => {
    const row = (name: string, version: string) => ({ name, version, updatedAt: '2026-09-23T00:00:00Z' });
    const memory = installation({ versions: [row('runner_health', 'ok'), row('runner_health_grok', 'fail'), row('grok_engine_disabled', 'TRUE ')] });
    const status = await service(memory, {
      AUTH_RUNNER_URL: 'http://runner.invalid',
      AUTH_RUNNER_SHARED_SECRET: 'fixture',
      DEFAULT_HOST_ENGINES: 'codex,grok',
    }).status();
    expect(status.checks.find((check) => check.id === 'runner')?.ok).toBe(true);
  });

  describe('runner health is not a credential verdict (SETUP-01)', () => {
    const at = '2026-12-01T08:00:00Z';
    const row = (name: string, version: string) => ({ name, version, updatedAt: at });
    const runnerEnv = { AUTH_RUNNER_URL: 'http://runner.example/verify', AUTH_RUNNER_SHARED_SECRET: 'fixture' };
    const runnerCheck = async (memory: MemoryOwner, env: Partial<Env> = {}) =>
      (await service(memory, { ...runnerEnv, ...env }).status()).checks.find((check) => check.id === 'runner');

    it('passes on a healthy runner while the stored credential failed its check', async () => {
      // An expired login: the worker wrote the verdict; boot found the runner healthy.
      const memory = installation({ versions: [row('runner_state', 'fail'), row('runner_last_fail', at), row('runner_health', 'ok')] });
      expect(await runnerCheck(memory)).toMatchObject({ ok: true, detail: 'last probe healthy for Codex' });
      expect((await service(memory, runnerEnv).readiness()).checks.find((check) => check.id === 'runner')?.ok).toBe(true);
    });

    it('keeps /readyz from failing on a credential that failed its check', async () => {
      installWrapperFixture();
      const memory = installation({ versions: [row('runner_state', 'fail'), row('runner_health', 'ok')] });
      const app = Fastify();
      try {
        await registerHealthRoutes(app, {
          db: memory.db,
          env: { MIGRATIONS_DIR: dir, DATA_ROOT: dir, PUBLIC_BASE_URL: 'https://o.example', ...runnerEnv } as Env,
          keyring: {} as Keyring,
        } as RouteContext, async () => {
          // This fixture has no migration files and no signing key; those two
          // checks are stubbed passing, so the real runner check decides.
          const fixtureLimited = new Set(['migrations', 'signer']);
          const checks = (await service(memory, runnerEnv).readiness()).checks.map((check) =>
            fixtureLimited.has(check.id) ? { ...check, ok: true } : check);
          return { checks, critical_complete: checks.filter((check) => check.critical).every((check) => check.ok) };
        });
        const response = await app.inject({ method: 'GET', url: '/readyz' });
        expect(response.json().checks).toContainEqual(expect.objectContaining({ id: 'runner', ok: true }));
        expect(response.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it('fails on runner health and names the engines it cannot check', async () => {
      const memory = installation({ versions: [row('runner_state', 'ok'), row('runner_state_claude', 'ok'), row('runner_health', 'ok'), row('runner_health_claude', 'fail')] });
      expect(await runnerCheck(memory, { DEFAULT_HOST_ENGINES: 'codex,claude' })).toMatchObject({
        ok: false, critical: true, detail: 'cannot check Claude credentials',
      });
    });

    it('reads the wizard\'s engines, not DEFAULT_HOST_ENGINES', async () => {
      const memory = installation({ versions: [wizardRow(['claude']), row('runner_health', 'fail'), row('runner_health_claude', 'ok')] });
      expect(await runnerCheck(memory, { DEFAULT_HOST_ENGINES: 'codex' })).toMatchObject({ ok: true, detail: 'last probe healthy for Claude' });
    });

    it('says the health was never probed rather than failing an engine', async () => {
      expect(await runnerCheck(installation())).toMatchObject({ ok: false, detail: 'health not checked yet' });
    });

    it('reports runner health per engine, and unconfigured without a runner', async () => {
      const memory = installation({ versions: [row('runner_health', 'ok'), row('runner_health_kimi', 'fail')] });
      expect((await service(memory, runnerEnv).status()).runner_health).toEqual({ codex: 'ok', claude: null, grok: null, kimi: 'fail' });
      expect((await service(memory).status()).runner_health).toEqual({
        codex: 'unconfigured', claude: 'unconfigured', grok: 'unconfigured', kimi: 'unconfigured',
      });
    });

    it('lets /readyz re-probe a failing runner in the background, at most every 15 s', async () => {
      const healthy = { available: true, version_matches: true };
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok', engines: { codex: healthy, claude: healthy, grok: healthy, kimi: healthy } }) });
      vi.stubGlobal('fetch', fetch);
      try {
        const stale = { name: 'runner_health', version: 'fail', updatedAt: new Date(Date.now() - 60_000).toISOString() };
        const memory = installation({ versions: [stale] });
        const checker = service(memory, runnerEnv);
        // The answer never waits for the probe: it reports the stored failure.
        expect((await checker.readiness()).checks.find((check) => check.id === 'runner')?.ok).toBe(false);
        await vi.waitFor(() => expect(memory.owner.state.snapshot().setting('runner_health')).toBe('ok'));
        expect((await checker.readiness()).checks.find((check) => check.id === 'runner')?.ok).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);

        const fresh = installation({ versions: [{ ...stale, updatedAt: new Date().toISOString() }] });
        await service(fresh, runnerEnv).readiness();
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('re-probes the runner on Check again and reports the fresh health', async () => {
      const healthy = { available: true, version_matches: true };
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok', engines: { codex: healthy, claude: healthy, grok: healthy, kimi: healthy } }) });
      vi.stubGlobal('fetch', fetch);
      try {
        const memory = installation({ versions: [row('runner_health', 'fail')] });
        const checker = service(memory, runnerEnv);
        expect((await checker.status()).checks.find((check) => check.id === 'runner')?.ok).toBe(false);
        const [first, second] = await Promise.all([checker.probeRunner(), checker.probeRunner()]);
        expect(fetch).toHaveBeenCalledTimes(1); // concurrent calls share one probe
        expect(fetch).toHaveBeenCalledWith('http://runner.example/health', expect.anything());
        for (const status of [first, second]) {
          expect(status.checks.find((check) => check.id === 'runner')).toMatchObject({ ok: true });
          expect(status.runner_health.codex).toBe('ok');
        }
        // Health only: the probe never writes a credential verdict.
        expect(memory.owner.state.snapshot().setting('runner_state')).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  // The process ends with its owner, so there is no degraded answer: nothing may call the last known state ready.
  it('reports nothing once the owner is lost', async () => {
    const memory = installation();
    vi.spyOn(memory.owner, 'assertOwner').mockImplementation(() => {
      throw new OwnerUnavailableError('Control-plane owner lost');
    });
    await expect(service(memory).status()).rejects.toThrow('Control-plane owner lost');
    await expect(service(memory).readiness()).rejects.toThrow('Control-plane owner lost');
    const app = Fastify();
    try {
      await registerHealthRoutes(app, { db: memory.db, env: { MIGRATIONS_DIR: dir, DATA_ROOT: dir } as Env, keyring: {} as Keyring } as RouteContext);
      expect((await app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBeGreaterThanOrEqual(500);
      expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('reports record limits as a non-critical check with the table to clean up', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, version: '1', updatedAt: '2026-12-12T00:00:00Z' }));
    const memory = installation({ versions: rows }, { rowsPerTable: 10 });
    const status = await service(memory).status();
    expect(status.checks.at(-1)).toMatchObject({ id: 'capacity', ok: false, critical: false, detail: expect.stringContaining('8 of 10 rows in versions') });
    // Forwarded headers are a warning too, and not part of readiness.
    expect(status.checks).toContainEqual(expect.objectContaining({ id: 'forwarded_headers', critical: false }));
    // One fact once: the check row carries it, not a second warning.
    expect(status.warnings.some((warning) => warning.startsWith('Record limit'))).toBe(false);
    expect((await service(memory).readiness()).checks.map((check) => check.id)).not.toContain('capacity');
  });

  it.each([true, false])('keeps the cleanup action open while automatic cleanup is off (armed: %s)', async (armed) => {
    const policy = { name: RETENTION_POLICY_KEY, version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed }), updatedAt: '2026-12-12T00:00:00Z' };
    const status = await service(installation({ versions: [policy] })).status();
    expect(status.next_actions.find((action) => action.id === 'server_cleanup')).toMatchObject({ complete: armed, href: '/admin/settings?group=retention' });
  });
});
