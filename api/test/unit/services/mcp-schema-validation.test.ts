import { describe, expect, it, vi } from 'vitest';
import type { Host } from '../../../src/db/schema.js';
import { McpToolsRegistry, type ToolDeps } from '../../../src/services/mcp-tools.js';
import {
  ANNOTATION_KEYWORDS,
  ENFORCED_KEYWORDS,
  isKnownTypeName,
  validateAgainstSchema,
} from '../../../src/services/mcp-tools/schema-validation.js';

/**
 * The advertised input schema is the contract an agent builds its arguments
 * from, so the registry refuses what the schema refuses, and names the field.
 */

type Schema = Record<string, unknown>;

const ALL_DEPS = {
  feedback: {},
  hostSpawn: {},
  schedules: {},
  taskMessaging: {},
  memories: {},
  sharedMemories: {},
  projects: {},
  skills: {},
  resources: {},
  fs: {},
  secrets: {},
  gitDirector: {},
  board: {},
  transfers: {},
  workflows: {},
  slopJobs: {},
  changelog: {},
} as unknown as ToolDeps;
const TOOLS = new McpToolsRegistry(ALL_DEPS).list('operator');

const object = (properties: Record<string, Schema>, extra: Schema = {}): Schema => ({ type: 'object', properties, ...extra });

describe('validateAgainstSchema: one bad value per declared type', () => {
  const cases: Array<[label: string, property: Schema, bad: unknown, message: string]> = [
    ['string', { type: 'string' }, 5, "'field' must be a string, not 5"],
    ['integer given a numeric string', { type: 'integer' }, '5', "'field' must be an integer, not a string"],
    ['integer given a fraction', { type: 'integer' }, 1.5, "'field' must be an integer, not 1.5"],
    ['number', { type: 'number' }, '2.5', "'field' must be a number, not a string"],
    ['boolean', { type: 'boolean' }, 'false', "'field' must be a boolean, not a string"],
    ['array', { type: 'array' }, 'a,b', "'field' must be an array, not a string"],
    ['object', { type: 'object' }, ['k'], "'field' must be an object, not an array"],
    ['nullable string', { type: ['string', 'null'] }, 0, "'field' must be a string or null, not 0"],
    ['nullable integer', { type: ['integer', 'null'] }, '3', "'field' must be an integer or null, not a string"],
    ['nullable array', { type: ['array', 'null'] }, {}, "'field' must be an array or null, not an object"],
    ['optional integer given null', { type: 'integer' }, null, "'field' must be an integer, not null"],
    ['scalar union', { type: ['string', 'number', 'boolean', 'null'] }, [], "'field' must be a string or a number or a boolean or null, not an array"],
  ];
  it.each(cases)('%s', (_label, property, bad, message) => {
    expect(validateAgainstSchema(object({ field: property }), { field: bad })).toBe(message);
  });

  it.each(cases)('accepts a matching value: %s', (_label, property) => {
    const good: Record<string, unknown> = { string: 'x', integer: 3, number: 2.5, boolean: false, array: [], object: {}, null: null };
    const type = ([] as string[]).concat(property['type'] as string | string[])[0]!;
    expect(validateAgainstSchema(object({ field: property }), { field: good[type] })).toBeNull();
  });

  it('checks fields on open schemas, not only closed ones', () => {
    const open = object({ limit: { type: 'integer' }, enabled: { type: 'boolean' } });
    expect(validateAgainstSchema(open, { enabled: 'false' })).toBe("'enabled' must be a boolean, not a string");
    expect(validateAgainstSchema(open, { other: 'anything' })).toBeNull();
  });

  it('refuses a numeric string for a required integer, which it used to coerce', () => {
    const schema = object({ id: { type: 'integer' } }, { required: ['id'] });
    expect(validateAgainstSchema(schema, { id: '7' })).toBe("'id' must be an integer, not a string");
    expect(validateAgainstSchema(schema, { id: 7 })).toBeNull();
  });
});

