import { registerAdminSettingsRoutes } from '../../../src/routes/admin/settings/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { createDbFake, asDatabase } from '../../helpers/db-fake.js';
import { hosts as hostsTable, versions as versionsTable, logs as logsTable } from '../../../src/db/schema.js';
import { Keyring } from '../../../src/security/keyring.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { assertContract } from '../../helpers/contract-schema.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { SUPPORTED_WRAPPER_PLATFORMS } from '../../../src/services/wrapper-bin-registry.js';

const env = {
  INSTALLATION_ID: 'inst-test',
  ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', // 32 bytes b64
  INSECURE_GRACE_MINUTES: 60,
  PUBLIC_BASE_URL: 'https://orchestrator.example',
  STATIC_ROOT: '',
} as unknown as Parameters<typeof buildHostApiTestApp>[0]['env'];

describe('GET /versions', () => {
  it.each([
    { url: '/versions?engine=claude', headers: {} },
    { url: '/versions', headers: { 'x-engine': 'claude' } },
  ])('serves the requested Claude snapshot via $url / $headers', async ({ url, headers }) => {
    const db = createDbFake();
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.132.0' },
      { name: 'client_version_claude', version: '2.1.200' },
      { name: 'runner_state', version: 'ok' },
      { name: 'runner_state_claude', version: 'fail' },
    ]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      const response = await app.inject({ method: 'GET', url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ engine: 'claude', client_version: '2.1.200', runner_state: 'fail' });
    } finally {
      await app.close();
    }
  });

  it.each([
    { url: '/versions?engine=other', headers: {} },
    { url: '/versions?engine=codex', headers: { 'x-engine': 'claude' } },
  ])('rejects malformed or conflicting public engine hints', async ({ url, headers }) => {
    const db = createDbFake();
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('returns the version snapshot when api_disabled is off', async () => {
    const db = createDbFake();
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.42.0' },
      { name: 'wrapper_version_codex', version: '1.0.0' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const keyring = makeKeyring();
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring });
    const r = await app.inject({ method: 'GET', url: '/versions' });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    assertContract('versions.schema.json', body);
    expect(body.status).toBe('ok');
    expect(body.client_version).toBe('0.42.0');
    expect(body.wrapper_version).toBe('1.0.0');
    expect(body.auto_update_enabled).toBe(true);
    expect(body.installation_id).toBe('inst-test');
    await app.close();
  });

  it('returns 503 when api_disabled is on', async () => {
    const db = createDbFake();
    db.tables.set(versionsTable, [{ name: 'api_disabled', version: '1' }]);
    const keyring = makeKeyring();
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring });
    const r = await app.inject({ method: 'GET', url: '/versions' });
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.payload)).toMatchObject({ status: 'error', code: 'api_disabled' });
    await app.close();
  });
});

