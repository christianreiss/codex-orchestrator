/**
 * `GET|POST /admin/claude-auto-compact`: an unset row reads as auto, a stored
 * choice round-trips, and a bad body is refused with the field it names.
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

describe('fleet Claude auto-compact admin route', () => {
  it('reads auto while unset, stores a per-model choice and refuses a bad window', async () => {
    const { app, db } = await buildApp();
    try {
      expect((await app.inject({ method: 'GET', url: '/admin/claude-auto-compact' })).json()).toMatchObject({ mode: 'auto', models: {} });
      const stored = await app.inject({ method: 'POST', url: '/admin/claude-auto-compact', payload: { mode: 'per_model', models: { 'claude-opus-5-5[1m]': 500000 } } });
      expect(stored.statusCode).toBe(200);
      expect(JSON.parse((db.tables.get(versions) ?? []).find((row) => row.name === 'claude_auto_compact')?.version as string)).toEqual({
        mode: 'per_model',
        models: { 'claude-opus-5-5': 500000 },
      });
      expect((await app.inject({ method: 'GET', url: '/admin/claude-auto-compact' })).json()).toMatchObject({ mode: 'per_model', models: { 'claude-opus-5-5': 500000 } });
      const bad = await app.inject({ method: 'POST', url: '/admin/claude-auto-compact', payload: { mode: 'per_model', models: { 'claude-opus-5-5': 5 } } });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().message).toMatch(/window must be "auto" or a whole number/);
    } finally {
      await app.close();
    }
  });
});
