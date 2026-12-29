import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { versions } from '../../../src/db/schema.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';
import {
  findRefreshSpendHolders,
  readRefreshSpendIntent,
  refreshSpendIntentKey,
  writeRefreshSpendIntent,
  type RefreshSpendIntent,
} from '../../../src/services/account-refresh-spend.js';

/**
 * The holder checks and the fence must read the owner's state, and the fence
 * write must go through an owner mutation that also persists.
 */
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const expiredLongAgo = iso(-2 * 3_600_000);
const at = iso(-86_400_000);

let ctx: MemoryOwner | null = null;
afterEach(() => {
  ctx?.close();
  ctx = null;
});

const lease = (id: string, accountId: number, extra: Record<string, unknown>) => ({
  id, hostId: 7, engine: 'claude', scopeId: id, accountId, ownershipMode: 'timed', expiresAt: iso(-60_000), createdAt: at, ...extra,
});
const host = { id: 7, fqdn: 'h7.test', apiKey: null, apiKeyHash: 'a'.repeat(64), engines: 'claude', status: 'active', secure: 1, vip: 0, createdAt: at, updatedAt: at };

describe('refresh spend under the owner runtime', () => {
  it('reads leases, agent sessions and host fetches from owner state', async () => {
    ctx = memoryOwner({
      hosts: [host],
      providerAccountSessions: [
        lease('expired', 1, {}),
        lease('timed', 2, { expiresAt: iso(60_000) }),
        lease('connection', 3, { ownershipMode: 'connection' }),
      ],
      agentSessions: [{ id: 's1', hostId: 7, providerAccountId: 1, engine: 'claude', status: 'running', bindingGeneration: 1, endedAt: null, createdAt: at, updatedAt: at }],
      hostAuthStates: [
        { hostId: 7, payloadId: 40, engine: 'claude', seenDigest: 'x', seenAt: iso(-120_000) },
        { hostId: 8, payloadId: 41, engine: 'claude', seenDigest: 'x', seenAt: iso(-3_600_000) },
      ],
    });
    // Account 1: an expired timed lease, and a running session on host 7 while the owner sees no connection from it.
    expect(await findRefreshSpendHolders(ctx.db, 'claude', 1, 41, expiredLongAgo, NOW)).toEqual([]);
    const live = ctx.presence.attach({ connectionId: randomUUID(), hostId: 7, username: 'root', scope: { topic: 'session', session_id: 's1', binding_generation: 1, native_instance_id: 'n1' } });
    expect((await findRefreshSpendHolders(ctx.db, 'claude', 1, 41, expiredLongAgo, NOW)).map((h) => h.kind)).toEqual(['agent_session']);
    live.detach();
    expect((await findRefreshSpendHolders(ctx.db, 'claude', 2, 41, expiredLongAgo, NOW)).map((h) => h.kind)).toEqual(['lease']);
    expect((await findRefreshSpendHolders(ctx.db, 'claude', 3, 41, expiredLongAgo, NOW)).map((h) => h.kind)).toEqual(['lease']);
    expect((await findRefreshSpendHolders(ctx.db, 'claude', 1, 40, expiredLongAgo, NOW)).map((h) => h.kind)).toEqual(['host_fetch']);
    // An account that is needed now does not wait for a host's recent fetch, only for one that works on it.
    expect(await findRefreshSpendHolders(ctx.db, 'claude', 1, 40, expiredLongAgo, NOW, true)).toEqual([]);
    expect((await findRefreshSpendHolders(ctx.db, 'claude', 2, 41, expiredLongAgo, NOW, true)).map((h) => h.kind)).toEqual(['lease']);
    // Just expired or about to: nothing waits for the clock (2026-12-29).
    expect(await findRefreshSpendHolders(ctx.db, 'claude', 1, 41, iso(-60_000), NOW)).toEqual([]);
    expect(await findRefreshSpendHolders(ctx.db, 'claude', 1, 41, iso(30 * 60_000), NOW)).toEqual([]);
    expect((await findRefreshSpendHolders(ctx.db, 'claude', 1, 41, null, NOW)).map((h) => h.kind)).toEqual(['expiry_unknown']);
  });

  it('a session that died with its host does not hold the login for ever, a quiet one still does', async () => {
    const session = (id: string, accountId: number, heartbeatAt: string) => ({ id, hostId: 7, providerAccountId: accountId, engine: 'claude', status: 'active', bindingGeneration: 1, endedAt: null, heartbeatAt, createdAt: at, updatedAt: at });
    ctx = memoryOwner({ hosts: [host], agentSessions: [session('dead', 1, iso(-20 * 3_600_000)), session('quiet', 2, iso(-60_000))] });
    // The host itself is back online (2026-12-28: a restarted container kept its old session un-ended).
    ctx.presence.attach({ connectionId: randomUUID(), hostId: 7, username: 'root', scope: { topic: 'daemon', native_instance_id: 'd1' } as never });
    expect(await findRefreshSpendHolders(ctx.db, 'claude', 1, 41, expiredLongAgo, NOW)).toEqual([]);
    expect((await findRefreshSpendHolders(ctx.db, 'claude', 2, 41, expiredLongAgo, NOW)).map((h) => h.kind)).toEqual(['agent_session']);
  });

  it('writes the fence through an owner mutation that persists, and reads it back from owner state', async () => {
    ctx = memoryOwner({ versions: [] });
    const intent: RefreshSpendIntent = {
      engine: 'claude', state: 'refreshing', attempt_id: 'a1', base_payload_id: 41, base_digest: 'd', base_generation: 3,
      candidate_payload_id: null, error_code: null, started_at: iso(0), updated_at: iso(0),
    };
    await writeRefreshSpendIntent(ctx.db, 9, intent);
    expect(await readRefreshSpendIntent(ctx.db, 9)).toEqual(intent);
    await writeRefreshSpendIntent(ctx.db, 9, { ...intent, state: 'uncertain', error_code: 'owner_lost_after_send' });
    expect(await readRefreshSpendIntent(ctx.db, 9)).toMatchObject({ state: 'uncertain' });
    // db-fake appends instead of upserting; MySQL applies onDuplicateKeyUpdate. The last write is what persisted.
    const rows = persisted(ctx.fake, versions).filter((row) => row.name === refreshSpendIntentKey(9));
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.parse(String(rows.at(-1)!.version))).toMatchObject({ state: 'uncertain', base_payload_id: 41 });
  });
});
