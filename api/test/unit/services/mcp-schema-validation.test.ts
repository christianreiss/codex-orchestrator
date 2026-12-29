import { describe, expect, it, vi } from 'vitest';
import type { Host } from '../../../src/db/schema.js';
import { forgetObservedSchemaViolations, McpToolsRegistry, type ToolDeps } from '../../../src/services/mcp-tools.js';
import {
  ANNOTATION_KEYWORDS,
  checkArguments,
  ENFORCED_KEYWORDS,
  isKnownTypeName,
  legacyViolation,
  schemaViolation,
  validateAgainstSchema,
  withoutAbsentNulls,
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
  browser: {},
  calls: {},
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

  it('counts characters at both bounds, including a lone surrogate', () => {
    const field = { type: 'string', minLength: 2, maxLength: 3 };
    expect(validateAgainstSchema(object({ field }), { field: '😀' })).toBe("'field' must be at least 2 characters long");
    expect(validateAgainstSchema(object({ field }), { field: '😀😀😀' })).toBeNull();
    expect(validateAgainstSchema(object({ field }), { field: '😀😀😀😀' })).toBe("'field' must be at most 3 characters long");
    expect(validateAgainstSchema(object({ field }), { field: '\ud83d\ud83d' })).toBeNull();
  });

  it('checks a long string against a bound it clearly meets', () => {
    const long = 'x'.repeat(5_000_000);
    expect(validateAgainstSchema(object({ field: { type: 'string', minLength: 1, maxLength: 6_000_000 } }), { field: long })).toBeNull();
    expect(validateAgainstSchema(object({ field: { type: 'string', maxLength: 4_000_000 } }), { field: long })).toBe(
      "'field' must be at most 4000000 characters long",
    );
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

  it.each([
    ['string', { type: 'string' }],
    ['integer', { type: 'integer', minimum: 1 }],
    ['boolean', { type: 'boolean' }],
    ['array', { type: 'array', items: { type: 'string' } }],
    ['enum', { type: 'string', enum: ['a', 'b'] }],
    ['nested object', { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] }],
  ])('counts null on an optional %s as absent, on open and closed schemas', (_label, property) => {
    expect(validateAgainstSchema(object({ field: property }), { field: null })).toBeNull();
    expect(validateAgainstSchema(object({ field: property }, { additionalProperties: false }), { field: null })).toBeNull();
    expect(legacyViolation(object({ field: property }, { additionalProperties: false }), { field: null })).toBeNull();
  });

  it('counts null as absent in nested objects and for an additionalProperties schema', () => {
    const nested = object({ daemon: object({ mode: { type: 'string' } }) });
    expect(validateAgainstSchema(nested, { daemon: { mode: null } })).toBeNull();
    expect(validateAgainstSchema(object({}, { additionalProperties: { type: 'string' } }), { extra: null })).toBeNull();
  });

  it('still refuses null as an array item, which is no optional field', () => {
    expect(validateAgainstSchema(object({ tags: { type: 'array', items: { type: 'string' } } }), { tags: ['a', null] })).toBe("'tags[1]' must be a string, not null");
  });

  it('drops the absent nulls before the handler sees them, and keeps the ones the type declares', () => {
    const schema = object({ a: { type: 'string' }, b: { type: ['string', 'null'] }, c: { type: 'string' } }, { required: ['c'] });
    expect(withoutAbsentNulls(schema, { a: null, b: null, c: null })).toEqual({ b: null, c: null });
    const untouched = { a: 'x' };
    expect(withoutAbsentNulls(schema, untouched)).toBe(untouched);
  });
});

/**
 * Without MCP_SCHEMA_ENFORCE, only what the older validator refused still
 * refuses, word for word; a stricter violation is reported as observed and the
 * call goes ahead.
 */
