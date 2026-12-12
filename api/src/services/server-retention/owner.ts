import { invalidatePaceHistory } from '../quota-pace/history-cache.js';
import { ReceiptRetention } from './receipt-retention.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { eq } from 'drizzle-orm';
import { visibleHost } from '../internal-hosts.js';
import { adminUsers, hosts, versions } from '../../db/schema.js';
import {
  DEFAULT_SERVER_RETENTION,
  parseServerRetention,
  serverRetentionPolicy,
  RETENTION_POLICY_KEY,
  RETENTION_RUN_KEY,
} from './policy.js';
import { isColdFamily, purgeCold } from './cold.js';
import type { OwnedTableName, StateRow } from '../../control-plane/state/catalog.js';
import type { Database } from '../../db/client.js';
import type { Env } from '../../env.js';
import type { PersistenceTransaction } from '../../control-plane/persistence.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownerPresence, type ConnectionPresence } from '../../control-plane/presence.js';
import {
  RetentionDeadlineIndex,
  RETENTION_FAMILIES,
  readRetentionClock,
  type RetentionFamily,
  type RetentionClockSnapshot,
} from './deadlines.js';
import { RetentionProjection } from './projection.js';
import { ServerRetentionService } from './index.js';
import { wsPublisher } from '../../ws/publisher.js';
import { SERVER_RETENTION_SECONDS } from './guards.js';
import { hasOwnerHistoryWork, readOwnerRetentionClock, retentionFacts } from './ram.js';
import { CHATTY_HISTORY_MS } from '../chatty/contracts.js';

const bindings = new WeakMap<OwnerRuntime, RetentionDeadlineIndex>();
// Only offline/legacy deployments can seed this table. A new owner checks again.
const exhaustedDashboardHistory = new WeakSet<RetentionDeadlineIndex>();
const receiptPages = new WeakMap<RetentionDeadlineIndex, ReceiptRetention>();
export function noteExternalReceipt(index: RetentionDeadlineIndex, at: string, snapshot: OwnerStateSnapshot) {
  if (!serverRetentionPolicy(snapshot).armed) return;
  const pages = receiptPages.get(index);
  if (pages) index.stage('receipts', pages.append(at));
}
/** Nobody has used this installation yet: no operator account and no host but the server's own. */
async function freshInstallation(tx: PersistenceTransaction): Promise<boolean> {
  const [user] = await tx.select({ id: adminUsers.id }).from(adminUsers).limit(1);
  if (user) return false;
  const [host] = await tx.select({ id: hosts.id }).from(hosts).where(visibleHost).limit(1);
  return !host;
}
/**
 * The first boot stores the policy. A new installation starts with automatic cleanup on; an
 * existing one without a policy starts with it off, because an upgrade must not start deleting.
 */