describe('validateAgainstSchema: one bad value per declared keyword', () => {
  const cases: Array<[keyword: string, property: Schema, bad: unknown, message: string]> = [
    ['minimum', { type: 'integer', minimum: 1 }, 0, "'field' must be at least 1"],
    ['maximum', { type: 'integer', maximum: 100 }, 101, "'field' must be at most 100"],
    ['exclusiveMinimum', { type: 'integer', exclusiveMinimum: 0 }, 0, "'field' must be greater than 0"],
    ['exclusiveMaximum', { type: 'number', exclusiveMaximum: 1 }, 1, "'field' must be less than 1"],
    ['minLength', { type: 'string', minLength: 1 }, '', "'field' must be at least 1 character long"],
    ['maxLength', { type: 'string', maxLength: 3 }, 'abcd', "'field' must be at most 3 characters long"],
    ['pattern', { type: 'string', pattern: '^[0-9a-f]{4}$' }, 'zzzz', "'field' must match the pattern ^[0-9a-f]{4}$"],
    ['enum', { type: 'string', enum: ['a', 'b'] }, 'c', "'field' must be one of: a, b"],
    ['minItems', { type: 'array', minItems: 1 }, [], "'field' must have at least 1 item"],
    ['maxItems', { type: 'array', maxItems: 2 }, [1, 2, 3], "'field' must have at most 2 items"],
    ['items', { type: 'array', items: { type: 'string' } }, ['a', 2], "'field[1]' must be a string, not 2"],
    ['items enum', { type: 'array', items: { type: 'string', enum: ['codex', 'claude'] } }, ['grok'], "'field[0]' must be one of: codex, claude"],
    ['nested required', object({ mode: { type: 'string' } }, { required: ['mode'] }), {}, "'field.mode' is required"],
    ['nested type', object({ minutes: { type: 'integer', minimum: 1 } }), { minutes: 0 }, "'field.minutes' must be at least 1"],
    ['nested additionalProperties', object({ a: { type: 'string' } }, { additionalProperties: false }), { b: 1 }, "'field.b' is not allowed"],
    ['additionalProperties schema', object({}, { additionalProperties: { type: 'string' } }), { 'a.txt': 'x', 'b.txt': 3 }, "'field.b.txt' must be a string, not 3"],
  ];
  it.each(cases)('%s', (_keyword, property, bad, message) => {
    expect(validateAgainstSchema(object({ field: property }), { field: bad })).toBe(message);
  });

  it('counts characters, not UTF-16 units', () => {
    expect(validateAgainstSchema(object({ field: { type: 'string', maxLength: 2 } }), { field: '😀😀' })).toBeNull();
  });
});

describe('validateAgainstSchema: deliberate leniencies', () => {
  it('folds case and whitespace for an all-lowercase enum', () => {
    expect(validateAgainstSchema(object({ type: { type: 'string', enum: ['bug', 'feature'] } }), { type: ' Bug ' })).toBeNull();
  });

  it('treats an empty required string as missing unless minLength is 0', () => {
    expect(validateAgainstSchema(object({ s: { type: 'string' } }, { required: ['s'] }), { s: '' })).toBe("'s' is required");
    expect(validateAgainstSchema(object({ s: { type: 'string', minLength: 0 } }, { required: ['s'] }), { s: '' })).toBeNull();
  });

  it('lets the caller exempt one required field from the empty-string rule', () => {
    expect(validateAgainstSchema(object({ content: { type: 'string' } }, { required: ['content'] }), { content: '' }, 'content')).toBeNull();
  });

  it('treats null as missing for a required field', () => {
    expect(validateAgainstSchema(object({ s: { type: 'string' } }, { required: ['s'] }), { s: null })).toBe("'s' is required");
  });

  it('accepts null where the type declares it', () => {
    expect(validateAgainstSchema(object({ at: { type: ['string', 'null'] } }), { at: null })).toBeNull();
  });
});

