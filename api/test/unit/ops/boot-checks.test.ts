import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordBootObservations, runBootChecks } from '../../../src/ops/boot-checks.js';
import { authPayloads, claudeArtifacts, versions } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import type { Env } from '../../../src/env.js';
import { ENGINES } from '../../../src/util/engine.js';
import { WRAPPER_ROLLOUT_ENABLED_KEY, loadWrapperRollout } from '../../../src/services/wrapper-rollout.js';
import { createBareDbFake } from '../../helpers/db-fake.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import { loadTestEnv } from '../../helpers/test-keyring.js';
import { publishWrapper } from '../../helpers/wrapper-store.js';

const at = '2026-01-01T00:00:00Z';
let dataRoot: string;
beforeEach(async () => { dataRoot = await mkdtemp(join(tmpdir(), 'cxx-boot-check-')); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dataRoot, { recursive: true, force: true });
});

const stored = (memory: MemoryOwner) =>
  Object.fromEntries(persisted(memory.fake, versions).map((row) => [row.name, row.version]));

describe('boot database checks', () => {
  it('stops the start when a required table is missing', async () => {
    const db = createBareDbFake();
    await expect(runBootChecks(loadTestEnv(), db as unknown as Database)).resolves.toBeUndefined();

    const missing = new Error("Table 'claude_artifacts' doesn't exist"),
      select = db.select.bind(db);
    db.select = ((...fields: never[]) => {
      const builder = (select as (...args: never[]) => { from(table: unknown): unknown })(...fields);
      return { from: (table: unknown) => (table === claudeArtifacts ? { limit: () => Promise.reject(missing) } : builder.from(table)) };
    }) as never;
    await expect(runBootChecks(loadTestEnv(), db as unknown as Database)).rejects.toBe(missing);
  });

  it('names the release to start first when logins were never numbered', async () => {
    const db = createBareDbFake(new Map([[authPayloads, [{ id: 1, engine: 'codex', generation: null, createdAt: '2026-06-01T00:00:00Z' }]]]));
    await expect(runBootChecks(loadTestEnv(), db as unknown as Database)).rejects.toThrow('Start release v0.9.191 once');
  });
});

describe('console build at boot', () => {
  const boot = async (root: string) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runBootChecks({ ...loadTestEnv(), STATIC_ROOT: root }, createBareDbFake() as unknown as Database);
      return warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
  };

  it('warns when the static root holds only the tracked files and no built console', async () => {
    // A checkout always has public/admin/ with manual/ and the error page assets.
    await mkdir(join(dataRoot, 'manual'), { recursive: true });
    await writeFile(join(dataRoot, 'error.css'), '');
    const warnings = await boot(dataRoot);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('no console build');
    expect(warnings[0]).toContain(join(dataRoot, 'index.html'));
  });

  it('stays quiet when the console is built', async () => {
    await writeFile(join(dataRoot, 'index.html'), '<!doctype html>');
    expect(await boot(dataRoot)).toEqual([]);
  });

  it('still names a missing static root', async () => {
    const warnings = await boot(join(dataRoot, 'absent'));
    expect(warnings).toEqual([expect.stringContaining('STATIC_ROOT not found')]);
  });
});

