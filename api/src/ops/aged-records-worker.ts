import type { FastifyInstance } from 'fastify';
import { asc, inArray, lte } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { adminAudit } from '../control-plane/state/admin.js';
import {
  agentTransferEvents, agentTransfers, gitClones, gitMergeRequests, gitWorktrees,
  planChecks, planComplaints, planDecisions, planHandoffs, planJournal, planLedgerEntries, planRevisions, planSteps, plans,
} from '../db/schema.js';
import { mutateOwnerState, requireOwnerRuntime, type OwnerRuntime } from '../control-plane/state/runtime.js';
import { RETENTION_BATCH_SIZE, RETENTION_BATCH_YIELD_MS } from '../services/server-retention/guards.js';
import { AGED_RECORD_DAYS, serverRetentionPolicy } from '../services/server-retention/policy.js';
import { startOwnerWorker } from './owner-worker.js';

const DAY = 86_400_000;
const FIRST_RUN_MS = 10 * 60_000;
const EVENT_BATCH = 1000;

const used = (...stamps: Array<string | null>) => Math.max(...stamps.map((stamp) => (stamp ? Date.parse(stamp) : -Infinity)));
const chunks = <T>(rows: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(rows.length / RETENTION_BATCH_SIZE) }, (_, i) =>
    rows.slice(i * RETENTION_BATCH_SIZE, (i + 1) * RETENTION_BATCH_SIZE));

/** One batch of ended transfers whose file is gone, with their audit trail. Returns the deleted rows. */
export async function purgeAgedTransfers(runtime: OwnerRuntime, now = Date.now()): Promise<number> {
  const cutoff = now - AGED_RECORD_DAYS * DAY;
  let removed = 0;
  await mutateOwnerState(runtime, {
    kind: 'retention.transfers',
    payload: {},
    prepare(context) {
      const ids = context.snapshot.table('agentTransfers').all()
        .filter((row) => ['expired', 'deleted'].includes(row.status) && row.purgedAt && used(row.updatedAt, row.purgedAt) <= cutoff)
        .slice(0, RETENTION_BATCH_SIZE)
        .map((row) => row.id);
      if (!ids.length) return null;
      context.write(async (tx) => {
        const [events] = await tx.delete(agentTransferEvents).where(inArray(agentTransferEvents.transferId, ids)).limit(EVENT_BATCH);
        removed = events.affectedRows;
        // A long trail takes several batches; its transfer goes with the last one.
        if (events.affectedRows === EVENT_BATCH) return;
        await tx.delete(agentTransfers).where(inArray(agentTransfers.id, ids));
        for (const id of ids) context.draft.remove('agentTransfers', id);
        removed += ids.length;
      });
      return null;
    },
  });
  return removed;
}

/**
 * One batch of Git Director history: completed merge requests first, then worktrees nobody
 * uses or waits for, then clones without either. Returns the deleted rows.
 */
export async function purgeAgedGitRecords(runtime: OwnerRuntime, now = Date.now()): Promise<number> {
  const cutoff = now - AGED_RECORD_DAYS * DAY;
  let removed = 0;
  await mutateOwnerState(runtime, {
    kind: 'retention.git',
    payload: {},
    prepare(context) {
      context.write(async (tx) => {
        const { snapshot, draft } = context;
        // Owner state holds every open request but only the newest completed ones, so ask SQL.
        const requests = await tx.select({ id: gitMergeRequests.id }).from(gitMergeRequests)
          .where(lte(gitMergeRequests.completedAt, new Date(cutoff).toISOString()))
          .orderBy(asc(gitMergeRequests.completedAt)).limit(RETENTION_BATCH_SIZE);
        if (requests.length) {
          await tx.delete(gitMergeRequests).where(inArray(gitMergeRequests.id, requests.map((row) => row.id)));
          for (const { id } of requests) draft.remove('gitMergeRequests', id);
          removed = requests.length;
          return;
        }
        const wanted = new Set(snapshot.table('gitMergeRequests').all()
          .flatMap((row) => row.completedAt ? [] : [row.worktreeId, row.holderWorktreeId]));
        const liveSession = (id: string | null) => {
          const session = id ? snapshot.sessions.get(id) : undefined;
          return Boolean(session && !session.endedAt);
        };
        const worktrees = snapshot.table('gitWorktrees').all().filter((row) =>
          !['active', 'uncertain'].includes(row.status) && !wanted.has(row.id) && !liveSession(row.agentSessionId) &&
          used(row.heartbeatAt, row.releasedAt, row.updatedAt) <= cutoff);
        for (const batch of chunks(worktrees.map((row) => row.id))) {
          const kept = new Set((await tx.selectDistinct({ id: gitMergeRequests.worktreeId }).from(gitMergeRequests)
            .where(inArray(gitMergeRequests.worktreeId, batch))).map((row) => row.id));
          const ids = batch.filter((id) => !kept.has(id));
          if (!ids.length) continue;
          await tx.delete(gitWorktrees).where(inArray(gitWorktrees.id, ids));
          for (const id of ids) draft.remove('gitWorktrees', id);
          removed = ids.length;
          return;
        }
        const occupied = new Set(snapshot.table('gitWorktrees').all().map((row) => row.cloneId));
        const clones = snapshot.table('gitClones').all().filter((row) => !occupied.has(row.id) && used(row.lastSeenAt) <= cutoff);
        for (const batch of chunks(clones.map((row) => row.id))) {
          const kept = new Set((await tx.selectDistinct({ id: gitMergeRequests.cloneId }).from(gitMergeRequests)
            .where(inArray(gitMergeRequests.cloneId, batch))).map((row) => row.id));
          const ids = batch.filter((id) => !kept.has(id));
          if (!ids.length) continue;
          await tx.delete(gitClones).where(inArray(gitClones.id, ids));
          for (const id of ids) draft.remove('gitClones', id);
          removed = ids.length;
          return;
        }
      });
      return null;
    },
  });
  return removed;
}

