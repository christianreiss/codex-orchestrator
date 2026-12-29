/**
 * Plan decisions on card #3 questions (card #2 P4): ask, resolution hook, the
 * portal and console answer paths and live events, on MySQL with the real owner.
 */
import { createHash, randomUUID } from 'node:crypto';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PlansService, type PlanContext } from '../../../src/services/plans.js';
import { PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
import type { PlanCaller } from '../../../src/services/plans/owner.js';
import { PROJECT_BOARD_ENABLED_FLAG } from '../../../src/services/board/module.js';
import { stageQuestionAsk, answerQuestion, closeQuestion, questionCommand } from '../../../src/services/board/questions/ask.js';
import { boardActorFromAdmin } from '../../../src/services/board/principal.js';
import { needsYouQuestionCount } from '../../../src/services/board/questions/inbox.js';
import { registerQuestionResolutionHook, setQuestionBlockingRule } from '../../../src/services/board/questions/blocking.js';
import { runPortalAnswerHooks } from '../../../src/services/agent-portal/answer-hooks.js';
import { buildBatchPrompt } from '../../../src/services/plans/portal.js';
import { registerPlanNotifier } from '../../../src/services/plans/notice-events.js';
import { planNoticeId } from '../../../src/services/plans/notices.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are read field by field
type Result = Record<string, any>;
const rid = () => `req-${randomUUID()}`;
const stamp = '2026-12-15T09:00:00.000Z';

let failLater = false;
// Runs after the plan hook: its failure must roll back what the plan hook staged too.
registerQuestionResolutionHook('plan_decision', () => { if (failLater) throw new Error('later hook refused'); });

describe.skipIf(!config)('plan decisions and board questions (MySQL)', { timeout: 120_000 }, () => {
  let pool: mysql.Pool;
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>>;
  let plans: PlansService;
  let projectId = 0;
  let adminId = 0;
  const addressId = randomUUID();
  const planIds: string[] = [];
  const keyring = testKeyring();
  const caller: PlanCaller = { principal: `agent:${addressId}`, addressId, sessionId: randomUUID(), bindingGeneration: 1, hostId: 1, engine: 'claude', revalidate() {} };
  const as = (): PlanContext => ({ host: { id: 1 }, caller });
  const snap = () => plane.runtime.state.snapshot();
  const admin = (channel: 'console' | 'portal') => boardActorFromAdmin({ id: adminId, name: 'Chris', accessLevel: 'owner' }, channel);

  async function newPlan(decisions: Result[], noProject = false) {
    const ack = (await plans.create({
      request_id: rid(), title: `Plan ${randomUUID().slice(0, 6)}`, ...(noProject ? {} : { project_slug: slug }),
      requester: { kind: 'admin', id: String(adminId), display: 'Chris' }, order: 'Do it.',
      rules: { push: 'on_instruction', deploy: 'never' }, start_state: { sha: 'abc' }, target: { statement: 'done', criteria: [{ id: 'C1', text: 'ok' }] },
      steps: [{ key: 'S1', title: 'One', goal: 'g' }, { key: 'S2', title: 'Two', goal: 'g' }, { key: 'S3', title: 'Three', goal: 'g' }],
      decisions,
    }, as())) as Result;
    planIds.push(ack.plan_id);
    return ack;
  }
  const dec = (key: string, extra: Result = {}) => ({
    key, title: `Decision ${key}`, question: `Which for ${key}?`, options: [{ id: 'keep', label: 'Keep' }, { id: 'drop', label: 'Drop' }],
    recommendation: { choice_id: 'keep', reason: 'fits' }, batch_key: 'audit', batch_group: 'A. Sicherheit', blocks: ['S1'], ...extra,
  });
  /** Blocks the step on its decision, as plan_step update with blocked_reason would. */
  const block = (planId: string, stepKey: string, decisionKey: string) =>
    mutateOwnerState(plane.runtime, {
      kind: 'test.block', payload: { planId, stepKey }, id: rid(), principal: 'test',
      prepare: (ctx) => {
        const step = ctx.draft.table('planSteps').by('planId', planId).find((row) => row.stepKey === stepKey)!;
        stageUpdate(ctx, 'planSteps', step.id, { status: 'blocked', blockedReason: { kind: 'decision', ref: decisionKey, previous: 'pending', text: 'waits' } });
        return null;
      },
    });
  const decisionRow = (planId: string, key: string) => snap().table('planDecisions').by('planId', planId).find((row) => row.decisionKey === key)!;
  const step = (planId: string, key: string) => snap().table('planSteps').by('planId', planId).find((row) => row.stepKey === key)!;
  const run = <T>(fn: (ctx: Parameters<Parameters<typeof mutateOwnerState>[1]['prepare']>[0]) => T) =>
    mutateOwnerState(plane.runtime, { kind: 'test.run', payload: { n: randomUUID() }, id: rid(), principal: 'test', prepare: (ctx) => { fn(ctx); return null; } });
  const portal = (promptId: string, choiceValue: string | undefined, text = choiceValue ?? '') =>
    run((ctx) => {
      runPortalAnswerHooks({ ctx, prompt: { id: promptId } as never, session: {} as never, text, choiceValue, user: { id: adminId, name: 'Chris', accessLevel: 'owner' }, deps: { db: plane.runtime as never, keyring } });
      return null;
    });
  const ask = (ack: Result, extra: Result) => plans.decision({ request_id: rid(), plan: ack.plan_id, action: 'ask', coordinator_token: ack.coordinator_token, ...extra }, as()) as Promise<Result>;
  let slug = '';
  const sent: Array<{ ids: string[]; content: string; noticeId: string }> = [];
  let stopNotices = () => {};
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 20)); };

  beforeAll(async () => {
    pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const now = new Date().toISOString();
    slug = `pq-${randomUUID().slice(0, 8)}`;
    const [project] = await pool.query<mysql.ResultSetHeader>('INSERT INTO coord_projects (slug, created_at, updated_at) VALUES (?, ?, ?)', [slug, now, now]);
    projectId = project.insertId;
    const [user] = await pool.query<mysql.ResultSetHeader>('INSERT INTO admin_users (name, username, email, password_hash, access_level, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['Chris', `pq-${slug}`, `${slug}@example.test`, 'x', 'owner', stamp, stamp]);
    adminId = user.insertId;
    await pool.query('INSERT INTO agent_bus_addresses (id, address, launch_name, host_id, engine, username, cwd, cwd_hash, enabled, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, 1, ?, ?, ?)',
      [addressId, `pq-${addressId.slice(0, 12)}`, 'Coordinator', 'claude', 'agent', '/work', createHash('sha256').update(addressId).digest('hex'), stamp, stamp, stamp]);
    const db = drizzle(pool, { schema, mode: 'default' });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(err) { throw err; } });
    plans = new PlansService({ db: db as never, keyring, publicBaseUrl: 'https://orchestrator.test' });
    stopNotices = registerPlanNotifier(db, async (ids, content, noticeId) => { sent.push({ ids, content, noticeId }); });
    const settings = new SettingsService(db as never);
    await settings.setFlag(PLANS_ENABLED_FLAG, true);
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, true);
  });

  afterAll(async () => {
    stopNotices();
    await plane?.close();
    const [questions] = await pool.query<RowDataPacket[]>('SELECT id FROM board_questions WHERE project_id = ?', [projectId]);
    const ids = questions.map((row) => row.id);
    if (ids.length) {
      for (const table of ['board_question_messages', 'board_question_recipients']) await pool.query(`DELETE FROM ${table} WHERE question_id IN (?)`, [ids]);
      await pool.query('DELETE FROM board_questions WHERE id IN (?)', [ids]);
    }
    if (planIds.length)
      for (const table of ['plans', 'plan_steps', 'plan_handoffs', 'plan_complaints', 'plan_decisions', 'plan_ledger_entries', 'plan_checks', 'plan_journal', 'plan_revisions'])
        await pool.query(`DELETE FROM ${table} WHERE ${table === 'plans' ? 'id' : 'plan_id'} IN (?)`, [planIds]);
    await pool.query('DELETE FROM control_plane_command_receipts WHERE principal IN (?, ?)', [caller.principal, 'test']);
    await pool.query('DELETE FROM coord_project_events WHERE project_id = ?', [projectId]);
    await pool.query('DELETE FROM coord_projects WHERE id = ?', [projectId]);
    await pool.query('DELETE FROM agent_bus_addresses WHERE id = ?', [addressId]);
    await pool.query('DELETE FROM admin_users WHERE id = ?', [adminId]);
    await pool.query('DELETE FROM versions WHERE name IN (?, ?)', [PLANS_ENABLED_FLAG, PROJECT_BOARD_ENABLED_FLAG]);
    await pool.end();
  });

  it('asks and records in one command: question, link and asked state together; refusals leave nothing', async () => {
    const ack = await newPlan([dec('A1'), dec('A2', { blocks: ['S2'] })]);
    const before = snap().table('boardQuestions').by('projectId', projectId).length;
    // A refused ask (unknown decision) stages no question.
    await expect(ask(ack, { decision: 'NOPE' })).rejects.toMatchObject({ code: 'plan_decision_not_found' });
    expect(snap().table('boardQuestions').by('projectId', projectId)).toHaveLength(before);
    const asked = await ask(ack, { batch_key: 'audit' });
    expect(asked.asked).toHaveLength(2);
    const row = decisionRow(ack.plan_id, 'A1');
    expect(row.state).toBe('asked');
    const ref = row.questionRef as { question_id: string; portal_prompt_id: string };
    const question = snap().table('boardQuestions').get(ref.question_id)!;
    expect(question).toMatchObject({ subjectKind: 'plan_decision', subjectId: row.id, recommendedChoiceId: 'keep', kind: 'decision' });
    expect(question.batchKey).toMatch(/:audit$/);
    // The console answers a group by the key the board stored, which the plan's detail names.
    const shown = (await plans.adminGet(ack.plan_id, { userId: adminId, manage: true })) as Result;
    expect(shown.decisions.find((entry: Result) => entry.decision_key === 'A1')).toMatchObject({ batch_key: 'audit', board_batch_key: question.batchKey });
    expect(asked.portal.prompt_id).toBe(ref.portal_prompt_id);
    // Asked decisions cannot be settled from the plan side.
    await expect(ask(ack, { decision: 'A1' })).rejects.toMatchObject({ code: 'plan_decision_asked' });
    // A plan without a project cannot ask.
    const bare = await newPlan([dec('A1')], true);
    await expect(ask(bare, { decision: 'A1' })).rejects.toMatchObject({ code: 'plan_project_required' });
    // A question about a decision cannot be created outside plan_decision ask.
    await expect(run((ctx) => stageQuestionAsk(ctx, { actor: admin('console'), projectId, subjectKind: 'plan_decision', subjectId: decisionRow(ack.plan_id, 'A1').id, body: '?', recipientIds: [`admin:${adminId}`] }))).rejects.toBeTruthy();
  });

  it('the hook unblocks waiting steps in the answering command, once, and a repeat is an update', async () => {
    const ack = await newPlan([dec('A1')]);
    await block(ack.plan_id, 'S1', 'A1');
    expect(step(ack.plan_id, 'S1').status).toBe('blocked');
    await ask(ack, { decision: 'A1' });
    const qid = (decisionRow(ack.plan_id, 'A1').questionRef as { question_id: string }).question_id;
    await run((ctx) => answerQuestion(questionCommand(ctx, admin('console')), ctx.draft.get('boardQuestions', qid)!, { choiceId: 'drop' }));
    const row = decisionRow(ack.plan_id, 'A1');
    expect(row).toMatchObject({ state: 'answered', outcome: { choice_id: 'drop', source: 'question', path: 'console', by: { kind: 'admin', id: String(adminId) } } });
    expect(step(ack.plan_id, 'S1').status).toBe('pending');
    // Repeating the hook for the same answer changes nothing.
    const journal = snap().table('plans').get(ack.plan_id)!.journalSeq;
    const { settleDecision } = await import('../../../src/services/plans/questions.js');
    await run((ctx) => settleDecision(ctx, ctx.draft.get('boardQuestions', qid)!, 'answered', { messageId: null, byId: `admin:${adminId}`, path: 'console', choiceId: 'drop', text: 'Drop' }));
    expect(decisionRow(ack.plan_id, 'A1').revision).toBe(row.revision);
    expect(snap().table('plans').get(ack.plan_id)!.journalSeq).toBe(journal);
  });

  it('tells the coordinator when the operator answers a decision, with the plan notice id; the agent deciding itself sends nothing (§4.4)', async () => {
    const ack = await newPlan([dec('N1'), dec('N2', { blocks: ['S2'] })]);
    await ask(ack, { decisions: ['N1', 'N2'] });
    const q = (key: string) => (decisionRow(ack.plan_id, key).questionRef as { question_id: string }).question_id;
    await run((ctx) => answerQuestion(questionCommand(ctx, admin('console')), ctx.draft.get('boardQuestions', q('N1'))!, { choiceId: 'drop' }));
    await settle();
    const mine = () => sent.filter((entry) => entry.ids.includes(addressId) && entry.content.includes(ack.slug));
    const answered = mine().filter((entry) => entry.content.includes('decision N1 was answered'));
    expect(answered).toHaveLength(1);
    expect(answered[0]!.content).toMatch(/^PLAN\/1 notice: decision N1 was answered: Drop\. Informational; no reply needed\.\nPLAN\/1 /);
    expect(answered[0]!.noticeId).toBe(planNoticeId(ack.plan_id, snap().table('plans').get(ack.plan_id)!.journalSeq, addressId));
    // The coordinator closing a question with its own decision is not news to it.
    const agentActor = { principalId: `agent:${addressId}`, kind: 'agent', role: 'agent', channel: 'mcp', display: 'Coordinator' } as never;
    await run((ctx) => closeQuestion(questionCommand(ctx, agentActor), ctx.draft.get('boardQuestions', q('N2'))!, { decision: { choice_id: 'keep', text: 'Keep it', rationale: 'standing' } }));
    await settle();
    expect(mine().some((entry) => entry.content.includes('decision N2 was'))).toBe(false);
  });

  it('a hook failure rolls the answer back', async () => {
    const ack = await newPlan([dec('A1')]);
    await block(ack.plan_id, 'S1', 'A1');
    await ask(ack, { decision: 'A1' });
    const qid = (decisionRow(ack.plan_id, 'A1').questionRef as { question_id: string }).question_id;
    failLater = true;
    try {
      await expect(run((ctx) => answerQuestion(questionCommand(ctx, admin('console')), ctx.draft.get('boardQuestions', qid)!, { choiceId: 'keep' }))).rejects.toThrow('later hook refused');
    } finally { failLater = false; }
    expect(snap().table('boardQuestionRecipients').by('questionId', qid)[0]!.status).toBe('pending');
    expect(decisionRow(ack.plan_id, 'A1').state).toBe('asked');
    expect(step(ack.plan_id, 'S1').status).toBe('blocked');
  });

  it('portal group answer, console answer and agent self-decision land on the same objects with the path recorded', async () => {
    const ack = await newPlan([dec('A1'), dec('A2', { blocks: ['S2'] }), dec('A3', { blocks: ['S3'], recommendation: { choice_id: 'drop', reason: 'safer' } }), dec('B1', { batch_key: 'other', batch_group: 'B', blocks: [] }), dec('B2', { batch_key: 'other', batch_group: 'B', recommendation: undefined, blocks: [] })]);
    for (const [s, d] of [['S1', 'A1'], ['S2', 'A2'], ['S3', 'A3']] as const) await block(ack.plan_id, s, d);
    const asked = await ask(ack, { decisions: ['A1', 'A2', 'A3', 'B1', 'B2'] });
    const promptId = asked.portal.prompt_id as string;
    const needsBefore = needsYouQuestionCount(snap(), adminId);
    expect(needsBefore).toBeGreaterThanOrEqual(5);
    const events: Array<{ type: string; payload: Result }> = [];
    const spy = vi.spyOn(wsPublisher, 'publish').mockImplementation(((type: string, payload: unknown) => { events.push({ type, payload: payload as Result }); }) as never);
    try {
      await portal(promptId, 'group:audit');
    } finally { spy.mockRestore(); }
    for (const key of ['A1', 'A2', 'A3']) {
      expect(decisionRow(ack.plan_id, key)).toMatchObject({ state: 'answered', outcome: { path: 'portal', accepted_recommendation: true, by: { kind: 'admin', id: String(adminId) } } });
    }
    expect(decisionRow(ack.plan_id, 'A3').outcome).toMatchObject({ choice_id: 'drop' });
    for (const key of ['S1', 'S2', 'S3']) expect(step(ack.plan_id, key).status).toBe('pending');
    // Live progress: one plan.changed carrying the step and decision tables.
    const changed = events.filter((event) => event.type === 'plan.changed' && event.payload.plan_id === ack.plan_id);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.some((event) => event.payload.tables.includes('planSteps') && event.payload.tables.includes('planDecisions'))).toBe(true);
    // No double count: three of five are no longer waiting.
    expect(needsYouQuestionCount(snap(), adminId)).toBe(needsBefore - 3);
    // The portal group skips the decision without recommendation; answering the group again is a refusal.
    await expect(portal(promptId, 'group:audit')).rejects.toBeTruthy();
    // Single answer through the portal by line, and the console answers the other.
    await portal(promptId, undefined, 'B2: drop');
    expect(decisionRow(ack.plan_id, 'B2')).toMatchObject({ state: 'answered', outcome: { choice_id: 'drop', path: 'portal' } });
    const q = (key: string) => (decisionRow(ack.plan_id, key).questionRef as { question_id: string }).question_id;
    await run((ctx) => answerQuestion(questionCommand(ctx, admin('console')), ctx.draft.get('boardQuestions', q('B1'))!, { choiceId: 'keep' }));
    expect(decisionRow(ack.plan_id, 'B1').outcome).toMatchObject({ path: 'console' });
    // Answered in the console: the portal has nothing left open for it.
    await portal(promptId, 'all');
    expect(needsYouQuestionCount(snap(), adminId)).toBe(needsBefore - 5);
  });

  it('the agent deciding itself closes the question with its reason; a close without decision reopens the decision', async () => {
    const ack = await newPlan([dec('A1'), dec('A2', { blocks: ['S2'] })]);
    await block(ack.plan_id, 'S1', 'A1');
    await ask(ack, { decisions: ['A1', 'A2'] });
    const q = (key: string) => (decisionRow(ack.plan_id, key).questionRef as { question_id: string }).question_id;
    const agentActor = { principalId: `agent:${addressId}`, kind: 'agent', role: 'agent', channel: 'mcp', display: 'Coordinator' } as never;
    await run((ctx) => closeQuestion(questionCommand(ctx, agentActor), ctx.draft.get('boardQuestions', q('A1'))!, { decision: { choice_id: 'keep', text: 'Keep it', rationale: 'standing: do not ask me' } }));
    expect(decisionRow(ack.plan_id, 'A1')).toMatchObject({ state: 'decided', outcome: { source: 'agent', reason: 'standing: do not ask me', path: 'mcp', choice_id: 'keep' } });
    expect(step(ack.plan_id, 'S1').status).toBe('pending');
    await run((ctx) => closeQuestion(questionCommand(ctx, agentActor), ctx.draft.get('boardQuestions', q('A2'))!, { note: 'moot' }));
    expect(decisionRow(ack.plan_id, 'A2')).toMatchObject({ state: 'open', questionRef: null });
  });

  it('builds one portal prompt grouped by batch with a recommendation button per group', () => {
    const rows = [
      { decisionKey: 'A1', title: 'T', batchKey: 'audit', batchGroup: 'A. Sicherheit', options: [{ id: 'keep', label: 'Keep' }], recommendation: { choice_id: 'keep', reason: 'fits' } },
      { decisionKey: 'B1', title: 'U', batchKey: 'other', batchGroup: 'B', options: [{ id: 'x', label: 'X' }], recommendation: null },
    ] as never;
    const prompt = buildBatchPrompt({ slug: 'p', title: 'P' }, rows);
    expect(prompt.choices.map((choice) => choice.value)).toEqual(['group:audit', 'all', 'console']);
    expect(prompt.question).toContain('A. Sicherheit');
    setQuestionBlockingRule(null);
  });
});
