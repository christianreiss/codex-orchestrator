/**
 * Per-host secret scope (`hosts.secret_scope`, migration 0183).
 *
 * An optional allowlist that narrows which fleet secrets one host may see and
 * use over MCP. Made for hosts that read untrusted input (a web-research
 * container): a prompt-injected agent there must not be able to list or fetch
 * credentials it was never meant to hold.
 *
 * - `null` (SQL NULL): unrestricted, the behaviour every host had before.
 * - `[]`: no secrets at all.
 * - entries: an exact slug (`tower.recherche-token`) or a slug prefix ending in
 *   `*` (`tower.*` matches `tower.a` but not `tower` or `towerx`).
 *
 * Enforced server-side in `SecretsService`'s host-facing methods; the MCP
 * schedule tools also hold a restricted host to its own agents
 * (`mcp-tools/schedules.ts`). Admin and console paths are unaffected. A stored
 * value that is not a string array denies everything rather than falling open.
 * It limits direct reads: a peer request over Agent Messaging is not stopped.
 */
import { ValidationError } from '../http/errors.js';

/** Same grammar as a secret slug, optionally ending in one `*`. */
const ENTRY_RE = /^[a-z0-9][a-z0-9._:-]*\*?$/;
const ENTRY_MAX = 97; // a 96-character slug, or a prefix of it plus `*`
export const SECRET_SCOPE_MAX_ENTRIES = 100;

export type SecretScope = readonly string[] | null;

/**
 * Read a stored column value. Only SQL NULL (or a row that predates the
 * column, `undefined`) is unrestricted; anything else that is not a clean
 * string array denies every secret.
 */
export function parseSecretScope(raw: unknown): SecretScope {
  if (raw === null || raw === undefined) return null;
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (value === null) return null;
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && ENTRY_RE.test(entry));
}

/**
 * Validate operator input. `null` clears the restriction; an array (possibly
 * empty) is trimmed, lowercased, de-duplicated and sorted.
 */
export function normalizeSecretScope(raw: unknown, param = 'secret_scope'): SecretScope {
  if (raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new ValidationError(`${param} must be null or an array of slugs`, { param });
  }
  if (raw.length > SECRET_SCOPE_MAX_ENTRIES) {
    throw new ValidationError(`${param} may hold at most ${SECRET_SCOPE_MAX_ENTRIES} entries`, { param });
  }
  const entries = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new ValidationError(`${param} entries must be strings`, { param });
    const entry = item.trim().toLowerCase();
    if (!entry) continue;
    if (entry.length > ENTRY_MAX || !ENTRY_RE.test(entry)) {
      throw new ValidationError(
        `${param} entry '${entry}' is not a slug or a slug prefix ending in '*' (for example tower.*)`,
        { param },
      );
    }
    entries.add(entry);
  }
  return [...entries].sort();
}

function entryMatches(entry: string, slug: string): boolean {
  return entry.endsWith('*') ? slug.startsWith(entry.slice(0, -1)) : slug === entry;
}

/** True when `slug` is visible to a host with this scope. */
export function secretInScope(scope: SecretScope, slug: string): boolean {
  if (scope === null) return true;
  return scope.some((entry) => entryMatches(entry, slug));
}

/**
 * True when every slug `entry` admits is also admitted by `scope`, so a host
 * created by a scoped host can never see more than its creator.
 */
export function scopeCoversEntry(scope: SecretScope, entry: string): boolean {
  if (scope === null) return true;
  if (!entry.endsWith('*')) return secretInScope(scope, entry);
  const prefix = entry.slice(0, -1);
  return scope.some((own) => own.endsWith('*') && prefix.startsWith(own.slice(0, -1)));
}
