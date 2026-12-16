/**
 * `GET|POST /admin/launch-picker`: an unset row reads as off, a stored choice
 * round-trips, and a non-boolean body is refused.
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

describe('fleet launch-picker admin route', () => {
  it('reads off while unset, stores on as 1 and refuses a non-boolean', async () => {
    const { app, db } = await buildApp();
    try {
      expect((await app.inject({ method: 'GET', url: '/admin/launch-picker' })).json()).toMatchObject({ enabled: false });
      const stored = await app.inject({ method: 'POST', url: '/admin/launch-picker', payload: { enabled: true } });
      expect(stored.statusCode).toBe(200);
      expect((db.tables.get(versions) ?? []).find((row) => row.name === 'launch_picker_enabled')?.version).toBe('1');
      expect((await app.inject({ method: 'GET', url: '/admin/launch-picker' })).json()).toMatchObject({ enabled: true });
      const bad = await app.inject({ method: 'POST', url: '/admin/launch-picker', payload: { enabled: 'maybe' } });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().message).toMatch(/enabled must be boolean/);
    } finally {
      await app.close();
    }
  });
});
