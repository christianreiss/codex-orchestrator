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
 * Validate `args` against a tool's `inputSchema`. Returns a message naming the
 * first offending field, or null when `args` satisfies the schema.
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
 *   field it is a value like any other, so it is refused unless the field's
 *   type includes `null`.
 */
export function validateAgainstSchema(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  emptyStringField?: string,
): string | null {
  return objectViolation('', schema, args, emptyStringField);
}

function objectViolation(path: string, schema: Schema, value: Record<string, unknown>, emptyStringField?: string): string | null {
  const required = Array.isArray(schema['required']) ? (schema['required'] as unknown[]) : [];
  const properties = isPlainObject(schema['properties']) ? (schema['properties'] as Record<string, Schema>) : {};
  // Missing-required is checked BEFORE undeclared-argument, and the order is
  // load-bearing. `normalizeArgs` turns a bare scalar it cannot place into
  // `{value: scalar}`, so on a closed schema the other order answers
  // `'value' is not allowed` — true, and useless. `'slug' is required` tells the
  // caller what to do.
  for (const key of required) {
    if (typeof key !== 'string') continue;
    const field = value[key];
    // An explicit `minLength: 0` marks a required string that may be empty
    // (for example, new_text can delete the selected memory text).
    const mayBeEmpty = field === '' && (properties[key]?.['minLength'] === 0 || key === emptyStringField);
    if (field === undefined || field === null || (field === '' && !mayBeEmpty)) {
      return quote(join(path, key)) + ' is required';
    }
  }
  const additional = schema['additionalProperties'];
  if (additional === false || isPlainObject(additional)) {
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
      // `false` closes the object; a schema types every undeclared key, as
      // `skill_store.files` does for its path-to-body map.
      if (additional === false) return quote(join(path, key)) + ' is not allowed';
      if (value[key] === undefined) continue;
      const error = valueViolation(join(path, key), additional, value[key]);
      if (error) return error;
    }
  }
  for (const [key, property] of Object.entries(properties)) {
    const field = value[key];
    if (field === undefined || !isPlainObject(property)) continue;
    const error = valueViolation(join(path, key), property, field);
    if (error) return error;
  }
  return null;
}

function valueViolation(path: string, schema: Schema, value: unknown): string | null {
  const types = declaredTypes(schema['type']);
  if (types && !types.some((type) => matchesType(type, value))) {
    return `${quote(path)} must be ${types.map(typeLabel).join(' or ')}, not ${describe(value)}`;
  }
  const enumError = enumViolation(path, schema, value);
  if (enumError) return enumError;

  if (typeof value === 'number') {
    const minimum = numberKeyword(schema, 'minimum');
    if (minimum !== null && value < minimum) return `${quote(path)} must be at least ${minimum}`;
    const maximum = numberKeyword(schema, 'maximum');
    if (maximum !== null && value > maximum) return `${quote(path)} must be at most ${maximum}`;
    const above = numberKeyword(schema, 'exclusiveMinimum');
    if (above !== null && value <= above) return `${quote(path)} must be greater than ${above}`;
    const below = numberKeyword(schema, 'exclusiveMaximum');
    if (below !== null && value >= below) return `${quote(path)} must be less than ${below}`;
  }

  if (typeof value === 'string') {
    // JSON Schema counts characters (code points), not UTF-16 units.
    const length = [...value].length;
    const minLength = numberKeyword(schema, 'minLength');
    if (minLength !== null && length < minLength) {
      return `${quote(path)} must be at least ${minLength} character${minLength === 1 ? '' : 's'} long`;
    }
    const maxLength = numberKeyword(schema, 'maxLength');
    if (maxLength !== null && length > maxLength) {
      return `${quote(path)} must be at most ${maxLength} character${maxLength === 1 ? '' : 's'} long`;
    }
    const pattern = schema['pattern'];
    if (typeof pattern === 'string' && !new RegExp(pattern, 'u').test(value)) {
      return `${quote(path)} must match the pattern ${pattern}`;
    }
  }

  if (Array.isArray(value)) {
    const minItems = numberKeyword(schema, 'minItems');
    if (minItems !== null && value.length < minItems) {
      return `${quote(path)} must have at least ${minItems} item${minItems === 1 ? '' : 's'}`;
    }
    const maxItems = numberKeyword(schema, 'maxItems');
    if (maxItems !== null && value.length > maxItems) {
      return `${quote(path)} must have at most ${maxItems} item${maxItems === 1 ? '' : 's'}`;
    }
    const items = schema['items'];
    if (isPlainObject(items)) {
      for (const [index, item] of value.entries()) {
        const error = valueViolation(`${path}[${index}]`, items, item);
        if (error) return error;
      }
    }
  }

  if (isPlainObject(value)) return objectViolation(path, schema, value);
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
function enumViolation(key: string, property: { enum?: unknown }, value: unknown): string | null {
  const allowed = property.enum;
  if (!Array.isArray(allowed) || allowed.length === 0) return null;
  const members = allowed.map((entry) => String(entry));
  const foldable = members.every((member) => member === member.toLowerCase());
  const candidate = typeof value === 'string' && foldable ? value.trim().toLowerCase() : value;
  if (members.some((member) => member === candidate)) return null;
  return "'" + key + "' must be one of: " + members.join(', ');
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
