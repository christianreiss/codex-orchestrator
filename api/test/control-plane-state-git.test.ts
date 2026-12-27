import { resumeNativeFixture } from './helpers/native-resume.js';
import { suspendOwnedMessaging } from '../src/control-plane/state/suspension.js';
import { mutateOwnerState } from '../src/control-plane/state/runtime.js';
import { withNativePrincipal } from '../src/control-plane/state/native-principal.js';
import { requestHost } from '../src/control-plane/state/admission.js';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../src/db/schema.js';
import type { Database } from '../src/db/client.js';
import type { StateSeed } from '../src/control-plane/state/catalog.js';
import { CommandExecutor } from '../src/control-plane/commands.js';
import type { PersistenceTransaction } from '../src/control-plane/persistence.js';
import { DeadlineQueue } from '../src/control-plane/deadlines.js';
import { ConnectionPresence, bindOwnerPresence } from '../src/control-plane/presence.js';
import {
  OwnerStateStore,
  OwnerStateSnapshot,
  type PreparedOwnerState,
} from '../src/control-plane/state/store.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../src/control-plane/state/runtime.js';
import { GitDirectorService, archivableClones } from '../src/services/git-director.js';
import { AgentPortalService } from '../src/services/agent-portal.js';
import { SettingsService } from '../src/services/settings.js';
import { AgentCoordination } from '../src/services/agent-coordination/index.js';
import type { AgentMessagingService } from '../src/services/agent-messaging.js';
import { createBareDbFake } from './helpers/db-fake.js';
import { loadTestEnv, testKeyring } from './helpers/test-keyring.js';
import { sha256Hex } from '../src/security/hash.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
function setup(engine: 'codex' | 'claude' | 'grok' | 'kimi' = 'codex', beforeCommit: () => void = () => {}) {
  const sessionId = randomUUID(),
    addressId = randomUUID(),
    instance = randomUUID(),
    now = new Date().toISOString(),
    key = 'owner-coordination-host',
    token = 'bridge-proof';
  const seed = {
    hosts: [
      {
        id: 1,
        fqdn: 'owner.test',
        apiKey: key,
        apiKeyHash: null,
        status: 'active',
        secure: 1,
        engines: engine,
        internalRole: null,
        expiresAt: null,
      },
    ],
    versions: [
      { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
      { name: 'agent_coordination_enabled', version: '1', updatedAt: now },
    ],
    agentSessions: [
      {
        id: sessionId,
        hostId: 1,
        agentBusAddressId: addressId,
        engine,
        username: 'root',
        cwd: '/repo',
        workspace: null,
        launchName: 'Fixture',
        bindingGeneration: 1,
        bridgeTokenHash: sha256Hex(token),
        hostAuthFingerprint: sha256Hex(key),
        bridgeExpiresAt: '2099-01-01T00:00:00Z',
        heartbeatAt: now,
        endedAt: null,
        upstreamSessionId: null,
        adapterCapabilities: { scope_protocol_version: 1 },
      },
    ],
    agentBusAddresses: [
      {
        id: addressId,
        address: `agent:${addressId}`,
        hostId: 1,
        engine,
        currentSessionId: sessionId,
        bindingGeneration: 1,
        enabled: 1,
        archivedAt: null,
        launchName: 'Fixture',
      },
    ],
  };
  const fake = createBareDbFake(
    new Map(
      Object.entries(seed).map(([name, rows]) => [
        (schema as unknown as Record<string, unknown>)[name],
        structuredClone(rows),
      ]),
    ),
  );
  const db = fake as unknown as Database,
    select = vi.spyOn(fake, 'select');
  const state = new OwnerStateStore(
    new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as unknown as StateSeed),
  );
  const deadlines = new DeadlineQueue((error) => {
    throw error;
  });
  closers.push(() => deadlines.close());
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(error) {
      throw error;
    },
    committed() {},
    notificationError(error) {
      throw error;
    },
    persistence: {
      async receipt() {
        return undefined;
      },
      async transaction(run) {
        await run(fake as unknown as PersistenceTransaction);
      },
      async record() { beforeCommit(); },
    },
  });
  const owner: OwnerRuntime = {
    state,
    deadlines,
    assertOwner() {},
    execute: (command) => executor.execute(command),
  };
  bindOwnerRuntime(db, owner);
  const presence = new ConnectionPresence((error) => {
    throw error;
  });
  bindOwnerPresence(owner, presence);
  closers.push(() => presence.close());
  const attach = (native = instance) =>
    presence.attach({
      connectionId: randomUUID(),
      hostId: 1,
      username: 'root',
      scope: { topic: 'session', session_id: sessionId, binding_generation: 1, native_instance_id: native },
    });
  const live = attach();
  const service = new AgentCoordination(db, loadTestEnv(), testKeyring(), {} as AgentMessagingService);
  const git = new GitDirectorService({ db, settings: new SettingsService(db) });
  return {
    owner,
    state,
    select,
    fake,
    service,
    sessionId,
    token,
    instance,
    presence,
    attach,
    live,
    git,
    host: state.snapshot().hosts.get(1)!,
  };
}
describe('connection-owned Git registrations', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('preserves explicitly rebound %s workspace when its launch reconnects', async (engine) => {
    const h = setup(engine), token = `reconnect-${randomUUID()}`;
    const launchWorkspace = { cwd: '/repo', git_status: 'repository' as const, git_root: '/repo', git_common_dir: '/repo/.git' };
    await mutateOwnerState(h.owner, { kind: 'test.portal-reconnect', payload: {}, prepare(ctx) {
      ctx.draft.upsert('versions', { name: 'agent_portal_enabled', version: '1', updatedAt: new Date().toISOString() });
      ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, status: 'active', invocationKind: 'interactive', workspace: { ...launchWorkspace, cwd: '/repo-task', git_root: '/repo-task', branch: null, head_sha: null, repository_key: null }, bridgeTokenHash: sha256Hex(token) });
      return null;
    } });
    const portal = new AgentPortalService(h.fake as unknown as Database, loadTestEnv(), testKeyring());
    const registration = { sessionId: h.sessionId, bridgeToken: token, engine, username: 'root', cwd: '/repo', invocationKind: 'interactive' as const, workspace: launchWorkspace };
    await portal.registerAgent(requestHost(h.host, 'owner-coordination-host'), registration);
    expect(h.state.snapshot().sessions.get(h.sessionId)?.workspace).toMatchObject({ cwd: '/repo-task', git_root: '/repo-task' });
    expect(await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: token }, () => h.git.register({ worktree_path: '/repo-task', clone_dir: '/repo/.git', engine, username: 'root', branch: 'task' }, h.host))).toMatchObject({ registered: true });
  });

  it.each(['switched off under a running session', 'off since the session started'])('registers, joins and merges with Agent Messaging %s', async (when) => {
    const h = setup();
    const as = <T>(call: () => Promise<T>) => withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, call);
    const registration = { worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'task' };
    const running = when.startsWith('switched');
    if (running) expect(await as(() => h.git.register(registration, h.host))).toMatchObject({ agent_address_bound: true });
    await mutateOwnerState(h.owner, { kind: 'test.messaging-off', payload: {}, prepare(ctx) {
      ctx.draft.upsert('versions', { name: 'agent_messaging_enabled', version: '0', updatedAt: new Date().toISOString() });
      if (running) suspendOwnedMessaging(ctx, 1, 'messaging_disabled');
      else ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, agentBusAddressId: null, adapterCapabilities: null });
      return null;
    } });
    if (running) {
      h.live.detach();
      h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root',
        scope: { topic: 'session', session_id: h.sessionId, binding_generation: 2, native_instance_id: h.instance } });
    }
    expect(await as(() => h.git.register(registration, h.host))).toMatchObject({ registered: true, agent_address_bound: running });
    expect(await as(() => h.git.join({ worktree_path: '/repo', task: 'without messaging', target_branch: 'main' }, h.host))).toMatchObject({ joined: true });
    const merge = await as(() => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['a.ts'] }, h.host));
    expect(merge).toMatchObject({ verdict: 'allow' });
    expect(await as(() => h.git.release({ worktree_path: '/repo', deregister: true }, h.host))).toMatchObject({ released: 1 });
  });

  it('keeps missing-claim diagnostics bounded for a large merge and names a covering root claim', async () => {
    const h = setup();
    await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register({ worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'task' }, h.host));
    const error = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: Array.from({ length: 314 }, (_, i) => `src/changed-file-${i}.ts`) }, h.host)).catch(e => e);
    expect(error).toMatchObject({ code: 'resource_claim_required', message: expect.stringContaining('path /repo'), extra: { missing_total: 315, missing_path_count: 314 } });
    expect(error.message).toContain('common_dir=/repo/.git branch=main');
    expect(JSON.stringify(error).length).toBeLessThan(2500);
  });
  it('requires the actual native owner to release a connection registration', async () => {
    const h = setup(), args = { worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'work' };
    const registered = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register(args, h.host));
    await expect(h.git.release({ worktree_path: '/repo', deregister: true }, h.host)).rejects.toThrow('Authenticated original session');
    expect(h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))?.status).toBe('active');
    const foreignId = randomUUID(), foreignAddress = randomUUID(), foreignToken = 'foreign-native';
    await mutateOwnerState(h.owner, { kind: 'test.foreign-native', payload: {}, prepare(ctx) {
      const session = ctx.snapshot.sessions.get(h.sessionId)!;
      ctx.draft.upsert('agentSessions', { ...session, id: foreignId, agentBusAddressId: foreignAddress, bridgeTokenHash: sha256Hex(foreignToken) });
      const address = ctx.snapshot.addresses.get(session.agentBusAddressId!)!;
      ctx.draft.upsert('agentBusAddresses', { ...address, id: foreignAddress, address: 'agent:' + foreignAddress, currentSessionId: foreignId });
      return null;
    } });
    h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root', scope: { topic: 'session', session_id: foreignId, binding_generation: 1, native_instance_id: randomUUID() } });
    await expect(withNativePrincipal({ sessionId: foreignId, bridgeToken: foreignToken }, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host))).rejects.toThrow('another session binding');
    await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host));
  });

  it('marks a registration as the caller\'s own only for the authenticated native session', async () => {
    const h = setup(), args = { worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'work' };
    await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register(args, h.host));
    const worktrees = async (list: Promise<Record<string, unknown>>) =>
      ((await list).clones as Array<{ worktrees: Array<Record<string, unknown>> }>)[0]!.worktrees;
    for (const detail of ['full', 'summary']) {
      const own = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => worktrees(h.git.list({ worktree_path: '/repo', scope: 'clone', detail }, h.host)));
      expect(own[0]).toMatchObject({ worktree_path: '/repo', owned_by_you: true });
      // Without a proven caller the Director cannot tell, so it says nothing.
      expect(Object.keys((await worktrees(h.git.list({ worktree_path: '/repo', scope: 'clone', detail }, h.host)))[0]!)).not.toContain('owned_by_you');
      const forged = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: 'not-the-token' }, () => worktrees(h.git.list({ worktree_path: '/repo', scope: 'clone', detail }, h.host)));
      expect(Object.keys(forged[0]!)).not.toContain('owned_by_you');
    }
    const foreignId = randomUUID(), foreignAddress = randomUUID(), foreignToken = 'foreign-native';
    await mutateOwnerState(h.owner, { kind: 'test.foreign-native', payload: {}, prepare(ctx) {
      const session = ctx.snapshot.sessions.get(h.sessionId)!;
      ctx.draft.upsert('agentSessions', { ...session, id: foreignId, agentBusAddressId: foreignAddress, bridgeTokenHash: sha256Hex(foreignToken) });
      const address = ctx.snapshot.addresses.get(session.agentBusAddressId!)!;
      ctx.draft.upsert('agentBusAddresses', { ...address, id: foreignAddress, address: 'agent:' + foreignAddress, currentSessionId: foreignId });
      return null;
    } });
    const peer = await withNativePrincipal({ sessionId: foreignId, bridgeToken: foreignToken }, () => worktrees(h.git.list({ worktree_path: '/repo', scope: 'clone' }, h.host)));
    expect(peer[0]).toMatchObject({ worktree_path: '/repo', owned_by_you: false });
    await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host));
  });

  it('registers once then reads occupancy without SQL or commands, preserving uncertain exclusion', async () => {
    const h = setup();
    const args = {
      worktree_path: '/repo',
      clone_dir: '/repo/.git',
      repo_root: '/repo',
      engine: 'codex',
      username: 'root',
      branch: 'work',
    };
    const registered = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () =>
      h.git.register(args, h.host),
    );
    expect(registered.expires_at).toBeNull();
    const command = vi.spyOn(h.owner, 'execute');
    for (let n = 0; n < 10; n++) await h.git.list({ worktree_path: '/repo', scope: 'clone' }, h.host);
    expect(command).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
    h.live.detach();
    await h.git.reconcileOwned();
    const row = h.state.snapshot().table('gitWorktrees').all()[0]!;
    expect(row.status).toBe('uncertain');
    const wrong = h.attach(randomUUID());
    await expect(
      withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () =>
        h.git.register(args, h.host),
      ),
    ).rejects.toThrow('retains exclusion');
    wrong.detach();
    h.attach();
    await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () =>
      h.git.register(args, h.host),
    );
    expect(h.state.snapshot().table('gitWorktrees').get(row.id)?.status).toBe('active');
    await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host));
    expect(h.state.snapshot().table('gitWorktrees').get(row.id)?.status).toBe('released');
    expect(h.select).not.toHaveBeenCalled();
  });
  it('keeps merge permission absolute and never renews it through status polls', async () => {
    const h = setup();
    await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'merge fixture',
      resources: [
        { kind: 'path', host_id: 1, path: '/repo' },
        { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' },
      ],
    });
    await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () =>
      h.git.register(
        {
          worktree_path: '/repo',
          clone_dir: '/repo/.git',
          engine: 'codex',
          username: 'root',
          branch: 'work',
        },
        h.host,
      ),
    );
    const request = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.requestMerge(
      {
        worktree_path: '/repo',
        target_branch: 'main',
        client_request_id: randomUUID(),
        changed_paths: ['src/main.ts'],
      },
      h.host,
    ));
    expect(request.verdict).toBe('allow');
    h.select.mockClear();
    const deadline = request.lease_expires_at,
      command = vi.spyOn(h.owner, 'execute');
    for (let n = 0; n < 10; n++)
      expect((await h.git.mergeStatus({ request_id: request.request_id }, h.host)).lease_expires_at).toBe(
        deadline,
      );
    expect(command).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });
});

