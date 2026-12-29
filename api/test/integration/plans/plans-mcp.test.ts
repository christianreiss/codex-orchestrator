/**
 * Plans (card #2) P2 through the production MCP route: `/mcp` with the native
 * principal headers the cxx broker forwards (`x-agent-session-id`,
 * `x-agent-bridge-token`), real host keys and `X-Engine`, over the real owner
 * with its persisted command receipts. One handler set serves all four
 * engines; the round trip below is the parity proof.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { registerMcpRoutes } from '../../../src/routes/mcp/index.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
import { PlansService } from '../../../src/services/plans.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { decrypt } from '../../../src/security/secret-box.js';
import type { Engine } from '../../../src/util/engine.js';
import type { Database } from '../../../src/db/client.js';
import { buildAppWithDb } from '../../helpers/build-app.js';
import { connectNative } from '../../helpers/native-session.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are read field by field
type Result = Record<string, any>;
interface Client {
  engine: Engine;
  host: schema.Host;
  apiKey: string;
  session: string;
  token: string;
  address: string;
  native: string;
  username: string;
  generation: number;
  connection: { detach(): void; instance: string };
}

const PLAN_TOOLS = [
  'plan_list', 'plan_next', 'plan_get', 'plan_create', 'plan_update', 'plan_coordinate', 'plan_step',
  'plan_check', 'plan_review', 'plan_complaint', 'plan_decision', 'plan_ledger', 'plan_journal', 'plan_complete',
];
const rid = () => `req-${randomUUID()}`;

describe.skipIf(!config)('plan tools over /mcp with native principals (MySQL)', { timeout: 180_000 }, () => {
  let pool: mysql.Pool;
  let db: Database;
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>>;
  let app: FastifyInstance;
  let bus: AgentMessagingService;
  const prefix = `ztest-plans-${randomUUID().slice(0, 8)}`;
  const hosts: Array<{ row: schema.Host; apiKey: string }> = [];
  const clients: Client[] = [];
  const env = { ...loadTestEnv(), PUBLIC_BASE_URL: 'https://plans.test' };
  const keyring = testKeyring();

  async function register(index: number, previous?: Client): Promise<Client> {
    const { row: host, apiKey } = hosts[index]!;
    const engine = host.engines as Engine;
    const session = randomUUID(), token = randomBytes(32).toString('base64url');
    const native = previous?.native ?? randomUUID(), username = previous?.username ?? 'root';
    const out = await bus.registerSession(host, {
      engine, username, cwd: '/tmp/plans', invocationKind: 'interactive', sessionId: session, bridgeToken: token, upstreamSessionId: native,
      resumed: Boolean(previous), requestedAddress: previous ? `agent:${previous.address}` : undefined, expectedBindingGeneration: previous?.generation,
      adapterProtocol: 'plans-test-v1', adapterCapabilities: { execution_contract_version: 2 },
    });
    const connection = await connectNative(plane, session);
    const address = out.address as { id: string; binding_generation: number };
    return { engine, host, apiKey, session, token, address: address.id, native, username, generation: address.binding_generation, connection };
  }

  async function rpc(client: Client, method: string, params: Result = {}, native = true) {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        'x-api-key': client.apiKey,
        'x-engine': client.engine,
        ...(native ? { 'x-agent-session-id': client.session, 'x-agent-bridge-token': client.token } : {}),
      },
      payload: { jsonrpc: '2.0', id: randomUUID(), method, params },
    });
    expect(response.statusCode, response.payload).toBe(200);
    return response.json() as Result;
  }
  async function call(client: Client, name: string, args: Result, native = true): Promise<Result> {
    const payload = await rpc(client, 'tools/call', { name, arguments: args }, native);
    expect(payload.error, JSON.stringify(payload.error)).toBeUndefined();
    const result = payload.result as { isError?: boolean; content: { text: string }[] };
    const body = JSON.parse(result.content[0]!.text) as Result;
    return result.isError ? { refused: body.error } : body;
  }
  const refused = async (client: Client, name: string, args: Result, code: string, native = true) => {
    const out = await call(client, name, args, native);
    expect(out.refused?.code, JSON.stringify(out)).toBe(code);
    return out.refused as Result;
  };
  const listed = async (client: Client) =>
    ((await rpc(client, 'tools/list')).result.tools as { name: string }[]).map((tool) => tool.name).filter((name) => name.startsWith('plan_'));
  const setPlans = (enabled: boolean) => new SettingsService(db).setFlag(PLANS_ENABLED_FLAG, enabled);
  const createArgs = (slug: string, extra: Result = {}) => ({
    request_id: rid(),
    title: `Plan ${slug}`,
    slug,
    requester: { kind: 'admin', id: '1', display: 'Operator' },
    order: `Do ${slug}.`,
    rules: { push: 'never', deploy: 'never' },
    start_state: { sha: 'b929aaf7a' },
    target: { statement: `${slug} done` },
    steps: [
      { key: 'P1', title: 'First', goal: 'Do the first thing', kind: 'credentials' },
      { key: 'P2', title: 'Second', goal: 'Do the second thing', depends_on: ['P1'] },
    ],
    ...extra,
  });

  beforeAll(async () => {
    pool = mysql.createPool({ ...config!, connectionLimit: 6 });
    db = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
    const now = new Date().toISOString();
    for (const [index, engine] of (['codex', 'claude', 'grok', 'kimi', 'codex'] as const).entries()) {
      const apiKey = randomBytes(32).toString('hex');
      const hash = createHash('sha256').update(apiKey).digest('hex');
      const fqdn = `${prefix}-${index}.example`;
      await db.insert(schema.hosts).values({
        fqdn, apiKey: hash, apiKeyHash: hash, status: 'active', secure: 1, engines: engine,
        wrapperVersion: '1.0.0', claudeWrapperVersion: '1.0.0', grokWrapperVersion: '1.0.0', kimiWrapperVersion: '1.0.0', createdAt: now, updatedAt: now,
      });
      const [row] = await db.select().from(schema.hosts).where(eq(schema.hosts.fqdn, fqdn));
      await markPersistentHost(db, row!.id);
      hosts.push({ row: row!, apiKey });
    }
    plane = await createOwnedControlPlane({ pool, handle: db, env: { ...env, DB_DATABASE: String(config!.database) }, keyring, error(err) { throw err; } });
    for (const host of hosts) host.row = plane.runtime.state.snapshot().hosts.get(host.row.id)! as unknown as schema.Host;
    bus = new AgentMessagingService(db, env, keyring);
    await bus.setEnabled(true);
    for (let index = 0; index < hosts.length; index++) clients.push(await register(index));
    app = await buildAppWithDb(db, { env, keyring });
    const ctx = { db: db, env: env as never, keyring };
    await registerAgentMessagingRoutes(app, ctx);
    await registerMcpRoutes(app, ctx);
  });

  afterAll(async () => {
    await app?.close();
    await plane?.close();
    const ids = hosts.map((host) => host.row.id);
    if (ids.length) {
      const [plans] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM plans WHERE slug LIKE ?', [`${prefix}%`]);
      const planIds = plans.map((row) => row.id as string);
      if (planIds.length)
        for (const table of ['plans', 'plan_steps', 'plan_handoffs', 'plan_complaints', 'plan_decisions', 'plan_ledger_entries', 'plan_checks', 'plan_journal', 'plan_revisions'])
          await pool.query(`DELETE FROM ${table} WHERE ${table === 'plans' ? 'id' : 'plan_id'} IN (?)`, [planIds]);
      const [addresses] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM agent_bus_addresses WHERE host_id IN (?)', [ids]);
      const principals = addresses.map((row) => `agent:${row.id as string}`);
      if (principals.length) await pool.query('DELETE FROM control_plane_command_receipts WHERE principal IN (?)', [principals]);
      await pool.query('DELETE FROM agent_schedule_runs WHERE schedule_id IN (SELECT id FROM agent_schedules WHERE target_address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id IN (?)))', [ids]);
      await pool.query('DELETE FROM agent_schedules WHERE target_address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id IN (?))', [ids]);
      await pool.query('DELETE FROM agent_name_leases WHERE address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id IN (?))', [ids]);
      await pool.query('DELETE FROM agent_sessions WHERE host_id IN (?)', [ids]);
      await pool.query('DELETE FROM agent_bus_addresses WHERE host_id IN (?)', [ids]);
      await pool.query('DELETE FROM host_daemons WHERE host_id IN (?)', [ids]);
      await pool.query('DELETE FROM hosts WHERE id IN (?)', [ids]);
    }
    await pool.query('DELETE FROM versions WHERE name = ?', [PLANS_ENABLED_FLAG]);
    await pool.query("UPDATE versions SET version = '0' WHERE name = 'agent_messaging_enabled'");
    await pool.end();
  });

  it('lists the plan tools only while the module is on, or while the host still holds an open plan role', async () => {
    const [codex, claude, , , other] = clients as [Client, Client, Client, Client, Client];
    expect(await listed(codex)).toEqual([]);
    await setPlans(true);
    expect(await listed(codex)).toEqual(PLAN_TOOLS);
    const created = await call(codex, 'plan_create', createArgs(`${prefix}-drain`));
    expect(created.coordinator_token).toBeTruthy();
    await setPlans(false);
    expect(await listed(codex)).toEqual(PLAN_TOOLS);
    expect(await listed(claude)).toEqual([]);
    expect(await listed(other)).toEqual([]);
    await refused(codex, 'plan_create', createArgs(`${prefix}-off`), 'plans_disabled');
    expect(await call(codex, 'plan_journal', { request_id: rid(), plan: created.slug, text: 'draining', coordinator_token: created.coordinator_token })).toMatchObject({ replayed: false });
    await setPlans(true);
  });

  it('needs a native principal for writes but only the host for reads', async () => {
    const codex = clients[0]!;
    const out = await refused(codex, 'plan_create', createArgs(`${prefix}-anon`), 'plan_identity_required', false);
    expect(out.next_step).toMatch(/cxx/);
    // A precondition on an authenticated host call, not an authentication failure; the shape of board_identity_required (card #3).
    expect(out).toMatchObject({ type: 'conflict_error', retryable: false, field_errors: [{ field: 'principal', reason: 'required' }] });
    expect(await call(codex, 'plan_list', {}, false)).toMatchObject({ items: expect.any(Array) });
    expect(await call(codex, 'plan_next', {}, false)).toMatchObject({ brief: null, plans: [] });
  });

  it('refuses arguments outside the strict schema', async () => {
    const codex = clients[0]!;
    const payload = await rpc(codex, 'tools/call', { name: 'plan_journal', arguments: { request_id: rid(), plan: 'x', text: 'y', coordinator_token: 'a'.repeat(43), extra: 1 } });
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toMatch(/extra|additional/i);
    await refused(codex, 'plan_journal', { request_id: 'short', plan: 'x', text: 'y', coordinator_token: 'a'.repeat(43) }, 'validation_failed');
  });

  it('serves one identical round trip on Codex, Claude, Grok and Kimi', async () => {
    const shapes: string[] = [];
    for (const client of clients.slice(0, 4)) {
      const slug = `${prefix}-${client.engine}`;
      const created = await call(client, 'plan_create', createArgs(slug));
      expect(created).toMatchObject({ slug, revision: 1, status: 'active', replayed: false, report_url: `https://plans.test/admin/plans/${created.plan_id}` });
      const handoff = await call(client, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'handoff', label: `${client.engine}-sub`, coordinator_token: created.coordinator_token });
      expect(handoff.brief).toContain(`PLAN-HANDOFF/1 plan=${slug} step=P1`);
      await call(client, 'plan_check', { request_id: rid(), plan: slug, step: 'P1', name: 'unit', outcome: 'pass', counts: { passed: 3, total: 3 }, ran_at: new Date().toISOString(), handoff_token: handoff.handoff_token });
      const next = await call(client, 'plan_next', {});
      expect(next.plans[0]).toMatchObject({ slug, role: 'coordinator', coordinator_connected: true });
      expect(next.brief).toMatch(new RegExp(`^PLAN/1 ${slug} rev 1 · active · you: coordinator \\(gen 1\\)`));
      const read = await call(client, 'plan_get', { plan: slug, section: 'step', step: 'P1' });
      expect(read.step).toMatchObject({ status: 'in_progress', checks_summary: { total: 1, pass: 1 } });
      const self = await app.inject({ method: 'POST', url: `/host/agent-sessions/${client.session}/agent-messaging/self`, headers: { 'x-agent-bridge-token': client.token }, payload: {} });
      expect(self.statusCode, self.payload).toBe(200);
      expect(self.json().plan).toMatchObject({ slug, role: 'coordinator', current_step: 'P1', others: expect.any(Number) });
      expect(self.json().plan.brief).toBe(next.brief);
      const note = await app.inject({ method: 'POST', url: `/host/agent-sessions/${client.session}/agent-messaging/plan-approval-note`, headers: { 'x-agent-bridge-token': client.token }, payload: {} });
      expect(note.statusCode, note.payload).toBe(200);
      expect(note.json().note).toContain(`you already hold a role in plan ${slug}`);
      expect(self.json().plan_approval_note).toBeUndefined();
      shapes.push(JSON.stringify(Object.keys(created).sort()) + JSON.stringify(Object.keys(read.step).sort()) + next.brief.replaceAll(client.engine, 'ENGINE').replace(/\d{2}:\d{2}/g, 'HH:MM'));
    }
    expect(new Set(shapes).size).toBe(1);
  });

  it('closes the steps of a plan with one submit and one review on every engine', async () => {
    for (const client of clients.slice(0, 4)) {
      const slug = `${prefix}-${client.engine}-several`;
      const { coordinator_token } = await call(client, 'plan_create', createArgs(slug));
      const submitted = await call(client, 'plan_step', { request_id: rid(), plan: slug, action: 'claim', status: 'review', steps: [
        { step: 'P1', result: { summary: 'first done', shas: ['abc1234'] } },
        { step: 'P2', result: { summary: 'second done', shas: ['abc1235'] }, force: true },
      ] });
      const entries = (submitted.steps as Result[]).map((step) => ({ step: step.object_key, expected_revision: step.object_revision, verdict: 'accept', evidence: `${step.object_key} read` }));
      const refusal = await refused(client, 'plan_review', { request_id: rid(), plan: slug, coordinator_token, steps: [entries[0], { ...entries[1], expected_revision: 1 }] }, 'plan_revision_conflict');
      expect(refusal).toMatchObject({ entry: { index: 1, step_key: 'P2' }, current: { step_key: 'P2', revision: 2 } });
      const reviewed = await call(client, 'plan_review', { request_id: rid(), plan: slug, coordinator_token, steps: entries });
      expect(reviewed.steps).toMatchObject([{ object_key: 'P1', status: 'accepted' }, { object_key: 'P2', status: 'accepted' }]);
      await refused(client, 'plan_review', { request_id: rid(), plan: slug, coordinator_token }, 'validation_failed');
    }
  });

  it('fences hand-off tokens: work tokens cannot verify, keep, review or complete; reviewers never review their own submission', async () => {
    const codex = clients[0]!;
    const slug = `${prefix}-fence`;
    const created = await call(codex, 'plan_create', createArgs(slug, { rules: { require_proven_review: ['credentials'] } }));
    const coordinator_token = created.coordinator_token as string;
    const work = await call(codex, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'handoff', label: 'p1-work', coordinator_token });
    const handoff_token = work.handoff_token as string;
    const entry = await call(codex, 'plan_ledger', { request_id: rid(), plan: slug, action: 'add', kind: 'dir', locator: '/tmp/p1', host_id: codex.host.id, purpose: 'scratch', handoff_token });
    await call(codex, 'plan_ledger', { request_id: rid(), plan: slug, action: 'mark_removed', entry: entry.entry_id, expected_revision: 1, handoff_token });
    await refused(codex, 'plan_ledger', { request_id: rid(), plan: slug, action: 'verify', entry: entry.entry_id, expected_revision: 2, evidence: 'ls → none', handoff_token }, 'plan_token_invalid');
    await refused(codex, 'plan_ledger', { request_id: rid(), plan: slug, action: 'keep', entry: entry.entry_id, expected_revision: 2, reason_class: 'deliverable', text: 'x', handoff_token }, 'plan_token_invalid');
    await refused(codex, 'plan_complete', { request_id: rid(), plan: slug, expected_revision: 1, coordinator_token: handoff_token, outcome: 'succeeded', summary: 'x' }, 'plan_token_invalid');
    const submitted = await call(codex, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'update', expected_revision: work.object_revision, status: 'review', result: { summary: 'done', shas: ['abc1234'] }, handoff_token });
    await refused(codex, 'plan_review', { request_id: rid(), plan: slug, step: 'P1', expected_revision: submitted.object_revision, verdict: 'accept', evidence: 'mine', handoff_token }, 'plan_token_invalid');
    const review = await call(codex, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'handoff', purpose: 'review', label: 'p1-review', coordinator_token });
    await refused(codex, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'update', expected_revision: submitted.object_revision, branch: 'x', handoff_token: review.handoff_token }, 'plan_token_invalid');
    // Same address: a declared review, refused for a credentials step.
    await refused(codex, 'plan_review', { request_id: rid(), plan: slug, step: 'P1', expected_revision: submitted.object_revision, verdict: 'accept', evidence: 'diff read', handoff_token: review.handoff_token }, 'plan_review_independence');
    // A separate address holding the review hand-off is a proven review.
    const peer = clients[1]!;
    const proven = await call(peer, 'plan_review', { request_id: rid(), plan: slug, step: 'P1', expected_revision: submitted.object_revision, verdict: 'accept', evidence: 'diff read', handoff_token: review.handoff_token });
    expect(proven).toMatchObject({ status: 'accepted', independence: 'proven' });
  });

  it('rotates the coordinator token for the same address and keeps hand-offs; a takeover by another address revokes them', async () => {
    let coordinator = await register(4);
    clients[4] = coordinator;
    const slug = `${prefix}-rotate`;
    const created = await call(coordinator, 'plan_create', createArgs(slug));
    const work = await call(coordinator, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'handoff', label: 'p1', coordinator_token: created.coordinator_token });
    const rotated = await call(coordinator, 'plan_coordinate', { request_id: rid(), plan: slug, reason: 'context compacted' });
    expect(rotated).toMatchObject({ coordinator_generation: 2, handoffs_revoked: 0 });
    await refused(coordinator, 'plan_journal', { request_id: rid(), plan: slug, text: 'old token', coordinator_token: created.coordinator_token }, 'plan_token_invalid');
    expect(await call(coordinator, 'plan_journal', { request_id: rid(), plan: slug, text: 'subagent still writes', handoff_token: work.handoff_token })).toMatchObject({ replayed: false });
    const thief = clients[1]!;
    await refused(thief, 'plan_coordinate', { request_id: rid(), plan: slug, reason: 'grab' }, 'plan_coordinator_active');
    // Replay across a resume into a new session row of the same address: same request_id, same stored token.
    const retry = { request_id: rid(), plan: slug, text: 'uncertain write' };
    const first = await call(coordinator, 'plan_journal', { ...retry, coordinator_token: rotated.coordinator_token });
    await bus.finishSession(coordinator.session, coordinator.token, 'completed');
    coordinator = await register(4, coordinator);
    clients[4] = coordinator;
    expect(coordinator.address).toBe(clients[4]!.address);
    const replay = await call(coordinator, 'plan_journal', { ...retry, coordinator_token: rotated.coordinator_token });
    expect(replay).toMatchObject({ replayed: true, journal_seq: first.journal_seq });
    const handoffCount = await call(coordinator, 'plan_get', { plan: slug, section: 'handoffs' });
    expect(handoffCount.handoffs).toHaveLength(1);
    // The resumed lifecycle is live again, so another address still cannot take over.
    await refused(thief, 'plan_coordinate', { request_id: rid(), plan: slug, reason: 'grab' }, 'plan_coordinator_active');
    await bus.finishSession(coordinator.session, coordinator.token, 'completed');
    const taken = await call(thief, 'plan_coordinate', { request_id: rid(), plan: slug, reason: 'coordinator ended' });
    expect(taken).toMatchObject({ coordinator_generation: 3, handoffs_revoked: 1 });
    await refused(thief, 'plan_journal', { request_id: rid(), plan: slug, text: 'revoked', handoff_token: work.handoff_token }, 'plan_token_invalid');
  });

  it('walks a plan to completion with every write tool', async () => {
    const kimi = clients[3]!;
    const slug = `${prefix}-walk`;
    const created = await call(kimi, 'plan_create', createArgs(slug, {
      target: { statement: 'walked', criteria: [{ id: 'C1', text: 'both steps done' }] },
      decisions: [{ key: 'D-1', title: 'Scope', question: 'Include P2?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], blocks: ['P2'] }],
    }));
    const coordinator_token = created.coordinator_token as string;
    await refused(kimi, 'plan_decision', { request_id: rid(), plan: slug, action: 'ask', decision: 'D-1', coordinator_token }, 'plan_project_required');
    const decided = await call(kimi, 'plan_decision', { request_id: rid(), plan: slug, action: 'decide', decision: 'D-1', expected_revision: 1, choice_id: 'no', reason: 'standing instruction', coordinator_token });
    expect(decided).toMatchObject({ status: 'decided', object_revision: 2 });
    const opened = await call(kimi, 'plan_decision', { request_id: rid(), plan: slug, action: 'open', title: 'Naming', question: 'Name?', coordinator_token });
    await call(kimi, 'plan_decision', { request_id: rid(), plan: slug, action: 'record_answer', decision: opened.object_key, expected_revision: 1, text: 'keep the name', quote: 'lass den Namen', coordinator_token });
    const p2 = (await call(kimi, 'plan_get', { plan: slug, section: 'step', step: 'P2' })).step as Result;
    await call(kimi, 'plan_step', { request_id: rid(), plan: slug, step: 'P2', action: 'update', expected_revision: p2.revision, status: 'dropped', drop_reason: 'D-1 decided no', coordinator_token });
    const claim = await call(clients[2]!, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'claim' });
    const entry = await call(clients[2]!, 'plan_ledger', { request_id: rid(), plan: slug, action: 'add', kind: 'branch', locator: 'walk/p1', host_id: clients[2]!.host.id, purpose: 'step branch', claim_token: claim.claim_token });
    await call(clients[2]!, 'plan_journal', { request_id: rid(), plan: slug, step: 'P1', text: 'halfway', claim_token: claim.claim_token });
    const review = await call(clients[2]!, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'update', expected_revision: claim.object_revision, status: 'review', result: { summary: 'done', shas: ['fedcba9'] }, claim_token: claim.claim_token });
    const accepted = await call(kimi, 'plan_review', { request_id: rid(), plan: slug, step: 'P1', expected_revision: review.object_revision, verdict: 'accept', evidence: 'diff read', coordinator_token });
    expect(accepted.independence).toBe('proven');
    const complaint = await call(kimi, 'plan_complaint', { request_id: rid(), plan: slug, action: 'open', step: 'P1', mode: 'follow_up', text: 'docs later', follow_up: { key: 'P1-DOC', title: 'Docs', goal: 'Write docs' }, coordinator_token });
    await call(kimi, 'plan_complaint', { request_id: rid(), plan: slug, action: 'reject', complaint: complaint.object_key, expected_revision: 1, resolution: 'docs are P7', coordinator_token });
    const doc = (await call(kimi, 'plan_get', { plan: slug, section: 'step', step: 'P1-DOC' })).step as Result;
    await call(kimi, 'plan_step', { request_id: rid(), plan: slug, step: 'P1-DOC', action: 'update', expected_revision: doc.revision, status: 'dropped', drop_reason: 'complaint rejected', coordinator_token });
    await call(kimi, 'plan_ledger', { request_id: rid(), plan: slug, action: 'mark_removed', entry: entry.entry_id, expected_revision: 1, coordinator_token });
    await call(kimi, 'plan_ledger', { request_id: rid(), plan: slug, action: 'verify', entry: entry.entry_id, expected_revision: 2, evidence: 'git branch --list walk/p1 → (empty)', coordinator_token });
    const head = (await call(kimi, 'plan_get', { plan: slug, section: 'brief' })).plan as Result;
    const updated = await call(kimi, 'plan_update', { request_id: rid(), plan: slug, expected_revision: head.revision, coordinator_token, criteria_assess: [{ id: 'C1', met: true, evidence: 'P1 accepted, P2 dropped by D-1' }] });
    const dry = await call(kimi, 'plan_complete', { request_id: rid(), plan: slug, expected_revision: updated.revision, coordinator_token, outcome: 'succeeded', summary: 'walked', dry_run: true });
    expect(dry).toMatchObject({ dry_run: true, blockers: { steps: [], complaints: [], decisions: [], criteria: [], ledger: [] } });
    const done = await call(kimi, 'plan_complete', { request_id: rid(), plan: slug, expected_revision: updated.revision, coordinator_token, outcome: 'succeeded', summary: 'walked' });
    expect(done).toMatchObject({ status: 'completed', changelog: null });
    expect(await call(kimi, 'plan_list', { state: 'completed' })).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ slug, state: 'completed', outcome: 'succeeded' })]) });
    expect((await call(kimi, 'plan_next', {})).plans.map((plan: Result) => plan.slug)).not.toContain(slug);
  });

  it('re-injects the brief through self, mailbox and a plan notice to a separate assignee (P3)', async () => {
    // Fresh launches: earlier tests resumed or finished the first ones.
    const [coordinator, assignee] = [await register(4), await register(1)];
    const slug = `${prefix}-reinject`;
    const created = await call(coordinator, 'plan_create', createArgs(slug));
    const coordinator_token = created.coordinator_token as string;
    const bridge = (client: Client, path: string) =>
      app.inject({
        method: 'POST',
        url: `/host/agent-sessions/${client.session}/agent-messaging/${path}`,
        headers: { 'content-type': 'application/json', 'x-api-key': client.apiKey, 'x-agent-bridge-token': client.token },
        payload: {},
      });
    const before = (await bridge(coordinator, 'self')).json() as Result;
    expect(before.plan).toMatchObject({ slug, role: 'coordinator' });
    expect(before).not.toHaveProperty('plan_brief_digest');
    expect((await bridge(coordinator, 'mailbox')).json()).not.toHaveProperty('plan_brief');
    // A cxx that announced plan_notice_version 1 gets the digest (self) and the text (mailbox).
    await mutateOwnerState(plane.runtime, { kind: 'test.caps', payload: {}, prepare: (ctx) => {
      const session = ctx.draft.get('agentSessions', coordinator.session)!;
      stageUpdate(ctx, 'agentSessions', coordinator.session, { adapterCapabilities: { ...(session.adapterCapabilities as Result), plan_notice_version: 1 } });
      return null;
    } });
    const self = (await bridge(coordinator, 'self')).json() as Result;
    expect(self.plan_brief_digest).toBe(PlansService.briefDigest(self.plan.brief));
    expect(self).not.toHaveProperty('plan_brief');
    const mailbox = (await bridge(coordinator, 'mailbox')).json() as Result;
    expect(mailbox).toMatchObject({ pending: expect.any(Array), plan_brief: self.plan.brief, plan_brief_digest: self.plan_brief_digest });
    // The coordinator rejects the assignee's result: the assignee hears of it on the bus.
    const claim = await call(assignee, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'claim' });
    const review = await call(assignee, 'plan_step', { request_id: rid(), plan: slug, step: 'P1', action: 'update', expected_revision: claim.object_revision, status: 'review', result: { summary: 'done', shas: ['abc1234'] }, claim_token: claim.claim_token });
    await call(coordinator, 'plan_review', { request_id: rid(), plan: slug, step: 'P1', expected_revision: review.object_revision, verdict: 'reject', evidence: 'tests missing', coordinator_token });
    const notices = (await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.targetAddressId, assignee.address)))
      .filter((row) => row.kind === 'presence_notice')
      .map((row) => decrypt(row.contentEnc, keyring));
    const notice = notices.find((text) => text.startsWith('PLAN/1 notice: '));
    expect(notice).toMatch(new RegExp(`^PLAN/1 notice: your step P1 was reopened\\. Informational; no reply needed\\.\\nPLAN/1 ${slug} rev \\d+ · active · you: assignee`));
    // Nobody is told about their own moves: the coordinator got no plan notice.
    const own = (await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.targetAddressId, coordinator.address)))
      .filter((row) => row.kind === 'presence_notice').map((row) => decrypt(row.contentEnc, keyring));
    expect(own.some((text) => text.startsWith('PLAN/1 notice: '))).toBe(false);
  });

  it('makes dry_run refusals equal real refusals without consuming the request_id', async () => {
    const codex = clients[0]!;
    const slug = `${prefix}-dry`;
    const created = await call(codex, 'plan_create', createArgs(slug));
    const args = { request_id: rid(), plan: slug, step: 'P2', action: 'claim' };
    const dry = await refused(codex, 'plan_step', { ...args, dry_run: true }, 'plan_step_not_ready');
    const real = await refused(codex, 'plan_step', args, 'plan_step_not_ready');
    expect(dry).toEqual(real);
    const journal = { request_id: rid(), plan: slug, text: 'dry first', coordinator_token: created.coordinator_token };
    expect(await call(codex, 'plan_journal', { ...journal, dry_run: true })).toMatchObject({ dry_run: true });
    expect(await call(codex, 'plan_journal', journal)).toMatchObject({ replayed: false, journal_seq: 2 });
    expect(await call(codex, 'plan_journal', journal)).toMatchObject({ replayed: true, journal_seq: 2 });
  });
  it('stamps a detached coordinator and clears the stamp when its session reattaches', async () => {
    const fresh = await register(3);
    clients.push(fresh);
    const created = await call(fresh, 'plan_create', createArgs(`${prefix}-presence`));
    const head = () => plane.runtime.state.snapshot().table('plans').get(created.plan_id)!;
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(done()).toBe(true);
    };
    await until(() => head().coordinatorDetachedAt === null);
    fresh.connection.detach();
    await until(() => typeof head().coordinatorDetachedAt === 'string');
    expect((await call(fresh, 'plan_next', { plan: created.slug }, false)).plans[0].coordinator_connected).toBe(false);
    fresh.connection = await connectNative(plane, fresh.session, fresh.connection.instance);
    await until(() => head().coordinatorDetachedAt === null);
    expect((await call(fresh, 'plan_next', { plan: created.slug }, false)).plans[0].coordinator_connected).toBe(true);
    // Drift caused by a tool write (not by presence) is reconciled outside that request's scope.
    fresh.connection.detach();
    await until(() => typeof head().coordinatorDetachedAt === 'string');
    const later = await call(fresh, 'plan_create', createArgs(`${prefix}-presence-2`));
    const laterHead = () => plane.runtime.state.snapshot().table('plans').get(later.plan_id)!;
    await until(() => typeof laterHead().coordinatorDetachedAt === 'string');
  });

  it('auto-records a schedule created over /mcp with the native principal and verifies it when deleted', async () => {
    const fresh = await register(3);
    clients.push(fresh);
    const created = await call(fresh, 'plan_create', createArgs(`${prefix}-auto`));
    const schedule = await call(fresh, 'schedule_create', {
      name: `${prefix} wake`, target: `agent:${fresh.address}`, prompt: 'Continue the plan.', kind: 'once',
      at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const id = (schedule.schedule ?? schedule).id as string;
    const ledger = () => plane.runtime.state.snapshot().table('planLedgerEntries').by('planId', created.plan_id);
    expect(ledger()).toEqual([expect.objectContaining({ kind: 'schedule', origin: 'auto', state: 'active', serverRef: { table: 'agent_schedules', id } })]);
    expect(ledger()[0]!.createdBy).toMatchObject({ kind: 'agent', id: fresh.address, session_id: fresh.session });
    // Without the native principal, a host-key call is attributed to nobody.
    const anonymous = await call(fresh, 'schedule_create', {
      name: `${prefix} anon`, target: `agent:${fresh.address}`, prompt: 'x', kind: 'once', at: new Date(Date.now() + 3600_000).toISOString(),
    }, false);
    expect(ledger()).toHaveLength(1);
    const version = (schedule.schedule ?? schedule).version as number;
    await call(fresh, 'schedule_delete', { id, version });
    expect(ledger()[0]).toMatchObject({ state: 'verified', verification: { method: 'server' } });
    const anonymousSchedule = anonymous.schedule ?? anonymous;
    await call(fresh, 'schedule_delete', { id: anonymousSchedule.id, version: anonymousSchedule.version });
  });
});

