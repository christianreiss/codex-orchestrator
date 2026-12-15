/**
 * The automatic resource ledger (D16) and server-ref verification (§7).
 *
 * Server-visible resources are recorded in the plan ledger inside the command
 * that creates them, and verified inside the command that ends them (D19: one
 * owner command per action). The owned tables are watched through one owner
 * command observer (`observeOwnerCommands`), so every path counts: the tool call,
 * an operator eviction, an expiry sweep. Slop jobs are cold (no row in RAM), so
 * `slop-jobs.ts` calls the explicit stage functions below.
 *
 * Attribution is the acting address of the call, never the stored row alone:
 * the native principal the cxx broker forwarded on `/mcp`, the command principal
 * (`agent:` or `session:`), or the bridge session a row records as its creator.
 * Recorded only when that address holds exactly one open plan role; with two it
 * is ambiguous, and `plan_next` lists the resource instead.
 *
 * Verification is a server fact: an entry whose referenced row reached its
 * terminal state becomes `verified` with method `server`. `reconcileServerRefs`
 * repeats the check before completion, cancel and force-close.
 */
import { randomUUID } from 'node:crypto';
import type { OwnerCommandObservation, OwnerMutationContext } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { OwnedTableName } from '../../control-plane/state/catalog.js';
import { nowIso } from '../../util/timestamp.js';
import { WATCHDOG_LIVE } from '../watchdog-lifecycle.js';
import { planErrors, type LedgerRow, type PlanActor, type PlanHead } from './contract.js';
import { PlanWork } from './owner.js';
import { stageJournal } from './journal.js';
import { flat } from './brief.js';
import { planRolesFor } from './module.js';
import type { TableSource } from './store.js';

export type ServerRefTable =
  | 'agent_resource_claims'
  | 'git_worktrees'
  | 'git_merge_requests'
  | 'agent_transfers'
  | 'slop_jobs'
  | 'agent_watchdogs'
  | 'agent_schedules';

type Row = Record<string, unknown>;
type View = Pick<OwnerStateSnapshot, 'table'>;

interface Watched {
  ref: ServerRefTable;
  kind: string;
  live(row: Row): boolean;
  locator(row: Row, view: View): string;
  hostId?(row: Row): number | null;
  /** The creator recorded by the row, for bridge paths that carry no command principal. */
  creator?(row: Row, view: View): string | null;
  /** Rows that belong to another watched resource (a watchdog's schedule) are not separate entries. */
  skip?(row: Row, view: View): boolean;
}

const sessionAddress = (view: View, sessionId: unknown): string | null =>
  typeof sessionId === 'string' ? ((view.table('agentSessions').get(sessionId)?.agentBusAddressId as string | null | undefined) ?? null) : null;

/** `agent:<address>` or `session:<id>`; host, admin and system principals name no agent. */
function principalAddress(view: View, principal: unknown): string | null {
  if (typeof principal !== 'string') return null;
  if (principal.startsWith('agent:')) return principal.slice(6).toLowerCase() || null;
  if (principal.startsWith('session:')) return sessionAddress(view, principal.slice(8));
  return null;
}

