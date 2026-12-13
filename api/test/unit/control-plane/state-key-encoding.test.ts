import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';

/**
 * Row keys are the owner state's identity: every get(), every staged row and every
 * index bucket encodes one. Any faster encoding must produce exactly the general form
 * below, the encoding the owner state has always used.
 */
const general = (values: readonly unknown[]) =>
  JSON.stringify(values, (_, x: unknown) => (typeof x === 'bigint' ? { bigint: x.toString() } : x));

/** mulberry32, so the cases are the same on every run. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const STRINGS = ['', 'a', 'A', '"quoted"', 'back\\slash', 'new\nline', 'tab\t', 'Ärger', 'emoji 🙂', ' ', '\u0000', 'lone \ud800'];

describe('state key encoding', () => {
  it('encodes composite (two-field) keys exactly like the general form', () => {
    const rand = prng(20261213);
    const rows = Array.from({ length: 400 }, (_, i) => {
      const pick = rand();
      const roomId = pick < 0.5 ? randomUUID() : STRINGS[Math.floor(rand() * STRINGS.length)]! + i;
      const adminId = [0, 1, -1, 2 ** 31, Number.MAX_SAFE_INTEGER, 1.5, -0][i % 7]! + (i % 7 === 6 ? 0 : i);
      return { roomId, adminId, readAt: '2026-12-01T00:00:00.000Z', unreadCount: 0 };
    });
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 1n }, { agentRoomReads: rows } as unknown as StateSeed);
    const view = snapshot.table('agentRoomReads');
    for (const row of rows) {
      expect(view.keyFor(row as never)).toBe(general([row.roomId, row.adminId]));
      expect(view.get([row.roomId, row.adminId])).toMatchObject({ roomId: row.roomId, adminId: row.adminId });
    }
  });

  it('encodes scalar keys exactly like the general form', () => {
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 1n }, {
      sharedMemories: STRINGS.map((_, i) => ({ id: i + 1, slug: `s${i}`, content: 'x', deletedAt: null })),
    } as unknown as StateSeed);
    const view = snapshot.table('sharedMemories');
    for (const row of view.all()) expect(view.keyFor(row)).toBe(general([row.id]));
  });
});
