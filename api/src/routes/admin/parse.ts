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
