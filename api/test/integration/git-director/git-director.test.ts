import { describe, it, expect, afterAll, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { GitDirectorService, GIT_DIRECTOR_ENABLED_FLAG, MERGE_GRANT_STEPS } from '../../../src/services/git-director.js';
import { SettingsService } from '../../../src/services/settings.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { splitSqlStatements } from '../../../src/db/migration-sql.js';
import { gitMergeRequests, hosts, type Host } from '../../../src/db/schema.js';
import { OWNER_RECONNECT_GRACE_MS } from '../../../src/control-plane/state/owner-liveness.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import type { Engine } from '../../../src/util/engine.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { launchAgent, removeHost, type NativeAgent } from '../../helpers/native-session.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

/**
 * The Git Director behind the control-plane owner, over real MySQL: what it
 * decides has to survive in the tables, and a restart (`owner.sync()`) has to
 * read the same state back.
 *
 * Two worktrees of one checkout collapse onto one `git_clones` row. The live
 * lease is the merge request with `verdict='allow'` and an unexpired TTL. A
 * registration belongs to the native process that made it: it is held while
 * that process is connected and is given up once the process is gone for good,
 * so an agent that closed its terminal mid-merge does not block its branch.
 *
 * Every worktree has its own agent here. Scope coordination is off, so merges
 * need no resource claims; `agent-coordination/coordination.test.ts` covers those.
 *
 * The judge is deliberately absent from most of this file: with no arbiter wired
 * every contended decision takes the deterministic fallback, which is exactly
 * the path that must keep working when inference is unreachable.
 */

const MIGRATIONS = ['0025_add_git_director.sql', '0073_git_worktree_head_observed_at.sql', '0087_git_worktree_notice_binding.sql', '0088_git_merge_reported_outcome.sql', '0228_git_merge_request_outcome.sql'].map((f) =>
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
  let owner: SqlOwner;
  let bus: AgentMessagingService;
  let svc: GitDirectorService;
  let host: Host;
  const agents = new Map<string, NativeAgent>();

  const exec = async (q: string) => db.execute(sql.raw(q));
  // Server-authored stamps drop milliseconds; presence compares these strings
  // lexically, and '…00.000Z' sorts before '…00Z', so a millisecond-precision
  // fixture would read as older than it is.
  const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rowsOf = (res: unknown): Array<Record<string, unknown>> => {
    const first = Array.isArray(res) ? (res[0] as unknown) : res;
    return Array.isArray(first) ? (first as Array<Record<string, unknown>>) : [];
  };

  /** Changes rows outside the Director, as an earlier release or another process left them. */
  const store = async (q: string) => { await exec(q); await owner.sync(); };
  /** The connected agent of a worktree; the first call launches it. */
  const agent = async (path: string, engine: Engine = 'claude', username = 'dev') => {
    const key = `${path} ${engine} ${username}`;
    const known = agents.get(key) ?? await launchAgent(owner, bus, host, { engine, username, path, commonDir: CLONE_DIR, remote: REMOTE });
    agents.set(key, known);
    return known;
  };
  /** The agent is gone: its process ended the session, or only its connection broke. */
  const leave = async (who: NativeAgent, how: 'finished' | 'disconnected') => {
    agents.delete(`${who.path} ${who.engine} ${who.username}`);
    who.native.detach();
    if (how === 'finished') await bus.finishSession(who.id, who.token, 'completed');
  };
  const director = (deps: Partial<ConstructorParameters<typeof GitDirectorService>[0]> = {}) =>
    new GitDirectorService({ db: owner.db, settings: new SettingsService(owner.db), ...deps });

  const register = async (path: string, extra: Record<string, unknown> = {}, who?: NativeAgent, at = svc) =>
    (who ?? await agent(path, extra.engine as Engine | undefined, extra.username as string | undefined)).as(() => at.register(
      {
        worktree_path: path,
        clone_dir: CLONE_DIR,
        repo_root: MAIN_WT,
        remote_url: REMOTE,
        branch: path === MAIN_WT ? 'main' : 'feat/a',
        username: 'dev',
        engine: 'claude',
        ...extra,
      },
      host,
    ));

  const requestMerge = async (path: string, paths: string[], clientId = randomUUID(), at = svc) =>
    (await agent(path)).as(() => at.requestMerge(
      {
        worktree_path: path,
        target_branch: 'main',
        client_request_id: clientId,
        base_sha: 'aaaa',
        head_sha: 'bbbb',
        changed_paths: paths,
      },
      host,
    ));
  const join = async (path: string, args: Record<string, unknown> = {}, at = svc) =>
    (await agent(path)).as(() => at.join({ worktree_path: path, ...args }, host));
  /** The requesting agent polls its own merge request. */
  const poll = async (path: string, requestId: unknown, at = svc) =>
    (await agent(path)).as(() => at.mergeStatus({ request_id: requestId }, host));
  const release = async (path: string, args: Record<string, unknown> = { worktree_path: path }, at = svc) =>
    (await agent(path)).as(() => at.release(args, host));

  beforeAll(async () => {
    db = handle!.db;
    for (const file of MIGRATIONS) {
      for (const stmt of splitSqlStatements(readFileSync(file, 'utf8'))) await exec(stmt);
    }
    const now = new Date().toISOString();
    // Retrying a failed run must not leave orphan registrations under the same
    // fixture paths after replacing its host ID.
    for (const row of rowsOf(await exec(`SELECT id FROM hosts WHERE fqdn = '${FQDN}'`))) await removeHost(db, Number(row['id']));
    await exec(
      `INSERT INTO hosts (fqdn, api_key, status, secure, engines, created_at, updated_at)
       VALUES ('${FQDN}', SHA2('${FQDN}', 256), 'active', 1, 'codex,claude,grok,kimi', '${now}', '${now}')`,
    );
    host = (await db.select().from(hosts).where(eq(hosts.fqdn, FQDN)))[0]!;
    for (const [name, version] of [['agent_messaging_enabled', '1'], [GIT_DIRECTOR_ENABLED_FLAG, '1'], ['agent_coordination_enabled', '0']])
      await exec(`INSERT INTO versions (name, version, updated_at) VALUES ('${name}', '${version}', '${now}') ON DUPLICATE KEY UPDATE version = VALUES(version)`);
    owner = await sqlOwner(db);
    bus = new AgentMessagingService(owner.db, loadTestEnv(), testKeyring());
    svc = director();
  });

  beforeEach(async () => {
    await exec(`DELETE FROM git_merge_requests WHERE clone_id IN (SELECT id FROM git_clones WHERE host_id = ${host.id})`);
    await exec(`DELETE FROM git_worktrees WHERE host_id = ${host.id}`);
    await store(`DELETE FROM git_clones WHERE host_id = ${host.id}`);
  });

  afterAll(async () => {
    owner?.close();
    if (host) await removeHost(db, host.id);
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

  it('reassigns a path to its reported clone once the wrong mapping is given up, and withdraws only its own queued request', async () => {
    const old = await register(MAIN_WT);
    await register(LINKED_WT);
    const holder = await requestMerge(LINKED_WT, ['shared.ts']);
    const queued = await requestMerge(MAIN_WT, ['shared.ts']);
    expect(queued.verdict).toBe('wait');
    const correct = { clone_dir: '/srv/ztest-gd/correct/.git' };
    // A live mapping keeps others out, so it is never replaced on the side.
    await expect(register(MAIN_WT, correct)).rejects.toMatchObject({ code: 'git_director_owner_uncertain' });
    expect((await poll(MAIN_WT, queued.request_id)).verdict).toBe('wait');
    await release(MAIN_WT, { worktree_path: MAIN_WT, deregister: true });
    const current = await register(MAIN_WT, correct);
    expect(current.worktree_id).not.toBe(old.worktree_id);
    const joined = await join(MAIN_WT, { task: 'correct clone' });
    expect(joined.clone).toEqual(current.clone);
    const listed = await svc.list({ scope: 'clone', worktree_path: MAIN_WT }, host);
    expect((listed.clones as Array<Record<string, unknown>>)[0]?.clone_id).toBe(
      (current.clone as Record<string, unknown>).clone_id,
    );
    expect(
      rowsOf(await exec(`SELECT status FROM git_worktrees WHERE id = '${old.worktree_id}'`))[0]?.status,
    ).toBe('superseded');
    expect(
      rowsOf(await exec(`SELECT verdict, outcome FROM git_merge_requests WHERE id = '${queued.request_id}'`))[0],
    ).toMatchObject({ verdict: 'wait', outcome: 'withdrawn' });
    expect(
      rowsOf(await exec(`SELECT verdict FROM git_merge_requests WHERE id = '${holder.request_id}'`))[0]
        ?.verdict,
    ).toBe('allow');
    await release(MAIN_WT, { worktree_path: MAIN_WT, deregister: true });
    const revived = await register(MAIN_WT, { clone_dir: undefined });
    expect((revived.clone as Record<string, unknown>).clone_id).toBe(
      (current.clone as Record<string, unknown>).clone_id,
    );
  });

  it('requires explicit registration to repair legacy duplicates instead of reviving the first row', async () => {
    const old = await register(MAIN_WT);
    await release(MAIN_WT, { worktree_path: MAIN_WT, deregister: true });
    const correct = await register(MAIN_WT, { clone_dir: '/srv/ztest-gd/correct/.git' });
    await store(`UPDATE git_worktrees SET status = 'released' WHERE id = '${old.worktree_id}'`);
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
    const refreshed = await register(LINKED_WT, { clone_dir: undefined, repo_root: undefined, remote_url: undefined });
    expect(refreshed.worktree_id).toBe(before.worktree_id);
    expect((refreshed.clone as Record<string, unknown>).clone_id).toBe((before.clone as Record<string, unknown>).clone_id);
    expect(refreshed.superseded_registrations).toEqual([]);
    await release(LINKED_WT, { request_id: granted.request_id, worktree_path: LINKED_WT });
  });

  // The served guidance only points at `next_step` (feedback b7c4c3fb), so every live grant has to carry it.
  it('answers a live grant, and nothing else, with the merge steps', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const granted = await requestMerge(LINKED_WT, ['steps.ts']);
    expect(granted).toMatchObject({ verdict: 'allow', next_step: MERGE_GRANT_STEPS });
    expect(await poll(LINKED_WT, granted.request_id)).toMatchObject({ verdict: 'allow', next_step: MERGE_GRANT_STEPS });
    const waiting = await requestMerge(MAIN_WT, ['steps.ts']);
    expect(waiting.verdict).toBe('wait');
    expect(waiting).not.toHaveProperty('next_step');
    await release(LINKED_WT, { request_id: granted.request_id, worktree_path: LINKED_WT });
    expect(await poll(LINKED_WT, granted.request_id)).not.toHaveProperty('next_step');
    // The waiter that is promoted by polling gets them with its grant.
    expect(await poll(MAIN_WT, waiting.request_id)).toMatchObject({ verdict: 'allow', next_step: MERGE_GRANT_STEPS });
  });

  it('never transfers or retires a registration with a live merge lease', async () => {
    const old = await register(MAIN_WT);
    const granted = await requestMerge(MAIN_WT, ['movie.blend']);
    await expect(register(MAIN_WT, { clone_dir: '/srv/ztest-gd/correct/.git' })).rejects.toMatchObject({
      code: 'git_director_owner_uncertain',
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

  it('lets only one of two concurrent registrations map a path to a clone', async () => {
    const results = await Promise.allSettled([
      register(MAIN_WT, { clone_dir: '/srv/ztest-gd/first/.git' }),
      register(MAIN_WT, { clone_dir: '/srv/ztest-gd/second/.git' }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find((result) => result.status === 'rejected')!;
    expect(refused.reason).toMatchObject({ code: 'git_director_owner_uncertain' });
    const active = rowsOf(
      await exec(`SELECT id, clone_id FROM git_worktrees WHERE host_id = ${host.id} AND status = 'active'`),
    );
    expect(active).toHaveLength(1);
    const joined = await join(MAIN_WT);
    expect(joined.worktree_id).toBe(active[0]?.id);
  });

  it('resolves the canonical registration beyond four superseded historical rows', async () => {
    let current: Record<string, unknown> = {};
    for (let i = 0; i < 6; i++) {
      if (i) await release(MAIN_WT, { worktree_path: MAIN_WT, deregister: true });
      current = await register(MAIN_WT, { clone_dir: `/srv/ztest-gd/clone-${i}/.git` });
    }
    const joined = await join(MAIN_WT);
    expect(joined.worktree_id).toBe(current.worktree_id);
  });

  it('clears explicit empty paths while preserving paths omitted by a heartbeat', async () => {
    await register(MAIN_WT);
    await join(MAIN_WT, { paths: ['keys'] });
    expect((await join(MAIN_WT)).declared_paths).toEqual(['keys']);
    const cleared = await join(MAIN_WT, { task: 'Read-only review', paths: [] });
    expect(cleared.declared_paths).toEqual([]);
    expect((await join(MAIN_WT)).declared_paths).toEqual([]);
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
    await join(MAIN_WT, { task: 'room chats', target_branch: 'main', paths: ['frontend/e2e', 'docs', 'CHANGELOG.md'] });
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

  it('ignores peer declarations aimed at a different target branch', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await join(MAIN_WT, { target_branch: 'release', paths: ['docs'] });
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

  it('keeps a complete bounded scope through a wait, durable retry, grant and later polls', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const paths = Array.from({ length: 673 }, (_, n) => `docs/part-${n}.md`);
    const joined = await join(LINKED_WT, { paths });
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
    await release(MAIN_WT);
    expect(await poll(LINKED_WT, waiting.request_id)).toMatchObject({
      verdict: 'allow', changed_path_scope: 'worktree', reported_changed_path_count: 673,
    });
    expect(await poll(LINKED_WT, waiting.request_id)).toMatchObject({ verdict: 'allow', reported_changed_path_count: 673 });
    expect(await poll(LINKED_WT, waiting.request_id)).toMatchObject({ verdict: 'allow', reported_changed_path_count: 673 });
  });

  it('validates every path and canonicalizes absolute paths within this checkout', async () => {
    await register(MAIN_WT);
    const paths = Array.from({ length: 510 }, (_, n) => `group-${n}`);
    const scoped = await join(MAIN_WT, { paths: [MAIN_WT + '/docs/', './docs', '*', 'name '] });
    expect(scoped.declared_paths).toEqual(['docs', '*', 'name ']);
    for (const invalid of ['', '../other', '/other/repo', 'x'.repeat(1025), 'a\0b', 7]) {
      await expect(join(MAIN_WT, { paths: [...paths, invalid] })).rejects.toThrow();
      await expect(svc.requestMerge({ worktree_path: MAIN_WT, target_branch: 'main', client_request_id: randomUUID(), changed_paths: [...paths, invalid] }, host)).rejects.toThrow();
    }
    expect((await join(MAIN_WT)).declared_paths).toEqual(scoped.declared_paths);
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
    await owner.sync();
    await expect(requestMerge(LINKED_WT, ['docs/manual'], id)).rejects.toMatchObject({ code: 'git_director_request_conflict' });
    const status = () => poll(LINKED_WT, waiting.request_id);
    expect(await status()).toMatchObject({ verdict: 'wait', changed_path_scope: 'worktree', reported_changed_path_count: null, overlap: ['.'] });
    await release(MAIN_WT);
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
    await owner.sync();
    const status = await poll(MAIN_WT, granted.request_id);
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

    await release(MAIN_WT, { request_id: granted['request_id'] });

    // Promotion is poll-driven: nothing was pushed to the waiter.
    const promoted = (await poll(LINKED_WT, waiting['request_id'])) as Record<string, unknown>;
    expect(promoted['verdict']).toBe('allow');
  });

  it('answers a poll for a completed request older than the working set from MySQL', async () => {
    await register(MAIN_WT);
    const granted = (await requestMerge(MAIN_WT, ['api/old.ts'])) as Record<string, unknown>;
    await release(MAIN_WT, { request_id: granted['request_id'] });
    const clone = rowsOf(await exec(`SELECT id FROM git_clones WHERE host_id = ${host.id}`))[0]!['id'] as string;
    const worktree = rowsOf(await exec(`SELECT id FROM git_worktrees WHERE clone_id = '${clone}' LIMIT 1`))[0]!['id'] as string;
    const old = isoSeconds(new Date(Date.now() - 86_400_000));
    await exec(`UPDATE git_merge_requests SET completed_at = '${old}', decided_at = '${old}', requested_at = '${old}' WHERE id = '${String(granted['request_id'])}'`);
    // Owner memory keeps only the newest 25 completed decisions of a clone.
    for (let i = 0; i < 30; i++) {
      const at = isoSeconds(new Date(Date.now() - (i + 1) * 60_000));
      await exec(
        `INSERT INTO git_merge_requests (id, clone_id, worktree_id, client_request_id, target_branch, verdict, decided_by, requested_at, decided_at, completed_at, created_at, updated_at)
         VALUES ('${randomUUID()}', '${clone}', '${worktree}', '${randomUUID()}', 'main', 'allow', 'policy', '${at}', '${at}', '${at}', '${at}', '${at}')`,
      );
    }
    await owner.sync();
    expect(owner.runtime.state.snapshot().table('gitMergeRequests').get(String(granted['request_id']))).toBeUndefined();
    const status = (await poll(MAIN_WT, granted['request_id'])) as Record<string, unknown>;
    expect(status).toMatchObject({ request_id: granted['request_id'], completed_at: old });
  });

  it('rejects an operator second lease, inactive registration and completed request', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const granted = await requestMerge(MAIN_WT, ['shared.ts']);
    const waiting = await requestMerge(LINKED_WT, ['shared.ts']);
    await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'git_director_lease_held' });
    await release(MAIN_WT, { request_id: granted.request_id });
    await store(`UPDATE git_worktrees SET status='released' WHERE worktree_path='${LINKED_WT}'`);
    await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'git_director_worktree_inactive' });
    await release(LINKED_WT, { request_id: waiting.request_id });
    await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'git_director_request_completed' });
  });

  it('runs the resource guard on operator grants and preserves a granted lease on override retries', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const granted = await requestMerge(MAIN_WT, ['shared.ts']);
    const waiting = await requestMerge(LINKED_WT, ['shared.ts']);
    await release(MAIN_WT, { request_id: granted.request_id });
    const claim = randomUUID(), now = new Date().toISOString();
    await db.execute(sql`INSERT INTO agent_resource_claims
      (id,session_id,generation,native_instance_id,ownership_mode,request_id,purpose,resources,state,blockers,expires_at,created_at,updated_at)
      VALUES (${claim},${(await agent(MAIN_WT)).id},1,${(await agent(MAIN_WT)).native.instance},'connection',${randomUUID()},'operator guard',
      ${JSON.stringify([{ kind: 'path', host_id: host.id, path: LINKED_WT }])},'active','[]',
      ${new Date(Date.now() + 60000).toISOString()},${now},${now})`);
    await owner.sync();
    try {
      await expect(svc.adminDecide(String(waiting.request_id), 'allow', 'Override')).rejects.toMatchObject({ code: 'resource_claim_conflict' });
    } finally { await store(`DELETE FROM agent_resource_claims WHERE id='${claim}'`); }
    const allowed = await svc.adminDecide(String(waiting.request_id), 'allow', 'Override');
    // A later identical operator retry is not a lease renewal.
    const later = director({ now: () => new Date(Date.now() + 5000).toISOString() });
    const retried = await later.adminDecide(String(waiting.request_id), 'allow', 'Override');
    expect(retried.lease_expires_at).toBe(allowed.lease_expires_at);
  });

  it('keeps one live lease even when the arbiter explicitly allows a contender', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await requestMerge(MAIN_WT, ['shared.ts']);
    const judging = director({ judge: { model: 'test', judge: async () => ({ verdict: 'allow', reason: 'Distinct blocks' }) } });
    const response = await requestMerge(LINKED_WT, ['shared.ts'], randomUUID(), judging);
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
    await owner.sync();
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
    const judging = director({ judge: { model: 'test', judge: async () => {
      entered(); await released; return { verdict: 'allow', reason: 'Stale model result' };
    } } });
    const pending = poll(LINKED_WT, waiting.request_id, judging);
    await consulted;
    let expected: Record<string, unknown>;
    try {
      if (change === 'withdraw') {
        await release(LINKED_WT, { request_id: waiting.request_id });
        expected = await poll(LINKED_WT, waiting.request_id);
      } else if (change === 'wait') {
        const newer = director({ judge: { model: 'test',
          judge: async () => ({ verdict: 'wait', reason: 'Newer wait decision' }) } });
        expected = await poll(LINKED_WT, waiting.request_id, newer);
      } else {
        if (change === 'allow') await release(MAIN_WT, { request_id: holder.request_id });
        expected = await svc.adminDecide(String(waiting.request_id), change, 'New operator decision');
      }
    } finally { resume(); }
    const response = await pending;
    expect(response.verdict).toBe(expected.verdict);
    expect(response.reason).toBe(expected.reason);
    expect(response.lease_expires_at).toBe(expected.lease_expires_at);
  });

  it.each(['released', 'disconnected', 'binding', 'replaced', 'archived', 'mapping'] as const)(
    'refuses a stale arbiter grant after its registration becomes %s', async (change) => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    await requestMerge(MAIN_WT, ['shared.ts']);
    const requester = await agent(LINKED_WT);
    let entered!: () => void, resume!: () => void;
    const consulted = new Promise<void>((resolve) => { entered = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const judging = director({ judge: { model: 'test', judge: async () => {
      entered(); await released; return { verdict: 'allow', reason: 'Stale model result' };
    } } });
    const pending = requestMerge(LINKED_WT, ['shared.ts'], randomUUID(), judging);
    const refused = expect(pending).rejects.toMatchObject({ code: ['archived', 'mapping'].includes(change)
      ? 'git_director_clone_changed' : 'git_director_worktree_changed' });
    await consulted;
    try {
      if (change === 'released' || change === 'replaced') await release(LINKED_WT, { worktree_path: LINKED_WT, deregister: true });
      if (change === 'replaced') await register(LINKED_WT, { username: 'new-owner' });
      if (change === 'disconnected') await leave(requester, 'disconnected');
      if (change === 'binding') await store(`UPDATE git_worktrees SET agent_binding_generation=2 WHERE worktree_path='${LINKED_WT}'`);
      if (change === 'archived') await store(`UPDATE git_clones SET archived_at='${isoSeconds(new Date())}' WHERE host_id=${host.id}`);
      if (change === 'mapping') await store(`UPDATE git_clones SET clone_dir='/srv/ztest-gd/changed/.git' WHERE host_id=${host.id}`);
    }
    finally { resume(); }
    await refused;
    expect(rowsOf(await exec(`SELECT r.id FROM git_merge_requests r JOIN git_worktrees w ON w.id = r.worktree_id
      WHERE w.worktree_path = '${LINKED_WT}' AND r.verdict = 'allow'`))).toHaveLength(0);
  });

  it('refuses an operator override on a lease that has run out', async () => {
    await register(MAIN_WT);
    const grant = await requestMerge(MAIN_WT, ['shared.ts']);
    const later = director({ now: () => isoSeconds(new Date(Date.now() + 1_800_000)) });
    await expect(later.adminDecide(String(grant.request_id), 'allow', 'Late override'))
      .rejects.toMatchObject({ code: 'git_director_request_completed' });
  });

  describe('forgotten clients', () => {
    it('reclaims the lease of a holder whose connection is gone past the reconnect grace', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;

      // The terminal closed. Nothing calls git_release, ever.
      await leave(await agent(MAIN_WT), 'disconnected');
      const registration = async () => rowsOf(await exec(`SELECT status, uncertainty_reason FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!;

      // It may still come back, so for now the branch stays taken.
      expect((await requestMerge(LINKED_WT, ['api/a.ts'])).verdict).toBe('wait');
      expect(await registration()).toMatchObject({ status: 'uncertain', uncertainty_reason: 'disconnected' });

      const later = director({ now: () => isoSeconds(new Date(Date.now() + OWNER_RECONNECT_GRACE_MS + 30_000)) });
      const after = (await requestMerge(LINKED_WT, ['api/a.ts'], randomUUID(), later)) as Record<string, unknown>;
      expect(after['verdict']).toBe('allow');

      const reclaimed = rowsOf(
        await exec(`SELECT verdict, outcome, reason FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(reclaimed).toMatchObject({ verdict: 'allow', outcome: 'expired' });
      // The reason has to record that it was abandoned rather than finished, or
      // a human reading the history cannot tell a clean merge from a vanished agent.
      expect(String(reclaimed['reason'])).toContain('no longer registered');
      expect((await registration())['status']).toBe('abandoned');
    });

    it('expires an unrenewed lease even while its agent is still working', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;

      // The other shape of forgetting: the agent is alive and still calling the
      // Director, it simply never released the branch it finished with. Only the
      // lease ages; the registration stays live.
      const past = new Date(Date.now() - 86_400_000).toISOString();
      await store(`UPDATE git_merge_requests SET lease_expires_at = '${past}' WHERE id = '${granted['request_id']}'`);

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('allow');

      const reclaimed = rowsOf(
        await exec(`SELECT verdict, outcome, reason FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(reclaimed).toMatchObject({ verdict: 'allow', outcome: 'expired' });
      expect(String(reclaimed['reason'])).toContain('never released');
      // The registration itself must survive: the agent never went anywhere.
      expect(
        rowsOf(await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['status'],
      ).toBe('active');
    });

    it('reclaims immediately when the holder\'s session ended', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;

      // Nobody can come back for an ended session, so there is no grace to wait out.
      await leave(await agent(MAIN_WT), 'finished');

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('allow');

      const holder = rowsOf(
        await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!;
      expect(holder['status']).toBe('abandoned');
      const reclaimed = rowsOf(
        await exec(`SELECT verdict, outcome, reason FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(reclaimed).toMatchObject({ verdict: 'allow', outcome: 'expired' });
      expect(String(reclaimed['reason'])).toContain('no longer registered');
    });

    it.each(['codex', 'claude', 'grok', 'kimi'] as const)('binds the calling %s agent without a username and reclaims it on exit', async (engine) => {
      const caller = await agent(MAIN_WT, engine);
      await register(MAIN_WT, { engine, username: undefined }, caller);
      const bound = rowsOf(await exec(`SELECT username, engine, agent_bus_address_id, agent_session_id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!;
      expect(bound).toMatchObject({ username: 'dev', engine, agent_bus_address_id: caller.addressId, agent_session_id: caller.id });
      const granted = await caller.as(() => svc.requestMerge({ worktree_path: MAIN_WT, target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['api/a.ts'] }, host));
      await leave(caller, 'finished');
      await svc.list({ scope: 'host' }, host);
      expect(rowsOf(await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['status']).toBe('abandoned');
      expect(rowsOf(await exec(`SELECT verdict, outcome FROM git_merge_requests WHERE id = '${granted['request_id']}'`))[0]).toMatchObject({ verdict: 'allow', outcome: 'expired' });
    });

    it('binds the caller, never another agent working in the same directory', async () => {
      const first = await agent(MAIN_WT, 'codex'), second = await agent(MAIN_WT, 'codex', 'other');
      // The caller's own credential decides; a username of somebody else is refused instead of bound.
      await expect(register(MAIN_WT, { engine: 'codex', username: 'other' }, first)).rejects.toMatchObject({ code: 'git_director_username_mismatch' });
      await expect(svc.register({ worktree_path: MAIN_WT, clone_dir: CLONE_DIR, engine: 'codex' }, host)).rejects.toMatchObject({ code: 'git_director_owner_required' });
      expect(rowsOf(await exec(`SELECT id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))).toHaveLength(0);
      await register(MAIN_WT, { engine: 'codex', username: undefined }, second);
      expect(rowsOf(await exec(`SELECT username, agent_bus_address_id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0])
        .toMatchObject({ username: 'other', agent_bus_address_id: second.addressId });
    });

    it('leaves a connected holder alone, however quiet it has been', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      await requestMerge(MAIN_WT, ['api/a.ts']);

      // An agent thinking its way through a long tool call must not lose its
      // branch, nor may a second registrant steal it: neither old stamps nor a
      // silent hour count against a live connection.
      const past = isoSeconds(new Date(Date.now() - 86_400_000));
      await exec(`UPDATE agent_sessions SET heartbeat_at = '${past}' WHERE host_id = ${host.id}`);
      await store(`UPDATE git_worktrees SET expires_at = '${past}', heartbeat_at = '${past}' WHERE worktree_path = '${MAIN_WT}'`);

      const after = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
      expect(after['verdict']).toBe('wait');
      expect(rowsOf(await exec(`SELECT status FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0]!['status']).toBe('active');
      await expect(register(MAIN_WT, { username: 'another-user' })).rejects.toMatchObject({ code: 'git_director_owner_uncertain' });

      // Watching and joining work as before, and no deadline is moved or shown.
      const listed = (await svc.list({ scope: 'host', worktree_path: MAIN_WT, detail: 'full' }, host)) as Record<string, unknown>;
      const clone = (listed['clones'] as Array<Record<string, unknown>>)[0]!;
      expect((clone['worktrees'] as Array<Record<string, unknown>>).map((row) => row['worktree_path']).sort()).toEqual([MAIN_WT, LINKED_WT].sort());
      expect(await join(MAIN_WT, { task: 'still here' })).toMatchObject({ joined: true, expires_at: null });
      expect(rowsOf(await exec(`SELECT status, expires_at FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`))[0])
        .toEqual({ status: 'active', expires_at: past });
    });

    it('does not revive an expired lease when refreshing its registration', async () => {
      await register(MAIN_WT);
      const granted = await requestMerge(MAIN_WT, ['api/a.ts']);
      const past = isoSeconds(new Date(Date.now() - 86_400_000));
      await store(`UPDATE git_merge_requests SET lease_expires_at = '${past}' WHERE id = '${granted['request_id']}'`);
      const expired = await poll(MAIN_WT, granted['request_id']);
      expect(expired['verdict']).toBe('expired');
      expect(expired['renewed']).not.toBe(true);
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
        const listed = (await (await agent(MAIN_WT)).as(() => svc.list({ scope: 'clone', worktree_path: MAIN_WT, ...args }, host))) as Record<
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

      it('leaves head_sha and head_observed_at alone on a plain listing', async () => {
        // Only head_observed_at says how old the reported HEAD is.
        await register(MAIN_WT, { head_sha: 'aaaa1111' });
        await store(
          `UPDATE git_worktrees SET heartbeat_at = '${PAST}', head_observed_at = '${PAST}' WHERE worktree_path = '${MAIN_WT}'`,
        );
        const self = await listedSelf({});
        expect(self['head_sha']).toBe('aaaa1111');
        expect(self['head_observed_at']).toBe(PAST);
      });

      it('refreshes the recorded head and branch when git_list carries them', async () => {
        await register(MAIN_WT, { head_sha: 'aaaa1111' });
        await store(`UPDATE git_worktrees SET head_observed_at = '${PAST}' WHERE worktree_path = '${MAIN_WT}'`);
        const self = await listedSelf({ head_sha: 'bbbb2222', branch: 'release' });
        expect(self['head_sha']).toBe('bbbb2222');
        expect(self['branch']).toBe('release');
        expect(String(self['head_observed_at']) > PAST).toBe(true);

        // Branch alone does not restamp the HEAD observation.
        await store(`UPDATE git_worktrees SET head_observed_at = '${PAST}' WHERE worktree_path = '${MAIN_WT}'`);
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

    it('still shows a reclaimed registration, rather than pretending nobody was there', async () => {
      await register(MAIN_WT, { task: 'refactor the arbiter' });
      await join(MAIN_WT, { task: 'refactor the arbiter' });
      await leave(await agent(MAIN_WT), 'finished');

      // The default summary keeps only the count; detail "full" lists the rows.
      const summary = (await svc.list({ scope: 'host' }, host)) as Record<string, unknown>;
      expect((summary['clones'] as Array<Record<string, unknown>>)[0]).toMatchObject({ stale_count: 1, worktrees: [] });

      const listed = (await svc.list({ scope: 'host', detail: 'full' }, host)) as Record<string, unknown>;
      const clone = (listed['clones'] as Array<Record<string, unknown>>)[0]!;
      expect(clone['worktrees']).toEqual([]);
      const stale = clone['stale'] as Array<Record<string, unknown>>;
      expect(stale).toHaveLength(1);
      expect(stale[0]!['worktree_path']).toBe(MAIN_WT);
      expect(stale[0]!['status']).toBe('abandoned');
      expect(stale[0]!['task']).toBe('refactor the arbiter');
    });

    it('lets an operator evict a registration that is still technically alive', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;
      const worktreeId = rowsOf(
        await exec(`SELECT id FROM git_worktrees WHERE worktree_path = '${MAIN_WT}'`),
      )[0]!['id'];

      // No automatic signal fires here: the agent is connected. A human who
      // already knows better is the remaining case.
      const out = (await svc.adminEvictWorktree(String(worktreeId))) as Record<string, unknown>;
      expect(out['released']).toBe(1);

      const lease = rowsOf(
        await exec(`SELECT verdict, outcome FROM git_merge_requests WHERE id = '${granted['request_id']}'`),
      )[0]!;
      expect(lease).toMatchObject({ verdict: 'allow', outcome: 'withdrawn' });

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

    const first = (await poll(LINKED_WT, requestId)) as Record<string, unknown>;
    const second = (await poll(LINKED_WT, requestId)) as Record<string, unknown>;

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
      code: 'git_director_owner_uncertain',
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
    await store(`UPDATE git_worktrees SET status = 'abandoned', released_at = '${isoSeconds(new Date())}' WHERE worktree_path = '/srv/ztest-gd/wt-quiet'`);

    const listed = (await svc.adminClones()).filter((row) => row['fqdn'] === FQDN);
    expect(listed).toHaveLength(1);
    const now = new Date().toISOString();
    const helpers = svc as unknown as Record<string, (db: TestDb, id: string, now: string) => Promise<unknown>>;
    // The console's rows add the launch name of the agent; everything else is what agents are told.
    const withoutName = (rows: unknown) => (rows as Array<Record<string, unknown>>).map(({ agent_name, ...row }) => {
      expect(agent_name).toEqual(expect.any(String));
      return row;
    });
    expect(withoutName(listed[0]!['worktrees'])).toEqual(await helpers['worktreeWire']!(owner.db, clone, now));
    const leasesById = (rows: unknown) => [...(rows as Array<Record<string, unknown>>)].sort((a, b) => String(a['request_id']).localeCompare(String(b['request_id'])));
    expect(leasesById(listed[0]!['leases'])).toEqual(leasesById(await helpers['leaseWire']!(owner.db, clone, now)));
    expect(withoutName(listed[0]!['stale'])).toEqual(await helpers['adminStaleWire']!(owner.db, clone, now));
    // Only decisions that are over, newest first, one page of them (the working set bounds older history).
    const recentRows = listed[0]!['recent'] as Array<Record<string, unknown>>;
    expect(recentRows.length).toBeGreaterThan(20);
    expect(recentRows.length).toBeLessThanOrEqual(25);
    expect(recentRows.every((row) => row['completed_at'])).toBe(true);
    // Decisions in the same second have no defined order; compare them as sets.
    const byId = (rows: unknown) => [...(rows as Array<Record<string, unknown>>)].sort((x, y) => String(x['request_id']).localeCompare(String(y['request_id'])));
    expect(byId(listed[0]!['recent'])).toEqual(byId(await helpers['recentWire']!(owner.db, clone, now)));
    expect((listed[0]!['stale'] as Array<Record<string, unknown>>).map((w) => w['status'])).toEqual(['abandoned']);
  });

  it('shows completed decisions with what the agent reported, and released registrations, in the console history only', async () => {
    await register(MAIN_WT);
    await register(LINKED_WT);
    const granted = (await requestMerge(MAIN_WT, ['api/a.ts'])) as Record<string, unknown>;
    const waiting = (await requestMerge(LINKED_WT, ['api/a.ts'])) as Record<string, unknown>;
    expect(waiting['verdict']).toBe('wait');
    const cloneId = rowsOf(await exec(`SELECT id FROM git_clones WHERE host_id = ${host.id}`))[0]!['id'] as string;
    const history = async () => {
      const [entry] = (await svc.adminClones()).filter((row) => row['fqdn'] === FQDN);
      return entry!;
    };
    // Open requests belong to Merge requests, not to History; nothing is released yet.
    expect((await history())['recent']).toEqual([]);
    expect((await history())['stale']).toEqual([]);

    await release(MAIN_WT, { worktree_path: MAIN_WT, request_id: String(granted['request_id']), outcome: 'merged', target_head_sha: 'a'.repeat(40), deregister: true });
    const after = await history();
    expect((after['recent'] as Array<Record<string, unknown>>).map((row) => [row['request_id'], row['reported_outcome'], row['reported_target_head_sha']])).toEqual([
      [granted['request_id'], 'merged', 'a'.repeat(40)],
    ]);
    expect((after['stale'] as Array<Record<string, unknown>>).map((row) => [row['worktree_path'], row['status']])).toEqual([[MAIN_WT, 'released']]);
    // The agent-facing listing keeps its meaning: only registrations the sweep retired.
    const listedForAgent = (await svc.list({ detail: 'full', include_idle: true }, host)) as Record<string, unknown>;
    const agentClone = (listedForAgent['clones'] as Array<Record<string, unknown>>).find((row) => row['clone_id'] === cloneId)!;
    expect((agentClone['stale'] as unknown[]).length).toBe(0);
  });

  it('archives a dormant clone and revives the same row when its agent returns', async () => {
    const DAY = 86_400_000;
    const at = (ms: number) => director({ now: () => new Date(Date.now() + ms).toISOString(), cloneArchiveDays: 14 });
    const first = await register(MAIN_WT);
    const cloneId = (first.clone as Record<string, unknown>).clone_id;
    await requestMerge(MAIN_WT, ['dormant.ts']);
    await release(MAIN_WT, { worktree_path: MAIN_WT, deregister: true });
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
    const back = await register(MAIN_WT, { clone_dir: undefined, repo_root: undefined, remote_url: undefined }, undefined, later);
    expect(back).toMatchObject({ registered: true, clone_unarchived: true, worktree_id: first.worktree_id });
    expect((back.clone as Record<string, unknown>).clone_id).toBe(cloneId);
    expect(await archivedAt()).toBeNull();
    expect(rowsOf(await exec(`SELECT id FROM git_clones WHERE host_id = ${host.id}`))).toHaveLength(1);

    // A retired registration coming back through git_join revives its clone too.
    await release(MAIN_WT, { worktree_path: MAIN_WT, deregister: true }, later);
    const muchLater = at(30 * DAY);
    await muchLater.list({}, host);
    expect(await archivedAt()).not.toBeNull();
    const joined = await join(MAIN_WT, { task: 'back again' }, muchLater);
    expect((joined.clone as Record<string, unknown>).clone_id).toBe(cloneId);
    expect(await archivedAt()).toBeNull();
    expect((await muchLater.list({}, host)).clones).toMatchObject([{ clone_id: cloneId }]);
  });

  it('does not archive a clone while a registration is live', async () => {
    await register(MAIN_WT);
    const later = director({ now: () => new Date(Date.now() + 30 * 86_400_000).toISOString() });
    await later.list({}, host);
    expect(rowsOf(await exec(`SELECT archived_at FROM git_clones WHERE host_id = ${host.id}`))[0]?.archived_at).toBeNull();
  });

  describe('verdict and outcome', () => {
    const SHA = 'c'.repeat(40);
    const stored = async (id: unknown) =>
      rowsOf(await exec(`SELECT verdict, outcome, reported_outcome, completed_at FROM git_merge_requests WHERE id = '${id}'`))[0]!;

    it('keeps allow and records merged when the agent releases a reported merge', async () => {
      await register(MAIN_WT);
      const granted = await requestMerge(MAIN_WT, ['api/a.ts']);
      expect(granted.verdict).toBe('allow');
      await release(MAIN_WT, { worktree_path: MAIN_WT, request_id: granted.request_id, outcome: 'merged', target_head_sha: SHA });
      expect(await stored(granted.request_id)).toMatchObject({ verdict: 'allow', outcome: 'merged', reported_outcome: 'merged' });
      // Agents keep the terminal word they always read; the two facts come beside it.
      expect(await poll(MAIN_WT, granted.request_id)).toMatchObject({ verdict: 'withdrawn', decided_verdict: 'allow', outcome: 'merged' });
      // The console's History says the decision and the outcome as two facts.
      const recent = ((await svc.adminClones()).flatMap((c) => c['recent'] as Array<Record<string, unknown>>));
      expect(recent.find((r) => r['request_id'] === granted.request_id)).toMatchObject({ verdict: 'allow', outcome: 'merged' });
    });

    it('records failed for an aborted merge and withdrawn for a release without a report', async () => {
      await register(MAIN_WT);
      const aborted = await requestMerge(MAIN_WT, ['api/a.ts']);
      await release(MAIN_WT, { worktree_path: MAIN_WT, request_id: aborted.request_id, outcome: 'aborted' });
      expect(await stored(aborted.request_id)).toMatchObject({ verdict: 'allow', outcome: 'failed' });
      const silent = await requestMerge(MAIN_WT, ['api/b.ts']);
      await release(MAIN_WT, { worktree_path: MAIN_WT });
      expect(await stored(silent.request_id)).toMatchObject({ verdict: 'allow', outcome: 'withdrawn', reported_outcome: null });
    });

    it('keeps wait when a queued request is withdrawn, and says it is not open any more', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      await requestMerge(LINKED_WT, ['shared.ts']);
      const queued = await requestMerge(MAIN_WT, ['shared.ts']);
      expect(queued.verdict).toBe('wait');
      expect(await stored(queued.request_id)).toMatchObject({ verdict: 'wait', outcome: null, completed_at: null });
      await release(MAIN_WT, { worktree_path: MAIN_WT });
      expect(await stored(queued.request_id)).toMatchObject({ verdict: 'wait', outcome: 'withdrawn' });
      expect(await poll(MAIN_WT, queued.request_id)).toMatchObject({ verdict: 'withdrawn', decided_verdict: 'wait', outcome: 'withdrawn' });
    });

    it('records deny as the decision and denied as the end', async () => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      await requestMerge(LINKED_WT, ['shared.ts']);
      const queued = await requestMerge(MAIN_WT, ['shared.ts']);
      await svc.adminDecide(String(queued.request_id), 'deny', 'not now');
      expect(await stored(queued.request_id)).toMatchObject({ verdict: 'deny', outcome: 'denied' });
      expect(await poll(MAIN_WT, queued.request_id)).toMatchObject({ verdict: 'deny', decided_verdict: 'deny', outcome: 'denied' });
    });

    it('keeps allow when the lease runs out, and an operator eviction withdraws', async () => {
      await register(MAIN_WT);
      const granted = await requestMerge(MAIN_WT, ['api/a.ts']);
      const later = director({ now: () => isoSeconds(new Date(Date.now() + 3_600_000)) });
      await later.list({ scope: 'host' }, host);
      expect(await stored(granted.request_id)).toMatchObject({ verdict: 'allow', outcome: 'expired' });
      expect(await poll(MAIN_WT, granted.request_id)).toMatchObject({ verdict: 'expired', decided_verdict: 'allow', outcome: 'expired' });
    });

    it('derives the outcome of rows from before the column and keeps their verdict', async () => {
      await register(MAIN_WT);
      const granted = await requestMerge(MAIN_WT, ['api/a.ts']);
      await store(`UPDATE git_merge_requests SET verdict = 'withdrawn', outcome = NULL, completed_at = '2026-01-01T00:00:00Z', reported_outcome = 'merged' WHERE id = '${granted.request_id}'`);
      for (const stmt of splitSqlStatements(readFileSync(MIGRATIONS.at(-1)!, 'utf8'))) await exec(stmt);
      await owner.sync();
      expect(await stored(granted.request_id)).toMatchObject({ verdict: 'withdrawn', outcome: 'merged' });
      // The lost decision reads as unknown, not as withdrawn.
      const recent = ((await svc.adminClones()).flatMap((c) => c['recent'] as Array<Record<string, unknown>>));
      expect(recent.find((r) => r['request_id'] === granted.request_id)).toMatchObject({ verdict: null, outcome: 'merged' });
    });
  });

  describe('the 24 h backstop for an agent that stays offline', () => {
    const HOUR = 3_600_000;
    const events = async (...ids: unknown[]) =>
      rowsOf(await exec(`SELECT payload FROM admin_events WHERE type = 'git_director.owner_offline_release'`))
        .map((row) => (typeof row['payload'] === 'string' ? JSON.parse(row['payload'] as string) : row['payload']) as Record<string, unknown>)
        .filter((payload) => ids.some((id) => JSON.stringify(payload).includes(String(id))));
    const stored = async (id: unknown) => rowsOf(await exec(`SELECT verdict, outcome, reason, completed_at FROM git_merge_requests WHERE id = '${id}'`))[0]!;
    const registration = async (path: string) => rowsOf(await exec(`SELECT status, uncertainty_reason FROM git_worktrees WHERE worktree_path = '${path}'`))[0]!;
    /**
     * MAIN_WT's agent holds a lease on `develop` and waits on `main`, behind LINKED_WT's lease. Its
     * registration is held `uncertain` for a reason no softer rule ever clears (an operator hold).
     */
    const stage = async (stayConnected = false) => {
      await register(MAIN_WT);
      await register(LINKED_WT);
      const other = await requestMerge(LINKED_WT, ['api/a.ts']);
      expect(other.verdict).toBe('allow');
      const waiting = await requestMerge(MAIN_WT, ['api/a.ts']);
      expect(waiting.verdict).toBe('wait');
      const lease = (await (await agent(MAIN_WT)).as(() => svc.requestMerge(
        { worktree_path: MAIN_WT, target_branch: 'develop', client_request_id: randomUUID(), base_sha: 'aaaa', head_sha: 'bbbb', changed_paths: ['docs/x.md'] }, host))) as Record<string, unknown>;
      expect(lease.verdict).toBe('allow');
      if (!stayConnected) await leave(await agent(MAIN_WT), 'disconnected');
      await store(`UPDATE git_worktrees SET status = 'uncertain', uncertainty_reason = 'held_for_operator' WHERE worktree_path = '${MAIN_WT}'`);
      return { other, waiting, lease };
    };
    const at = (hours: number) => director({ now: () => isoSeconds(new Date(Date.now() + hours * HOUR)) });

    it('releases the registration, lease and pending request of an agent offline for 25 h, with the reason and one audit row each', async () => {
      const { other, waiting, lease } = await stage();
      await at(25).list({ scope: 'host' }, host);
      expect(await registration(MAIN_WT)).toMatchObject({ status: 'abandoned', uncertainty_reason: 'owner_offline_24h' });
      expect(await stored(lease.request_id)).toMatchObject({ verdict: 'allow', outcome: 'expired' });
      expect(String((await stored(lease.request_id))['reason'])).toContain('owner_offline_24h');
      expect(await stored(waiting.request_id)).toMatchObject({ verdict: 'wait', outcome: 'withdrawn' });
      expect(String((await stored(waiting.request_id))['reason'])).toContain('owner_offline_24h');
      // Each release is audited: the registration once, every request once.
      const audited = await events(lease.request_id, waiting.request_id);
      expect(audited.filter((e) => e['kind'] === 'merge_request').map((e) => e['request_id']).sort()).toEqual([String(lease.request_id), String(waiting.request_id)].sort());
      expect(audited.filter((e) => e['kind'] === 'registration')).toMatchObject([{ reason: 'owner_offline_24h', previous_status: 'uncertain' }]);
      expect(audited).toHaveLength(3);
      // The connected agent keeps its registration; its lease ran out by its own TTL, not by this rule.
      expect(await registration(LINKED_WT)).toMatchObject({ status: 'active' });
      expect(String((await stored(other.request_id))['reason'])).not.toContain('owner_offline_24h');
      expect(await events(other.request_id)).toHaveLength(0);
    });

    it('leaves an agent offline for 23 h alone', async () => {
      const { waiting, lease } = await stage();
      await at(23).list({ scope: 'host' }, host);
      expect(await registration(MAIN_WT)).toMatchObject({ status: 'uncertain', uncertainty_reason: 'held_for_operator' });
      expect(await stored(waiting.request_id)).toMatchObject({ outcome: null, completed_at: null });
      expect(await events(lease.request_id, waiting.request_id)).toHaveLength(0);
    });

    it('never releases a connected agent', async () => {
      const { waiting } = await stage(true);
      await at(48).list({ scope: 'host' }, host);
      expect(await registration(MAIN_WT)).toMatchObject({ status: 'uncertain', uncertainty_reason: 'held_for_operator' });
      expect(await stored(waiting.request_id)).toMatchObject({ outcome: null, completed_at: null });
      expect(await events(waiting.request_id)).toHaveLength(0);
    });
  });

  it('applies its migration twice without error', async () => {
    for (const file of MIGRATIONS) {
      for (const stmt of splitSqlStatements(readFileSync(file, 'utf8'))) await exec(stmt);
    }
    expect(rowsOf(await exec(`SHOW TABLES LIKE 'git_%'`))).toHaveLength(3);
  });
});
