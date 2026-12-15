/**
 * Argument validation against a tool's advertised `inputSchema`. The registry
 * runs it before every handler; see `McpToolsRegistry.dispatch`.
 *
 * The advertised schema is the contract: agents build their arguments from it,
 * so every keyword it uses either is enforced here or is listed as an
 * annotation below. `test/unit/services/mcp-schema-validation.test.ts` walks
 * every registered tool and fails on a keyword that is neither.
 */

type Schema = Record<string, unknown>;

/** Keywords this validator enforces. */
export const ENFORCED_KEYWORDS = [
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
] as const;

/**
 * Keywords that describe a value without constraining it. `format` is an
 * annotation in JSON Schema unless a validator opts in, and the services check
 * the ids they are handed themselves (the zod-derived `feedback_update` schema
 * pairs every `format: uuid` with a `pattern`, which is enforced).
 */
export const ANNOTATION_KEYWORDS = ['description', 'default', 'format', 'title', '$schema'] as const;

/** The JSON Schema type names a tool schema may use. */
const TYPE_NAMES = ['string', 'integer', 'number', 'boolean', 'array', 'object', 'null'] as const;

/**
 * One way the arguments miss the schema. `path` names the field (`daemon.mode`,
 * `tags[2]`), `keyword` the schema keyword it violates, and `valueType` the
 * JSON type of what the caller sent (`missing` when nothing was sent). Only
 * `message` is meant for the caller. `field` is the path as the schema spells
 * it, without array indexes or undeclared keys (`tags[]`, `files.*`): with
 * `keyword` and `valueType` it is what the log may record, because none of it
 * comes from the caller's values.
 */
export interface SchemaViolation {
  path: string;
  field: string;
  keyword: string;
  valueType: string;
  message: string;
}

/** What `checkArguments` decided: the message to refuse with, and the violations it only observed. */
export interface ArgumentCheck {
  refusal: string | null;
  observed: SchemaViolation[];
}

/**
 * The check the registry runs before every handler.
 *
 * With `enforce`, every keyword the schema advertises refuses (`schemaViolation`).
 * Without it, which is the default, only what the validator refused before the
 * full check existed still refuses (`legacyViolation`), with its old message;
 * every stricter violation is returned in `observed`, for the caller to log,
 * and the call goes ahead.
 */
export function checkArguments(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  options: { emptyStringField?: string; enforce?: boolean } = {},
): ArgumentCheck {
  if (options.enforce) return { refusal: schemaViolation(schema, args, options.emptyStringField)?.message ?? null, observed: [] };
  const legacy = legacyViolation(schema, args, options.emptyStringField);
  if (legacy) return { refusal: legacy, observed: [] };
  return { refusal: null, observed: schemaViolations(schema, args, options.emptyStringField) };
}

/**
 * Drop the top-level fields an agent sent as `null` that count as absent (see
 * `nullCountsAsAbsent`), so the handler sees them as unset rather than as a
 * value its schema never offered.
 */
export function withoutAbsentNulls(schema: Record<string, unknown>, args: Record<string, unknown>): Record<string, unknown> {
  const required = requiredKeys(schema);
  const properties = declaredProperties(schema);
  const additional = schema['additionalProperties'];
  let out: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(args)) {
    if (value !== null || required.includes(key)) continue;
    const property = Object.prototype.hasOwnProperty.call(properties, key) ? properties[key] : isPlainObject(additional) ? additional : undefined;
    if (!property || !nullCountsAsAbsent(property)) continue;
    out ??= { ...args };
    delete out[key];
  }
  return out ?? args;
}

/**
 * Validate `args` against a tool's `inputSchema`, every keyword enforced.
 * Returns a message naming the first offending field, or null when `args`
 * satisfies the schema.
 */
export function validateAgainstSchema(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  emptyStringField?: string,
): string | null {
  return schemaViolation(schema, args, emptyStringField)?.message ?? null;
}

