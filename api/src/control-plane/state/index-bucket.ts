/** Most keys a chunk holds before it splits in two. */
const CHUNK_LIMIT = 512;

/**
 * One owner-state index bucket: the keys of the rows with one value in one indexed field,
 * ascending by row ordinal. Buckets are immutable and share their chunks with the buckets
 * derived from them, so a write copies one chunk of at most 512 keys and the list of chunks, not
 * the bucket. That matters for the large buckets: a field that is null in most rows has one
 * bucket holding nearly the whole table, and every insert or status change used to copy it.
 */
export class IndexBucket {
  readonly #chunks: ReadonlyArray<readonly string[]>;
  readonly size: number;
  #keys: readonly string[] | undefined;
  private constructor(chunks: ReadonlyArray<readonly string[]>, size: number) {
    this.#chunks = chunks;
    this.size = size;
  }
  /** `keys` must already be in ascending row order. */
  static of(keys: readonly string[]): IndexBucket {
    const chunks: string[][] = [];
    for (let start = 0; start < keys.length; start += CHUNK_LIMIT) chunks.push(keys.slice(start, start + CHUNK_LIMIT));
    return new IndexBucket(chunks, keys.length);
  }
  /** Every key in row order; computed once per bucket. */
  keys(): readonly string[] {
    return (this.#keys ??= this.#chunks.length === 1 ? this.#chunks[0]! : this.#chunks.flat());
  }
  /**
   * This bucket without `remove` and with `add`, or null when that leaves it empty.
   * `before` orders this bucket's keys; `after` orders the keys present after the removals and
   * the added ones. Every key that stays has the same ordinal under both. Removing an absent
   * key does nothing.
   */
  with(
    remove: ReadonlySet<string> | undefined,
    add: readonly string[] | undefined,
    before: (key: string) => number,
    after: (key: string) => number,
  ): IndexBucket | null {
    const chunks = this.#chunks.slice();
    const copied = new Set<string[]>();
    const writable = (at: number): string[] => {
      let chunk = chunks[at] as string[];
      if (!copied.has(chunk)) {
        chunk = chunk.slice();
        copied.add(chunk);
        chunks[at] = chunk;
      }
      return chunk;
    };
    let size = this.size;
    for (const key of remove ?? []) {
      const ordinal = before(key);
      const at = chunkFor(chunks, ordinal, before);
      if (at === chunks.length) continue;
      const position = lowerBound(chunks[at]!, ordinal, before);
      if (chunks[at]![position] !== key) continue;
      const chunk = writable(at);
      chunk.splice(position, 1);
      size--;
      if (!chunk.length) chunks.splice(at, 1);
    }
    for (const key of add ?? []) {
      const ordinal = after(key);
      if (!chunks.length) {
        const chunk = [key];
        copied.add(chunk);
        chunks.push(chunk);
        size++;
        continue;
      }
      // Past every chunk's last key: append to the last chunk.
      const at = Math.min(chunkFor(chunks, ordinal, after), chunks.length - 1);
      const chunk = writable(at);
      chunk.splice(lowerBound(chunk, ordinal, after), 0, key);
      size++;
      if (chunk.length > CHUNK_LIMIT) {
        const upper = chunk.splice(chunk.length >>> 1);
        copied.add(upper);
        chunks.splice(at + 1, 0, upper);
      }
    }
    return size ? new IndexBucket(chunks, size) : null;
  }
}

/** The first chunk whose last key is not below `ordinal`, or `chunks.length`. */
function chunkFor(chunks: ReadonlyArray<readonly string[]>, ordinal: number, order: (key: string) => number): number {
  let low = 0;
  let high = chunks.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const chunk = chunks[mid]!;
    if (order(chunk[chunk.length - 1]!) < ordinal) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The first position in `keys` whose ordinal is not below `ordinal`. */
function lowerBound(keys: readonly string[], ordinal: number, order: (key: string) => number): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (order(keys[mid]!) < ordinal) low = mid + 1;
    else high = mid;
  }
  return low;
}
