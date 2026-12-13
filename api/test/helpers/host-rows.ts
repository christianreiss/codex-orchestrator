import { inArray } from 'drizzle-orm';
import type { Database } from '../../src/db/client.js';
import { hosts } from '../../src/db/schema.js';
import { hashApiKey } from '../../src/util/api-key-helpers.js';

/**
 * Stored hosts with fixed ids, for suites that name a host only as the uploader
 * of a login or the holder of a lease. The owner refuses both for a host it
 * does not know. Replaces rows left with the same ids.
 */
export async function seedHosts(db: Database, ...ids: number[]): Promise<void> {
  await removeHosts(db, ...ids);
  const at = '2026-01-01T00:00:00Z';
  await db.insert(hosts).values(ids.map((id) => ({
    id, fqdn: `host-${id}.example.org`, apiKey: `fixture-host-key-${id}`, apiKeyHash: hashApiKey(`fixture-host-key-${id}`),
    engines: 'codex,claude,grok,kimi', createdAt: at, updatedAt: at,
  })));
}

export async function removeHosts(db: Database, ...ids: number[]): Promise<void> {
  await db.delete(hosts).where(inArray(hosts.id, ids));
}