/**
 * The first violation of any keyword the schema advertises, or null.
 *
 * Checked in this order: missing required fields, undeclared fields (refused
 * by `additionalProperties: false`, typed by an `additionalProperties` schema),
 * then every declared field the caller sent, recursing into nested objects and
 * array items. Field paths read `daemon.mode` and `tags[2]`.
 *
 * Three leniencies are deliberate and older than this validator:
 * - A required string may not be empty unless it declares `minLength: 0` or is
 *   `emptyStringField` (the body of a base64 `project_file_upsert`, where an
 *   empty file is legitimate).
 * - An `enum` whose members are all lowercase matches case-insensitively and
 *   ignores surrounding whitespace, because the services fold before comparing.
 * - An explicit `null` counts as missing for a required field. For an optional
 *   field it counts as absent unless the field's type includes `null`, because
 *   agents routinely send `null` for a parameter they mean to leave out.
 */
export function schemaViolation(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  emptyStringField?: string,
): SchemaViolation | null {
  for (const violation of objectViolations('', '', schema, args, emptyStringField)) return violation;
  return null;
}

/**
 * Every violation, in the order `schemaViolation` meets them: the first is the
 * one enforcement refuses with. One per offending value, so a field that is
 * both too long and off-pattern counts once; the items of an array and the
 * fields of an object each count on their own.
 */
export function schemaViolations(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  emptyStringField?: string,
): SchemaViolation[] {
  return [...objectViolations('', '', schema, args, emptyStringField)];
}

/**
 * What the validator refused before every keyword was enforced, with the
 * messages it used: a missing required field, a required number that is not
 * numeric (a numeric string passed), and on a closed schema an undeclared
 * field, a non-string for a declared string, and a value outside a declared
 * enum. Nested objects, arrays, bounds and patterns were not checked. The one
 * change since: an optional `null` counts as absent here too.
 */
export function legacyViolation(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  emptyStringField?: string,
): string | null {
  const required = requiredKeys(schema);
  const properties = declaredProperties(schema);
  for (const key of required) {
    const value = args[key];
    const mayBeEmpty = value === '' && (properties[key]?.['minLength'] === 0 || key === emptyStringField);
    if (value === undefined || value === null || (value === '' && !mayBeEmpty)) {
      return quote(key) + ' is required';
    }
    const propType = properties[key]?.['type'];
    if ((propType === 'integer' || propType === 'number') && !isFiniteNumeric(value)) {
      return quote(key) + ' must be a number';
    }
  }
  if (schema['additionalProperties'] === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) return quote(key) + ' is not allowed';
    }
    for (const [key, property] of Object.entries(properties)) {
      const value = args[key];
      if (value === undefined || !isPlainObject(property)) continue;
      if (value === null && !required.includes(key) && nullCountsAsAbsent(property)) continue;
      if (property['type'] === 'string' && typeof value !== 'string') return quote(key) + ' must be a string';
      const enumError = enumViolation(key, property, value);
      if (enumError) return enumError.message;
    }
  }
  return null;
}

function* objectViolations(path: string, field: string, schema: Schema, value: Record<string, unknown>, emptyStringField?: string): Generator<SchemaViolation> {
  const required = requiredKeys(schema);
  const properties = declaredProperties(schema);
  // Missing-required is checked BEFORE undeclared-argument, and the order is
  // load-bearing. `normalizeArgs` turns a bare scalar it cannot place into
  // `{value: scalar}`, so on a closed schema the other order answers
  // `'value' is not allowed` — true, and useless. `'slug' is required` tells the
  // caller what to do.
  for (const key of required) {
    const sent = value[key];
    // An explicit `minLength: 0` marks a required string that may be empty
    // (for example, new_text can delete the selected memory text).
    const mayBeEmpty = sent === '' && (properties[key]?.['minLength'] === 0 || key === emptyStringField);
    if (sent === undefined || sent === null || (sent === '' && !mayBeEmpty)) {
      const at = join(path, key);
      yield { path: at, field: join(field, key), keyword: 'required', valueType: jsonType(sent), message: quote(at) + ' is required' };
    }
  }
  const additional = schema['additionalProperties'];
  if (additional === false || isPlainObject(additional)) {
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
      const at = join(path, key);
      // `false` closes the object; a schema types every undeclared key, as
      // `skill_store.files` does for its path-to-body map.
      if (additional === false) {
        yield { path: at, field: join(field, '*'), keyword: 'additionalProperties', valueType: jsonType(value[key]), message: quote(at) + ' is not allowed' };
        continue;
      }
      const sent = value[key];
      if (sent === undefined || (sent === null && nullCountsAsAbsent(additional))) continue;
      yield* valueViolations(at, join(field, '*'), additional, sent);
    }
  }
  for (const [key, property] of Object.entries(properties)) {
    const sent = value[key];
    if (sent === undefined || !isPlainObject(property)) continue;
    if (sent === null && !required.includes(key) && nullCountsAsAbsent(property)) continue;
    yield* valueViolations(join(path, key), join(field, key), property, sent);
  }
}