export async function hydrateRetentionIndex(
  tx: PersistenceTransaction,
  env: Env,
): Promise<RetentionDeadlineIndex> {
  const index = new RetentionDeadlineIndex();
  const [stored] = await tx.select().from(versions).where(eq(versions.name, RETENTION_POLICY_KEY));
  const policy = stored
    ? parseServerRetention(stored.version)
    : { ...DEFAULT_SERVER_RETENTION, history_hours: env.AGENT_PORTAL_RETENTION_HOURS, armed: await freshInstallation(tx) };
  if (!stored)
    await tx
      .insert(versions)
      .values({
        name: RETENTION_POLICY_KEY,
        version: JSON.stringify(policy),
        updatedAt: new Date().toISOString(),
      });
  await index.hydrate((family, now) =>
    readRetentionClock(tx, family, now, env.AGENT_PORTAL_RELAY_FRESH_SECONDS * 10_000, policy, true, () => exhaustedDashboardHistory.add(index)),
  );
  return index;
}
export function bindOwnerRetention(
  runtime: OwnerRuntime,
  index: RetentionDeadlineIndex,
  workingTurnMs = 600000,
  presence?: ConnectionPresence,
): void {
  if (bindings.has(runtime)) throw new Error('Owner retention already bound');
  index.obligations();
  bindings.set(runtime, index);
  const receipts = new ReceiptRetention();
  receiptPages.set(index, receipts);
  presence?.subscribe(({ connected, attachment }) => {
    if (!connected && attachment.scope.session_id) index.invalidate(['rooms','addresses','conversations','daemons','portal']);
  });
  const pendingRun = JSON.parse(runtime.state.snapshot().setting(RETENTION_RUN_KEY) ?? '{}') as {
    status?: string;
  };
  if (pendingRun.status === 'running')
    index.force(RETENTION_FAMILIES.filter((f) => !['turns', 'credentials'].includes(f)));
  const dependencies = [
    'controlPlaneOutbox',
    'agentBusAddresses',
    'agentSessions',
    'agentSchedules',
    'agentWatchdogs',
    'agentWorkStates',
    'agentWorkDependencies',
    'agentRebootHandoffs',
    'agentBusMessages',
    'agentBusSubscriptions',
    'agentBusConferenceMembers',
    'agentBusConferences',
    'agentScopeMembers',
    'agentResourceClaims',
    'agentMessages',
    'hostDaemonOperations',
    'hostDaemonSessions',
    'advisorSessions',
    'workflowRuns',
    'agentChatNotices',
    'hosts',
    'agentBusConversations',
    'agentBusGroups',
    'agentScopes',
    'agentRoomDeliveries',
    'agentRoomEvents',
    'agentScopeEvents',
    'agentChatAttachments',
    'chattyRuns',
    'chattyActions',
    'chattyConversations',
  ] as const satisfies readonly OwnedTableName[];
  // Only fields used by retention eligibility can unpark protected history.
  // Receiver/heartbeat/activity updates do not release durable protection.
  const fields: { [K in OwnedTableName]?: readonly (keyof StateRow<K> & string)[] } = {
    controlPlaneOutbox: ['principal', 'requestId', 'status', 'completedAt'],
    agentSessions: ['agentBusAddressId', 'endedAt', 'status', 'activeTurnId', 'bindingGeneration'],
    agentBusAddresses: ['hostId', 'currentSessionId', 'archivedAt', 'enabled'],
    agentSchedules: ['targetAddressId', 'deletedAt'],
    agentWatchdogs: ['targetAddressId', 'status'],
    agentWorkStates: ['addressId','sessionId','state','escalation'],
    agentWorkDependencies: ['waiterAddressId','dependencyAddressId','status'],
    agentRebootHandoffs: ['addressId', 'oldSessionId', 'newSessionId', 'status'],
    agentBusMessages: [
      'senderAddressId',
      'targetAddressId',
      'conversationId',
      'status',
      'taskResultStatus',
      'deliverySessionId',
      'leaseOwner', 'clientMessageId', 'claimId',
    ],
    agentBusSubscriptions: ['subscriberAddressId', 'topic'],
    agentBusConferenceMembers: ['conferenceId', 'addressId', 'conversationId'],
    agentBusConferences: ['ownerAddressId', 'status'],
    agentScopeMembers: ['scopeId', 'sessionId'],
    agentResourceClaims: ['sessionId', 'state'],
    agentMessages: ['sessionId', 'clientMessageId', 'status'],
    hostDaemonOperations: ['sessionId', 'status'],
    hostDaemonSessions: ['addressId', 'sessionId', 'status'],
    advisorSessions: ['conversationId', 'status'],
    workflowRuns: ['status'],
    agentChatNotices: ['sessionId', 'resolvedAt'],
    chattySessions: ['generation'],
    hosts: ['internalRole'],
    agentBusConversations: ['addressAId', 'addressBId'],
    agentBusGroups: ['slug'],
    agentScopes: [],
    agentRoomDeliveries: ['eventId', 'messageId'],
    agentRoomEvents: ['roomId'],
    agentScopeEvents: ['scopeId', 'dispatched'],
    agentChatAttachments: ['sessionId', 'status'],
    chattyRuns: ['userId', 'status'],
    chattyActions: ['userId', 'status'],
    chattyConversations: ['userId', 'generation'],
  };
  const day = SERVER_RETENTION_SECONDS * 1000;
  type Clock<K extends OwnedTableName> = {
    field: keyof StateRow<K> & string;
    family?: RetentionFamily;
    delay: number;
  };
  const clocks: { [K in OwnedTableName]?: readonly Clock<K>[] } = {
    agentSessions: [
      { field: 'portalAcceptedAt', family: 'turns', delay: workingTurnMs },
      { field: 'heartbeatAt', delay: day },
      { field: 'expiresAt', family: 'portal', delay: 0 },
    ],
    agentBusAddresses: [
      { field: 'lastSeenAt', delay: day },
      { field: 'lastSeenAt', family: 'addresses', delay: day },
    ],
    hostDaemonSessions: [{ field: 'lastActivityAt', family: 'daemons', delay: day }],
    agentBusConferences: [
      { field: 'createdAt', family: 'rooms', delay: day },
      { field: 'adjournedAt', family: 'rooms', delay: day },
    ],
    agentChatNotices: [{ field: 'createdAt', family: 'portal', delay: day }],
    agentResourceClaims: [{ field: 'updatedAt', family: 'portal', delay: day }],
    // Chatty history: a literal 90-day window, not the history_hours sentinel.
    chattySessions: [{ field: 'updatedAt', family: 'chatty', delay: CHATTY_HISTORY_MS }],
    chattyRuns: [
      { field: 'updatedAt', family: 'chatty', delay: CHATTY_HISTORY_MS },
      { field: 'leaseUntil', family: 'chatty', delay: CHATTY_HISTORY_MS },
    ],
    chattyConversations: [{ field: 'updatedAt', family: 'chatty', delay: CHATTY_HISTORY_MS }],
    agentBusConversations: [{ field: 'lastActivityAt', family: 'conversations', delay: day }],
    agentRoomEvents: [{ field: 'createdAt', family: 'rooms', delay: day }],
    agentScopes: [{ field: 'oldestDispatchedAt', family: 'rooms', delay: day }],
    agentChatAttachments: [
      { field: 'updatedAt', family: 'rooms', delay: day },
      { field: 'updatedAt', family: 'attachments', delay: day + 1 },
    ],
  };
  const selected = [...dependencies, 'chattySessions'] as const;
  /** Guard and clock projection of one row. Only rows a commit touched are projected. */
  const project = (table: OwnedTableName, row: unknown, historyHours: number) => {
    const value = row as Record<string, unknown>;
    return {
      guard: JSON.stringify((fields[table] ?? []).map((field) => value[field])),
      clocks: (clocks[table] ?? []).map((clock) =>
        typeof value[clock.field] === 'string'
          ? Date.parse(value[clock.field] as string) +
            (clock.delay === day || clock.delay === day + 1 ? historyHours * 3600000 + (clock.delay - day) : clock.delay)
          : NaN,
      ),
    };
  };
  const selectedTables = new Set<OwnedTableName>(selected);
  let quotaViews = [
    runtime.state.snapshot().table('chatgptUsageSnapshots'),
    runtime.state.snapshot().table('claudeUsageSnapshots'),
  ];
  let policyRaw = runtime.state.snapshot().setting(RETENTION_POLICY_KEY);
  let auditHead = runtime.state.snapshot().setting('owner_latest_log_at');
  let adminHead = runtime.state.snapshot().setting('owner_admin_event_id');
  runtime.state.subscribe((snapshot, persistence, changes) => {
    const policy = serverRetentionPolicy(snapshot);
    const nextPolicy = snapshot.setting(RETENTION_POLICY_KEY);
    if (nextPolicy !== policyRaw) {
      policyRaw = nextPolicy;
      receipts.reset();
      index.force(RETENTION_FAMILIES.filter((f) => !['turns', 'credentials'].includes(f)));
    }
    if (policy.armed) {
      const audit = snapshot.setting('owner_latest_log_at'),
        admin = snapshot.setting('owner_admin_event_id');
      if (audit !== auditHead && audit)
        index.stage('auditlogs', Date.parse(audit) + policy.audit_days * 86400000);
      if (admin !== adminHead) index.stage('adminaudit', Date.now() + policy.audit_days * 86400000);
      const nextQuota = [snapshot.table('chatgptUsageSnapshots'), snapshot.table('claudeUsageSnapshots')];
      if (persistence !== 'volatile' && nextQuota.some((v, i) => v !== quotaViews[i])) {
        index.invalidate(['quota']);
        index.stage('quota', Date.now() + policy.quota_days * 86400000);
      }
      quotaViews = nextQuota;
      auditHead = audit;
      adminHead = admin;
    }
    const historyHours = policy.history_hours;
    for (const table of changes.tables()) {
      if (!selectedTables.has(table)) continue;
      if (
        table === 'agentSessions' &&
        snapshot.sessions.all().some((session) => !session.endedAt && session.activeTurnId && !session.portalAcceptedAt)
      )
        index.force(['turns']);
      const families = ['chattySessions', 'chattyRuns', 'chattyActions', 'chattyConversations'].includes(table)
        ? (['chatty'] as const)
        : RETENTION_FAMILIES.filter((family) => !isColdFamily(family));
      let guardChanged = false;
      const staged: Array<[OwnedTableName, number, number]> = [];
      changes.forEach(table, (beforeRow, afterRow) => {
        const before = beforeRow ? project(table, beforeRow, historyHours) : undefined;
        const after = afterRow ? project(table, afterRow, historyHours) : undefined;
        if (!before || !after || before.guard !== after.guard) guardChanged = true;
        after?.clocks.forEach((dueAt, position) => {
          if (Number.isFinite(dueAt) && dueAt !== before?.clocks[position]) staged.push([table, position, dueAt]);
        });
      });
      if (guardChanged) {
        index.invalidate(families);
        if (['controlPlaneOutbox', 'agentBusMessages', 'agentMessages', 'chattyActions'].includes(table)
          && receipts.releaseGuards(snapshot)) index.force(['receipts']);
      }
      for (const [name, position, dueAt] of staged) {
        const clock = clocks[name]![position]!;
        if (clock.family) index.stage(clock.family, dueAt);
        else if (dueAt > Date.now()) index.stageGuard(dueAt);
        else index.invalidate(RETENTION_FAMILIES.filter(f => !isColdFamily(f))); // Contact age protects owner history.
      }
    }
  });
}
export function ownerRetention(runtime: OwnerRuntime): RetentionDeadlineIndex {
  const index = bindings.get(runtime);
  if (!index) throw new Error('Owner retention index not bound');
  return index;
}
export function retentionFamily(key: string): RetentionFamily {
  const family = key.slice('history:'.length) as RetentionFamily;
  if (!key.startsWith('history:') || !RETENTION_FAMILIES.includes(family))
    throw new Error('Unknown retention obligation');
  return family;
}
/** Due-only guarded SQL; no legacy transaction and no periodic SQL discovery. */
export async function runOwnerHistoryRetention(
  db: Database,
  runtime: OwnerRuntime,
  family: RetentionFamily,
  env: Env,
  trigger: 'worker' | 'immediate' = 'immediate',
): Promise<number> {
  if (['turns', 'portal', 'attachments'].includes(family))
    throw new Error('Use portal maintenance for this retention family');
  const index = ownerRetention(runtime);
  let changed = 0,
    next: RetentionClockSnapshot | undefined,
    publishReceipts: (() => boolean) | undefined;
  let externalReceiptDeadline: number | null = null;
  let dashboardExhausted = false, conferenceChanged = false;
  const prunedScopes = new Set<string>();
  let scopeCutoff: string;
  await mutateOwnerState(runtime, {
    kind: 'retention.history',
    payload: { family },
    authorize(snapshot) {
      // Attachments can appear while SQL is in flight. Check the owner again
      // at its COMMIT boundary before publishing a destructive scope sweep.
      if (prunedScopes.size) {
        const protectedScopes = retentionFacts(snapshot, scopeCutoff, ownerPresence(runtime)).protectedScopes;
        if ([...prunedScopes].some(id => protectedScopes.has(id)))
          throw new Error('Scope acquired retention protection during cleanup');
      }
    },
    prepare(context) {
      const now = new Date();
      const policy = serverRetentionPolicy(context.snapshot);
      scopeCutoff = new Date(now.getTime() - policy.history_hours * 3600000).toISOString();
      if (
        !isColdFamily(family) &&
        !hasOwnerHistoryWork(
          context.snapshot,
          family,
          new Date(now.getTime() - policy.history_hours * 3600000).toISOString(),
          now.toISOString(),
          ownerPresence(runtime),
        )
      ) {
        next = readOwnerRetentionClock(
          context.snapshot,
          family as Parameters<typeof readOwnerRetentionClock>[1],
          now.getTime(),
          policy.history_hours,
        );
        stageRetentionSweep(context, family, 0);
        return { changed: 0 };
      }
      context.write(async (tx) => {
        if (family === 'receipts' && policy.armed) {
          const immediate = trigger === 'immediate' || JSON.parse(context.snapshot.setting(RETENTION_RUN_KEY) ?? '{}').status === 'running';
          const sweep = await receiptPages.get(index)!.sweep(tx, context.snapshot, now.getTime(), immediate, index.internalReceiptNotBefore(now.getTime()));
          externalReceiptDeadline = sweep.externalDeadline;
          changed = sweep.changed;
          next = sweep.clock;
          publishReceipts = sweep.publish;
          await recordRetentionSweep(context, tx, family, changed);
          return;
        }
        const service = new ServerRetentionService(
          db,
          new RetentionProjection(context.draft),
          tx as unknown as Parameters<Parameters<Database['transaction']>[0]>[0],
          ownerPresence(runtime),
          policy,
          scopeId => prunedScopes.add(scopeId),
        );
        changed = isColdFamily(family)
          ? await purgeCold(context, tx, family, policy, now.getTime(), !exhaustedDashboardHistory.has(index))
          : await service.purgeFamily(family, now);
        if (family === 'rooms' && changed)
          conferenceChanged = context.snapshot.table('agentBusConferences') !== context.draft.table('agentBusConferences');
        next = isColdFamily(family)
          ? await readRetentionClock(
              tx,
              family,
              now.getTime(),
              env.AGENT_PORTAL_RELAY_FRESH_SECONDS * 10_000,
              policy,
              !exhaustedDashboardHistory.has(index),
              () => { dashboardExhausted = true; },
            )
          : readOwnerRetentionClock(
              context.draft.view(),
              family as Parameters<typeof readOwnerRetentionClock>[1],
              now.getTime(),
              policy.history_hours,
            );
        await recordRetentionSweep(context, tx, family, changed);
      });
      return () => ({ changed });
    },
  });
  if (!next) throw new Error('Retention command returned without committed clock');
  if (family === 'quota' && changed) invalidatePaceHistory(db);
  if (dashboardExhausted) exhaustedDashboardHistory.add(index);
  index.publishSweep(family, next, changed, externalReceiptDeadline);
  if (publishReceipts && !publishReceipts()) index.force(['receipts']);
  if (changed) {
    const topics: Partial<Record<RetentionFamily, string[]>> = {
      relays: ['agent_messaging.relay.changed'],
      conversations: ['agent_messaging.queue.changed'],
      daemons: ['host.daemon.changed'],
      rooms: ['agent_room_chat.changed', ...(conferenceChanged ? ['agent_messaging.conference.changed'] : [])],
      addresses: ['agent_messaging.queue.changed', 'agent_portal.sessions.changed'],
      chatty: ['chatty.changed'],
      quota: ['quota.pace.updated'],
    };
    for (const topic of topics[family] ?? []) wsPublisher.publish(topic, { retention: family, changed });
  }
  publishRetentionProgress(runtime, family, changed);
  return changed;
}