describe('POST /cron/check', () => {
  it.each([undefined, '0.130.0'])('provisions a missing native CLI after choosing Latest over %s', async (legacy) => {
    const db = createDbFake();
    const apiKey = 'codex-version-selection-fixture';
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, legacy ? [{ name: 'client_version', version: legacy }] : []);
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ tag_name: 'rust-v0.171.0' }), { status: 200 }),
    );
    const ctx = { db: db as never, env, keyring: makeKeyring() };
    const app = await buildHostApiTestApp(ctx);
    try {
      await registerAdminSettingsRoutes(app, ctx);
      const select = await app.inject({ method: 'POST', url: '/admin/codex-version', headers: { 'x-test-admin-id': '1' }, payload: { selection: 'latest' } });
      expect(select.statusCode).toBe(200);
      const check = await app.inject({ method: 'POST', url: '/cron/check', headers: { authorization: `Bearer ${apiKey}` }, payload: { engine: 'codex' } });
      expect(check.statusCode).toBe(200);
      expect(check.json()).toMatchObject({ action: 'update', target_version: '0.171.0' });
    } finally {
      upstream.mockRestore();
      await app.close();
    }
  });

  it.each([[null, '0.171.0'], ['0.165.0', '0.165.0']] as const)('serves the FreeBSD port target with host pin %s', async (pin, target) => {
    const db = createDbFake();
    const apiKey = 'freebsd-platform-fixture';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), clientVersionOverride: pin }]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.170.0' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const dataRoot = await mkdtemp(join(tmpdir(), 'pfsense-cron-'));
    const dir = join(dataRoot, 'wrapper', 'v2', 'ports', 'pfsense');
    await mkdir(dir, { recursive: true });
    const app = await buildHostApiTestApp({ db: db as never, env: { ...env, DATA_ROOT: dataRoot }, keyring: makeKeyring() });
    try {
      const headers = { authorization: `Bearer ${apiKey}`, 'x-wrapper-platform': 'freebsd-amd64' };
      const check = (client_version: string | null, wrapper_version = '0.9.225') =>
        app.inject({ method: 'POST', url: '/cron/check', headers, payload: { engine: 'codex', client_version, wrapper_version } });
      expect((await check(null)).statusCode).toBe(503);
      expect((await check('0.167.0')).json()).toMatchObject({ action: 'no_update' });
      await writeFile(join(dir, 'accepted-version'), '0.171.0\n');
      expect((await check('0.167.0', '0.9.224')).json()).toMatchObject({ action: 'no_update' });
      const response = await check('0.160.0');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ action: 'update', target_version: target });
    } finally {
      await app.close();
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it('does not send a legacy Codex pin to a Claude client with no recorded version', async () => {
    const db = createDbFake();
    const apiKey = 'sk-claude-target-isolation-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'codex,claude' }]);
    db.tables.set(versionsTable, [
      { name: 'client_version', version: '0.137.0' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      const response = await app.inject({
        method: 'POST', url: '/cron/check',
        headers: { authorization: `Bearer ${apiKey}`, 'x-engine': 'claude' },
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ action: 'no_update' });
      expect(response.json()).not.toHaveProperty('target_version');
    } finally {
      await app.close();
    }
  });

  // API-HOST-01: the signed config always baked auto-update on for an unset
  // fleet row; /cron/check and /versions now agree with it instead of off.
  it('treats an unset fleet auto-update row as on', async () => {
    const db = createDbFake();
    const apiKey = 'sk-host-update-default-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), autoUpdateOverride: null }]);
    db.tables.set(versionsTable, [{ name: 'client_version_codex', version: '0.132.0' }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      const cron = await app.inject({
        method: 'POST', url: '/cron/check',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { client_version: '0.130.0' },
      });
      expect(cron.statusCode).toBe(200);
      expect(cron.json()).toMatchObject({ action: 'update', target_version: '0.132.0' });
      expect((await app.inject({ method: 'GET', url: '/versions' })).json().auto_update_enabled).toBe(true);
    } finally {
      await app.close();
    }
  });

  it.each(['codex', 'claude'] as const)('honors host auto-update enable/disable/inherit for %s', async (engine) => {
    for (const fleetEnabled of [true, false]) {
      for (const override of [null, 0, 1]) {
        const db = createDbFake();
        const apiKey = 'sk-host-update-policy-test';
        db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'codex,claude', autoUpdateOverride: override }]);
        db.tables.set(versionsTable, [
          { name: 'client_version_codex', version: '0.132.0' },
          { name: 'client_version_claude', version: '2.1.200' },
          { name: 'auto_update_enabled', version: fleetEnabled ? '1' : '0' },
        ]);
        const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
        try {
          const response = await app.inject({
            method: 'POST', url: '/cron/check',
            headers: { authorization: `Bearer ${apiKey}`, 'x-engine': engine },
            payload: { client_version: engine === 'claude' ? '2.1.100' : '0.130.0' },
          });
          expect(response.statusCode).toBe(200);
          const enabled = override === null ? fleetEnabled : override === 1;
          expect(response.json().action).toBe(enabled ? 'update' : 'disable');
          if (enabled) expect(response.json().target_version).toBe(engine === 'claude' ? '2.1.200' : '0.132.0');
        } finally {
          await app.close();
        }
      }
    }
  });

  it('normalizes labeled codex-cli versions before deciding client updates', async () => {
    const db = createDbFake();
    const apiKey = 'sk-codex-cron-test';
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.130.0' },
      { name: 'wrapper_version_codex', version: '0.6.2' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/cron/check',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        client_version: 'codex-cli 0.130.0',
        wrapper_version: '0.6.2',
      }),
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({
      action: 'no_update',
      wrapper: { action: 'no_update' },
    });
    await app.close();
  });

  it('resolves latest codex target before comparing client versions', async () => {
    const db = createDbFake();
    const apiKey = 'sk-codex-cron-test';
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: 'latest' },
      { name: 'github_release_codex-cli', version: '{"tag_name":"rust-v0.137.0"}', updatedAt: '2099-01-01T00:00:00Z' },
      { name: 'wrapper_version_codex', version: '0.6.2' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/cron/check',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        client_version: '0.130.0',
        wrapper_version: '0.6.2',
      }),
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({
      action: 'update',
      target_version: '0.137.0',
      tag: '0.137.0',
      enforce_exact: false,
      wrapper: { action: 'no_update' },
    });
    await app.close();
  });

  it('uses the settings codex lock as an exact cron target', async () => {
    const db = createDbFake();
    const apiKey = 'sk-codex-cron-test';
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: 'latest' },
      { name: 'client_available', version: '0.137.0' },
      { name: 'client_version_lock', version: '0.130.0' },
      { name: 'wrapper_version_codex', version: '0.6.2' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/cron/check',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        client_version: '0.137.0',
        wrapper_version: '0.6.2',
      }),
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({
      action: 'update',
      target_version: '0.130.0',
      tag: '0.130.0',
      enforce_exact: true,
      wrapper: { action: 'no_update' },
    });
    await app.close();
  });

  it('stamps last_cron_check for cron but not for a probe', async () => {
    // A wrapper re-resolving its engine target on the way out of an interactive
    // session asks /cron/check the same question cron does. Letting it stamp
    // last_cron_check would keep the field fresh on a host whose cron is dead.
    const run = async (probe: boolean) => {
      const db = createDbFake();
      const apiKey = 'sk-codex-cron-test';
      db.tables.set(hostsTable, [hostRow(apiKey)]);
      db.tables.set(versionsTable, [
        { name: 'client_version_codex', version: '0.137.0' },
        { name: 'wrapper_version_codex', version: '0.6.2' },
        { name: 'auto_update_enabled', version: '1' },
      ]);
      const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
      const r = await app.inject({
        method: 'POST',
        url: '/cron/check',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        payload: JSON.stringify({
          engine: 'codex',
          client_version: '0.130.0',
          wrapper_version: '0.6.2',
          ...(probe ? { probe: true } : {}),
        }),
      });
      await app.close();
      const row = (db.tables.get(hostsTable) as Array<{ lastCronCheck: string | null }>)[0]!;
      return { body: JSON.parse(r.payload), lastCronCheck: row.lastCronCheck };
    };

    const cron = await run(false);
    const probe = await run(true);
    // Same answer either way — the probe only differs in what it writes.
    expect(probe.body).toMatchObject({ action: 'update', target_version: '0.137.0' });
    expect(cron.body).toMatchObject({ action: 'update', target_version: '0.137.0' });
    expect(cron.lastCronCheck).not.toBeNull();
    expect(probe.lastCronCheck).toBeNull();
  });

  it('records a newer running cxx version, and never a lower one', async () => {
    // A host whose engine install fails never reaches /cron/report. Its check
    // already names the cxx it runs, so a finished cxx update must not look stuck.
    const run = async (stored: string | null, wrapper_version: string, probe = false) => {
      const db = createDbFake();
      const apiKey = 'sk-codex-cron-test';
      db.tables.set(hostsTable, [{ ...hostRow(apiKey), wrapperVersion: stored }]);
      db.tables.set(versionsTable, [
        { name: 'client_version_codex', version: '0.137.0' },
        { name: 'wrapper_version_codex', version: '1.1.22' },
        { name: 'auto_update_enabled', version: '1' },
      ]);
      const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
      const r = await app.inject({
        method: 'POST',
        url: '/cron/check',
        headers: { authorization: `Bearer ${apiKey}` },
        payload: { engine: 'codex', client_version: '0.130.0', wrapper_version, ...(probe ? { probe: true } : {}) },
      });
      await app.close();
      expect(r.statusCode).toBe(200);
      return (db.tables.get(hostsTable) as Array<{ wrapperVersion: string | null; lastCronCheck: string | null }>)[0]!;
    };

    expect((await run('1.1.12', '1.1.22')).wrapperVersion).toBe('1.1.22');
    expect((await run(null, '1.1.22')).wrapperVersion).toBe('1.1.22');
    expect((await run('1.1.22', '1.1.12')).wrapperVersion).toBe('1.1.22');
    expect((await run('1.1.12', '2025.11.30-1')).wrapperVersion).toBe('1.1.12');
    const probe = await run('1.1.12', '1.1.22', true);
    expect(probe.wrapperVersion).toBe('1.1.22');
    expect(probe.lastCronCheck).toBeNull();
  });

  it('serves a per-host client pin as an exact target', async () => {
    // hosts.client_version_override was write-only before: the admin UI accepted
    // a pin and echoed it back, but no wrapper ever saw it.
    const db = createDbFake();
    const apiKey = 'sk-codex-cron-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), clientVersionOverride: '0.132.0' }]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.137.0' },
      { name: 'wrapper_version_codex', version: '0.6.2' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/cron/check',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'codex',
        client_version: '0.137.0',
        wrapper_version: '0.6.2',
      }),
    });
    expect(r.statusCode).toBe(200);
    // The host is already at the fleet target, so only an exact host pin can
    // produce an update here — and it must be able to move the host down to it.
    expect(JSON.parse(r.payload)).toMatchObject({
      action: 'update',
      target_version: '0.132.0',
      enforce_exact: true,
    });
    await app.close();
  });

  it('returns a platform-specific wrapper URL based on X-Wrapper-Platform', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'codex-auth-wrapper-'));
    const binaryContents = 'darwin arm64 test binary';
    const binarySha = createHash('sha256').update(binaryContents).digest('hex');
    const binaryPath = join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', 'darwin-arm64', 'v1.0.1', 'cxx');
    await mkdir(dirname(binaryPath), { recursive: true });
    await writeFile(binaryPath, binaryContents);
    await writeFile(
      join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', 'darwin-arm64', 'manifest.json'),
      JSON.stringify({
        engine: 'cxx',
        os: 'darwin',
        arch: 'arm64',
        current: '1.0.1',
        builds: [
          {
            version: '1.0.1',
            sha256: binarySha,
            size_bytes: Buffer.byteLength(binaryContents),
            signature: null,
            published_at: '2026-05-18T00:00:00Z',
          },
        ],
      }),
    );
    const db = createDbFake();
    const apiKey = 'sk-codex-cron-test';
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.130.0' },
      { name: 'wrapper_version_codex', version: '1.0.1' },
      { name: 'wrapper_sha256_codex', version: 'a'.repeat(64) },
      {
        name: 'wrapper_url_codex',
        version: 'https://orchestrator.example/wrapper/v2/bin/codex/darwin-arm64/v1.0.1/cdx',
      },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    let app: Awaited<ReturnType<typeof buildHostApiTestApp>> | null = null;
    try {
      app = await buildHostApiTestApp({
        db: asDatabase(db),
        env: { ...env, DATA_ROOT: dataRoot },
        keyring: makeKeyring(),
      });
      const r = await app.inject({
        method: 'POST',
        url: '/cron/check',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'x-wrapper-platform': 'darwin-arm64',
        },
        payload: JSON.stringify({
          engine: 'codex',
          client_version: '0.130.0',
          wrapper_version: '1.0.0',
        }),
      });
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.payload);
      expect(body.wrapper.action).toBe('update');
      expect(body.wrapper.target_version).toBe('1.0.1');
      expect(body.wrapper.url).toBe(
        'https://orchestrator.example/wrapper/v2/bin/cxx/darwin-arm64/v1.0.1/cxx',
      );
      // SHA must match the requested platform manifest, not the configured URL.
      expect(body.wrapper.sha256).toBe(binarySha);
    } finally {
      await app?.close();
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it('does not offer a Linux wrapper when the requested Darwin arm64 artifact is missing', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'codex-auth-wrapper-partial-'));
    const binaryContents = 'linux-only binary';
    const binarySha = createHash('sha256').update(binaryContents).digest('hex');
    const binaryPath = join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', 'linux-amd64', 'v1.0.1', 'cxx');
    await mkdir(dirname(binaryPath), { recursive: true });
    await writeFile(binaryPath, binaryContents);
    await writeFile(
      join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', 'linux-amd64', 'manifest.json'),
      JSON.stringify({
        engine: 'cxx',
        os: 'linux',
        arch: 'amd64',
        current: '1.0.1',
        builds: [
          {
            version: '1.0.1',
            sha256: binarySha,
            size_bytes: Buffer.byteLength(binaryContents),
          },
        ],
      }),
    );
    const db = createDbFake();
    const apiKey = 'sk-codex-cron-partial-test';
    db.tables.set(hostsTable, [hostRow(apiKey)]);
    db.tables.set(versionsTable, [
      { name: 'client_version_codex', version: '0.130.0' },
      { name: 'wrapper_version_codex', version: '1.0.1' },
      { name: 'wrapper_sha256_codex', version: binarySha },
      {
        name: 'wrapper_url_codex',
        version: 'https://orchestrator.example/wrapper/v2/bin/cxx/linux-amd64/v1.0.1/cxx',
      },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    let app: Awaited<ReturnType<typeof buildHostApiTestApp>> | null = null;
    try {
      app = await buildHostApiTestApp({
        db: asDatabase(db),
        env: { ...env, DATA_ROOT: dataRoot },
        keyring: makeKeyring(),
      });
      const r = await app.inject({
        method: 'POST',
        url: '/cron/check',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'x-wrapper-platform': 'darwin-arm64',
        },
        payload: JSON.stringify({
          engine: 'codex',
          client_version: '0.130.0',
          wrapper_version: '1.0.0',
        }),
      });
      expect(r.statusCode).toBe(200);
      expect(JSON.parse(r.payload)).toMatchObject({
        action: 'no_update',
        wrapper: {
          action: 'no_update',
          target_version: null,
          sha256: null,
          url: null,
        },
      });
    } finally {
      await app?.close();
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  it.each(['2026.03.24-05', '2026.05.11-01'])(
    'no longer offers date wrapper %s a transition launcher',
    async (legacyVersion) => {
      // Date-versioned shell wrappers are unsupported and must be reinstalled:
      // /cron/check names the plain cxx artifact and, as their date sorts above
      // every release, offers no update.
      const dataRoot = await mkdtemp(join(tmpdir(), 'codex-auth-wrapper-legacy-transition-'));
      const binaryContents = 'common cxx binary';
      const binarySha = createHash('sha256').update(binaryContents).digest('hex');
      // The common cxx artifact counts as current only once every platform has it.
      for (const platform of SUPPORTED_WRAPPER_PLATFORMS) {
        const [os, arch] = platform.split('-');
        const binaryPath = join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', platform, 'v0.9.82', 'cxx');
        await mkdir(dirname(binaryPath), { recursive: true });
        await writeFile(binaryPath, binaryContents);
        await writeFile(
          join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', platform, 'manifest.json'),
          JSON.stringify({
            engine: 'cxx',
            os,
            arch,
            current: '0.9.82',
            builds: [{ version: '0.9.82', sha256: binarySha, size_bytes: Buffer.byteLength(binaryContents) }],
          }),
        );
      }
      const db = createDbFake();
      const apiKey = 'sk-codex-cron-legacy-transition';
      db.tables.set(hostsTable, [hostRow(apiKey)]);
      db.tables.set(versionsTable, [
        { name: 'client_version_codex', version: '0.130.0' },
        { name: 'wrapper_version_codex', version: '0.9.82' },
        { name: 'wrapper_sha256_codex', version: binarySha },
        {
          name: 'wrapper_url_codex',
          version: 'https://orchestrator.example/wrapper/v2/bin/cxx/linux-amd64/v0.9.82/cxx',
        },
        { name: 'auto_update_enabled', version: '1' },
      ]);
      let app: Awaited<ReturnType<typeof buildHostApiTestApp>> | null = null;
      try {
        app = await buildHostApiTestApp({
          db: asDatabase(db),
          env: { ...env, DATA_ROOT: dataRoot },
          keyring: makeKeyring(),
        });
        const check = (wrapperVersion: string) =>
          app!.inject({
            method: 'POST',
            url: '/cron/check',
            headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
            payload: JSON.stringify({ engine: 'codex', client_version: '0.130.0', wrapper_version: wrapperVersion }),
          });
        const legacy = await check(legacyVersion);
        expect(legacy.statusCode).toBe(200);
        expect(JSON.parse(legacy.payload).wrapper).toEqual({
          action: 'no_update',
          target_version: '0.9.82',
          sha256: binarySha,
          url: 'https://orchestrator.example/wrapper/v2/bin/cxx/linux-amd64/v0.9.82/cxx',
        });
        // Go wrappers keep the exact artifact checksum.
        const modern = await check('0.9.81');
        expect(JSON.parse(modern.payload).wrapper).toMatchObject({ action: 'update', sha256: binarySha });
      } finally {
        await app?.close();
        await rm(dataRoot, { recursive: true, force: true });
      }
    },
  );
});

