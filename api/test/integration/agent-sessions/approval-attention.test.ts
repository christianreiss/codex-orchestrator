/**
 * Claude's terminal-approval attention is decided in the terminal on the host.
 * An operator message cannot answer it, so it must not clear it from Needs you;
 * an ordinary attention still clears on a reply. Both hold across an owner
 * restart, which rebuilds the cursors from the stored events.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUsers, agentSessions, hosts } from '../../../src/db/schema.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { connectNative } from '../../helpers/native-session.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();
const FQDN = 'ztest-approval-attention.example';
const USERNAME = 'ztest-approval-operator';

describe.skipIf(!handle)('terminal-approval attention and operator messages', () => {
  const db = handle?.db;
  let host: typeof hosts.$inferSelect;
  let service: AgentPortalService;
  let owner: SqlOwner;
  let actor: { kind: 'admin'; user: { id: number; displayName: string } };
  const ids: string[] = [];

  beforeAll(async () => {
    const now = new Date().toISOString();
    await db!.execute(
      sql`INSERT INTO hosts (fqdn,api_key,status,engines,created_at,updated_at) VALUES (${FQDN},${'d'.repeat(64)},'active','claude',${now},${now})`,
    );
    host = (await db!.select().from(hosts).where(eq(hosts.fqdn, FQDN)))[0]!;
    await db!.insert(adminUsers).values({
      name: 'Operator', username: USERNAME, email: `${USERNAME}@example.org`, passwordHash: 'h', accessLevel: 'owner',
      active: 1, lastLoginAt: null, createdAt: now, updatedAt: now,
    });
    const user = (await db!.select().from(adminUsers).where(eq(adminUsers.username, USERNAME)))[0]!;
    actor = { kind: 'admin', user: { id: user.id, displayName: 'Operator' } };
    owner = await sqlOwner(db!);
    service = new AgentPortalService(owner.db, loadTestEnv(), testKeyring());
    await service.setEnabled(true);
  });
  afterAll(async () => {
    await service?.setEnabled(false);
    owner?.close();
    for (const id of ids) await db!.delete(agentSessions).where(eq(agentSessions.id, id));
    if (host) await db!.delete(hosts).where(eq(hosts.id, host.id));
    await db!.delete(adminUsers).where(eq(adminUsers.username, USERNAME));
    await handle?.pool.end();
  });

  /** A Claude session with a connected receiver, waiting for terminal approval when `approval` is set. */
  async function claudeSession() {
    const registered = await service.registerAgent(host, { engine: 'claude', username: 'approval-test', cwd: '/tmp', invocationKind: 'interactive' });
    if (!registered.enabled) throw new Error('portal disabled');
    const id = registered.session_id;
    ids.push(id);
    const generation = randomUUID();
    const native = randomUUID();
    await db!
      .update(agentSessions)
      .set({
        upstreamSessionId: native,
        bindingGeneration: 2,
        receiver: { generation, native_session_id: native, protocol: 'claude-channel-v1', heartbeat_at: new Date().toISOString(), failure: null, probes: { portal: {} } },
      })
      .where(eq(agentSessions.id, id));
    await owner.sync();
    let sequence = 0;
    const instance = randomUUID();
    // After a restart the same native process connects again.
    const connect = async () => {
      const live = await connectNative(owner, id, instance);
      live.receiver(generation);
    };
    await connect();
    const report = (approvalId: string | null, state: 'working' | 'idle' | 'unknown' = 'working') =>
      service.reportActivity(id, registered.bridge_token, {
        generation,
        binding_generation: 2,
        native_session_id: native,
        sequence: ++sequence,
        state: approvalId ? 'waiting' : state,
        wait_reason: approvalId ? 'approval' : null,
        source: 'claude-hooks',
        evidence_age_ms: 0,
        receiver_bound: true,
        ...(approvalId ? { approval_id: approvalId } : {}),
      });
    const attention = (payload: Record<string, unknown>) =>
      service.addAgentEvent(id, registered.bridge_token, { clientEventId: randomUUID(), type: 'attention', source: 'engine', payload });
    const attentionAs = (clientEventId: string, payload: Record<string, unknown>) =>
      service.addAgentEvent(id, registered.bridge_token, { clientEventId, type: 'attention', source: 'engine', payload });
    const reply = () => service.enqueueMessage(actor, { sessionId: id, clientMessageId: randomUUID(), content: 'Any news?' });
    const row = async () => (await service.listAgentsSnapshot()).sessions.find((s) => s.id === id)!;
    const resolutions = async () =>
      (await service.listEvents(id, 0, 500, true)).events.filter((e) => e.type === 'attention_resolved');
    const listed = async (at?: number) => (await service.listAgentsSnapshot(at)).sessions.find((s) => s.id === id)!;
    return { id, connect, report, attention, attentionAs, reply, row, listed, resolutions };
  }

  it('keeps an approval wait in Needs you after an operator message, until the wait ends', async () => {
    const s = await claudeSession();
    const approvalId = randomUUID();
    await s.report(approvalId);
    await s.attention({ summary: 'Claude has been waiting for terminal approval for two minutes.', wait_reason: 'approval', approval_id: approvalId });
    expect(await s.row()).toMatchObject({
      attention: { wait_reason: 'approval' },
      needs_operator: { kind: 'attention', wait_reason: 'approval' },
    });

    await s.reply();
    expect((await s.row()).needs_operator).toMatchObject({ kind: 'attention', wait_reason: 'approval' });

    // A restart rebuilds the cursors from the stored events; activity is live
    // state, so the receiver reports the same wait again.
    await owner.sync();
    await s.connect();
    await s.report(approvalId);
    expect((await s.row()).needs_operator).toMatchObject({ kind: 'attention', wait_reason: 'approval' });

    // The approval was decided in the terminal: the attention ends with the wait.
    await s.report(null);
    expect(await s.row()).toMatchObject({ attention: null, needs_operator: null });
  });

  it('still clears an ordinary attention on an operator message', async () => {
    const s = await claudeSession();
    await s.report(null);
    await s.attention({ summary: 'Please look at the failing build.' });
    expect((await s.row()).needs_operator).toMatchObject({ kind: 'attention' });
    expect((await s.row()).needs_operator).not.toHaveProperty('wait_reason');

    await s.reply();
    expect((await s.row()).needs_operator).toBeNull();
    await owner.sync();
    await s.connect();
    expect((await s.row()).needs_operator).toBeNull();
  });

  // 2026-12-15: a Claude broker kept a stopped subagent's wait and re-reported
  // the same approval ID for hours. Once any accepted report shows the wait
  // ended, the attention is closed for good, also across a restart.
  it('closes the approval attention for good once activity shows the wait ended', async () => {
    const s = await claudeSession();
    const approvalId = randomUUID();
    await s.report(approvalId);
    await s.attention({ summary: 'Claude has been waiting for terminal approval for two minutes.', wait_reason: 'approval', approval_id: approvalId });
    expect((await s.row()).needs_operator).toMatchObject({ kind: 'attention', wait_reason: 'approval' });

    await s.report(null, 'idle');
    expect(await s.row()).toMatchObject({ attention: null, needs_operator: null });
    const resolved = await s.resolutions();
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ source: 'server', payload: { summary: 'The terminal approval wait ended.' } });

    // An older broker reports the finished wait again: it stays closed.
    await s.report(approvalId);
    expect(await s.row()).toMatchObject({ attention: null, needs_operator: null });
    await owner.sync();
    await s.connect();
    await s.report(approvalId);
    expect(await s.row()).toMatchObject({ attention: null, needs_operator: null });
    await s.report(null);
    expect(await s.resolutions()).toHaveLength(1);
  });

  const notice = (approvalId: string) =>
    ({ summary: 'Claude has been waiting for terminal approval for two minutes.', wait_reason: 'approval', approval_id: approvalId });

  // An older cxx reports a finished wait for the rest of its process life, and
  // a reply cannot clear the alert: the operator can.
  it('closes the approval attention when the operator dismisses it', async () => {
    const s = await claudeSession();
    const approvalId = randomUUID();
    await s.report(approvalId);
    await s.attentionAs(approvalId, notice(approvalId));
    const cursor = (await s.listed()).attention as { cursor: number };

    expect(await service.dismissApproval(actor, s.id, cursor.cursor)).toEqual({ dismissed: true });
    expect(await s.row()).toMatchObject({ attention: null, needs_operator: null });
    expect(await s.resolutions()).toMatchObject([{ source: 'portal', payload: { summary: 'Dismissed by the operator.' } }]);
    // A second click or a second device changes nothing.
    expect(await service.dismissApproval(actor, s.id, cursor.cursor)).toEqual({ dismissed: false });

    // The stuck broker keeps reporting the wait, and a restarted observer posts
    // the same alert again under its approval ID: both stay closed.
    await owner.sync();
    await s.connect();
    await s.report(approvalId);
    await s.attentionAs(approvalId, notice(approvalId));
    expect(await s.row()).toMatchObject({ attention: null, needs_operator: null });
    expect(await s.resolutions()).toHaveLength(1);
  });

  it('does not let a late dismiss hide a newer alert, and dismisses nothing else', async () => {
    const s = await claudeSession();
    const first = randomUUID();
    await s.report(first);
    await s.attention(notice(first));
    const stale = ((await s.listed()).attention as { cursor: number }).cursor;
    const second = randomUUID();
    await s.report(second);
    await s.attention(notice(second));

    expect(await service.dismissApproval(actor, s.id, stale)).toEqual({ dismissed: false });
    expect((await s.row()).needs_operator).toMatchObject({ kind: 'attention', wait_reason: 'approval' });

    const other = await claudeSession();
    await expect(service.dismissApproval(actor, other.id, stale)).rejects.toMatchObject({ status: 404 });
    await other.report(null);
    await other.attention({ summary: 'Please look at the failing build.' });
    const events = (await service.listEvents(other.id, 0, 500, true)).events;
    const ordinary = events.find((e) => e.type === 'attention')!;
    await expect(service.dismissApproval(actor, other.id, Number(ordinary.cursor))).rejects.toMatchObject({ status: 422 });
    expect((await other.row()).needs_operator).toMatchObject({ kind: 'attention' });
  });

  it('stops showing an approval attention after one day, also while the wait is still reported', async () => {
    const s = await claudeSession();
    const approvalId = randomUUID();
    await s.report(approvalId);
    const raised = Date.now();
    await s.attention(notice(approvalId));

    expect((await s.listed(raised + 24 * 3600_000 - 60_000)).needs_operator).toMatchObject({ wait_reason: 'approval' });
    expect(await s.listed(raised + 24 * 3600_000 + 60_000)).toMatchObject({ attention: null, needs_operator: null });
  });

  it('keeps the approval attention open while activity proves nothing', async () => {
    const s = await claudeSession();
    const approvalId = randomUUID();
    await s.report(approvalId);
    await s.attention({ summary: 'Claude has been waiting for terminal approval for two minutes.', wait_reason: 'approval', approval_id: approvalId });

    // Unknown (expired evidence, a restarted observer) hides it, but does not end the wait.
    await s.report(null, 'unknown');
    expect((await s.row()).needs_operator).toBeNull();
    await s.report(approvalId);
    expect((await s.row()).needs_operator).toMatchObject({ kind: 'attention', wait_reason: 'approval' });
    expect(await s.resolutions()).toHaveLength(0);

    // Another wait ends this one.
    await s.report(randomUUID());
    expect((await s.row()).needs_operator).toBeNull();
    expect(await s.resolutions()).toHaveLength(1);
  });
});
