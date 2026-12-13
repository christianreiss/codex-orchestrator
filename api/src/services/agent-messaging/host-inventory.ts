/**
 * Host-scope agent inventory: the read-only answer to "which agents are
 * registered on this host, which are resumable, and what work is still
 * pending for them" for an operator shell outside any managed lifecycle.
 *
 * Authentication is the host API key,
 * so the query is pinned to that one host; it never accepts a host id, scope
 * or workspace filter, sends nothing and claims nothing.
 */
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { ownedHostInventory } from './owned-discovery.js';

import type { Database } from '../../db/client.js';
import { type Host } from '../../db/schema.js';
import type { Engine } from '../../util/engine.js';

export interface HostInventoryFilters {
  engine?: Engine;
  includeOffline?: boolean;
}

export interface HostInventoryCore {
  readonly db: Database;
  readonly presenceFreshSeconds: number;
}

export async function listHostInventory(
  core: HostInventoryCore,
  host: Host,
  filters: HostInventoryFilters = {},
): Promise<Record<string, unknown>> {
  const owner=ownerRuntimeFor(core.db);return ownedHostInventory(owner,host,filters);
}
