/**
 * JSON output formats on the emulated sources: Chat Completions
 * `response_format`, Responses `text.format`, Messages `output_config.format`.
 *
 * The CLIs have no constrained decoding, so the format is an instruction to
 * the model, the answer is checked here, and one that does not fit gets one
 * corrected retry, then `502 structured_output_invalid`: a client that parses
 * the answer must never receive prose. An answer with tool calls, or one the
 * provider cut short, is handed on as it is.
 *
 * The check covers the schema subset the providers accept for structured
 * outputs, without regular expressions (`pattern`, `format`): a client's
 * expression is not run in this process.
 */
import { ApiError } from '../../http/errors.js';

type Obj = Record<string, unknown>;

export interface JsonFormat {
  /** Null: any JSON object (`json_object`). */
  schema: Obj | null;
}

const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseFormat(format: unknown, param: string, schemaOf: (format: Obj) => unknown): JsonFormat | null {
  if (format === undefined || format === null) return null;
  const refuse = (message: string) =>
    new ApiError(`${param}: ${message}`, { status: 400, code: 'invalid_request', type: 'invalid_request_error', param });
  if (!isObj(format)) throw refuse('Input should be an object.');
  if (format.type === 'text') return null;
  if (format.type === 'json_object') return { schema: null };
  if (format.type !== 'json_schema') throw refuse('type should be text, json_object or json_schema.');
  const schema = schemaOf(format);
  if (!isObj(schema)) throw refuse('json_schema needs a schema object.');
  return { schema };
}

export const chatFormat = (payload: Obj): JsonFormat | null =>
  parseFormat(payload.response_format, 'response_format', (format) => (isObj(format.json_schema) ? format.json_schema.schema : undefined));

export const responsesFormat = (payload: Obj): JsonFormat | null =>
  parseFormat(isObj(payload.text) ? payload.text.format : undefined, 'text.format', (format) => format.schema);

export const messagesFormat = (payload: Obj): JsonFormat | null =>
  parseFormat(isObj(payload.output_config) ? payload.output_config.format : undefined, 'output_config.format', (format) => format.schema);

function instructions(format: JsonFormat): string {
  return [
    'Your final answer must be a single JSON value and nothing else: no introduction, no explanation, no code fence.',
    format.schema ? `It must be valid against this JSON Schema:\n${JSON.stringify(format.schema)}` : 'It must be a JSON object.',
  ].join('\n');
}

const typeOf = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Resolve a local `#/…` reference; undefined for anything else. */
function resolveRef(root: Obj, ref: string): unknown {
  if (!ref.startsWith('#')) return undefined;
  let at: unknown = root;
  for (const part of ref.slice(1).split('/').filter(Boolean)) {
    at = isObj(at) ? at[decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~')] : undefined;
  }
  return at;
}

const MAX_DEPTH = 200;

/** Where `value` breaks `schema`, or null. Keywords it does not know are not checked. */
function violation(schema: unknown, value: unknown, root: Obj, path = '$', depth = 0): string | null {
  if (schema === false) return `${path} is not allowed`;
  if (!isObj(schema) || depth > MAX_DEPTH) return null;
  const next = (sub: unknown, item: unknown, at = path) => violation(sub, item, root, at, depth + 1);
  if (typeof schema.$ref === 'string') {
    const problem = next(resolveRef(root, schema.$ref), value);
    if (problem) return problem;
  }
  const actual = typeOf(value);
  if (schema.type !== undefined) {
    const types = [schema.type].flat();
    if (!types.includes(actual) && !(actual === 'integer' && types.includes('number'))) return `${path} should be ${types.join(' or ')}, not ${actual}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => same(entry, value))) return `${path} is not one of the allowed values`;
  if ('const' in schema && !same(schema.const, value)) return `${path} is not the required value`;
  for (const sub of Array.isArray(schema.allOf) ? schema.allOf : []) {
    const problem = next(sub, value);
    if (problem) return problem;
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const options = schema[key];
    if (Array.isArray(options) && options.length > 0 && options.every((sub) => next(sub, value) !== null)) return `${path} fits none of the ${key} schemas`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} items`;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path} allows at most ${schema.maxItems} items`;
    for (const [i, item] of value.entries()) {
      const problem = next(schema.items, item, `${path}[${i}]`);
      if (problem) return problem;
    }
  } else if (isObj(value)) {
    const missing = (Array.isArray(schema.required) ? schema.required : []).find((name) => typeof name === 'string' && !Object.hasOwn(value, name));
    if (missing !== undefined) return `${path}.${String(missing)} is missing`;
    const properties = isObj(schema.properties) ? schema.properties : {};
    for (const [name, item] of Object.entries(value)) {
      const known = Object.hasOwn(properties, name);
      if (!known && schema.additionalProperties === false) return `${path}.${name} is not in the schema`;
      const problem = next(known ? properties[name] : schema.additionalProperties, item, `${path}.${name}`);
      if (problem) return problem;
    }
  } else if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${path} is below ${schema.minimum}`;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${path} is above ${schema.maximum}`;
  }
  return null;
}

/** The JSON of an answer (a surrounding code fence removed), or why it does not fit. */
export function checkJsonAnswer(format: JsonFormat, answer: string): { ok: true; json: string } | { ok: false; problem: string } {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/i.exec(answer);
  const json = (fenced ? fenced[1]! : answer).trim();
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { ok: false, problem: 'the answer was not valid JSON' };
  }
  const problem = format.schema ? violation(format.schema, value, format.schema) : isObj(value) ? null : 'the answer was not a JSON object';
  return problem ? { ok: false, problem } : { ok: true, json };
}

/** How a wire's answer exposes its final text; null when there is nothing to check. */
export interface StructuredAnswer<R> {
  textOf(result: R): string | null;
  withText(result: R, json: string): R;
  /** The second answer carrying what both attempts used. */
  merge(first: R, second: R): R;
}

/**
 * Run a turn under a JSON format. `attempt` receives the instruction to add to
 * the system prompt, or null without a format.
 */
export async function runStructured<R>(
  format: JsonFormat | null,
  attempt: (instruction: string | null) => Promise<R>,
  answer: StructuredAnswer<R>,
  onRetry?: (problem: string) => void,
): Promise<R> {
  if (!format) return attempt(null);
  const rules = instructions(format);
  const settle = (result: R): { result: R } | { problem: string } => {
    const text = answer.textOf(result);
    if (text === null) return { result };
    const checked = checkJsonAnswer(format, text);
    return checked.ok ? { result: answer.withText(result, checked.json) } : { problem: checked.problem };
  };
  const first = await attempt(rules);
  const settled = settle(first);
  if ('result' in settled) return settled.result;
  onRetry?.(settled.problem);
  const second = answer.merge(first, await attempt(`${rules}\n\nYour previous answer was rejected: ${settled.problem}. Answer again with the JSON value only.`));
  const again = settle(second);
  if ('result' in again) return again.result;
  throw new ApiError(`The backend did not produce the requested JSON: ${again.problem}.`, {
    status: 502, code: 'structured_output_invalid', type: 'api_error',
  });
}