describe('POST /cron/check (claude engine)', () => {
  it('resolves latest claude target before comparing client versions', async () => {
    const db = createDbFake();
    const apiKey = 'sk-claude-cron-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'claude,codex' }]);
    db.tables.set(versionsTable, [
      { name: 'client_version_claude', version: 'latest' },
      { name: 'github_release_claude-cli', version: '{"version":"2.1.173"}', updatedAt: '2099-01-01T00:00:00Z' },
      { name: 'wrapper_version_claude', version: '0.6.2' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/cron/check',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        client_version: '2.1.168',
        wrapper_version: '0.6.2',
      }),
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({
      action: 'update',
      target_version: '2.1.173',
      tag: '2.1.173',
      enforce_exact: false,
      wrapper: { action: 'no_update' },
    });
    await app.close();
  });

  it('uses the settings claude lock as an exact cron target', async () => {
    const db = createDbFake();
    const apiKey = 'sk-claude-cron-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'claude,codex' }]);
    db.tables.set(versionsTable, [
      { name: 'client_version_claude', version: 'latest' },
      { name: 'github_release_claude-cli', version: '{"version":"2.1.173"}', updatedAt: '2099-01-01T00:00:00Z' },
      { name: 'client_version_lock_claude', version: '2.1.168' },
      { name: 'wrapper_version_claude', version: '0.6.2' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/cron/check',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        client_version: '2.1.173',
        wrapper_version: '0.6.2',
      }),
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({
      action: 'update',
      target_version: '2.1.168',
      tag: '2.1.168',
      enforce_exact: true,
      wrapper: { action: 'no_update' },
    });
    await app.close();
  });

  it('returns no_update when claude client is already at latest', async () => {
    const db = createDbFake();
    const apiKey = 'sk-claude-cron-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'claude,codex' }]);
    db.tables.set(versionsTable, [
      { name: 'client_version_claude', version: 'latest' },
      { name: 'github_release_claude-cli', version: '{"version":"2.1.173"}', updatedAt: '2099-01-01T00:00:00Z' },
      { name: 'wrapper_version_claude', version: '0.6.2' },
      { name: 'auto_update_enabled', version: '1' },
    ]);
    const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring: makeKeyring() });
    const r = await app.inject({
      method: 'POST',
      url: '/cron/check',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        engine: 'claude',
        client_version: '2.1.173',
        wrapper_version: '0.6.2',
      }),
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({
      action: 'no_update',
      wrapper: { action: 'no_update' },
    });
    await app.close();
  });
});