describe('exact transcript Git continuation', () => {
  it.each(['same', 'foreign-transcript', 'old-attached'])('rebinds only a detached lifecycle of the same transcript and never carries merge permission (%s)', async (scenario) => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'merge continuation', resources: [{ kind: 'path', host_id: 1, path: '/repo' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }] });
    const args = { worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'work' };
    const registered = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register(args, h.host));
    const lease = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/main.ts'] }, h.host));
    expect(lease.verdict).toBe('allow');
    if (scenario !== 'old-attached') h.live.detach();
    const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
    if (scenario === 'foreign-transcript') await mutateOwnerState(h.owner, { kind: 'test.foreign-transcript', payload: {}, prepare(ctx) { ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(next.id)!, upstreamSessionId: randomUUID() }); return null; } });
    await h.git.reconcileOwned();
    const register = () => withNativePrincipal({ sessionId: next.id, bridgeToken: next.token }, () => h.git.register(args, h.host));
    if (scenario === 'same') {
      await expect(withNativePrincipal({ sessionId: next.id, bridgeToken: next.token }, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host))).rejects.toMatchObject({
        code: 'git_director_owner_uncertain', message: expect.stringContaining('git_register'),
      });
      expect(await register()).toMatchObject({ registered: true, rebound: true, worktree_id: registered.worktree_id, withdrawn_request_ids: [lease.request_id] });
      expect(h.state.snapshot().table('gitMergeRequests').get(String(lease.request_id))).toMatchObject({ verdict: 'allow', outcome: 'withdrawn' });
      expect(h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))?.agentSessionId).toBe(next.id);
      await expect(withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host))).rejects.toThrow();
      await expect(withNativePrincipal({ sessionId: next.id, bridgeToken: next.token }, () => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/main.ts'] }, h.host))).rejects.toMatchObject({
        code: 'resource_claim_conflict', message: expect.stringContaining('resource_claim_status({claim_id,renew:true})'),
      });
      expect(await h.service.claims.status(next.id, next.token, { claim_id: claim.id, renew: true })).toMatchObject({ state: 'active', session_id: next.id });
      const fresh = await withNativePrincipal({ sessionId: next.id, bridgeToken: next.token }, () => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/main.ts'] }, h.host));
      expect(fresh.verdict).toBe('allow');
      expect(fresh.request_id).not.toBe(lease.request_id);
      await withNativePrincipal({ sessionId: next.id, bridgeToken: next.token }, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host));
    } else if (scenario === 'foreign-transcript') {
      // The original lifecycle ended and nobody can continue its transcript:
      // its registration is abandoned and its lease reclaimed, so the path is
      // free for any session rather than wedged until an operator evicts it.
      expect(h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))?.status).toBe('abandoned');
      expect(h.state.snapshot().table('gitMergeRequests').get(String(lease.request_id))).toMatchObject({ verdict: 'allow', outcome: 'expired' });
      expect(await register()).toMatchObject({ registered: true });
      expect(h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))?.agentSessionId).toBe(next.id);
    } else {
      await expect(register()).rejects.toThrow('retains exclusion');
      expect(h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))?.agentSessionId).toBe(h.sessionId);
    }
  });
});

