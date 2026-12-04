import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { GitDirectorService, GIT_DIRECTOR_ENABLED_FLAG } from '../../../src/services/git-director.js';
import { SettingsService } from '../../../src/services/settings.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { splitSqlStatements } from '../../../src/db/migration-sql.js';
import { gitMergeRequests, type Host } from '../../../src/db/schema.js';

/**
 * The Git Director against real MySQL. Everything here needs a database to mean
 * anything:
 *
 *  1. **Lease exclusivity.** There is no lease table — the live lease is the
 *     merge-request row with `verdict='allow'` and an unexpired TTL, held by a
 *     `SELECT … FOR UPDATE` on the clone. `db-fake` has no transactions and no
 *     row locks, so a unit assertion would pass for the fake's reasons.
 *  2. **Idempotency.** `uq_git_merge_requests_client` is the retry guard. The
 *     fake enforces no unique index, so the property it protects — a retried
 *     tool call returning the original verdict instead of queueing a phantom
 *     contender — is only real here.
 *  3. **Reclaiming forgotten clients.** The behaviour that decides whether this
 *     feature is usable at all. An agent that closes its terminal mid-merge
 *     never calls `git_release`, and until its lease is reclaimed every other
 *     agent on that branch is queued behind something that no longer exists.
 *     Both signals are exercised: the definitive one (a bound agent whose
 *     session ended) and the fallback (silence past the TTL).
 *  4. **Clone identity.** That two worktrees of one checkout collapse onto one
 *     `git_clones` row is the premise of the whole feature, and it depends on
 *     the unique key.
 *
 * The judge is deliberately absent from most of this file: with no arbiter wired
 * every contended decision takes the deterministic fallback, which is exactly
 * the path that must keep working when inference is unreachable.
 */

const MIGRATIONS = ['0025_add_git_director.sql', '0073_git_worktree_head_observed_at.sql', '0087_git_worktree_notice_binding.sql', '0088_git_merge_reported_outcome.sql'].map((f) =>
  join(dirname(fileURLToPath(import.meta.url)), '../../../src/db/migrations/', f),
);

const FQDN = 'ztest-gitdirector.example';
const CLONE_DIR = '/srv/ztest-gd/repo/.git';
const MAIN_WT = '/srv/ztest-gd/repo';
const LINKED_WT = '/srv/ztest-gd/wt-a';
const REMOTE = 'git@git.example.com:ztest/gd.git';

const handle = await getTestDb();