export const WATCHED_TABLES: Partial<Record<OwnedTableName, Watched>> = {
  agentResourceClaims: {
    ref: 'agent_resource_claims',
    kind: 'claim',
    live: (row) => ['active', 'waiting', 'uncertain'].includes(String(row.state)),
    locator: (row) => {
      const resources = Array.isArray(row.resources) ? (row.resources as Row[]) : [];
      const named = resources.map((resource) => flat(resource.path ?? resource.branch ?? resource.key ?? resource.service ?? resource.kind, 120)).filter(Boolean);
      return flat(`${named.join(', ') || 'claim'} (${flat(row.purpose, 200)})`, 1000);
    },
    creator: (row, view) => sessionAddress(view, row.sessionId),
  },
  gitWorktrees: {
    ref: 'git_worktrees',
    kind: 'worktree',
    live: (row) => !row.releasedAt,
    locator: (row) => String(row.worktreePath),
    hostId: (row) => (typeof row.hostId === 'number' ? row.hostId : null),
    creator: (row, view) => (row.agentBusAddressId as string | null) ?? sessionAddress(view, row.agentSessionId),
  },
  gitMergeRequests: {
    ref: 'git_merge_requests',
    kind: 'merge_request',
    live: (row) => !row.completedAt,
    locator: (row, view) => {
      const worktree = view.table('gitWorktrees').get(String(row.worktreeId));
      return flat(`${worktree?.branch ?? 'worktree'} → ${row.targetBranch}`, 1000);
    },
    creator: (row, view) => {
      const worktree = view.table('gitWorktrees').get(String(row.worktreeId));
      return (worktree?.agentBusAddressId as string | null | undefined) ?? null;
    },
  },
  agentWatchdogs: {
    ref: 'agent_watchdogs',
    kind: 'watchdog',
    live: (row) => WATCHDOG_LIVE.includes(String(row.status)),
    locator: (row) => flat(`watchdog ${row.taskKey}`, 1000),
    creator: (row, view) => principalAddress(view, row.createdBy),
  },
  agentSchedules: {
    ref: 'agent_schedules',
    kind: 'schedule',
    live: (row) => !row.deletedAt,
    locator: (row) => flat(`schedule ${row.name} (${row.kind})`, 1000),
    creator: (row, view) => principalAddress(view, row.createdBy),
    skip: (row, view) => view.table('agentWatchdogs').all().some((watchdog) => watchdog.scheduleId === row.id),
  },
  agentTransfers: {
    ref: 'agent_transfers',
    kind: 'transfer',
    live: (row) => row.status === 'uploading' || row.status === 'live',
    locator: (row) => flat(`transfer ${row.name}`, 1000),
  },
};

/** The open-plan ledger entries that still wait on a server row. */
function pendingServerEntries(source: TableSource): LedgerRow[] {
  return (source.table('planLedgerEntries').all() as LedgerRow[]).filter((entry) => entry.serverRef && (entry.state === 'active' || entry.state === 'removed'));
}

function refOf(entry: Pick<LedgerRow, 'serverRef'>): { table?: string; id?: string } {
  return (entry.serverRef ?? {}) as { table?: string; id?: string };
}

interface Creation {
  table: ServerRefTable;
  id: string;
  kind: string;
  locator: string;
  hostId: number | null;
  addressId: string;
  sessionId?: string;
}

interface Ending {
  table: ServerRefTable;
  id: string;
  evidence: string;
}

const SYSTEM: PlanActor = { kind: 'system', id: 'auto-ledger' };

/**
 * Record a server resource in the one open plan its creator holds a role in.
 * Returns the ledger entry id, or null when attribution is absent or ambiguous,
 * or the resource is already recorded.
 */
export function stagePlanAutoLedger(ctx: OwnerMutationContext, creation: Creation): string | null {
  const draft = ctx.draft;
  if (pendingServerEntries(draft).some((entry) => refOf(entry).table === creation.table && refOf(entry).id === creation.id)) return null;
  const roles = planRolesFor(draft, creation.addressId).filter((role) => role.plan.state !== 'closing');
  if (roles.length !== 1) return null;
  const role = roles[0]!;
  const work = new PlanWork(ctx, nowIso(), false);
  const steps = role.role === 'assignee' && role.stepKeys.length === 1 ? work.byPlan('planSteps', role.plan.id).filter((step) => step.stepKey === role.stepKeys[0]) : [];
  const session = creation.sessionId ? draft.table('agentSessions').get(creation.sessionId) : undefined;
  const actor: PlanActor = {
    kind: 'agent',
    id: creation.addressId,
    ...(session ? { session_id: session.id, binding_generation: session.bindingGeneration, host_id: session.hostId, engine: session.engine } : {}),
  };
  const id = randomUUID();
  work.insert('planLedgerEntries', {
    id,
    planId: role.plan.id,
    stepId: steps[0]?.id ?? null,
    kind: creation.kind,
    locator: flat(creation.locator, 1024),
    hostId: creation.hostId,
    purpose: 'recorded automatically when the agent created it',
    serverRef: { table: creation.table, id: creation.id },
    origin: 'auto',
    state: 'active',
    keep: null,
    verification: null,
    createdBy: actor as unknown as Record<string, unknown>,
    revision: 1,
    createdAt: work.now,
    updatedAt: work.now,
  });
  stageJournal(work, role.plan.id, actor, { kind: 'ledger', stepKey: steps[0]?.stepKey ?? null, text: `auto: ${creation.kind} ${flat(creation.locator, 300)}` });
  return id;
}