describe('Git continuation after a client restart of the same launch (feedback e2b5faec)', () => {
  const GRACE = 5 * 60_000;
  const args = { worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'work' };
  const restarted = async () => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'commit on main', resources: [{ kind: 'path', host_id: 1, path: '/repo' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }] });
    const registered = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register(args, h.host));
    h.live.detach();
    await mutateOwnerState(h.owner, { kind: 'test.same-launch-rebind', payload: {}, prepare(ctx) {
      const session = ctx.snapshot.sessions.get(h.sessionId)!;
      ctx.draft.upsert('agentSessions', { ...session, bindingGeneration: 9 });
      ctx.draft.upsert('agentBusAddresses', { ...ctx.snapshot.addresses.get(session.agentBusAddressId!)!, bindingGeneration: 9 });
      return null;
    } });
    h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root', scope: { topic: 'session', session_id: h.sessionId, binding_generation: 9, native_instance_id: randomUUID() } });
    await h.service.reconcileOwned();
    await h.git.reconcileOwned();
    const row = () => h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))!;
    expect(row()).toMatchObject({ status: 'uncertain', agentBindingGeneration: 1 });
    return { h, claim, row };
  };
  it('re-registers and merges again once the later binding continues its claim', async () => {
    const { h, claim, row } = await restarted();
    expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: claim.id, renew: true })).toMatchObject({ state: 'active', generation: 9 });
    expect(await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register(args, h.host))).toMatchObject({ registered: true, rebound: true });
    expect(row()).toMatchObject({ status: 'active', agentSessionId: h.sessionId, agentBindingGeneration: 9 });
    const lease = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/main.ts'] }, h.host));
    expect(lease.verdict).toBe('allow');
  });
  it('abandons the old binding\'s registration after the grace while the same launch stays attached', async () => {
    const { h, row } = await restarted();
    const later = new GitDirectorService({ db: h.fake as unknown as Database, settings: new SettingsService(h.fake as unknown as Database), now: () => new Date(Date.now() + GRACE + 30_000).toISOString() });
    await later.reconcileOwned();
    expect(row()).toMatchObject({ status: 'abandoned' });
  });
});

it.each(['codex','claude','grok','kimi'] as const)('%s explains missing native Git proof without creating registrations',async engine=>{
 const h=setup(engine),args={worktree_path:'/repo',clone_dir:'/repo/.git',repo_root:'/repo',engine,username:'root',branch:'work'};
 await expect(h.git.register(args,h.host)).rejects.toMatchObject({code:'git_director_owner_required',message:expect.stringContaining('cxx communicator status')});
 await expect(h.git.register(args,h.host)).rejects.toMatchObject({code:'git_director_owner_required',message:expect.stringContaining('Desktop Code-tab')});
 await expect(withNativePrincipal({sessionId:h.sessionId,bridgeToken:h.token},()=>h.git.register({...args,worktree_path:'/nested'},h.host))).rejects.toMatchObject({code:'git_director_owner_required',message:expect.stringContaining('agent_context_update')});
 h.live.detach();
 await expect(withNativePrincipal({sessionId:h.sessionId,bridgeToken:h.token},()=>h.git.register(args,h.host))).rejects.toMatchObject({code:'git_director_owner_required',message:expect.stringContaining('cxx communicator status')});
 expect(h.state.snapshot().table('gitWorktrees').all()).toHaveLength(0);
});

it.each(['codex', 'claude', 'grok', 'kimi'] as const)('%s distinguishes a registration username mismatch from workspace binding', async engine => {
  const h = setup(engine);
  const register = (username?: string) => withNativePrincipal(
    { sessionId: h.sessionId, bridgeToken: h.token },
    () => h.git.register({ worktree_path: '/repo', clone_dir: '/repo/.git', engine, username }, h.host),
  );
  await expect(register('Fixture')).rejects.toMatchObject({
    code: 'git_director_username_mismatch',
    message: expect.stringContaining('OS username'),
  });
  expect(h.state.snapshot().table('gitWorktrees').all()).toHaveLength(0);
  await expect(register()).resolves.toMatchObject({ registered: true, agent_address_bound: true });
  await expect(register('root')).resolves.toMatchObject({ registered: true, agent_address_bound: true });
  expect(h.state.snapshot().table('gitWorktrees').all()[0]?.username).toBe('root');
});

it.each(['codex', 'claude', 'grok', 'kimi'] as const)('%s registers its matching checked-in workspace without another context update', async engine => {
  const h = setup(engine);
  await mutateOwnerState(h.owner, { kind: 'test.checked-in-workspace', payload: {}, prepare(ctx) {
    ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, workspace: {
      cwd: '/repo/src', git_status: 'repository', git_root: '/repo', git_common_dir: '/repo/.git', branch: 'main', head_sha: null, repository_key: null,
    } });
    return null;
  } });
  const register = (input: Record<string, unknown>) => withNativePrincipal(
    { sessionId: h.sessionId, bridgeToken: h.token },
    () => h.git.register({ worktree_path: '/repo', clone_dir: '/repo/.git', engine, ...input }, h.host),
  );
  await expect(register({ engine: engine === 'codex' ? 'claude' : 'codex' })).rejects.toMatchObject({
    code: 'git_director_owner_required', extra: { mismatch_fields: ['engine'] },
    message: expect.stringContaining('Mismatched fields: engine'),
  });
  await expect(register({ worktree_path: '/other' })).rejects.toMatchObject({
    code: 'git_director_owner_required', extra: { mismatch_fields: ['worktree_path'] },
    message: expect.stringContaining('agent_context_update'),
  });
  expect(h.state.snapshot().table('gitWorktrees').all()).toHaveLength(0);
  await expect(register({})).resolves.toMatchObject({ registered: true, agent_address_bound: true });
});