function* valueViolations(path: string, field: string, schema: Schema, value: unknown): Generator<SchemaViolation> {
  const own = ownViolation(path, field, schema, value);
  if (own) {
    yield own;
    return;
  }
  const items = schema['items'];
  if (Array.isArray(value) && isPlainObject(items)) {
    for (const [index, item] of value.entries()) yield* valueViolations(`${path}[${index}]`, `${field}[]`, items, item);
  }
  if (isPlainObject(value)) yield* objectViolations(path, field, schema, value);
}

/** The first keyword the value itself breaks, not counting its items or fields. */
function ownViolation(path: string, field: string, schema: Schema, value: unknown): SchemaViolation | null {
  const fail = (keyword: string, message: string): SchemaViolation => ({ path, field, keyword, valueType: jsonType(value), message });
  const types = declaredTypes(schema['type']);
  if (types && !types.some((type) => matchesType(type, value))) {
    return fail('type', `${quote(path)} must be ${types.map(typeLabel).join(' or ')}, not ${describe(value)}`);
  }
  const enumError = enumViolation(path, schema, value);
  if (enumError) return { ...enumError, field };

  if (typeof value === 'number') {
    const minimum = numberKeyword(schema, 'minimum');
    if (minimum !== null && value < minimum) return fail('minimum', `${quote(path)} must be at least ${minimum}`);
    const maximum = numberKeyword(schema, 'maximum');
    if (maximum !== null && value > maximum) return fail('maximum', `${quote(path)} must be at most ${maximum}`);
    const above = numberKeyword(schema, 'exclusiveMinimum');
    if (above !== null && value <= above) return fail('exclusiveMinimum', `${quote(path)} must be greater than ${above}`);
    const below = numberKeyword(schema, 'exclusiveMaximum');
    if (below !== null && value >= below) return fail('exclusiveMaximum', `${quote(path)} must be less than ${below}`);
  }

  if (typeof value === 'string') {
    const minLength = numberKeyword(schema, 'minLength');
    const maxLength = numberKeyword(schema, 'maxLength');
    // JSON Schema counts characters (code points), not UTF-16 units. Counting
    // walks the whole string, so it runs only when a bound needs it: a code
    // point count lies between half the UTF-16 length and the full length.
    const units = value.length;
    const needsCount =
      (minLength !== null && units < minLength * 2) || (maxLength !== null && units > maxLength);
    const length = needsCount ? codePointLength(value) : units;
    if (minLength !== null && length < minLength) {
      return fail('minLength', `${quote(path)} must be at least ${minLength} character${minLength === 1 ? '' : 's'} long`);
    }
    if (maxLength !== null && length > maxLength) {
      return fail('maxLength', `${quote(path)} must be at most ${maxLength} character${maxLength === 1 ? '' : 's'} long`);
    }
    const pattern = schema['pattern'];
    if (typeof pattern === 'string' && !new RegExp(pattern, 'u').test(value)) {
      return fail('pattern', `${quote(path)} must match the pattern ${pattern}`);
    }
  }

  if (Array.isArray(value)) {
    const minItems = numberKeyword(schema, 'minItems');
    if (minItems !== null && value.length < minItems) {
      return fail('minItems', `${quote(path)} must have at least ${minItems} item${minItems === 1 ? '' : 's'}`);
    }
    const maxItems = numberKeyword(schema, 'maxItems');
    if (maxItems !== null && value.length > maxItems) {
      return fail('maxItems', `${quote(path)} must have at most ${maxItems} item${maxItems === 1 ? '' : 's'}`);
    }
  }
  return null;
}

