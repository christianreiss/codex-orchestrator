/**
 * An important message stays highlighted until the operator acknowledges it.
 * The acknowledgement is an append-only receipt in the message's session:
 * idempotent across devices, invisible to unread counts and the
 * conversation's last-event time, and it survives an owner restart.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUsers, agentSessions, hosts } from '../../../src/db/schema.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { getTestDb } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();
const FQDN = 'ztest-important-ack.example';
const USERNAME = 'ztest-important-operator';

describe.skipIf(!handle)('acknowledging an important message', () => {
  const db = handle?.db;
  let host: typeof hosts.$inferSelect;
  let service: AgentPortalService;
  let owner: SqlOwner;
  let actor: { kind: 'admin'; user: { id: number; displayName: string } };
  let other: { kind: 'admin'; user: { id: number; displayName: string } };
  const ids: string[] = [];

  beforeAll(async () => {
    const now = new Date().toISOString();
    await db!.execute(
      sql`INSERT INTO hosts (fqdn,api_key,status,engines,created_at,updated_at) VALUES (${FQDN},${'e'.repeat(64)},'active','claude',${now},${now})`,
    );
    host = (await db!.select().from(hosts).where(eq(hosts.fqdn, FQDN)))[0]!;
    for (const name of [USERNAME, `${USERNAME}-2`])
      await db!.insert(adminUsers).values({
        name, username: name, email: `${name}@example.org`, passwordHash: 'h', accessLevel: 'owner',
        active: 1, lastLoginAt: null, createdAt: now, updatedAt: now,
      });
    const [a, b] = await Promise.all([USERNAME, `${USERNAME}-2`].map(async (name) => (await db!.select().from(adminUsers).where(eq(adminUsers.username, name)))[0]!));
    actor = { kind: 'admin', user: { id: a!.id, displayName: 'Operator' } };
    other = { kind: 'admin', user: { id: b!.id, displayName: 'Second operator' } };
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
    await db!.delete(adminUsers).where(eq(adminUsers.username, `${USERNAME}-2`));
    await handle?.pool.end();
  });

  async function session() {
    const registered = await service.registerAgent(host, { engine: 'claude', username: 'ack-test', cwd: '/tmp', invocationKind: 'interactive' });
    if (!registered.enabled) throw new Error('portal disabled');
    ids.push(registered.session_id);
    const say = async (payload: Record<string, unknown>) =>
      (await service.addAgentEvent(registered.session_id, registered.bridge_token, {
        clientEventId: randomUUID(), type: 'assistant_message', source: 'engine', payload,
      })) as { cursor: number; created_at: string };
    const row = async () => (await service.listAgentsSnapshot()).sessions.find((s) => s.id === registered.session_id)!;
    const events = async () => (await service.listEvents(registered.session_id, 0, 500, true)).events;
    return { id: registered.session_id, say, row, events };
  }

  it('stores one receipt for every device and keeps the conversation time', async () => {
    const s = await session();
    const important = await s.say({ text: 'Release notes are ready, read them before deploying.', important: true });
    const before = await s.row();
    expect(before.last_event_at).toBe(important.created_at);

    // Reading the conversation acknowledges nothing.
    expect((await s.events()).filter((e) => e.type === 'important_acknowledged')).toHaveLength(0);

    const first = (await service.acknowledgeImportant(actor, s.id, important.cursor)) as { cursor: number; type: string; payload: unknown };
    expect(first).toMatchObject({ type: 'important_acknowledged', payload: { event_cursor: important.cursor } });
    // Another device, another operator, a retry: the same receipt.
    const again = (await service.acknowledgeImportant(other, s.id, important.cursor)) as { cursor: number };
    expect(again.cursor).toBe(first.cursor);
    const acks = (await s.events()).filter((e) => e.type === 'important_acknowledged');
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({ source: 'portal', payload: { event_cursor: important.cursor } });

    const after = await s.row();
    expect(after.last_event_at).toBe(important.created_at);
    expect(after.needs_operator).toBeNull();
    // An owner restart rebuilds the last event from the stored rows.
    await owner.sync();
    expect((await s.row()).last_event_at).toBe(important.created_at);
    expect((await s.events()).filter((e) => e.type === 'important_acknowledged')).toHaveLength(1);
  });

  it('refuses an ordinary message and a message of another conversation', async () => {
    const s = await session();
    const plain = await s.say({ text: 'Routine update.' });
    await expect(service.acknowledgeImportant(actor, s.id, plain.cursor)).rejects.toMatchObject({ status: 422 });
    const elsewhere = await session();
    const important = await elsewhere.say({ text: 'Heads up.', important: true });
    await expect(service.acknowledgeImportant(actor, s.id, important.cursor)).rejects.toMatchObject({ status: 404 });
    await expect(service.acknowledgeImportant(actor, s.id, 2 ** 52)).rejects.toMatchObject({ status: 404 });
    expect((await s.events()).filter((e) => e.type === 'important_acknowledged')).toHaveLength(0);
  });
});