describe.skipIf(!handle)('git director against a real database', () => {
  let db: TestDb;
  let svc: GitDirectorService;
  let host: Host;

  const exec = async (q: string) => db.execute(sql.raw(q));
  // Server-authored stamps drop milliseconds; presence compares these strings
  // lexically, and '…00.000Z' sorts before '…00Z', so a millisecond-precision
  // fixture would read as older than it is.
  const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rowsOf = (res: unknown): Array<Record<string, unknown>> => {
    const first = Array.isArray(res) ? (res[0] as unknown) : res;
    return Array.isArray(first) ? (first as Array<Record<string, unknown>>) : [];
  };

  const register = (path: string, extra: Record<string, unknown> = {}) =>
    svc.register(
      {
        worktree_path: path,
        clone_dir: CLONE_DIR,
        repo_root: MAIN_WT,
        remote_url: REMOTE,
        branch: path === MAIN_WT ? 'main' : 'feat/a',
        username: 'chris',
        ...extra,
      },
      host,
    );

  const requestMerge = (path: string, paths: string[], clientId = randomUUID()) =>
    svc.requestMerge(
      {
        worktree_path: path,
        target_branch: 'main',
        client_request_id: clientId,
        base_sha: 'aaaa',
        head_sha: 'bbbb',
        changed_paths: paths,
      },
      host,
    );

  beforeAll(async () => {
    db = handle!.db;
    for (const file of MIGRATIONS) {
      for (const stmt of splitSqlStatements(readFileSync(file, 'utf8'))) await exec(stmt);
    }
    const now = new Date().toISOString();
    // Retrying a failed run must not leave orphan registrations under the same
    // fixture paths after replacing its host ID.
    await exec(`DELETE FROM git_merge_requests WHERE clone_id IN (SELECT id FROM git_clones WHERE repo_root='${MAIN_WT}')`);
    await exec(`DELETE FROM git_worktrees WHERE worktree_path LIKE '/srv/ztest-gd/%'`);
    await exec(`DELETE FROM git_clones WHERE repo_root='${MAIN_WT}'`);
    await exec(`DELETE FROM hosts WHERE fqdn = '${FQDN}'`);
    await exec(
      `INSERT INTO hosts (fqdn, api_key, status, created_at, updated_at)
       VALUES ('${FQDN}', SHA2('${FQDN}', 256), 'active', '${now}', '${now}')`,
    );
    host = rowsOf(await exec(`SELECT id, fqdn FROM hosts WHERE fqdn = '${FQDN}'`))[0] as unknown as Host;
    svc = new GitDirectorService({ db, settings: new SettingsService(db) });
  });

  beforeEach(async () => {
    await exec(`DELETE FROM git_merge_requests WHERE clone_id IN (SELECT id FROM git_clones WHERE host_id = ${host.id})`);
    await exec(`DELETE FROM git_worktrees WHERE host_id = ${host.id}`);
    await exec(`DELETE FROM git_clones WHERE host_id = ${host.id}`);
    await new SettingsService(db).setFlag(GIT_DIRECTOR_ENABLED_FLAG, true, { publish: false });
  });

  it('collapses every worktree of one checkout onto a single clone', async () => {
    const first = (await register(MAIN_WT)) as Record<string, unknown>;
    const second = (await register(LINKED_WT)) as Record<string, unknown>;
    // The premise of the feature: the linked worktree contends with the main
    // checkout, not with itself.
    const cloneOf = (r: Record<string, unknown>) => (r['clone'] as Record<string, unknown>)['clone_id'];
    expect(cloneOf(second)).toBe(cloneOf(first));
    expect(rowsOf(await exec(`SELECT id FROM git_clones WHERE host_id = ${host.id}`))).toHaveLength(1);
    const peers = second['peers'] as Array<Record<string, unknown>>;
    expect(peers.map((p) => p['worktree_path'])).toEqual([MAIN_WT]);
  });

  it('rejects relative clone directories that would alias unrelated repositories', async () => {
    await expect(register(MAIN_WT, { clone_dir: '.git' })).rejects.toThrow('clone_dir must be absolute');
    expect(rowsOf(await exec(`SELECT id FROM git_clones WHERE host_id = ${host.id}`))).toHaveLength(0);
  });

  it('reassigns a path to its reported clone and withdraws only its old queued requests', async () => {
    const old = await register(MAIN_WT);
    await register(LINKED_WT);
    const holder = await requestMerge(LINKED_WT, ['shared.ts']);
    const queued = await requestMerge(MAIN_WT, ['shared.ts']);
    expect(queued.verdict).toBe('wait');
    const current = await register(MAIN_WT, { clone_dir: '/srv/ztest-gd/correct/.git' });
    expect(current.worktree_id).not.toBe(old.worktree_id);
    const joined = await svc.join({ worktree_path: MAIN_WT, task: 'correct clone' }, host);
    expect(joined.clone).toEqual(current.clone);
    const listed = await svc.list({ scope: 'clone', worktree_path: MAIN_WT }, host);
    expect((listed.clones as Array<Record<string, unknown>>)[0]?.clone_id).toBe(
      (current.clone as Record<string, unknown>).clone_id,
    );
    expect(
      rowsOf(await exec(`SELECT status FROM git_worktrees WHERE id = '${old.worktree_id}'`))[0]?.status,
    ).toBe('superseded');
    expect(
      rowsOf(await exec(`SELECT verdict FROM git_merge_requests WHERE id = '${queued.request_id}'`))[0]
        ?.verdict,
    ).toBe('withdrawn');
    expect(
      rowsOf(await exec(`SELECT verdict FROM git_merge_requests WHERE id = '${holder.request_id}'`))[0]
        ?.verdict,
    ).toBe('allow');
    await svc.release({ worktree_path: MAIN_WT, deregister: true }, host);
    const revived = await svc.join({ worktree_path: MAIN_WT }, host);
    expect((revived.clone as Record<string, unknown>).clone_id).toBe(
      (current.clone as Record<string, unknown>).clone_id,
    );
  });

  it('requires explicit registration to repair legacy duplicates instead of reviving the first row', async () => {
    const old = await register(MAIN_WT);
    const correct = await register(MAIN_WT, { clone_dir: '/srv/ztest-gd/correct/.git' });
    await exec(`UPDATE git_worktrees SET status = 'released' WHERE id = '${old.worktree_id}'`);
    await expect(svc.join({ worktree_path: MAIN_WT }, host)).rejects.toMatchObject({
      code: 'git_director_worktree_ambiguous',
    });
    await expect(svc.list({ scope: 'clone', worktree_path: MAIN_WT }, host)).rejects.toMatchObject({
      code: 'git_director_worktree_ambiguous',
    });
    await expect(svc.list({ scope: 'host', worktree_path: MAIN_WT }, host)).rejects.toMatchObject({ code: 'git_director_worktree_ambiguous' });
    const repaired = await register(MAIN_WT, { clone_dir: '/srv/ztest-gd/correct/.git' });
    expect(repaired.worktree_id).toBe(correct.worktree_id);
    const grant = await requestMerge(MAIN_WT, ['movie.blend']);
    expect(grant.verdict).toBe('allow');
    expect(
      rowsOf(await exec(`SELECT clone_id FROM git_merge_requests WHERE id = '${grant.request_id}'`))[0]
        ?.clone_id,
    ).toBe((correct.clone as Record<string, unknown>).clone_id);
  });

  it('preserves a linked-worktree mapping when refreshing without clone_dir', async () => {
    const before = await register(LINKED_WT);
    const granted = await requestMerge(LINKED_WT, ['refresh.ts']);
    const refreshed = await svc.register({ worktree_path: LINKED_WT, branch: 'feat/a', username: 'chris' }, host);
    expect(refreshed.worktree_id).toBe(before.worktree_id);
    expect((refreshed.clone as Record<string, unknown>).clone_id).toBe((before.clone as Record<string, unknown>).clone_id);
    expect(refreshed.superseded_registrations).toEqual([]);
    await svc.release({ request_id: granted.request_id, worktree_path: LINKED_WT }, host);
  });

  it('never transfers or retires a registration with a live merge lease', async () => {
    const old = await register(MAIN_WT);
    const granted = await requestMerge(MAIN_WT, ['movie.blend']);
    await expect(register(MAIN_WT, { clone_dir: '/srv/ztest-gd/correct/.git' })).rejects.toMatchObject({
      code: 'git_director_lease_held',
    });
    expect(
      rowsOf(await exec(`SELECT status FROM git_worktrees WHERE id = '${old.worktree_id}'`))[0]?.status,
    ).toBe('active');
    expect(
      rowsOf(
        await exec(`SELECT verdict, completed_at FROM git_merge_requests WHERE id = '${granted.request_id}'`),
      )[0],
    ).toMatchObject({ verdict: 'allow', completed_at: null });
  });

  it('serializes concurrent registrations of one host/path under different clones', async () => {
    await Promise.all([
      register(MAIN_WT, { clone_dir: '/srv/ztest-gd/first/.git' }),
      register(MAIN_WT, { clone_dir: '/srv/ztest-gd/second/.git' }),
    ]);
    const active = rowsOf(
      await exec(`SELECT id, clone_id FROM git_worktrees WHERE host_id = ${host.id} AND status = 'active'`),
    );
    expect(active).toHaveLength(1);
    const joined = await svc.join({ worktree_path: MAIN_WT }, host);
    expect(joined.worktree_id).toBe(active[0]?.id);
  });

  it('resolves the canonical registration beyond four superseded historical rows', async () => {
    let current: Record<string, unknown> = {};
    for (let i = 0; i < 6; i++)
      current = await register(MAIN_WT, { clone_dir: `/srv/ztest-gd/clone-${i}/.git` });
    const joined = await svc.join({ worktree_path: MAIN_WT }, host);
    expect(joined.worktree_id).toBe(current.worktree_id);
  });

  it('clears explicit empty paths while preserving paths omitted by a heartbeat', async () => {
    await register(MAIN_WT);
    await svc.join({ worktree_path: MAIN_WT, paths: ['keys'] }, host);
    expect((await svc.join({ worktree_path: MAIN_WT }, host)).declared_paths).toEqual(['keys']);
    const cleared = await svc.join({ worktree_path: MAIN_WT, task: 'Read-only review', paths: [] }, host);
    expect(cleared.declared_paths).toEqual([]);
    expect((await svc.join({ worktree_path: MAIN_WT }, host)).declared_paths).toEqual([]);
  });

  it('grants one lease and makes the overlapping contender wait, naming the files', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);

    const granted = (await requestMerge(MAIN_WT, ['api/a.ts', 'api/b.ts'])) as Record<string, unknown>;
    expect(granted['verdict']).toBe('allow');
    expect(granted['decided_by']).toBe('policy');
    expect(granted['lease_expires_at']).toBeTruthy();

    const blocked = (await requestMerge(LINKED_WT, ['api/b.ts', 'api/c.ts'])) as Record<string, unknown>;
    expect(blocked['verdict']).toBe('wait');
    // No judge is wired, so this is the fallback path — the one that has to keep
    // working when no inference is reachable.
    expect(blocked['decided_by']).toBe('policy');
    expect(blocked['overlap']).toEqual(['api/b.ts']);
    expect(String(blocked['reason'])).toContain('api/b.ts');
  });

  it('reports a non-holding peer\'s declared directories instead of claiming no overlap', async () => {
    // Feedback 8c7f0b16: the peer joined with directory declarations and held no
    // lease, so the verdict said "no declared paths overlap" with overlap [].
    await register(MAIN_WT);
    await register(LINKED_WT);
    await svc.join(
      { worktree_path: MAIN_WT, task: 'room chats', target_branch: 'main', paths: ['frontend/e2e', 'docs', 'CHANGELOG.md'] },
      host,
    );
    const out = (await requestMerge(LINKED_WT, [
      'frontend/e2e/admin-design.spec.ts',
      'docs/web-design-verification.md',
      'CHANGELOG.md',
      'api/src/x.ts',
    ])) as Record<string, unknown>;
    // A declaration does not hold the branch: still allowed, never a wait on it.
    expect(out['verdict']).toBe('allow');
    expect(out['decided_by']).toBe('policy');
    expect(out['overlap']).toEqual([
      'CHANGELOG.md',
      'docs/web-design-verification.md',
      'frontend/e2e/admin-design.spec.ts',
    ]);
    expect(out['peer_overlap']).toEqual([
      expect.objectContaining({ worktree_path: MAIN_WT, paths: out['overlap'] }),
    ]);
    expect(String(out['reason'])).not.toContain('no declared paths overlap');
    expect(String(out['reason'])).toContain(MAIN_WT);
    expect(String(out['reason'])).toContain('CHANGELOG.md');
  });

  it('reports a declaration of the requester\'s own session as own_overlap, not as a peer', async () => {
    // Feedback 4cbb1c3d: the main checkout and the task worktree belonged to one
    // agent session, yet the reason said "1 active peer worktree".
    await register(MAIN_WT);
    await register(LINKED_WT);
    await svc.join({ worktree_path: LINKED_WT, target_branch: 'main', paths: ['docs/a.md'] }, host);
    const session = randomUUID();
    await exec(`UPDATE git_worktrees SET agent_session_id = '${session}' WHERE host_id = ${host.id}`);
    const out = (await requestMerge(MAIN_WT, ['docs/a.md', 'api/x.ts'])) as Record<string, unknown>;
    expect(out['verdict']).toBe('allow');
    expect(out['decided_by']).toBe('policy');
    expect(out['peer_overlap']).toEqual([]);
    expect(out['overlap']).toEqual([]);
    expect(out['own_overlap']).toEqual([
      expect.objectContaining({ owned_by_you: true, worktree_path: LINKED_WT, paths: ['docs/a.md'] }),
    ]);
    expect(String(out['reason'])).not.toContain('peer worktree');
    expect(String(out['reason'])).toContain('another worktree of your own session');
  });

  it('ignores peer declarations aimed at a different target branch', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await svc.join({ worktree_path: MAIN_WT, target_branch: 'release', paths: ['docs'] }, host);
    const out = (await requestMerge(LINKED_WT, ['docs/a.md'])) as Record<string, unknown>;
    expect(out['verdict']).toBe('allow');
    expect(out['overlap']).toEqual([]);
    expect(out['peer_overlap']).toEqual([]);
  });

  it('returns the original verdict for a retried request instead of queueing twice', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await requestMerge(MAIN_WT, ['api/a.ts']);

    const id = randomUUID();
    const first = (await requestMerge(LINKED_WT, ['api/a.ts'], id)) as Record<string, unknown>;
    const retry = (await requestMerge(LINKED_WT, ['api/a.ts'], id)) as Record<string, unknown>;

    expect(retry['request_id']).toBe(first['request_id']);
    expect(retry['replayed']).toBe(true);
    const queued = rowsOf(
      await exec(`SELECT id FROM git_merge_requests WHERE client_request_id = '${id}'`),
    );
    expect(queued).toHaveLength(1);
  });

  it('keeps a complete bounded scope through a wait, durable retry, grant and renewal', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const paths = Array.from({ length: 673 }, (_, n) => `docs/part-${n}.md`);
    const joined = await svc.join({ worktree_path: LINKED_WT, paths }, host);
    expect(joined.declared_paths).toEqual(['.']);
    await requestMerge(MAIN_WT, [paths.at(-1)!]);
    const id = randomUUID();
    const waiting = await requestMerge(LINKED_WT, paths, id);
    expect(waiting).toMatchObject({ verdict: 'wait', changed_path_scope: 'worktree', reported_changed_path_count: 673, overlap: ['.'] });
    const stored = await handle!.pool.query('SELECT changed_paths, overlap FROM git_merge_requests WHERE id=?', [waiting.request_id]);
    const row = (stored[0] as unknown as { changed_paths: string[]; overlap: unknown }[])[0]!;
    expect(row.changed_paths).toEqual(['.']);
    expect(JSON.stringify(row.overlap).length).toBeLessThan(200);
    const retry = await requestMerge(LINKED_WT, [...paths].reverse(), id);
    expect(retry).toMatchObject({ request_id: waiting.request_id, replayed: true, reported_changed_path_count: 673 });
    await expect(requestMerge(LINKED_WT, [...paths.slice(0, -1), 'new.md'], id))
      .rejects.toMatchObject({ code: 'git_director_request_conflict' });
    await svc.release({ worktree_path: MAIN_WT }, host);
    expect(await svc.mergeStatus({ request_id: waiting.request_id }, host)).toMatchObject({
      verdict: 'allow', changed_path_scope: 'worktree', reported_changed_path_count: 673,
    });
    expect(await svc.mergeStatus({ request_id: waiting.request_id }, host)).toMatchObject({ renewed: true, reported_changed_path_count: 673 });
  });

  it('validates every path and canonicalizes absolute paths within this checkout', async () => {
    await register(MAIN_WT);
    const paths = Array.from({ length: 510 }, (_, n) => `group-${n}`);
    const scoped = await svc.join({ worktree_path: MAIN_WT, paths: [MAIN_WT + '/docs/', './docs', '*', 'name '] }, host);
    expect(scoped.declared_paths).toEqual(['docs', '*', 'name ']);
    for (const invalid of ['', '../other', '/other/repo', 'x'.repeat(1025), 'a\0b', 7]) {
      await expect(svc.join({ worktree_path: MAIN_WT, paths: [...paths, invalid] }, host)).rejects.toThrow();
      await expect(svc.requestMerge({ worktree_path: MAIN_WT, target_branch: 'main', client_request_id: randomUUID(), changed_paths: [...paths, invalid] }, host)).rejects.toThrow();
    }
    expect((await svc.join({ worktree_path: MAIN_WT }, host)).declared_paths).toEqual(scoped.declared_paths);
  });

  it.each([
    ['capped list', Array.from({ length: 500 }, (_, n) => `src/p-${n}`)],
    ['historical parent segment', ['src/../docs/manual']],
    ['historical external absolute path', ['/outside-the-checkout/file']],
  ] as const)('re-evaluates a legacy %s checkout-wide without inventing its original count', async (_label, original) => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await requestMerge(MAIN_WT, ['docs/manual']);
    const id = randomUUID();
    const waiting = await requestMerge(LINKED_WT, ['docs/manual'], id);
    await handle!.pool.query('UPDATE git_merge_requests SET changed_paths=? WHERE id=?', [JSON.stringify(original), waiting.request_id]);
    await expect(requestMerge(LINKED_WT, ['docs/manual'], id)).rejects.toMatchObject({ code: 'git_director_request_conflict' });
    const status = () => svc.mergeStatus({ request_id: waiting.request_id }, host);
    expect(await status()).toMatchObject({ verdict: 'wait', changed_path_scope: 'worktree', reported_changed_path_count: null, overlap: ['.'] });
    await svc.release({ worktree_path: MAIN_WT }, host);
    expect(await status()).toMatchObject({ verdict: 'allow', changed_path_scope: 'worktree', reported_changed_path_count: null });
    expect(await status()).toMatchObject({ request_id: waiting.request_id, verdict: 'allow', changed_path_scope: 'worktree', reported_changed_path_count: null });
  });

  it('preserves the verified scope of a historical absolute path inside the registered checkout', async () => {
    await register(MAIN_WT);
    const id = randomUUID();
    const granted = await requestMerge(MAIN_WT, ['docs/manual'], id);
    await handle!.pool.query('UPDATE git_merge_requests SET changed_paths=? WHERE id=?', [
      JSON.stringify([MAIN_WT + '/docs/manual']), granted.request_id,
    ]);
    const status = await svc.mergeStatus({ request_id: granted.request_id }, host);
    expect(status).toMatchObject({ request_id: granted.request_id, verdict: 'allow' });
    expect(status).not.toHaveProperty('changed_path_scope');
    expect(await requestMerge(MAIN_WT, ['docs/manual'], id)).toMatchObject({ request_id: granted.request_id, replayed: true });
  });

  it('frees the branch when the holder releases, on the next poll', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;
    const waiting = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
    expect(waiting['verdict']).toBe('wait');

    await svc.release({ request_id: granted['request_id'] }, host);

    // Promotion is poll-driven: nothing was pushed to the waiter.
    const promoted = (await svc.mergeStatus({ request_id: waiting['request_id'] }, host)) as Record<string, unknown>;
    expect(promoted['verdict']).toBe('allow');
  });

  it('rejects an operator second lease, inactive registration and completed request', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const granted = await requestMerge(MAIN_WT, ['shared.ts']);
    const waiting = await requestMerge(LINKED_WT, ['shared.ts']);
    await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'git_director_lease_held' });
    await svc.release({ request_id: granted.request_id }, host);
    await exec(`UPDATE git_worktrees SET status='released' WHERE worktree_path='${LINKED_WT}'`);
    await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'git_director_worktree_inactive' });
    await svc.release({ request_id: waiting.request_id }, host);
    await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'git_director_request_completed' });
  });

  it('runs the resource guard on operator grants and preserves a granted lease on override retries', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const granted = await requestMerge(MAIN_WT, ['shared.ts']);
    const waiting = await requestMerge(LINKED_WT, ['shared.ts']);
    await svc.release({ request_id: granted.request_id }, host);
    const claim = randomUUID(), owner = randomUUID(), now = new Date().toISOString();
    await db.execute(sql`INSERT INTO agent_resource_claims
      (id,session_id,generation,request_id,purpose,resources,state,blockers,expires_at,created_at,updated_at)
      VALUES (${claim},${owner},1,${randomUUID()},'operator guard',
      ${JSON.stringify([{ kind: 'path', host_id: host.id, path: LINKED_WT }])},'active','[]',
      ${new Date(Date.now() + 60000).toISOString()},${now},${now})`);
    try {
      await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'resource_claim_conflict' });
    } finally { await db.execute(sql`DELETE FROM agent_resource_claims WHERE id=${claim}`); }
    const allowed = await svc.adminDecide(String(waiting.request_id), 'allow', 'Override');
    // A later identical operator retry is not a lease renewal.
    const later = new GitDirectorService({ db, settings: new SettingsService(db), now: () => new Date(Date.now() + 5000).toISOString() });
    const retried = await later.adminDecide(String(waiting.request_id), 'allow', 'Override');
    expect(retried.lease_expires_at).toBe(allowed.lease_expires_at);
  });

  it('keeps one live lease even when the arbiter explicitly allows a contender', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await requestMerge(MAIN_WT, ['shared.ts']);
    const judging = new GitDirectorService({ db, settings: new SettingsService(db),
      judge: { model: 'test', judge: async () => ({ verdict: 'allow', reason: 'Distinct blocks' }) } });
    const response = await judging.requestMerge({ worktree_path: LINKED_WT, target_branch: 'main',
      client_request_id: randomUUID(), changed_paths: ['shared.ts'] }, host);
    expect(response.verdict).toBe('wait');
    expect(rowsOf(await exec(`SELECT id FROM git_merge_requests WHERE verdict='allow' AND completed_at IS NULL`))).toHaveLength(1);
  });

  it('finds the target lease beyond 200 live grants on other branches', async () => {
    const registered = await register(MAIN_WT);
    await register(LINKED_WT);
    const now = new Date().toISOString();
    await db.insert(gitMergeRequests).values(Array.from({ length: 201 }, (_, index) => ({
      id: randomUUID(), cloneId: (registered.clone as { clone_id: string }).clone_id,
      worktreeId: String(registered.worktree_id), clientRequestId: randomUUID(),
      targetBranch: index === 200 ? 'main' : `a-${index}`, verdict: 'allow', decidedBy: 'policy',
      leaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
      requestedAt: now, decidedAt: now, createdAt: now, updatedAt: now,
    })));
    expect((await requestMerge(LINKED_WT, ['shared.ts'])).verdict).toBe('wait');
  });

  it.each(['allow', 'wait', 'deny', 'withdraw'] as const)('preserves a newer %s decision across an arbiter roundtrip', async (change) => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const holder = await requestMerge(MAIN_WT, ['shared.ts']);
    const waiting = await requestMerge(LINKED_WT, ['shared.ts']);
    let entered!: () => void, resume!: () => void;
    const consulted = new Promise<void>((resolve) => { entered = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const judging = new GitDirectorService({ db, settings: new SettingsService(db), judge: { model: 'test', judge: async () => {
      entered(); await released; return { verdict: 'allow', reason: 'Stale model result' };
    } } });
    const pending = judging.mergeStatus({ request_id: waiting.request_id }, host);
    await consulted;
    let expected: Record<string, unknown>;
    try {
      if (change === 'withdraw') {
        await svc.release({ request_id: waiting.request_id }, host);
        expected = await svc.mergeStatus({ request_id: waiting.request_id }, host);
      } else if (change === 'wait') {
        const newer = new GitDirectorService({ db, settings: new SettingsService(db), judge: { model: 'test',
          judge: async () => ({ verdict: 'wait', reason: 'Newer wait decision' }) } });
        expected = await newer.mergeStatus({ request_id: waiting.request_id }, host);
      } else {
        if (change === 'allow') await svc.release({ request_id: holder.request_id }, host);
        expected = await svc.adminDecide(String(waiting.request_id), change, 'New operator decision');
      }
    } finally { resume(); }
    const response = await pending;
    expect(response.verdict).toBe(expected.verdict);
    expect(response.reason).toBe(expected.reason);
    expect(response.lease_expires_at).toBe(expected.lease_expires_at);
  });

  it.each(['released', 'expired', 'binding', 'username', 'engine', 'archived', 'mapping'] as const)(
    'refuses a stale arbiter grant after its registration becomes %s', async (change) => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const holder = await requestMerge(MAIN_WT, ['shared.ts']);
    let stamp = isoSeconds(new Date());
    let entered!: () => void, resume!: () => void;
    const consulted = new Promise<void>((resolve) => { entered = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const judging = new GitDirectorService({ db, settings: new SettingsService(db), now: () => stamp, judge: { model: 'test', judge: async () => {
      entered(); await released; return { verdict: 'allow', reason: 'Stale model result' };
    } } });
    const pending = judging.requestMerge({ worktree_path: LINKED_WT, target_branch: 'main',
      client_request_id: randomUUID(), changed_paths: ['shared.ts'] }, host);
    const refused = expect(pending).rejects.toMatchObject({ code: ['archived', 'mapping'].includes(change)
      ? 'git_director_clone_changed' : 'git_director_worktree_changed' });
    await consulted;
    try {
      if (change === 'released') await svc.release({ worktree_path: LINKED_WT, deregister: true }, host);
      if (change === 'expired') stamp = isoSeconds(new Date(Date.parse(stamp) + 7200000));
      if (change === 'binding') await exec(`UPDATE git_worktrees SET agent_binding_generation=2 WHERE worktree_path='${LINKED_WT}'`);
      if (change === 'username' || change === 'engine') {
        await register(LINKED_WT, change === 'username' ? { username: 'new-owner' } : { engine: 'claude' });
        await svc.release({ request_id: holder.request_id }, host);
      }
      if (change === 'archived') await exec(`UPDATE git_clones SET archived_at='${stamp}' WHERE host_id=${host.id}`);
      if (change === 'mapping') await exec(`UPDATE git_clones SET clone_dir='/srv/ztest-gd/changed/.git' WHERE host_id=${host.id}`);
    }
    finally { resume(); }
    await refused;
  });

  it('uses the clock after acquiring the gate when an operator waited past lease expiry', async () => {
    await register(MAIN_WT);
    const grant = await requestMerge(MAIN_WT, ['shared.ts']);
    let stamp = isoSeconds(new Date());
    const later = new GitDirectorService({ db, settings: new SettingsService(db), now: () => stamp });
    await exec(`INSERT IGNORE INTO versions (name,version,updated_at) VALUES ('agent_messaging_enabled','0','${stamp}')`);
    const gate = await handle!.pool.getConnection();
    await gate.beginTransaction();
    await gate.query(`SELECT name FROM versions WHERE name='agent_messaging_enabled' FOR UPDATE`);
    const pending = later.adminDecide(String(grant.request_id), 'allow', 'Late override');
    const refused = expect(pending).rejects.toMatchObject({ code: 'git_director_request_completed' });
    stamp = isoSeconds(new Date(Date.parse(stamp) + 1800000));
    try { await gate.commit(); } finally { gate.release(); }
    await refused;
  });

  describe('forgotten clients', () => {
    it('reclaims a lease whose holder went quiet past its TTL', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;

      // The terminal closed. Nothing calls git_release, ever. With no bound
      // address there is no liveness to consult, so silence is the only signal
      // and both the registration and its lease age out together.
      const past = new Date(Date.now() - 86_400_000).toISOString();
      await exec(`UPDATE git_worktrees SET expires_at = '${past}' WHERE worktree_path = '${MAIN_WT}'`);
      await exec(`UPDATE git_merge_requests SET lease_expires_at = '${past}' WHERE id = '${granted['request_id']}'`);

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('allow');

      const reclaimed = rowsOf(
        await exec(`SELECT verdict, reason FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(reclaimed['verdict']).toBe('expired');
      // The reason has to record that it was abandoned rather than finished, or
      // a human reading the history cannot tell a clean merge from a vanished
      // agent. The registration went first, so the lease is reported as orphaned
      // rather than merely stale — the more specific of the two truths.
      expect(String(reclaimed['reason'])).toContain('no longer registered');
      expect(
        rowsOf(await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['status'],
      ).toBe('expired');
    });

    it('expires an unrenewed lease even while its agent is still working', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;

      // The other shape of forgetting: the agent is alive and still calling the
      // Director, it simply never released the branch it finished with. Only the
      // lease ages; the registration stays live.
      const past = new Date(Date.now() - 86_400_000).toISOString();
      await exec(`UPDATE git_merge_requests SET lease_expires_at = '${past}' WHERE id = '${granted['request_id']}'`);

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('allow');

      const reclaimed = rowsOf(
        await exec(`SELECT verdict, reason FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(reclaimed['verdict']).toBe('expired');
      expect(String(reclaimed['reason'])).toContain('never renewed');
      // The registration itself must survive: the agent never went anywhere.
      expect(
        rowsOf(await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['status'],
      ).toBe('active');
    });

    it('reclaims immediately when the fleet can see the holder\'s session ended', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;

      // Bind a dead agent address to the holder: no current_session_id means no
      // wrapper lifecycle is attached, which is the fleet's own liveness signal.
      // Its TTL is left far in the future on purpose — this must not wait it out.
      const addressId = randomUUID();
      const now = new Date().toISOString();
      await exec(
        `INSERT INTO agent_bus_addresses
           (id, address, host_id, engine, username, cwd, cwd_hash, enabled, readiness, last_seen_at, created_at, updated_at)
         VALUES ('${addressId}', 'agent:${addressId}', ${host.id}, 'claude', 'chris', '${MAIN_WT}',
                 SHA2('${MAIN_WT}', 256), 1, 'offline', '${now}', '${now}', '${now}')`,
      );
      await exec(
        `UPDATE git_worktrees SET agent_bus_address_id = '${addressId}' WHERE worktree_path = '${MAIN_WT}'`,
      );

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('allow');

      const holder = rowsOf(
        await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!;
      expect(holder['status']).toBe('abandoned');
      const reclaimed = rowsOf(
        await exec(`SELECT verdict, reason FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(reclaimed['verdict']).toBe('expired');
      expect(String(reclaimed['reason'])).toContain('no longer registered');

      await exec(`DELETE FROM agent_bus_addresses WHERE id = '${addressId}'`);
    });

    /**
     * The two halves of derived liveness, which `current_session_id` alone
     * could not tell apart.
     *
     * A registered session keeps `current_session_id` set and leaves
     * `readiness` at the 'resumable' it was given at registration — nothing
     * moves that column unless the agent calls `agent_listen`. So before
     * presence was derived, a hard-killed wrapper was indistinguishable from a
     * working one, and its branch stayed locked until the binding was reaped on
     * `bridge_expires_at`: 900s, restamped every 15s. These two cases pin both
     * directions of the fix, because a reclaim that is merely *eager* would be
     * a worse bug than the one it replaces.
     */
    const bindLiveSession = async (heartbeatAt: string, engine = 'claude', username = 'chris', bindWorktree = true) => {
      const addressId = randomUUID();
      const sessionId = randomUUID();
      const now = isoSeconds(new Date());
      await exec(
        `INSERT INTO agent_bus_addresses
           (id, address, host_id, engine, username, cwd, cwd_hash, enabled, readiness,
            current_session_id, last_seen_at, created_at, updated_at)
         VALUES ('${addressId}', 'agent:${addressId}', ${host.id}, '${engine}', '${username}', '${MAIN_WT}',
                 SHA2('${MAIN_WT}', 256), 1, 'resumable', '${sessionId}', '${now}', '${now}', '${now}')`,
      );
      await exec(
        `INSERT INTO agent_sessions
           (id, host_id, engine, username, cwd, agent_bus_address_id, invocation_kind, status,
            host_auth_fingerprint, bridge_token_hash, bridge_expires_at, started_at, heartbeat_at,
            created_at, updated_at)
         VALUES ('${sessionId}', ${host.id}, '${engine}', '${username}', '${MAIN_WT}', '${addressId}',
                 'interactive', 'active', SHA2('fp', 256), SHA2('tok', 256),
                 '${isoSeconds(new Date(Date.now() + 900_000))}', '${now}', '${heartbeatAt}',
                 '${now}', '${now}')`,
      );
      if (bindWorktree) {
        await exec(
          `UPDATE git_worktrees SET agent_bus_address_id = '${addressId}' WHERE worktree_path = '${MAIN_WT}'`,
        );
      }
      return { addressId, sessionId };
    };

    const cleanupBinding = async (ids: { addressId: string; sessionId: string }) => {
      await exec(`DELETE FROM agent_sessions WHERE id = '${ids.sessionId}'`);
      await exec(`DELETE FROM agent_bus_addresses WHERE id = '${ids.addressId}'`);
    };

    it.each(['codex', 'claude', 'grok', 'kimi'])('binds a unique live %s caller without a username and reclaims it on exit', async (engine) => {
      const ids = await bindLiveSession(isoSeconds(new Date()), engine, 'chris', false);
      try {
        await register(MAIN_WT, { engine, username: undefined });
        const bound = rowsOf(await exec(`SELECT username, engine, agent_bus_address_id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!;
        expect(bound).toMatchObject({ username: 'chris', engine, agent_bus_address_id: ids.addressId });
        const granted = await requestMerge(MAIN_WT, ['api/a.ts']);
        await exec(`UPDATE agent_bus_addresses SET current_session_id = NULL WHERE id = '${ids.addressId}'`);
        await svc.list({ scope: 'host' }, host);
        expect(rowsOf(await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['status']).toBe('abandoned');
        expect(rowsOf(await exec(`SELECT verdict FROM git_merge_requests WHERE id = '${granted['request_id']}'`))[0]!['verdict']).toBe('expired');
      } finally {
        await cleanupBinding(ids);
      }
    });

    it('does not guess between live users but binds an explicit matching username', async () => {
      const first = await bindLiveSession(isoSeconds(new Date()), 'codex', 'chris', false);
      const second = await bindLiveSession(isoSeconds(new Date()), 'codex', 'other', false);
      try {
        await register(MAIN_WT, { engine: 'codex', username: undefined });
        expect(rowsOf(await exec(`SELECT agent_bus_address_id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['agent_bus_address_id']).toBeNull();
        await register(MAIN_WT, { engine: 'codex', username: 'chris' });
        expect(rowsOf(await exec(`SELECT agent_bus_address_id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['agent_bus_address_id']).toBe(first.addressId);
      } finally {
        await cleanupBinding(first);
        await cleanupBinding(second);
      }
    });

    it('ignores a stale address when inferring the unique live caller', async () => {
      const stale = await bindLiveSession(isoSeconds(new Date(Date.now() - 600_000)), 'grok', 'old-user', false);
      const live = await bindLiveSession(isoSeconds(new Date()), 'grok', 'chris', false);
      try {
        await register(MAIN_WT, { engine: 'grok', username: undefined });
        expect(rowsOf(await exec(`SELECT agent_bus_address_id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['agent_bus_address_id']).toBe(live.addressId);
      } finally {
        await cleanupBinding(stale);
        await cleanupBinding(live);
      }
    });

    it('reclaims a bound holder whose heartbeat stopped, without waiting out the TTL', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(granted['verdict']).toBe('allow');

      // Registered and still bound — `current_session_id` is set and `readiness`
      // reads 'resumable' — but the wrapper died ten minutes ago. The old
      // blocklist called this alive and held the branch.
      const ids = await bindLiveSession(isoSeconds(new Date(Date.now() - 600_000)));

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('allow');

      const holder = rowsOf(
        await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!;
      // 'abandoned', not 'expired': the fleet saw the agent go, it did not
      // merely run out of clock. The two words mean different things in `stale`.
      expect(holder['status']).toBe('abandoned');
      const reclaimed = rowsOf(
        await exec(`SELECT verdict, reason FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(reclaimed['verdict']).toBe('expired');
      expect(String(reclaimed['reason'])).toContain('no longer registered');

      await cleanupBinding(ids);
    });

    it('leaves a heartbeating holder alone, however quiet it has been', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      await requestMerge(MAIN_WT, ['api/a.ts']);

      // Same shape, one field different: the wrapper is still ticking. An agent
      // thinking its way through a long tool call must not lose its branch.
      const ids = await bindLiveSession(isoSeconds(new Date()));
      // The registration's one-hour fallback must not override fresh fleet
      // liveness, nor let a second registrant steal this holder's live lease.
      const past = isoSeconds(new Date(Date.now() - 86_400_000));
      await exec(`UPDATE git_worktrees SET expires_at = '${past}' WHERE worktree_path = '${MAIN_WT}'`);

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('wait');

      const holder = rowsOf(
        await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!;
      expect(holder['status']).toBe('active');

      await expect(register(MAIN_WT, { username: 'another-user' })).rejects.toMatchObject({ code: 'git_director_lease_held' });

      await cleanupBinding(ids);
    });

    it('keeps an unbound registration alive when its holder only renews the merge lease', async () => {
      await register(MAIN_WT);
      const granted = await requestMerge(MAIN_WT, ['api/a.ts']);
      const past = isoSeconds(new Date(Date.now() - 86_400_000));
      await exec(`UPDATE git_worktrees SET expires_at = '${past}' WHERE worktree_path = '${MAIN_WT}'`);
      const renewed = await svc.mergeStatus({ request_id: granted['request_id'] }, host);
      expect(renewed).toMatchObject({ verdict: 'allow', renewed: true });
      const row = rowsOf(await exec(`SELECT status, expires_at FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!;
      expect(row['status']).toBe('active');
      expect(String(row['expires_at']) > past).toBe(true);
    });

    it('does not revive an expired lease when refreshing its registration', async () => {
      await register(MAIN_WT);
      const granted = await requestMerge(MAIN_WT, ['api/a.ts']);
      const past = isoSeconds(new Date(Date.now() - 86_400_000));
      await exec(`UPDATE git_merge_requests SET lease_expires_at = '${past}' WHERE id = '${granted['request_id']}'`);
      const expired = await svc.mergeStatus({ request_id: granted['request_id'] }, host);
      expect(expired['verdict']).toBe('expired');
      expect(expired['renewed']).not.toBe(true);
    });

    it('keeps an agent alive while it only watches, which is what polling looks like', async () => {
      await register(MAIN_WT);
      const past = new Date(Date.now() - 86_400_000).toISOString();
      await exec(`UPDATE git_worktrees SET expires_at = '${past}' WHERE worktree_path = '${MAIN_WT}'`);

      // The shape this feature exists for: an agent mid-task polling git_list to
      // notice a peer. It touches no other tool for an hour, and reaping it for
      // "silence" while it is looking straight at us would be exactly wrong.
      const listed = (await svc.list({ scope: 'host', worktree_path: MAIN_WT }, host)) as Record<string, unknown>;
      const clone = (listed['clones'] as Array<Record<string, unknown>>)[0]!;
      expect((clone['worktrees'] as unknown[])).toHaveLength(1);

      const row = rowsOf(
        await exec(`SELECT status, expires_at FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!;
      expect(row['status']).toBe('active');
      expect(String(row['expires_at']) > past).toBe(true);
    });

    it('pages a summary listing and keeps the caller\'s own clone first', async () => {
      await register(MAIN_WT, { task: 'long '.repeat(100) });
      await register('/srv/ztest-gd/other', { clone_dir: '/srv/ztest-gd/other/.git', repo_root: '/srv/ztest-gd/other' });
      // The other clone is the more recently seen one, so only the own-first rule
      // can put MAIN_WT on page one.
      const mainClone = '/srv/ztest-gd/repo';
      const page1 = (await svc.list({ scope: 'host', worktree_path: MAIN_WT, limit: 1 }, host)) as Record<string, unknown>;
      expect(page1).toMatchObject({ detail: 'summary', count: 1, total: 2, truncated: true, next_offset: 1 });
      const first = (page1['clones'] as Array<Record<string, unknown>>)[0]!;
      expect(first['repo_root']).toBe(mainClone);
      expect(first).toMatchObject({ worktree_count: 1, lease_count: 0, stale_count: 0 });
      expect(first).not.toHaveProperty('stale');

      const page2 = (await svc.list({ scope: 'host', worktree_path: MAIN_WT, limit: 1, offset: 1 }, host)) as Record<
        string,
        unknown
      >;
      expect(page2).toMatchObject({ count: 1, truncated: false, next_offset: null });
      expect((page2['clones'] as Array<Record<string, unknown>>)[0]!['repo_root']).toBe('/srv/ztest-gd/other');

      const full = (await svc.list({ scope: 'host', detail: 'full' }, host)) as Record<string, unknown>;
      expect(full).toMatchObject({ detail: 'full', count: 2 });
      expect((full['clones'] as Array<Record<string, unknown>>)[0]).toHaveProperty('stale');
    });

    it('lets an unregistered path look around without erroring', async () => {
      // git_list is how an agent looks BEFORE it registers; refusing an unknown
      // worktree_path would invert the order the guidance tells it to work in.
      const listed = (await svc.list({ scope: 'host', worktree_path: '/srv/ztest-gd/never-seen' }, host)) as Record<
        string,
        unknown
      >;
      expect(listed['scope']).toBe('host');
    });

    describe('reported HEAD is a labelled snapshot, never a live read', () => {
      const listedSelf = async (args: Record<string, unknown>) => {
        const listed = (await svc.list({ scope: 'clone', worktree_path: MAIN_WT, ...args }, host)) as Record<
          string,
          unknown
        >;
        const clone = (listed['clones'] as Array<Record<string, unknown>>)[0]!;
        return (clone['worktrees'] as Array<Record<string, unknown>>).find((w) => w['worktree_path'] === MAIN_WT)!;
      };
      const PAST = '2026-01-01T00:00:00Z';

      it('stamps head_observed_at when git_register reports a head', async () => {
        await register(MAIN_WT, { head_sha: 'aaaa1111' });
        const self = await listedSelf({});
        expect(self['head_sha']).toBe('aaaa1111');
        expect(typeof self['head_observed_at']).toBe('string');
      });

      it('leaves head_sha and head_observed_at alone on a plain heartbeat', async () => {
        // The reported bug: heartbeat_at advanced while head_sha silently stayed
        // old, and nothing said it was old.
        await register(MAIN_WT, { head_sha: 'aaaa1111' });
        await exec(
          `UPDATE git_worktrees SET heartbeat_at = '${PAST}', head_observed_at = '${PAST}' WHERE worktree_path = '${MAIN_WT}'`,
        );
        const self = await listedSelf({});
        expect(self['head_sha']).toBe('aaaa1111');
        expect(self['head_observed_at']).toBe(PAST);
        expect(String(self['heartbeat_at']) > PAST).toBe(true);
      });

      it('refreshes the recorded head and branch when git_list carries them', async () => {
        await register(MAIN_WT, { head_sha: 'aaaa1111' });
        await exec(`UPDATE git_worktrees SET head_observed_at = '${PAST}' WHERE worktree_path = '${MAIN_WT}'`);
        const self = await listedSelf({ head_sha: 'bbbb2222', branch: 'release' });
        expect(self['head_sha']).toBe('bbbb2222');
        expect(self['branch']).toBe('release');
        expect(String(self['head_observed_at']) > PAST).toBe(true);

        // Branch alone does not restamp the HEAD observation.
        await exec(`UPDATE git_worktrees SET head_observed_at = '${PAST}' WHERE worktree_path = '${MAIN_WT}'`);
        const branchOnly = await listedSelf({ branch: 'main' });
        expect(branchOnly['branch']).toBe('main');
        expect(branchOnly['head_sha']).toBe('bbbb2222');
        expect(branchOnly['head_observed_at']).toBe(PAST);
      });

      it('ignores a reported head for an unregistered path instead of creating one', async () => {
        await svc.list({ scope: 'host', worktree_path: '/srv/ztest-gd/never-seen', head_sha: 'cccc3333' }, host);
        const rows = rowsOf(
          await exec(`SELECT id FROM git_worktrees WHERE worktree_path = '/srv/ztest-gd/never-seen'`),
        );
        expect(rows).toHaveLength(0);
      });
    });

    it('keeps a live-but-quiet agent alive: any call is proof of life', async () => {
      await register(MAIN_WT);
      const past = new Date(Date.now() - 86_400_000).toISOString();
      await exec(`UPDATE git_worktrees SET expires_at = '${past}' WHERE worktree_path = '${MAIN_WT}'`);

      // The agent was busy, not gone. Touching any tool that names its worktree
      // must revive the registration rather than leave it reaped.
      await svc.join({ worktree_path: MAIN_WT, task: 'still here' }, host);
      const row = rowsOf(
        await exec(`SELECT status, expires_at FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!;
      expect(row['status']).toBe('active');
      expect(String(row['expires_at']) > past).toBe(true);
    });

    it('still shows a reclaimed registration, rather than pretending nobody was there', async () => {
      await register(MAIN_WT, { task: 'refactor the arbiter' });
      await svc.join({ worktree_path: MAIN_WT, task: 'refactor the arbiter' }, host);
      const past = new Date(Date.now() - 86_400_000).toISOString();
      await exec(`UPDATE git_worktrees SET expires_at = '${past}' WHERE worktree_path = '${MAIN_WT}'`);

      // The default summary keeps only the count; detail "full" lists the rows.
      const summary = (await svc.list({ scope: 'host' }, host)) as Record<string, unknown>;
      expect((summary['clones'] as Array<Record<string, unknown>>)[0]).toMatchObject({ stale_count: 1, worktrees: [] });

      const listed = (await svc.list({ scope: 'host', detail: 'full' }, host)) as Record<string, unknown>;
      const clone = (listed['clones'] as Array<Record<string, unknown>>)[0]!;
      expect(clone['worktrees']).toEqual([]);
      const stale = clone['stale'] as Array<Record<string, unknown>>;
      expect(stale).toHaveLength(1);
      expect(stale[0]!['worktree_path']).toBe(MAIN_WT);
      expect(stale[0]!['status']).toBe('expired');
      expect(stale[0]!['task']).toBe('refactor the arbiter');
    });

    it('lets an operator evict a registration that is still technically alive', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;
      const worktreeId = rowsOf(
        await exec(`SELECT id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!['id'];

      // Neither automatic signal fires here: the TTL is running and there is no
      // address to declare dead. A human who already knows is the third case.
      const out = (await svc.adminEvictWorktree(String(worktreeId))) as Record<string, unknown>;
      expect(out['released']).toBe(1);

      const lease = rowsOf(
        await exec(`SELECT verdict FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(lease['verdict']).toBe('withdrawn');

      const next = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(next['verdict']).toBe('allow');
    });
  });

  it('re-decides a waiting request in place instead of minting a row per poll', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await requestMerge(MAIN_WT, ['api/a.ts']);
    const waiting = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
    const requestId = String(waiting['request_id']);

    const first = (await svc.mergeStatus({ request_id: requestId }, host)) as Record<string, unknown>;
    const second = (await svc.mergeStatus({ request_id: requestId }, host)) as Record<string, unknown>;

    // The id the caller was handed has to stay valid, or an agent following the
    // tool description polls a row that stops being updated.
    expect(first['request_id']).toBe(requestId);
    expect(second['request_id']).toBe(requestId);
    expect(second['verdict']).toBe('wait');

    // And each poll must not read as another contender. Left unchecked, the
    // queue shown to the arbiter grew the longer somebody waited.
    const rows = rowsOf(
      await exec(
        `SELECT id FROM git_merge_requests
          WHERE worktree_id = (SELECT id FROM git_worktrees WHERE worktree_path = '${LINKED_WT}')`,
      ),
    );
    expect(rows).toHaveLength(1);
    expect(Number(second['queue_depth'] ?? 0)).toBe(0);
  });

  it('refuses to hand a held lease to a different agent by re-registering', async () => {
    await register(MAIN_WT);
    await requestMerge(MAIN_WT, ['api/a.ts']);
    await expect(register(MAIN_WT, { username: 'someone-else' })).rejects.toMatchObject({
      code: 'git_director_lease_held',
    });
  });

  it('lists clones with set-based reads that match the per-clone wire helpers', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await register('/srv/ztest-gd/wt-quiet', { branch: 'feat/quiet' });
    await requestMerge(MAIN_WT, ['api/a.ts']);
    await requestMerge(LINKED_WT, ['api/a.ts']);
    // More decisions than one page of history, plus retired and released registrations.
    const clone = rowsOf(await exec(`SELECT id FROM git_clones WHERE host_id = ${host.id}`))[0]!['id'] as string;
    const worktree = rowsOf(await exec(`SELECT id FROM git_worktrees WHERE clone_id = '${clone}' LIMIT 1`))[0]!['id'] as string;
    for (let i = 0; i < 30; i++) {
      const at = isoSeconds(new Date(Date.now() - (i + 1) * 60_000));
      await exec(
        `INSERT INTO git_merge_requests (id, clone_id, worktree_id, client_request_id, target_branch, verdict, decided_by, requested_at, decided_at, completed_at, created_at, updated_at)
         VALUES ('${randomUUID()}', '${clone}', '${worktree}', '${randomUUID()}', 'main', 'allow', 'policy', '${at}', '${at}', '${at}', '${at}', '${at}')`,
      );
    }
    await exec(`UPDATE git_worktrees SET status = 'abandoned', released_at = '${isoSeconds(new Date())}' WHERE worktree_path = '/srv/ztest-gd/wt-quiet'`);

    const listed = (await svc.adminClones()).filter((row) => row['fqdn'] === FQDN);
    expect(listed).toHaveLength(1);
    const now = new Date().toISOString();
    const helpers = svc as unknown as Record<string, (db: TestDb, id: string, now: string) => Promise<unknown>>;
    expect(listed[0]!['worktrees']).toEqual(await helpers['worktreeWire']!(db, clone, now));
    const leasesById = (rows: unknown) => [...(rows as Array<Record<string, unknown>>)].sort((a, b) => String(a['request_id']).localeCompare(String(b['request_id'])));
    expect(leasesById(listed[0]!['leases'])).toEqual(leasesById(await helpers['leaseWire']!(db, clone, now)));
    expect(listed[0]!['stale']).toEqual(await helpers['staleWire']!(db, clone, now));
    expect((listed[0]!['recent'] as unknown[]).length).toBe(25);
    // Decisions in the same second have no defined order; compare them as sets.
    const byId = (rows: unknown) => [...(rows as Array<Record<string, unknown>>)].sort((x, y) => String(x['request_id']).localeCompare(String(y['request_id'])));
    expect(byId(listed[0]!['recent'])).toEqual(byId(await helpers['recentWire']!(db, clone, now)));
    expect((listed[0]!['stale'] as Array<Record<string, unknown>>).map((w) => w['status'])).toEqual(['abandoned']);
  });

  it('archives a dormant clone and revives the same row when its agent returns', async () => {
    const DAY = 86_400_000;
    const at = (ms: number) => new GitDirectorService({ db, settings: new SettingsService(db), now: () => new Date(Date.now() + ms).toISOString(), cloneArchiveDays: 14 });
    const first = await register(MAIN_WT);
    const cloneId = (first.clone as Record<string, unknown>).clone_id;
    await requestMerge(MAIN_WT, ['dormant.ts']);
    await svc.release({ worktree_path: MAIN_WT, deregister: true }, host);
    const archivedAt = async () => rowsOf(await exec(`SELECT archived_at FROM git_clones WHERE id = '${cloneId}'`))[0]?.archived_at ?? null;

    await at(13 * DAY).list({}, host);
    expect(await archivedAt()).toBeNull();
    const later = at(15 * DAY);
    const hidden = await later.list({ include_idle: true }, host);
    expect(await archivedAt()).not.toBeNull();
    expect(hidden).toMatchObject({ clones: [], archived_omitted: 1 });
    expect((await later.list({ include_archived: true }, host)).clones).toMatchObject([{ clone_id: cloneId, archived_at: await archivedAt() }]);
    expect(await later.adminClones()).toEqual([]);
    // Nothing is deleted: the registration and its merge history stay.
    expect(rowsOf(await exec(`SELECT id FROM git_worktrees WHERE clone_id = '${cloneId}'`))).toHaveLength(1);
    expect(rowsOf(await exec(`SELECT id FROM git_merge_requests WHERE clone_id = '${cloneId}'`))).toHaveLength(1);

    // Re-registering without clone_dir finds the archived mapping instead of
    // minting a second clone keyed on the worktree path.
    const back = await later.register({ worktree_path: MAIN_WT, branch: 'main', username: 'chris' }, host);
    expect(back).toMatchObject({ registered: true, clone_unarchived: true, worktree_id: first.worktree_id });
    expect((back.clone as Record<string, unknown>).clone_id).toBe(cloneId);
    expect(await archivedAt()).toBeNull();
    expect(rowsOf(await exec(`SELECT id FROM git_clones WHERE host_id = ${host.id}`))).toHaveLength(1);

    // A retired registration coming back through git_join revives its clone too.
    await later.release({ worktree_path: MAIN_WT, deregister: true }, host);
    const muchLater = at(30 * DAY);
    await muchLater.list({}, host);
    expect(await archivedAt()).not.toBeNull();
    const joined = await muchLater.join({ worktree_path: MAIN_WT, task: 'back again' }, host);
    expect((joined.clone as Record<string, unknown>).clone_id).toBe(cloneId);
    expect(await archivedAt()).toBeNull();
    expect((await muchLater.list({}, host)).clones).toMatchObject([{ clone_id: cloneId }]);
  });

  it('does not archive a clone while a registration is live', async () => {
    await register(MAIN_WT);
    const later = new GitDirectorService({ db, settings: new SettingsService(db), now: () => new Date(Date.now() + 30 * 86_400_000).toISOString() });
    await later.list({}, host);
    // The silent registration expires on this pass; the clone stays listed until a later one.
    expect(rowsOf(await exec(`SELECT archived_at FROM git_clones WHERE host_id = ${host.id}`))[0]?.archived_at).toBeNull();
  });

  it('applies its migration twice without error', async () => {
    for (const file of MIGRATIONS) {
      for (const stmt of splitSqlStatements(readFileSync(file, 'utf8'))) await exec(stmt);
    }
    expect(rowsOf(await exec(`SHOW TABLES LIKE 'git_%'`))).toHaveLength(3);
  });
});