describe('Git Director feedback sweep (registration state, remotes, nesting, list filters)', () => {
  const as = <T>(h: ReturnType<typeof setup>, run: () => Promise<T>) =>
    withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, run);
  const edit = (h: ReturnType<typeof setup>, apply: (draft: ReturnType<typeof h.state.begin>) => void) => {
    const draft = h.state.begin();
    apply(draft);
    const revision = h.state.revision();
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
  };
  const claimRepo = (h: ReturnType<typeof setup>, root = '/repo', commonDir = '/repo/.git') =>
    h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'feedback sweep',
      resources: [
        { kind: 'path', host_id: 1, path: root },
        { kind: 'git', host_id: 1, common_dir: commonDir, branch: 'main' },
      ],
    });
  const base = { worktree_path: '/repo', clone_dir: '/repo/.git', repo_root: '/repo', engine: 'codex', username: 'root', branch: 'work' };
  it('returns a large native-owner lease only while its checkout and branch remain covered', async () => {
    const h = setup();
    const claim = await claimRepo(h);
    await as(h, () => h.git.register(base, h.host));
    const args = { worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(),
      changed_paths: Array.from({ length: 673 }, (_, n) => `docs/${n}.md`) };
    const lease = await as(h, () => h.git.requestMerge(args, h.host));
    const status = () => as(h, () => h.git.mergeStatus({ request_id: lease.request_id }, h.host));
    expect(lease).toMatchObject({ verdict: 'allow', changed_path_scope: 'worktree', reported_changed_path_count: 673 });
    expect(await status()).toMatchObject({ request_id: lease.request_id, verdict: 'allow', lease_expires_at: lease.lease_expires_at });
    await h.service.claims.release(h.sessionId, h.token, { claim_id: claim.id, outcome: 'completed', reason: 'test complete' });
    await expect(status()).rejects.toMatchObject({ code: 'resource_claim_required' });
    await expect(as(h, () => h.git.requestMerge(args, h.host))).rejects.toMatchObject({ code: 'resource_claim_required' });
  });
  it('re-decides a waiting request only for changes that can affect it', async () => {
    const h = setup();
    await claimRepo(h);
    await as(h, () => h.git.register(base, h.host));
    const ask = (path: string) => as(h, () => h.git.requestMerge(
      { worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: [path] }, h.host));
    const lease = await ask('a.ts'), waiting = await ask('b.ts');
    expect([lease.verdict, waiting.verdict]).toEqual(['allow', 'wait']);
    const poll = () => as(h, () => h.git.mergeStatus({ request_id: waiting.request_id }, h.host));
    const command = vi.spyOn(h.owner, 'execute');
    await poll();
    const evaluated = command.mock.calls.length;
    expect(evaluated).toBeGreaterThan(0);
    await poll();
    const claim = (resources: unknown[]) => edit(h, (draft) => draft.upsert('agentResourceClaims', {
      ...h.state.snapshot().claims.all()[0]!, id: randomUUID(), sessionId: randomUUID(), clientRequestId: randomUUID(), resources } as never));
    claim([{ kind: 'path', host_id: 1, path: '/elsewhere' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'other' }]);
    claim([{ kind: 'path', host_id: 2, path: '/repo' }]);
    expect(await poll()).toMatchObject({ verdict: 'wait' });
    expect(command).toHaveBeenCalledTimes(evaluated);
    claim([{ kind: 'path', host_id: 1, path: '/repo/b.ts' }]);
    await expect(poll()).rejects.toMatchObject({ code: 'resource_claim_conflict' });
    edit(h, (draft) => { for (const row of h.state.snapshot().claims.all()) if (row.sessionId !== h.sessionId) draft.remove('agentResourceClaims', row.id); });
    // A finished holder changes the clone's own rows and promotes the waiter.
    await as(h, () => h.git.release({ request_id: lease.request_id, worktree_path: '/repo', outcome: 'aborted' }, h.host));
    expect(await poll()).toMatchObject({ verdict: 'allow' });
  });
  const withWorkspace = (h: ReturnType<typeof setup>) =>
    mutateOwnerState(h.owner, { kind: 'test.workspace', payload: {}, prepare(ctx) {
      ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, workspace: {
        cwd: '/repo', git_status: 'repository', git_root: '/repo', git_common_dir: '/repo/.git', branch: 'work', head_sha: null, repository_key: null,
      } });
      return null;
    } });

  it.each((['codex', 'claude', 'grok', 'kimi'] as const).flatMap(engine => ['owner_restart', 'disconnected'].map(reason => ({ engine, reason }))))('restores the exact $engine native registration after $reason without re-registering', async ({ engine, reason }) => {
    const h = setup(engine);
    await claimRepo(h);
    const registered = await as(h, () => h.git.register({ ...base, engine }, h.host));
    const id = String(registered.worktree_id);
    edit(h, (draft) => draft.upsert('gitWorktrees', { ...draft.table('gitWorktrees').get(id)!, status: 'uncertain', uncertaintyReason: reason }));
    const result = await as(h, () => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/a.ts'] }, h.host));
    expect(result.verdict).toBe('allow');
    expect(h.state.snapshot().table('gitWorktrees').get(id)).toMatchObject({ status: 'active', uncertaintyReason: null });
  });

  it('does not publish recovery if the exact native instance disconnects during persistence', async () => {
    let disconnect = () => {};
    const h = setup('codex', () => disconnect());
    const id = String((await as(h, () => h.git.register(base, h.host))).worktree_id);
    edit(h, (draft) => draft.upsert('gitWorktrees', { ...draft.table('gitWorktrees').get(id)!, status: 'uncertain', uncertaintyReason: 'owner_restart' }));
    disconnect = () => h.live.detach();
    await expect(h.git.reconcileOwned()).rejects.toMatchObject({ code: 'git_director_owner_uncertain' });
    expect(h.state.snapshot().table('gitWorktrees').get(id)).toMatchObject({ status: 'uncertain', uncertaintyReason: 'owner_restart' });
  });

  it('retains uncertainty for a different native instance and unknown outcomes', async () => {
    const h = setup();
    await claimRepo(h);
    const id = String((await as(h, () => h.git.register(base, h.host))).worktree_id);
    h.live.detach();
    h.attach(randomUUID());
    edit(h, (draft) => draft.upsert('gitWorktrees', { ...draft.table('gitWorktrees').get(id)!, status: 'uncertain', uncertaintyReason: 'disconnected' }));
    await h.git.reconcileOwned();
    expect(h.state.snapshot().table('gitWorktrees').get(id)?.status).toBe('uncertain');
    h.attach();
    edit(h, (draft) => draft.upsert('gitWorktrees', { ...draft.table('gitWorktrees').get(id)!, uncertaintyReason: 'unknown' }));
    await h.git.reconcileOwned();
    expect(h.state.snapshot().table('gitWorktrees').get(id)).toMatchObject({ status: 'uncertain', uncertaintyReason: 'unknown' });
  });

  it('git_director_worktree_changed names the recorded field that changed while judging (5d35864a)', async () => {
    const h = setup();
    await claimRepo(h);
    let id = '';
    const judge = { model: 'fixture', judge: async () => {
      edit(h, (draft) => draft.upsert('gitWorktrees', { ...draft.table('gitWorktrees').get(id)!, status: 'uncertain', uncertaintyReason: 'disconnected' }));
      return { verdict: 'wait' as const, reason: 'fixture' };
    } };
    const deps = (h.git as unknown as { deps: { db: Database; settings: SettingsService } }).deps;
    const git = new GitDirectorService({ db: deps.db, settings: deps.settings, judge });
    id = String((await as(h, () => git.register(base, h.host))).worktree_id);
    const first = await as(h, () => git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/a.ts'] }, h.host));
    expect(first.verdict).toBe('allow');
    await expect(as(h, () => git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/a.ts'] }, h.host))).rejects.toMatchObject({
      code: 'git_director_worktree_changed',
      message: expect.stringContaining('status uncertain (disconnected)'),
      extra: expect.objectContaining({ changed: expect.arrayContaining(['status']) }),
    });
  });

  it('refuses to replace a live clone remote with a different repository (00c4d271)', async () => {
    const h = setup();
    const real = 'ssh://git@git.example.org:2222/team/project.git';
    await as(h, () => h.git.register({ ...base, remote_url: real }, h.host));
    const clone = () => h.state.snapshot().table('gitClones').all()[0]!;
    const key = clone().remoteKey;
    await expect(as(h, () => h.git.register({ ...base, remote_url: 'ssh://git@git@git.example.org:2222/team/project.git' }, h.host))).rejects.toMatchObject({
      code: 'git_director_remote_mismatch',
      message: expect.stringContaining(real),
    });
    expect(clone().remoteKey).toBe(key);
    expect(clone().remoteUrl).toBe(real);
    // Another spelling of the same repository is not a change.
    await as(h, () => h.git.register({ ...base, remote_url: 'https://git.example.org/team/project' }, h.host));
    expect(clone().remoteKey).toBe(key);
    // With no live registration left, a genuine move is accepted.
    await as(h, () => h.git.release({ worktree_path: '/repo', deregister: true }, h.host));
    await as(h, () => h.git.register({ ...base, remote_url: 'https://example.test/moved/repo.git' }, h.host));
    expect(clone().remoteKey).not.toBe(key);
  });

  it('registers a nested repository below the bound checkout without rebinding (054da397)', async () => {
    const h = setup();
    await withWorkspace(h);
    await as(h, () => h.git.register(base, h.host));
    const nested = await as(h, () => h.git.register({ ...base, worktree_path: '/repo/MD', clone_dir: '/repo/MD/.git', repo_root: '/repo/MD', branch: 'master' }, h.host));
    expect(nested).toMatchObject({ registered: true, agent_address_bound: true });
    // Same repository below the root, or a sibling path, still needs agent_context_update.
    for (const args of [
      { ...base, worktree_path: '/repo/sub', clone_dir: '/repo/.git' },
      { worktree_path: '/repo/sub', repo_root: '/repo/sub', engine: 'codex', username: 'root' },
      { ...base, worktree_path: '/repository/MD', clone_dir: '/repository/MD/.git' },
    ])
      await expect(as(h, () => h.git.register(args, h.host))).rejects.toMatchObject({ code: 'git_director_owner_required' });
    await claimRepo(h, '/repo/MD', '/repo/MD/.git');
    expect((await as(h, () => h.git.requestMerge({ worktree_path: '/repo/MD', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['x.md'] }, h.host))).verdict).toBe('allow');
    expect(h.state.snapshot().table('gitWorktrees').all().filter((row) => row.status === 'active')).toHaveLength(2);
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    '%s registers a claimed same-clone linked worktree without rebinding the parent',
    async (engine) => {
      const h = setup(engine);
      await withWorkspace(h);
      const parent = await as(h, () => h.git.register({ ...base, engine }, h.host));
      const child = { ...base, engine, worktree_path: '/repo-task', repo_root: '/repo-task', branch: 'child-task' };
      const register = (args = child) => as(h, () => h.git.register(args, h.host));

      await expect(register()).rejects.toMatchObject({ code: 'git_director_owner_required' });
      await h.service.claims.acquire(h.sessionId, h.token, {
        client_request_id: randomUUID(),
        purpose: 'isolated native child',
        resources: [
          { kind: 'path', host_id: 1, path: child.worktree_path },
          { kind: 'git', host_id: 1, common_dir: child.clone_dir, branch: child.branch },
        ],
      });
      await expect(register({ ...child, branch: 'unclaimed' })).rejects.toMatchObject({
        code: 'git_director_owner_required',
      });
      await expect(register({ ...child, clone_dir: '/other/.git' })).rejects.toMatchObject({
        code: 'git_director_owner_required',
      });
      const supplemental = await register();
      expect(supplemental).toMatchObject({ registered: true, agent_address_bound: true });
      expect(supplemental.clone).toMatchObject({ clone_dir: child.clone_dir, repo_root: '/repo' });
      expect(supplemental.worktree_id).not.toBe(parent.worktree_id);
      await expect(as(h, () => h.git.join({
        worktree_path: child.worktree_path, target_branch: 'main', paths: ['src/a.ts'],
      }, h.host))).resolves.toMatchObject({ joined: true });
      const request = () => as(h, () => h.git.requestMerge({
        worktree_path: child.worktree_path, target_branch: 'main', changed_paths: ['src/a.ts'],
        client_request_id: randomUUID(),
      }, h.host));
      await expect(request()).rejects.toMatchObject({ code: 'resource_claim_required' });
      await claimRepo(h, child.worktree_path);
      expect((await request()).verdict).toBe('allow');

      expect(h.state.snapshot().sessions.get(h.sessionId)?.workspace).toMatchObject({
        cwd: '/repo', git_root: '/repo', git_common_dir: '/repo/.git', branch: 'work',
      });
      expect(h.state.snapshot().table('gitWorktrees').get(String(parent.worktree_id))?.status).toBe('active');
    },
  );

  it('names the separate path claim when only a git claim carries the linked worktree path (caae5bf8)', async () => {
    const h = setup();
    await withWorkspace(h);
    await as(h, () => h.git.register(base, h.host));
    const child = { ...base, worktree_path: '/repo-task', repo_root: '/repo-task', branch: 'task/x' };
    const register = () => as(h, () => h.git.register(child, h.host));
    // The reporter's single claim: git identity plus the redundant path field.
    await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'isolated native child',
      resources: [{ kind: 'git', host_id: 1, common_dir: child.clone_dir, branch: child.branch, path: child.worktree_path }],
    });
    // A git resource's path excludes nothing, so it must not stand in for the path claim.
    const refusal = await register().catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'git_director_owner_required', extra: { mismatch_fields: ['worktree_path'], linked_worktree_unmet: 'path_claim_missing' } });
    expect((refusal as Error).message).toContain('Same-clone linked worktree exception not met: no live path claim on exactly /repo-task');
    expect((refusal as Error).message).toContain('{kind:"path", path:<exact worktree path>}');
    expect((refusal as Error).message).toContain('The optional path of a git resource is not a path claim.');
    await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'isolated native child path',
      resources: [{ kind: 'path', host_id: 1, path: child.worktree_path }],
    });
    await expect(register()).resolves.toMatchObject({ registered: true, agent_address_bound: true });
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    '%s names the unmet precondition when a session outside any checkout registers a claimed linked worktree (42c95790)',
    async (engine) => {
      const h = setup(engine);
      // Bound to a home directory, not a Git checkout.
      await mutateOwnerState(h.owner, { kind: 'test.home-workspace', payload: {}, prepare(ctx) {
        ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, cwd: '/home/root', workspace: {
          cwd: '/home/root', git_status: 'none', git_root: null, git_common_dir: null, branch: null, head_sha: null, repository_key: null,
        } });
        return null;
      } });
      const child = { ...base, engine, worktree_path: '/tmp/task', repo_root: '/tmp/task', branch: 'task-x' };
      await h.service.claims.acquire(h.sessionId, h.token, {
        client_request_id: randomUUID(), purpose: 'linked task worktree',
        resources: [
          { kind: 'path', host_id: 1, path: child.worktree_path },
          { kind: 'git', host_id: 1, common_dir: child.clone_dir, branch: child.branch },
        ],
      });
      const refusal = await as(h, () => h.git.register(child, h.host)).catch((error: unknown) => error);
      expect(refusal).toMatchObject({ code: 'git_director_owner_required',
        extra: { mismatch_fields: ['worktree_path'], linked_worktree_unmet: 'session_not_in_checkout' } });
      expect((refusal as Error).message).toContain('your session is bound to /home/root, which is not a Git checkout');
      expect((refusal as Error).message).toContain('claims alone do not establish the clone');
      // A checkout of the clone bound with agent_context_update is the missing step.
      await withWorkspace(h);
      await expect(as(h, () => h.git.register(child, h.host))).resolves.toMatchObject({ registered: true, agent_address_bound: true });
      const other = await as(h, () => h.git.register({ ...child, clone_dir: '/other/.git' }, h.host)).catch((error: unknown) => error);
      expect(other).toMatchObject({ extra: { linked_worktree_unmet: 'clone_dir_differs' } });
    },
  );

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    '%s registers several separate repositories by binding each in turn, keeping earlier registrations mergeable (0a165f7c, 7f0cc718)',
    async (engine) => {
      const h = setup(engine);
      const bind = (root: string) => h.service.update(h.sessionId, h.token, {
        workspace: { cwd: root, git_status: 'repository', git_root: root, git_common_dir: `${root}/.git`, branch: 'work' },
      });
      const repoA = { ...base, engine }, repoB = { ...repoA, worktree_path: '/other', clone_dir: '/other/.git', repo_root: '/other' };
      await bind('/repo');
      await claimRepo(h);
      const a = await as(h, () => h.git.register(repoA, h.host));
      // A separate repository while bound elsewhere: the refusal names the step and that it keeps repo A.
      const refusal = await as(h, () => h.git.register(repoB, h.host)).catch((error: unknown) => error);
      expect(refusal).toMatchObject({ code: 'git_director_owner_required', extra: { linked_worktree_unmet: 'clone_dir_differs' } });
      expect((refusal as Error).message).toContain('Rebinding keeps the other registrations and claims of this session');
      expect((refusal as Error).message).toContain('a native child asks its parent');
      const generation = h.state.snapshot().sessions.get(h.sessionId)!.bindingGeneration;
      await bind('/other');
      expect(h.state.snapshot().sessions.get(h.sessionId)!.bindingGeneration).toBe(generation);
      const b = await as(h, () => h.git.register(repoB, h.host));
      expect(b).toMatchObject({ registered: true, agent_address_bound: true });
      await claimRepo(h, '/other', '/other/.git');
      const merge = (worktree_path: string) => as(h, () => h.git.requestMerge({
        worktree_path, target_branch: 'main', changed_paths: ['src/a.ts'], client_request_id: randomUUID(),
      }, h.host));
      // Repository A, registered under the earlier binding, still merges under its lease.
      expect((await merge('/repo')).verdict).toBe('allow');
      expect((await merge('/other')).verdict).toBe('allow');
      expect(h.state.snapshot().table('gitWorktrees').get(String(a.worktree_id))).toMatchObject({ status: 'active', agentSessionId: h.sessionId });
    },
  );

  it('filters git_list by remote_url and clone_dir (ee7397de)', async () => {
    const h = setup();
    await withWorkspace(h);
    await as(h, () => h.git.register({ ...base, remote_url: 'git@example.test:org/parent.git' }, h.host));
    await as(h, () => h.git.register({ ...base, worktree_path: '/repo/MD', clone_dir: '/repo/MD/.git', repo_root: '/repo/MD', remote_url: 'https://example.test/org/md' }, h.host));
    expect((await h.git.list({}, h.host)).total).toBe(2);
    const byRemote = await h.git.list({ remote_url: 'https://example.test/org/parent' }, h.host);
    expect(byRemote).toMatchObject({ total: 1, clones: [expect.objectContaining({ clone_dir: '/repo/.git' })] });
    const byDir = await h.git.list({ clone_dir: '/repo/MD/.git/' }, h.host);
    expect(byDir).toMatchObject({ total: 1, clones: [expect.objectContaining({ clone_dir: '/repo/MD/.git' })] });
    expect((await h.git.list({ remote_url: 'https://example.test/org/none' }, h.host)).total).toBe(0);
  });
});

