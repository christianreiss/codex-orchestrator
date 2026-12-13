import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterAll, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { workingSetPredicate } from '../../../src/control-plane/state/catalog.js';
import { readDbConfig } from '../../helpers/test-db.js';

/**
 * The owner keeps, of the knowledge notes of an open workflow run, the newest per
 * (knowledge id, task, address, session, binding generation). This pins that set
 * against the original NOT EXISTS form of the predicate on randomized events with
 * JSON edge cases (missing, null, 1 vs 1.0, "1" vs 1, objects), so a faster form
 * must select exactly the same rows.
 */
const REFERENCE = `SELECT e.id FROM workflow_run_events e WHERE e.type = 'note.knowledge' AND JSON_EXTRACT(e.detail, '$.source.knowledge_id') IS NOT NULL AND EXISTS (SELECT 1 FROM workflow_runs r WHERE BINARY r.id = BINARY e.run_id AND r.status <> 'completed') AND NOT EXISTS (SELECT 1 FROM workflow_run_events n WHERE n.run_id = e.run_id AND n.type = 'note.knowledge' AND n.sequence > e.sequence AND JSON_EXTRACT(n.detail,'$.source.knowledge_id') <=> JSON_EXTRACT(e.detail,'$.source.knowledge_id') AND JSON_EXTRACT(n.detail,'$.task_id') <=> JSON_EXTRACT(e.detail,'$.task_id') AND JSON_EXTRACT(n.actor,'$.address_id') <=> JSON_EXTRACT(e.actor,'$.address_id') AND JSON_EXTRACT(n.actor,'$.session_id') <=> JSON_EXTRACT(e.actor,'$.session_id') AND JSON_EXTRACT(n.actor,'$.binding_generation') <=> JSON_EXTRACT(e.actor,'$.binding_generation'))`;

/** mulberry32, so the corpus is the same on every run. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const MISSING = Symbol('missing');
const VALUES: unknown[] = [MISSING, null, 'k1', 'k2', 1, 1.0, '1', { x: 1 }, true];

const config = readDbConfig();
const pool = config ? mysql.createPool({ ...config, connectionLimit: 1 }) : undefined;
afterAll(async () => {
  await pool?.end();
});

describe.skipIf(!config)('workflow knowledge working set on MySQL', () => {
  it('selects exactly the rows of the original NOT EXISTS predicate', async () => {
    const connection = await pool!.getConnection();
    const runs = Array.from({ length: 6 }, () => randomUUID());
    try {
      await connection.query('SET FOREIGN_KEY_CHECKS = 0');
      const rand = prng(20261213);
      const pick = () => VALUES[Math.floor(rand() * VALUES.length)];
      const put = (target: Record<string, unknown>, key: string, value: unknown) => {
        if (value !== MISSING) target[key] = value;
      };
      for (const [i, id] of runs.entries())
        await connection.query(
          `INSERT INTO workflow_runs (id, workflow_id, workflow_version_id, workflow_version, workflow_sha256, title, inputs, status, actor, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, 'run', '{}', ?, '{}', '2026-12-01', '2026-12-01')`,
          [id, randomUUID(), randomUUID(), '0'.repeat(64), i % 3 === 0 ? 'completed' : 'running'],
        );
      const events: unknown[][] = [];
      for (const run of runs)
        for (let sequence = 1; sequence <= 120; sequence++) {
          const detail: Record<string, unknown> = {},
            source: Record<string, unknown> = {},
            actor: Record<string, unknown> = {};
          put(source, 'knowledge_id', rand() < 0.8 ? ['k1', 'k2', 1, 1.0][Math.floor(rand() * 4)] : pick());
          detail.source = source;
          put(detail, 'task_id', rand() < 0.5 ? 't1' : pick());
          put(actor, 'address_id', rand() < 0.7 ? 'a1' : pick());
          put(actor, 'session_id', rand() < 0.7 ? 's1' : pick());
          put(actor, 'binding_generation', rand() < 0.6 ? 1 : pick());
          const type = rand() < 0.85 ? 'note.knowledge' : 'note.progress';
          events.push([randomUUID(), run, sequence, type, JSON.stringify(actor), JSON.stringify(detail), '2026-12-01']);
        }
      await connection.query('INSERT INTO workflow_run_events (id, run_id, sequence, type, actor, detail, created_at) VALUES ?', [events]);
      const [reference] = await connection.query<mysql.RowDataPacket[]>(REFERENCE);
      const db = drizzle(connection, { schema, mode: 'default' });
      const selected = await db
        .select({ id: schema.workflowRunEvents.id })
        .from(schema.workflowRunEvents)
        .where(workingSetPredicate('workflowRunEvents'));
      const ids = (rows: Array<{ id: unknown }>) => rows.map((row) => String(row.id)).sort();
      expect(reference.length).toBeGreaterThan(20);
      expect(reference.length).toBeLessThan(events.filter((e) => e[3] === 'note.knowledge').length);
      expect(ids(selected)).toEqual(ids(reference as Array<{ id: unknown }>));
    } finally {
      await connection.query('DELETE FROM workflow_run_events WHERE run_id IN (?)', [runs]);
      await connection.query('DELETE FROM workflow_runs WHERE id IN (?)', [runs]);
      await connection.query('SET FOREIGN_KEY_CHECKS = 1');
      connection.release();
    }
  });
});
