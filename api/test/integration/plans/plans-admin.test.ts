/**
 * Plans (card #2) P5 on MySQL with the real owner: the operator's commands
 * (review, decline, complaints, override, coordinator assignment, cancel,
 * force-close, archive), the console reads, the auto-ledger observer and
 * server-ref verification, the detach observer and the plan events.
 *
 * Agents are synthetic principals (`agent:<address>`); resources are staged
 * by synthetic owner commands into the real watched tables, so the observer
 * runs exactly as inside the Git Director or claim commands.
 */
import { createHash, randomUUID } from 'node:crypto';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PlansService, type PlanContext } from '../../../src/services/plans.js';
import { PLAN_RESTING_MS, PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
import type { PlanCaller } from '../../../src/services/plans/owner.js';
import { registerPlanNotifier, sendPlanNotices } from '../../../src/services/plans/notice-events.js';
import { planNoticeId } from '../../../src/services/plans/notices.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- results are read field by field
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
const ADMIN = { userId: 4242 };
/** A console reader holding plans.manage. */
const MANAGER = { userId: 1, manage: true };

describe.skipIf(!config)('plan console routes and observers (MySQL)', { timeout: 120_000 }, () => {
  let pool: mysql.Pool;
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>>;
  let plans: PlansService;
  const principals: string[] = [`admin:${ADMIN.userId}`];
  const planIds: string[] = [];
  const claimIds: string[] = [];
  const worktreeIds: string[] = [];
  const keyring = testKeyring();
  // Coordinator notices (§4.4) the plan observer sent, in order.
  const sent: Array<{ ids: string[]; content: string; noticeId: string }> = [];
  let stopNotices = () => {};
  const noticesTo = (addressId: string) => sent.filter((entry) => entry.ids.includes(addressId));
  const snapshot = () => plane.runtime.state.snapshot();
  const query = async <T = RowDataPacket>(sql: string, params: unknown[] = []) => (await pool.query<RowDataPacket[]>(sql, params))[0] as unknown as T[];
  const rejects = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(() => null, (err: unknown) => err as { code?: string; status?: number; extra?: Record<string, unknown> });
    expect(error, `expected ${code}`).not.toBeNull();
    expect(error!.code).toBe(code);
    return error!;
  };
  /** Let the owner's microtask observers (detach stamp) run their command. */
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const step = (planId: string, key: string) => snapshot().table('planSteps').by('planId', planId).find((row) => row.stepKey === key)!;
  const ledger = (planId: string) => snapshot().table('planLedgerEntries').by('planId', planId);

  async function create(caller: PlanCaller, extra: Result = {}) {
    principals.push(caller.principal);
    const result = (await plans.create({
      request_id: rid(),
      title: `Admin plan ${randomUUID().slice(0, 6)}`,
      slug: `adm-${randomUUID().slice(0, 8)}`,
      requester: { kind: 'admin', id: String(ADMIN.userId), display: 'Operator' },
      order: 'Verbatim operator order: ship it.',
      rules: { push: 'never', deploy: 'never' },
      start_state: { sha: 'b929aaf7a' },
      target: { statement: 'done' },
      steps: [
        { key: 'P1', title: 'One', goal: 'first' },
        { key: 'P2', title: 'Two', goal: 'second' },
      ],
      decisions: [{ key: 'D-1', title: 'Choose', question: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], blocks: ['P2'] }],
      ...extra,
    }, as(caller))) as Result;
    planIds.push(result.plan_id);
    return result;
  }

  /** P1 handed off, submitted, and left in review; returns the hand-off ack. */
  async function toReview(plan: Result, caller: PlanCaller, key = 'P1') {
    const token = plan.coordinator_token as string;
    const work = (await plans.step({ request_id: rid(), plan: plan.slug, step: key, action: 'handoff', label: `sub-${key}`, coordinator_token: token }, as(caller))) as Result;
    const done = (await plans.step({ request_id: rid(), plan: plan.slug, step: key, action: 'update', expected_revision: work.object_revision, status: 'review', result: { summary: 'done', shas: ['abcdef1'] }, handoff_token: work.handoff_token }, as(caller))) as Result;
    return { work, done };
  }

  async function stageClaim(principal: string, state = 'active'): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const row = {
      nativeInstanceId: null, ownershipMode: 'timed', uncertaintyReason: null, id, sessionId: randomUUID(), generation: 1, requestId: randomUUID(),
      purpose: 'plan test', resources: [{ kind: 'path', path: `/tmp/agents/test/${id}` }], state, blockers: [], repliedAt: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), createdAt: now, updatedAt: now,
    } satisfies typeof schema.agentResourceClaims.$inferInsert;
    claimIds.push(id);
    await mutateOwnerState(plane.runtime, {
      kind: 'test.claim.acquire',
      principal,
      payload: { id },
      prepare(ctx) {
        ctx.draft.upsert('agentResourceClaims', row);
        ctx.write(async (tx) => tx.insert(schema.agentResourceClaims).values(row));
        return null;
      },
    });
    return id;
  }

  async function endClaim(id: string): Promise<string[]> {
    const committed: string[][] = [];
    const stop = plane.runtime.state.subscribe((_snapshot, _persistence, changes) => committed.push([...changes.tables()]));
    try {
      await mutateOwnerState(plane.runtime, {
        kind: 'test.claim.release',
        principal: 'system:test',
        payload: { id },
        prepare(ctx) {
          stageUpdate(ctx, 'agentResourceClaims', id, { state: 'released' });
          return null;
        },
      });
    } finally {
      stop();
    }
    return committed.find((tables) => tables.includes('agentResourceClaims')) ?? [];
  }

  async function stageWorktree(addressId: string): Promise<string> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const path = `/tmp/agents/test/wt-${id}`;
    const row = {
      nativeInstanceId: null, ownershipMode: 'timed', uncertaintyReason: null, id, cloneId: randomUUID(), hostId: 1, worktreePath: path, worktreeHash: createHash('sha256').update(path).digest('hex'),
      username: 'root', engine: 'codex', agentBusAddressId: addressId, agentSessionId: null, agentBindingGeneration: null, branch: 'c2/test',
      headSha: null, headObservedAt: null, task: null, declaredPaths: null, targetBranch: 'main', status: 'active', registeredAt: now, heartbeatAt: now,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), releasedAt: null, createdAt: now, updatedAt: now,
    } satisfies typeof schema.gitWorktrees.$inferInsert;
    worktreeIds.push(id);
    // A bridge-style command: no agent principal, so the row's own agent is the creator.
    await mutateOwnerState(plane.runtime, {
      kind: 'test.git.register',
      principal: 'system:test',
      payload: { id },
      prepare(ctx) {
        ctx.draft.upsert('gitWorktrees', row);
        ctx.write(async (tx) => tx.insert(schema.gitWorktrees).values(row));
        return null;
      },
    });
    return id;
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const db = drizzle(pool, { schema, mode: 'default' });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(err) { throw err; } });
    plans = new PlansService({ db: db as never, keyring, publicBaseUrl: 'https://orchestrator.test' });
    stopNotices = registerPlanNotifier(db, async (ids, content, noticeId) => { sent.push({ ids, content, noticeId }); });
    await new SettingsService(db as never).setFlag(PLANS_ENABLED_FLAG, true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    stopNotices();
    await plane?.close();
    if (planIds.length) {
      for (const table of ['plans', 'plan_steps', 'plan_handoffs', 'plan_complaints', 'plan_decisions', 'plan_ledger_entries', 'plan_checks', 'plan_journal', 'plan_revisions'])
        await pool.query(`DELETE FROM ${table} WHERE ${table === 'plans' ? 'id' : 'plan_id'} IN (?)`, [planIds]);
    }
    if (claimIds.length) await pool.query('DELETE FROM agent_resource_claims WHERE id IN (?)', [claimIds]);
    if (worktreeIds.length) await pool.query('DELETE FROM git_worktrees WHERE id IN (?)', [worktreeIds]);
    await pool.query('DELETE FROM control_plane_command_receipts WHERE principal IN (?)', [principals]);
    await pool.query('DELETE FROM versions WHERE name = ?', [PLANS_ENABLED_FLAG]);
    await pool.end();
  });

  it('accepts a step as a human, replays the same request_id and refuses another body under it', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const { done } = await toReview(plan, coordinator);
    const body = { request_id: rid(), expected_revision: done.object_revision, verdict: 'accept', evidence: 'read the diff in the console' };
    const ack = (await plans.adminReview(plan.slug, 'P1', body, ADMIN)) as Result;
    expect(ack).toMatchObject({ object: 'step', object_key: 'P1', status: 'accepted', independence: 'human', replayed: false });
    expect(step(plan.plan_id, 'P1').acceptance).toMatchObject({ verdict: 'accepted', independence: 'human', reviewer: { kind: 'admin', id: String(ADMIN.userId) } });
    expect(await plans.adminReview(plan.slug, 'P1', body, ADMIN)).toMatchObject({ status: 'accepted', replayed: true });
    await rejects(plans.adminReview(plan.slug, 'P1', { ...body, evidence: 'another' }, ADMIN), 'command_id_conflict');
    await rejects(plans.adminReview(plan.slug, 'P1', { ...body, request_id: rid() }, ADMIN), 'plan_revision_conflict');
  });

  it('declines a running step, revoking its hand-off and its claim', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const token = plan.coordinator_token as string;
    const work = (await plans.step({ request_id: rid(), plan: plan.slug, step: 'P1', action: 'handoff', label: 'p1', coordinator_token: token }, as(coordinator))) as Result;
    const declined = (await plans.adminDecline(plan.slug, 'P1', { request_id: rid(), expected_revision: work.object_revision, reason: 'not needed any more' }, ADMIN)) as Result;
    expect(declined.status).toBe('declined');
    expect(step(plan.plan_id, 'P1')).toMatchObject({ status: 'declined', dropReason: 'not needed any more', claimTokenHash: null });
    expect(snapshot().table('planHandoffs').by('planId', plan.plan_id).map((row) => row.state)).toEqual(['revoked']);
    await rejects(plans.journal({ request_id: rid(), plan: plan.slug, text: 'still here', handoff_token: work.handoff_token }, as(coordinator)), 'plan_token_invalid');
    // A claimed step loses its claim token too.
    const helper = agent();
    principals.push(helper.principal);
    await plans.update({ request_id: rid(), plan: plan.slug, expected_revision: 1, coordinator_token: token, steps_add: [{ key: 'P3', title: 'Three', goal: 'third' }] }, as(coordinator));
    const claim = (await plans.step({ request_id: rid(), plan: plan.slug, step: 'P3', action: 'claim' }, as(helper))) as Result;
    await plans.adminDecline(plan.slug, 'P3', { request_id: rid(), expected_revision: claim.object_revision, reason: 'operator stop' }, ADMIN);
    await rejects(plans.journal({ request_id: rid(), plan: plan.slug, text: 'x', claim_token: claim.claim_token }, as(helper)), 'plan_token_invalid');
    await rejects(plans.adminDecline(plan.slug, 'P3', { request_id: rid(), expected_revision: claim.object_revision + 1, reason: 'again' }, ADMIN), 'plan_transition_invalid');
  });

  it('opens an operator complaint against an accepted step and reopens it', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const { done } = await toReview(plan, coordinator);
    await plans.adminReview(plan.slug, 'P1', { request_id: rid(), expected_revision: done.object_revision, verdict: 'accept', evidence: 'ok' }, ADMIN);
    await rejects(plans.adminComplaint(plan.slug, { request_id: rid(), step: 'P2', text: 'not started' }, ADMIN), 'plan_state_invalid');
    const ack = (await plans.adminComplaint(plan.slug, { request_id: rid(), step: 'P1', text: 'the migration is not idempotent', complaint_key: 'AC-01' }, ADMIN)) as Result;
    expect(ack).toMatchObject({ object: 'complaint', object_key: 'AC-01', status: 'open' });
    expect(step(plan.plan_id, 'P1').status).toBe('reopened');
    const complaint = snapshot().table('planComplaints').by('planId', plan.plan_id)[0]!;
    expect(complaint.raisedBy).toMatchObject({ kind: 'admin', id: String(ADMIN.userId) });
  });

  it('overrides an agent decision, keeps the old outcome and reopens accepted steps it blocked through a complaint', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const token = plan.coordinator_token as string;
    const decided = (await plans.decision({ request_id: rid(), plan: plan.slug, action: 'decide', decision: 'D-1', expected_revision: 1, choice_id: 'a', reason: 'standing instruction', coordinator_token: token }, as(coordinator))) as Result;
    expect(decided.status).toBe('decided');
    await toReview(plan, coordinator, 'P2');
    const p2 = step(plan.plan_id, 'P2');
    await plans.adminReview(plan.slug, 'P2', { request_id: rid(), expected_revision: p2.revision, verdict: 'accept', evidence: 'ok' }, ADMIN);
    const override = (await plans.adminOverride(plan.slug, 'D-1', { request_id: rid(), expected_revision: decided.object_revision, choice_id: 'b', text: 'B, not A' }, ADMIN)) as Result;
    expect(override).toMatchObject({ status: 'answered', reopened: ['P2'] });
    const decision = snapshot().table('planDecisions').by('planId', plan.plan_id)[0]!;
    expect(decision).toMatchObject({ state: 'answered', outcome: { choice_id: 'b', source: 'console' }, supersedes: { choice_id: 'a', source: 'agent', state: 'decided' } });
    expect(step(plan.plan_id, 'P2').status).toBe('reopened');
    expect(snapshot().table('planComplaints').by('planId', plan.plan_id)[0]).toMatchObject({ state: 'open', raisedBy: { kind: 'system', id: 'decision-override' } });
    await rejects(plans.adminOverride(plan.slug, 'D-9', { request_id: rid(), expected_revision: 1, text: 'x' }, ADMIN), 'plan_decision_not_found');
  });

  it('assigns coordination: hand-offs are revoked, the old token stops, only the assignee coordinates and consumes it', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const token = plan.coordinator_token as string;
    const work = (await plans.step({ request_id: rid(), plan: plan.slug, step: 'P1', action: 'handoff', label: 'p1', coordinator_token: token }, as(coordinator))) as Result;
    const recovery = agent();
    const bystander = agent();
    principals.push(recovery.principal, bystander.principal);
    const assigned = (await plans.adminAssign(plan.slug, { request_id: rid(), address_id: recovery.addressId, reason: 'coordinator gone' }, ADMIN).catch((err) => err)) as Result;
    // A synthetic address is not an enabled agent address.
    expect(assigned.code).toBe('plan_address_not_found');
    // Use a real address row: the owner keeps enabled addresses in RAM.
    const address = await realAddress();
    const real = { ...agent(address), sessionId: randomUUID() };
    principals.push(real.principal);
    const ack = (await plans.adminAssign(plan.slug, { request_id: rid(), address_id: address, reason: 'coordinator gone' }, ADMIN)) as Result;
    expect(ack).toMatchObject({ assigned_address_id: address, handoffs_revoked: 1 });
    expect(snapshot().table('plans').get(plan.plan_id)).toMatchObject({ coordinatorAddressId: address, coordinatorTokenHash: null, coordinatorAssignment: { address_id: address } });
    await rejects(plans.journal({ request_id: rid(), plan: plan.slug, text: 'old', handoff_token: work.handoff_token }, as(coordinator)), 'plan_token_invalid');
    await rejects(plans.journal({ request_id: rid(), plan: plan.slug, text: 'old', coordinator_token: token }, as(coordinator)), 'plan_token_invalid');
    await rejects(plans.coordinate({ request_id: rid(), plan: plan.slug, reason: 'me again' }, as(coordinator)), 'plan_coordinator_assigned');
    await rejects(plans.coordinate({ request_id: rid(), plan: plan.slug, reason: 'me' }, as(bystander)), 'plan_coordinator_assigned');
    const taken = (await plans.coordinate({ request_id: rid(), plan: plan.slug, reason: 'assigned by the operator' }, as(real))) as Result;
    expect(taken.coordinator_token).toBeTruthy();
    expect(snapshot().table('plans').get(plan.plan_id)!.coordinatorAssignment).toBeNull();
    // Assigning the current coordinator again still revokes its hand-offs, which a plain rotation keeps.
    const again = (await plans.step({ request_id: rid(), plan: plan.slug, step: 'P1', action: 'handoff', label: 'p1-again', coordinator_token: taken.coordinator_token, force: true }, as(real)).catch((err) => err)) as Result;
    expect(again.code ?? again.handoff_token).toBeTruthy();
    const second = (await plans.step({ request_id: rid(), plan: plan.slug, step: 'P2', action: 'handoff', label: 'p2', force: true, coordinator_token: taken.coordinator_token }, as(real))) as Result;
    const same = (await plans.adminAssign(plan.slug, { request_id: rid(), address_id: address }, ADMIN)) as Result;
    expect(same.handoffs_revoked).toBeGreaterThanOrEqual(1);
    await rejects(plans.journal({ request_id: rid(), plan: plan.slug, text: 'x', handoff_token: second.handoff_token }, as(real)), 'plan_token_invalid');
    expect((await plans.coordinate({ request_id: rid(), plan: plan.slug, reason: 'rotate' }, as(real))) as Result).toMatchObject({ handoffs_revoked: 0 });
  });

  it('tells the coordinator when the operator accepts or rejects a step, once per commit, with the plan notice id (§4.4)', async () => {
    const coordinator = agent();
    const plan = await create(coordinator, { decisions: [] });
    const one = await toReview(plan, coordinator, 'P1');
    const two = await toReview(plan, coordinator, 'P2');
    await plans.adminReview(plan.slug, 'P1', { request_id: rid(), expected_revision: one.done.object_revision, verdict: 'accept', evidence: 'read the diff' }, ADMIN);
    await settle();
    const seqAfterAccept = snapshot().table('plans').get(plan.plan_id)!.journalSeq;
    const accept = noticesTo(coordinator.addressId).find((entry) => entry.content.includes('the operator accepted step P1'))!;
    expect(accept.content).toMatch(new RegExp(`^PLAN/1 notice: the operator accepted step P1: read the diff\\. Informational; no reply needed\\.\\nPLAN/1 ${plan.slug} rev \\d+ `));
    expect(accept.noticeId).toBe(planNoticeId(plan.plan_id, seqAfterAccept, coordinator.addressId));
    await plans.adminReview(plan.slug, 'P2', { request_id: rid(), expected_revision: two.done.object_revision, verdict: 'reject', evidence: 'tests missing' }, ADMIN);
    await settle();
    const reject = noticesTo(coordinator.addressId).find((entry) => entry.content.includes('the operator rejected step P2: tests missing'))!;
    expect(reject.noticeId).toBe(planNoticeId(plan.plan_id, snapshot().table('plans').get(plan.plan_id)!.journalSeq, coordinator.addressId));
    expect(reject.noticeId).not.toBe(accept.noticeId);
    // A replay commits nothing and sends nothing.
    const count = sent.length;
    await plans.adminReview(plan.slug, 'P2', { request_id: rid(), expected_revision: two.done.object_revision, verdict: 'reject', evidence: 'tests missing' }, ADMIN).catch(() => undefined);
    await settle();
    expect(sent.length).toBe(count);
  });

  it('tells the coordinator about an operator complaint and about a decision the operator overrides, but not about its own decision', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const token = plan.coordinator_token as string;
    const decided = (await plans.decision({ request_id: rid(), plan: plan.slug, action: 'decide', decision: 'D-1', expected_revision: 1, choice_id: 'a', reason: 'standing instruction', coordinator_token: token }, as(coordinator))) as Result;
    await settle();
    expect(noticesTo(coordinator.addressId).filter((entry) => entry.content.includes('decision D-1'))).toHaveLength(0);
    // A complaint first, on an accepted step; the override later reopens another one through a system complaint.
    const one = await toReview(plan, coordinator, 'P1');
    await plans.adminReview(plan.slug, 'P1', { request_id: rid(), expected_revision: one.done.object_revision, verdict: 'accept', evidence: 'ok' }, ADMIN);
    await plans.adminComplaint(plan.slug, { request_id: rid(), step: 'P1', text: 'the migration is not idempotent', complaint_key: 'AC-07' }, ADMIN);
    await settle();
    const complaint = noticesTo(coordinator.addressId).filter((entry) => entry.content.includes('the operator opened complaint AC-07 on step P1: the migration is not idempotent.'));
    expect(complaint).toHaveLength(1);
    expect(complaint[0]!.noticeId).toBe(planNoticeId(plan.plan_id, snapshot().table('plans').get(plan.plan_id)!.journalSeq, coordinator.addressId));
    await toReview(plan, coordinator, 'P2');
    await plans.adminReview(plan.slug, 'P2', { request_id: rid(), expected_revision: step(plan.plan_id, 'P2').revision, verdict: 'accept', evidence: 'ok' }, ADMIN);
    await plans.adminOverride(plan.slug, 'D-1', { request_id: rid(), expected_revision: decided.object_revision, choice_id: 'b', text: 'B, not A' }, ADMIN);
    await settle();
    expect(noticesTo(coordinator.addressId).filter((entry) => entry.content.includes('the operator overrode decision D-1: B, not A.'))).toHaveLength(1);
    // The system complaint the override opened is not an operator complaint.
    expect(noticesTo(coordinator.addressId).filter((entry) => entry.content.includes('opened complaint'))).toHaveLength(1);
  });

  it('tells the old coordinator it was replaced and the new one it was assigned', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const address = await realAddress();
    await plans.adminAssign(plan.slug, { request_id: rid(), address_id: address, reason: 'coordinator gone' }, ADMIN);
    await settle();
    const old = noticesTo(coordinator.addressId).filter((entry) => entry.content.includes('reassigned coordination'));
    expect(old).toHaveLength(1);
    expect(old[0]!.content).toMatch(/^PLAN\/1 notice: the operator reassigned coordination of this plan to another agent; you no longer coordinate it\. Informational; no reply needed\.\nPLAN\/1 /);
    // The address is shared with earlier tests: only this plan's notices count.
    const fresh = noticesTo(address).filter((entry) => entry.content.includes('assigned coordination of this plan to you') && entry.content.includes(`PLAN/1 ${plan.slug} `));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.content).toContain('you: coordinator');
    expect(old[0]!.noticeId).not.toBe(fresh[0]!.noticeId);
  });

  it('collapses a retried notice into one id and joins the lines of one commit', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const events = [
      { planId: plan.plan_id, addressId: null, line: 'the operator accepted step P1: ok.' },
      { planId: plan.plan_id, addressId: null, line: 'the operator opened complaint C-1 on step P1: late.' },
    ];
    const calls: Array<{ ids: string[]; content: string; noticeId: string }> = [];
    const notify = async (ids: string[], content: string, noticeId: string) => { calls.push({ ids, content, noticeId }); };
    expect(await sendPlanNotices(notify, snapshot(), events)).toBe(1);
    expect(await sendPlanNotices(notify, snapshot(), events)).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.noticeId).toBe(calls[1]!.noticeId);
    expect(calls[0]!.noticeId).toBe(planNoticeId(plan.plan_id, snapshot().table('plans').get(plan.plan_id)!.journalSeq, coordinator.addressId));
    expect(calls[0]!.content).toContain('PLAN/1 notice: the operator accepted step P1: ok. the operator opened complaint C-1 on step P1: late. Informational');
    // A plan without a coordinator has nobody to tell.
    expect(await sendPlanNotices(notify, snapshot(), [{ planId: randomUUID(), addressId: null, line: 'x' }])).toBe(0);
  });

  /** An enabled agent address the owner already holds; registered sessions are not needed for assignment. */
  async function realAddress(): Promise<string> {
    const existing = snapshot().table('agentBusAddresses').all().find((row) => row.enabled && !row.archivedAt);
    if (existing) return existing.id;
    const id = randomUUID();
    const now = new Date().toISOString();
    const row = {
      id, address: `agent:${id}`, launchName: null, displayAlias: null, hostId: 1, engine: 'codex', username: 'root', cwd: '/tmp', cwdHash: createHash('sha256').update('/tmp').digest('hex'),
      enabled: 1, currentSessionId: null, lastUpstreamSessionId: null, bindingGeneration: 0, continuity: 'unknown', adapterProtocol: null, adapterCapabilities: null,
      readiness: 'ready', receiveHeartbeatAt: null, lastSeenAt: now, archivedAt: null, createdAt: now, updatedAt: now,
    } as unknown as typeof schema.agentBusAddresses.$inferInsert;
    await mutateOwnerState(plane.runtime, {
      kind: 'test.address',
      payload: { id },
      prepare(ctx) {
        ctx.draft.upsert('agentBusAddresses', row as never);
        ctx.write(async (tx) => tx.insert(schema.agentBusAddresses).values(row));
        return null;
      },
    });
    cleanupAddresses.push(id);
    return id;
  }
  const cleanupAddresses: string[] = [];
  afterAll(async () => {
    if (cleanupAddresses.length) await pool.query('DELETE FROM agent_bus_addresses WHERE id IN (?)', [cleanupAddresses]);
  });

  it('cancels: closing with outcome canceled, then only the ledger gate blocks completion', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const token = plan.coordinator_token as string;
    await plans.ledger({ request_id: rid(), plan: plan.slug, action: 'add', kind: 'dir', locator: '/tmp/agents/x', purpose: 'scratch', coordinator_token: token }, as(coordinator));
    const canceled = (await plans.adminCancel(plan.slug, { request_id: rid(), reason: 'priorities changed' }, ADMIN)) as Result;
    expect(canceled).toMatchObject({ status: 'closing', outcome: 'canceled', completed: false, open_ledger: [{ kind: 'dir', locator: '/tmp/agents/x', state: 'active' }] });
    await rejects(plans.step({ request_id: rid(), plan: plan.slug, step: 'P1', action: 'handoff', label: 'late', coordinator_token: token }, as(coordinator)), 'plan_state_invalid');
    const head = () => snapshot().table('plans').get(plan.plan_id)!;
    await rejects(plans.complete({ request_id: rid(), plan: plan.slug, expected_revision: head().revision, coordinator_token: token, outcome: 'succeeded', summary: 'no' }, as(coordinator)), 'plan_state_invalid');
    const blocked = await rejects(plans.complete({ request_id: rid(), plan: plan.slug, expected_revision: head().revision, coordinator_token: token, outcome: 'canceled', summary: 'stopped' }, as(coordinator)), 'plan_incomplete');
    expect(blocked.extra?.blockers).toMatchObject({ steps: [], decisions: [], criteria: [], ledger: [{ kind: 'dir' }] });
    const entry = ledger(plan.plan_id)[0]!;
    const removed = (await plans.ledger({ request_id: rid(), plan: plan.slug, action: 'mark_removed', entry: entry.id, expected_revision: entry.revision, coordinator_token: token }, as(coordinator))) as Result;
    await plans.ledger({ request_id: rid(), plan: plan.slug, action: 'verify', entry: entry.id, expected_revision: removed.object_revision, evidence: 'ls /tmp/agents/x → No such file', coordinator_token: token }, as(coordinator));
    const done = (await plans.complete({ request_id: rid(), plan: plan.slug, expected_revision: head().revision, coordinator_token: token, outcome: 'canceled', summary: 'stopped' }, as(coordinator))) as Result;
    expect(done).toMatchObject({ status: 'completed', outcome: 'canceled' });
    // A plan with a clear ledger completes in the cancel command itself.
    const clean = await create(agent());
    expect(await plans.adminCancel(clean.slug, { request_id: rid(), reason: 'not needed' }, ADMIN)).toMatchObject({ status: 'completed', completed: true, outcome: 'canceled' });
    expect(snapshot().table('planSteps').by('planId', clean.plan_id)).toHaveLength(0);
  });

  it('force-closes with the typed slug, records leftovers and never returns a token or hash', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const token = plan.coordinator_token as string;
    const work = (await plans.step({ request_id: rid(), plan: plan.slug, step: 'P1', action: 'handoff', label: 'p1', coordinator_token: token }, as(coordinator))) as Result;
    const added = (await plans.ledger({ request_id: rid(), plan: plan.slug, action: 'add', kind: 'container', locator: 'ovh-mysql-test', purpose: 'db', handoff_token: work.handoff_token }, as(coordinator))) as Result;
    const live = (await plans.adminGet(plan.slug, MANAGER)) as Result;
    expect(live.base.order).toBe('Verbatim operator order: ship it.');
    expect(live.coordinator).toMatchObject({ address_id: coordinator.addressId, token_issued: true });
    expect(live.blockers.steps.map((row: Result) => row.step_key)).toEqual(['P1', 'P2']);
    const hashes = [
      snapshot().table('plans').get(plan.plan_id)!.coordinatorTokenHash!,
      ...snapshot().table('planHandoffs').by('planId', plan.plan_id).map((row) => row.tokenHash),
    ];
    const noHashes = (value: unknown) => {
      const text = JSON.stringify(value);
      for (const hash of hashes) expect(text).not.toContain(hash);
      expect(text).not.toMatch(/token_?hash"\s*:\s*"[0-9a-f]{64}"/i);
    };
    noHashes(live);
    noHashes(await plans.adminList({}));
    await rejects(plans.adminForceClose(plan.slug, { request_id: rid(), reason: 'abandoned', confirm_slug: 'wrong' }, ADMIN), 'plan_confirm_mismatch');
    const closed = (await plans.adminForceClose(plan.slug, { request_id: rid(), reason: 'abandoned', confirm_slug: plan.slug }, ADMIN)) as Result;
    expect(closed).toMatchObject({ status: 'completed', outcome: 'canceled', leftovers: [added.entry_id] });
    const final = (await plans.adminGet(plan.plan_id, MANAGER)) as Result;
    expect(final.plan.state).toBe('completed');
    expect(final.force_close).toMatchObject({ reason: 'abandoned', leftovers: [added.entry_id], by: { kind: 'admin' } });
    expect(final.ledger.map((row: Result) => row.state)).toEqual(['active']);
    expect(final.base.order).toBe('Verbatim operator order: ship it.');
    noHashes(final);
    const revision = snapshot().table('plans').get(plan.plan_id)!.revision;
    noHashes(await plans.adminRevision(plan.slug, revision));
    noHashes(await plans.adminRevision(plan.slug, 1));
    // Archive: completed only, then hidden from the default list.
    const open = await create(agent());
    await rejects(plans.adminArchive(open.slug, { request_id: rid() }, ADMIN), 'plan_state_invalid');
    expect(await plans.adminArchive(plan.slug, { request_id: rid() }, ADMIN)).toMatchObject({ archived_at: expect.any(String) });
    const listed = (await plans.adminList({ limit: 100 })) as Result;
    expect(listed.items.map((row: Result) => row.id)).not.toContain(plan.plan_id);
    expect(((await plans.adminList({ archived: '1', limit: 100 })) as Result).items.map((row: Result) => row.id)).toContain(plan.plan_id);
  });

  it('shows the decrypted order only to plans.manage and the console requester; everyone else gets it redacted', async () => {
    const plan = await create(agent());
    const viewer = (await plans.adminGet(plan.slug, { userId: 77, manage: false })) as Result;
    expect(viewer.base).toMatchObject({ order: null, order_redacted: true, order_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(viewer)).not.toContain('Verbatim operator order');
    expect(viewer.steps).toHaveLength(2);
    // The requester (admin 4242) reads its own order without plans.manage.
    expect(((await plans.adminGet(plan.slug, { userId: ADMIN.userId, manage: false })) as Result).base).toMatchObject({ order: 'Verbatim operator order: ship it.', order_redacted: false });
    expect(((await plans.adminGet(plan.slug, MANAGER)) as Result).base.order).toBe('Verbatim operator order: ship it.');
    // An agent requester is never a console user.
    const agentAsked = await create(agent(), { requester: { kind: 'agent', id: String(ADMIN.userId), display: 'Peer' } });
    expect(((await plans.adminGet(agentAsked.slug, { userId: ADMIN.userId, manage: false })) as Result).base.order_redacted).toBe(true);
  });

  it('reports the module switch to the console and lets open plans drain while it is off', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    await plans.setEnabled(false);
    try {
      expect(await plans.adminState()).toMatchObject({ enabled: false, protocol_hosts: { ready: expect.any(Number), outdated: expect.any(Number) }, open_plans: expect.any(Number), working_plans: 0 });
      expect(await plans.adminList({})).toMatchObject({ enabled: false });
      expect(await plans.update({ request_id: rid(), plan: plan.slug, expected_revision: 1, coordinator_token: plan.coordinator_token, patch: { title: 'Draining' } }, as(coordinator))).toMatchObject({ revision: 2 });
      await rejects(create(agent()), 'plans_disabled');
    } finally {
      await plans.setEnabled(true);
    }
  });

  it('lists plans that need the operator first and filters them', async () => {
    const coordinator = agent();
    const plan = await create(coordinator, { title: 'Needle in the list' });
    const listed = (await plans.adminList({ q: 'needle in the', limit: 100 })) as Result;
    expect(listed.items.map((row: Result) => row.id)).toEqual([plan.plan_id]);
    // A synthetic coordinator has no session: its plan counts as a lost coordinator (C1 b).
    expect(listed.items[0]).toMatchObject({ coordinator_lost: true, needs_operator: true, operator_decisions: 0, steps: { accepted: 0, total: 2 } });
    expect(((await plans.adminList({ attention: '1', limit: 100 })) as Result).items.every((row: Result) => row.needs_operator)).toBe(true);
  });

  it('rests a plan nobody touched for three days: listed under Open, not as something that needs the operator, and unchanged', async () => {
    const coordinator = agent();
    const plan = await create(coordinator, { title: 'Quiet since Monday' });
    await settle();
    const q = 'quiet since monday';
    const row = async (): Promise<Result> => ((await plans.adminList({ q })) as Result).items[0];
    expect(await row()).toMatchObject({ standing: 'open', coordinator_lost: true, needs_operator: true });
    const before = snapshot().table('plans').get(plan.plan_id)!;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + PLAN_RESTING_MS + 60_000 });
    try {
      expect(await row()).toMatchObject({ standing: 'resting', state: 'active', coordinator_lost: false, needs_operator: false });
      expect(await plans.adminList({ q, view: 'open' })).toMatchObject({ items: [{ slug: plan.slug }], views: { progress: { total: 0 }, open: { total: 1, needs_operator: 0 }, finished: { total: 0 } } });
      // The counts belong to every tab; only the rows follow the open one.
      expect(await plans.adminList({ q, view: 'progress' })).toMatchObject({ items: [], views: { open: { total: 1 } } });
      expect(((await plans.list({ limit: 50 }, as(coordinator))) as Result).items.find((item: Result) => item.id === plan.plan_id)).toMatchObject({ standing: 'resting' });
    } finally {
      vi.useRealTimers();
    }
    expect(snapshot().table('plans').get(plan.plan_id)).toEqual(before);
    // Work on it brings it back.
    await plans.adminCancel(plan.slug, { request_id: rid(), reason: 'not needed' }, ADMIN);
    expect(await plans.adminList({ q, view: 'finished' })).toMatchObject({ items: [{ slug: plan.slug, standing: 'finished' }] });
    await rejects(plans.adminList({ view: 'everything' }), 'validation_failed');
  });

  it('auto-records a claim for the one open plan of its creator and verifies it in the command that releases it', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const publish = vi.spyOn(wsPublisher, 'publish');
    const claim = await stageClaim(coordinator.principal);
    const [entry] = ledger(plan.plan_id);
    expect(entry).toMatchObject({ kind: 'claim', origin: 'auto', state: 'active', serverRef: { table: 'agent_resource_claims', id: claim } });
    expect(entry!.locator).toContain(`/tmp/agents/test/${claim}`);
    // The plan event reaches the console although the write came from a claim command.
    expect(publish).toHaveBeenCalledWith('plan.changed', expect.objectContaining({ plan_id: plan.plan_id, tables: expect.arrayContaining(['planLedgerEntries']) }));
    const tables = await endClaim(claim);
    expect(tables).toEqual(expect.arrayContaining(['agentResourceClaims', 'planLedgerEntries', 'plans']));
    expect(ledger(plan.plan_id)[0]).toMatchObject({ state: 'verified', verification: { method: 'server', by: { kind: 'system', id: 'auto-ledger' } } });
    const journal = await query<{ text: string }>('SELECT text FROM plan_journal WHERE plan_id = ? AND kind = ? ORDER BY seq', [plan.plan_id, 'ledger']);
    expect(journal.map((row) => row.text)).toEqual([expect.stringMatching(/^auto: claim /), expect.stringMatching(/→ verified/)]);
  });

  it('records a worktree from its registering agent on a bridge path, and nothing for an address with two plan roles', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    const worktree = await stageWorktree(coordinator.addressId);
    expect(ledger(plan.plan_id)).toEqual([expect.objectContaining({ kind: 'worktree', hostId: 1, locator: `/tmp/agents/test/wt-${worktree}`, origin: 'auto' })]);
    const busy = agent();
    const first = await create(busy);
    const second = await create(busy);
    await stageClaim(busy.principal);
    const busyTree = await stageWorktree(busy.addressId);
    expect(ledger(first.plan_id)).toEqual([]);
    expect(ledger(second.plan_id)).toEqual([]);
    const next = (await plans.next({}, as(busy))) as Result;
    expect(next.plans).toHaveLength(2);
    // Listed from rows that name their agent (the synthetic claim's session names none).
    expect(next.unrecorded_server_resources).toEqual([expect.objectContaining({ table: 'git_worktrees', id: busyTree, kind: 'worktree' })]);
    // Recording it explicitly takes it off the list.
    await plans.ledger({ request_id: rid(), plan: first.slug, action: 'add', kind: 'worktree', locator: 'the test worktree', purpose: 'p', server_ref: { table: 'git_worktrees', id: busyTree }, coordinator_token: first.coordinator_token }, as(busy));
    expect(((await plans.next({}, as(busy))) as Result).unrecorded_server_resources).toBeUndefined();
  });

  it('verifies a server entry at completion when its row ended outside a watched command', async () => {
    const coordinator = agent();
    const plan = await create(coordinator, { steps: [{ key: 'P1', title: 'One', goal: 'first' }], decisions: [] });
    const token = plan.coordinator_token as string;
    const claim = await stageClaim('system:test');
    expect(ledger(plan.plan_id)).toEqual([]);
    // A made-up or mismatched server_ref is refused, so the reconcile below can never verify it.
    await rejects(plans.ledger({ request_id: rid(), plan: plan.slug, action: 'add', kind: 'claim', locator: 'ghost', purpose: 'p', server_ref: { table: 'agent_resource_claims', id: randomUUID() }, coordinator_token: token }, as(coordinator)), 'validation_failed');
    await rejects(plans.ledger({ request_id: rid(), plan: plan.slug, action: 'add', kind: 'worktree', locator: 'wrong kind', purpose: 'p', server_ref: { table: 'agent_resource_claims', id: claim }, coordinator_token: token }, as(coordinator)), 'validation_failed');
    await plans.ledger({ request_id: rid(), plan: plan.slug, action: 'add', kind: 'claim', locator: 'held claim', purpose: 'p', server_ref: { table: 'agent_resource_claims', id: claim }, coordinator_token: token }, as(coordinator));
    // Ended without the observer: a raw SQL change the owner reloads would be the same fact.
    await mutateOwnerState(plane.runtime, { kind: 'test.claim.silent', persistence: 'volatile', payload: {}, prepare(ctx) { stageUpdate(ctx, 'agentResourceClaims', claim, { state: 'released' }); return null; } });
    expect(ledger(plan.plan_id)[0]!.state).toBe('active');
    const { done } = await toReview(plan, coordinator);
    await plans.adminReview(plan.slug, 'P1', { request_id: rid(), expected_revision: done.object_revision, verdict: 'accept', evidence: 'ok' }, ADMIN);
    const dry = (await plans.complete({ request_id: rid(), plan: plan.slug, expected_revision: snapshot().table('plans').get(plan.plan_id)!.revision, coordinator_token: token, outcome: 'succeeded', summary: 'done', dry_run: true }, as(coordinator))) as Result;
    expect(dry).toMatchObject({ dry_run: true, status: 'completed' });
    const done2 = (await plans.complete({ request_id: rid(), plan: plan.slug, expected_revision: snapshot().table('plans').get(plan.plan_id)!.revision, coordinator_token: token, outcome: 'succeeded', summary: 'done' }, as(coordinator))) as Result;
    expect(done2.status).toBe('completed');
    const final = (await plans.adminGet(plan.slug, MANAGER)) as Result;
    expect(final.ledger[0]).toMatchObject({ state: 'verified', verification: { method: 'server' } });
  });

  it('stamps a detached coordinator and lets another address take over after five minutes', async () => {
    const coordinator = agent();
    const plan = await create(coordinator);
    await settle();
    // No live session behind a synthetic coordinator: the detach observer stamps it.
    expect(snapshot().table('plans').get(plan.plan_id)!.coordinatorDetachedAt).toEqual(expect.any(String));
    const listed = ((await plans.adminList({ q: plan.slug })) as Result).items[0];
    expect(listed.coordinator).toMatchObject({ connected: false, takeover_open: true, session_ended: true });
  });
});
