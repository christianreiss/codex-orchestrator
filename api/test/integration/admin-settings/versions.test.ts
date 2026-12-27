import { afterEach, describe, expect, it, vi } from 'vitest';
import { versions } from '../../../src/db/schema.js';
import { registerAdminSettingsRoutes } from '../../../src/routes/admin/settings/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { ownerRuntimeFor } from '../../../src/control-plane/state/runtime.js';
import { publishOwnerStateChanges, wsPublisher } from '../../../src/ws/publisher.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';

const CACHE = { codex: 'codex-cli', claude: 'claude-cli', grok: 'grok-cli', kimi: 'kimi-cli' } as const;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
/** The release the server stored for an engine when its source last answered. */
const known = (engine: keyof typeof CACHE, version: string, minutes: number) => ({
  name: `github_release_${CACHE[engine]}`,
  version: JSON.stringify({ name: CACHE[engine], version, fetched_at: ago(minutes), cached: false }),
  updatedAt: ago(minutes),
});
const answers = (codex: string) => async (url: unknown) =>
  ({
    ok: true,
    text: async () => '2.5.4',
    json: async () =>
      String(url).includes('xai-official')
        ? { version: '1.0.51' }
        : String(url).includes('anthropic-ai')
          ? { version: '2.1.360' }
          : { tag_name: `rust-v${codex}` },
  }) as Response;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
  vi.restoreAllMocks();
});

async function setup(rows: Array<Record<string, unknown>>) {
  const app = await buildRouteApp();
  const db = createDbFake();
  await registerAdminSettingsRoutes(app, { db: db as never, env: {} as never, keyring: {} as never } as RouteContext);
  db.tables.set(versions, rows);
  db.syncOwner();
  const announced: unknown[] = [];
  cleanup.push(
    publishOwnerStateChanges(ownerRuntimeFor(db as never)),
    wsPublisher.subscribe((event) => { if (event.type === 'control_state.changed') announced.push(event.payload); }),
    () => app.close(),
  );
  return { app, announced };
}

describe('GET /admin/versions', () => {
  it('reads the stored choice and the known releases without asking a source or announcing a change', async () => {
    const { app, announced } = await setup([
      { name: 'client_version_lock_claude', version: '2.1.350' },
      known('codex', '0.180.0', 5), known('claude', '2.1.358', 5), known('grok', '1.0.50', 5), known('kimi', '2.5.3', 5),
    ]);
    const source = vi.spyOn(globalThis, 'fetch').mockImplementation(answers('0.181.0'));

    const read = await app.inject({ method: 'GET', url: '/admin/versions' });

    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      available_client: { version: '0.180.0', stale: false },
      claude_available_client: { version: '2.1.358', stale: false },
      grok_available_client: { version: '1.0.50' },
      kimi_available_client: { version: '2.5.3' },
      claude_versions: { client_version_lock: '2.1.350', client_version_enforce_exact: true },
    });
    expect(source).not.toHaveBeenCalled();
    // Every open console reads again on an announced change, so a read that made one would never end.
    expect(announced).toEqual([]);
  });

  it('shows what a check found, and settles after it', async () => {
    const { app, announced } = await setup([
      known('codex', '0.180.0', 5), known('claude', '2.1.358', 5), known('grok', '1.0.50', 5), known('kimi', '2.5.3', 5),
    ]);
    const source = vi.spyOn(globalThis, 'fetch').mockImplementation(answers('0.181.0'));

    const check = await app.inject({ method: 'POST', url: '/admin/versions/check' });
    expect(check.json()).toMatchObject({ available_client: { version: '0.181.0', cached: false, stale: false } });
    expect(source).toHaveBeenCalledTimes(4);
    const after = announced.length;
    expect(after).toBeGreaterThan(0);

    const read = await app.inject({ method: 'GET', url: '/admin/versions' });
    expect(read.json()).toMatchObject({ available_client: { version: '0.181.0' }, claude_available_client: { version: '2.1.360' } });
    expect(source).toHaveBeenCalledTimes(4);
    expect(announced).toHaveLength(after);
  });

  it('says when a source has stopped answering, and keeps its last release', async () => {
    const { app } = await setup([known('codex', '0.180.0', 300)]);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));

    const read = await app.inject({ method: 'GET', url: '/admin/versions' });

    expect(read.json()).toMatchObject({ available_client: { version: '0.180.0', stale: true }, claude_available_client: null });
  });
});
