import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OWNED_TABLE_NAMES } from '../../../src/control-plane/state/catalog.js';

/**
 * Each commit of the owner announces its changed tables. The console translates them
 * through OWNED_TABLE_EVENTS; a table missing there refreshes every open query of every
 * console, and a removed one is dead weight. Read as text, across the package boundary.
 */
const source = readFileSync(resolve(import.meta.dirname, '../../../../frontend/src/lib/ws/events.ts'), 'utf8');
const block = (start: string) => {
  const from = source.indexOf(start);
  return source.slice(from, source.indexOf('\n};', from));
};
const tables = new Map(
  [...block('export const OWNED_TABLE_EVENTS').matchAll(/^ {2}(\w+): \[(.*)\],$/gm)]
    .map(([, name, events]) => [name!, [...events!.matchAll(/"([^"]+)"/g)].map((event) => event[1]!)]),
);
const invalidations = block('export const DEFAULT_INVALIDATIONS');

describe('owned tables in the console invalidation map', () => {
  it('maps every owned table, and only owned tables', () => {
    expect([...tables.keys()].sort()).toEqual([...OWNED_TABLE_NAMES].sort());
  });

  it('maps them to events that name their queries', () => {
    const events = [...new Set([...tables.values()].flat())];
    expect(events.length).toBeGreaterThan(20);
    for (const event of events) {
      const entry = new RegExp(`^\\s*["']${event.replaceAll('.', '\\.')}["']: (.*)$`, 'm').exec(invalidations)?.[1];
      expect(entry, event).toBeDefined();
      expect(entry, `${event} refreshes everything`).not.toMatch(/^\[\[\]\]/);
    }
  });
});