describe('cron report content invalidation', () => {
  it.each([
    ['codex', 'clientVersion', 'wrapperVersion'],
    ['claude', 'claudeClientVersion', 'claudeWrapperVersion'],
    ['grok', 'grokClientVersion', 'grokWrapperVersion'],
  ])('stores %s version transitions without routine audit copies', async (engine, clientField, wrapperField) => {
    const db = createDbFake();
    const apiKey = 'sk-cron-transition-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: engine, [clientField]: '1.0.0', [wrapperField]: '0.9.123' }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      for (const [client, wrapper] of [
        ['1.0.0', '0.9.123', 0], ['1.0.1', '0.9.123', 1],
        ['1.0.1', '0.9.123', 1], ['1.0.1', '0.9.124', 2], ['1.0.1', '0.9.124', 2],
      ] as const) {
        const response = await app.inject({ method: 'POST', url: '/cron/report',
          headers: { authorization: `Bearer ${apiKey}` }, payload: { engine, client_version: client, wrapper_version: wrapper } });
        expect(response.statusCode).toBe(200);
        expect((db.tables.get(logsTable) ?? []).filter((r) => r.action === 'cron.update_reported')).toHaveLength(0);
        expect(db.tables.get(hostsTable)?.[0]).toMatchObject({ [clientField]: client, [wrapperField]: wrapper });
      }
    } finally { await app.close(); }
  });
  it('publishes a content-relevant host event only when the stored CLI version changes', async () => {
    const db = createDbFake();
    const apiKey = 'sk-cron-report-invalidation';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'codex,claude,grok,kimi', claudeClientVersion: '2.1.233' }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    const events: Array<Record<string, unknown>> = [];
    const unsubscribe = wsPublisher.subscribe((e) => { if (e.type === 'host.updated') events.push(e.payload as Record<string, unknown>); });
    try {
      for (const version of ['2.1.233', '2.1.240', '2.1.240']) {
        const response = await app.inject({ method: 'POST', url: '/cron/report',
          headers: { authorization: `Bearer ${apiKey}` }, payload: { engine: 'claude', client_version: version } });
        expect(response.statusCode).toBe(200);
        expect(db.tables.get(hostsTable)![0]!.claudeClientVersion).toBe(version);
      }
      const content = events.filter((p) => p.source === undefined);
      expect(content).toEqual([expect.objectContaining({ field: 'claudeClientVersion' })]);
      // A report that repeats the stored versions changes nothing and tells nobody.
      expect(events.filter((p) => p.source === 'cron_report')).toHaveLength(1);
    } finally {
      unsubscribe();
      await app.close();
    }
  });
});

