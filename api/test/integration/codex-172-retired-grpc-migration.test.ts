import { afterAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { splitSqlStatements } from '../../src/db/migration-sql.js';
import { ClientConfigService } from '../../src/services/client-config.js';
import { getTestDb } from '../helpers/test-db.js';

const handle = await getTestDb();
const table = 'codex_0172_retirement_test_documents';

describe.skipIf(!handle)('Codex 0.172 retired controls migration', () => {
  afterAll(async () => {
    if (!handle) return;
    await handle.pool.query(`DROP TABLE IF EXISTS ${table}`);
    await handle.pool.end();
  });
  it('heals the exact root/profile path twice and preserves siblings, literal names, other engines and history', async () => {
    const db = await handle!.pool.getConnection();
    const features = { code_mode_host_grpc: false, hooks: false, guardianv2: { enabled: false } };
    const native = { features: { ...structuredClone(features), code_mode_host_grpc: true },
      mcp_servers: { 'features.code_mode_host_grpc': { command: '/bin/echo' } } };
    const legacy = { features, native_settings: native, profiles: [
      { name: 'first', features: structuredClone(features), native_settings: structuredClone(native) },
      { name: 'second', features: { code_mode_host_grpc: true, hooks: true } },
      { name: 'untouched', native_settings: { notify: ['/bin/echo'] } },
    ] };
    const expected = structuredClone(legacy);
    const strip = (value: unknown) => {
      const record = value as { features?: Record<string, unknown> };
      if (record?.features) delete record.features.code_mode_host_grpc;
    };
    strip(expected); strip(expected.native_settings);
    for (const profile of expected.profiles) { strip(profile); strip(profile.native_settings); }
    const body = 'historical authored TOML\ncode_mode_host_grpc = false';
    const sha = createHash('sha256').update(body).digest('hex');
    try {
      await db.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, engine VARCHAR(20), settings JSON, body TEXT, sha256 VARCHAR(64), updated_at VARCHAR(30))`);
      const fixtures = [['codex', legacy], ['claude', legacy], ['grok', legacy], ['codex', { profiles: 'opaque' }], ['codex', null]] as const;
      for (const [index, [engine, settings]] of fixtures.entries()) {
        await db.query(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?)`, [index, engine, settings === null ? null : JSON.stringify(settings), body, sha, '2026-11-01T00:00:00Z']);
      }
      const migration = (await readFile(new URL('../../src/db/migrations/0157_codex_172_retired_grpc.sql', import.meta.url), 'utf8')).replaceAll('client_config_documents', table);
      for (let pass = 0; pass < 2; pass++) {
        for (const statement of splitSqlStatements(migration)) await db.query(statement);
        const [rows] = await db.query<RowDataPacket[]>(`SELECT * FROM ${table} ORDER BY id`);
        const json = (value: unknown) => typeof value === 'string' ? JSON.parse(value) : value;
        expect(json(rows[0]!.settings)).toEqual(expected);
        expect(json(rows[1]!.settings)).toEqual(legacy);
        expect(json(rows[2]!.settings)).toEqual(legacy);
        expect(json(rows[3]!.settings)).toEqual({ profiles: 'opaque' });
        expect(rows[4]!.settings).toBeNull();
        for (const row of rows) expect(row).toMatchObject({ body, sha256: sha, updated_at: '2026-11-01T00:00:00Z' });
        const rendered = new ClientConfigService({} as never).render(json(rows[0]!.settings));
        for (const content of [rendered.content, ...rendered.profiles!.map(profile => profile.content)]) {
          expect(content).not.toMatch(/^code_mode_host_grpc =/m);
        }
        expect(rendered.content).toContain('[mcp_servers."features.code_mode_host_grpc"]');
        expect(rendered.profiles?.map(profile => profile.name)).toEqual(['first', 'second', 'untouched']);
      }
    } finally { db.release(); }
  });
});
