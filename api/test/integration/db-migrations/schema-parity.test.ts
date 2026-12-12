import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { isTable, SQL } from 'drizzle-orm';
import { getTableConfig, type MySqlColumn, type MySqlTable } from 'drizzle-orm/mysql-core';
import * as schema from '../../../src/db/schema.js';
import { loadMigrations } from '../../../src/db/migrator.js';
import { getTestDb } from '../../helpers/test-db.js';

/**
 * A database built from the baseline plus every migration has exactly the tables,
 * columns and indexes that schema.ts declares. An index that only the mirror knows
 * reads as fast and scans the whole table in production.
 */
const handle = await getTestDb();
type Shape = { tables: Set<string>; columns: Set<string>; indexes: Map<string, string> };

/** In the database only. Each entry needs a reason; nothing else may differ. */
const PENDING_DROP_TABLES = new Set(['cli_auth_requests', 'dashboard_graph_claude_quota_snapshots', 'wrapper_v2_binaries']);
const DATABASE_ONLY = new Set([
  // Unmapped, waiting for their drop migration (docs/interface-db.md).
  'hosts.agent_messaging_enabled tinyint',
  'hosts.scaling_exempt tinyint',
  'hosts.wrapper_track varchar(16)',
  'hosts.idx_hosts_wrapper_track (wrapper_track)',
  // Drizzle cannot declare a FULLTEXT index.
  'coord_project_changelog.idx_coord_project_changelog_search fulltext (title, body, tags_text)',
  'coord_project_memories.idx_coord_project_memories_search fulltext (content, tags_text)',
  'mcp_memories.idx_memories_search fulltext (content, tags_text)',
  'shared_memories.idx_shared_memories_search fulltext (title, summary, tags_text)',
  'shared_memory_chunks.idx_shared_memory_chunks_search fulltext (content, heading, tags_text)',
]);

/** MySQL 8 keeps a display width only on `tinyint(1)`. */
const columnType = (type: string) => type.toLowerCase().replace('tinyint(1)', 'tinyint');

function indexText(unique: boolean, columns: string[]): string {
  return `${unique ? 'unique ' : ''}(${columns.join(', ')})`;
}

function declared(): Shape {
  const shape: Shape = { tables: new Set(), columns: new Set(), indexes: new Map() };
  for (const table of Object.values(schema).filter((value) => isTable(value)) as MySqlTable[]) {
    const config = getTableConfig(table);
    shape.tables.add(config.name);
    const names = (columns: readonly unknown[]) => columns.map((column) => {
      if (column instanceof SQL) throw new Error(`${config.name}: expression index needs its own comparison`);
      return (column as MySqlColumn).name;
    });
    const primary = config.primaryKeys.flatMap((key) => names(key.columns));
    for (const column of config.columns) {
      shape.columns.add(`${config.name}.${column.name} ${columnType(column.getSQLType())}${column.notNull ? '' : ' null'}`);
      if (column.primary) primary.push(column.name);
      if (column.isUnique) shape.indexes.set(`${config.name}.${column.uniqueName}`, indexText(true, [column.name]));
    }
    if (primary.length) shape.indexes.set(`${config.name}.PRIMARY`, indexText(true, [...new Set(primary)]));
    for (const { config: index } of config.indexes)
      shape.indexes.set(`${config.name}.${index.name}`, indexText(Boolean(index.unique), names(index.columns)));
    for (const key of config.uniqueConstraints)
      shape.indexes.set(`${config.name}.${key.name}`, indexText(true, names(key.columns)));
  }
  return shape;
}

