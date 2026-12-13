import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { ControlPlaneOwnership } from '../../../src/control-plane/owner.js';

const config = readDbConfig();
let fixture: Awaited<ReturnType<typeof createIsolatedTestDb>>;
let directory: string;
let environment: NodeJS.ProcessEnv;

beforeAll(async () => {
  if (!config) return;
  fixture = await createIsolatedTestDb('keys');
  directory = await mkdtemp(join(tmpdir(), 'orchestrator-signing-keys-'));
  environment = {
    ...process.env, DB_HOST: config.host, DB_PORT: String(config.port ?? 3306), DB_USERNAME: config.user, DB_PASSWORD: config.password,
    DB_DATABASE: fixture.database, ENCRYPTION_ACTIVE_KEY: randomBytes(32).toString('base64'),
  };
}, isolatedDbSetupTimeoutMs);
afterAll(async () => {
  await fixture?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, isolatedDbTeardownTimeoutMs);

async function keyFiles(name: string): Promise<[string, string]> {
  const pair = generateKeyPairSync('ed25519'),
    paths: [string, string] = [join(directory, name), join(directory, `${name}.pub`)];
  await writeFile(paths[0], pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  await writeFile(paths[1], pair.publicKey.export({ format: 'pem', type: 'spki' }));
  return paths;
}

function run(tool: 'setup-signing-key' | 'rotate-signing-key', ...args: string[]) {
  return new Promise<{ code: number; report: Record<string, unknown> | null; error: string }>((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', `src/ops/${tool}.ts`, ...args], { env: environment }, (failure, stdout, stderr) =>
      resolve({ code: failure ? Number(failure.code) : 0, report: stdout ? (JSON.parse(stdout) as Record<string, unknown>) : null, error: stderr }));
  });
}

it.skipIf(!config)('imports, adds and retires signing keys while no API runs', async () => {
  const first = await keyFiles('first'),
    second = await keyFiles('second');
  expect(await run('rotate-signing-key', 'list')).toMatchObject({ code: 0, report: { ok: false, keys: [] } });

  const imported = await run('setup-signing-key', ...first);
  expect(imported).toMatchObject({ code: 0, report: { ok: true } });
  const firstId = String(imported.report!.key_id);
  // Running the installer again adopts the same key.
  expect((await run('setup-signing-key', ...first)).report).toMatchObject({ key_id: Number(firstId) });
  expect((await run('setup-signing-key', ...second)).error).toContain('automatic rotation is refused');
  expect((await run('rotate-signing-key', 'retire', firstId)).error).toContain('only usable active signing key');

  const added = await run('rotate-signing-key', 'add', ...second);
  expect(added).toMatchObject({ code: 0, report: { ok: true, primary_kid: firstId } });
  const secondId = (added.report!.added as { kid: string }).kid;
  expect((await run('rotate-signing-key', 'list')).report).toMatchObject({ ok: true, primary_kid: firstId, keys: [{ kid: firstId }, { kid: secondId }] });

  const owner = new ControlPlaneOwnership(fixture.pool, fixture.database);
  await owner.acquire();
  try {
    expect((await run('rotate-signing-key', 'retire', firstId)).error).toContain('Another control-plane owner');
  } finally {
    await owner.close();
  }
  expect(await run('rotate-signing-key', 'retire', firstId)).toMatchObject({ code: 0, report: { retired_kid: firstId, primary_kid: secondId } });
}, 120_000);
