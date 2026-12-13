/**
 * Request parsing shared by the admin route modules.
 *
 * Route bodies are checked with zod schemas through `parseZod`, which reports
 * the first issue as a `ValidationError` carrying the field name as `param`.
 */
import { z } from 'zod';
import { ValidationError } from '../../http/errors.js';
import { ENGINES } from '../../util/engine.js';

export function parseZod<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const param = first && first.path[0] !== undefined ? String(first.path[0]) : undefined;
    throw new ValidationError(first?.message ?? 'Invalid request', { param });
  }
  return parsed.data;
}

/** The body as a plain object; anything else (string, array, number) reads as `{}`. */
export function plainBody(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** `"codex", "claude", "grok" or "kimi"`, derived from the engine constant. */
export function quotedEngineChoices(): string {
  const quoted = ENGINES.map((engine) => `"${engine}"`);
  return `${quoted.slice(0, -1).join(', ')} or ${quoted[quoted.length - 1]}`;
}

/** The message every engine-valued field answers with. */
export function engineMessage(field = 'engine'): string {
  return `${field} must be ${quotedEngineChoices()}`;
}

/** `codex, claude, grok, or kimi`, for the routes that word the list without quotes. */
export function plainEngineChoices(): string {
  return `${ENGINES.slice(0, -1).join(', ')}, or ${ENGINES[ENGINES.length - 1]}`;
}

/** A boolean as the console and older scripts send it: true/false, 1/0 or the usual words. */
export function lenientBoolean(value: unknown): boolean | null {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  }
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

/**
 * A body field read by `read`. `read` returns `null` for a value it refuses,
 * which is reported as `message` on that field. Absent fields reach `read` as
 * `undefined`, so a required field needs no separate check.
 */
export function checked<T>(message: string, read: (value: unknown) => T | null) {
  return z.unknown().transform((value, ctx): T => {
    const result = read(value);
    if (result === null) {
      ctx.issues.push({ code: 'custom', message, input: value });
      return z.NEVER;
    }
    return result;
  });
}

/** A lenient boolean field that must be present. */
export function flagField(message: string) {
  return checked(message, lenientBoolean);
}

/**
 * An object schema for a request body whose fields are all checked by their own
 * schemas. An absent key reaches its schema as `undefined` (zod would otherwise
 * refuse it before the schema runs), so a field decides for itself what absent means.
 */
export function bodyOf<T extends z.ZodRawShape>(shape: T) {
  const keys = Object.keys(shape);
  return z.preprocess(
    (body) => ({ ...Object.fromEntries(keys.map((key) => [key, undefined])), ...plainBody(body) }),
    z.object(shape),
  );
}
