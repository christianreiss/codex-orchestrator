import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { ControlPlaneOwnership } from '../../../src/control-plane/owner.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import * as schema from '../../../src/db/schema.js';
import { logs, versions } from '../../../src/db/schema.js';

/**
 * `bin/install.sh api-traffic on|off|status` runs this tool in the API image.
 * It is the way back when API traffic was turned off and no console session is
 * left: the kill switch answers sign-in with 503 too.
 */
const config = readDbConfig();
let fixture: Awaited<ReturnType<typeof createIsolatedTestDb>>;
let environment: NodeJS.ProcessEnv;

beforeAll(async () => {
  if (!config) return;
  fixture = await createIsolatedTestDb('traffic');
  environment = {
    ...process.env, DB_HOST: config.host, DB_PORT: String(config.port ?? 3306), DB_USERNAME: config.user, DB_PASSWORD: config.password,
    DB_DATABASE: fixture.database, ENCRYPTION_ACTIVE_KEY: randomBytes(32).toString('base64'),
  };
}, isolatedDbSetupTimeoutMs);
afterAll(async () => { await fixture?.close(); }, isolatedDbTeardownTimeoutMs);

function run(...args: string[]) {
  return new Promise<{ code: number; stdout: string; error: string }>((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', 'src/ops/api-traffic.ts', ...args], { env: environment },
      (failure, stdout, stderr) => resolve({ code: failure ? Number(failure.code) : 0, stdout, error: stderr }));
  });
}

const flag = async () => (await fixture.db.select().from(versions).where(eq(versions.name, 'api_disabled')))[0]?.version;
const audit = async () => (await fixture.db.select().from(logs).where(eq(logs.action, 'admin.api.state')))
  .map((row) => JSON.parse(row.details ?? 'null'));
const setFlag = (version: string) => fixture.db.insert(versions)
  .values({ name: 'api_disabled', version, updatedAt: '2026-12-14T10:00:00.000Z' })
  .onDuplicateKeyUpdate({ set: { version } });

beforeEach(async () => {
  if (!config) return;
  await fixture.db.delete(versions).where(eq(versions.name, 'api_disabled'));
  await fixture.db.delete(logs);
});

it.skipIf(!config)('reads a missing row as On', async () => {
  const result = await run('status');
  expect(result).toMatchObject({ code: 0 });
  expect(JSON.parse(result.stdout)).toEqual({ ok: true, api_traffic: 'on', disabled: false, updated_at: null });
}, 120_000);

it.skipIf(!config)('turns traffic back on like the console switch, with the same audit row', async () => {
  await setFlag('1');
  expect(JSON.parse((await run('status')).stdout)).toMatchObject({ api_traffic: 'off', disabled: true });
  const result = await run('on');
  expect(result).toMatchObject({ code: 0 });
  expect(JSON.parse(result.stdout)).toEqual({ ok: true, api_traffic: 'on', disabled: false, changed: true });
  // Exactly '0': several readers compare the raw value with '1'.
  expect(await flag()).toBe('0');
  expect(await audit()).toEqual([{ disabled: false, via: 'installer' }]);
  expect(JSON.parse((await run('status')).stdout)).toMatchObject({ api_traffic: 'on', disabled: false });
}, 120_000);

it.skipIf(!config)('is what the API reads when it starts again', async () => {
  // The kill switch answers from the owner's hydrated state, not the table:
  // the write only counts if boot hydration picks it up.
  const booted = async () => {
    const owner = new ControlPlaneOwnership(fixture.pool, fixture.database);
    await owner.acquire();
    try {
      const { store } = await owner.hydrate((connection, epoch) =>
        hydrateOwnerState(drizzle(connection, { schema, mode: 'default' }), { epoch, sequence: 0n }));
      return store.snapshot().setting('api_disabled');
    } finally {
      await owner.close();
    }
  };
  expect((await run('off')).code).toBe(0);
  expect(await booted()).toBe('1');
  expect((await run('on')).code).toBe(0);
  expect(await booted()).toBe('0');
}, 120_000);

it.skipIf(!config)('turns traffic off, and changes nothing when it already is', async () => {
  expect(JSON.parse((await run('off')).stdout)).toMatchObject({ api_traffic: 'off', changed: true });
  expect(await flag()).toBe('1');
  expect(JSON.parse((await run('off')).stdout)).toMatchObject({ api_traffic: 'off', changed: false });
  expect(await audit()).toEqual([{ disabled: true, via: 'installer' }]);
}, 120_000);

it.skipIf(!config)('refuses to write while the API owns the database, but still reads', async () => {
  await setFlag('1');
  // The running API answers from its in-memory owner state: a write behind its
  // back would not take effect, so `on`/`off` need it stopped.
  const owner = new ControlPlaneOwnership(fixture.pool, fixture.database);
  await owner.acquire();
  try {
    const result = await run('on');
    expect(result.code).not.toBe(0);
    expect(result.error).toContain('Another control-plane owner');
    expect(JSON.parse((await run('status')).stdout)).toMatchObject({ api_traffic: 'off' });
  } finally {
    await owner.close();
  }
  expect(await flag()).toBe('1');
  expect(await audit()).toEqual([]);
}, 120_000);

it.skipIf(!config)('prints usage for anything but status, on or off', async () => {
  for (const args of [[], ['enable'], ['on', 'off'], ['--force']]) {
    const result = await run(...args);
    expect(result.code).not.toBe(0);
    expect(result.error).toContain('usage: node api-traffic.js status|on|off');
  }
  expect(await flag()).toBeUndefined();
}, 120_000);
