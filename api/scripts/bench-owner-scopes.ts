/**
 * Owner start against synthetic coordination history at production scale (N-82). Not part of
 * any test run.
 *
 *   BENCH_DATABASE_URL=mysql://user:pass@host:port/scratch_db \
 *     node --expose-gc --import tsx scripts/bench-owner-scopes.ts \
 *       [scopes=500] [members=2500] [events=110000] [bodyBytes=975] [messages=19000] [deliveries=2000]
 *
 * Creates the database named in the URL on that server (dropping it first and again at the end,
 * so never point it at one that holds anything) and applies the schema. It then inserts:
 * - `scopes` scopes, created evenly over 80 days. Two in five never get an event, like directory
 *   and checkout scopes nobody coordinates in;
 * - `members` scope members spread over all scopes;
 * - `events` scope events of `bodyBytes` each, one every 63 s, each in a random scope that
 *   already exists. All but the last 20 are dispatched;
 * - `messages` settled bus messages, and `deliveries` room deliveries of shared-room events
 *   pointing at them.
 * It hydrates the owner state once and prints the total, the heap the state holds after a full
 * garbage collection, and the slowest hydration steps in milliseconds.
 *
 * MySQL picks the plan for the scope-head query from its statistics. BENCH_HIDE_INDEX=1 makes
 * idx_scope_event_history invisible, so it plans as it would with statistics that favour the
 * pending-queue index. BENCH_KEEP=1 leaves the database for EXPLAIN; the next run drops it.
 */
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { randomUUID } from 'node:crypto';
import * as schema from '../src/db/schema.js';
import { runMigrations } from '../src/db/migrator.js';
import { hydrateOwnerState } from '../src/control-plane/state/hydrate.js';

const url = process.env.BENCH_DATABASE_URL;
if (!url) throw new Error('Set BENCH_DATABASE_URL to a MySQL server this benchmark may create a database on.');
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error('Run with node --expose-gc so the heap figure means something.');
const [scopes, members, events, bodyBytes, messages, deliveries] = [500, 2500, 110_000, 975, 19_000, 2000].map(
  (fallback, i) => Number(process.argv[2 + i] ?? fallback),
) as [number, number, number, number, number, number];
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

const START = Date.parse('2026-09-20T00:00:00.000Z');
const SPAN = 80 * 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const uuid = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seed = 7;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

async function insertRows(pool: mysql.Pool, table: string, columns: string[], rows: unknown[][], raw: string[] = []) {
  for (let i = 0; i < rows.length; i += 1000) {
    const page = rows.slice(i, i + 1000);
    const placeholders = `(${columns.map(() => '?').concat(raw).join(',')})`;
    await pool.query(
      `INSERT INTO ${table} (${columns.join(',')}${raw.length ? ',' + rawColumns[table]!.join(',') : ''}) VALUES ${page.map(() => placeholders).join(',')}`,
      page.flat(),
    );
  }
}
const rawColumns: Record<string, string[]> = { agent_scope_events: ['body_enc'] };