describe('offline Git registration owners', () => {
  const GRACE = 5 * 60_000;
  const foreign = async (h: ReturnType<typeof setup>) => {
    const id = randomUUID(), address = randomUUID(), token = 'foreign-native';
    await mutateOwnerState(h.owner, { kind: 'test.foreign-native', payload: {}, prepare(ctx) {
      const session = ctx.snapshot.sessions.get(h.sessionId)!;
      ctx.draft.upsert('agentSessions', { ...session, id, agentBusAddressId: address, upstreamSessionId: randomUUID(), bridgeTokenHash: sha256Hex(token) });
      const row = ctx.snapshot.addresses.get(session.agentBusAddressId!)!;
      ctx.draft.upsert('agentBusAddresses', { ...row, id: address, address: 'agent:' + address, currentSessionId: id });
      return null;
    } });
    h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root', scope: { topic: 'session', session_id: id, binding_generation: 1, native_instance_id: randomUUID() } });
    return { id, token };
  };
  it('abandons the registration of an owner offline past the grace, reclaims its lease and frees the path', async () => {
    const h = setup(), args = { worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'work' };
    await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'merge fixture', resources: [{ kind: 'path', host_id: 1, path: '/repo' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }] });
    const registered = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register(args, h.host));
    const lease = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.requestMerge({ worktree_path: '/repo', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/main.ts'] }, h.host));
    expect(lease.verdict).toBe('allow');
    h.live.detach();
    await h.git.reconcileOwned();
    const row = () => h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))!;
    expect(row()).toMatchObject({ status: 'uncertain', uncertaintyReason: 'disconnected' });
    const other = await foreign(h);
    await expect(withNativePrincipal({ sessionId: other.id, bridgeToken: other.token }, () => h.git.register(args, h.host))).rejects.toThrow('retains exclusion');
    const later = new GitDirectorService({ db: h.fake as unknown as Database, settings: new SettingsService(h.fake as unknown as Database), now: () => new Date(Date.now() + GRACE + 30_000).toISOString() });
    await later.reconcileOwned();
    expect(row()).toMatchObject({ status: 'abandoned' });
    expect(row().releasedAt).not.toBeNull();
    expect(h.state.snapshot().table('gitMergeRequests').get(String(lease.request_id))).toMatchObject({ verdict: 'allow', outcome: 'expired' });
    expect(h.state.snapshot().sessions.get(h.sessionId)?.endedAt).toBeNull();
    expect(await withNativePrincipal({ sessionId: other.id, bridgeToken: other.token }, () => h.git.register(args, h.host))).toMatchObject({ registered: true });
    expect(row()).toMatchObject({ status: 'active', agentSessionId: other.id });
  });
  it('keeps the registration of an owner that reconnected', async () => {
    const h = setup(), args = { worktree_path: '/repo', clone_dir: '/repo/.git', engine: 'codex', username: 'root', branch: 'work' };
    const registered = await withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, () => h.git.register(args, h.host));
    h.live.detach();
    await h.git.reconcileOwned();
    h.attach();
    const later = new GitDirectorService({ db: h.fake as unknown as Database, settings: new SettingsService(h.fake as unknown as Database), now: () => new Date(Date.now() + 10 * GRACE).toISOString() });
    await later.reconcileOwned();
    expect(h.state.snapshot().table('gitWorktrees').get(String(registered.worktree_id))?.status).toBe('active');
  });
});

