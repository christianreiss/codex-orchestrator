/**
 * `GET|POST /admin/claude-own-memory` and `/admin/claude-feedback-survey`: an unset
 * row reads as the default, a stored choice round-trips, and a non-boolean is refused.
 */
import { describe, expect, it } from 'vitest';
import { versions } from '../../../src/db/schema.js';
import { registerAdminSettingsRoutes } from '../../../src/routes/admin/settings/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';

describe.each([
  { url: '/admin/claude-own-memory', key: 'claude_own_memory', unset: true },
  { url: '/admin/claude-feedback-survey', key: 'claude_feedback_survey', unset: false },
])('$url', ({ url, key, unset }) => {
  it(`reads ${unset ? 'on' : 'off'} while unset, stores the choice and refuses a non-boolean`, async () => {
    const app = await buildRouteApp();
    const db = createDbFake();
    await registerAdminSettingsRoutes(app, { db: db as never, env: {} as never, keyring: {} as never } as RouteContext);
    try {
      expect((await app.inject({ method: 'GET', url })).json()).toMatchObject({ enabled: unset });
      const stored = await app.inject({ method: 'POST', url, payload: { enabled: !unset } });
      expect(stored.statusCode).toBe(200);
      expect((db.tables.get(versions) ?? []).find((row) => row.name === key)?.version).toBe(unset ? '0' : '1');
      expect((await app.inject({ method: 'GET', url })).json()).toMatchObject({ enabled: !unset });
      const bad = await app.inject({ method: 'POST', url, payload: { enabled: 'yes' } });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().message).toMatch(/enabled must be a boolean/);
    } finally {
      await app.close();
    }
  });
});