/** The plan tables that hang off a plan, children before the plan row. */
const PLAN_CHILD_TABLES = [planChecks, planJournal, planRevisions, planSteps, planHandoffs, planComplaints, planDecisions, planLedgerEntries] as const;
const PLAN_BATCH = 20;

/**
 * Card #2 D15: whole finished plans (state `completed`, whatever the outcome,
 * archived or not), `plan_days` after completion. Off unless the operator set
 * `plan_days` in Server history; an active, draft or closing plan is never
 * touched. One batch per call; the deletion and its audit row (`plan.retention_deleted`)
 * commit together. Returns the deleted plans.
 */
export async function purgeFinishedPlans(runtime: OwnerRuntime, now = Date.now()): Promise<number> {
  let removed = 0;
  await mutateOwnerState(runtime, {
    kind: 'retention.plans',
    payload: {},
    prepare(context) {
      const days = serverRetentionPolicy(context.snapshot).plan_days;
      if (days === null) return null;
      const cutoff = now - days * DAY;
      const victims = context.snapshot.table('plans').all()
        .filter((row) => row.state === 'completed' && Date.parse(row.completedAt ?? row.updatedAt) <= cutoff)
        .sort((a, b) => (a.completedAt ?? a.updatedAt).localeCompare(b.completedAt ?? b.updatedAt))
        .slice(0, PLAN_BATCH);
      if (!victims.length) return null;
      const ids = victims.map((row) => row.id);
      adminAudit(context, 'plan.retention_deleted', {
        plan_days: days,
        count: victims.length,
        plans: victims.map((row) => ({ id: row.id, slug: row.slug, title: row.title, outcome: row.outcome, completed_at: row.completedAt })),
      });
      context.write(async (tx) => {
        for (const table of PLAN_CHILD_TABLES) await tx.delete(table).where(inArray(table.planId, ids));
        await tx.delete(plans).where(inArray(plans.id, ids));
        for (const name of ['planSteps', 'planHandoffs', 'planComplaints', 'planDecisions', 'planLedgerEntries'] as const)
          for (const row of context.draft.table(name).all()) if (ids.includes(row.planId)) context.draft.remove(name, row.id);
        for (const id of ids) context.draft.remove('plans', id);
        removed = ids.length;
      });
      return null;
    },
  });
  return removed;
}

const PURGES = { transfers: purgeAgedTransfers, git: purgeAgedGitRecords, plans: purgeFinishedPlans };
/** Once a day, in batches with a pause between them, until nothing old is left. */
export function startAgedRecordsWorker(app: FastifyInstance, db: Database): void {
  const runtime = requireOwnerRuntime(db);
  const dueAt = Date.now() + FIRST_RUN_MS;
  const totals = { transfers: 0, git: 0, plans: 0 };
  startOwnerWorker(app, db, {
    name: 'aged-records',
    tables: [],
    select: () => Object.keys(PURGES).map((key) => ({ key, revision: 'daily', dueAt })),
    async run({ key }) {
      const kind = key as keyof typeof PURGES;
      const removed = await PURGES[kind](runtime);
      totals[kind] += removed;
      if (removed) return { retryAfterMs: RETENTION_BATCH_YIELD_MS };
      if (totals[kind]) app.log.info({ kind, removed: totals[kind], days: kind === 'plans' ? undefined : AGED_RECORD_DAYS }, 'old records deleted');
      totals[kind] = 0;
      return { retryAfterMs: DAY };
    },
    retryMs: FIRST_RUN_MS,
    error: (err) => app.log.error({ err }, 'old record cleanup failed'),
  });
}
