/**
 * `GET|POST /admin/claude-account-dialog`: an unset row reads as on, a stored
 * choice round-trips, and a non-boolean body is refused.
 */
import { describe, expect, it } from 'vitest';
import { versions } from '../../../src/db/schema.js';
import { registerAdminSettingsRoutes } from '../../../src/routes/admin/settings/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';

async function buildApp() {
  const app = await buildRouteApp();
  const db = createDbFake();
  await registerAdminSettingsRoutes(app, { db: db as never, env: {} as never, keyring: {} as never } as RouteContext);
  return { app, db };
}

describe('fleet Claude account-dialog admin route', () => {
  it('reads on while unset, stores off as 0 and refuses a non-boolean', async () => {
    const { app, db } = await buildApp();
    try {
      expect((await app.inject({ method: 'GET', url: '/admin/claude-account-dialog' })).json()).toMatchObject({ enabled: true });
      const stored = await app.inject({ method: 'POST', url: '/admin/claude-account-dialog', payload: { enabled: false } });
      expect(stored.statusCode).toBe(200);
      expect((db.tables.get(versions) ?? []).find((row) => row.name === 'claude_skip_account_dialog')?.version).toBe('0');
      expect((await app.inject({ method: 'GET', url: '/admin/claude-account-dialog' })).json()).toMatchObject({ enabled: false });
      const bad = await app.inject({ method: 'POST', url: '/admin/claude-account-dialog', payload: { enabled: 'yes' } });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().message).toMatch(/enabled must be a boolean/);
    } finally {
      await app.close();
    }
  });
});
