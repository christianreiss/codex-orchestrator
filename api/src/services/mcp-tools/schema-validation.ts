/**
 * Argument validation against a tool's advertised `inputSchema`. The registry
 * runs it before every handler; see `McpToolsRegistry.dispatch`.
 */

/**
 * Minimal validation of `args` against a tool's declared JSON-schema-like
 * `inputSchema`: checks that every `required` property is present (and, for
 * `integer`/`number` properties, coercible to a finite number). Closed schemas
 * also reject undeclared fields and enforce their declared string types. This
 * is not a full JSON-schema implementation — just enough to turn
 * missing/malformed fields into a clear error instead of silently coercing
 * them in a handler. Returns a human-readable message, or null when `args`
 * satisfies the schema.
 */
export function validateAgainstSchema(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  emptyStringField?: string,
): string | null {
  const required = Array.isArray(schema['required']) ? (schema['required'] as unknown[]) : [];
  const properties =
    schema['properties'] && typeof schema['properties'] === 'object'
      ? (schema['properties'] as Record<string, { type?: unknown; enum?: unknown; minLength?: unknown }>)
      : {};
  // Missing-required is checked BEFORE undeclared-argument, and the order is
  // load-bearing. `normalizeArgs` turns a bare scalar it cannot place into
  // `{value: scalar}`, so on a closed schema the other order answers
  // `'value' is not allowed` — true, and useless. `'slug' is required` tells the
  // caller what to do.
  for (const key of required) {
    if (typeof key !== 'string') continue;
    const value = args[key];
    // An explicit `minLength: 0` marks a required string that may be empty
    // (for example, new_text can delete the selected memory text).
    const mayBeEmpty = value === '' && (properties[key]?.minLength === 0 || key === emptyStringField);
    if (value === undefined || value === null || (value === '' && !mayBeEmpty)) {
      return "'" + key + "' is required";
    }
    const propType = properties[key]?.type;
    if ((propType === 'integer' || propType === 'number') && !isFiniteNumeric(value)) {
      return "'" + key + "' must be a number";
    }
  }
  if (schema['additionalProperties'] === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        return "'" + key + "' is not allowed";
      }
    }
    for (const [key, property] of Object.entries(properties)) {
      const value = args[key];
      if (value === undefined) continue;
      if (property.type === 'string' && typeof value !== 'string') {
        return "'" + key + "' must be a string";
      }
      const enumError = enumViolation(key, property, value);
      if (enumError) return enumError;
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
function enumViolation(key: string, property: { enum?: unknown }, value: unknown): string | null {
  const allowed = property.enum;
  if (!Array.isArray(allowed) || allowed.length === 0) return null;
  const members = allowed.map((entry) => String(entry));
  const foldable = members.every((member) => member === member.toLowerCase());
  const candidate = typeof value === 'string' && foldable ? value.trim().toLowerCase() : value;
  if (members.some((member) => member === candidate)) return null;
  return "'" + key + "' must be one of: " + members.join(', ');
}

function isFiniteNumeric(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string' && value.trim() !== '') return Number.isFinite(Number(value));
  return false;
}
