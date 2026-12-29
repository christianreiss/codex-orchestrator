/**
 * Plans (card #2): durable, versioned work plans no agent loses its place in.
 *
 * The facade. Reads come from owner RAM (open plans) or the cold `final`
 * snapshot (completed plans); every write is one owner command through
 * `runPlanCommand` (`plans/owner.ts`), with the slices doing the domain work:
 * `structure` (create, update, coordinate), `step-commands` (claim, hand-off,
 * update, release, review, complaints, checks, journal), `decisions`,
 * `ledger` and `completion`. The brief is rendered by `plans/brief.ts` only.
 *
 * Identity: the caller is the native principal the cxx broker forwards on
 * `/mcp` (`currentNativePrincipal()`), resolved to `agent:<address>`. Reads
 * need only the host; writes without a principal are `plan_identity_required`.
 */
import { and, asc, desc, eq, lt } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from '../db/client.js';
import type { Host } from '../db/schema.js';
import { planChecks, planJournal, planRevisions, plans as plansTable } from '../db/schema.js';
import type { Keyring } from '../security/keyring.js';
import { decrypt } from '../security/secret-box.js';
import { sha256Hex } from '../security/hash.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { currentNativePrincipal } from '../control-plane/state/native-principal.js';
import { ownedNativeSession } from '../control-plane/state/messaging.js';
import {
  parseInput,
  planCheckInput,
  planCompleteInput,
  planComplaintInput,
  planCoordinateInput,
  planCreateInput,
  planDecisionInput,
  planErrors,
  planGetInput,
  planJournalInput,
  planLedgerInput,
  planListInput,
  planNextInput,
  planReviewInput,
  planStepInput,
  planUpdateInput,
  PLANS_ENABLED_FLAG,
  type PlanHead,
} from './plans/contract.js';
import { commandPayload, executePlanCommand, runPlanCommand, type PlanCaller, type PlanWork } from './plans/owner.js';
import { renderPlanBrief, currentStep, type BriefViewer, type PlanRole, type PlanView } from './plans/brief.js';
import { complaintView, decisionView, findPlan, handoffView, ledgerCompactView, ledgerView, liveView, planSummary, stepView, viewOf } from './plans/store.js';
import { coordinatorConnected, hostHoldsPlanRole, planRolesFor, plansEnabled } from './plans/module.js';
import { isReady, waitingOn } from './plans/steps.js';
import { coordinatePlan, createPlan, updatePlan, type PlanDeps } from './plans/structure.js';
import { checkCommand, complaintCommand, journalCommand, reviewCommand, stepCommand } from './plans/step-commands.js';
import { decisionCommand } from './plans/decisions.js';
import { ledgerCommand, ledgerInState } from './plans/ledger.js';
import { completePlan } from './plans/completion.js';
import { addressBrief, briefDigest, planApprovalNote, sessionBriefFields } from './plans/reinject.js';
import { noticeStepMoved, type PlanNotifier } from './plans/notices.js';
import { sendBatchPrompt, type PlanPortalSender } from './plans/portal.js';
import { planBoardActor } from './plans/questions.js';
import { boardWriteCommitted } from './board/contract.js';
import { stagedBoardEvents, type StagedBoardEvent } from './board/feed.js';
import { unrecordedServerResources } from './plans/auto-ledger.js';
import {
  adminArchive,
  adminArchiveInput,
  adminAssignCoordinator,
  adminAssignInput,
  adminCancel,
  adminCancelInput,
  adminComplaint,
  adminComplaintInput,
  adminDecline,
  adminDeclineInput,
  adminForceClose,
  adminForceCloseInput,
  adminOverride,
  adminOverrideInput,
  adminReview,
  adminReviewInput,
  planStanding,
  type AdminPlanCaller,
} from './plans/admin.js';
import { adminJournalQuery, adminListQuery, adminState, consoleOrderVisible, detail, inView, listFilter, listRow, sortRows, viewCounts, type ConsoleOrderViewer } from './plans/console.js';
import { SettingsService } from './settings.js';
import { wsPublisher } from '../ws/publisher.js';

/** Who is calling: always a host, and for writes an agent identity. */
export interface PlanContext {
  host: Pick<Host, 'id'>;
  caller: PlanCaller | null;
}