describe('dormant clone archiving', () => {
  const DAY = 86_400_000;
  const principal = <T>(h: ReturnType<typeof setup>, run: () => Promise<T>) => withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, run);
  function clocked(h: ReturnType<typeof setup>, start = Date.now()) {
    let at = start;
    const git = new GitDirectorService({ db: h.fake as unknown as Database, settings: new SettingsService(h.fake as unknown as Database), now: () => new Date(at).toISOString(), cloneArchiveDays: 14 });
    return { git, advance: (ms: number) => { at += ms; }, clone: () => h.state.snapshot().table('gitClones').all()[0]! };
  }
  const args = { worktree_path: '/repo', clone_dir: '/repo/.git', repo_root: '/repo', engine: 'codex', username: 'root', branch: 'work' };

  it('archives a clone idle past the window, hides it, and revives the same row on git_register', async () => {
    const h = setup(), c = clocked(h);
    const first = await principal(h, () => c.git.register(args, h.host));
    await principal(h, () => c.git.release({ worktree_path: '/repo', deregister: true }, h.host));
    c.advance(13 * DAY);
    await c.git.reconcileOwned();
    expect(c.clone().archivedAt).toBeNull();
    c.advance(2 * DAY);
    const hidden = await c.git.list({}, h.host);
    expect(c.clone().archivedAt).not.toBeNull();
    expect(hidden).toMatchObject({ clones: [], total: 0, archived_omitted: 1 });
    expect((await c.git.list({ scope: 'fleet', include_idle: true }, h.host)).clones).toEqual([]);
    const shown = await c.git.list({ include_archived: true }, h.host);
    expect(shown.archived_omitted).toBe(0);
    expect(shown.clones).toMatchObject([{ clone_id: c.clone().id, archived_at: c.clone().archivedAt }]);
    expect((await c.git.adminClones()).length).toBe(0);
    expect(await c.git.availableCount(h.host)).toBe(0);
    // Persisted by the owner command's row write; nothing is deleted.
    const archivedAt = c.clone().archivedAt;
    expect(h.fake.updates.some((u) => u.table === schema.gitClones && u.set.archivedAt === archivedAt)).toBe(true);
    expect(h.fake.deletes.filter((d) => d.table === schema.gitClones || d.table === schema.gitWorktrees)).toEqual([]);
    expect(h.state.snapshot().table('gitWorktrees').get(String(first.worktree_id))?.status).toBe('released');

    // The returning agent omits clone_dir: the archived mapping is still found,
    // so the same clone and registration come back instead of a new clone keyed on the path.
    const { clone_dir: _omit, ...withoutCloneDir } = args;
    void _omit;
    const again = await principal(h, () => c.git.register(withoutCloneDir, h.host));
    expect(again).toMatchObject({ registered: true, clone_unarchived: true, worktree_id: first.worktree_id });
    expect((again.clone as Record<string, unknown>).clone_id).toBe((first.clone as Record<string, unknown>).clone_id);
    expect(h.state.snapshot().table('gitClones').all()).toHaveLength(1);
    expect(c.clone().archivedAt).toBeNull();
    expect(h.fake.updates.some((u) => u.table === schema.gitClones && u.set.archivedAt === null)).toBe(true);
    expect((await c.git.list({}, h.host)).clones).toHaveLength(1);
  });

  it('names the agent behind a registration in the console listing, and only there', async () => {
    const h = setup(), c = clocked(h);
    await principal(h, () => c.git.register(args, h.host));
    const rows = async (kind: 'worktrees' | 'stale') => (await c.git.adminClones())[0]![kind];
    expect(await rows('worktrees')).toMatchObject([{ username: 'root', agent_name: 'Fixture' }]);
    const listed = (await c.git.list({}, h.host)).clones as Array<Record<string, Array<Record<string, unknown>>>>;
    expect(listed[0]!['worktrees']![0]).not.toHaveProperty('agent_name');
    await principal(h, () => c.git.release({ worktree_path: '/repo', deregister: true }, h.host));
    expect(await rows('stale')).toMatchObject([{ status: 'released', username: 'root', agent_name: 'Fixture' }]);
  });

  it('never archives a clone that holds a registration, and counts a recent release as activity', async () => {
    const h = setup(), c = clocked(h);
    await principal(h, () => c.git.register(args, h.host));
    c.advance(30 * DAY);
    await c.git.reconcileOwned();
    expect(c.clone().archivedAt).toBeNull();
    // Registered 30 days ago (last_seen_at), released just now: not dormant.
    await principal(h, () => c.git.release({ worktree_path: '/repo', deregister: true }, h.host));
    c.advance(DAY);
    await c.git.reconcileOwned();
    expect(c.clone().archivedAt).toBeNull();
    c.advance(14 * DAY);
    await c.git.reconcileOwned();
    expect(c.clone().archivedAt).not.toBeNull();
  });

  it('reads without a command when nothing is due', async () => {
    const h = setup(), c = clocked(h);
    await principal(h, () => c.git.register(args, h.host));
    await principal(h, () => c.git.release({ worktree_path: '/repo', deregister: true }, h.host));
    const command = vi.spyOn(h.owner, 'execute');
    await c.git.list({}, h.host);
    expect(command).not.toHaveBeenCalled();
    c.advance(15 * DAY);
    await c.git.list({}, h.host);
    expect(command).toHaveBeenCalledTimes(1);
    await c.git.list({}, h.host);
    expect(command).toHaveBeenCalledTimes(1);
    expect(h.select).not.toHaveBeenCalled();
  });
});