/**
 * One generated case per declared field of every registered tool: a value of
 * none of its declared types, with every required field otherwise valid, has
 * to come back naming that field.
 */
describe('every registered tool refuses a wrongly typed field', () => {
  const UUID = '00000000-0000-4000-8000-000000000000';
  function sample(schema: Schema): unknown {
    if (Array.isArray(schema['enum'])) return schema['enum'][0];
    const type = ([] as unknown[]).concat(schema['type'] ?? 'string')[0];
    switch (type) {
      case 'integer':
      case 'number': {
        const floor = typeof schema['minimum'] === 'number' ? schema['minimum'] : typeof schema['exclusiveMinimum'] === 'number' ? schema['exclusiveMinimum'] + 1 : 1;
        return floor;
      }
      case 'boolean':
        return true;
      case 'array': {
        const items = schema['items'] as Schema | undefined;
        const count = typeof schema['minItems'] === 'number' ? schema['minItems'] : 0;
        return Array.from({ length: count }, () => (items ? sample(items) : 'x'));
      }
      case 'object':
        return requiredSample(schema);
      case 'null':
        return null;
      default: {
        const pattern = typeof schema['pattern'] === 'string' ? new RegExp(schema['pattern'], 'u') : null;
        for (const candidate of [UUID, 'a'.repeat(64), 'sample']) if (!pattern || pattern.test(candidate)) return candidate;
        throw new Error('no sample matches pattern ' + String(schema['pattern']));
      }
    }
  }
  function requiredSample(schema: Schema): Record<string, unknown> {
    const properties = (schema['properties'] ?? {}) as Record<string, Schema>;
    const out: Record<string, unknown> = {};
    for (const key of (schema['required'] ?? []) as string[]) out[key] = sample(properties[key] ?? {});
    return out;
  }
  const WRONG: unknown[] = [{ unexpected: true }, ['x'], 'not-a-number', 1.5, true, null];
  function wrongValue(types: string[]): unknown {
    return WRONG.find((candidate) =>
      !types.some((type) =>
        (type === 'string' && typeof candidate === 'string') ||
        (type === 'integer' && Number.isInteger(candidate)) ||
        (type === 'number' && typeof candidate === 'number') ||
        (type === 'boolean' && typeof candidate === 'boolean') ||
        (type === 'array' && Array.isArray(candidate)) ||
        (type === 'object' && candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) ||
        (type === 'null' && candidate === null)),
    );
  }

  const cases: Array<[tool: string, field: string, schema: Schema, bad: unknown]> = [];
  for (const tool of TOOLS) {
    const properties = (tool.inputSchema['properties'] ?? {}) as Record<string, Schema>;
    for (const [field, property] of Object.entries(properties)) {
      if (property['type'] === undefined) continue;
      const types = ([] as string[]).concat(property['type'] as string | string[]);
      cases.push([tool.name, field, tool.inputSchema, wrongValue(types)]);
    }
  }

  it('covers the catalogue', () => {
    expect(TOOLS.length).toBeGreaterThan(100);
    expect(cases.length).toBeGreaterThan(400);
  });

  it.each(TOOLS.map((tool) => [tool.name, tool.inputSchema] as const))('%s accepts its own required sample', (_name, schema) => {
    expect(validateAgainstSchema(schema, requiredSample(schema))).toBeNull();
  });

  it.each(cases)('%s.%s', (_tool, field, schema, bad) => {
    const args = { ...requiredSample(schema), [field]: bad };
    const message = validateAgainstSchema(schema, args);
    // A required field sent as null reads as missing; anything else as mistyped.
    expect(message).toEqual(bad === null && ((schema['required'] ?? []) as string[]).includes(field) ? `'${field}' is required` : expect.stringMatching(new RegExp(`^'${field}' must be `)));
  });
});

