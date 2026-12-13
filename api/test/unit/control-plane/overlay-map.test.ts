import { describe, expect, it } from 'vitest';
import { OverlayMap } from '../../../src/control-plane/state/overlay-map.js';

/** mulberry32: a small seeded PRNG, so a failing sequence replays exactly. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('OverlayMap', () => {
  it.each([1, 2, 3])('behaves like a Map that received the same calls, and never changes (seed %i)', (seed) => {
    const rand = prng(seed);
    const initial = new Map(Array.from({ length: 500 }, (_, i) => [`k${i}`, i] as [string, number]));
    let model = new Map(initial);
    let map = OverlayMap.of(new Map(initial));
    const versions: Array<[OverlayMap<number>, string]> = [];
    const text = (entries: Iterable<[string, number]>) => JSON.stringify([...entries]);
    for (let round = 0; round < 400; round++) {
      const next = new Map(model);
      const ops = rand() < 0.05 ? 200 : 1 + Math.floor(rand() * 6);
      map = map.derive((edit) => {
        for (let op = 0; op < ops; op++) {
          const key = `k${Math.floor(rand() * 900)}`;
          const roll = rand();
          if (roll < 0.5) {
            const value = Math.floor(rand() * 1e6);
            edit.set(key, value);
            next.set(key, value);
          } else {
            edit.delete(key);
            next.delete(key);
          }
          expect(edit.get(key)).toBe(next.get(key));
        }
      });
      model = next;
      expect(map.size).toBe(model.size);
      expect(text(map)).toBe(text(model));
      for (let probe = 0; probe < 20; probe++) {
        const key = `k${Math.floor(rand() * 900)}`;
        expect(map.get(key)).toBe(model.get(key));
        expect(map.has(key)).toBe(model.has(key));
      }
      if (round % 25 === 0) versions.push([map, text(model)]);
    }
    for (const [version, expected] of versions) expect(text(version)).toBe(expected);
    expect(map.valueArray()).toEqual([...model.values()]);
  });
});