describe('published cxx release', () => {
  const env = () => ({ ...loadTestEnv(), AUTH_RUNNER_URL: undefined, DATA_ROOT: dataRoot, PUBLIC_BASE_URL: 'https://orchestrator.example/' }) as Env;

  it('is the target of all four engines', async () => {
    const { sha256 } = await publishWrapper(dataRoot, '2.0.0'),
      memory = memoryOwner();
    await recordBootObservations(env(), memory.db);

    const url = 'https://orchestrator.example/wrapper/v2/bin/cxx/linux-amd64/v2.0.0/cxx';
    expect(stored(memory)).toEqual(Object.fromEntries(ENGINES.flatMap((engine) => [
      [`wrapper_version_${engine}`, '2.0.0'], [`wrapper_sha256_${engine}`, sha256], [`wrapper_url_${engine}`, url],
    ])));
    expect(memory.state.snapshot().setting('wrapper_version_kimi')).toBe('2.0.0');
    // A first installation has nothing to roll out from.
    expect(await loadWrapperRollout(memory.db)).toBeNull();
  });

  it('writes nothing when the next start finds the same release', async () => {
    await publishWrapper(dataRoot, '2.0.0');
    const memory = memoryOwner();
    await recordBootObservations(env(), memory.db);
    const revision = memory.state.revision().sequence;
    await recordBootObservations(env(), memory.db);
    expect(memory.state.revision().sequence).toBe(revision);
  });

  it('starts a rollout from the previous release when rollouts are on', async () => {
    const memory = memoryOwner({ versions: [{ name: WRAPPER_ROLLOUT_ENABLED_KEY, version: '1', updatedAt: at }] });
    await publishWrapper(dataRoot, '2.0.0');
    await recordBootObservations(env(), memory.db);
    await publishWrapper(dataRoot, '2.1.0');
    await recordBootObservations(env(), memory.db);
    expect(await loadWrapperRollout(memory.db)).toMatchObject({ from_version: '2.0.0', target_version: '2.1.0', status: 'active' });
    expect(stored(memory).wrapper_version_codex).toBe('2.1.0');
  });

  it.each([
    ['a platform is missing', { platforms: ['linux-amd64'] }],
    ['a checksum is wrong', { corrupt: 'darwin-arm64' }],
  ])('keeps the last good release while %s', async (_label, broken) => {
    const memory = memoryOwner({ versions: [{ name: 'wrapper_version_codex', version: '1.0.0', updatedAt: at }] });
    await publishWrapper(dataRoot, '2.0.0', broken);
    await recordBootObservations(env(), memory.db);
    expect(stored(memory)).toEqual({ wrapper_version_codex: '1.0.0' });
  });

  it.each([
    ['an empty object', {}],
    ['null builds', { engine: 'cxx', os: 'linux', arch: 'amd64', current: '2.0.0', builds: null }],
    ['another artifact', { engine: 'codex', os: 'linux', arch: 'amd64', current: '2.0.0', builds: [{ version: '2.0.0', sha256: '0'.repeat(64), size_bytes: 0 }] }],
    ['a version that leaves the directory', { engine: 'cxx', os: 'linux', arch: 'amd64', current: '../../escape', builds: [{ version: '../../escape', sha256: '0'.repeat(64), size_bytes: 0 }] }],
  ])('ignores a manifest with %s', async (_label, manifest) => {
    const memory = memoryOwner(),
      root = join(dataRoot, 'wrapper', 'v2', 'bin', 'cxx', 'linux-amd64');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
    await recordBootObservations(env(), memory.db);
    expect(stored(memory)).toEqual({});
  });
});

describe('runner health at boot', () => {
  const healthEnv = () => ({ ...loadTestEnv(), PUBLIC_BASE_URL: undefined, AUTH_RUNNER_URL: 'http://runner.example/verify', AUTH_RUNNER_TIMEOUT: 2 }) as Env;
  const healthy = { available: true, version_matches: true };
  const suffix = (engine: string) => (engine === 'codex' ? '' : `_${engine}`);

  async function boot(answer: { ok: boolean; body: unknown } | Error): Promise<Record<string, unknown>> {
    const fetch = answer instanceof Error
      ? vi.fn().mockRejectedValue(answer)
      : vi.fn().mockResolvedValue({ ok: answer.ok, json: async () => answer.body });
    vi.stubGlobal('fetch', fetch);
    const memory = memoryOwner();
    await recordBootObservations(healthEnv(), memory.db);
    expect(fetch).toHaveBeenCalledWith('http://runner.example/health', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    return stored(memory);
  }

  // SETUP-01: boot observes the runner, not a credential, so it never writes the verdict telemetry.
  it('records every engine\'s runner health and no credential verdict', async () => {
    const rows = await boot({ ok: true, body: { status: 'ok', engines: Object.fromEntries(ENGINES.map((engine) => [engine, healthy])) } });
    for (const engine of ENGINES) {
      expect(rows[`runner_health${suffix(engine)}`]).toBe('ok');
      for (const verdict of ['runner_state', 'runner_last_check', 'runner_last_ok', 'runner_last_fail'])
        expect(rows).not.toHaveProperty(`${verdict}${suffix(engine)}`);
    }
  });

  it.each(ENGINES.flatMap((engine) => [undefined, { available: false }, { available: true, version_matches: false }].map((evidence) => [engine, evidence] as const)))(
    'marks only %s as unhealthy when its evidence is %j',
    async (broken, evidence) => {
      const rows = await boot({ ok: true, body: { status: 'degraded', engines: Object.fromEntries(ENGINES.map((engine) => [engine, engine === broken ? evidence : healthy])) } });
      for (const engine of ENGINES) expect(rows[`runner_health${suffix(engine)}`]).toBe(engine === broken ? 'fail' : 'ok');
    },
  );

  it.each([
    ['an HTTP error', { ok: false, body: { engines: Object.fromEntries(ENGINES.map((engine) => [engine, healthy])) } }],
    ['an empty answer', { ok: true, body: null }],
    ['a runner that cannot be reached', new Error('runner unreachable')],
  ])('marks every engine as unhealthy after %s', async (_label, answer) => {
    const rows = await boot(answer);
    for (const engine of ENGINES) {
      expect(rows[`runner_health${suffix(engine)}`]).toBe('fail');
      expect(rows).not.toHaveProperty(`runner_state${suffix(engine)}`);
    }
  });
});