export function publishRetentionProgress(runtime: OwnerRuntime, family: RetentionFamily, changed: number): void {
  if (changed || JSON.parse(runtime.state.snapshot().setting(RETENTION_RUN_KEY) ?? '{}').status === 'running')
    wsPublisher.publish('server_retention.changed', { family, changed });
}

/** One bounded status record; no history-of-cleanup log or autonomous timer. */
export function stageRetentionSweep(
  context: import('../../control-plane/state/runtime.js').OwnerMutationContext,
  family: RetentionFamily,
  changed: number,
) {
  const previous = JSON.parse(context.draft.table('versions').get(RETENTION_RUN_KEY)?.version ?? '{}') as {
    id?: string;
    status?: string;
    started_at?: string;
    completed_at?: string;
    counts?: Record<string, number>;
    families?: Record<string, { at: string; changed: number }>;
  };
  if (previous.status !== 'running') return null;
  const at = new Date().toISOString();
  const families = { ...previous.families, [family]: { at, changed } };
  const counts = { ...previous.counts };
  counts[family] = (counts[family] ?? 0) + changed;
  const status = { ...previous, families, counts };
  const row = { name: RETENTION_RUN_KEY, version: JSON.stringify(status), updatedAt: at };
  context.draft.upsert('versions', row);
  return row;
}
export async function recordRetentionSweep(
  context: import('../../control-plane/state/runtime.js').OwnerMutationContext,
  tx: PersistenceTransaction,
  family: RetentionFamily,
  changed: number,
): Promise<void> {
  const row = stageRetentionSweep(context, family, changed);
  if (row && changed > 0)
    await tx
      .insert(versions)
      .values(row)
      .onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } });
}