export interface PlansServiceDeps {
  db: Database;
  keyring: Keyring;
  publicBaseUrl?: string;
  /** Plan event notices (§4.4); omitted, writes send none. */
  notify?: PlanNotifier;
  /** The agent portal: one prompt per decision batch (`plans/portal.ts`). Omitted, batches stay in the console inbox. */
  portal?: PlanPortalSender;
}

/** The native principal of this `/mcp` call, resolved to its agent address; null without one. */
export function nativePlanCaller(snapshot: OwnerStateSnapshot): PlanCaller | null {
  const principal = currentNativePrincipal();
  if (!principal) return null;
  const { session } = ownedNativeSession(snapshot, principal.sessionId, principal.bridgeToken);
  if (!session.agentBusAddressId) return null;
  const generation = session.bindingGeneration;
  return {
    principal: `agent:${session.agentBusAddressId}`,
    addressId: session.agentBusAddressId,
    sessionId: session.id,
    bindingGeneration: generation,
    hostId: session.hostId,
    engine: session.engine,
    revalidate: (current) => {
      ownedNativeSession(current, principal.sessionId, principal.bridgeToken, { generation });
    },
  };
}

type Write = (work: PlanWork, caller: PlanCaller, args: never, deps: PlanDeps) => Record<string, unknown>;

export class PlansService {
  constructor(private readonly deps: PlansServiceDeps) {}

  private get planDeps(): PlanDeps {
    return { keyring: this.deps.keyring, baseUrl: this.deps.publicBaseUrl };
  }

  private snapshot(): OwnerStateSnapshot {
    const owner = ownerRuntimeFor(this.deps.db);
    owner.assertOwner();
    return owner.state.snapshot();
  }

  /** The `/mcp` caller context: the host, plus the agent identity the transport proved. */
  context(host: Pick<Host, 'id'>): PlanContext {
    return { host, caller: nativePlanCaller(this.snapshot()) };
  }

  /** Listing gate (D13): on, or draining for a host whose address still holds an open plan role. */
  async toolsVisible(host: Pick<Host, 'id'>): Promise<boolean> {
    const snapshot = this.snapshot();
    return plansEnabled(snapshot) || hostHoldsPlanRole(snapshot, host.id);
  }

  async getEnabled(): Promise<boolean> {
    return plansEnabled(this.snapshot());
  }

  // ── writes ──────────────────────────────────────────────────────────────

  private async write<S extends z.ZodType>(kind: string, schema: S, input: unknown, context: PlanContext, run: Write) {
    const args = parseInput(schema, input) as z.infer<S> & { request_id: string; dry_run?: boolean; plan?: string };
    const caller = context.caller;
    if (!caller) throw planErrors.identity();
    const before = this.stepsBefore(args as { plan?: string; step?: string; steps?: Array<{ step: string }> });
    let boardEvents: StagedBoardEvent[] = [];
    const result = await runPlanCommand({
      runtime: ownerRuntimeFor(this.deps.db),
      caller,
      requestId: args.request_id,
      kind,
      payload: commandPayload(args as Record<string, unknown>),
      dryRun: args.dry_run === true,
      prepare: (work) => {
        const out = run(work, caller, args as never, this.planDeps);
        boardEvents = stagedBoardEvents(work.ctx);
        return out;
      },
    });
    if (!result.dry_run && !result.replayed) {
      // Board events a plan command staged (a question asked) reach the console like any board write.
      if (boardEvents.length) boardWriteCommitted({ actor: planBoardActor(caller, caller.addressId), name: `plan.${kind}`, events: boardEvents });
      const portal = result.portal as { prompt_id?: string; state?: string } | undefined;
      if (portal?.prompt_id) {
        const native = currentNativePrincipal();
        portal.state = await sendBatchPrompt(this.deps.portal, this.snapshot(), native ? { sessionId: native.sessionId, token: native.bridgeToken, hostId: caller.hostId } : undefined, String(result.plan_id), portal.prompt_id);
      }
    }
    // plan.changed and plans.changed are published by the owner's plan observer (plans/presence.ts) for every writer.
    if (!result.dry_run && !result.replayed && before.length) await noticeStepMoved(this.deps.notify, this.snapshot(), before, caller.addressId);
    return result;
  }