const admin = await mysql.createConnection(server);
await admin.query('DROP DATABASE IF EXISTS ??', [DATABASE]);
await admin.query('CREATE DATABASE ??', [DATABASE]);
const pool = mysql.createPool({ ...server, database: DATABASE, connectionLimit: 4 });
try {
  await runMigrations(pool, { initSchema: true, appliedBy: 'bench-owner-scopes' });
  const created = Array.from({ length: scopes }, (_, s) => START + Math.floor((s * SPAN) / scopes));
  await insertRows(
    pool,
    'agent_scopes',
    ['id', 'scope_key', 'kind', 'title', 'sequence', 'created_at'],
    created.map((at, s) => [uuid('5c0e0000', s), `bench:${s}`, 'project', `Scope ${s}`, 0, iso(at)]),
  );
  await insertRows(
    pool,
    'agent_scope_members',
    ['id', 'scope_id', 'session_id', 'generation', 'state', 'joined_at', 'updated_at'],
    Array.from({ length: members }, (_, m) => {
      const s = m % scopes;
      return [randomUUID(), uuid('5c0e0000', s), randomUUID(), 1, m % 3 ? 'left' : 'active', iso(created[s]!), iso(created[s]!)];
    }),
  );
  const busy = created.map((_, s) => s).filter((s) => s % 5 < 3);
  const sequences = new Map<number, number>();
  const scopeEvents: unknown[][] = [];
  for (let i = 0; i < events; i++) {
    const at = START + Math.floor((i * SPAN) / events);
    const eligible = busy.filter((s) => created[s]! <= at);
    const s = eligible[Math.floor(random() * eligible.length)] ?? busy[0]!;
    const sequence = (sequences.get(s) ?? 0) + 1;
    sequences.set(s, sequence);
    scopeEvents.push([randomUUID(), uuid('5c0e0000', s), sequence, i % 7 ? 'chat' : 'claim', 'agent:bench', randomUUID(), i < events - 20 ? 1 : 0, iso(at), bodyBytes]);
  }
  await insertRows(
    pool,
    'agent_scope_events',
    ['id', 'scope_id', 'sequence', 'kind', 'actor', 'request_id', 'dispatched', 'created_at'],
    scopeEvents.map((row) => row.slice(0, 8)),
    [`REPEAT('x', ${bodyBytes})`],
  );
  for (const [s, sequence] of sequences)
    await pool.query('UPDATE agent_scopes SET sequence = ? WHERE id = ?', [sequence, uuid('5c0e0000', s)]);
  await pool.query('ANALYZE TABLE agent_scopes, agent_scope_members, agent_scope_events');
  if (process.env.BENCH_HIDE_INDEX)
    await pool.query('ALTER TABLE agent_scope_events ALTER INDEX idx_scope_event_history INVISIBLE');

  if (messages) {
    const at = iso(START);
    const roomEvents = Array.from({ length: Math.ceil(deliveries / 4) }, (_, e) => [
      uuid('7e000000', e), uuid('6a000000', 0), 'agent:bench', randomUUID(), '0'.repeat(64), 'x', iso(START + e * 1000),
    ]);
    await insertRows(pool, 'agent_room_events', ['id', 'room_id', 'actor', 'request_id', 'payload_hash', 'body_enc', 'created_at'], roomEvents);
    const fill = await pool.getConnection();
    await fill.query('SET SESSION cte_max_recursion_depth = 1000000');
    await fill.query(
      `INSERT INTO agent_bus_messages (id, conversation_id, sequence, sender_address_id, target_address_id, source_engine,
         target_engine, content_enc, content_bytes, client_message_id, status, next_attempt_at, expires_at, created_at, updated_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       SELECT CONCAT('8b000000-0000-4000-8000-', LPAD(i, 12, '0')), UUID(), i, '00000000-0000-4000-8000-000000000001', UUID(),
         'codex', 'claude', 'x', 1, UUID(), 'completed', ?, ?, ?, ? FROM n`,
      [messages, at, at, at, at],
    );
    fill.release();
    await insertRows(
      pool,
      'agent_room_deliveries',
      ['event_id', 'address_id', 'message_id', 'reason'],
      Array.from({ length: deliveries }, (_, d) => [uuid('7e000000', Math.floor(d / 4)), randomUUID(), uuid('8b000000', 1 + (d % messages)), null]),
    );
  }

  const connection = await pool.getConnection();
  try {
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
    gc();
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    const { store, timings } = await hydrateOwnerState(drizzle(connection, { schema, mode: 'default' }), {
      epoch: randomUUID(),
      sequence: 0n,
    });
    const total = performance.now() - started;
    await connection.query('COMMIT');
    gc();
    const held = process.memoryUsage().heapUsed - heapBefore;
    const snapshot = store.snapshot();
    console.log(
      `hydration ${total.toFixed(0)} ms, state heap ${(held / 1048576).toFixed(1)} MiB with ${scopes} scopes, ${members} members, ` +
        `${events} scope events x ${bodyBytes} B, ${messages} messages, ${deliveries} room deliveries`,
    );
    console.log(
      `  held rows: agentScopes ${snapshot.table('agentScopes').size}, agentScopeMembers ${snapshot.table('agentScopeMembers').size}, ` +
        `agentScopeEvents ${snapshot.table('agentScopeEvents').size}, agentRoomDeliveries ${snapshot.table('agentRoomDeliveries').size}`,
    );
    for (const [name, ms] of timings.toSorted((a, b) => b[1] - a[1]).slice(0, 8))
      console.log(`  ${name.padEnd(28)} ${ms.toFixed(1)} ms`);
  } finally {
    connection.release();
  }
} finally {
  await pool.end();
  if (!process.env.BENCH_KEEP) await admin.query('DROP DATABASE IF EXISTS ??', [DATABASE]);
  await admin.end();
}