describe('checkArguments: observe and enforce', () => {
  const required = (property: Schema) => object({ field: property }, { required: ['field'] });
  const closed = (property: Schema) => object({ field: property }, { additionalProperties: false });
  const legacyRefusals: Array<[label: string, schema: Schema, args: Record<string, unknown>, message: string]> = [
    ['missing required field', required({ type: 'string' }), {}, "'field' is required"],
    ['empty required string', required({ type: 'string' }), { field: '' }, "'field' is required"],
    ['required null', required({ type: 'string' }), { field: null }, "'field' is required"],
    ['required number that is no number', required({ type: 'integer' }), { field: 'five' }, "'field' must be a number"],
    ['undeclared field on a closed schema', closed({ type: 'string' }), { other: 1 }, "'other' is not allowed"],
    ['non-string for a string on a closed schema', closed({ type: 'string' }), { field: 5 }, "'field' must be a string"],
    ['enum miss on a closed schema', closed({ type: 'string', enum: ['a', 'b'] }), { field: 'c' }, "'field' must be one of: a, b"],
  ];
  it.each(legacyRefusals)('observe mode still refuses: %s', (_label, schema, args, message) => {
    expect(checkArguments(schema, args)).toEqual({ refusal: message, observed: [] });
  });

  const newChecks: Array<[label: string, schema: Schema, args: Record<string, unknown>, keyword: string, valueType: string]> = [
    ['numeric string for a required integer', required({ type: 'integer' }), { field: '5' }, 'type', 'string'],
    ['string for an optional integer', object({ field: { type: 'integer' } }), { field: '5' }, 'type', 'string'],
    ['non-string on an open schema', object({ field: { type: 'string' } }), { field: 5 }, 'type', 'integer'],
    ['boolean as a string', closed({ type: 'boolean' }), { field: 'false' }, 'type', 'string'],
    ['below the minimum', object({ field: { type: 'integer', minimum: 1 } }), { field: 0 }, 'minimum', 'integer'],
    ['over maxLength', object({ field: { type: 'string', maxLength: 2 } }), { field: 'abc' }, 'maxLength', 'string'],
    ['pattern miss', object({ field: { type: 'string', pattern: '^a' } }), { field: 'b' }, 'pattern', 'string'],
    ['too many items', object({ field: { type: 'array', maxItems: 1 } }), { field: [1, 2] }, 'maxItems', 'array'],
    ['enum miss on an open schema', object({ field: { type: 'string', enum: ['a'] } }), { field: 'b' }, 'enum', 'string'],
    ['nested type', object({ field: object({ inner: { type: 'string' } }) }), { field: { inner: 1 } }, 'type', 'integer'],
  ];
  it.each(newChecks)('observe mode accepts and reports: %s', (_label, schema, args, keyword, valueType) => {
    const check = checkArguments(schema, args);
    expect(check.refusal).toBeNull();
    expect(check.observed).toHaveLength(1);
    expect(check.observed[0]).toMatchObject({ keyword, valueType });
    expect(check.observed[0]!.path).toMatch(/^field/);
  });
  it.each(newChecks)('enforce mode refuses: %s', (_label, schema, args) => {
    const check = checkArguments(schema, args, { enforce: true });
    expect(check).toEqual({ refusal: schemaViolation(schema, args)?.message, observed: [] });
    expect(check.refusal).toMatch(/^'field/);
  });

  it('reports a field pattern without array indexes or caller-chosen keys', () => {
    const tags = object({ tags: { type: 'array', items: { type: 'string' } } });
    expect(checkArguments(tags, { tags: ['a', 5] }).observed).toMatchObject([{ path: 'tags[1]', field: 'tags[]' }]);
    const files = object({ files: object({}, { additionalProperties: { type: 'string' } }) });
    expect(checkArguments(files, { files: { 'secret/path.txt': 1 } }).observed).toMatchObject([{ path: 'files.secret/path.txt', field: 'files.*' }]);
    const nested = object({ items: { type: 'array', items: object({ name: { type: 'string' } }) } });
    expect(checkArguments(nested, { items: [{ name: 'x' }, { name: 2 }] }).observed).toMatchObject([{ path: 'items[1].name', field: 'items[].name' }]);
  });

  it('observe mode reports every violation of a call, in the order enforce mode would refuse them', () => {
    const schema = object({
      a: { type: 'integer' },
      b: { type: 'string', maxLength: 1 },
      c: { type: 'array', items: { type: 'string' } },
      d: object({ e: { type: 'boolean' } }, { required: ['e'] }),
    });
    const args = { a: '1', b: 'xy', c: [1, 'ok', 2], d: {} };
    const check = checkArguments(schema, args);
    expect(check.refusal).toBeNull();
    expect(check.observed.map(({ path, keyword }) => `${path} ${keyword}`)).toEqual(['a type', 'b maxLength', 'c[0] type', 'c[2] type', 'd.e required']);
    expect(check.observed[0]!.message).toBe(schemaViolation(schema, args)?.message);
  });

  it('observe mode reports nothing for valid arguments', () => {
    expect(checkArguments(required({ type: 'integer' }), { field: 5 })).toEqual({ refusal: null, observed: [] });
  });

  it('keeps every legacy refusal in enforce mode as well', () => {
    for (const [, schema, args] of legacyRefusals) expect(checkArguments(schema, args, { enforce: true }).refusal).not.toBeNull();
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
  const HOST = { id: 1 } as unknown as Host;
  const setup = (enforceSchema?: boolean) => {
    forgetObservedSchemaViolations();
    const search = vi.fn(async (_args: Record<string, unknown>) => ({ memories: [] }));
    const log = { warn: vi.fn() };
    const registry = new McpToolsRegistry({ memories: { search }, projects: {}, skills: {} } as unknown as ToolDeps, { enforceSchema, log });
    return { search, log, registry };
  };

  it('with MCP_SCHEMA_ENFORCE refuses a numeric string with an Invalid params error naming the field, before the handler runs', async () => {
    const { search, log, registry } = setup(true);
    const result = await registry.dispatch('memory_search', { query: 'q', limit: '5' }, HOST);
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: "Invalid params: 'limit' must be an integer, not a string" }] });
    expect(search).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('by default accepts the numeric string as before and logs the violation once, without the value', async () => {
    const { search, log, registry } = setup();
    const secret = '5';
    for (let i = 0; i < 3; i++) {
      expect(await registry.dispatch('memory_search', { query: 'q', limit: secret }, HOST)).toMatchObject({ isError: false });
    }
    expect(search).toHaveBeenCalledTimes(3);
    expect(search.mock.calls[0]![0]).toMatchObject({ limit: secret });
    expect(log.warn).toHaveBeenCalledOnce();
    const [fields, message] = log.warn.mock.calls[0]!;
    expect(fields).toEqual({ tool: 'memory_search', field: 'limit', keyword: 'type', valueType: 'string' });
    expect(message).toMatch(/MCP_SCHEMA_ENFORCE/);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(`"${secret}"`);
  });

  it('logs a different field of the same tool separately, and the same field and keyword once', async () => {
    const { log, registry } = setup();
    await registry.dispatch('memory_search', { query: 'q', limit: '5' }, HOST);
    await registry.dispatch('memory_search', { query: 'q', limit: 1.5 }, HOST);
    await registry.dispatch('memory_search', { query: 'q', tags: 'a,b' }, HOST);
    expect(log.warn.mock.calls.map(([fields]) => fields)).toEqual([
      { tool: 'memory_search', field: 'limit', keyword: 'type', valueType: 'string' },
      { tool: 'memory_search', field: 'tags', keyword: 'type', valueType: 'string' },
    ]);
  });

  it.each([false, true])('passes null through to clear a card due date and block reason (enforce %s)', async (enforceSchema) => {
    forgetObservedSchemaViolations();
    const legacyTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({ card: {} }));
    const log = { warn: vi.fn() };
    // The 1.0 card tools run over the board's adapters (card #3).
    const board = { legacyTool };
    const registry = new McpToolsRegistry({ board, projects: {}, skills: {} } as unknown as ToolDeps, { enforceSchema, log });
    const args = { slug: 'p', card: 7, due_at: null, blocked_reason: null };
    expect(await registry.dispatch('project_card_update', args, HOST)).toMatchObject({ isError: false });
    expect(legacyTool.mock.calls[0]![0]).toBe('project_card_update');
    expect(legacyTool.mock.calls[0]![1]).toMatchObject({ due_at: null, blocked_reason: null });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('logs every bad field of one call', async () => {
    const { search, log, registry } = setup();
    expect(await registry.dispatch('memory_search', { query: 'q', limit: '5', tags: 'a,b' }, HOST)).toMatchObject({ isError: false });
    expect(search).toHaveBeenCalledOnce();
    // In schema order: memory_search declares tags before limit.
    expect(log.warn.mock.calls.map(([fields]) => fields)).toEqual([
      { tool: 'memory_search', field: 'tags', keyword: 'type', valueType: 'string' },
      { tool: 'memory_search', field: 'limit', keyword: 'type', valueType: 'string' },
    ]);
  });

  it('logs an array item once whatever its index', async () => {
    const { log, registry } = setup();
    await registry.dispatch('memory_search', { query: 'q', tags: ['a', 5] }, HOST);
    await registry.dispatch('memory_search', { query: 'q', tags: ['a', 'b', 6] }, HOST);
    expect(log.warn.mock.calls.map(([fields]) => fields)).toEqual([
      { tool: 'memory_search', field: 'tags[]', keyword: 'type', valueType: 'integer' },
    ]);
  });

  it.each([false, true])('refuses what the older validator refused, enforce=%s', async (enforceSchema) => {
    const { search, registry } = setup(enforceSchema);
    expect(await registry.dispatch('memory_search', { limit: 5 }, HOST)).toEqual({ isError: true, content: [{ type: 'text', text: "Invalid params: 'query' is required" }] });
    expect(search).not.toHaveBeenCalled();
  });

  it.each([false, true])('drops an optional null before the handler runs, enforce=%s', async (enforceSchema) => {
    const { search, log, registry } = setup(enforceSchema);
    expect(await registry.dispatch('memory_search', { query: 'q', limit: null }, HOST)).toMatchObject({ isError: false });
    expect(search).toHaveBeenCalledOnce();
    expect(search.mock.calls[0]![0]).toEqual({ query: 'q' });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('still runs the handler for valid arguments', async () => {
    const { search, log, registry } = setup(true);
    const result = await registry.dispatch('memory_search', { query: 'q', limit: 5 }, HOST);
    expect(result).toMatchObject({ isError: false });
    expect(search).toHaveBeenCalledOnce();
    expect(log.warn).not.toHaveBeenCalled();
  });
});