  /** The steps a write names, as they stood before the write: the notice compares against them. */
  private stepsBefore(args: { plan?: string; step?: string; steps?: Array<{ step: string }> }): Array<{ id: string; status: string }> {
    const keys = args.steps?.map((entry) => entry.step) ?? (args.step ? [args.step] : []);
    if (!this.deps.notify || !args.plan || !keys.length) return [];
    try {
      const snapshot = this.snapshot();
      const plan = findPlan(snapshot, args.plan);
      return plan ? liveView(snapshot, plan).steps.filter((row) => keys.includes(row.stepKey)).map((step) => ({ id: step.id, status: step.status })) : [];
    } catch {
      return [];
    }
  }

  create(input: unknown, context: PlanContext) {
    return this.write('create', planCreateInput, input, context, createPlan as Write);
  }
  update(input: unknown, context: PlanContext) {
    return this.write('update', planUpdateInput, input, context, updatePlan as Write);
  }
  coordinate(input: unknown, context: PlanContext) {
    return this.write('coordinate', planCoordinateInput, input, context, coordinatePlan as Write);
  }
  step(input: unknown, context: PlanContext) {
    return this.write('step', planStepInput, input, context, stepCommand as Write);
  }
  check(input: unknown, context: PlanContext) {
    return this.write('check', planCheckInput, input, context, checkCommand as Write);
  }
  review(input: unknown, context: PlanContext) {
    return this.write('review', planReviewInput, input, context, reviewCommand as Write);
  }
  complaint(input: unknown, context: PlanContext) {
    return this.write('complaint', planComplaintInput, input, context, complaintCommand as Write);
  }
  decision(input: unknown, context: PlanContext) {
    return this.write('decision', planDecisionInput, input, context, decisionCommand as Write);
  }
  async ledger(input: unknown, context: PlanContext) {
    if (input && typeof input === 'object' && ['delete', 'remove', 'purge'].includes(String((input as { action?: unknown }).action)))
      throw planErrors.noDelete();
    return this.write('ledger', planLedgerInput, input, context, ledgerCommand as Write);
  }
  journal(input: unknown, context: PlanContext) {
    return this.write('journal', planJournalInput, input, context, journalCommand as Write);
  }
  complete(input: unknown, context: PlanContext) {
    return this.write('complete', planCompleteInput, input, context, completePlan as Write);
  }

  // ── reads ───────────────────────────────────────────────────────────────

  private roleIn(view: PlanView, caller: PlanCaller | null, token?: string): BriefViewer {
    if (!caller) return { role: 'none' };
    if (view.plan.coordinatorAddressId === caller.addressId) return { role: 'coordinator' };
    const own = view.steps.filter((step) => step.assigneeAddressId === caller.addressId && !['accepted', 'dropped', 'declined'].includes(step.status));
    if (own.length) return { role: 'assignee', stepKeys: own.map((step) => step.stepKey) };
    if (token) {
      const handoff = view.handoffs.find((row) => row.tokenHash === sha256Hex(token) && row.state === 'active');
      if (handoff) return { role: 'handoff', handoffLabel: handoff.label, stepKeys: [view.steps.find((step) => step.id === handoff.stepId)?.stepKey ?? ''] };
    }
    return { role: 'none' };
  }

  /** D18: the verbatim order goes to participants only (and to admins, through the console routes). */
  private participant(view: PlanView, caller: PlanCaller | null, viewer: BriefViewer, token?: string): boolean {
    if (!caller) return false;
    if (viewer.role !== 'none') return true;
    const requester = view.plan.requester as { kind?: string; id?: string };
    if (requester.kind === 'agent' && requester.id === caller.addressId) return true;
    if (token && view.steps.some((step) => step.claimTokenHash === sha256Hex(token) && step.assigneeAddressId === caller.addressId)) return true;
    return false;
  }