describe('cron engine routing', () => {
  it.each([
    { headers: { 'x-engine': 'grok' }, url: '/cron/report', payload: { client_version: '1.0.46', wrapper_version: '0.9.10' } },
    { headers: {}, url: '/cron/report?engine=grok', payload: { client_version: '1.0.46' } },
    { headers: {}, url: '/cron/report', payload: { engine: 'grok', wrapper_version: '0.9.10' } },
  ])('records Grok reports in its own columns and preserves unreported versions', async ({ headers, url, payload }) => {
    const db = createDbFake();
    const apiKey = 'sk-grok-engine-report-test';
    db.tables.set(hostsTable, [{
      ...hostRow(apiKey), engines: 'codex,claude,grok,kimi',
      clientVersion: '0.154.0', wrapperVersion: 'codex-wrapper',
      claudeClientVersion: '2.1.233', claudeWrapperVersion: 'claude-wrapper',
      grokClientVersion: '1.0.45', grokWrapperVersion: '0.9.9',
      kimiClientVersion: '1.0.45', kimiWrapperVersion: '0.9.9',
    }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      const response = await app.inject({
        method: 'POST', url,
        headers: { authorization: `Bearer ${apiKey}`, ...headers }, payload,
      });
      expect(response.statusCode).toBe(200);
      expect(db.tables.get(hostsTable)?.[0]).toMatchObject({
        clientVersion: '0.154.0', wrapperVersion: 'codex-wrapper',
        claudeClientVersion: '2.1.233', claudeWrapperVersion: 'claude-wrapper',
        grokClientVersion: payload.client_version ?? '1.0.45',
        kimiClientVersion: '1.0.45',
        grokWrapperVersion: payload.wrapper_version ?? '0.9.9',
        kimiWrapperVersion: '0.9.9',
      });
    } finally {
      await app.close();
    }
  });

  it.each(['/cron/check', '/cron/report'])('rejects conflicting engine hints on %s before recording versions or cron activity', async (url) => {
    const db = createDbFake();
    const apiKey = 'sk-engine-routing-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'codex,claude' }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    try {
      const response = await app.inject({
        method: 'POST', url,
        headers: { authorization: `Bearer ${apiKey}`, 'x-engine': 'claude' },
        payload: { engine: 'codex', client_version: '2.1.200' },
      });
      expect(response.statusCode).toBe(422);
      expect(db.tables.get(hostsTable)?.[0]).toMatchObject({
        clientVersion: null, claudeClientVersion: null, lastCronCheck: null,
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    { headers: { 'x-engine': 'claude' }, url: '/cron/report' },
    { headers: { 'user-agent': 'clx/2.0.0' }, url: '/cron/report' },
    { headers: {}, url: '/cron/report?engine=claude' },
  ])('records header, query and legacy Claude reports only in Claude columns', async ({ headers, url }) => {
    const db = createDbFake();
    const apiKey = 'sk-engine-report-test';
    db.tables.set(hostsTable, [{ ...hostRow(apiKey), engines: 'codex,claude', clientVersion: '0.132.0', wrapperVersion: '1.0.0' }]);
    const app = await buildHostApiTestApp({ db: db as never, env, keyring: makeKeyring() });
    const publish = vi.spyOn(wsPublisher, 'publish');
    try {
      const response = await app.inject({
        method: 'POST', url,
        headers: { authorization: `Bearer ${apiKey}`, ...headers },
        payload: { client_version: '2.1.200', wrapper_version: '2.0.0' },
      });
      expect(response.statusCode).toBe(200);
      expect(db.tables.get(hostsTable)?.[0]).toMatchObject({
        clientVersion: '0.132.0', wrapperVersion: '1.0.0',
        claudeClientVersion: '2.1.200', claudeWrapperVersion: '2.0.0',
      });
      expect(publish).toHaveBeenCalledWith('host.updated', { id: 11, fqdn: 'cron.example', source: 'cron_report' });
    } finally {
      publish.mockRestore();
      await app.close();
    }
  });
});

function makeKeyring(): Keyring {
  process.env.ENCRYPTION_ACTIVE_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  return Keyring.fromEnv({
    ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    AUTH_ENCRYPTION_KEY: undefined,
  } as unknown as Parameters<typeof Keyring.fromEnv>[0]);
}

function hostRow(apiKey: string) {
  return {
    id: 11,
    fqdn: 'cron.example',
    apiKey,
    apiKeyHash: hashApiKey(apiKey),
    apiKeyEnc: null,
    status: 'active',
    secure: 1,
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
    createdAt: '2026-05-18T00:00:00Z',
    updatedAt: '2026-05-18T00:00:00Z',
  };
}
