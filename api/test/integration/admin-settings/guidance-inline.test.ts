import { describe, expect, it } from 'vitest';
import { logs, versions } from '../../../src/db/schema.js';
import { registerAdminSettingsRoutes } from '../../../src/routes/admin/settings/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';

async function buildApp() {
  const app = await buildRouteApp();
  const db = createDbFake();
  await registerAdminSettingsRoutes(app, {
    db: db as never,
    env: {} as never,
    keyring: {} as never,
  } as RouteContext);
  return { app, db };
}

// Guidance M3 (card #6): one fleet setting per moved family puts its sentences back inline.
describe.each([
  ['messaging', 'guidance_messaging_inline'],
  ['claims', 'guidance_claims_inline'],
])('/admin/guidance/%s-inline', (family, key) => {
  it('defaults off, persists a toggle, and records the audit event', async () => {
    const { app, db } = await buildApp();
    const url = `/admin/guidance/${family}-inline`;

    const initial = await app.inject({ method: 'GET', url });
    expect(initial.statusCode).toBe(200);
    expect(JSON.parse(initial.payload)).toMatchObject({ status: 'ok', inline: false });

    const saved = await app.inject({ method: 'POST', url, payload: { inline: true } });
    expect(saved.statusCode).toBe(200);
    expect(JSON.parse(saved.payload)).toMatchObject({ status: 'ok', inline: true });
    expect(db.tables.get(versions)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: key, version: '1' }),
    ]));
    expect(db.inserts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        table: logs,
        values: expect.objectContaining({ action: `admin.${key}`, details: JSON.stringify({ inline: true }) }),
      }),
    ]));

    const rejected = await app.inject({ method: 'POST', url, payload: { inline: 'maybe' } });
    expect(rejected.statusCode).toBe(422);
    await app.close();
  });
});
