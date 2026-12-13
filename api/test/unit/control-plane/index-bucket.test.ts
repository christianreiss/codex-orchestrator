import { describe, expect, it } from 'vitest';
import { IndexBucket } from '../../../src/control-plane/state/index-bucket.js';

/** mulberry32: a small seeded PRNG, so a failing sequence replays exactly. */
function prng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('IndexBucket', () => {
  it.each([1, 2, 3])('keeps keys in ordinal order through splits, removals and moves, sharing nothing it changes (seed %i)', (seed) => {
    const rand = prng(seed);
    // Ordinals as the store assigns them: a moved key gets a new, larger one.
    let next = 0;
    let between = 0;
    let ordinals = new Map<string, number>();
    const initial = Array.from({ length: 3000 }, (_, i) => `k${i}`);
    for (const key of initial) ordinals.set(key, next++);
    let model = [...initial];
    let bucket: IndexBucket | null = IndexBucket.of(initial);
    const versions: Array<[IndexBucket | null, string[]]> = [];
    for (let round = 0; round < 300; round++) {
      const before = new Map(ordinals);
      const after = new Map(ordinals);
      const remove = new Set<string>();
      const add: string[] = [];
      const burst = rand() < 0.05;
      for (let op = burst ? 600 : 1 + Math.floor(rand() * 5); op > 0; op--) {
        const roll = rand();
        if (roll < 0.45) {
          // Insert a new key at the end, or (rarely) between existing ones.
          const key = `n${round}-${op}`;
          if (add.includes(key)) continue;
          // Ordinals are unique, also between existing ones.
          after.set(key, rand() < 0.9 ? next++ : Math.floor(rand() * next) - 0.5 + ++between / 1e9);
          add.push(key);
        } else if (roll < 0.8 && model.length) {
          const key = model[Math.floor(rand() * model.length)]!;
          if (remove.has(key)) continue;
          remove.add(key);
          after.delete(key);
          // A moved key leaves and joins again with a new ordinal.
          if (rand() < 0.3) {
            after.set(key, next++);
            add.push(key);
          }
        } else {
          // Removing an absent key does nothing.
          remove.add(`absent${op}`);
        }
      }
      const expected = [...model.filter((key) => !remove.has(key)), ...add].sort((a, b) => after.get(a)! - after.get(b)!);
      const derived: IndexBucket | null = (bucket ?? IndexBucket.of([])).with(remove, add, (key) => before.get(key)!, (key) => after.get(key)!);
      expect(derived?.keys() ?? []).toEqual(expected);
      expect(derived?.size ?? 0).toBe(expected.length);
      if (round % 30 === 0) versions.push([bucket, [...model]]);
      bucket = derived;
      model = expected;
      ordinals = after;
    }
    for (const [version, keys] of versions) expect(version?.keys() ?? []).toEqual(keys);
  });

  it('empties to null', () => {
    const bucket = IndexBucket.of(['a', 'b']);
    const ordinal = (key: string) => key.charCodeAt(0);
    expect(bucket.with(new Set(['a', 'b']), undefined, ordinal, ordinal)).toBeNull();
    expect(bucket.keys()).toEqual(['a', 'b']);
  });
});
