import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  adminEvents,
  agentBusAddresses,
  agentBusMessages,
  agentSessions,
  gitClones,
  gitMergeRequests,
  gitWorktrees,
  hosts,
  versions,
  type Host,
} from '../../../src/db/schema.js';
import { GitDirectorService } from '../../../src/services/git-director.js';
import { GitDirectorNotifications, type DirectorEvent } from '../../../src/services/git-director/notifications.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { SettingsService } from '../../../src/services/settings.js';
import { splitSqlStatements } from '../../../src/db/migration-sql.js';
import { decrypt } from '../../../src/security/secret-box.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { realignOwnedControl } from '../../../src/control-plane/streams/native-control.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import type { Engine } from '../../../src/util/engine.js';
import { connectNative, launchAgent, removeHost, type NativeAgent } from '../../helpers/native-session.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const handle = await getTestDb();
const keyring = testKeyring();
const suffix = randomUUID();
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
type Peer = NativeAgent & { common: string };

describe.skipIf(!handle)('Git Director transactional agent notifications', () => {
  let host: Host;
  let owner: SqlOwner;
  let bus: AgentMessagingService;
  let director: GitDirectorService;
  const peers: Peer[] = [];
  const db = handle?.db;
  const root = `/tmp/git-notices-${suffix}`;

  beforeAll(async () => {
    // Apply the new migration twice: existing installations and retries agree.
    for (const name of ['0087_git_worktree_notice_binding.sql', '0088_git_merge_reported_outcome.sql', '0228_git_merge_request_outcome.sql']) {
      const migration = readFileSync(new URL(`../../../src/db/migrations/${name}`, import.meta.url), 'utf8');
      for (let i = 0; i < 2; i++)
        for (const statement of splitSqlStatements(migration)) await db!.execute(sql.raw(statement));
    }
    const stamp = now();
    await db!.insert(hosts).values({
      fqdn: `git-notices-${suffix}.example`,
      apiKey: randomBytes(32).toString('hex'),
      status: 'active',
      secure: 1,
      engines: 'codex,claude,grok,kimi',
      createdAt: stamp,
      updatedAt: stamp,
    });
    host = (
      await db!
        .select()
        .from(hosts)
        .where(eq(hosts.fqdn, `git-notices-${suffix}.example`))
    )[0]!;
    await db!
      .insert(versions)
      .values([['agent_messaging_enabled', '1'], ['git_director_enabled', '1'], ['agent_coordination_enabled', '0']]
        .map(([name, version]) => ({ name: name!, version: version!, updatedAt: stamp })))
      .onDuplicateKeyUpdate({ set: { version: sql`VALUES(version)` } });
    owner = await sqlOwner(db!);
    bus = new AgentMessagingService(owner.db, loadTestEnv(), keyring);
    director = new GitDirectorService({
      db: owner.db,
      settings: new SettingsService(owner.db),
      notifications: new GitDirectorNotifications(bus),
      now,
    });
  });

  async function peer(engine: Engine = 'codex', common = `${root}/.git`, remote = `ssh://git@example.test/${suffix}.git`) {
    const path = `${root}/wt-${peers.length}`;
    const p = { ...await launchAgent(owner, bus, host, { engine, path, commonDir: common, remote, branch: 'topic' }), common };
    peers.push(p);
    await register(p, { repo_root: root, remote_url: remote });
    return p;
  }
  const register = (p: Peer, extra: Record<string, unknown> = {}) =>
    p.as(() => director.register(
      { worktree_path: p.path, clone_dir: p.common, branch: 'topic', engine: p.engine, username: p.username, ...extra },
      host,
    ));
  /** The same launch comes back at a later binding, as after a client restart. */
  const rebind = async (p: Peer) => {
    p.native.detach();
    for (const table of [agentBusAddresses, agentSessions])
      await db!.update(table).set({ bindingGeneration: 2 }).where(eq(table.id, table === agentSessions ? p.id : p.addressId));
    await owner.sync();
    const instance = randomUUID();
    await realignOwnedControl(owner.runtime, p.id, instance);
    await connectNative(owner, p.id, instance);
  };
  const expireLease = async (requestId: unknown) => {
    await db!.update(gitMergeRequests).set({ leaseExpiresAt: '2000-01-01T00:00:00Z' }).where(eq(gitMergeRequests.id, String(requestId)));
    await owner.sync();
  };
  async function messages(p: Peer) {
    const rows = await db!
      .select()
      .from(agentBusMessages)
      .where(eq(agentBusMessages.targetSessionId, p.id));
    return rows
      .map((row) => ({ row, text: decrypt(row.contentEnc, keyring) }))
      .filter((m) => m.text.startsWith('GIT-DIRECTOR/1'))
      .map((m) => ({ ...m, event: JSON.parse(m.text.split('\n').at(-1)!) as Record<string, unknown> }))
      .sort((a, b) => a.row.createdAt.localeCompare(b.row.createdAt));
  }
  const merge = (p: Peer, target = 'main', clientId = randomUUID()) =>
    p.as(() => director.requestMerge(
      {
        worktree_path: p.path,
        target_branch: target,
        changed_paths: ['shared.ts'],
        client_request_id: clientId,
      },
      host,
    ));
  const join = (p: Peer, paths: string[], target = 'main') =>
    p.as(() => director.join({ worktree_path: p.path, target_branch: target, paths }, host));
  const status = (p: Peer, requestId: unknown) => p.as(() => director.mergeStatus({ request_id: requestId }, host));
  const release = (p: Peer, args: Record<string, unknown>) => p.as(() => director.release(args, host));

  it('keeps routine scope bookkeeping pull-only across Codex, Claude and Grok', async () => {
    const a = await peer('codex'),
      b = await peer('claude'),
      c = await peer('grok');
    await join(b, ['shared.ts']);
    await join(c, ['shared.ts']);
    const before = [(await messages(b)).length, (await messages(c)).length];
    const overlap = await join(a, ['shared.ts']);
    expect(overlap.peer_overlap).toHaveLength(2);
    expect([(await messages(b)).length, (await messages(c)).length]).toEqual(before);
    const audit = await db!.select().from(adminEvents).where(eq(adminEvents.hostId, host.id));
    expect(audit.some((r) => (r.payload as Record<string, unknown>)?.kind === 'work_scope_changed')).toBe(
      true,
    );
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'keeps scope rechecks for exactly bound current %s waiters',
    async (engine) => {
      const common = `${root}/scope-wait-${engine}/.git`;
      const holder = await peer('codex', common),
        waiter = await peer(engine, common),
        ordinary = await peer('claude', common);
      await merge(holder);
      await merge(waiter);
      const before = (await messages(ordinary)).length;
      await join(holder, ['changed.ts']);
      expect((await messages(waiter)).at(-1)!.event.kind).toBe('work_scope_changed');
      expect((await messages(ordinary)).length).toBe(before);
      const count = (await messages(waiter)).length;
      await rebind(waiter);
      await join(holder, ['changed-again.ts']);
      expect((await messages(waiter)).length).toBe(count);
    },
  );

  it('uses the effective worktree branch and both explicit branch-change targets for waiter rechecks', async () => {
    const common = `${root}/target-fence/.git`;
    const actor = await peer('codex', common),
      mainWaiter = await peer('claude', common),
      developHolder = await peer('grok', common),
      developWaiter = await peer('codex', common);
    await join(actor, [], 'main');
    await merge(actor);
    await merge(mainWaiter);
    await merge(developHolder, 'develop');
    await merge(developWaiter, 'develop');
    const [clone] = await db!.select().from(gitClones).where(eq(gitClones.cloneDir, common));
    const [worktree] = await db!.select().from(gitWorktrees).where(eq(gitWorktrees.worktreePath, actor.path));
    const notices = new GitDirectorNotifications(bus);
    const enqueue = (event: DirectorEvent) => mutateOwnerState(owner.runtime, { kind: 'test.director-notice', payload: {}, prepare(ctx) {
      notices.enqueueOwned(ctx, owner.runtime, event, now());
      return null;
    } });
    const mainBefore = (await messages(mainWaiter)).length,
      developBefore = (await messages(developWaiter)).length;
    await enqueue({ kind: 'work_scope_changed', clone, worktree, audience: 'repository' });
    expect((await messages(mainWaiter)).length).toBe(mainBefore + 1);
    expect((await messages(developWaiter)).length).toBe(developBefore);
    await enqueue({
      kind: 'work_scope_changed',
      clone,
      worktree,
      targetBranch: 'develop',
      previousTargetBranch: 'main',
      audience: 'repository',
    });
    expect((await messages(mainWaiter)).length).toBe(mainBefore + 2);
    expect((await messages(developWaiter)).length).toBe(developBefore + 1);
  });

  it('notifies only affected waiters on release and keeps polling authoritative', async () => {
    const common = `${root}/release/.git`;
    const holder = await peer('codex', common),
      waiter = await peer('claude', common),
      otherBranch = await peer('grok', common),
      remotePeer = await peer('codex', `${root}/remote/.git`);
    await join(holder, ['shared.ts']);
    await join(waiter, ['shared.ts']);
    await join(otherBranch, ['shared.ts'], 'develop');
    await join(remotePeer, ['shared.ts']);
    const held = await merge(holder),
      waiting = await merge(waiter);
    expect(held.verdict).toBe('allow');
    expect(waiting.verdict).toBe('wait');
    const branchBefore = (await messages(otherBranch)).length,
      remoteBefore = (await messages(remotePeer)).length;
    await release(holder, { request_id: held.request_id });
    expect((await messages(waiter)).at(-1)!.event).toMatchObject({
      kind: 'merge_released',
      merge_outcome: 'unknown',
      recheck_required: true,
    });
    expect((await messages(otherBranch)).length).toBe(branchBefore);
    expect((await messages(remotePeer)).length).toBe(remoteBefore);
    const count = (await messages(waiter)).length;
    await release(holder, { request_id: held.request_id });
    expect((await messages(waiter)).length).toBe(count);
    expect((await status(waiter, waiting.request_id)).verdict).toBe('allow');
  });

  it('suppresses identical merge retries and unchanged wait polls', async () => {
    const common = `${root}/retry/.git`,
      holder = await peer('codex', common),
      waiter = await peer('claude', common);
    await join(holder, ['shared.ts']);
    await join(waiter, ['shared.ts']);
    await merge(holder);
    const id = randomUUID(),
      waiting = await merge(waiter, 'main', id);
    const count = (await messages(holder)).length;
    await merge(waiter, 'main', id);
    await status(waiter, waiting.request_id);
    expect((await messages(holder)).length).toBe(count);
  });

  it('reports an expired live lease once to its exact owner and waiting peer', async () => {
    const common = `${root}/expiry/.git`,
      holder = await peer('codex', common),
      waiter = await peer('claude', common);
    const grant = await merge(holder);
    await merge(waiter);
    await expireLease(grant.request_id);
    await director.list({ scope: 'host' }, host);
    const notice = (await messages(holder)).at(-1)!;
    expect(notice.event.kind).toBe('lease_expired');
    expect(notice.row.deliveryClass).toBe('coordination');
    expect(notice.event).toMatchObject({ request_id: grant.request_id, recheck_required: true });
    expect((await messages(waiter)).at(-1)!.event.kind).toBe('lease_expired');
    const count = (await messages(holder)).length;
    await director.list({}, host);
    expect((await messages(holder)).length).toBe(count);
  });

  it('notifies forced decisions and eviction without inventing revocation of other grants', async () => {
    const common = `${root}/admin/.git`,
      holder = await peer('codex', common),
      waiter = await peer('claude', common);
    const grant = await merge(holder);
    const pending = await merge(waiter);
    await expect(
      director.adminDecide(pending.request_id as string, 'allow', 'operator review'),
    ).rejects.toMatchObject({ code: 'git_director_lease_held' });
    expect((await messages(waiter)).some((message) => message.event.kind === 'operator_decision')).toBe(
      false,
    );
    await release(holder, { request_id: grant.request_id });
    await director.adminDecide(pending.request_id as string, 'allow', 'operator review');
    expect((await messages(waiter)).at(-1)!.event).toMatchObject({
      kind: 'operator_decision',
      other_leases_revoked: false,
    });
    expect((await messages(holder)).some((message) => message.event.kind === 'operator_decision')).toBe(
      false,
    );
    const [worktree] = await db!
      .select()
      .from(gitWorktrees)
      .where(eq(gitWorktrees.worktreePath, holder.path));
    await director.adminEvictWorktree(worktree!.id);
    expect((await messages(holder)).at(-1)!.event.kind).toBe('operator_eviction');
  });

  it('does not retarget ownership notices to a later binding', async () => {
    const holder = await peer('codex', `${root}/binding/.git`);
    const grant = await merge(holder);
    await rebind(holder);
    await expireLease(grant.request_id);
    const count = (await messages(holder)).length;
    await director.list({}, host);
    expect((await messages(holder)).length).toBe(count);
  });

  it('skips a recipient that may not be written to without losing the Director mutation', async () => {
    const common = `${root}/failure/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common),
      c = await peer('grok', common);
    await merge(a);
    await merge(b);
    await merge(c);
    const before = [(await messages(b)).length, (await messages(c)).length];
    await db!.update(agentBusAddresses).set({ enabled: 0 }).where(eq(agentBusAddresses.id, b.addressId));
    await owner.sync();
    await join(a, ['changed.ts']);
    const [worktree] = await db!.select().from(gitWorktrees).where(eq(gitWorktrees.worktreePath, a.path));
    expect(worktree!.declaredPaths).toEqual(['changed.ts']);
    expect([(await messages(b)).length, (await messages(c)).length]).toEqual([before[0], before[1]! + 1]);
    const audit = await db!.select().from(adminEvents).where(eq(adminEvents.hostId, host.id));
    expect(audit.map((row) => row.payload as Record<string, unknown>).filter((row) => row.kind === 'work_scope_changed').at(-1))
      .toMatchObject({ queued: 1 });
  });

  it('loses queued notices together with their state and emits no pre-commit invalidation', async () => {
    const common = `${root}/rollback/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common),
      c = await peer('grok', common);
    await join(a, ['before.ts']);
    await merge(a);
    await merge(b);
    await merge(c);
    const count = (await messages(b)).length;
    const emitted: string[] = [];
    const unsubscribe = wsPublisher.subscribe((event) => {
      if (event.type === 'agent_messaging.message.changed') emitted.push(event.type);
    });
    const original = bus.coordinationNoticeOwned.bind(bus);
    let staged = 0;
    const spy = vi.spyOn(bus, 'coordinationNoticeOwned').mockImplementation((...args) => {
      // The second recipient fails after the first notice was staged.
      if (staged++) throw Object.assign(new Error('database unavailable'), { code: 'ER_LOCK_DEADLOCK' });
      return original(...args);
    });
    try {
      await expect(join(a, ['rollback.ts'])).rejects.toThrow('database unavailable');
      expect(staged).toBe(2);
      expect(emitted).toHaveLength(0);
      expect((await messages(b)).length).toBe(count);
      const [worktree] = await db!.select().from(gitWorktrees).where(eq(gitWorktrees.worktreePath, a.path));
      expect(worktree!.declaredPaths).toEqual(['before.ts']);
      expect(owner.runtime.state.snapshot().table('gitWorktrees').get(worktree!.id)!.declaredPaths).toEqual(['before.ts']);
      spy.mockImplementation((...args) => {
        expect(emitted).toHaveLength(0);
        return original(...args);
      });
      await join(a, ['commit.ts']);
      expect(emitted).toHaveLength(2);
      expect((await messages(b)).length).toBe(count + 1);
    } finally {
      spy.mockRestore();
      unsubscribe();
    }
  });

  it('does not wake ended sessions, and registers without a notice while messaging is off', async () => {
    const common = `${root}/off/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common);
    await merge(a);
    await merge(b);
    await bus.finishSession(b.id, b.token, 'completed');
    const count = (await messages(b)).length;
    await join(a, ['ended.ts']);
    expect((await messages(b)).length).toBe(count);
    await db!.update(versions).set({ version: '0' }).where(eq(versions.name, 'agent_messaging_enabled'));
    await owner.sync();
    try {
      await join(a, ['offline.ts']);
      expect((await messages(b)).length).toBe(count);
    } finally {
      await db!.update(versions).set({ version: '1' }).where(eq(versions.name, 'agent_messaging_enabled'));
      await owner.sync();
    }
    const [worktree] = await db!.select().from(gitWorktrees).where(eq(gitWorktrees.worktreePath, a.path));
    expect(worktree).toMatchObject({ status: 'active', declaredPaths: ['offline.ts'] });
  });

  it('requires a target SHA for reported completion and labels it as an agent report', async () => {
    const common = `${root}/completion/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common);
    await join(b, ['shared.ts']);
    const grant = await merge(a);
    await merge(b);
    await expect(
      release(a, { request_id: grant.request_id, worktree_path: a.path, outcome: 'merged' }),
    ).rejects.toThrow('target_head_sha');
    await release(a, {
        request_id: grant.request_id,
        worktree_path: a.path,
        outcome: 'merged',
        target_head_sha: 'b'.repeat(40),
      });
    expect((await messages(b)).at(-1)!.event).toMatchObject({
      kind: 'merge_reported',
      merge_outcome: 'merged',
      target_head_sha: 'b'.repeat(40),
      evidence: 'agent_reported',
    });
  });

  it('keeps scope removal and branch changes pull-only for ordinary peers', async () => {
    const common = `${root}/scope-switch/.git`,
      a = await peer('codex', common),
      oldPeer = await peer('claude', common),
      newPeer = await peer('grok', common);
    await join(oldPeer, ['docs'], 'main');
    await join(newPeer, ['api'], 'develop');
    const overlap = await join(a, ['docs/x.md', 'api/x.ts']);
    expect(overlap.peer_overlap).toEqual(
      expect.arrayContaining([expect.objectContaining({ worktree_path: oldPeer.path })]),
    );
    const oldCount = (await messages(oldPeer)).length,
      newCount = (await messages(newPeer)).length;
    await join(a, ['api/x.ts'], 'develop');
    expect((await messages(oldPeer)).length).toBe(oldCount);
    expect((await messages(newPeer)).length).toBe(newCount);
    const count = (await messages(newPeer)).length;
    await a.as(() => director.join({ worktree_path: a.path, task: 'new title only' }, host));
    expect((await messages(newPeer)).length).toBe(count);
  });

  it('tolerates deregistration retries and withdraws the requests of a registration that is given up', async () => {
    const common = `${root}/supersede/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common);
    await merge(a);
    const pending = await merge(b);
    const corrected = { clone_dir: `${common}-corrected` };
    await expect(register(b, corrected)).rejects.toMatchObject({ code: 'git_director_owner_uncertain' });
    expect(await release(b, { worktree_path: b.path, deregister: true })).toMatchObject({ released: 1, deregistered: true });
    expect(await release(b, { worktree_path: b.path, deregister: true })).toMatchObject({ released: 0, deregistered: true });
    expect((await director.mergeStatus({ request_id: pending.request_id }, host)).verdict).toBe('withdrawn');
    const registered = await register(b, corrected);
    expect(registered.superseded_registrations).toEqual([expect.objectContaining({ withdrawn_request_ids: [] })]);
    const stored = await db!.select({ status: gitWorktrees.status }).from(gitWorktrees).where(eq(gitWorktrees.worktreePath, b.path));
    expect(stored.map((row) => row.status).sort()).toEqual(['active', 'superseded']);
  });

  it('keeps module Off/On bookkeeping pull-only and exposes a revision watermark', async () => {
    const a = await peer('codex', `${root}/toggle/.git`);
    const count = (await messages(a)).length;
    await director.setEnabled(true);
    await director.setEnabled(false);
    await director.setEnabled(false);
    expect((await messages(a)).length).toBe(count);
    const snapshot = await director.list({}, host);
    expect(snapshot.coordination_revision).toBeGreaterThanOrEqual(0);
  });

  it('withdraws old waiting requests on a real binding change and tells the new binding nothing about them', async () => {
    const common = `${root}/real-rebind/.git`,
      holder = await peer('codex', common),
      waiter = await peer('claude', common);
    await merge(holder);
    const pending = await merge(waiter);
    await rebind(waiter);
    await director.reconcileOwned();
    const count = (await messages(waiter)).length;
    const registered = await register(waiter);
    expect(registered).toMatchObject({ rebound: true, withdrawn_request_ids: [pending.request_id] });
    expect((await director.mergeStatus({ request_id: pending.request_id }, host)).verdict).toBe('withdrawn');
    expect((await messages(waiter)).length).toBe(count);
  });

  it('does not supersede an already superseded mapping again on register retry', async () => {
    const a = await peer('codex', `${root}/supersede-once/.git`);
    await release(a, { worktree_path: a.path, deregister: true });
    const again = () => register(a, { clone_dir: `${a.common}-new` });
    expect((await again()).superseded_registrations).toHaveLength(1);
    const count = (await messages(a)).length;
    const auditCount = (
      await db!.select().from(adminEvents).where(eq(adminEvents.type, 'git_director.notifications'))
    ).length;
    expect((await again()).superseded_registrations).toEqual([]);
    expect((await messages(a)).length).toBe(count);
    expect(
      (await db!.select().from(adminEvents).where(eq(adminEvents.type, 'git_director.notifications'))).length,
    ).toBe(auditCount);
  });

  it('includes queued waiters in completion notices even after their declared target changes', async () => {
    const common = `${root}/completion-waiter/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common);
    const grant = await merge(a);
    await merge(b);
    await join(b, ['shared.ts'], 'develop');
    await release(a, {
        request_id: grant.request_id,
        worktree_path: a.path,
        outcome: 'merged',
        target_head_sha: 'c'.repeat(40),
      });
    expect((await messages(b)).at(-1)!.event).toMatchObject({
      kind: 'merge_reported',
      merge_outcome: 'merged',
      recheck_required: true,
    });
  });

  it('persists and notifies the first completion after lease expiry without reviving it', async () => {
    const common = `${root}/late-completion/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common);
    const grant = await merge(a);
    await merge(b);
    await expireLease(grant.request_id);
    const args = {
      request_id: grant.request_id,
      worktree_path: a.path,
      outcome: 'merged',
      target_head_sha: 'd'.repeat(40),
    };
    expect(await release(a, args)).toMatchObject({ released: 0, reported: true });
    expect((await messages(b)).map((message) => message.event.kind)).toEqual(expect.arrayContaining(['lease_expired', 'merge_reported']));
    const correction = { ...args, target_head_sha: 'e'.repeat(40), correction_id: randomUUID(), correction_reason: 'Verified actual target HEAD' };
    expect(await release(a, correction)).toMatchObject({ corrected: true, replayed: false, released: 0 });
    expect(await release(a, correction)).toMatchObject({ corrected: true, replayed: true });
    const [original] = await db!.select().from(gitMergeRequests).where(eq(gitMergeRequests.id, grant.request_id as string));
    expect(original!.reportedTargetHeadSha).toBe('d'.repeat(40));
    const audits = await db!.select().from(adminEvents).where(eq(adminEvents.type, 'git_director.outcome_correction'));
    expect(audits.filter((row) => (row.payload as Record<string, unknown>)?.correction_id === correction.correction_id)).toHaveLength(1);
    await expect(release(a, { ...args, target_head_sha: 'shortsha' })).rejects.toThrow('full 40-64');
    const count = (await messages(b)).length;
    expect(await release(a, args)).toMatchObject({ released: 0, reported: false });
    expect((await messages(b)).length).toBe(count);
    expect(await status(a, grant.request_id)).toMatchObject({
      // Agents keep reading the terminal word; the decision and the end are separate fields.
      verdict: 'withdrawn',
      decided_verdict: 'allow',
      outcome: 'merged',
      reported_outcome: 'merged',
      reported_target_head_sha: 'd'.repeat(40),
    });
    await expect(release(a, { ...args, outcome: 'aborted' })).rejects.toThrow(
      'different outcome',
    );
  });

  it('checks report path and prior grant and permits refinement of an unknown outcome', async () => {
    const common = `${root}/report-checks/.git`,
      a = await peer('codex', common),
      b = await peer('claude', common);
    const grant = await merge(a),
      waiting = await merge(b);
    await expect(
      release(b, {
          request_id: grant.request_id,
          worktree_path: b.path,
          outcome: 'merged',
          target_head_sha: 'a'.repeat(40),
        }),
    ).rejects.toThrow('worktree_path');
    await expect(
      release(b, {
          request_id: waiting.request_id,
          worktree_path: b.path,
          outcome: 'merged',
          target_head_sha: 'a'.repeat(40),
        }),
    ).rejects.toThrow('held a lease');
    await release(a, { request_id: grant.request_id, worktree_path: a.path, outcome: 'unknown' });
    expect(
      await release(a, {
          request_id: grant.request_id,
          worktree_path: a.path,
          outcome: 'merged',
          target_head_sha: 'a'.repeat(40),
        }),
    ).toMatchObject({ reported: true });
  });

  afterAll(async () => {
    if (!host) {
      await handle?.pool.end();
      return;
    }
    owner?.close();
    await removeHost(db!, host.id);
    await handle!.pool.end();
  });
});
