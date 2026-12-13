import type { Host } from '../../db/schema.js';
import { ValidationError } from '../../http/errors.js';
import type { Engine } from '../../util/engine.js';
import type { ToolDefinition } from '../mcp-tools.js';

/** What every domain module hands the registry: the definitions and their handlers. */
export type ToolHandler = (args: Record<string, unknown>, host: Host, engine?: Engine | null) => Promise<unknown>;

export interface RegistrationInput {
  definition: ToolDefinition;
  handler: ToolHandler;
}

/**
 * Optional `limit` / `offset` of a listing tool. Returns null when neither is
 * given, so the caller keeps its unpaged answer byte for byte.
 */
export function readPageArgs(args: Record<string, unknown>): { limit: number | null; offset: number } | null {
  const rawLimit = args['limit'];
  const rawOffset = args['offset'];
  if (rawLimit === undefined && rawOffset === undefined) return null;
  if (rawLimit !== undefined && rawLimit !== null && (!Number.isSafeInteger(rawLimit) || (rawLimit as number) < 1)) {
    throw new ValidationError("'limit' must be a positive integer", { param: 'limit' });
  }
  if (rawOffset !== undefined && rawOffset !== null && (!Number.isSafeInteger(rawOffset) || (rawOffset as number) < 0)) {
    throw new ValidationError("'offset' must be a non-negative integer", { param: 'offset' });
  }
  const limit = typeof rawLimit === 'number' ? rawLimit : null;
  const offset = typeof rawOffset === 'number' ? rawOffset : 0;
  return { limit, offset };
}

export function pageOf<T>(items: T[], page: { limit: number | null; offset: number }): { items: T[]; total: number; next_offset: number | null } {
  const end = page.limit === null ? items.length : page.offset + page.limit;
  return { items: items.slice(page.offset, end), total: items.length, next_offset: end < items.length ? end : null };
}
