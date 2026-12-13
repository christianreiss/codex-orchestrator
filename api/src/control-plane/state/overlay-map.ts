const GONE: unique symbol = Symbol('removed overlay key');

/** What `OverlayMap.derive` hands its edit function: Map#set and Map#delete semantics. */
export interface OverlayEdit<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  delete(key: string): void;
}

/**
 * An immutable, insertion-ordered string-keyed map whose derived versions share one base.
 *
 * Owner-state views are immutable, and each commit derives the next view of a table from the
 * previous one. Copying a 19,000-row Map for that made every insert cost milliseconds of event
 * loop. Here a derived map holds the shared base plus two small maps: `changes` (base keys
 * replaced in place, or removed) and `tail` (keys added after the base, in order). Deriving copies
 * only those; once they outgrow about the square root of the base, they are folded into a new
 * base, so a derive costs O(√n) amortized and a lookup at most three hash reads.
 *
 * Order and results equal a Map that received the same set/delete calls: setting a present key
 * keeps its place, setting an absent or removed key appends it. Values must not be `undefined`.
 */
export class OverlayMap<V extends NonNullable<unknown>> {
  readonly #base: ReadonlyMap<string, V>;
  readonly #changes: ReadonlyMap<string, V | typeof GONE>;
  readonly #tail: ReadonlyMap<string, V>;
  readonly size: number;
  private constructor(
    base: ReadonlyMap<string, V>,
    changes: ReadonlyMap<string, V | typeof GONE>,
    tail: ReadonlyMap<string, V>,
    size: number,
  ) {
    this.#base = base;
    this.#changes = changes;
    this.#tail = tail;
    this.size = size;
    Object.freeze(this);
  }
  /** Takes ownership of `entries`: the caller must not change it afterwards. */
  static of<V extends NonNullable<unknown>>(entries: Map<string, V>): OverlayMap<V> {
    return new OverlayMap(entries, EMPTY, EMPTY, entries.size);
  }
  get(key: string): V | undefined {
    const added = this.#tail.get(key);
    if (added !== undefined) return added;
    if (this.#changes.size) {
      const changed = this.#changes.get(key);
      if (changed !== undefined) return changed === GONE ? undefined : changed;
    }
    return this.#base.get(key);
  }
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }
  *entries(): IterableIterator<[string, V]> {
    if (!this.#changes.size) yield* this.#base;
    else
      for (const [key, value] of this.#base) {
        const changed = this.#changes.get(key);
        if (changed === GONE) continue;
        yield [key, changed === undefined ? value : changed];
      }
    yield* this.#tail;
  }
  /** All values in order, as a new array: a plain loop, for whole-table reads. */
  valueArray(): V[] {
    const values: V[] = [];
    if (!this.#changes.size) for (const value of this.#base.values()) values.push(value);
    else
      for (const [key, value] of this.#base) {
        const changed = this.#changes.get(key);
        if (changed !== GONE) values.push(changed === undefined ? value : changed);
      }
    for (const value of this.#tail.values()) values.push(value);
    return values;
  }
  [Symbol.iterator](): IterableIterator<[string, V]> {
    return this.entries();
  }
  /** A new map: this one with `edit`'s set and delete calls applied. This map never changes. */
  derive(edit: (map: OverlayEdit<V>) => void): OverlayMap<V> {
    const base = this.#base;
    const changes = new Map(this.#changes);
    const tail = new Map(this.#tail);
    let size = this.size;
    const live = (key: string) => base.has(key) && changes.get(key) !== GONE;
    edit({
      get: (key) => {
        const added = tail.get(key);
        if (added !== undefined) return added;
        const changed = changes.get(key);
        if (changed !== undefined) return changed === GONE ? undefined : changed;
        return base.get(key);
      },
      set: (key, value) => {
        if (tail.has(key)) tail.set(key, value);
        else if (live(key)) changes.set(key, value);
        else {
          tail.set(key, value);
          size++;
        }
      },
      delete: (key) => {
        if (tail.delete(key)) size--;
        else if (live(key)) {
          changes.set(key, GONE);
          size--;
        }
      },
    });
    const derived = new OverlayMap(base, changes.size ? changes : EMPTY, tail.size ? tail : EMPTY, size);
    return changes.size + tail.size > foldLimit(base.size) ? OverlayMap.of(new Map(derived)) : derived;
  }
}
const EMPTY: ReadonlyMap<string, never> = new Map<string, never>();
/** About twice the square root of the base: copying the overlay per derive and folding it into
 * a new base now and then then cost about the same. */
const foldLimit = (baseSize: number) => Math.max(64, 2 * Math.ceil(Math.sqrt(baseSize)));
