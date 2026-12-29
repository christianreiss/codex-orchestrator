/**
 * Plans (card #2) P1 on MySQL with the real owner, its receipts and its cold
 * tables: `createOwnedControlPlane` persists command receipts, so request_id
 * replay, command_id_conflict and command_result_expired are the production
 * paths. Callers are synthetic agent principals; the MCP suite proves identity.
 */
import { randomUUID } from 'node:crypto';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PlansService, type PlanContext } from '../../../src/services/plans.js';
import { PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
import type { PlanCaller } from '../../../src/services/plans/owner.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are read field by field
type Result = Record<string, any>;

const agent = (addressId: string = randomUUID()): PlanCaller => ({
  principal: `agent:${addressId}`,
  addressId,
  sessionId: randomUUID(),
  bindingGeneration: 1,
  hostId: 1,
  engine: 'codex',
  revalidate() {},
});
const as = (caller: PlanCaller | null): PlanContext => ({ host: { id: 1 }, caller });
const rid = () => `req-${randomUUID()}`;

describe.skipIf(!config)('plans on the control-plane owner (MySQL)', { timeout: 120_000 }, () => {
  let pool: mysql.Pool;
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>>;
  let plans: PlansService;
  let projectId = 0;
  const projectSlug = `plans-${randomUUID().slice(0, 8)}`;
  const principals: string[] = [];
  const planIds: string[] = [];
  const keyring = testKeyring();

  const rejects = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(() => null, (err: unknown) => err as { code?: string; extra?: Record<string, unknown> });
    expect(error, `expected ${code}`).not.toBeNull();
    expect(error!.code).toBe(code);
    return error!;
  };
  const query = async <T = RowDataPacket>(sql: string, params: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, params))[0] as unknown as T[];
  const snapshot = () => plane.runtime.state.snapshot();

  function createArgs(extra: Result = {}): Result {
    return {
      request_id: rid(),
      title: 'Overhaul twelve',
      project_slug: projectSlug,
      requester: { kind: 'admin', id: '1', display: 'Chris' },
      order: 'Bring 1.0.0 out. Verbatim operator prose.',
      rules: { push: 'on_instruction', deploy: 'never', prohibitions: ['no backups'], require_proven_review: ['credentials'] },
      start_state: { sha: 'b929aaf7a', version: '1.0.0' },
      target: { statement: '1.0.0 released', criteria: [{ id: 'C1', text: 'gates green' }] },
      steps: [
        { key: 'P1', title: 'Schema', goal: 'Tables and owner state' },
        { key: 'P2', title: 'Tools', goal: 'MCP tools', depends_on: ['P1'] },
        { key: 'P3', title: 'Delivery', goal: 'Re-injection' },
      ],
      decisions: [{ key: 'D-1', title: 'Retention', question: 'Keep plans how long?', options: [{ id: 'keep', label: 'Forever' }, { id: 'year', label: '365 days' }], recommendation: { choice_id: 'keep', reason: 'no deletion by default' }, blocks: ['P3'] }],
      ...extra,
    };
  }

  async function create(caller: PlanCaller, extra: Result = {}) {
    principals.push(caller.principal);
    const result = (await plans.create(createArgs(extra), as(caller))) as Result;
    planIds.push(result.plan_id);
    return result;
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const now = new Date().toISOString();
    const [project] = await pool.query<mysql.ResultSetHeader>('INSERT INTO coord_projects (slug, created_at, updated_at) VALUES (?, ?, ?)', [projectSlug, now, now]);
    projectId = project.insertId;
    const db = drizzle(pool, { schema, mode: 'default' });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(err) { throw err; } });
    plans = new PlansService({ db: db as never, keyring, publicBaseUrl: 'https://orchestrator.test' });
    await new SettingsService(db as never).setFlag(PLANS_ENABLED_FLAG, true);
  });

  afterAll(async () => {
    await plane?.close();
    if (planIds.length) {
      for (const table of ['plans', 'plan_steps', 'plan_handoffs', 'plan_complaints', 'plan_decisions', 'plan_ledger_entries', 'plan_checks', 'plan_journal', 'plan_revisions'])
        await pool.query(`DELETE FROM ${table} WHERE ${table === 'plans' ? 'id' : 'plan_id'} IN (?)`, [planIds]);
    }
    if (principals.length) await pool.query('DELETE FROM control_plane_command_receipts WHERE principal IN (?)', [principals]);
    await pool.query('DELETE FROM coord_project_changelog WHERE project_id = ?', [projectId]);
    await pool.query('DELETE FROM coord_project_events WHERE project_id = ?', [projectId]);
    await pool.query('DELETE FROM coord_projects WHERE id = ?', [projectId]);
    await pool.query('DELETE FROM versions WHERE name = ?', [PLANS_ENABLED_FLAG]);
    await pool.end();
  });

  it('creates a plan with owned rows, an encrypted order, a structural revision and a journal line', async () => {
    const coordinator = agent();
    const ack = await create(coordinator);
    expect(ack).toMatchObject({ slug: 'overhaul-twelve', revision: 1, object: 'plan', status: 'active', journal_seq: 1, replayed: false, coordinator_generation: 1 });
    expect(ack.coordinator_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ack.report_url).toBe(`https://orchestrator.test/admin/plans/${ack.plan_id}`);
    const state = snapshot();
    expect(state.table('plans').get(ack.plan_id)).toMatchObject({ state: 'active', projectId, coordinatorAddressId: coordinator.addressId });
    expect(state.table('plans').get(ack.plan_id)).not.toHaveProperty('orderEnc');
    expect(state.table('planSteps').by('planId', ack.plan_id).map((step) => step.stepKey).sort()).toEqual(['P1', 'P2', 'P3']);
    expect(state.table('planDecisions').by('planId', ack.plan_id)).toHaveLength(1);
    const [head] = await query<{ order_enc: string; order_sha256: string }>('SELECT order_enc, order_sha256 FROM plans WHERE id = ?', [ack.plan_id]);
    expect(head!.order_enc).toMatch(/^sbox:v1/);
    expect(head!.order_enc).not.toContain('Verbatim');
    expect(await query('SELECT revision, kind FROM plan_revisions WHERE plan_id = ?', [ack.plan_id])).toEqual([{ revision: 1, kind: 'structural' }]);
    expect(await query('SELECT seq, kind FROM plan_journal WHERE plan_id = ?', [ack.plan_id])).toEqual([{ seq: 1, kind: 'system' }]);
  });

  it('replays a request_id for the same address across a new session, and refuses another payload or an expired result', async () => {
    const first = agent();
    principals.push(first.principal);
    const args = createArgs({ slug: `replay-${randomUUID().slice(0, 8)}` });
    const original = (await plans.create(args, as(first))) as Result;
    planIds.push(original.plan_id);
    const resumed = { ...first, sessionId: randomUUID(), bindingGeneration: 2 };
    const replay = (await plans.create(args, as(resumed))) as Result;
    expect(replay).toMatchObject({ plan_id: original.plan_id, coordinator_token: original.coordinator_token, replayed: true });
    expect(snapshot().table('plans').by('slug', args.slug)).toHaveLength(1);
    await rejects(plans.create({ ...args, title: 'Something else' }, as(resumed)), 'command_id_conflict');
    // Another address has its own receipt namespace: the same id is a new command there.
    await rejects(plans.create(args, as(agent())), 'plan_slug_taken');
    await pool.query("UPDATE control_plane_command_receipts SET result_state = 'expired' WHERE principal = ? AND request_id = ?", [first.principal, args.request_id]);
    await rejects(plans.create(args, as(resumed)), 'command_result_expired');
  });

  it('refuses in dry_run exactly as for real and consumes no request_id', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `dry-${randomUUID().slice(0, 8)}` });
    // The detach observer stamps a synthetic coordinator (no live session) right after creation;
    // let it land so both refusals see the same plan.
    for (let i = 0; i < 50 && !snapshot().table('plans').get(ack.plan_id)!.coordinatorDetachedAt; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const token = ack.coordinator_token as string;
    const stale = { request_id: rid(), plan: ack.slug, expected_revision: 7, coordinator_token: token, patch: { title: 'New' } };
    const dry = await rejects(plans.update({ ...stale, dry_run: true }, as(coordinator)), 'plan_revision_conflict');
    const real = await rejects(plans.update(stale, as(coordinator)), 'plan_revision_conflict');
    expect(dry.extra).toEqual(real.extra);
    await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P2', action: 'claim', dry_run: true }, as(agent())), 'plan_step_not_ready');
    await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P2', action: 'claim' }, as(agent())), 'plan_step_not_ready');
    const line = { request_id: rid(), plan: ack.slug, text: 'progress', coordinator_token: token };
    expect(await plans.journal({ ...line, dry_run: true }, as(coordinator))).toMatchObject({ dry_run: true, journal_seq: 2 });
    expect(await query('SELECT seq FROM plan_journal WHERE plan_id = ? ORDER BY seq', [ack.plan_id])).toHaveLength(1);
    expect(await plans.journal(line, as(coordinator))).toMatchObject({ replayed: false, journal_seq: 2 });
    expect(await plans.create({ ...createArgs({ slug: `dry-create-${randomUUID().slice(0, 8)}` }), dry_run: true }, as(coordinator))).toMatchObject({ dry_run: true, coordinator_token: null });
  });

  it('keeps per-object revisions, so subagents on different steps never conflict, and keeps checks and journal cold', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `parallel-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const handoff = async (step: string) => (await plans.step({ request_id: rid(), plan: ack.slug, step, action: 'handoff', label: `sub-${step}`, coordinator_token: token }, as(coordinator))) as Result;
    const one = await handoff('P1');
    const three = await handoff('P3').catch((err) => err);
    expect(three.code).toBe('plan_step_not_ready'); // P3 waits on decision D-1.
    const p3 = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P3', action: 'handoff', label: 'sub-P3', force: true, coordinator_token: token }, as(coordinator))) as Result;
    expect(one.brief).toMatch(/^PLAN-HANDOFF\/1 plan=parallel-[a-f0-9]+ step=P1 label=sub-P1 purpose=work token=/);
    const branchOne = plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: one.object_revision, branch: 'c2/p1', handoff_token: one.handoff_token }, as(coordinator));
    const branchThree = plans.step({ request_id: rid(), plan: ack.slug, step: 'P3', action: 'update', expected_revision: p3.object_revision, branch: 'c2/p3', handoff_token: p3.handoff_token }, as(coordinator));
    await expect(Promise.all([branchOne, branchThree])).resolves.toHaveLength(2);
    const stale = await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: one.object_revision, branch: 'again', handoff_token: one.handoff_token }, as(coordinator)), 'plan_revision_conflict');
    expect(stale.extra?.current).toMatchObject({ step_key: 'P1', revision: one.object_revision + 1 });
    // A hand-off token acts only on its own step.
    await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P3', action: 'update', expected_revision: 3, branch: 'x', handoff_token: one.handoff_token }, as(coordinator)), 'plan_token_invalid');
    const stepRevision = snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'P1')!.revision;
    for (const outcome of ['fail', 'pass'] as const)
      await plans.check({ request_id: rid(), plan: ack.slug, step: 'P1', name: 'api db tier', outcome, counts: { passed: 411, total: 412 }, commit_sha: 'abc1234', ran_at: new Date().toISOString(), handoff_token: one.handoff_token }, as(coordinator));
    const p1 = snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'P1')!;
    expect(p1.revision).toBe(stepRevision);
    expect(p1.checksSummary).toMatchObject({ total: 2, pass: 1, fail: 1 });
    expect(await query('SELECT outcome FROM plan_checks WHERE plan_id = ? ORDER BY created_at', [ack.plan_id])).toHaveLength(2);
    const read = (await plans.get({ plan: ack.slug, section: 'checks', step: 'P1', limit: 1 }, as(null))) as Result;
    expect(read.checks.items).toHaveLength(1);
    expect(read.checks.next_cursor).toBe('1');
    const journal = (await plans.get({ plan: ack.slug, section: 'journal', limit: 2 }, as(null))) as Result;
    expect(journal.journal.items.map((item: Result) => item.seq)).toEqual([snapshot().table('plans').get(ack.plan_id)!.journalSeq, snapshot().table('plans').get(ack.plan_id)!.journalSeq - 1]);
  });

  it('walks a result through review, complaints with reopen and follow-up, and resolution', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `review-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const work = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', label: 'p1-dev', coordinator_token: token }, as(coordinator))) as Result;
    const done = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: work.object_revision, status: 'review', result: { summary: 'done', shas: ['abcdef1'] }, handoff_token: work.handoff_token }, as(coordinator))) as Result;
    expect(done.status).toBe('review');
    expect(snapshot().table('planHandoffs').by('planId', ack.plan_id)[0]!.state).toBe('reported');
    await rejects(plans.review({ request_id: rid(), plan: ack.slug, step: 'P1', expected_revision: done.object_revision, verdict: 'accept', evidence: 'self', handoff_token: work.handoff_token }, as(coordinator)), 'plan_token_invalid');
    const accepted = (await plans.review({ request_id: rid(), plan: ack.slug, step: 'P1', expected_revision: done.object_revision, verdict: 'accept', evidence: 'diff read', coordinator_token: token }, as(coordinator))) as Result;
    expect(accepted).toMatchObject({ status: 'accepted', independence: 'declared' });
    const reopened = (await plans.complaint({ request_id: rid(), plan: ack.slug, action: 'open', step: 'P1', text: 'misses an index', coordinator_token: token }, as(coordinator))) as Result;
    expect(reopened).toMatchObject({ object: 'complaint', object_key: 'C-1', status: 'open' });
    expect(snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'P1')!.status).toBe('reopened');
    const follow = (await plans.complaint({ request_id: rid(), plan: ack.slug, action: 'open', step: 'P1', mode: 'follow_up', text: 'docs lag', follow_up: { key: 'P1-DOC', title: 'Docs', goal: 'Document the tables' }, coordinator_token: token }, as(coordinator))) as Result;
    expect(follow.plan_revision).toBe(2);
    const added = snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'P1-DOC')!;
    expect(added.dependsOn).toEqual(['P1']);
    expect(await query('SELECT revision, kind FROM plan_revisions WHERE plan_id = ? ORDER BY revision', [ack.plan_id])).toEqual([{ revision: 1, kind: 'structural' }, { revision: 2, kind: 'structural' }]);
    await rejects(plans.complaint({ request_id: rid(), plan: ack.slug, action: 'resolve', complaint: 'C-1', expected_revision: 1, resolution: 'added', handoff_token: work.handoff_token }, as(coordinator)), 'plan_token_invalid');
    expect(await plans.complaint({ request_id: rid(), plan: ack.slug, action: 'resolve', complaint: 'C-1', expected_revision: 1, resolution: 'index added', coordinator_token: token }, as(coordinator))).toMatchObject({ status: 'resolved', object_revision: 2 });
  });

  it('never deletes ledger entries and moves them only forward', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `ledger-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const one = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', label: 'one', coordinator_token: token }, as(coordinator))) as Result;
    const three = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P3', action: 'handoff', label: 'three', force: true, coordinator_token: token }, as(coordinator))) as Result;
    const add = { request_id: rid(), plan: ack.slug, action: 'add', kind: 'dir', locator: '/tmp/agents/x/wt/c2', host_id: 3, purpose: 'worktree copy', step: 'P1', handoff_token: one.handoff_token };
    const added = (await plans.ledger(add, as(coordinator))) as Result;
    expect(added).toMatchObject({ existing: false, status: 'active' });
    expect(await plans.ledger({ ...add, request_id: rid() }, as(coordinator))).toMatchObject({ existing: true, entry_id: added.entry_id });
    await rejects(plans.ledger({ request_id: rid(), plan: ack.slug, action: 'delete', entry: added.entry_id, coordinator_token: token }, as(coordinator)), 'plan_ledger_no_delete');
    await rejects(plans.ledger({ request_id: rid(), plan: ack.slug, action: 'verify', entry: added.entry_id, expected_revision: 1, evidence: 'ls → none', coordinator_token: token }, as(coordinator)), 'plan_transition_invalid');
    await rejects(plans.ledger({ request_id: rid(), plan: ack.slug, action: 'mark_removed', entry: added.entry_id, expected_revision: 1, handoff_token: three.handoff_token }, as(coordinator)), 'plan_token_invalid');
    await plans.ledger({ request_id: rid(), plan: ack.slug, action: 'mark_removed', entry: added.entry_id, expected_revision: 1, handoff_token: one.handoff_token }, as(coordinator));
    await rejects(plans.ledger({ request_id: rid(), plan: ack.slug, action: 'verify', entry: added.entry_id, expected_revision: 2, evidence: 'ls → none', handoff_token: one.handoff_token }, as(coordinator)), 'plan_token_invalid');
    await rejects(plans.ledger({ request_id: rid(), plan: ack.slug, action: 'verify', entry: added.entry_id, expected_revision: 2, coordinator_token: token }, as(coordinator)), 'validation_failed');
    expect(await plans.ledger({ request_id: rid(), plan: ack.slug, action: 'verify', entry: added.entry_id, expected_revision: 2, evidence: 'ls /tmp/agents/x/wt → (none)', coordinator_token: token }, as(coordinator))).toMatchObject({ status: 'verified', object_revision: 3 });
    expect(await query('SELECT state FROM plan_ledger_entries WHERE plan_id = ?', [ack.plan_id])).toEqual([{ state: 'verified' }]);
  });

  // Feedback 04227e77: closing a long plan cost every finished merge request in full.
  it('reads the ledger filtered by state and compact, and unchanged without the options', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `ledger-read-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const write = async (args: Result) => (await plans.ledger({ request_id: rid(), plan: ack.slug, coordinator_token: token, ...args }, as(coordinator))) as Result;
    const ids: Record<string, string> = {};
    for (const name of ['active', 'removed', 'verified', 'kept'])
      ids[name] = (await write({ action: 'add', kind: 'dir', locator: `/tmp/agents/x/${name}`, host_id: 3, purpose: 'scratch', ...(name === 'active' ? { step: 'P1' } : {}) })).entry_id;
    for (const name of ['removed', 'verified']) await write({ action: 'mark_removed', entry: ids[name], expected_revision: 1 });
    await write({ action: 'verify', entry: ids.verified, expected_revision: 2, evidence: 'ls → none' });
    await write({ action: 'keep', entry: ids.kept, expected_revision: 1, reason_class: 'deliverable', text: 'the export' });

    const read = async (args: Result) => ((await plans.get({ plan: ack.slug, section: 'ledger', ...args }, as(null))) as Result).ledger as Result[];
    const states = (rows: Result[]) => rows.map((row) => row.state).sort();
    const full = await read({});
    expect(states(full)).toEqual(['active', 'kept', 'removed', 'verified']);
    for (const row of full)
      expect(Object.keys(row)).toEqual(['id', 'kind', 'locator', 'host_id', 'purpose', 'step_key', 'server_ref', 'origin', 'state', 'keep', 'verification', 'created_by', 'revision', 'created_at', 'updated_at']);
    expect(await read({ compact: false })).toEqual(full);
    expect(await read({ state: 'open' })).toEqual(full.filter((row) => row.state === 'active' || row.state === 'removed'));
    expect(states(await read({ state: 'kept' }))).toEqual(['kept']);
    expect(await read({ state: 'active', compact: true })).toEqual([
      { id: ids.active, kind: 'dir', locator: '/tmp/agents/x/active', host_id: 3, step_key: 'P1', state: 'active', revision: 1 },
    ]);
    // The compact form is enough to clear an entry.
    const [removed] = await read({ state: 'removed', compact: true });
    await write({ action: 'verify', entry: removed!.id, expected_revision: removed!.revision, evidence: 'ls → none' });
    expect(states(await read({ state: 'open', compact: true }))).toEqual(['active']);
    // Never ignored silently: another section refuses the options, the default one included.
    for (const args of [{ state: 'open' }, { section: 'full', compact: true }, { section: 'decisions', state: 'open' }])
      await rejects(plans.get({ plan: ack.slug, ...args }, as(null)), 'validation_failed');
  });

  it('gates completion on every blocker class, then archives into the final snapshot in one command', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, {
      slug: `complete-${randomUUID().slice(0, 8)}`,
      steps: [{ key: 'S1', title: 'Only step', goal: 'Do it' }, { key: 'S2', title: 'Skip', goal: 'Not needed' }],
      decisions: [{ key: 'D-1', title: 'Pick', question: 'Which?', options: [{ id: 'a', label: 'A' }] }],
    });
    const token = ack.coordinator_token as string;
    const complete = (revision: number, dry = false) => plans.complete({ request_id: rid(), plan: ack.slug, expected_revision: revision, coordinator_token: token, outcome: 'succeeded', summary: 'all done', changelog: { title: 'Plan done', body: 'Shipped.' }, dry_run: dry }, as(coordinator));
    const work = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'S1', action: 'handoff', label: 's1', coordinator_token: token }, as(coordinator))) as Result;
    const entry = (await plans.ledger({ request_id: rid(), plan: ack.slug, action: 'add', kind: 'branch', locator: 'c2/s1', purpose: 'work branch', handoff_token: work.handoff_token }, as(coordinator))) as Result;
    const blocked = await rejects(complete(1, true), 'plan_incomplete');
    expect(blocked.extra?.blockers).toEqual({
      steps: [{ step_key: 'S1', status: 'in_progress' }, { step_key: 'S2', status: 'pending' }],
      complaints: [],
      decisions: [{ decision_key: 'D-1', state: 'open' }],
      criteria: [{ id: 'C1' }],
      ledger: [{ id: entry.entry_id, kind: 'branch', locator: 'c2/s1', state: 'active' }],
    });
    expect((await rejects(complete(1), 'plan_incomplete')).extra).toEqual(blocked.extra);
    const review = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'S1', action: 'update', expected_revision: work.object_revision, status: 'review', result: { summary: 'ok', shas: ['1234567'] }, handoff_token: work.handoff_token }, as(coordinator))) as Result;
    await plans.review({ request_id: rid(), plan: ack.slug, step: 'S1', expected_revision: review.object_revision, verdict: 'reject', evidence: 'test missing', complaints: [{ text: 'add the test' }], coordinator_token: token }, as(coordinator));
    expect(((await rejects(complete(1, true), 'plan_incomplete')).extra?.blockers as Result).complaints).toEqual([{ complaint_key: 'C-1', step_key: 'S1' }]);
    const again = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'S1', action: 'handoff', label: 's1b', coordinator_token: token }, as(coordinator))) as Result;
    const second = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'S1', action: 'update', expected_revision: again.object_revision, status: 'review', result: { summary: 'ok+test', shas: ['89abcde'] }, handoff_token: again.handoff_token }, as(coordinator))) as Result;
    await plans.review({ request_id: rid(), plan: ack.slug, step: 'S1', expected_revision: second.object_revision, verdict: 'accept', evidence: 'test present', coordinator_token: token }, as(coordinator));
    await plans.complaint({ request_id: rid(), plan: ack.slug, action: 'resolve', complaint: 'C-1', expected_revision: 1, resolution: 'test added', coordinator_token: token }, as(coordinator));
    const s2 = snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'S2')!;
    await plans.step({ request_id: rid(), plan: ack.slug, step: 'S2', action: 'update', expected_revision: s2.revision, status: 'dropped', drop_reason: 'not needed', coordinator_token: token }, as(coordinator));
    const decided = (await plans.decision({ request_id: rid(), plan: ack.slug, action: 'decide', decision: 'D-1', expected_revision: 1, choice_id: 'a', reason: 'standing instruction', coordinator_token: token }, as(coordinator))) as Result;
    expect(decided.status).toBe('decided');
    const assessed = (await plans.update({ request_id: rid(), plan: ack.slug, expected_revision: 1, coordinator_token: token, criteria_assess: [{ id: 'C1', met: true, evidence: 'gate.sh main green' }] }, as(coordinator))) as Result;
    await plans.ledger({ request_id: rid(), plan: ack.slug, action: 'keep', entry: entry.entry_id, expected_revision: 1, reason_class: 'pending_merge', ref: 'c2/s1', text: 'merge pending at the coordinator', coordinator_token: token }, as(coordinator));
    const dry = (await complete(assessed.revision, true)) as Result;
    expect(dry).toMatchObject({ dry_run: true, status: 'completed' });
    expect(snapshot().table('plans').get(ack.plan_id)!.state).toBe('active');
    const done = (await complete(assessed.revision)) as Result;
    expect(done).toMatchObject({ status: 'completed', outcome: 'succeeded', changelog: 'appended', revision: assessed.revision + 1, replayed: false });
    const state = snapshot();
    expect(state.table('plans').get(ack.plan_id)).toMatchObject({ state: 'completed', outcome: 'succeeded', coordinatorTokenHash: null });
    for (const table of ['planSteps', 'planHandoffs', 'planComplaints', 'planDecisions', 'planLedgerEntries'] as const)
      expect(state.table(table).by('planId', ack.plan_id), table).toEqual([]);
    for (const table of ['plan_steps', 'plan_handoffs', 'plan_complaints', 'plan_decisions', 'plan_ledger_entries'])
      expect(await query(`SELECT id FROM ${table} WHERE plan_id = ?`, [ack.plan_id]), table).toEqual([]);
    const [final] = await query<{ snapshot: string; kind: string }>("SELECT snapshot, kind FROM plan_revisions WHERE plan_id = ? AND kind = 'final'", [ack.plan_id]);
    const frozen = JSON.parse(final!.snapshot) as Result;
    expect(frozen.ledger.map((row: Result) => [row.id, row.state])).toEqual([[entry.entry_id, 'kept']]);
    // The ledger options read the frozen view too.
    expect(await plans.get({ plan: ack.slug, section: 'ledger', state: 'open' }, as(null))).toMatchObject({ ledger: [] });
    expect(await plans.get({ plan: ack.slug, section: 'ledger', state: 'kept', compact: true }, as(null))).toMatchObject({ ledger: [{ id: entry.entry_id, state: 'kept', revision: 2 }] });
    expect(frozen.steps.map((row: Result) => [row.stepKey, row.status])).toEqual([['S1', 'accepted'], ['S2', 'dropped']]);
    expect(frozen.handoffs.every((row: Result) => row.tokenHash === '')).toBe(true);
    expect(JSON.stringify(frozen)).not.toContain('Verbatim');
    expect(await query('SELECT title FROM coord_project_changelog WHERE project_id = ?', [projectId])).toEqual([{ title: 'Plan done' }]);
    const read = (await plans.get({ plan: ack.slug, section: 'full' }, as(coordinator))) as Result;
    expect(read.steps.map((step: Result) => step.status)).toEqual(['accepted', 'dropped']);
    expect(read.report).toMatchObject({ outcome: 'succeeded', summary: 'all done' });
    await rejects(plans.journal({ request_id: rid(), plan: ack.slug, text: 'late', coordinator_token: token }, as(coordinator)), 'plan_state_invalid');
  });

  it('limits a review hand-off to plan_review and shows no token to a dry run', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `reviewer-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const preview = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', label: 'p1', dry_run: true, coordinator_token: token }, as(coordinator))) as Result;
    expect(preview).toMatchObject({ dry_run: true, handoff_token: null });
    expect(preview.brief).toContain('token=<dry-run>');
    const work = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', label: 'p1', coordinator_token: token }, as(coordinator))) as Result;
    const submitted = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: work.object_revision, status: 'review', result: { summary: 'r', shas: ['abcdef0'] }, handoff_token: work.handoff_token }, as(coordinator))) as Result;
    const review = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', purpose: 'review', label: 'p1-review', coordinator_token: token }, as(coordinator))) as Result;
    const reviewer = { handoff_token: review.handoff_token as string };
    await rejects(plans.journal({ request_id: rid(), plan: ack.slug, text: 'x', ...reviewer }, as(coordinator)), 'plan_token_invalid');
    await rejects(plans.check({ request_id: rid(), plan: ack.slug, step: 'P1', name: 'n', outcome: 'pass', ran_at: 'now', ...reviewer }, as(coordinator)), 'plan_token_invalid');
    await rejects(plans.ledger({ request_id: rid(), plan: ack.slug, action: 'add', kind: 'dir', locator: '/x', purpose: 'p', ...reviewer }, as(coordinator)), 'plan_token_invalid');
    const rejected = (await plans.review({ request_id: rid(), plan: ack.slug, step: 'P1', expected_revision: submitted.object_revision, verdict: 'reject', evidence: 'no test', complaints: [{ text: 'add a test' }], ...reviewer }, as(coordinator))) as Result;
    expect(rejected).toMatchObject({ status: 'reopened', independence: 'declared', complaints: ['C-1'] });
    expect(snapshot().table('planHandoffs').by('planId', ack.plan_id).map((row) => [row.purpose, row.state]).sort()).toEqual([['review', 'reported'], ['work', 'reported']]);
  });

  // Feedback 6d351fb3: a coordinator that did the work itself closes a step in two
  // calls, and the result still belongs to a token that is not the reviewer's.
  it('lets claim submit a result in the same call, reviewed by another token', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `solo-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const pending = snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'P1')!;
    const refused = await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: pending.revision, status: 'review', result: { summary: 'x', shas: ['abcdef1'] }, coordinator_token: token }, as(coordinator)), 'plan_transition_invalid');
    expect(refused.extra).toMatchObject({ allowed: ['blocked', 'dropped'], next_step: expect.stringContaining('action=claim') });
    expect((await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: pending.revision, status: 'in_progress', coordinator_token: token }, as(coordinator)), 'plan_transition_invalid')).extra).toMatchObject({ allowed: ['blocked', 'dropped'] });
    await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'claim', status: 'review' }, as(coordinator)), 'validation_failed');
    const submitted = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'claim', status: 'review', result: { summary: 'done alone', shas: ['abcdef1'] } }, as(coordinator))) as Result;
    expect(submitted).toMatchObject({ status: 'review', claim_token: expect.any(String) });
    await rejects(plans.review({ request_id: rid(), plan: ack.slug, step: 'P1', expected_revision: submitted.object_revision, verdict: 'accept', evidence: 'self', claim_token: submitted.claim_token }, as(coordinator)), 'plan_token_invalid');
    const accepted = (await plans.review({ request_id: rid(), plan: ack.slug, step: 'P1', expected_revision: submitted.object_revision, verdict: 'accept', evidence: 'diff read', coordinator_token: token }, as(coordinator))) as Result;
    expect(accepted).toMatchObject({ status: 'accepted', independence: 'declared' });
  });

  // Feedback f8a34d49: a plan whose steps were never maintained closes in two calls, not two per step.
  it('submits and reviews several steps in one call each, replayed under one request_id', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `several-${randomUUID().slice(0, 8)}`, decisions: [] });
    const token = ack.coordinator_token as string;
    const step = (key: string) => snapshot().table('planSteps').by('planId', ack.plan_id).find((row) => row.stepKey === key)!;
    const submit = {
      request_id: rid(), plan: ack.slug, action: 'claim', status: 'review',
      steps: [
        { step: 'P1', result: { summary: 'tables are in', shas: ['1111111'] } },
        { step: 'P2', result: { summary: 'tools are in', shas: ['2222222'] }, force: true },
        { step: 'P3', result: { summary: 'delivery is in', shas: ['3333333'] } },
      ],
    };
    const dry = (await plans.step({ ...submit, dry_run: true }, as(coordinator))) as Result;
    expect(dry).toMatchObject({ dry_run: true, object: 'steps', steps: [{ object_key: 'P1', status: 'review' }, { object_key: 'P2' }, { object_key: 'P3' }] });
    expect(step('P1').status).toBe('pending');
    const submitted = (await plans.step(submit, as(coordinator))) as Result;
    expect(submitted).toMatchObject({ plan_id: ack.plan_id, revision: 1, object: 'steps', status: 'active', replayed: false });
    expect(submitted.steps).toEqual(['P1', 'P2', 'P3'].map((key) => ({ object_key: key, object_revision: 2, status: 'review' })));
    expect(JSON.stringify(submitted)).not.toContain('claim_token');
    // Each result is its own step's and belongs to that step's claim.
    expect(['P1', 'P2', 'P3'].map((key) => step(key).result)).toMatchObject([
      { summary: 'tables are in', by: { token: { kind: 'claim', step_id: step('P1').id } } },
      { summary: 'tools are in', by: { token: { kind: 'claim', step_id: step('P2').id } } },
      { summary: 'delivery is in', by: { token: { kind: 'claim', step_id: step('P3').id } } },
    ]);
    const lines = (await query<{ text: string }>('SELECT text FROM plan_journal WHERE plan_id = ? ORDER BY seq', [ack.plan_id])).map((row) => row.text);
    expect(lines).toHaveLength(8); // created, two per step, and the forced start of P2
    expect(lines).toContain('forced start of P2 while waiting on P1');
    expect(await plans.step(submit, as(coordinator))).toEqual({ ...submitted, replayed: true });
    await rejects(plans.step({ ...submit, steps: submit.steps.slice(0, 2) }, as(coordinator)), 'command_id_conflict');

    const review = {
      request_id: rid(), plan: ack.slug, coordinator_token: token,
      steps: [
        { step: 'P1', expected_revision: 2, verdict: 'accept', evidence: 'migration read' },
        { step: 'P2', expected_revision: 2, verdict: 'accept', evidence: 'tools/list read' },
        { step: 'P3', expected_revision: 2, verdict: 'reject', evidence: 'no test', complaints: [{ text: 'add a test' }] },
      ],
    };
    const reviewed = (await plans.review(review, as(coordinator))) as Result;
    expect(reviewed).toMatchObject({ object: 'steps', replayed: false, revision: 1 });
    expect(reviewed.steps).toEqual([
      { object_key: 'P1', object_revision: 3, status: 'accepted', independence: 'declared', complaints: [] },
      { object_key: 'P2', object_revision: 3, status: 'accepted', independence: 'declared', complaints: [] },
      { object_key: 'P3', object_revision: 3, status: 'reopened', independence: 'declared', complaints: ['C-1'] },
    ]);
    expect(await plans.review(review, as(coordinator))).toEqual({ ...reviewed, replayed: true });
    expect(await query("SELECT step_key, status, JSON_UNQUOTE(JSON_EXTRACT(acceptance, '$.evidence')) AS evidence FROM plan_steps WHERE plan_id = ? ORDER BY position", [ack.plan_id])).toEqual([
      { step_key: 'P1', status: 'accepted', evidence: 'migration read' },
      { step_key: 'P2', status: 'accepted', evidence: 'tools/list read' },
      { step_key: 'P3', status: 'reopened', evidence: 'no test' },
    ]);
  });

  it('writes nothing when one entry is refused, names it, and keeps every review rule per step', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, {
      slug: `several-refused-${randomUUID().slice(0, 8)}`, decisions: [],
      steps: [
        { key: 'P1', title: 'One', goal: 'One' }, { key: 'P2', title: 'Two', goal: 'Two', depends_on: ['P1'] },
        { key: 'P3', title: 'Three', goal: 'Three' }, { key: 'P4', title: 'Four', goal: 'Four', kind: 'credentials' },
      ],
    });
    const token = ack.coordinator_token as string;
    // The plan as SQL and owner RAM hold it, without the detach stamp of the synthetic coordinator.
    const state = async () => ({
      steps: await query('SELECT step_key, status, revision, claim_token_hash, result, acceptance FROM plan_steps WHERE plan_id = ? ORDER BY position', [ack.plan_id]),
      journal: await query('SELECT seq, text FROM plan_journal WHERE plan_id = ? ORDER BY seq', [ack.plan_id]),
      handoffs: await query('SELECT id, state FROM plan_handoffs WHERE plan_id = ?', [ack.plan_id]),
      complaints: await query('SELECT id FROM plan_complaints WHERE plan_id = ?', [ack.plan_id]),
      ram: snapshot().table('planSteps').by('planId', ack.plan_id).map((row) => `${row.stepKey} ${row.status} ${row.revision}`).sort(),
      seq: snapshot().table('plans').get(ack.plan_id)!.journalSeq,
    });
    const refused = async (promise: () => Promise<unknown>, code: string, entry: { index: number; step_key: string }) => {
      const before = await state();
      const error = await rejects(promise(), code);
      expect(error.extra?.entry).toEqual(entry);
      expect((error as unknown as Error).message).toMatch(new RegExp(`^steps\\.${entry.index} \\(${entry.step_key}\\): `));
      expect(await state()).toEqual(before);
      return error;
    };
    const result = (summary: string) => ({ summary, shas: ['abcdef1'] });
    const submit = (steps: Result[], extra: Result = {}) => ({ request_id: rid(), plan: ack.slug, action: 'claim', status: 'review', steps, ...extra });
    // P2 waits on P1, which this call only brings to review: no weaker than two calls.
    const waiting = submit([{ step: 'P1', result: result('one') }, { step: 'P2', result: result('two') }]);
    const notReady = await refused(() => plans.step(waiting, as(coordinator)), 'plan_step_not_ready', { index: 1, step_key: 'P2' });
    expect(notReady.extra).toMatchObject({ waiting_on: { steps: ['P1'], decisions: [] } });
    expect((await refused(() => plans.step({ ...waiting, dry_run: true }, as(coordinator)), 'plan_step_not_ready', { index: 1, step_key: 'P2' })).extra).toEqual(notReady.extra);
    await refused(() => plans.step(submit([{ step: 'P1', result: result('one') }, { step: 'P9', result: result('?') }]), as(coordinator)), 'plan_step_not_found', { index: 1, step_key: 'P9' });
    await rejects(plans.step({ ...waiting, action: 'update' }, as(coordinator)), 'validation_failed');
    // The refused request_id was not consumed. P3 is then submitted with the coordinator token itself.
    await plans.step({ ...waiting, steps: [{ step: 'P1', result: result('one') }, { step: 'P2', result: result('two'), force: true }, { step: 'P4', result: result('four') }] }, as(coordinator));
    const claim = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P3', action: 'claim' }, as(coordinator))) as Result;
    await plans.step({ request_id: rid(), plan: ack.slug, step: 'P3', action: 'update', expected_revision: claim.object_revision, status: 'review', result: result('three'), coordinator_token: token }, as(coordinator));

    const entry = (step: string, expected_revision = 2) => ({ step, expected_revision, verdict: 'accept', evidence: `${step} read` });
    const review = (steps: Result[], extra: Result = { coordinator_token: token }) => ({ request_id: rid(), plan: ack.slug, steps, ...extra });
    // The token that submitted a result cannot review it, whichever entries stand around it.
    await refused(() => plans.review(review([entry('P1'), entry('P3', 3), entry('P2')]), as(coordinator)), 'plan_token_invalid', { index: 1, step_key: 'P3' });
    await refused(() => plans.review(review([entry('P1'), entry('P4')]), as(coordinator)), 'plan_review_independence', { index: 1, step_key: 'P4' });
    const stale = await refused(() => plans.review(review([{ ...entry('P1'), verdict: 'reject', complaints: [{ text: 'x' }] }, entry('P2', 7)]), as(coordinator)), 'plan_revision_conflict', { index: 1, step_key: 'P2' });
    expect(stale.extra?.current).toEqual({ step_key: 'P2', status: 'review', revision: 2 });
    // A review hand-off covers one step; a claim token never reviews.
    const reviewer = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', purpose: 'review', label: 'p1-review', coordinator_token: token }, as(coordinator))) as Result;
    const before = await state();
    await rejects(plans.review(review([entry('P1'), entry('P2')], { handoff_token: reviewer.handoff_token }), as(coordinator)), 'plan_token_required');
    await rejects(plans.review(review([entry('P1')], { claim_token: claim.claim_token }), as(coordinator)), 'plan_token_required');
    expect(await state()).toEqual(before);
    expect(await plans.review(review([entry('P1'), entry('P2')]), as(coordinator))).toMatchObject({ steps: [{ status: 'accepted' }, { status: 'accepted' }] });
  });

  it('revokes an earlier claim when the coordinator hands the reopened step to a subagent', async () => {
    const coordinator = agent();
    const helper = agent();
    const ack = await create(coordinator, { slug: `reclaim-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const claim = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'claim' }, as(helper))) as Result;
    const submitted = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: claim.object_revision, status: 'review', result: { summary: 'v1', shas: ['1111111'] }, claim_token: claim.claim_token }, as(helper))) as Result;
    const rejected = (await plans.review({ request_id: rid(), plan: ack.slug, step: 'P1', expected_revision: submitted.object_revision, verdict: 'reject', evidence: 'wrong', coordinator_token: token }, as(coordinator))) as Result;
    expect(rejected.status).toBe('reopened');
    const handoff = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', label: 'redo', coordinator_token: token }, as(coordinator))) as Result;
    await rejects(plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'update', expected_revision: handoff.object_revision, branch: 'stale', claim_token: claim.claim_token }, as(helper)), 'plan_token_invalid');
    await rejects(plans.journal({ request_id: rid(), plan: ack.slug, text: 'stale', claim_token: claim.claim_token }, as(helper)), 'plan_token_invalid');
    expect(snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'P1')).toMatchObject({ assigneeAddressId: null, claimTokenHash: null, status: 'in_progress' });
  });

  // Feedback 8fb41403: the submitting token ends with the submission, so a refused
  // correction names reject and claim, never plan_coordinate.
  it('says how to correct a result in review instead of sending the coordinator to plan_coordinate', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `correct-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const base = () => ({ request_id: rid(), plan: ack.slug, step: 'P1' });
    const result = (summary: string) => ({ summary, shas: ['abcdef1'] });
    const current = () => snapshot().table('planSteps').by('planId', ack.plan_id).find((step) => step.stepKey === 'P1')!;
    const submitted = (await plans.step({ ...base(), action: 'claim', status: 'review', result: result('wrong') }, as(coordinator))) as Result;
    const { claim_token } = submitted;
    const correction = { action: 'update', expected_revision: submitted.object_revision, status: 'review', result: result('right') };

    // Every write that takes the ended token gets the same answer, dry or real.
    for (const refused of [
      () => plans.step({ ...base(), ...correction, claim_token }, as(coordinator)),
      () => plans.step({ ...base(), ...correction, claim_token, dry_run: true }, as(coordinator)),
      () => plans.step({ ...base(), action: 'release', expected_revision: submitted.object_revision, claim_token }, as(coordinator)),
      () => plans.check({ ...base(), name: 'unit', outcome: 'pass', ran_at: 'now', claim_token }, as(coordinator)),
      () => plans.journal({ request_id: rid(), plan: ack.slug, text: 'x', claim_token }, as(coordinator)),
      () => plans.ledger({ request_id: rid(), plan: ack.slug, action: 'add', kind: 'dir', locator: '/x', purpose: 'p', claim_token }, as(coordinator)),
    ]) {
      const error = await rejects(refused(), 'plan_step_in_review');
      expect(error.extra).toMatchObject({ current: { step_key: 'P1', status: 'review', revision: submitted.object_revision }, next_step: expect.stringMatching(/verdict=reject.*action=claim/) });
      expect(error.extra!.next_step).not.toContain('plan_coordinate');
    }
    // Another address learns nothing from a claim token that is not its own.
    await rejects(plans.step({ ...base(), ...correction, claim_token }, as(agent())), 'plan_token_invalid');
    // The coordinator token holds, but it cannot replace the result under the reviewer either.
    for (const refused of [
      () => plans.step({ ...base(), ...correction, coordinator_token: token }, as(coordinator)),
      () => plans.step({ ...base(), action: 'claim', status: 'review', result: result('right') }, as(coordinator)),
      () => plans.step({ ...base(), action: 'handoff', label: 'redo', coordinator_token: token }, as(coordinator)),
    ])
      expect((await rejects(refused(), 'plan_transition_invalid')).extra).toMatchObject({ from: 'review', next_step: expect.stringContaining('verdict=reject') });
    expect(current()).toMatchObject({ status: 'review', revision: submitted.object_revision, result: { summary: 'wrong' } });

    // The way it names works, and the submitting token never becomes a reviewer.
    const self = await rejects(plans.review({ ...base(), expected_revision: submitted.object_revision, verdict: 'reject', evidence: 'x', claim_token }, as(coordinator)), 'plan_token_invalid');
    expect(self.extra!.next_step).toContain('purpose=review');
    await plans.review({ ...base(), expected_revision: submitted.object_revision, verdict: 'reject', evidence: 'a false statement', coordinator_token: token }, as(coordinator));
    expect(await plans.step({ ...base(), action: 'claim', status: 'review', result: result('right') }, as(coordinator))).toMatchObject({ status: 'review' });
    expect(current()).toMatchObject({ result: { summary: 'right' } });
  });

  it('names the same way to a reported hand-off, and a review hand-off for a result of the coordinator token', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `correct-sub-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const base = () => ({ request_id: rid(), plan: ack.slug, step: 'P1' });
    const handoff = async (extra: Result) => (await plans.step({ ...base(), action: 'handoff', coordinator_token: token, ...extra }, as(coordinator))) as Result;
    const submit = async (revision: number, credential: Result) => (await plans.step({ ...base(), action: 'update', expected_revision: revision, status: 'review', result: { summary: 'r', shas: ['abcdef1'] }, ...credential }, as(coordinator))) as Result;
    const work = await handoff({ label: 'one' });
    const first = await submit(work.object_revision, { handoff_token: work.handoff_token });
    await rejects(submit(first.object_revision, { handoff_token: work.handoff_token }), 'plan_step_in_review');
    const rejected = (await plans.review({ ...base(), expected_revision: first.object_revision, verdict: 'reject', evidence: 'wrong', coordinator_token: token }, as(coordinator))) as Result;
    // Out of review the ended token is just an ended token again.
    await rejects(submit(rejected.object_revision, { handoff_token: work.handoff_token }), 'plan_token_invalid');

    const again = await handoff({ label: 'two' });
    const second = await submit(again.object_revision, { coordinator_token: token });
    const reject = { ...base(), expected_revision: second.object_revision, verdict: 'reject', evidence: 'wrong' };
    const own = await rejects(plans.review({ ...reject, coordinator_token: token }, as(coordinator)), 'plan_token_invalid');
    expect(own.extra!.next_step).toContain('purpose=review');
    const reviewer = await handoff({ label: 'reviewer', purpose: 'review' });
    expect(await plans.review({ ...reject, request_id: rid(), handoff_token: reviewer.handoff_token }, as(coordinator))).toMatchObject({ status: 'reopened' });
  });

  it('shows the verbatim order only to participants (D18)', async () => {
    const coordinator = agent();
    const requester = agent();
    const ack = await create(coordinator, { slug: `order-${randomUUID().slice(0, 8)}`, requester: { kind: 'agent', id: requester.addressId, display: 'Vivien' } });
    const base = async (caller: PlanCaller | null) => ((await plans.get({ plan: ack.slug, section: 'base' }, as(caller))) as Result).base as Result;
    expect(await base(coordinator)).toMatchObject({ order: 'Bring 1.0.0 out. Verbatim operator prose.', order_visible: true });
    expect(await base(requester)).toMatchObject({ order_visible: true });
    for (const outsider of [agent(), null]) {
      const view = await base(outsider);
      expect(view).not.toHaveProperty('order');
      expect(view).toMatchObject({ order_visible: false, order_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
    const claim = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'claim' }, as(requester))) as Result;
    expect(claim.claim_token).toBeTruthy();
    const helper = agent();
    await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'release', expected_revision: claim.object_revision, claim_token: claim.claim_token }, as(requester));
    const helped = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'claim' }, as(helper))) as Result;
    expect(await base(helper)).toMatchObject({ order_visible: true });
    expect(helped.claim_generation).toBe(2);
  });

  it('rebuilds an open plan identically after an owner restart', async () => {
    const coordinator = agent();
    const ack = await create(coordinator, { slug: `restart-${randomUUID().slice(0, 8)}` });
    const token = ack.coordinator_token as string;
    const work = (await plans.step({ request_id: rid(), plan: ack.slug, step: 'P1', action: 'handoff', label: 'p1', coordinator_token: token }, as(coordinator))) as Result;
    await plans.check({ request_id: rid(), plan: ack.slug, step: 'P1', name: 'unit', outcome: 'pass', ran_at: new Date().toISOString(), handoff_token: work.handoff_token }, as(coordinator));
    await plans.ledger({ request_id: rid(), plan: ack.slug, action: 'add', kind: 'dir', locator: '/tmp/restart', purpose: 'scratch', handoff_token: work.handoff_token }, as(coordinator));
    await plans.complaint({ request_id: rid(), plan: ack.slug, action: 'open', step: 'P2', text: 'note', coordinator_token: token }, as(coordinator));
    const rows = () => {
      const state = snapshot();
      return JSON.parse(JSON.stringify({
        plan: state.table('plans').get(ack.plan_id),
        ...Object.fromEntries((['planSteps', 'planHandoffs', 'planComplaints', 'planDecisions', 'planLedgerEntries'] as const).map((table) => [table, [...state.table(table).by('planId', ack.plan_id)].sort((a, b) => a.id.localeCompare(b.id))])),
      })) as Result;
    };
    const before = rows();
    await plane.close();
    const db = drizzle(pool, { schema, mode: 'default' });
    plane = await createOwnedControlPlane({ pool, handle: db, env: { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring, error(err) { throw err; } });
    plans = new PlansService({ db: db as never, keyring, publicBaseUrl: 'https://orchestrator.test' });
    expect(rows()).toEqual(before);
    expect(await plans.journal({ request_id: rid(), plan: ack.slug, text: 'after restart', handoff_token: work.handoff_token }, as(coordinator))).toMatchObject({ replayed: false });
  });
});