/** Mark every open ledger entry that references this server row verified (method `server`). */
export function stagePlanServerRefTerminal(ctx: OwnerMutationContext, ending: Ending): number {
  const entries = pendingServerEntries(ctx.draft).filter((entry) => refOf(entry).table === ending.table && refOf(entry).id === ending.id);
  if (!entries.length) return 0;
  const work = new PlanWork(ctx, nowIso(), false);
  for (const entry of entries) verifyEntry(work, entry, ending.evidence);
  return entries.length;
}

function verifyEntry(work: PlanWork, entry: LedgerRow, evidence: string): void {
  const current = work.get('planLedgerEntries', entry.id);
  if (!current || (current.state !== 'active' && current.state !== 'removed')) return;
  work.patch('planLedgerEntries', entry.id, {
    state: 'verified',
    verification: { method: 'server', evidence, by: SYSTEM, at: work.now },
    revision: current.revision + 1,
  });
  stageJournal(work, entry.planId, SYSTEM, { kind: 'ledger', text: `auto: ${entry.kind} ${flat(entry.locator, 200)} → verified (${flat(evidence, 120)})` });
}

const TABLE_BY_REF: Record<string, OwnedTableName> = Object.fromEntries(
  Object.entries(WATCHED_TABLES).map(([name, spec]) => [spec!.ref, name as OwnedTableName]),
);

/**
 * An explicit `server_ref` names a row of the matching kind that exists now, so
 * the completion reconcile can never verify a made-up id as "no longer exists".
 * Slop jobs are cold and are not checked here.
 */
export function assertServerRef(source: TableSource, kind: string, ref: { table: string; id: string }): void {
  const table = TABLE_BY_REF[ref.table];
  if (!table) return;
  const spec = WATCHED_TABLES[table]!;
  if (spec.kind !== kind) throw planErrors.validation(`server_ref ${ref.table} belongs to kind ${spec.kind}, not ${kind}`, 'server_ref');
  if (!source.table(table).get(ref.id as never)) throw planErrors.validation(`server_ref ${ref.table} ${ref.id} does not exist`, 'server_ref.id');
}

/**
 * The net under the observer (§7): before completion, cancel and force-close,
 * every server entry of this plan whose owned row is terminal or gone is
 * verified. Slop jobs are cold and verified only by their close command.
 */
export function reconcileServerRefs(work: PlanWork, planId: string): number {
  let verified = 0;
  for (const entry of work.byPlan('planLedgerEntries', planId)) {
    if (!entry.serverRef || (entry.state !== 'active' && entry.state !== 'removed')) continue;
    const ref = refOf(entry);
    const table = ref.table ? TABLE_BY_REF[ref.table] : undefined;
    if (!table || !ref.id) continue;
    const row = work.ctx.draft.table(table).get(ref.id as never) as Row | undefined;
    const spec = WATCHED_TABLES[table]!;
    if (row && spec.live(row)) continue;
    verifyEntry(work, entry, row ? `${ref.table} ${ref.id} ended (checked at completion)` : `${ref.table} ${ref.id} no longer exists`);
    verified++;
  }
  return verified;
}

/** The acting agent of an observed command (see the module comment). */
function actingAddress(view: View, observed: OwnerCommandObservation): { addressId: string; sessionId?: string } | null {
  if (observed.native) {
    const session = view.table('agentSessions').get(observed.native.sessionId);
    if (session?.agentBusAddressId) return { addressId: session.agentBusAddressId, sessionId: session.id };
  }
  const fromPrincipal = principalAddress(view, observed.principal);
  if (fromPrincipal) return { addressId: fromPrincipal, ...(observed.principal.startsWith('session:') ? { sessionId: observed.principal.slice(8) } : {}) };
  return null;
}

