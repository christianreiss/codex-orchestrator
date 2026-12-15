import { AGENT_MESSAGING_LIST_LIMIT } from './constants.js';
import { ValidationError } from '../../http/errors.js';
import type { Engine } from '../../util/engine.js';
import type { DiscoveryScope } from './workspace.js';

export interface AgentDiscoveryFilters {
  scope?: DiscoveryScope;
  engine?: Engine;
  hostId?: number;
  /** Only addresses on these hosts; normalized with {@link normalizeFqdnFilter}. */
  fqdns?: string[];
  includeOffline?: boolean;
  name?: string;
  /**
   * Retired agent-role filter. Wrappers from cxx 0.9.220 still send it; agent
   * roles were removed, so nobody holds one and it matches no address.
   */
  role?: string;
  /**
   * Only addresses whose current session works in this repository
   * (`AgentWorkspace.repository_key`). Used for external-client project views.
   */
  repositoryKey?: string;
  limit?: number;
  offset?: number;
}

/** Most host names one discovery call may filter on. */
export const AGENT_DISCOVERY_FQDN_LIMIT = 50;

/** Case-insensitive host identity: lowercase, trailing dots ignored. */
export function normalizeFqdn(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * Normalize and dedupe an fqdn filter. Undefined means "no filter"; an empty
 * list, or one that normalizes to nothing, is refused rather than widened to
 * the whole fleet.
 */
export function normalizeFqdnFilter(values: readonly string[] | undefined): Set<string> | undefined {
  if (values === undefined) return undefined;
  const normalized = new Set(values.map(normalizeFqdn));
  if (!values.length || normalized.has('') || normalized.size > AGENT_DISCOVERY_FQDN_LIMIT) {
    throw new ValidationError(`fqdn must name 1 to ${AGENT_DISCOVERY_FQDN_LIMIT} non-empty host names`);
  }
  return normalized;
}

/**
 * Page a presence-ranked list; name matching is literal and case insensitive.
 * `previousNames` adds the earlier launch names of an address to the match, so
 * an agent renamed since is still found by the name the caller knew.
 */
export function pageAgentAddresses<
  T extends { address: { address: string; launchName: string | null; displayAlias: string | null } },
>(ranked: T[], filters: AgentDiscoveryFilters, previousNames?: (row: T) => readonly string[]) {
  const limit = filters.limit ?? AGENT_MESSAGING_LIST_LIMIT;
  const offset = filters.offset ?? 0;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > AGENT_MESSAGING_LIST_LIMIT ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw new ValidationError(
      'limit must be between 1 and 50 and offset must be a non-negative safe integer',
    );
  }
  const name = filters.name?.trim().toLowerCase();
  const matched = name
    ? ranked.filter((row) =>
        [row.address.launchName, row.address.displayAlias, row.address.address, ...(previousNames?.(row) ?? [])].some(
          (value) => value?.toLowerCase().includes(name),
        ),
      )
    : ranked;
  const addresses = matched.slice(offset, offset + limit);
  const next = offset + addresses.length;
  return {
    addresses,
    total: matched.length,
    ...(next < matched.length ? { truncated: true, next_offset: next } : {}),
  };
}
