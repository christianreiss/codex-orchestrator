/**
 * Which external client sits in which project room (docs/external-clients.md → Chat rooms).
 *
 * `external_clients` is a cold table and not part of the owner snapshot, while room
 * membership is decided synchronously from the snapshot. This index carries the
 * one fact the room code needs: the address of each enabled client with a project
 * view, and that view's repository key. It is loaded at boot and changed
 * synchronously by every admin write and session binding, so clearing a project
 * view, disabling or deleting a client ends room access on the next call.
 *
 * Only addresses on the server-owned external host count (checked by the caller
 * against the snapshot), so a wrapper session can never claim a seat here.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { externalClients, type ExternalClient } from '../../db/schema.js';
import { projectScopeKey } from '../agent-coordination/model.js';

const byAddress = new Map<string, string>();

type ClientFacts = Pick<ExternalClient, 'id' | 'addressId' | 'enabled' | 'projectRepositoryKey'>;
const byClient = new Map<string, string>();

/** Replace the entry of one client from its current row; `null` removes it. */
export function setExternalRoomEntry(client: ClientFacts | null, clientId?: string): void {
  const id = client?.id ?? clientId;
  if (!id) return;
  const old = byClient.get(id);
  if (old) byAddress.delete(old);
  byClient.delete(id);
  if (!client || client.enabled !== 1 || !client.addressId || !client.projectRepositoryKey) return;
  byClient.set(id, client.addressId);
  byAddress.set(client.addressId, client.projectRepositoryKey);
}

/** Boot: (re)load every enabled client with a bound address and a project view. */
export async function loadExternalRoomIndex(db: Database): Promise<number> {
  const rows = await db
    .select({
      id: externalClients.id,
      addressId: externalClients.addressId,
      enabled: externalClients.enabled,
      projectRepositoryKey: externalClients.projectRepositoryKey,
    })
    .from(externalClients)
    .where(and(eq(externalClients.enabled, 1), isNotNull(externalClients.projectRepositoryKey)));
  byAddress.clear();
  byClient.clear();
  for (const row of rows) setExternalRoomEntry(row);
  return byClient.size;
}

/** Test hook. */
export function clearExternalRoomIndex(): void {
  byAddress.clear();
  byClient.clear();
}

interface BindingLookup {
  table(name: 'agentScopeBindings'): { get(key: string): { projectSlug: string } | undefined };
}

/** The project scope key an external client's view maps to, with the same binding rule as agent sessions. */
export function externalScopeKey(snapshot: BindingLookup, repositoryKey: string): string {
  const identity = `repo:${repositoryKey}`;
  return projectScopeKey(identity, snapshot.table('agentScopeBindings').get(identity));
}

/** Addresses of external clients whose project view maps to `scopeKey`. */
export function externalProjectMembers(snapshot: BindingLookup, scopeKey: string): string[] {
  const out: string[] = [];
  for (const [addressId, repositoryKey] of byAddress)
    if (externalScopeKey(snapshot, repositoryKey) === scopeKey) out.push(addressId);
  return out;
}

/** The project scope key of one external address, or null without a project view. */
export function externalProjectScopeKey(snapshot: BindingLookup, addressId: string): string | null {
  const repositoryKey = byAddress.get(addressId);
  return repositoryKey ? externalScopeKey(snapshot, repositoryKey) : null;
}
