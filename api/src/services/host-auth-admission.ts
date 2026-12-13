import { ownerRuntimeFor, resolveOwnerHost } from '../control-plane/state/admission.js';
import type { Database } from '../db/client.js';
import { isTruthyFlagValue } from './settings.js';

/** Reuse SQL construction only: every execution reads current rows and flags. */
export async function readTransportAdmission(db: Database, hash: string, key: string) {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const snapshot = owner.state.snapshot();
  const host = resolveOwnerHost(db, hash, key);
  if (!host) return null;
  return { host, apiDisabled: snapshot.setting('api_disabled') === '1', reverseDnsDefault: isTruthyFlagValue(snapshot.setting('reverse_dns_enabled'), false) };
}