describe('archivableClones', () => {
  const now = '2026-10-28T00:00:00.000Z';
  const clone = (id: string, lastSeenAt: string, archivedAt: string | null = null) =>
    ({ id, hostId: 1, cloneKey: id, cloneDir: '/' + id, repoRoot: '/' + id, remoteUrl: null, remoteKey: null, defaultBranch: null,
      firstSeenAt: lastSeenAt, lastSeenAt, archivedAt, createdAt: lastSeenAt, updatedAt: lastSeenAt });
  const old = '2026-10-01T00:00:00Z';
  it('needs no live registration, no open request and no recent activity', () => {
    const clones = [clone('idle', old), clone('active', old), clone('uncertain', old), clone('waiting', old), clone('recent', old), clone('fresh', '2026-10-20T00:00:00Z'), clone('done', old, '2026-10-10T00:00:00Z'), clone('broken', 'not-a-date')];
    const wt = (cloneId: string, status: string, at = old) => ({ cloneId, status, heartbeatAt: at, releasedAt: status === 'released' ? at : null, updatedAt: at });
    const picked = archivableClones(clones,
      [wt('idle', 'released'), wt('active', 'active'), wt('uncertain', 'uncertain'), wt('recent', 'released', '2026-10-27T00:00:00Z')],
      [{ cloneId: 'waiting', completedAt: null, updatedAt: old }, { cloneId: 'idle', completedAt: old, updatedAt: old }],
      now, 14);
    expect(picked.map((row) => row.id)).toEqual(['idle']);
  });
});

