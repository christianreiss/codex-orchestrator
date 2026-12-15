/**
 * The 1.0 board wire, for the compatibility adapter tests (card #3 P5).
 *
 * `normaliseWire` replaces what differs between runs (UUIDs, timestamps, host
 * ids, sequence numbers) with placeholders. `wireShape` reduces an answer to
 * its keys and JSON types, the part a 1.0 caller parses: two answers with the
 * same shape are interchangeable for every 1.0 client.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const VOLATILE_NUMBERS = new Set(['host_id', 'source_host_id', 'project_id', 'seq', 'latest_seq']);

export function normaliseWire(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((entry) => normaliseWire(entry, key));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, normaliseWire(entry, name)]));
  if (typeof value === 'string') {
    if (UUID.test(value)) return '<uuid>';
    if (ISO.test(value)) return '<time>';
    return value.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>');
  }
  if (typeof value === 'number' && VOLATILE_NUMBERS.has(key)) return '<number>';
  return value;
}

type Shape = string | Shape[] | { [key: string]: Shape };

/**
 * Keys and JSON types. Arrays merge the shapes of their entries; `null` is
 * kept apart from objects, so a field that is null in one answer and an object
 * in another shows both.
 */
export function wireShape(value: unknown): Shape {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const shapes = new Map<string, Shape>();
    for (const entry of value) {
      const shape = wireShape(entry);
      shapes.set(JSON.stringify(shape), shape);
    }
    return [...shapes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, shape]) => shape);
  }
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, entry]) => [name, wireShape(entry)]),
    );
  return typeof value;
}

/** The keys of an object answer, recursively, ignoring types: what a 1.0 caller may read. */
export function wireKeys(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((entry) => wireKeys(entry, prefix + '[]')))].sort();
  if (value && typeof value === 'object')
    return Object.entries(value as Record<string, unknown>)
      .flatMap(([name, entry]) => [prefix + '.' + name, ...wireKeys(entry, prefix + '.' + name)])
      .sort();
  return [];
}