  async list(input: unknown, context: PlanContext) {
    const args = parseInput(planListInput, input);
    const snapshot = this.snapshot();
    let projectId: number | undefined;
    if (args.project_slug) {
      const project = snapshot.table('coordProjects').by('slug', args.project_slug.toLowerCase())[0];
      if (!project) return { items: [], next_cursor: null };
      projectId = project.id;
    }
    const mine = context.caller ? new Map(planRolesFor(snapshot, context.caller.addressId).map((entry) => [entry.plan.id, entry.role])) : new Map<string, PlanRole>();
    if (args.mine && !context.caller) throw planErrors.identity();
    const rows = (snapshot.table('plans').all() as PlanHead[])
      .filter((plan) => (args.state ? plan.state === args.state : !plan.archivedAt))
      .filter((plan) => projectId === undefined || plan.projectId === projectId)
      .filter((plan) => !args.mine || mine.has(plan.id))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug));
    const offset = Number(args.cursor ?? 0);
    const limit = args.limit ?? 20;
    const items = rows.slice(offset, offset + limit).map((plan) => {
      const view = liveView(snapshot, plan);
      return {
        id: plan.id,
        slug: plan.slug,
        title: plan.title,
        state: plan.state,
        outcome: plan.outcome,
        standing: planStanding(plan, view.decisions, coordinatorConnected(snapshot, plan)),
        your_role: mine.get(plan.id) ?? 'none',
        current_step: currentStep(view)?.stepKey ?? null,
        steps: { accepted: view.steps.filter((step) => step.status === 'accepted').length, total: view.steps.length },
        open_operator_decisions: view.decisions.filter((decision) => decision.state === 'asked').length,
        updated_at: plan.updatedAt,
      };
    });
    return { items, next_cursor: offset + limit < rows.length ? String(offset + limit) : null };
  }

  /** Where am I: this address's plan roles with ready and blocked steps, and the brief. Read-only. */
  async next(input: unknown, context: PlanContext) {
    const args = parseInput(planNextInput, input);
    const snapshot = this.snapshot();
    const caller = context.caller;
    let entries: Array<{ plan: PlanHead; viewer: BriefViewer }>;
    if (args.plan) {
      const plan = findPlan(snapshot, args.plan);
      if (!plan) throw planErrors.notFound();
      entries = [{ plan, viewer: this.roleIn(await viewOf(this.deps.db, snapshot, plan), caller) }];
    } else {
      if (!caller) return { brief: null, plans: [], note: 'No agent identity on this call; pass plan to read one plan.' };
      entries = planRolesFor(snapshot, caller.addressId).map((entry) => ({ plan: entry.plan, viewer: { role: entry.role, stepKeys: entry.stepKeys } }));
    }
    const plans = [];
    let brief: string | null = null;
    for (const entry of entries) {
      const view = await viewOf(this.deps.db, snapshot, entry.plan);
      brief ??= renderPlanBrief(view, entry.viewer);
      plans.push({
        id: entry.plan.id,
        slug: entry.plan.slug,
        state: entry.plan.state,
        revision: entry.plan.revision,
        role: entry.viewer.role,
        your_steps: entry.viewer.stepKeys ?? [],
        next_ready: view.steps.filter((step) => isReady(step, view.steps, view.decisions)).slice(0, 5).map((step) => ({ step_key: step.stepKey, title: step.title, goal: step.goal })),
        blocked: view.steps
          .filter((step) => step.status === 'blocked' || (step.status === 'pending' && !isReady(step, view.steps, view.decisions)))
          .slice(0, 10)
          .map((step) => ({ step_key: step.stepKey, status: step.status, waiting_on: step.status === 'blocked' ? step.blockedReason : waitingOn(step, view.steps, view.decisions) })),
        coordinator_connected: coordinatorConnected(snapshot, entry.plan),
      });
    }
    // D16: with two or more plan roles, auto-recording is ambiguous; list what is not in any ledger.
    const unrecorded = caller && !args.plan && entries.length >= 2 ? unrecordedServerResources(snapshot, caller.addressId) : [];
    return { brief, plans, ...(unrecorded.length ? { unrecorded_server_resources: unrecorded } : {}) };
  }

  async get(input: unknown, context: PlanContext) {
    const args = parseInput(planGetInput, input);
    if ((args.state || args.compact) && args.section !== 'ledger') throw planErrors.validation('state and compact need section ledger', 'section');
    const snapshot = this.snapshot();
    const plan = findPlan(snapshot, args.plan);
    if (!plan) throw planErrors.notFound();
    const caller = context.caller;
    if (args.revision !== undefined) {
      const [row] = await this.deps.db.select().from(planRevisions).where(and(eq(planRevisions.planId, plan.id), eq(planRevisions.revision, args.revision))).limit(1);
      if (!row) throw planErrors.notFound('Revision');
      return { plan: planSummary(plan), revision: { revision: row.revision, kind: row.kind, at: row.at, actor: row.actor, diff: row.diff, snapshot: JSON.parse(row.snapshot) as unknown } };
    }
    const view = await viewOf(this.deps.db, snapshot, plan);
    const viewer = this.roleIn(view, caller, args.token);
    const section = args.section;
    const out: Record<string, unknown> = { plan: planSummary(plan), your_role: viewer.role };
    const want = (name: string) => section === name || section === 'full' || (section === undefined && (name === 'brief' || name === 'steps'));
    if (want('brief')) out.brief = renderPlanBrief(view, viewer);
    if (want('base')) out.base = await this.base(view, caller, viewer, args.token);
    if (want('start')) out.start = plan.startState;
    if (want('target')) out.target = plan.target;
    if (want('steps')) out.steps = view.steps.map((step) => ({ ...stepView(step, view.handoffs), ready: isReady(step, view.steps, view.decisions) }));
    if (section === 'step') {
      if (!args.step) throw planErrors.validation('section step needs step', 'step');
      const step = view.steps.find((row) => row.stepKey === args.step);
      if (!step) throw planErrors.notFound('Step');
      out.step = {
        ...stepView(step, view.handoffs),
        ready: isReady(step, view.steps, view.decisions),
        waiting_on: waitingOn(step, view.steps, view.decisions),
        complaints: view.complaints.filter((complaint) => complaint.stepId === step.id).map((complaint) => complaintView(complaint, view.steps)),
        ledger: view.ledger.filter((entry) => entry.stepId === step.id).map((entry) => ledgerView(entry, view.steps)),
      };
    }
    if (want('decisions')) out.decisions = view.decisions.map(decisionView);
    if (want('complaints')) out.complaints = view.complaints.map((complaint) => complaintView(complaint, view.steps));
    if (want('ledger')) out.ledger = ledgerInState(view.ledger, args.state).map((entry) => (args.compact ? ledgerCompactView : ledgerView)(entry, view.steps));
    if (want('handoffs')) out.handoffs = view.handoffs.map(handoffView);
    if (section === 'journal' || section === 'full') out.journal = await this.journalPage(plan.id, args.step, args.cursor, args.limit);
    if (section === 'checks' || section === 'full') out.checks = await this.checksPage(view, args.step, args.cursor, args.limit);
    if (plan.state === 'completed') out.report = (view.plan as unknown as { report?: unknown }).report ?? null;
    return out;
  }

  private async base(view: PlanView, caller: PlanCaller | null, viewer: BriefViewer, token?: string) {
    const plan = view.plan;
    const participant = this.participant(view, caller, viewer, token);
    let order: string | null = null;
    if (participant) {
      const [row] = await this.deps.db.select({ orderEnc: plansTable.orderEnc }).from(plansTable).where(eq(plansTable.id, plan.id)).limit(1);
      order = row ? decrypt(row.orderEnc, this.deps.keyring) : null;
    }
    return {
      title: plan.title,
      slug: plan.slug,
      project_id: plan.projectId,
      card_ref: plan.cardRef,
      requester: plan.requester,
      ...(participant ? { order } : {}),
      order_sha256: plan.orderSha256,
      order_visible: participant,
      order_source: plan.orderSource,
      repo: plan.repo,
      host_ids: plan.hostIds,
      rules: plan.rules,
      created_by: plan.createdBy,
      created_at: plan.createdAt,
    };
  }

  private async journalPage(planId: string, stepKey: string | undefined, cursor: string | undefined, limit = 50) {
    const rows = await this.deps.db
      .select()
      .from(planJournal)
      .where(and(eq(planJournal.planId, planId), cursor ? lt(planJournal.seq, Number(cursor)) : undefined, stepKey ? eq(planJournal.stepKey, stepKey) : undefined))
      .orderBy(desc(planJournal.seq))
      .limit(limit + 1);
    return {
      items: rows.slice(0, limit).map((row) => ({ seq: row.seq, at: row.at, kind: row.kind, step_key: row.stepKey, text: row.text, actor: row.actor })),
      next_cursor: rows.length > limit ? String(rows[limit - 1]!.seq) : null,
    };
  }

  private async checksPage(view: PlanView, stepKey: string | undefined, cursor: string | undefined, limit = 50) {
    const step = stepKey ? view.steps.find((row) => row.stepKey === stepKey) : undefined;
    if (stepKey && !step) throw planErrors.notFound('Step');
    const offset = Number(cursor ?? 0);
    const rows = await this.deps.db
      .select()
      .from(planChecks)
      .where(and(eq(planChecks.planId, view.plan.id), step ? eq(planChecks.stepId, step.id) : undefined))
      .orderBy(desc(planChecks.ranAt), asc(planChecks.id))
      .limit(limit + 1)
      .offset(offset);
    const keys = new Map(view.steps.map((row) => [row.id, row.stepKey]));
    return {
      items: rows.slice(0, limit).map((row) => ({
        id: row.id,
        step_key: keys.get(row.stepId) ?? null,
        name: row.name,
        command: row.command,
        outcome: row.outcome,
        counts: row.counts,
        commit_sha: row.commitSha,
        log_ref: row.logRef,
        ran_by: row.ranBy,
        ran_at: row.ranAt,
      })),
      next_cursor: rows.length > limit ? String(offset + limit) : null,
    };
  }

  // ── console (admin routes, §4.3) ────────────────────────────────────────

  async adminState() {
    return adminState(this.snapshot());
  }

  async setEnabled(enabled: boolean) {
    await new SettingsService(this.deps.db).setFlag(PLANS_ENABLED_FLAG, enabled, { publish: false });
    wsPublisher.publish('settings.changed', { kind: 'plans', enabled });
    wsPublisher.publish('plans.changed', { module: true, enabled });
    return this.adminState();
  }

  async adminList(query: unknown) {
    const args = parseInput(adminListQuery, query);
    const snapshot = this.snapshot();
    const now = Date.now();
    const filter = listFilter(snapshot, args);
    const heads = (snapshot.table('plans').all() as PlanHead[]).filter(filter);
    // Sorting never needs cold data: a completed plan has no operator decision and no lost coordinator.
    const rows = heads.map((plan) => listRow(snapshot, liveView(snapshot, plan), now));
    const attention = args.attention === '1' || args.attention === 'true';
    const asked = attention ? rows.filter((row) => row.needs_operator) : rows;
    const sorted = sortRows(args.view ? asked.filter((row) => inView(args.view!, row.standing)) : asked);
    const offset = Number(args.cursor ?? 0);
    const limit = args.limit ?? 50;
    const page = sorted.slice(offset, offset + limit);
    // Completed plans keep only their head in RAM; the page's step counts come from their final snapshots.
    for (const [index, row] of page.entries()) {
      if (row.state !== 'completed') continue;
      const head = snapshot.table('plans').get(row.id) as PlanHead;
      page[index] = listRow(snapshot, await viewOf(this.deps.db, snapshot, head), now);
    }
    return {
      enabled: adminState(snapshot).enabled,
      needs_operator: rows.filter((row) => row.needs_operator).length,
      active: rows.filter((row) => row.state === 'active').length,
      // Over what the search and the filters leave, whichever tab is open.
      views: viewCounts(asked),
      items: page,
      next_cursor: offset + limit < sorted.length ? String(offset + limit) : null,
    };
  }

  private async adminPlan(ref: string) {
    const snapshot = this.snapshot();
    const plan = findPlan(snapshot, ref);
    if (!plan) throw planErrors.notFound();
    return { snapshot, plan };
  }

  async adminGet(ref: string, viewer: ConsoleOrderViewer) {
    const { snapshot, plan } = await this.adminPlan(ref);
    const view = await viewOf(this.deps.db, snapshot, plan);
    let order: string | null = null;
    if (consoleOrderVisible(plan, viewer)) {
      const [row] = await this.deps.db.select({ orderEnc: plansTable.orderEnc }).from(plansTable).where(eq(plansTable.id, plan.id)).limit(1);
      order = row ? decrypt(row.orderEnc, this.deps.keyring) : null;
    }
    return { enabled: adminState(snapshot).enabled, ...detail(snapshot, view, order) };
  }

  async adminJournal(ref: string, query: unknown) {
    const args = parseInput(adminJournalQuery, query);
    const { plan } = await this.adminPlan(ref);
    return this.journalPage(plan.id, args.step, args.cursor, args.limit);
  }

  async adminChecks(ref: string, query: unknown) {
    const args = parseInput(adminJournalQuery, query);
    const { snapshot, plan } = await this.adminPlan(ref);
    return this.checksPage(await viewOf(this.deps.db, snapshot, plan), args.step, args.cursor, args.limit);
  }

  async adminRevision(ref: string, revision: number) {
    const { plan } = await this.adminPlan(ref);
    const [row] = await this.deps.db.select().from(planRevisions).where(and(eq(planRevisions.planId, plan.id), eq(planRevisions.revision, revision))).limit(1);
    if (!row) throw planErrors.notFound('Revision');
    return { plan: planSummary(plan), revision: { revision: row.revision, kind: row.kind, at: row.at, actor: row.actor, diff: row.diff, snapshot: JSON.parse(row.snapshot) as unknown } };
  }

  private async adminWrite<S extends z.ZodType>(kind: string, schema: S, input: unknown, admin: AdminPlanCaller, run: (work: PlanWork, args: z.infer<S>) => Record<string, unknown>) {
    const args = parseInput(schema, input) as z.infer<S> & { request_id: string };
    return executePlanCommand(ownerRuntimeFor(this.deps.db), {
      principal: `admin:${admin.userId}`,
      requestId: args.request_id,
      kind: `admin.${kind}`,
      payload: commandPayload(args as Record<string, unknown>),
      prepare: (work) => run(work, args),
    });
  }

  adminReview(ref: string, step: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('review', adminReviewInput, input, admin, (work, args) => adminReview(work, admin, ref, step, args, this.planDeps));
  }
  adminDecline(ref: string, step: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('decline', adminDeclineInput, input, admin, (work, args) => adminDecline(work, admin, ref, step, args, this.planDeps));
  }
  adminComplaint(ref: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('complaint', adminComplaintInput, input, admin, (work, args) => adminComplaint(work, admin, ref, args, this.planDeps));
  }
  adminOverride(ref: string, decision: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('override', adminOverrideInput, input, admin, (work, args) => adminOverride(work, admin, ref, decision, args, this.planDeps));
  }
  adminAssign(ref: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('coordinator', adminAssignInput, input, admin, (work, args) => adminAssignCoordinator(work, admin, ref, args, this.planDeps));
  }
  adminCancel(ref: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('cancel', adminCancelInput, input, admin, (work, args) => adminCancel(work, admin, ref, args, this.planDeps));
  }
  adminForceClose(ref: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('force_close', adminForceCloseInput, input, admin, (work, args) => adminForceClose(work, admin, ref, args, this.planDeps));
  }
  adminArchive(ref: string, input: unknown, admin: AdminPlanCaller) {
    return this.adminWrite('archive', adminArchiveInput, input, admin, (work) => adminArchive(work, admin, ref, this.planDeps));
  }

  /**
   * `agent_self.plan`: this address's active plan role with its brief; with
   * several, the most recently updated one and how many others. The session's
   * `plan_brief_digest` (`sessionBrief`) is the digest of this same text.
   */
  async selfPlan(addressId: string): Promise<Record<string, unknown> | null> {
    const found = addressBrief(this.snapshot(), addressId);
    if (!found) return null;
    return {
      id: found.entry.plan.id,
      slug: found.entry.plan.slug,
      role: found.entry.role,
      current_step: found.currentStep,
      brief: found.brief,
      others: found.others,
    };
  }

  /**
   * L2 (§5.2): `plan_brief` and `plan_brief_digest` for a session's poll and
   * self responses; only for a cxx announcing `plan_notice_version >= 1`, and
   * only while the module is on. `text: false` sends the digest alone (the self
   * response already carries the text in `plan.brief`).
   */
  sessionBrief(sessionId: string, options: { text?: boolean } = {}) {
    return sessionBriefFields(this.snapshot(), sessionId, options);
  }

  /** The plan-approval sentence for this address (`planApprovalNote`); null while the module is off. */
  approvalNote(addressId: string): string | null {
    return planApprovalNote(this.snapshot(), addressId);
  }

  /** Exposed for tests and the console: the digest of a brief as L2 compares it. */
  static briefDigest(brief: string): string {
    return briefDigest(brief);
  }
}
