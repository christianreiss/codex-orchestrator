import { afterAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { splitSqlStatements } from '../../../src/db/migration-sql.js';
import { getTestDb } from '../../helpers/test-db.js';

const handle = await getTestDb();
const DOCS = 'claude_0244_test_documents';
const ROWS = 'claude_0244_test_versions';
const json = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);

describe.skipIf(!handle)('0244 takes autoMemoryEnabled over into the switch', () => {
  const drop = () => handle!.pool.query(`DROP TABLE IF EXISTS ${DOCS}, ${ROWS}`);
  afterAll(async () => {
    if (!handle) return;
    await drop();
    await handle.pool.end();
  });

  /** Runs the migration twice over `documents` (oldest first) and returns what is left. */
  async function migrate(documents: [engine: string, settings: unknown][], choice?: string) {
    await drop();
    await handle!.pool.query(`CREATE TABLE ${DOCS} (id INT PRIMARY KEY, engine VARCHAR(20), settings JSON, sha256 VARCHAR(64))`);
    await handle!.pool.query(`CREATE TABLE ${ROWS} (name VARCHAR(191) PRIMARY KEY, version LONGTEXT NOT NULL, updated_at VARCHAR(100) NOT NULL)`);
    if (choice) await handle!.pool.query(`INSERT INTO ${ROWS} VALUES ('claude_own_memory', ?, 'x')`, [choice]);
    for (const [id, [engine, settings]] of documents.entries())
      await handle!.pool.query(`INSERT INTO ${DOCS} VALUES (?, ?, ?, 'sha')`, [id + 1, engine, settings === null ? null : JSON.stringify(settings)]);
    const sql = (await readFile(new URL('../../../src/db/migrations/0244_claude_own_memory_switch.sql', import.meta.url), 'utf8'))
      .replaceAll('client_config_documents', DOCS).replace('INTO versions', `INTO ${ROWS}`);
    for (let pass = 0; pass < 2; pass++) for (const statement of splitSqlStatements(sql)) await handle!.pool.query(statement);
    const [docs] = await handle!.pool.query<RowDataPacket[]>(`SELECT settings, sha256 FROM ${DOCS} ORDER BY id`);
    const [rows] = await handle!.pool.query<RowDataPacket[]>(`SELECT version FROM ${ROWS} WHERE name = 'claude_own_memory'`);
    expect(docs.every((row) => row.sha256 === 'sha')).toBe(true);
    return { settings: docs.map((row) => json(row.settings)), version: rows[0]?.version as string | undefined };
  }

  it('stores off for a false in the current document and removes only that leaf', async () => {
    const other = { native_settings: { autoMemoryEnabled: false } };
    const result = await migrate([
      ['claude', null],
      ['claude', { native_settings: 'opaque' }],
      ['claude', { autoMemoryEnabled: false, native_settings: { env: { autoMemoryEnabled: 'literal' }, language: 'german', autoMemoryEnabled: false } }],
      ['codex', other],
    ]);
    expect(result.version).toBe('0');
    expect(result.settings).toEqual([
      null,
      { native_settings: 'opaque' },
      { autoMemoryEnabled: false, native_settings: { env: { autoMemoryEnabled: 'literal' }, language: 'german' } },
      other,
    ]);
  });

  it('stores nothing for a true, an older false or no key', async () => {
    const older = await migrate([['claude', { native_settings: { autoMemoryEnabled: false } }], ['claude', { native_settings: { autoMemoryEnabled: true } }]]);
    expect(older).toEqual({ version: undefined, settings: [{ native_settings: {} }, { native_settings: {} }] });
    expect((await migrate([['claude', { model: 'x' }]])).version).toBeUndefined();
  });

  it('keeps a choice somebody already made', async () => {
    expect((await migrate([['claude', { native_settings: { autoMemoryEnabled: false } }]], '1')).version).toBe('1');
  });
});