describe('peer declarations of registrations whose owner is not attached', () => {
  const edit = (h: ReturnType<typeof setup>, apply: (draft: ReturnType<typeof h.state.begin>) => void) => {
    const draft = h.state.begin();
    apply(draft);
    const revision = h.state.revision();
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
  };
  // A second, attached agent in its own linked worktree of the same clone.
  const joiner = async (h: ReturnType<typeof setup>) => {
    const id = randomUUID(), address = randomUUID(), token = 'joiner-native';
    await mutateOwnerState(h.owner, { kind: 'test.joiner-native', payload: {}, prepare(ctx) {
      const session = ctx.snapshot.sessions.get(h.sessionId)!;
      ctx.draft.upsert('agentSessions', { ...session, id, cwd: '/repo-b', endedAt: null, bindingGeneration: 1, agentBusAddressId: address, upstreamSessionId: randomUUID(), bridgeTokenHash: sha256Hex(token) });
      const row = ctx.snapshot.addresses.get(session.agentBusAddressId!)!;
      ctx.draft.upsert('agentBusAddresses', { ...row, id: address, address: 'agent:' + address, currentSessionId: id, bindingGeneration: 1 });
      return null;
    } });
    h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root', scope: { topic: 'session', session_id: id, binding_generation: 1, native_instance_id: randomUUID() } });
    const as = <T>(run: () => Promise<T>) => withNativePrincipal({ sessionId: id, bridgeToken: token }, run);
    await as(() => h.git.register({ worktree_path: '/repo-b', clone_dir: '/repo/.git', repo_root: '/repo-b', engine: 'codex', username: 'root', branch: 'task-b' }, h.host));
    return { id, token, as, join: () => as(() => h.git.join({ worktree_path: '/repo-b', target_branch: 'main', paths: ['src/x.ts'] }, h.host)) };
  };
  const declare = async (h: ReturnType<typeof setup>) => {
    const as = <T>(run: () => Promise<T>) => withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, run);
    const registered = await as(() => h.git.register({ worktree_path: '/repo', clone_dir: '/repo/.git', repo_root: '/repo', engine: 'codex', username: 'root', branch: 'work' }, h.host));
    await as(() => h.git.join({ worktree_path: '/repo', target_branch: 'main', paths: ['src'] }, h.host));
    return String(registered.worktree_id);
  };

  it('reports owner_restart declarations of absent owners as stale after an API restart, and counts them again once the owner reattaches', async () => {
    const h = setup();
    const peer = await declare(h);
    // API restart: bootstrap marks every registration uncertain/owner_restart
    // and nobody has reattached yet.
    edit(h, (draft) => draft.upsert('gitWorktrees', { ...draft.table('gitWorktrees').get(peer)!, status: 'uncertain', uncertaintyReason: 'owner_restart' }));
    h.live.detach();
    const b = await joiner(h);
    const joined = await b.join();
    expect(joined.peer_overlap).toEqual([]);
    expect(joined.stale_peer_overlap).toEqual([
      expect.objectContaining({ worktree_id: peer, worktree_path: '/repo', paths: ['src/x.ts'], status: 'uncertain', uncertainty_reason: 'owner_restart' }),
    ]);
    // Still within the grace: the registration itself keeps its exclusion.
    expect(h.state.snapshot().table('gitWorktrees').get(peer)).toMatchObject({ status: 'uncertain', uncertaintyReason: 'owner_restart' });

    await h.service.claims.acquire(b.id, b.token, { client_request_id: randomUUID(), purpose: 'stale peer merge', resources: [{ kind: 'path', host_id: 1, path: '/repo-b' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }] });
    const merge = await b.as(() => h.git.requestMerge({ worktree_path: '/repo-b', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/x.ts'] }, h.host));
    expect(merge).toMatchObject({ verdict: 'allow', overlap: [], peer_overlap: [], reason: 'No lease is held on this branch and no declared paths overlap.' });
    expect(merge.stale_peer_overlap).toEqual([expect.objectContaining({ worktree_id: peer, paths: ['src/x.ts'] })]);
    await b.as(() => h.git.release({ worktree_path: '/repo-b' }, h.host));

    // The same native instance reattaches without restoring the row yet: its
    // declarations count again.
    h.attach();
    const again = await b.join();
    expect(again.peer_overlap).toEqual([expect.objectContaining({ worktree_id: peer, paths: ['src/x.ts'] })]);
    expect(again.stale_peer_overlap).toBeUndefined();
  });

  it('counts a disconnected registration while a same-transcript successor is attached, not while that successor is merely within grace', async () => {
    const h = setup();
    const peer = await declare(h);
    h.live.detach();
    const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
    await h.git.reconcileOwned();
    expect(h.state.snapshot().table('gitWorktrees').get(peer)).toMatchObject({ status: 'uncertain', uncertaintyReason: 'disconnected' });
    const b = await joiner(h);
    const attached = await b.join();
    expect(attached.peer_overlap).toEqual([expect.objectContaining({ worktree_id: peer })]);
    expect(attached.stale_peer_overlap).toBeUndefined();
    next.live.detach();
    const detached = await b.join();
    expect(h.state.snapshot().table('gitWorktrees').get(peer)?.status).toBe('uncertain');
    expect(detached.peer_overlap).toEqual([]);
    expect(detached.stale_peer_overlap).toEqual([expect.objectContaining({ worktree_id: peer, uncertainty_reason: 'disconnected' })]);
  });

  it('reports the requester\'s own other registration as own_overlap, never as a peer', async () => {
    // Feedback 4cbb1c3d: one session held the main checkout and a linked task
    // worktree; the merge reason called its own registration "1 active peer
    // worktree", listed it in peer_overlap and notified it as an owner.
    const h = setup();
    const ownMain = await declare(h);
    const b = await joiner(h);
    await b.join();
    const as = <T>(run: () => Promise<T>) => withNativePrincipal({ sessionId: h.sessionId, bridgeToken: h.token }, run);
    // A same-session linked worktree needs the bound checkout's clone, its own
    // path and task-branch claims; the main-branch claim covers the merge below.
    await mutateOwnerState(h.owner, { kind: 'test.workspace', payload: {}, prepare(ctx) {
      ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, workspace: {
        cwd: '/repo', git_status: 'repository', git_root: '/repo', git_common_dir: '/repo/.git', branch: 'work', head_sha: null, repository_key: null,
      } });
      return null;
    } });
    await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'own task worktree', resources: [{ kind: 'path', host_id: 1, path: '/repo-c' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'task-c' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }] });
    const task = await as(() => h.git.register({ worktree_path: '/repo-c', clone_dir: '/repo/.git', repo_root: '/repo-c', engine: 'codex', username: 'root', branch: 'task-c' }, h.host));
    const joined = await as(() => h.git.join({ worktree_path: '/repo-c', target_branch: 'main', paths: ['src/x.ts'] }, h.host));
    expect(joined.own_overlap).toEqual([
      { owned_by_you: true, worktree_id: ownMain, worktree_path: '/repo', username: 'root', branch: 'work', paths: ['src/x.ts'] },
    ]);
    expect(joined.peer_overlap).toEqual([expect.objectContaining({ worktree_path: '/repo-b', paths: ['src/x.ts'] })]);
    expect(joined.stale_peer_overlap).toBeUndefined();

    const merge = await as(() => h.git.requestMerge({ worktree_path: '/repo-c', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/x.ts'] }, h.host));
    expect(merge).toMatchObject({ verdict: 'allow', decided_by: 'policy', overlap: ['src/x.ts'] });
    expect(merge.peer_overlap).toEqual([expect.objectContaining({ worktree_path: '/repo-b', paths: ['src/x.ts'] })]);
    expect(merge.own_overlap).toEqual([expect.objectContaining({ owned_by_you: true, worktree_id: ownMain, paths: ['src/x.ts'] })]);
    expect(String(merge.reason)).toContain('declared by 1 active peer worktree: /repo-b');
    expect(String(merge.reason)).toContain('declared by another worktree of your own session: /repo (root on work): src/x.ts.');
    await as(() => h.git.release({ worktree_path: '/repo-c' }, h.host));

    // Without the foreign peer, nothing in the answer suggests anybody else.
    await b.as(() => h.git.release({ worktree_path: '/repo-b', deregister: true }, h.host));
    const alone = await as(() => h.git.requestMerge({ worktree_path: '/repo-c', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/x.ts'] }, h.host));
    expect(alone).toMatchObject({ verdict: 'allow', decided_by: 'policy', overlap: [], peer_overlap: [] });
    expect(alone.own_overlap).toEqual([expect.objectContaining({ worktree_id: ownMain, owned_by_you: true })]);
    expect(String(alone.reason)).not.toContain('peer worktree');
    expect(String(alone.reason)).toContain('Your own declarations never hold the branch against you');
    expect(String(task.worktree_id)).not.toBe(ownMain);
  });

  it('names the blocking claim owner by launch name and address in a merge conflict (3cb2e3cc)', async () => {
    const h = setup();
    const b = await joiner(h);
    const held = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'deploy main', resources: [{ kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }] });
    await h.service.claims.acquire(b.id, b.token, { client_request_id: randomUUID(), purpose: 'merge task-b', resources: [{ kind: 'path', host_id: 1, path: '/repo-b' }] });
    const address = h.state.snapshot().addresses.get(h.state.snapshot().sessions.get(h.sessionId)!.agentBusAddressId!)!.address;
    const refusal = await b.as(() => h.git.requestMerge({ worktree_path: '/repo-b', target_branch: 'main', client_request_id: randomUUID(), changed_paths: ['src/x.ts'] }, h.host)).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'resource_claim_conflict', extra: { blockers: [expect.objectContaining({
      id: held.id, session_id: h.sessionId, owner_name: 'Fixture', owner_address: address, purpose: 'deploy main',
    })] } });
    expect((refusal as Error).message).toContain(`${held.id} owner=Fixture (${address}) session=${h.sessionId}`);
  });

  it('keeps an attached active peer counting', async () => {
    const h = setup();
    const peer = await declare(h);
    const b = await joiner(h);
    const joined = await b.join();
    expect(joined.peer_overlap).toEqual([expect.objectContaining({ worktree_id: peer, paths: ['src/x.ts'] })]);
    expect(joined.stale_peer_overlap).toBeUndefined();
  });
});
