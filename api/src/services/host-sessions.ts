/**
 * The `sessions:{now,today,month}` compatibility counters of the sync answers.
 *
 * They are always zero now: the activity they once counted from the `logs`
 * table is read from connection-owned presence instead. The key stays because
 * installed wrappers still read it for their boot-screen activity block
 * (`docs/interface-api.md`, Sync).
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