describe('schema keyword inventory', () => {
  /** Every keyword used at a schema position (not property names inside `properties`). */
  function keywords(schema: Schema, out: Map<string, string>, where: string): void {
    for (const [key, value] of Object.entries(schema)) {
      out.set(key, out.get(key) ?? where);
      if (key === 'properties' && value && typeof value === 'object') {
        for (const [name, property] of Object.entries(value as Record<string, Schema>)) keywords(property, out, `${where}.${name}`);
      } else if (key === 'items' && value && typeof value === 'object' && !Array.isArray(value)) {
        keywords(value as Schema, out, `${where}[]`);
      }
    }
  }
  function types(schema: Schema, out: Set<string>): void {
    for (const type of ([] as unknown[]).concat(schema['type'] ?? [])) out.add(String(type));
    for (const property of Object.values((schema['properties'] ?? {}) as Record<string, Schema>)) types(property, out);
    if (schema['items'] && typeof schema['items'] === 'object') types(schema['items'] as Schema, out);
  }

  it('enforces or deliberately ignores every keyword a registered tool uses', () => {
    const used = new Map<string, string>();
    for (const tool of TOOLS) keywords(tool.inputSchema, used, tool.name);
    const known = new Set<string>([...ENFORCED_KEYWORDS, ...ANNOTATION_KEYWORDS]);
    expect([...used].filter(([keyword]) => !known.has(keyword)).map(([keyword, where]) => `${keyword} (${where})`)).toEqual([]);
  });

  /**
   * Shapes the validator would misread: a tuple `items` is skipped, and enum
   * members are compared as strings. `additionalProperties` may be a boolean
   * or a schema; both are enforced.
   */
  it('uses only keyword shapes the validator reads', () => {
    const odd: string[] = [];
    const visit = (schema: Schema, where: string): void => {
      const extra = schema['additionalProperties'];
      if (extra !== undefined && typeof extra !== 'boolean' && (extra === null || typeof extra !== 'object' || Array.isArray(extra))) odd.push(`${where} additionalProperties`);
      if (Array.isArray(schema['items'])) odd.push(`${where} items tuple`);
      if (Array.isArray(schema['enum']) && schema['enum'].some((member) => typeof member !== 'string')) odd.push(`${where} non-string enum`);
      for (const [name, property] of Object.entries((schema['properties'] ?? {}) as Record<string, Schema>)) visit(property, `${where}.${name}`);
      if (schema['items'] && typeof schema['items'] === 'object' && !Array.isArray(schema['items'])) visit(schema['items'] as Schema, `${where}[]`);
      if (extra && typeof extra === 'object') visit(extra as Schema, `${where}{}`);
    };
    for (const tool of TOOLS) visit(tool.inputSchema, tool.name);
    expect(odd).toEqual([]);
  });

  it('uses only JSON Schema type names', () => {
    const used = new Set<string>();
    for (const tool of TOOLS) types(tool.inputSchema, used);
    expect([...used].filter((type) => !isKnownTypeName(type))).toEqual([]);
  });
});

describe('McpToolsRegistry.dispatch', () => {
  it('refuses a numeric string with an Invalid params error naming the field, before the handler runs', async () => {
    const search = vi.fn(async () => ({ memories: [] }));
    const registry = new McpToolsRegistry({ memories: { search }, projects: {}, skills: {} } as unknown as ToolDeps);
    const result = await registry.dispatch('memory_search', { query: 'q', limit: '5' }, { id: 1 } as unknown as Host);
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: "Invalid params: 'limit' must be an integer, not a string" }] });
    expect(search).not.toHaveBeenCalled();
  });

  it('still runs the handler for valid arguments', async () => {
    const search = vi.fn(async () => ({ memories: [] }));
    const registry = new McpToolsRegistry({ memories: { search }, projects: {}, skills: {} } as unknown as ToolDeps);
    const result = await registry.dispatch('memory_search', { query: 'q', limit: 5 }, { id: 1 } as unknown as Host);
    expect(result).toMatchObject({ isError: false });
    expect(search).toHaveBeenCalledOnce();
  });
});