/**
 * The owner command observer: collect what the command created and ended in the
 * watched tables, then stage plan rows into the same draft. Cheap when nothing
 * watched changed or no plan is open.
 */
export function planAutoLedgerObserver(ctx: OwnerMutationContext, observed: OwnerCommandObservation): void {
  const changes = observed.changes;
  const touched = [...changes.tables()].filter((name) => WATCHED_TABLES[name]);
  if (!touched.length) return;
  const view = ctx.draft.view();
  const open = (view.table('plans').all() as PlanHead[]).some((plan) => plan.state !== 'completed');
  if (!open) return;
  const created: Creation[] = [];
  const ended: Ending[] = [];
  try {
    collect(view, observed, touched, created, ended);
  } catch {
    // Reading foreign rows must never fail the domain command that owns them; the
    // completion reconcile and an explicit plan_ledger add cover what was missed.
    return;
  }
  for (const creation of created) stagePlanAutoLedger(ctx, creation);
  for (const ending of ended) stagePlanServerRefTerminal(ctx, ending);
}

function collect(view: View, observed: OwnerCommandObservation, touched: OwnedTableName[], created: Creation[], ended: Ending[]): void {
  const changes = observed.changes;
  const acting = actingAddress(view, observed);
  for (const name of touched) {
    const spec = WATCHED_TABLES[name]!;
    changes.forEach(name, (before, after) => {
      const previous = before as Row | undefined;
      const next = after as Row | undefined;
      // The change key is the encoded state key; the server ref is the row id.
      const key = String((next ?? previous)!.id);
      const wasLive = previous ? spec.live(previous) : false;
      if (next && spec.live(next) && !wasLive) {
        if (spec.skip?.(next, view)) return;
        const address = acting?.addressId ?? spec.creator?.(next, view) ?? null;
        if (!address) return;
        created.push({
          table: spec.ref,
          id: key,
          kind: spec.kind,
          locator: spec.locator(next, view),
          hostId: spec.hostId?.(next) ?? null,
          addressId: address,
          ...(acting?.sessionId ? { sessionId: acting.sessionId } : {}),
        });
      } else if (previous && (!next || !spec.live(next))) {
        ended.push({ table: spec.ref, id: key, evidence: next ? `${spec.ref} ${key} ${String(next.status ?? next.state ?? (next.deletedAt ? 'deleted' : next.completedAt ? 'completed' : 'released'))}` : `${spec.ref} ${key} deleted` });
      }
    });
  }
}

/**
 * Server resources of this address that no open plan's ledger references (the
 * ambiguous two-role case). Only rows that carry an agent: claims, worktrees,
 * merge requests, watchdogs and agent-created schedules. Transfers and slop jobs
 * record no agent and are never listed.
 */
export function unrecordedServerResources(view: View, addressId: string, limit = 20): Array<{ table: ServerRefTable; id: string; kind: string; locator: string }> {
  const recorded = new Set(
    (view.table('planLedgerEntries').all() as LedgerRow[]).filter((entry) => entry.serverRef).map((entry) => `${refOf(entry).table}:${refOf(entry).id}`),
  );
  const out: Array<{ table: ServerRefTable; id: string; kind: string; locator: string }> = [];
  for (const [name, spec] of Object.entries(WATCHED_TABLES) as Array<[OwnedTableName, Watched]>) {
    if (!spec.creator) continue;
    for (const row of view.table(name).all() as Row[]) {
      if (out.length >= limit) return out;
      if (!spec.live(row) || spec.skip?.(row, view) || spec.creator(row, view) !== addressId) continue;
      const id = String(row.id);
      if (recorded.has(`${spec.ref}:${id}`)) continue;
      out.push({ table: spec.ref, id, kind: spec.kind, locator: spec.locator(row, view) });
    }
  }
  return out;
}
