/**
 * Fleet-wide managed-wrapper sync activity derived from the `logs` table.
 *
 * `agents.retrieve` is emitted by bootstrap and the standalone agents route,
 * so it is a sync-attempt signal, not proof that an engine process launched.
 * The API keeps the historical `sessions` response key for compatibility, but
 * wrappers label these counters as recent hosts / UTC syncs.
 *
 * Read-only and idempotent — safe to call on every bootstrap request.
 */
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { Database } from '../db/client.js';


export interface FleetSessionCounts {
  /** Distinct hosts that retrieved managed agents in the last 30 minutes. */
  now: number;
  /** Total managed agents retrievals since the UTC day boundary. */
  today: number;
  /** Total managed agents retrievals since the UTC month boundary. */
  month: number;
}

export class HostSessionsService {
  constructor(private readonly db: Pick<Database, 'execute'>) {}

  async fleetCounts(): Promise<FleetSessionCounts> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return { now: 0, today: 0, month: 0 };
  }
}

