import { randomUUID } from 'node:crypto';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterAll, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv } from '../../helpers/test-keyring.js';

/**
 * Hydration gives every operator room read its unread count: events of that room
 * (exact id) newer than the read, not written by that operator. This pins the
 * counts against the original correlated form on randomized rooms, including ids
 * that differ only in case, events at the read's own instant and the operator's
 * own events, so a faster query must count exactly the same.
 */
const REFERENCE = `SELECT room_id, admin_id, (SELECT COUNT(*) FROM agent_room_events e WHERE BINARY e.room_id=BINARY agent_room_reads.room_id AND e.created_at>agent_room_reads.read_at AND e.actor<>CONCAT('admin:',agent_room_reads.admin_id)) AS n FROM agent_room_reads`;

function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const config = readDbConfig();
const pool = config ? mysql.createPool({ ...config, connectionLimit: 1 }) : undefined;
afterAll(async () => {
  await pool?.end();
});

describe.skipIf(!config)('room unread counts at hydration on MySQL', () => {
  it('counts exactly like the original correlated query', async () => {
    loadTestEnv();
    const connection = await pool!.getConnection();
    const base = Array.from({ length: 12 }, () => randomUUID());
    // Events under an id that differs only in case belong to another room for the
    // exact comparison (reads are unique case-insensitively, so they use base ids).
    const rooms = [...base, base[0]!.toUpperCase(), base[1]!.toUpperCase()];
    const iso = (minute: number) => new Date(Date.UTC(2026, 11, 1) + minute * 60_000).toISOString();
    try {
      const rand = prng(20261213);
      const events: unknown[][] = [];
      for (let i = 0; i < 900; i++) {
        const room = rooms[Math.floor(rand() * rooms.length)]!;
        const actor = rand() < 0.3 ? `admin:${1 + Math.floor(rand() * 3)}` : `agent:${Math.floor(rand() * 4)}`;
        events.push([randomUUID(), room, actor, randomUUID(), '0'.repeat(64), 'x', iso(Math.floor(rand() * 300))]);
      }
      await connection.query(
        'INSERT INTO agent_room_events (id, room_id, actor, request_id, payload_hash, body_enc, created_at) VALUES ?',
        [events],
      );
      const reads: unknown[][] = [];
      for (const room of base) for (const admin of [1, 2, 3]) if (rand() < 0.8) reads.push([room, admin, iso(Math.floor(rand() * 300))]);
      await connection.query('INSERT INTO agent_room_reads (room_id, admin_id, read_at) VALUES ?', [reads]);
      const [reference] = await connection.query<RowDataPacket[]>(REFERENCE);
      const expected = Object.fromEntries(reference.map((row) => [`${row.room_id}:${row.admin_id}`, Number(row.n)]));
      expect(Object.values(expected).some((n) => n > 0)).toBe(true);
      const { store } = await hydrateOwnerState(drizzle(connection, { schema, mode: 'default' }), {
        epoch: randomUUID(),
        sequence: 0n,
      });
      const actual = Object.fromEntries(
        store
          .snapshot()
          .table('agentRoomReads')
          .all()
          .filter((row) => rooms.includes(row.roomId))
          .map((row) => [`${row.roomId}:${row.adminId}`, Number((row as unknown as { unreadCount: number }).unreadCount)]),
      );
      expect(actual).toEqual(expected);
    } finally {
      await connection.query('DELETE FROM agent_room_events WHERE room_id IN (?)', [rooms]);
      await connection.query('DELETE FROM agent_room_reads WHERE room_id IN (?)', [rooms]);
      connection.release();
    }
  });
});