async function installed(): Promise<Shape> {
  const [columns] = await handle!.pool.query<RowDataPacket[]>(
    `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c, c.COLUMN_TYPE AS k, c.IS_NULLABLE AS n FROM information_schema.COLUMNS c
     JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME
     WHERE c.TABLE_SCHEMA=DATABASE() AND t.TABLE_TYPE='BASE TABLE'`,
  );
  // MySQL names the index it adds for a foreign key after the constraint.
  const [parts] = await handle!.pool.query<RowDataPacket[]>(
    `SELECT s.TABLE_NAME AS t, s.INDEX_NAME AS i, s.NON_UNIQUE AS n, s.COLUMN_NAME AS c, s.INDEX_TYPE AS k
     FROM information_schema.STATISTICS s WHERE s.TABLE_SCHEMA=DATABASE() AND NOT EXISTS (
       SELECT 1 FROM information_schema.TABLE_CONSTRAINTS f WHERE f.TABLE_SCHEMA=s.TABLE_SCHEMA
         AND f.TABLE_NAME=s.TABLE_NAME AND f.CONSTRAINT_TYPE='FOREIGN KEY' AND f.CONSTRAINT_NAME=s.INDEX_NAME)
     ORDER BY s.TABLE_NAME, s.INDEX_NAME, s.SEQ_IN_INDEX`,
  );
  const grouped = new Map<string, { prefix: string; columns: string[] }>();
  for (const part of parts.filter((row) => !PENDING_DROP_TABLES.has(row.t))) {
    const key = `${part.t}.${part.i}`;
    const entry = grouped.get(key) ?? { prefix: part.k === 'FULLTEXT' ? 'fulltext ' : Number(part.n) === 0 ? 'unique ' : '', columns: [] };
    entry.columns.push(String(part.c));
    grouped.set(key, entry);
  }
  const mapped = columns.filter((row) => !PENDING_DROP_TABLES.has(row.t));
  return {
    tables: new Set(mapped.map((row) => row.t as string)),
    columns: new Set(mapped.map((row) => `${row.t}.${row.c} ${columnType(String(row.k))}${row.n === 'YES' ? ' null' : ''}`)),
    indexes: new Map([...grouped].map(([key, entry]) => [key, `${entry.prefix}(${entry.columns.join(', ')})`])),
  };
}

const without = (left: Iterable<string>, right: Set<string>) => [...left].filter((name) => !right.has(name)).sort();
const lines = (indexes: Map<string, string>) => [...indexes].map(([name, text]) => `${name} ${text}`);

describe.skipIf(!handle)('schema.ts against the migrated database', () => {
  afterAll(async () => {
    await handle?.pool.end();
  });

  it('has the same tables, columns and indexes in both directions', async () => {
    const mirror = declared(), database = await installed();
    expect(mirror.tables.size).toBeGreaterThan(100);
    expect(mirror.indexes.size).toBeGreaterThan(200);
    expect({
      tables_missing_in_database: without(mirror.tables, database.tables),
      tables_missing_in_schema: without(database.tables, mirror.tables),
      columns_missing_in_database: without(mirror.columns, database.columns),
      columns_missing_in_schema: without(database.columns, new Set([...mirror.columns, ...DATABASE_ONLY])),
      indexes_missing_in_database: without(lines(mirror.indexes), new Set(lines(database.indexes))),
      indexes_missing_in_schema: without(lines(database.indexes), new Set([...lines(mirror.indexes), ...DATABASE_ONLY])),
    }).toEqual({
      tables_missing_in_database: [],
      tables_missing_in_schema: [],
      columns_missing_in_database: [],
      columns_missing_in_schema: [],
      indexes_missing_in_database: [],
      indexes_missing_in_schema: [],
    });
  });

  it('adds the two coordination indexes to an older database once', async () => {
    const connection = await handle!.pool.getConnection();
    const statements = (await loadMigrations()).find((migration) => migration.version === '0187')!.statements;
    const columns = async (table: string, index: string) => {
      const [rows] = await connection.query<RowDataPacket[]>('SHOW INDEX FROM ?? WHERE Key_name=?', [table, index]);
      return rows.map((row) => row.Column_name as string);
    };
    try {
      // The state of every installation before 0187.
      await connection.query('ALTER TABLE agent_scope_events DROP INDEX idx_scope_event_pending');
      await connection.query('ALTER TABLE agent_resource_claims DROP INDEX idx_resource_claim_state');
      for (let run = 0; run < 2; run++) {
        for (const statement of statements) await connection.query(statement);
        expect(await columns('agent_scope_events', 'idx_scope_event_pending')).toEqual(['dispatched', 'created_at']);
        expect(await columns('agent_resource_claims', 'idx_resource_claim_state')).toEqual(['state', 'expires_at']);
      }
    } finally {
      connection.release();
    }
  });
});
