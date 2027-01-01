import { registerCoordinationRoutes } from '../../../src/routes/agent-messaging/coordination.js';
import { GitDirectorService } from '../../../src/services/git-director.js';
import { SettingsService } from '../../../src/services/settings.js';
import { guardGitMutation } from '../../../src/services/agent-coordination/git-guard.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  agentScopes,
  agentScopeMembers,
  agentScopeEvents,
  agentResourceClaims,
  agentSessions,
  agentBusMessages,
  adminEvents,
  agentNamePool,
  hosts,
  versions,
} from '../../../src/db/schema.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { AgentRoomChat } from '../../../src/services/agent-room-chat/index.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { decrypt } from '../../../src/security/secret-box.js';
import { repositoryIdentity } from '../../../src/services/agent-coordination/model.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { stageScopeDispatch, stageScopeEvent } from '../../../src/control-plane/state/coordination.js';
import { realignOwnedControl } from '../../../src/control-plane/streams/native-control.js';
import { withNativePrincipal } from '../../../src/control-plane/state/native-principal.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { connectNative } from '../../helpers/native-session.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { registerAgentPortalAdminHostRoutes } from '../../../src/routes/agent-portal/admin-host.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { UnauthorizedError, ConflictError } from '../../../src/http/errors.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { observeOwnerCommands } from '../../../src/control-plane/state/runtime.js';
import { planAutoLedgerObserver } from '../../../src/services/plans/auto-ledger.js';
import { PlansService } from '../../../src/services/plans.js';
import { PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
const handle = await getTestDb();
describe.skipIf(!handle)('scope coordination with real MySQL transactions', { timeout: 120000 }, () => {
  const env = loadTestEnv(),
    keyring = testKeyring();
  let owner: SqlOwner, bus: AgentMessagingService, service: AgentCoordination;
  let host: typeof hosts.$inferSelect;
  const sessions: string[] = [];
  const suffix = randomUUID();
  beforeAll(async () => {
    // This suite is runnable on its own; self/remote-Git requires the seeded name leases.
    await runMigrations(handle!.pool);
    const db = handle!.db,
      now = new Date().toISOString();
    await db.insert(hosts).values({
      fqdn: `scope-${suffix}.example`,
      apiKey: randomBytes(32).toString('hex'),
      status: 'active',
      secure: 1,
      engines: 'codex,claude,grok,kimi',
      createdAt: now,
      updatedAt: now,
    });
    host = (
      await db
        .select()
        .from(hosts)
        .where(eq(hosts.fqdn, `scope-${suffix}.example`))
    )[0]!;
    await db
      .insert(versions)
      .values(['agent_messaging_enabled', 'agent_portal_enabled', 'git_director_enabled'].map((name) => ({ name, version: '1', updatedAt: now })))
      .onDuplicateKeyUpdate({ set: { version: '1' } });
    owner = await sqlOwner(db);
    bus = new AgentMessagingService(owner.db, env, keyring);
    service = new AgentCoordination(owner.db, env, keyring, bus);
    await service.setEnabled(true);
  });
  async function register(engine: 'codex' | 'claude' | 'grok' | 'kimi', root = `/tmp/scopes-${suffix}`) {
    const id = randomUUID(),
      token = randomBytes(32).toString('base64url');
    sessions.push(id);
    const registration = {
      sessionId: id,
      bridgeToken: token,
      engine,
      username: id,
      cwd: root,
      upstreamSessionId: randomUUID(),
      invocationKind: 'interactive',
      workspace: {
        cwd: root,
        git_status: 'repository',
        git_root: root,
        git_common_dir: `${root}/.git`,
        origin_url: `ssh://git@example.org/scopes-${suffix}.git`,
      },
      adapterCapabilities: { scope_protocol_version: 1, execution_contract_version: 2 },
    } as const;
    await bus.registerSession(host, registration);
    return { id, token, registration, native: await connectNative(owner, id) };
  }
  const activeMembers = (id: string) => handle!.db.select().from(agentScopeMembers)
    .where(and(eq(agentScopeMembers.sessionId, id), eq(agentScopeMembers.state, 'active')));
  /** As the agent: its MCP broker proves the session on every Git call. */
  const asAgent = <T>(agent: { id: string; token: string }, run: () => Promise<T>) =>
    withNativePrincipal({ sessionId: agent.id, bridgeToken: agent.token }, run);
  type EventDraft = [kind: string, actor: string, body: Record<string, unknown>];
  /** Writes room events; with `dispatch` they are offered to the members in the same command. */
  const roomEvents = async (scopeId: string, drafts: EventDraft[], dispatch = true) => {
    const staged: Array<ReturnType<typeof stageScopeEvent>> = [];
    await mutateOwnerState(owner.runtime, { kind: 'test.room-events', payload: {}, prepare(ctx) {
      for (const [kind, actor, body] of drafts) staged.push(stageScopeEvent(ctx, keyring, scopeId, kind, actor, body));
      if (dispatch) stageScopeDispatch(ctx, owner.runtime, keyring, staged);
      return null;
    } });
    return staged;
  };
  /** Changes a stored session outside the services. */
  const patchSession = async (id: string, patch: Partial<typeof agentSessions.$inferInsert>) => {
    await handle!.db.update(agentSessions).set(patch).where(eq(agentSessions.id, id));
    await owner.sync();
  };
  const patchHost = async (patch: Partial<typeof hosts.$inferInsert>) => {
    await handle!.db.update(hosts).set(patch).where(eq(hosts.id, host.id));
    await owner.sync();
  };
  afterAll(async () => {
    const db = handle!.db;
    if (!host) {
      await handle!.pool.end();
      return;
    }
    const scopes = await db
      .select()
      .from(agentScopes)
      .where(inArray(agentScopes.scopeKey, [`host:${host.id}`]));
    const memberships = await db
      .select()
      .from(agentScopeMembers)
      .where(inArray(agentScopeMembers.sessionId, sessions));
    const scopeIds = [...new Set([...scopes.map((s) => s.id), ...memberships.map((m) => m.scopeId)])];
    if (scopeIds.length) {
      await db.delete(agentScopeEvents).where(inArray(agentScopeEvents.scopeId, scopeIds));
      await db.delete(agentScopeMembers).where(inArray(agentScopeMembers.scopeId, scopeIds));
      await db.delete(agentScopes).where(inArray(agentScopes.id, scopeIds));
    }
    await db.delete(agentResourceClaims).where(inArray(agentResourceClaims.sessionId, sessions));
    await db
      .update(agentSessions)
      .set({ endedAt: new Date().toISOString() })
      .where(inArray(agentSessions.id, sessions));
    await service.setEnabled(false);
    owner.close();
    // Historical addresses are intentionally retained by the service. A test
    // must remove its own fleet records rather than polluting later discovery.
    await db.execute(sql`UPDATE agent_name_pool SET current_session_id = NULL WHERE current_session_id IN (SELECT id FROM agent_sessions WHERE host_id = ${host.id})`);
    await db.execute(sql`DELETE FROM agent_name_leases WHERE address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id = ${host.id})`);
    await db.execute(sql`DELETE FROM agent_bus_messages WHERE sender_address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id = ${host.id}) OR target_address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id = ${host.id})`);
    await db.execute(sql`DELETE FROM agent_bus_conversations WHERE address_a_id IN (SELECT id FROM agent_bus_addresses WHERE host_id = ${host.id}) OR address_b_id IN (SELECT id FROM agent_bus_addresses WHERE host_id = ${host.id})`);
    await db.execute(sql`DELETE FROM agent_events WHERE session_id IN (SELECT id FROM agent_sessions WHERE host_id = ${host.id})`);
    await db.execute(sql`DELETE FROM agent_messages WHERE session_id IN (SELECT id FROM agent_sessions WHERE host_id = ${host.id})`);
    await db.execute(sql`DELETE FROM agent_prompts WHERE session_id IN (SELECT id FROM agent_sessions WHERE host_id = ${host.id})`);
    await db.delete(schema.agentNativeControls).where(inArray(schema.agentNativeControls.sessionId, sessions));
    await db.execute(sql`DELETE FROM git_merge_requests WHERE clone_id IN (SELECT id FROM git_clones WHERE host_id = ${host.id})`);
    await db.delete(schema.gitWorktrees).where(eq(schema.gitWorktrees.hostId, host.id));
    await db.delete(schema.gitClones).where(eq(schema.gitClones.hostId, host.id));
    await db.delete(agentSessions).where(eq(agentSessions.hostId, host.id));
    await db.execute(sql`DELETE FROM agent_bus_addresses WHERE host_id = ${host.id}`);
    await db.delete(hosts).where(eq(hosts.id, host.id));
    await handle!.pool.end();
  });
  it('binds remote Git to the originating claim and fences traversal, wrong branches and foreign requests', async () => {
    const a = await register('codex');
    const fqdn = `remote-${randomUUID()}.test`;
    const now = new Date().toISOString();
    await handle!.db.insert(hosts).values({ fqdn, apiKey: randomBytes(32).toString('hex'), status: 'active', secure: 1, engines: 'codex', createdAt: now, updatedAt: now });
    const target = (await handle!.db.select().from(hosts).where(eq(hosts.fqdn, fqdn)))[0]!;
    await owner.sync();
    const path = `/srv/remote-${suffix}`, common = path + '/.git';
    const claim = await service.claims.acquire(a.id, a.token, { client_request_id: randomUUID(), purpose: 'remote Git proof', resources: [
      { kind: 'path', host_id: target.id, path }, { kind: 'git', host_id: target.id, common_dir: common, branch: 'main' },
    ] });
    const app = await buildRouteApp();
    registerCoordinationRoutes(app, { db: owner.db, env, keyring }, bus);
    const settings = new SettingsService(owner.db);
    await settings.setFlag('git_director_enabled', true);
    const call = (operation: string, args: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) => app.inject({ method: 'POST',
      url: `/host/agent-sessions/${a.id}/agent-messaging/git/remote`, headers: { 'x-agent-bridge-token': a.token },
      payload: { target_host_id: target.id, claim_id: claim.id, common_dir: common, branch: 'main', operation,
        args: { worktree_path: path, ...args }, ...overrides } });
    try {
      for (const invalid of [path + '/../foreign', path + '//../foreign', path + '/bad\0path']) {
        const response = await call('register', { worktree_path: invalid });
        expect(response.statusCode, response.body).toBe(422);
      }
      expect((await call('register', {}, { claim_id: randomUUID() })).statusCode).toBe(409);
      const registered = await call('register', { branch: 'main', head_sha: 'a'.repeat(40), repo_root: path });
      expect(registered.statusCode, registered.body).toBe(200);
      expect(registered.json()).toMatchObject({ agent_address_bound: true });
      expect((await call('join', { target_branch: 'main', paths: ['fix.ts'], task: 'remote proof' })).statusCode).toBe(200);
      for (const enabled of [true, false]) {
        await service.setEnabled(enabled);
        expect((await call('merge_request', { target_branch: 'release', client_request_id: randomUUID(), changed_paths: ['fix.ts'] })).statusCode).toBe(403);
      }
      await service.setEnabled(true);
      const granted = await call('merge_request', { target_branch: 'main', client_request_id: randomUUID(), base_sha: 'a'.repeat(40), head_sha: 'a'.repeat(40), changed_paths: ['fix.ts'] });
      expect(granted.statusCode, granted.body).toBe(200);
      expect(granted.json()).toMatchObject({ verdict: 'allow' });
      const coexist = await service.claims.acquire(a.id, a.token, { client_request_id: randomUUID(), purpose: 'same-session lease coexistence',
        resources: [{ kind: 'path', host_id: target.id, path }, { kind: 'git', host_id: target.id, common_dir: common, branch: 'main' }] });
      expect(coexist).toMatchObject({ state: 'active', blockers: [] });
      await service.claims.release(a.id, a.token, { claim_id: coexist.id, outcome: 'completed', reason: 'coexistence verified' });
      // Reusing an address never makes a different binding's live lease ours.
      await handle!.db.update(schema.gitWorktrees).set({ agentBindingGeneration: 2 })
        .where(eq(schema.gitWorktrees.worktreePath, path));
      await owner.sync();
      const staleLease = await service.claims.acquire(a.id, a.token, { client_request_id: randomUUID(), purpose: 'foreign binding fence',
        resources: [{ kind: 'git', host_id: target.id, common_dir: common, branch: 'main' }] });
      expect(staleLease).toMatchObject({ state: 'waiting', blockers: [{ state: 'legacy_merge_lease' }] });
      await service.claims.release(a.id, a.token, { claim_id: staleLease.id, outcome: 'canceled', reason: 'binding fence verified' });
      await handle!.db.update(schema.gitWorktrees).set({ agentBindingGeneration: 1 })
        .where(eq(schema.gitWorktrees.worktreePath, path));
      await owner.sync();
      expect((await call('release', { request_id: randomUUID() })).statusCode).toBe(403);
      expect((await call('release', { request_id: granted.json().request_id, outcome: 'aborted', deregister: true })).statusCode).toBe(200);
      await service.claims.release(a.id, a.token, { claim_id: claim.id, outcome: 'completed', reason: 'test finished' });
      expect((await call('register')).statusCode).toBe(409);
    } finally {
      await app.close();
      await bus.finishSession(a.id, a.token, 'completed');
      await service.setEnabled(true);
      await handle!.db.execute(sql`DELETE FROM git_merge_requests WHERE clone_id IN (SELECT id FROM git_clones WHERE host_id=${target.id})`);
      await handle!.db.execute(sql`DELETE FROM git_worktrees WHERE host_id=${target.id}`);
      await handle!.db.execute(sql`DELETE FROM git_clones WHERE host_id=${target.id}`);
      await handle!.db.delete(hosts).where(eq(hosts.id, target.id));
      await owner.sync();
    }
  });
  it('joins all three engines once, separates host/project, and reads a durable idempotent chat', async () => {
    const agents = await Promise.all([register('codex'), register('claude'), register('grok')]);
    const a = agents[0]!;
    const snapshot = await service.context(a.id, a.token);
    expect(snapshot.rooms).toHaveLength(2);
    for (const room of snapshot.rooms) expect(room.member_count).toBe(3);
    const again = await service.context(a.id, a.token);
    expect(again.rooms.map((r) => r.cursor)).toEqual(snapshot.rooms.map((r) => r.cursor));
    const room = snapshot.rooms.find((r) => r.kind === 'project')!;
    const body = {
      scope_id: room.id,
      content: 'coordinate the shared checkout',
      client_request_id: randomUUID(),
    };
    // agent_room_send is an alias of the shared room-chat send: same event, same idempotency.
    const first = await service.send(a.id, a.token, body);
    expect(await service.send(a.id, a.token, body)).toEqual(first);
    await expect(service.send(a.id, a.token, { ...body, content: 'changed' })).rejects.toThrow('Retry payload differs');
    const history = await service.read(agents[1]!.id, agents[1]!.token, { scope_id: room.id });
    expect(history.events.filter((e) => e.kind === 'chat')).toHaveLength(0);
    const chat = new AgentRoomChat(owner.db, env, keyring, bus);
    const shared = await chat.read({ sessionId: agents[1]!.id, token: agents[1]!.token }, { room_id: room.id });
    expect(shared.events.filter((e) => e.kind === 'chat' && e.content === body.content)).toHaveLength(1);
    const stored = await handle!.db.select().from(agentScopeEvents).where(eq(agentScopeEvents.scopeId, room.id));
    expect(stored.filter((e) => e.kind === 'chat')).toHaveLength(0);
    // Shared-room chat is not pushed as a SCOPE/1 notice.
    const mail = await handle!.db
      .select()
      .from(agentBusMessages)
      .where(eq(agentBusMessages.targetSessionId, agents[1]!.id));
    expect(mail.some((m) => decrypt(m.contentEnc, keyring).includes(body.content))).toBe(false);
  });
  it('pushes a changed member context once without changing room membership', async () => {
    const a = await register('codex');
    const before = await service.context(a.id, a.token);
    await patchSession(a.id, { launchName: 'Renamed' });
    const after = await service.context(a.id, a.token);
    expect(after.rooms.map((r) => r.id)).toEqual(before.rooms.map((r) => r.id));
    for (const room of after.rooms) {
      expect(room.cursor).toBe(before.rooms.find((r) => r.id === room.id)!.cursor + 1);
      const history = await service.read(a.id, a.token, { scope_id: room.id });
      expect(history.events.at(-1)).toMatchObject({
        kind: 'presence',
        body: { action: 'updated', name: 'Renamed' },
      });
    }
    expect((await service.context(a.id, a.token)).rooms.map((r) => r.cursor)).toEqual(
      after.rooms.map((r) => r.cursor),
    );
  });
  it('keeps own and peer presence durable without model mail, including presence mixed with claims and chat', async () => {
    const peers = await Promise.all([register('codex'), register('claude'), register('grok')]);
    const a = peers[0]!, b = peers[1]!;
    const snapshot = await service.context(a.id, a.token);
    const room = snapshot.rooms.find((r) => r.kind === 'project')!;
    const mail = () => handle!.db.select().from(agentBusMessages)
      .where(inArray(agentBusMessages.targetSessionId, peers.map((p) => p.id)));
    const payload = (message: typeof agentBusMessages.$inferSelect) => {
      const content = decrypt(message.contentEnc, keyring);
      return JSON.parse(content.slice(content.indexOf('\n{') + 1)) as { events: Array<{ id: string; kind: string }>; members: unknown[] };
    };
    const presence = await roomEvents(room.id, [
      ['presence', a.id, { action: 'joined' }],
      ['presence', b.id, { action: 'updated', task_title: 'Peer task' }],
    ]);
    expect(await mail()).toHaveLength(0);
    await handle!.db.update(agentScopeEvents)
      .set({ createdAt: new Date(Date.now() - 3000).toISOString(), dispatched: 0 })
      .where(inArray(agentScopeEvents.id, presence.map((e) => e.id)));
    await owner.sync();
    const publish = vi.spyOn(wsPublisher, 'publish');
    try {
      await service.tick();
      expect(publish).toHaveBeenCalledWith('agent_coordination.changed', {});
    } finally { publish.mockRestore(); }
    expect(await mail()).toHaveLength(0);
    const durable = await service.read(a.id, a.token, { scope_id: room.id });
    expect(durable.events.filter((e) => presence.some((p) => p.id === e.id)).map((e) => e.kind))
      .toEqual(['presence', 'presence']);
    expect(durable.cursor).toBeGreaterThanOrEqual(presence[1]!.sequence);
    const stored = await handle!.db.select().from(agentScopeEvents)
      .where(inArray(agentScopeEvents.id, presence.map((e) => e.id)));
    expect(stored.every((e) => e.dispatched === 1)).toBe(true);

    const [, claim] = await roomEvents(room.id, [
      ['presence', a.id, { action: 'updated' }],
      ['claim', a.id, { action: 'active', claim_id: randomUUID() }],
    ]);
    const claimMail = await mail();
    expect(claimMail).toHaveLength(0);
    expect((await service.read(a.id, a.token, { scope_id: room.id })).events)
      .toContainEqual(expect.objectContaining({ id: claim!.id, kind: 'claim' }));

    const [, chat] = await roomEvents(room.id, [
      ['presence', b.id, { action: 'updated' }],
      ['chat', a.id, { content: 'Substantive room coordination', name: 'Sender' }],
    ]);
    const chatMail = (await mail()).filter((m) => !claimMail.some((before) => before.id === m.id));
    expect(chatMail).toHaveLength(2);
    expect(chatMail.every((m) => m.targetSessionId !== a.id)).toBe(true);
    for (const message of chatMail)
      expect(payload(message).events).toEqual([expect.objectContaining({ id: chat!.id, kind: 'chat' })]);

    // The room's chat holds what somebody said, never the bookkeeping beside it.
    const shared = await new AgentRoomChat(owner.db, env, keyring, bus)
      .read({ sessionId: a.id, token: a.token }, { room_id: room.id });
    expect(shared.events).toContainEqual(expect.objectContaining({ id: chat!.id, name: 'Sender', content: 'Substantive room coordination' }));
    expect(shared.events.filter((e) => e.kind === 'presence' || e.kind === 'claim')).toEqual([]);
  });
  it('atomically grants one overlapping writer, retains uncertain claims, and rejects stale generations', async () => {
    const [a, b] = await Promise.all([register('codex'), register('claude')]);
    const resources = [{ kind: 'path' as const, host_id: host.id, path: `/tmp/claims-${suffix}` }];
    const [x, y] = await Promise.all([
      service.claims.acquire(a!.id, a!.token, {
        resources,
        purpose: 'writer A',
        client_request_id: randomUUID(),
      }),
      service.claims.acquire(b!.id, b!.token, {
        resources,
        purpose: 'writer B',
        client_request_id: randomUUID(),
      }),
    ]);
    expect([x.state, y.state].sort()).toEqual(['active', 'waiting']);
    const holder = x.state === 'active' ? a! : b!,
      waiter = x.state === 'active' ? b! : a!;
    const held = x.state === 'active' ? x : y,
      waiting = x.state === 'active' ? y : x;
    {
      const renewed = await service.claims.status(holder.id, holder.token, { claim_id: held.id, renew: true });
      expect(renewed).toMatchObject({ state: 'active', session_id: holder.id, generation: held.generation });
      // The connection holds the claim, so there is no deadline to push forward.
      expect(renewed).toMatchObject({ ownership_mode: 'connection', expires_at: null });
      await expect(service.claims.status(waiter.id, waiter.token, { claim_id: held.id, renew: true }))
        .rejects.toThrow('Original native connection');
    }
    const ownerMail = await handle!.db.select().from(agentBusMessages)
      .where(eq(agentBusMessages.targetSessionId, holder.id));
    const conflictNotices = ownerMail.filter((m) => decrypt(m.contentEnc, keyring).startsWith('CLAIM/1\n'));
    expect(conflictNotices).toHaveLength(1);
    expect(await service.claims.status(waiter.id, waiter.token, { claim_id: waiting.id, renew: true })).toMatchObject({ state: 'waiting' });
    expect(waiting.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ id: held.id, purpose: expect.any(String), owner_address: expect.stringMatching(/^agent:/), resources })]));
    expect(decrypt(conflictNotices[0]!.contentEnc, keyring)).toContain(waiting.id);
    await handle!.db
      .update(agentResourceClaims)
      .set({ createdAt: new Date(Date.now() - 121000).toISOString() })
      .where(eq(agentResourceClaims.id, waiting.id));
    await owner.sync();
    expect(
      (await service.claims.status(waiter.id, waiter.token, { claim_id: waiting.id })).isolation_available,
    ).toBe(true);
    await service.claims.status(holder.id, holder.token, { claim_id: waiting.id, response: 'wait' });
    expect(
      (await service.claims.status(waiter.id, waiter.token, { claim_id: waiting.id })).isolation_available,
    ).toBe(false);
    holder.native.detach();
    await service.tick();
    const uncertain = await service.claims.status(holder.id, holder.token, { claim_id: held.id });
    expect(uncertain.state).toBe('uncertain');
    await expect(
      service.claims.status(holder.id, holder.token, { claim_id: held.id, renew: true }),
    ).rejects.toThrow('Original native connection');
    expect((await service.claims.status(waiter.id, waiter.token, { claim_id: waiting.id })).state).toBe(
      'waiting',
    );
    // The same process is back: its proof lets it report the outcome.
    await connectNative(owner, holder.id, holder.native.instance);
    await service.claims.release(holder.id, holder.token, {
      claim_id: held.id,
      outcome: 'completed',
      reason: 'process confirmed ended',
    });
    expect((await service.claims.status(waiter.id, waiter.token, { claim_id: waiting.id })).state).toBe(
      'active',
    );
    await handle!.db
      .update(agentResourceClaims)
      .set({ generation: 999 })
      .where(eq(agentResourceClaims.id, waiting.id));
    await owner.sync();
    await expect(service.claims.status(waiter.id, waiter.token, { claim_id: waiting.id }))
      .rejects.toThrow('older binding');
    await expect(service.claims.status(waiter.id, waiter.token, { claim_id: waiting.id, renew: true }))
      .rejects.toThrow('Original native connection');
  });
  it('forbids unrelated room reads and removes ended sessions without waking replacements', async () => {
    const a = await register('grok');
    const snapshot = await service.context(a.id, a.token);
    const room = snapshot.rooms.find((r) => r.kind === 'project')!;
    await service.update(a.id, a.token, {
      workspace: { cwd: `/tmp/other-${suffix}`, git_status: 'none', git_root: null, git_common_dir: null },
    });
    await expect(service.read(a.id, a.token, { scope_id: room.id })).rejects.toThrow('not a member');
    await bus.finishSession(a.id, a.token, 'completed');
    await service.tick();
    const active = await handle!.db
      .select()
      .from(agentScopeMembers)
      .where(and(eq(agentScopeMembers.sessionId, a.id), eq(agentScopeMembers.state, 'active')));
    expect(active).toHaveLength(0);
  });
  it('paginates more than 64 peers and dispatches persisted events after a service restart', async () => {
    const peers = [];
    for (let i = 0; i < 65; i++)
      peers.push(await register(i % 3 === 0 ? 'codex' : i % 3 === 1 ? 'claude' : 'grok'));
    const a = peers[0]!;
    const snapshot = await service.context(a.id, a.token);
    const room = snapshot.rooms.find((r) => r.kind === 'project')!;
    expect(room.member_count).toBeGreaterThanOrEqual(65);
    const ids = new Set<string>();
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await service.read(a.id, a.token, { scope_id: room.id, member_offset: offset });
      page.members.forEach((m) => ids.add(m.session_id));
      offset = page.next_member_offset;
    }
    expect(ids.size).toBe(room.member_count);
    const [event] = await roomEvents(room.id, [['chat', 'operator:1', { content: 'restart_test' }]], false);
    await handle!.db
      .update(agentScopeEvents)
      .set({ createdAt: new Date(Date.now() - 3000).toISOString() })
      .where(eq(agentScopeEvents.id, event!.id));
    await owner.sync();
    const restarted = new AgentCoordination(owner.db, env, keyring, new AgentMessagingService(owner.db, env, keyring));
    await restarted.tick();
    const [stored] = await handle!.db
      .select()
      .from(agentScopeEvents)
      .where(eq(agentScopeEvents.id, event!.id));
    expect(stored!.dispatched).toBe(1);
    const messages = await handle!.db
      .select()
      .from(agentBusMessages)
      .where(
        inArray(
          agentBusMessages.targetSessionId,
          peers.map((p) => p.id),
        ),
      );
    expect(
      new Set(
        messages
          .filter((m) => decrypt(m.contentEnc, keyring).includes('restart_test'))
          .map((m) => m.targetSessionId),
      ).size,
    ).toBe(65);
  });
  it('requires path and target branch claims at the Git Director mutation gate', async () => {
    const root = `/tmp/guard-${suffix}`, cloneDir = `${root}/.git`;
    const a = await register('codex', root);
    const director = new GitDirectorService({ db: owner.db, settings: new SettingsService(owner.db) });
    const registered = await asAgent(a, () => director.register(
      { worktree_path: root, clone_dir: cloneDir, repo_root: root, engine: 'codex', branch: 'main' }, host));
    const [worktree] = await handle!.db.select().from(schema.gitWorktrees)
      .where(eq(schema.gitWorktrees.id, String(registered.worktree_id)));
    const [clone] = await handle!.db.select().from(schema.gitClones).where(eq(schema.gitClones.id, worktree!.cloneId));
    const check = () => guardGitMutation(owner.db, clone!, worktree!, 'main', ['src/a.ts'], owner.runtime.state.snapshot());
    await expect(check()).rejects.toThrow('Acquire live path');
    const claim = await service.claims.acquire(a.id, a.token, {
      purpose: 'guarded merge',
      client_request_id: randomUUID(),
      resources: [
        { kind: 'path', host_id: host.id, path: `${root}/src` },
        { kind: 'git', host_id: host.id, common_dir: cloneDir, branch: 'main' },
      ],
    });
    expect(claim.state).toBe('active');
    await expect(check()).resolves.toBeUndefined();
    // The process that held the claim is gone, so its outcome is unknown.
    a.native.detach();
    await service.tick();
    await expect(check()).rejects.toThrow('reserved or uncertain');
  });
  it('binds the Git Director to an explicitly moved worktree and guards the real merge request', async () => {
    const source = `/tmp/move-source-${suffix}`,
      target = `/tmp/move-target-${suffix}`;
    const a = await register('codex', source);
    await service.update(a.id, a.token, {
      workspace: {
        cwd: target,
        git_status: 'repository',
        git_root: target,
        git_common_dir: source + '/.git',
        origin_url: `ssh://git@example.org/scopes-${suffix}.git`,
      },
    });
    const director = new GitDirectorService({ db: owner.db, settings: new SettingsService(owner.db) });
    await asAgent(a, () => director.register(
      {
        worktree_path: target,
        clone_dir: source + '/.git',
        repo_root: source,
        username: a.id,
        engine: 'codex',
        branch: 'feature',
      },
      host,
    ));
    const args = {
      worktree_path: target,
      target_branch: 'main',
      client_request_id: randomUUID(),
      base_sha: 'a'.repeat(40),
      head_sha: 'b'.repeat(40),
      changed_paths: Array.from({ length: 673 }, (_, n) => `src/part-${n}.ts`),
    };
    await expect(asAgent(a, () => director.requestMerge(args, host))).rejects.toThrow('Acquire live path');
    // The refusal names what is missing and which clone_dir the claim must use.
    const refusal = asAgent(a, () => director.requestMerge(args, host));
    await expect(refusal).rejects.toMatchObject({
      code: 'resource_claim_required',
      extra: { registered_clone_dir: source + '/.git' },
    });
    await expect(refusal).rejects.toThrow(`git common_dir=${source}/.git branch=main`);
    const claim = await service.claims.acquire(a.id, a.token, {
      purpose: 'merge moved worktree',
      client_request_id: randomUUID(),
      resources: [
        { kind: 'path', host_id: host.id, path: target },
        { kind: 'git', host_id: host.id, common_dir: source + '/.git', branch: 'main' },
      ],
    });
    expect(claim.state).toBe('active');
    const result = await asAgent(a, () => director.requestMerge(args, host));
    expect(result.verdict).toBe('allow');
    expect(result).toMatchObject({ changed_path_scope: 'worktree', reported_changed_path_count: 673 });
    await asAgent(a, () => director.release({ worktree_path: target }, host));
    await service.claims.release(a.id, a.token, {
      claim_id: claim.id,
      outcome: 'completed',
      reason: 'test completed',
    });
  });
  it('records a plan ledger entry inside the real claim and Git Director commands and verifies it in the commands that end them', async () => {
    // The production owner starts this observer in bootstrap (trackPlans); this suite's SQL owner does not.
    const stop = observeOwnerCommands(owner.runtime, planAutoLedgerObserver);
    const settings = new SettingsService(owner.db);
    await settings.setFlag(PLANS_ENABLED_FLAG, true);
    const planIds: string[] = [];
    const principals: string[] = [];
    try {
      const root = `/tmp/plan-ledger-${suffix}`;
      const a = await register('codex', root);
      const session = owner.runtime.state.snapshot().sessions.get(a.id)!;
      const addressId = session.agentBusAddressId!;
      const plans = new PlansService({ db: owner.db, keyring });
      principals.push(`agent:${addressId}`);
      const caller = { principal: `agent:${addressId}`, addressId, sessionId: a.id, bindingGeneration: session.bindingGeneration, hostId: host.id, engine: 'codex', revalidate() {} };
      const plan = (await plans.create({
        request_id: `req-${randomUUID()}`, title: 'Ledger proof', slug: `ledger-${suffix.slice(0, 8)}`,
        requester: { kind: 'admin', id: '1', display: 'Operator' }, order: 'Prove the ledger.', rules: {}, start_state: {}, target: { statement: 'done' },
        steps: [{ key: 'P1', title: 'One', goal: 'first' }],
      }, { host: { id: host.id }, caller })) as { plan_id: string };
      planIds.push(plan.plan_id);
      const ledger = () => owner.runtime.state.snapshot().table('planLedgerEntries').by('planId', plan.plan_id);
      const claim = await service.claims.acquire(a.id, a.token, {
        purpose: 'plan ledger proof',
        client_request_id: randomUUID(),
        resources: [{ kind: 'path', host_id: host.id, path: root }, { kind: 'git', host_id: host.id, common_dir: root + '/.git', branch: 'main' }],
      });
      expect(claim.state).toBe('active');
      const director = new GitDirectorService({ db: owner.db, settings });
      await asAgent(a, () => director.register({ worktree_path: root, clone_dir: root + '/.git', repo_root: root, username: a.id, engine: 'codex', branch: 'feature' }, host));
      expect(ledger().map((entry) => [entry.kind, entry.origin, entry.state, (entry.serverRef as { table: string }).table]).sort()).toEqual([
        ['claim', 'auto', 'active', 'agent_resource_claims'],
        ['worktree', 'auto', 'active', 'git_worktrees'],
      ]);
      expect(ledger().find((entry) => entry.kind === 'claim')!.serverRef).toEqual({ table: 'agent_resource_claims', id: claim.id });
      await asAgent(a, () => director.release({ worktree_path: root, deregister: true }, host));
      expect(ledger().find((entry) => entry.kind === 'worktree')).toMatchObject({ state: 'verified', verification: { method: 'server' } });
      await service.claims.release(a.id, a.token, { claim_id: claim.id, outcome: 'completed', reason: 'test completed' });
      expect(ledger().find((entry) => entry.kind === 'claim')).toMatchObject({ state: 'verified', verification: { method: 'server' } });
    } finally {
      stop();
      await settings.setFlag(PLANS_ENABLED_FLAG, false);
      if (planIds.length)
        for (const table of ['plans', 'plan_steps', 'plan_handoffs', 'plan_complaints', 'plan_decisions', 'plan_ledger_entries', 'plan_checks', 'plan_journal', 'plan_revisions'])
          await handle!.pool.query(`DELETE FROM ${table} WHERE ${table === 'plans' ? 'id' : 'plan_id'} IN (?)`, [planIds]);
      if (principals.length) await handle!.pool.query('DELETE FROM control_plane_command_receipts WHERE principal IN (?)', [principals]);
      await owner.sync();
    }
  });
  it('hints when clone_dir was registered as the checkout root instead of the git common dir', async () => {
    const root = `/tmp/hint-root-${suffix}`;
    const a = await register('codex', root);
    const director = new GitDirectorService({ db: owner.db, settings: new SettingsService(owner.db) });
    const base = { worktree_path: root, repo_root: root, username: a.id, engine: 'codex', branch: 'main' };
    const wrong = await asAgent(a, () => director.register({ ...base, clone_dir: root }, host));
    expect(wrong.clone).toMatchObject({ clone_dir: root });
    expect(String((wrong.clone as Record<string, unknown>).clone_dir_hint)).toContain('git-common-dir');
    // The wrong mapping still excludes others, so it is given up explicitly before the right one is taken.
    const correct = () => asAgent(a, () => director.register({ ...base, clone_dir: root + '/.git' }, host));
    await expect(correct()).rejects.toThrow('unregister it explicitly first');
    await asAgent(a, () => director.release({ worktree_path: root, deregister: true }, host));
    const right = await correct();
    expect(right.clone).toMatchObject({ clone_dir: root + '/.git' });
    expect(right.clone).not.toHaveProperty('clone_dir_hint');
  });
  it('refuses to register an unbound worktree, names an old unbound registration as the blocker, and merges after binding', async () => {
    const launch = `/tmp/unbound-launch-${suffix}`,
      worktreePath = `/tmp/unbound-wt-${suffix}`,
      commonDir = launch + '/.git';
    // Session started in the original checkout; the agent then works in a linked worktree.
    const a = await register('codex', launch), b = await register('claude', launch);
    const director = new GitDirectorService({ db: owner.db, settings: new SettingsService(owner.db) });
    const registration = {
      worktree_path: worktreePath,
      clone_dir: commonDir,
      repo_root: launch,
      username: a.id,
      engine: 'codex',
      branch: 'feature',
      head_sha: 'b'.repeat(40),
    };
    const refused = asAgent(a, () => director.register(registration, host));
    await expect(refused).rejects.toMatchObject({
      code: 'git_director_owner_required',
      extra: { mismatch_fields: ['worktree_path'], linked_worktree_unmet: 'path_claim_missing' },
    });
    await expect(refused).rejects.toThrow('agent_context_update');
    expect(await handle!.db.select().from(schema.gitWorktrees)
      .where(eq(schema.gitWorktrees.worktreePath, worktreePath))).toHaveLength(0);

    // Supported repair: move the session scope to the worktree, then register.
    await service.update(a.id, a.token, {
      workspace: {
        cwd: worktreePath,
        git_status: 'repository',
        git_root: worktreePath,
        git_common_dir: commonDir,
        origin_url: `ssh://git@example.org/scopes-${suffix}.git`,
      },
    });
    const bound = await asAgent(a, () => director.register(registration, host));
    expect(bound).toMatchObject({ registered: true, agent_address_bound: true });
    expect(bound).not.toHaveProperty('binding_hint');

    const args = {
      worktree_path: worktreePath,
      target_branch: 'main',
      client_request_id: randomUUID(),
      base_sha: 'a'.repeat(40),
      head_sha: 'b'.repeat(40),
      changed_paths: ['a.ts'],
    };
    // Binding does not weaken the guard: a genuinely foreign live claim still blocks.
    const foreign = await service.claims.acquire(b.id, b.token, {
      purpose: 'foreign hold',
      client_request_id: randomUUID(),
      resources: [{ kind: 'path', host_id: host.id, path: worktreePath + '/a.ts' }],
    });
    const claim = await service.claims.acquire(a.id, a.token, {
      purpose: 'merge from the worktree',
      client_request_id: randomUUID(),
      resources: [
        { kind: 'path', host_id: host.id, path: worktreePath },
        { kind: 'git', host_id: host.id, common_dir: commonDir, branch: 'main' },
      ],
    });
    expect(claim.state).toBe('waiting');
    const blocked = asAgent(a, () => director.requestMerge(args, host));
    await expect(blocked).rejects.toMatchObject({ code: 'resource_claim_conflict', extra: { claim_ids: [foreign.id] } });
    await expect(blocked).rejects.toThrow('Resources are reserved or uncertain; coordinate with owners before merging');
    await service.claims.release(b.id, b.token, { claim_id: foreign.id, outcome: 'completed', reason: 'peer finished' });

    // A registration stored before sessions were bound cannot attribute the caller's own claim.
    const [worktree] = await handle!.db.select().from(schema.gitWorktrees)
      .where(eq(schema.gitWorktrees.worktreePath, worktreePath));
    const [clone] = await handle!.db.select().from(schema.gitClones).where(eq(schema.gitClones.id, worktree!.cloneId));
    const unbound = { ...worktree!, agentBusAddressId: null, agentSessionId: null, agentBindingGeneration: null, nativeInstanceId: null };
    const rejected = guardGitMutation(owner.db, clone!, unbound, 'main', ['a.ts'], owner.runtime.state.snapshot());
    await expect(rejected).rejects.toMatchObject({
      code: 'resource_claim_conflict',
      extra: { reason: 'registration_unbound', agent_address_bound: false, claim_ids: [claim.id] },
    });
    await expect(rejected).rejects.toThrow(/agent_address_bound=false.*git_register.*same client_request_id/);

    const result = await asAgent(a, () => director.requestMerge(args, host));
    expect(result.verdict).toBe('allow');
    await asAgent(a, () => director.release({ worktree_path: worktreePath }, host));
    await service.claims.release(a.id, a.token, {
      claim_id: claim.id,
      outcome: 'completed',
      reason: 'test completed',
    });
  });
  it('reapplies migration 0078 safely through the canonical runner', async () => {
    const { mkdtemp, copyFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const directory = await mkdtemp(join(tmpdir(), 'scope-migration-'));
    try {
      await copyFile(
        'src/db/migrations/0078_agent_scope_coordination.sql',
        join(directory, '0078_agent_scope_coordination.sql'),
      );
      await runMigrations(handle!.pool, { dir: directory, appliedBy: 'scope-test' });
      const result = await runMigrations(handle!.pool, {
        dir: directory,
        appliedBy: 'scope-test-reapply',
        reapply: ['0078'],
      });
      expect(result.drifted).toHaveLength(0);
      expect(result.outcomes).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('keeps an ended owners uncertain claim reachable through its empty room until it is released', async () => {
    const a = await register('codex', `/tmp/ended-${suffix}`);
    await service.update(a.id, a.token, {
      workspace: { cwd: `/tmp/ended-${suffix}`, git_status: 'none', git_root: null, git_common_dir: null },
    });
    const before = await service.context(a.id, a.token);
    const project = before.rooms.find((r) => r.kind === 'project')!;
    const claim = await service.claims.acquire(a.id, a.token, {
      purpose: 'unfinished',
      client_request_id: randomUUID(),
      resources: [{ kind: 'service', host_id: host.id, service: 'ended-owner' }],
    });
    await patchSession(a.id, { endedAt: new Date().toISOString() });
    const snapshot = await service.context(null, null);
    expect(snapshot.rooms.find((r) => r.id === project.id)?.member_count).toBe(0);
    expect(snapshot.claims.find((c) => c.id === claim.id)).toMatchObject({
      state: 'uncertain',
      scope_ids: expect.arrayContaining([project.id]),
    });
    // Nobody can come back for it, so the next pass releases it and the empty room is no longer listed.
    const later = await service.context(null, null);
    expect(later.claims.some((c) => c.id === claim.id)).toBe(false);
    expect(later.rooms.some((r) => r.id === project.id)).toBe(false);
    expect((await handle!.db.select().from(agentResourceClaims).where(eq(agentResourceClaims.id, claim.id)))[0])
      .toMatchObject({ state: 'released' });
  });
  it('keeps the setting and its audit atomic and returns state independently of room snapshots', async () => {
    const db = handle!.db;
    const hiddenAudit = `scope_audit_${suffix.replaceAll('-', '')}`;
    await service.setEnabled(true);
    await handle!.pool.query(`RENAME TABLE admin_events TO ${hiddenAudit}`);
    try {
      await expect(service.setEnabled(false, 999999)).rejects.toMatchObject({ cause: { code: 'ER_NO_SUCH_TABLE' } });
      expect(await service.state()).toEqual({ enabled: true, protocol: 1, shell_enforcement: false });
    } finally { await handle!.pool.query(`RENAME TABLE ${hiddenAudit} TO admin_events`); }
    try {
      expect(await service.setEnabled(false, 999998)).toEqual({ enabled: false, protocol: 1, shell_enforcement: false });
      expect(await service.state()).toMatchObject({ enabled: false });
      const audit = await db.select().from(adminEvents).where(eq(adminEvents.type, 'agent_coordination.state'));
      expect(audit.some((event) => (event.payload as { admin_user_id?: number })?.admin_user_id === 999998)).toBe(true);
      expect(audit.some((event) => (event.payload as { admin_user_id?: number })?.admin_user_id === 999999)).toBe(false);
    } finally {
      await db.execute(sql`DELETE FROM admin_events WHERE type='agent_coordination.state' AND JSON_EXTRACT(payload, '$.admin_user_id') IN (999998, 999999)`);
      await service.setEnabled(true);
    }
  });
  it('preserves confirmed registration through an unavailable optional scope snapshot, then restores full context', async () => {
    const a = await register('codex');
    await service.context(a.id, a.token);
    const hiddenMembers = `scope_members_${suffix.replaceAll('-', '')}`;
    const app = await buildRouteApp();
    await registerAgentPortalAdminHostRoutes(app, { db: owner.db, env, keyring });
    const names = Array.from({ length: 10 }, (_, index) => `Scope-${suffix.slice(0, 8)}-${index}`);
    await handle!.db.insert(agentNamePool).values(names.map((name) => ({ nameKey: name.toLowerCase(), name })));
    await owner.sync();
    const launch = async (engine: 'codex' | 'claude' | 'grok' | 'kimi' = 'codex') => {
      const id = randomUUID();
      sessions.push(id);
      const response = await app.inject({ method: 'POST', url: '/host/agent-sessions', headers: { 'x-api-key': host.apiKey }, payload: {
        session_id: id, bridge_token: randomBytes(32).toString('base64url'), engine, username: id,
        cwd: `/tmp/registration-${id}`, invocation_kind: 'interactive',
        adapter_capabilities: { scope_protocol_version: 1, execution_contract_version: 2, launch_identity_version: 1 },
      } });
      return { id, response };
    };
    try {
      // A member that joins now cannot be stored: the snapshot fails, the registration has committed.
      await handle!.pool.query(`RENAME TABLE agent_scope_members TO ${hiddenMembers}`);
      const degraded = [];
      try {
        const pending = await register('codex');
        await expect(service.context(pending.id, pending.token)).rejects.toMatchObject({ cause: { code: 'ER_NO_SUCH_TABLE' } });
        expect(await service.state()).toMatchObject({ enabled: true });
        for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
          const { id, response } = await launch(engine);
          degraded.push(id);
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json()).toMatchObject({ enabled: true, name_status: 'assigned',
            agent_address: { name: expect.any(String) },
            scope_context: { enabled: true, available: false, reason: 'snapshot_unavailable' } });
        }
      } finally { await handle!.pool.query(`RENAME TABLE ${hiddenMembers} TO agent_scope_members`); }
      for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
        const { response } = await launch(engine);
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({ enabled: true, name_status: 'assigned',
          scope_context: { enabled: true, rooms: expect.any(Array) } });
      }
      // The refused pass left nothing half-done: a launch degraded then joins its rooms now.
      await connectNative(owner, degraded[0]!);
      await service.tick();
      expect(await activeMembers(degraded[0]!)).toHaveLength(2);
      expect((await service.context(a.id, a.token)).rooms.length).toBeGreaterThan(0);
      const context = vi.spyOn(AgentCoordination.prototype, 'context');
      try {
        context.mockRejectedValueOnce(new UnauthorizedError('Credential revoked', 'agent_bridge_unauthorized'));
        expect((await launch()).response.statusCode).toBe(401);
        context.mockRejectedValueOnce(new ConflictError('Binding changed', 'agent_messaging_binding_stale'));
        expect((await launch()).response.statusCode).toBe(409);
      } finally { context.mockRestore(); }
    } finally {
      await handle!.db.delete(agentNamePool).where(inArray(agentNamePool.nameKey, names.map((name) => name.toLowerCase())));
      await owner.sync();
      await app.close();
    }
  });
  it('keeps server-owned advisor sessions outside scope coordination instead of demanding unreachable claims', async () => {
    const db = handle!.db,
      now = new Date().toISOString(),
      fqdn = `advisor-${suffix}.internal`;
    await db.insert(hosts).values({
      fqdn,
      apiKey: randomBytes(32).toString('hex'),
      status: 'active',
      secure: 1,
      engines: 'codex,claude,grok,kimi',
      internalRole: 'advisor',
      createdAt: now,
      updatedAt: now,
    });
    const [advisor] = await db.select().from(hosts).where(eq(hosts.fqdn, fqdn));
    const app = await buildRouteApp();
    await registerAgentPortalAdminHostRoutes(app, { db: owner.db, env, keyring });
    const advisorSessions: string[] = [];
    const names = Array.from({ length: 6 }, (_, index) => `Advisor-${suffix.slice(0, 8)}-${index}`);
    await db.insert(agentNamePool).values(names.map((name) => ({ nameKey: name.toLowerCase(), name })));
    await owner.sync();
    try {
      for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
        const id = randomUUID(),
          token = randomBytes(32).toString('base64url');
        advisorSessions.push(id);
        await bus.registerSession(advisor!, {
          sessionId: id,
          bridgeToken: token,
          engine,
          username: id,
          cwd: '/work',
          invocationKind: 'interactive',
          workspace: { cwd: '/work', git_status: 'none', git_root: null, git_common_dir: null },
          adapterCapabilities: { scope_protocol_version: 1, execution_contract_version: 2 },
        });
        await connectNative(owner, id);
        const context = await service.context(id, token);
        expect(context).toMatchObject({ enabled: false, reason: 'internal_host', rooms: [], claims: [] });
        await expect(
          service.claims.acquire(id, token, {
            purpose: 'fetch transfer',
            resources: [{ kind: 'path', host_id: advisor!.id, path: `/work/${id}.diff` }],
            client_request_id: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: 'agent_coordination_not_applicable' });
        // Nor may an advisor claim a fleet host it cannot see: it is not a scope member.
        await expect(
          service.claims.acquire(id, token, {
            purpose: 'fetch transfer',
            resources: [{ kind: 'path', host_id: host.id, path: `/tmp/${id}` }],
            client_request_id: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: 'agent_coordination_not_applicable' });
        // Registration omits scope_context, so the wrapper adds no claim-before-write instruction.
        const launchId = randomUUID();
        advisorSessions.push(launchId);
        const launched = await app.inject({
          method: 'POST',
          url: '/host/agent-sessions',
          headers: { 'x-api-key': advisor!.apiKey },
          payload: {
            session_id: launchId,
            bridge_token: randomBytes(32).toString('base64url'),
            engine,
            username: launchId,
            cwd: '/work',
            invocation_kind: 'interactive',
            adapter_capabilities: { scope_protocol_version: 1, execution_contract_version: 2, launch_identity_version: 1 },
          },
        });
        expect(launched.statusCode, launched.body).toBe(200);
        expect(launched.json()).toMatchObject({ enabled: true });
        expect(launched.json()).not.toHaveProperty('scope_context');
      }
      // A fleet session on the same server keeps the full contract.
      const fleet = await register('codex');
      expect(await service.context(fleet.id, fleet.token)).toMatchObject({ enabled: true });
      expect(await service.context(fleet.id, fleet.token)).not.toHaveProperty('reason');
    } finally {
      await app.close();
      await db.delete(agentResourceClaims).where(inArray(agentResourceClaims.sessionId, advisorSessions));
      await db.execute(sql`UPDATE agent_name_pool SET current_session_id = NULL WHERE current_session_id IN (SELECT id FROM agent_sessions WHERE host_id = ${advisor!.id})`);
      await db.execute(sql`DELETE FROM agent_name_leases WHERE address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id = ${advisor!.id})`);
      await db.execute(sql`DELETE FROM agent_events WHERE session_id IN (SELECT id FROM agent_sessions WHERE host_id = ${advisor!.id})`);
      await db.delete(agentSessions).where(eq(agentSessions.hostId, advisor!.id));
      await db.execute(sql`DELETE FROM agent_bus_addresses WHERE host_id = ${advisor!.id}`);
      await db.delete(hosts).where(eq(hosts.id, advisor!.id));
      await db.delete(agentNamePool).where(inArray(agentNamePool.nameKey, names.map((name) => name.toLowerCase())));
      await owner.sync();
    }
  });
  it('keeps members in their rooms only while host, engine, window, connection and session allow it', async () => {
    const a = await register('codex');
    const engineSwitch = async (version: string) => {
      await handle!.db.insert(versions).values({ name: 'codex_engine_disabled', version, updatedAt: new Date().toISOString() })
        .onDuplicateKeyUpdate({ set: { version } });
      await owner.sync();
    };
    const insecure = (until: number) => patchHost({ secure: 0, insecureEnabledUntil: new Date(until) });
    const joined = async () => { await service.tick(); return (await activeMembers(a.id)).length; };
    expect(await joined()).toBe(2);
    const gates: Array<[name: string, close: () => Promise<unknown>, open: () => Promise<unknown>]> = [
      ['inactive host', () => patchHost({ status: 'inactive' }), () => patchHost({ status: 'active' })],
      ['suspended engine', () => engineSwitch('1'), () => engineSwitch('0')],
      ['closed insecure window', () => insecure(Date.now() - 1000), () => insecure(Date.now() + 600_000)],
      ['closed connection', async () => a.native.detach(), () => connectNative(owner, a.id, a.native.instance)],
    ];
    try {
      for (const [name, close, open] of gates) {
        await close();
        expect(await joined(), name).toBe(0);
        await open();
        expect(await joined(), name).toBe(2);
      }
    } finally {
      await engineSwitch('0');
      await patchHost({ status: 'active', secure: 1, insecureEnabledUntil: null });
    }
    await patchSession(a.id, { endedAt: new Date().toISOString() });
    expect(await joined()).toBe(0);
    const actions = (await handle!.db.select().from(agentScopeEvents).where(eq(agentScopeEvents.actor, a.id)))
      .map((event) => JSON.parse(decrypt(event.bodyEnc, keyring)).action as string);
    // Both rooms: joined, left and returned per gate, then ended for good.
    expect(actions.filter((action) => action === 'connection_lost')).toHaveLength(2 * gates.length);
    expect(actions.filter((action) => action === 'returned')).toHaveLength(2 * gates.length);
    expect(actions.filter((action) => action === 'left')).toHaveLength(2);
  });
  it('announces a new task title and follows the repository binding to its project room', async () => {
    const a = await register('claude');
    const before = await service.context(a.id, a.token);
    const hostRoom = before.rooms.find((room) => room.kind === 'host')!;
    const [session] = await handle!.db.select().from(agentSessions).where(eq(agentSessions.id, a.id));
    const portal = new AgentPortalService(owner.db, env, keyring);
    await portal.addAgentEvent(a.id, a.token, {
      clientEventId: randomUUID(), type: 'session_named', source: 'engine',
      payload: { native_session_id: session!.upstreamSessionId, name: 'Changed task' },
    });
    await service.tick();
    expect((await service.read(a.id, a.token, { scope_id: hostRoom.id })).events.at(-1))
      .toMatchObject({ kind: 'presence', actor: a.id, body: { action: 'updated', task_title: 'Changed task' } });

    const key = repositoryIdentity(session!);
    const [prior] = await handle!.db.select().from(schema.agentScopeBindings).where(eq(schema.agentScopeBindings.repositoryKey, key));
    try {
      await handle!.db
        .insert(schema.agentScopeBindings)
        .values({ repositoryKey: key, projectSlug: `bound-${suffix}`, updatedAt: new Date().toISOString() })
        .onDuplicateKeyUpdate({ set: { projectSlug: `bound-${suffix}` } });
      await owner.sync();
      await service.tick();
      const [project] = await handle!.db.select().from(agentScopes).where(eq(agentScopes.scopeKey, `project:bound-${suffix}`));
      expect((await activeMembers(a.id)).map((member) => member.scopeId).sort()).toEqual([hostRoom.id, project!.id].sort());
    } finally {
      if (prior) await handle!.db.update(schema.agentScopeBindings).set({ projectSlug: prior.projectSlug }).where(eq(schema.agentScopeBindings.repositoryKey, key));
      else await handle!.db.delete(schema.agentScopeBindings).where(eq(schema.agentScopeBindings.repositoryKey, key));
      await owner.sync();
    }
  });
  it('announces nobody again after an API restart that changed nothing', async () => {
    const a = await register('codex');
    const cursors = async () => (await service.context(a.id, a.token)).rooms.map((room) => [room.id, room.cursor]);
    const before = await cursors();
    await owner.sync();
    expect(await cursors()).toEqual(before);
  });
  it('coordinates an unmanaged canonical FQDN globally without a synthetic fleet host', async () => {
    const a = await register('codex'), b = await register('claude');
    const acquire = (actor: typeof a, fqdn: string) => service.claims.acquire(actor.id, actor.token, {
      client_request_id: randomUUID(), purpose: 'unmanaged SSH maintenance', resources: [{ kind: 'remote', fqdn, service: 'mail' }],
    });
    const owned = await acquire(a, 'MX1.Example.org.');
    const waiting = await acquire(b, 'mx1.example.org');
    const independent = await acquire(b, 'alias.example.org');
    expect(owned.state).toBe('active');
    expect(waiting.state).toBe('waiting');
    expect(independent.state).toBe('active');
    expect(owned.resources).toEqual([{ kind: 'remote', fqdn: 'mx1.example.org', service: 'mail' }]);
    await service.claims.release(a.id, a.token, { claim_id: owned.id, outcome: 'completed', reason: 'test ended' });
    await service.claims.release(b.id, b.token, { claim_id: waiting.id, outcome: 'canceled', reason: 'test ended' });
    await service.claims.release(b.id, b.token, { claim_id: independent.id, outcome: 'completed', reason: 'test ended' });
  });
  it('lets the same launch release its claim from a later binding, never a foreign session (feedback e2b5faec)', async () => {
    const [a, b] = await Promise.all([register('claude'), register('codex')]);
    const claim = await service.claims.acquire(a.id, a.token, {
      purpose: 'before client restart',
      resources: [{ kind: 'service', host_id: host.id, service: `restart-${suffix}` }],
      client_request_id: randomUUID(),
    });
    // A client restart rebinds the same lifecycle at a newer generation.
    a.native.detach();
    const [before] = await handle!.db.select().from(agentSessions).where(eq(agentSessions.id, a.id));
    const bindingGeneration = claim.generation + 8;
    await handle!.db.update(schema.agentBusAddresses).set({ bindingGeneration })
      .where(eq(schema.agentBusAddresses.id, before!.agentBusAddressId!));
    await patchSession(a.id, { bindingGeneration });
    // The process moves to the new binding, as its stream proves it.
    const instance = randomUUID();
    await realignOwnedControl(owner.runtime, a.id, instance);
    await connectNative(owner, a.id, instance);
    await expect(service.claims.release(b.id, b.token, { claim_id: claim.id, outcome: 'completed', reason: 'not mine' }))
      .rejects.toThrow('Original owner proof required');
    expect((await service.claims.release(a.id, a.token, { claim_id: claim.id, outcome: 'completed', reason: 'ended before restart' })).state)
      .toBe('released');
  });
  it('wakes the route tick when the native feed drops while a plain session feed stays attached', async () => {
    const a = await register('claude');
    const claim = await service.claims.acquire(a.id, a.token, {
      purpose: 'held by the native feed',
      resources: [{ kind: 'service', host_id: host.id, service: `feeds-${suffix}` }],
      client_request_id: randomUUID(),
    });
    expect(claim.state).toBe('active');
    // The wrapper's portal state feed attaches to the same session without an instance id.
    const session = owner.runtime.state.snapshot().sessions.get(a.id)!;
    const plain = owner.presence.attach({
      connectionId: randomUUID(), hostId: session.hostId, username: session.username,
      scope: { topic: 'session', session_id: a.id, binding_generation: session.bindingGeneration },
    });
    // Count finished ticks of the route's own coordination service.
    let ticks = 0;
    const tick = AgentCoordination.prototype.tick;
    const spy = vi.spyOn(AgentCoordination.prototype, 'tick').mockImplementation(async function (this: AgentCoordination) {
      try {
        return await tick.call(this);
      } finally {
        ticks++;
      }
    });
    const app = await buildRouteApp();
    registerCoordinationRoutes(app, { db: owner.db, env, keyring }, bus);
    const stored = () => owner.runtime.state.snapshot().claims.get(claim.id)?.state;
    try {
      // Let the route's first tick settle, then make sure nothing else is still on its way.
      await vi.waitFor(() => expect(ticks).toBeGreaterThan(0), { timeout: 10_000 });
      const settled = ticks;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(ticks).toBe(settled);
      expect(stored()).toBe('active');
      // Only the instance-bearing feed drops: the claim has no proof left, and no tick was called by hand.
      a.native.detach();
      await vi.waitFor(() => expect(stored()).toBe('uncertain'), { timeout: 5_000 });
    } finally {
      plain.detach();
      await app.close();
      spy.mockRestore();
    }
  });
  it('feature off rejects new work but permits releasing claims', async () => {
    const a = await register('codex');
    const claim = await service.claims.acquire(a.id, a.token, {
      purpose: 'service op',
      resources: [{ kind: 'service', host_id: host.id, service: suffix }],
      client_request_id: randomUUID(),
    });
    await service.setEnabled(false);
    await expect(
      service.claims.acquire(a.id, a.token, {
        purpose: 'new',
        resources: [{ kind: 'service', host_id: host.id, service: 'new' }],
        client_request_id: randomUUID(),
      }),
    ).rejects.toThrow('disabled');
    expect(
      (
        await service.claims.release(a.id, a.token, {
          claim_id: claim.id,
          outcome: 'completed',
          reason: 'done',
        })
      ).state,
    ).toBe('released');
    await service.setEnabled(true);
  });
});