export async function finishRetentionRun(runtime: OwnerRuntime): Promise<void> {
  const current = JSON.parse(runtime.state.snapshot().setting(RETENTION_RUN_KEY) ?? '{}') as {
    id?: string;
    status?: string;
    started_at?: string;
    families?: Record<string, { at: string }>;
  };
  if (current.status !== 'running' || !current.started_at) return;
  const families = RETENTION_FAMILIES.filter((f) => !['turns', 'credentials'].includes(f));
  if (families.some((f) => !current.families?.[f] || current.families[f]!.at < current.started_at!)) return;
  if (
    ownerRetention(runtime)
      .obligations()
      .some((v) => families.includes(retentionFamily(v.key)) && v.dueAt <= Date.now() + 1000)
  )
    return;
  await mutateOwnerState(runtime, {
    kind: 'retention.run.complete',
    payload: { id: current.id ?? null },
    prepare(context) {
      const run = JSON.parse(context.snapshot.setting(RETENTION_RUN_KEY) ?? '{}') as typeof current;
      if (run.id !== current.id || run.status !== 'running') return null;
      const at = new Date().toISOString(),
        row = {
          name: RETENTION_RUN_KEY,
          version: JSON.stringify({ ...run, status: 'completed', completed_at: at }),
          updatedAt: at,
        };
      context.draft.upsert('versions', row);
      context.write((tx) =>
        tx
          .insert(versions)
          .values(row)
          .onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: at } }),
      );
      return null;
    },
  });
  wsPublisher.publish('server_retention.changed', { run_id: current.id, status: 'completed' });
}
