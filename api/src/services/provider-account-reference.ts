import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { ownedAccount } from '../control-plane/streams/provider-leases.js';
import type { Database } from '../db/client.js';
import { providerAccounts } from '../db/schema.js';
import type { Engine } from '../util/engine.js';

/** Keep already-running clients usable after an operator consolidates duplicate accounts. */
export async function resolveProviderAccount(
  db: Pick<Database, 'select'>,
  id: number,
  engine?: Engine,
): Promise<typeof providerAccounts.$inferSelect | undefined> {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner(); return ownedAccount(owner.state.snapshot(), id, engine);
}
