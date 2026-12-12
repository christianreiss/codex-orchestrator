import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { purgeAgedGitRecords, purgeAgedTransfers } from '../../../src/ops/aged-records-worker.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
const DAY = 86_400_000;
/** randomUUID's template type would make `includes` reject ids read back as strings. */
const uuid = (): string => randomUUID();
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const OLD = ago(91), RECENT = ago(89);
const sha = '0'.repeat(64);

async function drain(purge: () => Promise<number>): Promise<number[]> {
  const sizes: number[] = [];
  for (let removed = await purge(); removed; removed = await purge()) sizes.push(removed);
  return sizes;
}

describe.skipIf(!config)('records unused for 90 days', () => {
  const pool = mysql.createPool({ ...(config ?? {}), connectionLimit: 4 });
  const db = drizzle(pool, { schema, mode: 'default' });
  const boot = () => createOwnedControlPlane({ pool, handle: drizzle(pool, { schema, mode: 'default' }),
    env: { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring: testKeyring(), error(err) { throw err; } });
  afterAll(async () => { await pool.end(); });

  it('deletes ended transfers with their trail and keeps files, unpurged rows and recent ones', async () => {
    const transfer = (status: string, purgedAt: string | null, updatedAt: string) => ({ id: uuid(), name: 'fixture.txt', storagePath: 'transfers/fixture',
      status, purgedAt, updatedAt, createdAt: OLD, expiresAt: OLD });
    const aged = Array.from({ length: 120 }, (_, i) => transfer(i % 2 ? 'expired' : 'deleted', OLD, OLD));
    const kept = [transfer('live', null, OLD), transfer('uploading', null, OLD), transfer('expired', null, OLD), transfer('expired', RECENT, RECENT)];
    // One trail is longer than a batch.
    const trail = [...aged.map((row) => row.id), ...Array.from({ length: 1500 }, () => aged[0]!.id), ...kept.map((row) => row.id)]
      .map((transferId) => ({ id: uuid(), transferId, action: 'downloaded', actorKind: 'system', createdAt: OLD }));
    const ids = [...aged, ...kept].map((row) => row.id);
    let plane: Awaited<ReturnType<typeof boot>> | undefined;
    try {
      await db.insert(schema.agentTransfers).values([...aged, ...kept]);
      await db.insert(schema.agentTransferEvents).values(trail);
      plane = await boot();
      const runtime = plane.runtime;
      const sizes = await drain(() => purgeAgedTransfers(runtime));
      expect(Math.max(...sizes)).toBeLessThanOrEqual(1100);
      expect(sizes.length).toBeGreaterThan(2);
      const wanted = kept.map((row) => row.id).sort();
      const rows = await db.select({ id: schema.agentTransfers.id }).from(schema.agentTransfers).where(inArray(schema.agentTransfers.id, ids));
      const events = await db.select({ id: schema.agentTransferEvents.transferId }).from(schema.agentTransferEvents).where(inArray(schema.agentTransferEvents.transferId, ids));
      expect(rows.map((row) => row.id).sort()).toEqual(wanted);
      expect(events.map((row) => row.id).sort()).toEqual(wanted);
      expect(runtime.state.snapshot().table('agentTransfers').all().map((row) => row.id).filter((id) => ids.includes(id)).sort()).toEqual(wanted);
    } finally {
      await plane?.close();
      await db.delete(schema.agentTransferEvents).where(inArray(schema.agentTransferEvents.transferId, ids));
      await db.delete(schema.agentTransfers).where(inArray(schema.agentTransfers.id, ids));
    }
  }, 30_000);

  it('deletes unused Git records and keeps everything a session, registration or open request needs', async () => {
    const now = new Date().toISOString();
    const [host] = await db.insert(schema.hosts).values({ fqdn: `${randomUUID()}.fixture.test`, apiKey: randomUUID(), engines: 'codex', createdAt: now, updatedAt: now }).$returningId();
    const hostId = host!.id, sessionId = randomUUID();
    const clone = (lastSeenAt: string) => ({ id: uuid(), hostId, cloneKey: (randomUUID() + randomUUID()).replaceAll('-', ''), cloneDir: '/fixture/.git', repoRoot: '/fixture',
      firstSeenAt: OLD, lastSeenAt, createdAt: OLD, updatedAt: OLD });
    const worktree = (cloneId: string, at: string, extra: object = {}) => ({ id: uuid(), cloneId, hostId, worktreePath: '/fixture', worktreeHash: (randomUUID() + randomUUID()).replaceAll('-', ''),
      username: 'fixture', status: 'released', registeredAt: OLD, heartbeatAt: at, expiresAt: OLD, releasedAt: at, createdAt: OLD, updatedAt: at, ...extra });
    const request = (tree: { id: string; cloneId: string }, completedAt: string | null, extra: object = {}) => ({ id: uuid(), cloneId: tree.cloneId, worktreeId: tree.id, clientRequestId: randomUUID(),
      targetBranch: 'main', verdict: completedAt ? 'withdrawn' : 'wait', decidedBy: 'policy', requestedAt: OLD, decidedAt: OLD, completedAt, createdAt: OLD, updatedAt: OLD, ...extra });

    const gone = clone(OLD), emptyOld = clone(OLD), emptyRecent = clone(RECENT), used = clone(OLD);
    const goneTrees = Array.from({ length: 110 }, () => worktree(gone.id, OLD));
    const open = worktree(used.id, OLD), holder = worktree(used.id, OLD), recent = worktree(used.id, RECENT);
    // Only its release is recent, and an uncertain or session-bound registration may still come back.
    const released = worktree(used.id, OLD, { releasedAt: RECENT }), uncertain = worktree(used.id, OLD, { status: 'uncertain', uncertaintyReason: 'disconnected' });
    const bound = worktree(used.id, OLD, { agentSessionId: sessionId }), referenced = worktree(used.id, OLD), idle = worktree(used.id, OLD);
    // More completed requests than owner state keeps per clone: the rest exists only in SQL.
    const goneRequests = Array.from({ length: 130 }, (_, i) => request(goneTrees[i % 110]!, OLD));
    const openRequest = request(open, null, { holderWorktreeId: holder.id }), recentRequest = request(referenced, RECENT), agedRequest = request(recent, OLD);
    const clones = [gone, emptyOld, emptyRecent, used];
    const trees = [...goneTrees, open, holder, recent, released, uncertain, bound, referenced, idle];
    let plane: Awaited<ReturnType<typeof boot>> | undefined;
    try {
      await db.insert(schema.agentSessions).values({ id: sessionId, hostId, engine: 'codex', username: 'fixture', cwd: '/fixture', invocationKind: 'native', status: 'active',
        hostAuthFingerprint: sha, bridgeTokenHash: sha, bridgeExpiresAt: now, startedAt: OLD, heartbeatAt: now, expiresAt: new Date(Date.now() + DAY).toISOString(), createdAt: OLD, updatedAt: now });
      await db.insert(schema.gitClones).values(clones);
      await db.insert(schema.gitWorktrees).values(trees);
      await db.insert(schema.gitMergeRequests).values([...goneRequests, openRequest, recentRequest, agedRequest]);
      plane = await boot();
      const runtime = plane.runtime;
      const sizes = await drain(() => purgeAgedGitRecords(runtime));
      expect(Math.max(...sizes)).toBeLessThanOrEqual(100);

      const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
      const wanted = {
        clones: ids([emptyRecent, used]),
        worktrees: ids([open, holder, recent, released, uncertain, bound, referenced]),
        requests: ids([openRequest, recentRequest]),
      };
      const cloneIds = clones.map((row) => row.id);
      expect({
        clones: ids(await db.select({ id: schema.gitClones.id }).from(schema.gitClones).where(inArray(schema.gitClones.id, cloneIds))),
        worktrees: ids(await db.select({ id: schema.gitWorktrees.id }).from(schema.gitWorktrees).where(inArray(schema.gitWorktrees.cloneId, cloneIds))),
        requests: ids(await db.select({ id: schema.gitMergeRequests.id }).from(schema.gitMergeRequests).where(inArray(schema.gitMergeRequests.cloneId, cloneIds))),
      }).toEqual(wanted);
      const snapshot = runtime.state.snapshot();
      expect({
        clones: ids(snapshot.table('gitClones').all().filter((row) => cloneIds.includes(row.id))),
        worktrees: ids(snapshot.table('gitWorktrees').all().filter((row) => cloneIds.includes(row.cloneId))),
        requests: ids(snapshot.table('gitMergeRequests').all().filter((row) => cloneIds.includes(row.cloneId))),
      }).toEqual(wanted);
    } finally {
      await plane?.close();
      const cloneIds = clones.map((row) => row.id);
      await db.delete(schema.gitMergeRequests).where(inArray(schema.gitMergeRequests.cloneId, cloneIds));
      await db.delete(schema.gitWorktrees).where(inArray(schema.gitWorktrees.cloneId, cloneIds));
      await db.delete(schema.gitClones).where(inArray(schema.gitClones.id, cloneIds));
      await db.delete(schema.agentSessions).where(eq(schema.agentSessions.id, sessionId));
      await db.delete(schema.hosts).where(eq(schema.hosts.id, hostId));
    }
  }, 30_000);
});