/**
 * Enforce a declared `enum`, which the validator previously ignored entirely:
 * `project_feedback_create.type`, the board `role` arguments and
 * `project_card_release.resolution` all declared one and none was ever checked,
 * so a bad value travelled to the service and came back as a vaguer error.
 *
 * Case-folded when every member is lowercase, because the services normalize
 * before they compare — `normalizeFeedbackPayload` lower-cases `type`, and
 * `normalizeProjectBoardRole` does the same for roles. A strict check here
 * would start rejecting `"Bug"` and `"Plan"`, which work today.
 */
function enumViolation(path: string, property: { enum?: unknown }, value: unknown): Omit<SchemaViolation, 'field'> | null {
  const allowed = property.enum;
  if (!Array.isArray(allowed) || allowed.length === 0) return null;
  // A nullable enum (`type: ['string', 'null']`) lists its strings only; null is its clearing value.
  if (value === null && (declaredTypes((property as Schema)['type']) ?? []).includes('null')) return null;
  const members = allowed.map((entry) => String(entry));
  const foldable = members.every((member) => member === member.toLowerCase());
  const candidate = typeof value === 'string' && foldable ? value.trim().toLowerCase() : value;
  if (members.some((member) => member === candidate)) return null;
  return { path, keyword: 'enum', valueType: jsonType(value), message: quote(path) + ' must be one of: ' + members.join(', ') };
}

/**
 * Whether an optional field sent as `null` counts as absent: unless its type
 * includes `null`, where `null` is a value the tool reads.
 */
function nullCountsAsAbsent(property: Schema): boolean {
  return !(declaredTypes(property['type']) ?? []).includes('null');
}

function requiredKeys(schema: Schema): string[] {
  return Array.isArray(schema['required']) ? (schema['required'] as unknown[]).filter((key): key is string => typeof key === 'string') : [];
}

function declaredProperties(schema: Schema): Record<string, Schema> {
  return isPlainObject(schema['properties']) ? (schema['properties'] as Record<string, Schema>) : {};
}

/** The JSON type of a value, for a log line that must not carry the value. */
function jsonType(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/** A finite number, or a string that reads as one: what a required number used to accept. */
function isFiniteNumeric(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string' && value.trim() !== '') return Number.isFinite(Number(value));
  return false;
}

function declaredTypes(type: unknown): string[] | null {
  if (typeof type === 'string') return [type];
  if (Array.isArray(type) && type.length > 0 && type.every((entry) => typeof entry === 'string')) return type as string[];
  return null;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    case 'null':
      return value === null;
    default:
      // An unknown type name constrains nothing rather than refusing every call;
      // the schema inventory test keeps registered tools to TYPE_NAMES.
      return true;
  }
}

export function isKnownTypeName(type: string): boolean {
  return (TYPE_NAMES as readonly string[]).includes(type);
}

function typeLabel(type: string): string {
  switch (type) {
    case 'integer':
    case 'array':
    case 'object':
      return 'an ' + type;
    case 'null':
      return 'null';
    default:
      return 'a ' + type;
  }
}

/**
 * What the caller sent, for the message. Numbers and booleans are shown as
 * written; a string is only named, because its text may be a credential.
 */
function describe(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return 'a string';
  if (Array.isArray(value)) return 'an array';
  return 'an ' + typeof value;
}

function numberKeyword(schema: Schema, keyword: string): number | null {
  const value = schema[keyword];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function join(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

function quote(path: string): string {
  return "'" + path + "'";
}

/** Code points in `value`, without materialising them. */
function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    // A high surrogate followed by a low one is one code point.
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}
