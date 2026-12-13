/**
 * Owner start against synthetic history (DB-05). Not part of any test run.
 *
 *   BENCH_DATABASE_URL=mysql://user:pass@host:port/scratch_db \
 *     npx tsx scripts/bench-owner-hydration.ts [projects=30] [events=2000] [clones=20] [requests=500]
 *
 * Creates the database named in the URL on that server (dropping it first and again at the end,
 * so never point it at one that holds anything), applies the schema, inserts `events` project
 * events for each of `projects` projects and `requests` merge requests for each of `clones`
 * clones, then hydrates the owner state once and prints the total and the slowest hydration
 * steps in milliseconds.
 */
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { randomUUID } from 'node:crypto';
import * as schema from '../src/db/schema.js';
import { runMigrations } from '../src/db/migrator.js';
import { hydrateOwnerState } from '../src/control-plane/state/hydrate.js';

const url = process.env.BENCH_DATABASE_URL;
if (!url) throw new Error('Set BENCH_DATABASE_URL to a MySQL server this benchmark may create a database on.');
const projects = Number(process.argv[2] ?? 30);
const perProject = Number(process.argv[3] ?? 2000);
const clones = Number(process.argv[4] ?? 20);
const perClone = Number(process.argv[5] ?? 500);
const parsed = new URL(url);
const DATABASE = decodeURIComponent(parsed.pathname.slice(1));
if (!DATABASE) throw new Error('Name the scratch database in BENCH_DATABASE_URL.');
const server = {
  host: parsed.hostname,
  port: Number(parsed.port || 3306),
  user: decodeURIComponent(parsed.username),
  password: decodeURIComponent(parsed.password),
  charset: 'utf8mb4',
  timezone: 'Z',
  dateStrings: true,
  decimalNumbers: true,
} as const;

const admin = await mysql.createConnection(server);
await admin.query('DROP DATABASE IF EXISTS ??', [DATABASE]);
await admin.query('CREATE DATABASE ??', [DATABASE]);
const pool = mysql.createPool({ ...server, database: DATABASE, connectionLimit: 4 });
try {
  await runMigrations(pool, { initSchema: true, appliedBy: 'bench-owner-hydration' });
  const at = '2026-12-01T00:00:00.000Z';
  const fill = await pool.getConnection();
  try {
    await fill.query('SET SESSION cte_max_recursion_depth = 1000000');
    for (let p = 1; p <= projects; p++) {
      await fill.query('INSERT INTO coord_projects (id, slug, created_at, updated_at) VALUES (?, ?, ?, ?)', [p, `p${p}`, at, at]);
      await fill.query(
        `INSERT INTO coord_project_events (project_id, seq, event_type, action, created_at)
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) SELECT ?, i, 'card', 'update', ? FROM n`,
        [perProject, p, at],
      );
    }
    for (let c = 0; c < clones; c++)
      await fill.query(
        `INSERT INTO git_merge_requests (id, clone_id, worktree_id, client_request_id, target_branch, verdict, decided_by,
           requested_at, decided_at, completed_at, created_at, updated_at)
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         SELECT UUID(), ?, UUID(), CONCAT('r', i), 'main', 'allow', 'policy',
           DATE_FORMAT(DATE_ADD('2026-01-01', INTERVAL i MINUTE), '%Y-%m-%dT%H:%i:%s.000Z'), ?, ?, ?, ? FROM n`,
        [perClone, randomUUID(), at, at, at, at],
      );
  } finally {
    fill.release();
  }
  const connection = await pool.getConnection();
  try {
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
    const started = performance.now();
    const { timings } = await hydrateOwnerState(drizzle(connection, { schema, mode: 'default' }), {
      epoch: randomUUID(),
      sequence: 0n,
    });
    const total = performance.now() - started;
    await connection.query('COMMIT');
    console.log(
      `hydration ${total.toFixed(0)} ms with ${projects}x${perProject} project events, ${clones}x${perClone} merge requests`,
    );
    for (const [name, ms] of timings.toSorted((a, b) => b[1] - a[1]).slice(0, 8))
      console.log(`  ${name.padEnd(28)} ${ms.toFixed(1)} ms`);
  } finally {
    connection.release();
  }
} finally {
  await pool.end();
  await admin.query('DROP DATABASE IF EXISTS ??', [DATABASE]);
  await admin.end();
}
