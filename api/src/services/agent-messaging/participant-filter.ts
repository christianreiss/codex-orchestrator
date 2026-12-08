import type { AgentBusAddress } from '../../db/schema.js';
import { SERVER_ADDRESS_ID } from './groups.js';

/**
 * Console list filters. Service traffic (the reserved Server address: Git
 * Director, claim and room notices, publications) is hidden unless asked for;
 * a named conversation or message always shows. `participant` matches either
 * side by launch name, alias, address or id, case-insensitively.
 */
export interface AdminListFilters {
  includeService?: boolean;
  participant?: string;
}

export function addressMatchesParticipant(
  address: Pick<AgentBusAddress, 'id' | 'address' | 'launchName' | 'displayAlias'>,
  term: string,
): boolean {
  const needle = term.trim().toLowerCase();
  if (!needle) return true;
  if (address.id === SERVER_ADDRESS_ID && 'server'.includes(needle)) return true;
  return [address.launchName, address.displayAlias, address.address, address.id]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle));
}
