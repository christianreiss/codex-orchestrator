import { wireUtcDateTime } from '../util/wire-datetime.js';
import { stageSupervisorArm } from './agent-supervisor/arm.js';
import { watchdogPolicy } from '../control-plane/streams/policies.js';
import {addOwnerResponseProof} from '../control-plane/state/runtime.js';
import {ownedBridge,ownedAddress} from '../control-plane/state/messaging.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { ownedCredentialDeadline } from '../control-plane/credentials.js';
import { stageStopWatchdog } from '../control-plane/state/session-lifecycle.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { tickOwnedWatchdogs } from './schedules/watchdog-owner.js';
import { quotaSnapshot, quotaInterruption } from './quota-observation.js';
import type { Engine } from '../util/engine.js';
import { assertNoRebootRecovery } from './reboot-handoffs.js';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import {
  agentWatchdogs,
  agentSchedules,
  agentScheduleRuns,
  agentSessions,
  agentBusAddresses,
  agentBusMessages,
  agentPrompts,
  hosts,
  providerAccountSessions,
  versions,
} from '../db/schema.js';
import { encrypt } from '../security/secret-box.js';
import { sha256 } from '../security/hash.js';
import { safeHashEqual, hostAuthFingerprint } from './agent-messaging/internals.js';
import { messagingHostEligible } from './agent-messaging/eligibility.js';
import { activeHostEngines } from './host-engine-policy.js';
import { readFleetEngineState } from './engine-switch.js';
import { isEngine } from '../util/engine.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../http/errors.js';
import { wsPublisher } from '../ws/publisher.js';
import { createAdminEventsService } from './admin-events.js';
import {
  WATCHDOG_LIVE,
  watchdogRetryTime,
  stopWatchdogLocked,
  quotaSwitchWatchdog,
  QUOTA_SWITCH_TASK,
  QUOTA_SWITCH_CONTINUATION,
  QUOTA_SWITCH_FIRST_CHECK_MS,
  AUTH_SWITCH_TASK,
  AUTH_SWITCH_WINDOW,
  AUTH_SWITCH_CONTINUATION,
  authSwitchWatchdog,
  WATCHDOG_FAILURES,
  type WatchdogFailure,
} from './watchdog-lifecycle.js';
import { exhaustionInterruption, quotaExhaustionEnd, recordQuotaExhaustion, refusalOfPreviousAccount, type QuotaExhaustion } from './quota-exhaustion.js';
import { continueLeases, poolContinuePossible, poolRecoveryApplies, watchdogQuotaAllowed } from './quota-pool.js';
import { AccountSwitchService, SWITCH_STALE_READING_MS } from './account-switch.js';
import { accountProverFor } from './account-live-proof.js';
import { loadEnv, type Env } from '../env.js';
import { receiverIdleDelivery, receiverState } from './agent-receiver-state.js';
import { daemonResidentFor } from './host-daemon/policy.js';
import { recordQuotaStop } from './quota-stops.js';
import { observationApplied, withAppliedObservation, WATCHDOG_OBSERVATION_ID } from './agent-activity.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
/** What the account side did about a rejected login (`AccountSwitchService.authFailure`). */
export interface AuthFailureOutcome {
  account_rejected: boolean;
  rolled_back_to: number | null;
}
/** Quota stops whose manual-only notice went out (no idle delivery), so a repeated report says it once. */
const noticedManualStops = new Set<string>();
type Watchdog = typeof agentWatchdogs.$inferSelect;
export { WATCHDOG_LIVE, watchdogRetryTime } from './watchdog-lifecycle.js';
import { noteWatchdogProgress, watchdogProgressAt } from '../control-plane/progress.js';
export const watchdogEnableInput = z
  .object({
    target: z.string().regex(/^agent:[0-9a-f-]{36}$/i),
    task_key: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((v) => Buffer.byteLength(v) <= 255),
    continuation: z
      .string()
      .trim()
      .min(1)
      .refine((v) => Buffer.byteLength(v) <= 30000),
    duration_seconds: z.number().int().min(60).max(604800).default(7200),
    progress_timeout_seconds: z.number().int().min(60).max(604800).default(600),
    version: z.number().int().positive().optional(),
  })
  .strict();
export class WatchdogsService {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
  ) {}
  async bridge(id: string, token: string) {
    const owner = ownerRuntimeFor(this.db); owner?.assertOwner();
    const session = owner ? owner.state.snapshot().sessions.get(id) : (await this.db.select().from(agentSessions).where(eq(agentSessions.id, id)))[0];
    if (
      !session ||
      session.endedAt ||
      (owner ? ownedCredentialDeadline(owner.state.snapshot(), 'session', session.id) : Date.parse(session.bridgeExpiresAt)) <= Date.now() ||
      !safeHashEqual(session.bridgeTokenHash, sha256(token))
    )
      throw new ForbiddenError('Invalid watchdog bridge', 'watchdog_bridge_invalid');
    const target = await this.eligible(this.db, session.agentBusAddressId ?? '', session.hostAuthFingerprint);
    if (
      target.currentSessionId !== session.id ||
      target.lastUpstreamSessionId !== session.upstreamSessionId ||
      target.bindingGeneration !== session.bindingGeneration
    )
      throw new ForbiddenError('Watchdog binding changed', 'watchdog_binding_stale');
    if(owner)addOwnerResponseProof('watchdog:'+id,state=>{const current=ownedBridge(state,id,token,{generation:session.bindingGeneration}).session,address=ownedAddress(state,current.agentBusAddressId??'');if(address.currentSessionId!==current.id||address.lastUpstreamSessionId!==current.upstreamSessionId||address.bindingGeneration!==current.bindingGeneration)throw new ForbiddenError('Watchdog binding changed','watchdog_binding_stale');});
    return session;
  }
  private async eligible(db: Pick<Database, 'select'>, id: string, fingerprint?: string) {
    const owner = ownerRuntimeFor(db); owner?.assertOwner(); const state = owner?.state.snapshot();
    const target = state ? state.addresses.get(id) : (await db.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, id)))[0];
    const host = target ? state ? state.hosts.get(target.hostId) : (await db.select().from(hosts).where(eq(hosts.id, target.hostId)))[0] : undefined;
    const flags = state ? state.table('versions').all() : await db
      .select()
      .from(versions)
      .where(inArray(versions.name, ['api_disabled', 'agent_messaging_enabled']));
    if (
      !target ||
      !host ||
      !target.enabled ||
      target.archivedAt ||
      !isEngine(target.engine) ||
      !messagingHostEligible(host) ||
      (fingerprint && fingerprint !== ('authFingerprint' in host ? host.authFingerprint : hostAuthFingerprint(host))) ||
      !activeHostEngines(host.engines, await readFleetEngineState(db, { fresh: true })).includes(
        target.engine,
      ) ||
      flags.some((f) => f.name === 'api_disabled' && f.version === '1') ||
      !flags.some((f) => f.name === 'agent_messaging_enabled' && f.version === '1')
    )
      throw new ForbiddenError('Watchdog target is unavailable', 'watchdog_target_unavailable');
    return target;
  }
  private async load(db: Pick<Database, 'select'>, id: string, lock = false) {
    const owner = ownerRuntimeFor(db);
    if (owner) { owner.assertOwner(); const row = owner.state.snapshot().table('agentWatchdogs').get(z.guid().parse(id)); if (row) return row; const archived = (await db.select().from(agentWatchdogs).where(eq(agentWatchdogs.id, id)))[0]; if (!archived) throw new NotFoundError('Watchdog not found', 'watchdog_not_found'); return archived; }
    const q = db
      .select()
      .from(agentWatchdogs)
      .where(eq(agentWatchdogs.id, z.guid().parse(id)));
    const [row] = lock ? await q.for('update') : await q;
    if (!row) throw new NotFoundError('Watchdog not found', 'watchdog_not_found');
    return row;
  }
  async get(id: string) {
    const row = await this.load(this.db, id);
    const owned = ownerRuntimeFor(this.db)?.state.snapshot();
    const state = owned?.table('agentWatchdogs').has(row.id) ? owned : undefined;
    const [run] = state ? [...state.table('agentScheduleRuns').by('scheduleId', row.scheduleId)].sort((a,b) => b.createdAt.localeCompare(a.createdAt)).slice(0,1) : await this.db
      .select()
      .from(agentScheduleRuns)
      .where(eq(agentScheduleRuns.scheduleId, row.scheduleId))
      .orderBy(desc(agentScheduleRuns.createdAt))
      .limit(1);
    const [schedule] = state ? [state.table('agentSchedules').get(row.scheduleId)] : await this.db
      .select()
      .from(agentSchedules)
      .where(eq(agentSchedules.id, row.scheduleId));
    const [message] = run?.messageId
      ? state?.table('agentBusMessages').has(run.messageId) ? [state.table('agentBusMessages').get(run.messageId)] : await this.db
          .select({ acceptedAt: agentBusMessages.acceptedAt })
          .from(agentBusMessages)
          .where(eq(agentBusMessages.id, run.messageId))
      : [];
    return {
      id: row.id,
      target: `agent:${row.targetAddressId}`,
      native_session_id: row.nativeSessionId,
      task_key: row.taskKey,
      quota: row.quotaAccountId ? { account_id: row.quotaAccountId, window: row.quotaWindow, reset_at: row.quotaResetAt, attempts: row.quotaAttempts, last_attempt_at: row.quotaAttemptAt } : null,
      status:
        WATCHDOG_LIVE.includes(row.status) && run?.status === 'capacity_wait' ? 'capacity_wait' : row.status,
      version: row.version,
      deadline_at: row.deadlineAt,
      progress_timeout_seconds: row.progressTimeoutSeconds,
      last_progress_at: watchdogProgressAt(ownerRuntimeFor(this.db), row),
      last_error: WATCHDOG_LIVE.includes(row.status)
        ? (run?.lastError ?? row.lastError ?? null)
        : row.lastError,
      last_wake_at: message?.acceptedAt ?? null,
      next_wake_at: WATCHDOG_LIVE.includes(row.status)
        ? run && ['recovering', 'capacity_wait', 'waiting', 'queued', 'leased'].includes(run.status)
          ? run.nextAttemptAt
          : (schedule?.nextDueAt ?? null)
        : null,
      recovery_count: run ? run.recoveryCount + 1 : 0,
      recovery_status: run?.status ?? null,
      server_time: new Date().toISOString(),
      created_by: row.createdBy,
    };
  }
  async forSession(id: string) {
    const owner = ownerRuntimeFor(this.db); owner?.assertOwner();
    const session = owner ? owner.state.snapshot().sessions.get(id) : (await this.db.select().from(agentSessions).where(eq(agentSessions.id, id)))[0];
    if (!session?.agentBusAddressId || !session.upstreamSessionId) return null;
    // Terminal history leaves owner memory (working-history.ts); SQL keeps it.
    const addressId = session.agentBusAddressId, nativeId = session.upstreamSessionId;
    const latest = () => this.db
      .select()
      .from(agentWatchdogs)
      .where(
        and(
          eq(agentWatchdogs.targetAddressId, addressId),
          eq(agentWatchdogs.nativeSessionId, nativeId),
        ),
      )
      .orderBy(desc(agentWatchdogs.createdAt))
      .limit(1);
    const [ram] = owner ? owner.state.snapshot().table('agentWatchdogs').by('targetAddressId', session.agentBusAddressId).filter(row => row.nativeSessionId === session.upstreamSessionId).sort((a,b) => b.createdAt.localeCompare(a.createdAt)).slice(0,1) : [];
    const [row] = ram ? [ram] : await latest();
    return row ? this.get(row.id) : null;
  }
  async list(target?: string) {
    ownerRuntimeFor(this.db)?.assertOwner();
    if (target) z.string().regex(/^agent:[0-9a-f-]{36}$/i).parse(target);
    const rows = await this.db
      .select({ id: agentWatchdogs.id })
      .from(agentWatchdogs)
      .where(
        target
          ? eq(
              agentWatchdogs.targetAddressId,
              z
                .string()
                .regex(/^agent:[0-9a-f-]{36}$/i)
                .parse(target)
                .slice(6),
            )
          : undefined,
      )
      .orderBy(desc(agentWatchdogs.createdAt))
      .limit(200);
    const quotaRuns = await this.db.select().from(agentScheduleRuns).where(and(
      isNotNull(agentScheduleRuns.quotaRecovery),
      target ? eq(agentScheduleRuns.targetAddressId, target.slice(6).toLowerCase()) : undefined,
    )).orderBy(desc(agentScheduleRuns.createdAt)).limit(20);
    return { watchdogs: await Promise.all(rows.map((r) => this.get(r.id))), quota_runs: quotaRuns.map(r => ({
      id: r.id, schedule_id: r.scheduleId, target: `agent:${r.targetAddressId}`, status: r.status,
      quota: r.quotaRecovery, next_attempt_at: r.nextAttemptAt, last_error: r.lastError,
    })) };

  }
  async enable(raw: unknown, actor: string, ownSessionId?: string) {
    const v = watchdogEnableInput.parse(raw),
      now = new Date().toISOString();
    if (ownerRuntimeFor(this.db)) return this.enableOwned(v, actor, ownSessionId);
    let id = '';
    await this.db.transaction(async (tx) => {
      const [target] = await tx
        .select()
        .from(agentBusAddresses)
        .where(eq(agentBusAddresses.id, v.target.slice(6).toLowerCase()))
        .for('update');
      if (!target) throw new NotFoundError('Agent not found');
      await this.eligible(tx, target.id);
      await assertNoRebootRecovery(tx, target.id);
      if (!target.lastUpstreamSessionId || target.continuity !== 'native' || !target.currentSessionId)
        throw new ValidationError('A current native session is required');
      if (ownSessionId && target.currentSessionId !== ownSessionId)
        throw new ForbiddenError('AI tools may enable only their own current task', 'watchdog_own_task_only');
      const [session] = await tx
        .select()
        .from(agentSessions)
        .where(eq(agentSessions.id, target.currentSessionId));
      if (
        !session ||
        session.endedAt ||
        session.hostAuthFingerprint !==
          hostAuthFingerprint((await tx.select().from(hosts).where(eq(hosts.id, target.hostId)))[0]!)
      )
        throw new ValidationError('Current session is unavailable');
      if ((session.adapterCapabilities as Record<string, unknown> | null)?.watchdog_protocol_version !== 1)
        throw new ConflictError('Watchdog requires wrapper 0.9.36 or later', 'adapter_upgrade_required');
      if (
        session.upstreamSessionId !== target.lastUpstreamSessionId ||
        session.bindingGeneration !== target.bindingGeneration
      )
        throw new ConflictError('Native binding changed', 'watchdog_binding_stale');
      const key = and(
        eq(agentWatchdogs.targetAddressId, target.id),
        eq(agentWatchdogs.nativeSessionId, target.lastUpstreamSessionId),
        eq(agentWatchdogs.taskKey, v.task_key),
      );
      const [old] = await tx.select().from(agentWatchdogs).where(key).for('update');
      const digest = sha256(JSON.stringify([v.continuation, v.duration_seconds, v.progress_timeout_seconds]));
      if (old) {
        if (
          old.continuationSha === digest &&
          WATCHDOG_LIVE.includes(old.status) &&
          (!v.version || old.version === v.version || old.version === v.version + 1)
        ) {
          id = old.id;
          return;
        }
        // A terminal record is never silently revived by replaying an enable call.
        if (!WATCHDOG_LIVE.includes(old.status) || old.version !== v.version)
          throw new ConflictError(
            'Watchdog changed; use a new task key or retrieve its version',
            'watchdog_version_conflict',
          );
        await tx
          .update(agentWatchdogs)
          .set({
            progressTimeoutSeconds: v.progress_timeout_seconds,
            deadlineAt: new Date(Date.now() + v.duration_seconds * 1000).toISOString(),
            continuationSha: digest,
            version: old.version + 1,
            updatedAt: now,
          })
          .where(eq(agentWatchdogs.id, old.id));
        await tx
          .update(agentSchedules)
          .set({
            promptEnc: encrypt(this.continuation(old.id, v.task_key, v.continuation), this.keyring),
            progressTimeoutSeconds: v.progress_timeout_seconds,
            updatedAt: now,
          })
          .where(eq(agentSchedules.id, old.scheduleId));
        id = old.id;
        return;
      }
      const [live] = await tx
        .select()
        .from(agentWatchdogs)
        .where(
          and(eq(agentWatchdogs.targetAddressId, target.id), inArray(agentWatchdogs.status, WATCHDOG_LIVE)),
        )
        .limit(1);
      if (live) throw new ConflictError('Agent already has an active watchdog', 'watchdog_already_active');
      const [message] = await tx
        .select()
        .from(agentBusMessages)
        .where(
          and(
            eq(agentBusMessages.targetAddressId, target.id),
            eq(agentBusMessages.deliverySessionId, session.id),
            eq(agentBusMessages.status, 'accepted'),
          ),
        )
        .orderBy(desc(agentBusMessages.acceptedAt))
        .limit(1);
      id = randomUUID();
      const scheduleId = randomUUID();
      await tx.insert(agentSchedules).values({
        id: scheduleId,
        name: `Watchdog ${v.task_key}`.slice(0, 120),
        targetAddressId: target.id,
        promptEnc: encrypt(this.continuation(id, v.task_key, v.continuation), this.keyring),
        kind: 'once',
        timezone: 'Europe/Berlin',
        persistent: 1,
        progressTimeoutSeconds: v.progress_timeout_seconds,
        nextDueAt: null,
        createdBy: actor,
        updatedBy: actor,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(agentWatchdogs).values({
        id,
        targetAddressId: target.id,
        nativeSessionId: target.lastUpstreamSessionId,
        sessionId: session.id,
        taskKey: v.task_key,
        messageId: message?.id ?? null,
        scheduleId,
        continuationSha: digest,
        deadlineAt: new Date(Date.now() + v.duration_seconds * 1000).toISOString(),
        progressTimeoutSeconds: v.progress_timeout_seconds,
        lastProgressAt: now,
        createdBy: actor,
        createdAt: now,
        updatedAt: now,
      });
    });
    await this.changed(id, 'enabled', actor);
    return this.get(id);
  }
  private async enableOwned(v: z.infer<typeof watchdogEnableInput>, actor: string, ownSessionId?: string) {
    const owner = ownerRuntimeFor(this.db)!; let id = '';
    await mutateOwnerState(owner, { kind: 'watchdog.enable', payload: { target: v.target, actor }, prepare: async context => {
      const now = new Date().toISOString(), target = await this.eligible(this.db, v.target.slice(6).toLowerCase());
      if (context.draft.table('agentRebootHandoffs').by('addressId', target.id).some(row => ['prepared','armed'].includes(row.status))) throw new ConflictError('A planned reboot already owns this session; recovery cannot be enabled', 'reboot_handoff_conflict');
      if (!target.lastUpstreamSessionId || target.continuity !== 'native' || !target.currentSessionId) throw new ValidationError('A current native session is required');
      if (ownSessionId && target.currentSessionId !== ownSessionId) throw new ForbiddenError('AI tools may enable only their own current task', 'watchdog_own_task_only');
      const session = context.draft.table('agentSessions').get(target.currentSessionId), host = context.draft.table('hosts').get(target.hostId);
      if (!session || session.endedAt || !host || session.hostAuthFingerprint !== host.authFingerprint) throw new ValidationError('Current session is unavailable');
      if ((session.adapterCapabilities as Record<string, unknown> | null)?.watchdog_protocol_version !== 1) throw new ConflictError('Watchdog requires wrapper 0.9.36 or later', 'adapter_upgrade_required');
      if (session.upstreamSessionId !== target.lastUpstreamSessionId || session.bindingGeneration !== target.bindingGeneration) throw new ConflictError('Native binding changed', 'watchdog_binding_stale');
      const rows = context.draft.table('agentWatchdogs').by('targetAddressId', target.id);
      const old = rows.find(row => row.nativeSessionId === target.lastUpstreamSessionId && row.taskKey === v.task_key) ?? (await this.db.select().from(agentWatchdogs).where(and(eq(agentWatchdogs.targetAddressId, target.id), eq(agentWatchdogs.nativeSessionId, target.lastUpstreamSessionId), eq(agentWatchdogs.taskKey, v.task_key))))[0];
      const digest = sha256(JSON.stringify([v.continuation, v.duration_seconds, v.progress_timeout_seconds]));
      if (old) {
        id = old.id;
        if (old.continuationSha === digest && WATCHDOG_LIVE.includes(old.status) && (!v.version || old.version === v.version || old.version === v.version + 1)) return null;
        if (!WATCHDOG_LIVE.includes(old.status) || old.version !== v.version) throw new ConflictError('Watchdog changed; use a new task key or retrieve its version', 'watchdog_version_conflict');
        stageUpdate(context, 'agentWatchdogs', id, { progressTimeoutSeconds: v.progress_timeout_seconds, deadlineAt: new Date(Date.now() + v.duration_seconds * 1000).toISOString(), continuationSha: digest, version: old.version + 1, updatedAt: now });
        stageUpdate(context, 'agentSchedules', old.scheduleId, { promptEnc: encrypt(this.continuation(id, v.task_key, v.continuation), this.keyring), progressTimeoutSeconds: v.progress_timeout_seconds, updatedAt: now });
        adminAudit(context, 'watchdog.enabled', { watchdog_id: id, actor }, now); return null;
      }
      const active = rows.filter(row => WATCHDOG_LIVE.includes(row.status));
      // An agent that arms its own watchdog has moved on from the failed turn;
      // a continuation still waiting for it gives way.
      if (active.some(row => !quotaSwitchWatchdog(row) || v.task_key.startsWith(QUOTA_SWITCH_TASK))) throw new ConflictError('Agent already has an active watchdog', 'watchdog_already_active');
      for (const row of active) stageStopWatchdog(context, row, 'disabled', 'quota_continue_superseded', now);
      const message = context.draft.table('agentBusMessages').by('targetAddressId', target.id).filter(row => row.deliverySessionId === session.id && row.status === 'accepted').sort((a,b) => (b.acceptedAt ?? '').localeCompare(a.acceptedAt ?? ''))[0];
      id = randomUUID(); const scheduleId = randomUUID();
      const schedule = { id: scheduleId, name: `Watchdog ${v.task_key}`.slice(0,120), targetAddressId: target.id, promptEnc: encrypt(this.continuation(id, v.task_key, v.continuation), this.keyring), kind: 'once', timezone: 'Europe/Berlin', persistent: 1, enabled: 1, progressTimeoutSeconds: v.progress_timeout_seconds, maxRecoveryAttempts: null, nextDueAt: null, atTime: null, cronExpression: null, intervalMinutes: null, pauseReason: null, deletedAt: null, version: 1, createdBy: actor, updatedBy: actor, createdAt: now, updatedAt: now };
      const watchdog = { id, targetAddressId: target.id, nativeSessionId: target.lastUpstreamSessionId, sessionId: session.id, taskKey: v.task_key, messageId: message?.id ?? null, scheduleId, continuationSha: digest, deadlineAt: new Date(Date.now() + v.duration_seconds * 1000).toISOString(), progressTimeoutSeconds: v.progress_timeout_seconds, lastProgressAt: now, createdBy: actor, createdAt: now, updatedAt: now, status: 'watching', version: 1, lastError: null, quotaAccountId: null, quotaWindow: null, quotaResetAt: null, quotaAttempts: 0, quotaAttemptAt: null, quotaStopId: null };
      context.draft.upsert('agentSchedules', schedule); context.draft.upsert('agentWatchdogs', watchdog);
      context.write(async tx => { await tx.insert(agentSchedules).values(schedule); await tx.insert(agentWatchdogs).values(watchdog); }); adminAudit(context, 'watchdog.enabled', { watchdog_id: id, actor }, now); return null;
    } });
    await this.changed(id, 'enabled', actor); return this.get(id);
  }
  private continuation(id: string, task: string, content: string) {
    // The continuation on another account ends with its own delivery: there is
    // no watchdog left for the agent to finish.
    if (task.startsWith(QUOTA_SWITCH_TASK)) return content;
    return `Watchdog recovery for task ${task}. Continue only the existing authorized task. When the task ends, call watchdog_finish with id ${id} and its current version.\n${content}`;
  }
  private async changed(id: string, action: string, actor: string) {
    if (ownerRuntimeFor(this.db)) { wsPublisher.publish('watchdogs.changed', { watchdog_id: id }); return; }
    await createAdminEventsService(this.db).record(
      { type: `watchdog.${action}`, payload: { watchdog_id: id, actor } },
      { broadcast: false },
    );
    wsPublisher.publish('watchdogs.changed', { watchdog_id: id });
  }
  private async stop(tx: Tx, row: Watchdog, status: string, reason: string, now: string) {
    await stopWatchdogLocked(tx, row, status, reason, now);
  }

  async finish(raw: unknown, actor: string, disabled = false, ownSessionId?: string) {
    const v = z
      .object({
        id: z.guid(),
        version: z.number().int().positive(),
        status: z.enum(['succeeded', 'failed', 'blocked', 'unknown']).optional(),
      })
      .strict()
      .parse(raw);
    if (!disabled && !v.status) throw new ValidationError('Explicit task result required');
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      await mutateOwnerState(owner, { kind: 'watchdog.finish', payload: { id: v.id, actor, disabled }, prepare: async context => {
        const row = context.draft.table('agentWatchdogs').get(v.id) ?? await this.load(this.db, v.id); if (!row) throw new NotFoundError('Watchdog not found');
        const session = ownSessionId ? context.draft.table('agentSessions').get(ownSessionId) : undefined;
        if (ownSessionId && (session?.agentBusAddressId !== row.targetAddressId || session.upstreamSessionId !== row.nativeSessionId)) throw new ForbiddenError('Watchdog belongs to another task');
        const status = disabled ? 'disabled' : 'completed', reason = disabled ? 'user_disabled' : v.status!;
        if (row.status === status && row.lastError === reason && row.version === v.version + 1) return null;
        if (row.version !== v.version) throw new ConflictError('Watchdog changed; retrieve again', 'watchdog_version_conflict');
        if (!WATCHDOG_LIVE.includes(row.status)) throw new ConflictError('Watchdog is already terminal', 'watchdog_terminal');
        stageStopWatchdog(context, row, status, reason, new Date().toISOString()); adminAudit(context, disabled ? 'watchdog.disabled' : 'watchdog.finished', { watchdog_id: row.id, actor }); return null;
      } });
      await this.changed(v.id, disabled ? 'disabled' : 'finished', actor); return this.get(v.id);
    }
    await this.db.transaction(async (tx) => {
      const row = await this.load(tx, v.id, true);
      if (ownSessionId) {
        const [session] = await tx.select().from(agentSessions).where(eq(agentSessions.id, ownSessionId));
        if (
          session?.agentBusAddressId !== row.targetAddressId ||
          session.upstreamSessionId !== row.nativeSessionId
        )
          throw new ForbiddenError('Watchdog belongs to another task');
      }
      const status = disabled ? 'disabled' : 'completed',
        reason = disabled ? 'user_disabled' : v.status!;
      if (row.status === status && row.lastError === reason && row.version === v.version + 1) return;
      if (row.version !== v.version)
        throw new ConflictError('Watchdog changed; retrieve again', 'watchdog_version_conflict');
      if (!WATCHDOG_LIVE.includes(row.status))
        throw new ConflictError('Watchdog is already terminal', 'watchdog_terminal');
      await this.stop(tx, row, status, reason, new Date().toISOString());
    });
    await this.changed(v.id, disabled ? 'disabled' : 'finished', actor);
    return this.get(v.id);
  }
  async snapshot(sessionId: string, token: string) {
    const session = await this.bridge(sessionId, token);
    const state = ownerRuntimeFor(this.db)?.state.snapshot();
    // `failure_account_v1`: this server accepts `failure: "auth"` and a failure
    // stamped with the `account_id` / `binding_generation` it ran on; `watchdog_observation_v1`: it dedupes
    // reports by `observation_id` and applies Finish `watchdog_observation`.
    if (state) return { server_time: new Date().toISOString(), ...watchdogPolicy(state, state.sessions.get(sessionId)!), failure_account_v1: true as const, watchdog_observation_v1: true as const };
    const [row] = session.agentBusAddressId
      ? await this.db
          .select()
          .from(agentWatchdogs)
          .where(
            and(
              eq(agentWatchdogs.targetAddressId, session.agentBusAddressId),
              eq(agentWatchdogs.nativeSessionId, session.upstreamSessionId ?? ''),
              inArray(agentWatchdogs.status, WATCHDOG_LIVE),
            ),
          )
          .limit(1)
      : [];
    const [prompt] = await this.db
      .select({ id: agentPrompts.id })
      .from(agentPrompts)
      .where(and(eq(agentPrompts.sessionId, sessionId), eq(agentPrompts.status, 'open')))
      .limit(1);
    const watchdog = row ? await this.get(row.id) : null;
    const quotaAllowed = !row || await watchdogQuotaAllowed(this.db, session.engine as Engine, row);
    return {
      server_time: new Date().toISOString(),
      watchdog,
      progress_timeout_seconds:
        quotaAllowed && row && row.deadlineAt > new Date().toISOString() && !prompt && WATCHDOG_LIVE.includes(row.status)
          ? row.progressTimeoutSeconds
          : null,
      terminate_requested:
        quotaAllowed && !!row &&
        row.sessionId === sessionId &&
        row.deadlineAt > new Date().toISOString() &&
        !prompt &&
        !session.closeRequestedAt &&
        ['capacity', 'hang', 'crash'].includes(row.lastError ?? '') &&
        WATCHDOG_LIVE.includes(row.status),
      binding_generation: session.bindingGeneration ?? 0,
      failure_account_v1: true as const,
      watchdog_observation_v1: true as const,
    };
  }
  /**
   * The account a reported failure happened on. A report stamped with the
   * account and binding generation of the failed run (cxx 0.9.222+) names it,
   * held to what the session's scope was bound to (now, or before its last
   * switch). An unstamped report is the scope's current account, unless the
   * scope was switched after the failed turn's last progress: then the failure
   * came from the account it left, and nothing is concluded about the new one.
   * A usage-limit refusal filed under the scope's current account whose
   * stated reset is the window of the account it left belongs to that one
   * (`refusalOfPreviousAccount`): the stamp names the binding the turn ended
   * on, not the login that served the refused request.
   * Null: not attributable.
   */
  private async failedAccount(
    session: { hostId: number; engine: string; providerAccountId: number | null; providerSessionId?: string | null },
    v: { last_progress_at: string; account_id?: number; binding_generation?: number; quota_limit?: boolean; retry_not_before?: string },
  ): Promise<number | null> {
    const leases = await continueLeases(this.db, session.engine as Engine, { hostId: session.hostId, leaseId: session.providerSessionId ?? null });
    const lease = leases?.lease;
    const account = this.boundFailedAccount(session, v, lease);
    if (account === null || !lease || account !== lease.accountId || lease.previousAccountId == null || lease.previousAccountId === account) return account;
    if (v.quota_limit !== true || !v.retry_not_before) return account;
    const previous = await refusalOfPreviousAccount(this.db, session.engine as Engine, {
      accountId: account, previousAccountId: lease.previousAccountId, boundAt: lease.boundAt, reset: v.retry_not_before, doubtMs: SWITCH_STALE_READING_MS,
    });
    return previous ? lease.previousAccountId : account;
  }
  /** The account of the binding the failed turn ran under (`failedAccount` without the reset check). */
  private boundFailedAccount(
    session: { providerAccountId: number | null },
    v: { last_progress_at: string; account_id?: number; binding_generation?: number },
    lease: typeof providerAccountSessions.$inferSelect | undefined,
  ): number | null {
    if (v.account_id !== undefined) {
      if (!lease) return v.account_id === session.providerAccountId ? v.account_id : null;
      if (v.binding_generation !== undefined && v.binding_generation !== (lease.bindingGeneration ?? 1))
        return v.binding_generation < (lease.bindingGeneration ?? 1) && v.account_id === lease.previousAccountId ? v.account_id : null;
      return v.account_id === lease.accountId ? v.account_id : null;
    }
    if (!lease) return session.providerAccountId ?? null;
    const bound = Date.parse(lease.boundAt ?? '');
    if ((lease.boundReason || lease.previousAccountId != null) && Number.isFinite(bound) && bound > Date.parse(v.last_progress_at)) return null;
    return lease.accountId;
  }
  /**
   * A watchdog activity report. With `observation_id` (cxx 0.9.222,
   * `watchdog_observation_v1`) a report the session already applied answers
   * its snapshot again without a second effect: no second exhaustion marker,
   * live check, stop, continuation or notice. `finishing`: the report comes
   * with the session's Finish (`watchdog_observation`), so no continuation of
   * the running session is armed; everything else applies as for a live report.
   */
  async activity(sessionId: string, token: string, raw: unknown, opts: { finishing?: boolean } = {}) {
    const peek = raw && typeof raw === 'object' ? (raw as { observation_id?: unknown }).observation_id : undefined;
    const observation = typeof peek === 'string' && WATCHDOG_OBSERVATION_ID.test(peek) ? peek : null;
    if (observation && observationApplied((await this.bridge(sessionId, token)).activity, observation)) return this.snapshot(sessionId, token);
    const result = await this.applyActivity(sessionId, token, raw, opts);
    if (observation && !(result && typeof result === 'object' && 'ignored' in result)) {
      try {
        await this.noteObservation(sessionId, observation);
      } catch {
        // Applied but not noted: a replay may repeat its (idempotent) effects.
      }
    }
    return result;
  }
  /** Notes `id` as applied in the session's activity record (owner command or SQL). */
  private async noteObservation(sessionId: string, id: string) {
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      await mutateOwnerState(owner, { kind: 'watchdog.observation', payload: { sessionId, observationId: id }, prepare: (context) => {
        const row = context.draft.table('agentSessions').get(sessionId);
        if (row) stageUpdate(context, 'agentSessions', sessionId, { activity: withAppliedObservation(row.activity, id) });
        return null;
      } });
      return;
    }
    await this.db.transaction(async (tx) => {
      const [row] = await tx.select({ activity: agentSessions.activity }).from(agentSessions).where(eq(agentSessions.id, sessionId)).for('update');
      if (row) await tx.update(agentSessions).set({ activity: withAppliedObservation(row.activity, id) }).where(eq(agentSessions.id, sessionId));
    });
  }
  private async applyActivity(sessionId: string, token: string, raw: unknown, opts: { finishing?: boolean }) {
    const v = z
      .object({
        last_progress_at: wireUtcDateTime,
        failure: z.enum(WATCHDOG_FAILURES).optional(),
        native_session_id: z.string().optional(),
        retry_not_before: wireUtcDateTime.optional(),
        quota_limit: z.boolean().optional(),
        termination_unconfirmed: z.boolean().optional(),
        // The run the failure happened on (cxx 0.9.222+, `failure_account_v1`).
        account_id: z.number().int().positive().optional(),
        binding_generation: z.number().int().positive().optional(),
        // One failed native turn (cxx 0.9.222, `watchdog_observation_v1`); deduped in `activity`.
        observation_id: z.string().regex(WATCHDOG_OBSERVATION_ID).optional(),
      })
      .strict()
      .parse(raw);
    const session = await this.bridge(sessionId, token),
      now = new Date().toISOString();
    if (v.native_session_id && v.native_session_id !== session.upstreamSessionId) return { ignored: true };
    // Every refusal belongs to the run it came from: a late refusal of the
    // account a scope just left must never mark the account it moved to.
    const failedOn = v.failure === 'capacity' || v.failure === 'auth' ? await this.failedAccount(session, v) : session.providerAccountId;
    // The provider refused the turn with its usage limit: that is the account
    // being exhausted, whatever the last reading said. Recorded first, so the
    // pool moves the scope and the recovery below sees the pool as it is now.
    let exhausted: QuotaExhaustion | null = null;
    if (v.failure === 'capacity' && v.quota_limit === true && failedOn) {
      try {
        exhausted = await recordQuotaExhaustion(this.db, { engine: session.engine as Engine, accountId: failedOn,
          hostId: session.hostId, sessionId, retryNotBefore: v.retry_not_before });
        if (exhausted) await new AccountSwitchService(this.db, this.keyring).evaluate(session.engine as Engine);
      } catch {
        // The failure report itself must still reach the watchdog; the policy
        // worker evaluates the pool again within a minute.
      }
    }
    // The provider rejected the login: prove the account (a definitive
    // rejection marks it failed) and let the policy move the scope off it, or
    // back to the account it left right before (account-switch.ts).
    let auth: AuthFailureOutcome | null = null;
    if (v.failure === 'auth' && failedOn) auth = await this.reportAuthFailure(session, failedOn);
    if (ownerRuntimeFor(this.db)) return this.activityOwned(sessionId, token, v, exhausted, failedOn, auth, opts.finishing === true);
    if (v.failure === 'capacity' && failedOn && session.upstreamSessionId) {
      const snapshot = await quotaSnapshot(this.db, failedOn, session.engine as Engine);
      const interruption = quotaInterruption(snapshot, v.quota_limit === true, v.retry_not_before);
      // Where the pool decides the recovery, the reset of this one account is
      // no time to wait for: the first check comes soon and the gate
      // (`quotaRecoveryGate`) produces whatever wait the pool needs. Arming a
      // recovery on the refusal alone is the owner runtime's (`activityOwned`).
      const pooled = !!(interruption || exhausted) && await poolRecoveryApplies(this.db, session.engine as Engine, failedOn);
      if (pooled) v.retry_not_before = undefined;
      if (interruption) {
        let current = await this.forSession(sessionId);
        // A scheduled delivery already owns an exact-session execution lane. Attach
        // the quota wait to that run rather than launching a competing watchdog.
        const messages = !current ? await this.db.select().from(agentBusMessages).where(and(
          eq(agentBusMessages.deliverySessionId, sessionId), eq(agentBusMessages.targetAddressId, session.agentBusAddressId!),
        )).orderBy(desc(agentBusMessages.createdAt)).limit(1) : [];
        const [scheduled] = messages[0] ? await this.db.select().from(agentScheduleRuns).where(and(
          eq(agentScheduleRuns.messageId, messages[0].id), eq(agentScheduleRuns.persistent, 1),
          inArray(agentScheduleRuns.status, ['queued', 'leased', 'accepted', 'recovering', 'capacity_wait']),
        )).limit(1) : [];
        if (scheduled) {
          await this.db.update(agentScheduleRuns).set({ quotaRecovery: {
            account_id: failedOn, native_session_id: session.upstreamSessionId,
            window: interruption.kind, reset_at: interruption.reset_at,
            attempts: scheduled.quotaRecovery?.attempts ?? 0, attempt_at: scheduled.quotaRecovery?.attempt_at ?? null,
          } }).where(eq(agentScheduleRuns.id, scheduled.id));
        }
        if (!current && !scheduled && interruption.enabled && session.invocationKind !== 'peer_delivery') {
          // A quota watchdog is armed only by a proven interrupted turn, never by usage alone.
          current = await this.enable({ target: `agent:${session.agentBusAddressId}`,
            task_key: `quota:${session.upstreamSessionId}`,
            continuation: 'The previous turn was interrupted by a provider quota limit. Continue only its unfinished authorized task, preserving the existing native subagents. Check quota_get before heavy work. If the task is finished or canceled, report that and call watchdog_finish; do not invent new work.',
            duration_seconds: 604800, progress_timeout_seconds: 600,
          }, `quota:${sessionId}`, sessionId);
        }
        if (current && WATCHDOG_LIVE.includes(current.status)) {
          await this.db.update(agentWatchdogs).set({ quotaAccountId: failedOn,
            quotaWindow: interruption.kind, quotaResetAt: interruption.reset_at,
            ...(current.created_by.startsWith('quota:') && interruption.reset_at ? { deadlineAt: new Date(Math.max(Date.now() + 604800000, Date.parse(interruption.reset_at) + 86400000)).toISOString() } : {}),
          }).where(eq(agentWatchdogs.id, current.id));
          // One durable wake, fenced by the existing native-session recovery executor.
          if (interruption.reset_at && !pooled) v.retry_not_before = interruption.retry_at;
        }
      }
    }
    // Local clocks may drift. Never let a client move progress into the future.
    const progress = new Date(Math.min(Date.parse(v.last_progress_at), Date.parse(now))).toISOString();
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(agentWatchdogs)
        .where(
          and(
            eq(agentWatchdogs.targetAddressId, session.agentBusAddressId!),
            eq(agentWatchdogs.nativeSessionId, session.upstreamSessionId ?? ''),
            inArray(agentWatchdogs.status, WATCHDOG_LIVE),
          ),
        )
        .for('update');
      if (!row) return;
      if (row.deadlineAt <= now) {
        await this.stop(tx, row, 'expired', 'deadline', now);
        return;
      }
      if (v.failure === 'blocked' || v.failure === 'auth') {
        await this.stop(tx, row, 'blocked', v.failure === 'auth' ? 'auth_rejected' : 'provider_error', now);
        return;
      }
      if (v.failure === 'user_stop') {
        await this.stop(tx, row, 'disabled', 'user_stop', now);
        return;
      }
      await tx
        .update(agentWatchdogs)
        .set({
          lastProgressAt: progress > row.lastProgressAt ? progress : row.lastProgressAt,
          updatedAt: now,
        })
        .where(eq(agentWatchdogs.id, row.id));
      if (v.failure && row.status === 'watching') {
        const at = watchdogRetryTime(new Date(), v.retry_not_before);
        await tx
          .update(agentWatchdogs)
          .set({
            status: v.failure === 'capacity' ? 'capacity_wait' : 'recovering',
            lastError: v.failure,
            updatedAt: now,
          })
          .where(eq(agentWatchdogs.id, row.id));
        await tx
          .update(agentSchedules)
          .set({ atTime: at, nextDueAt: at, updatedAt: now })
          .where(eq(agentSchedules.id, row.scheduleId));
      }
    });
    return this.snapshot(sessionId, token);
  }
  /**
   * After the provider rejected a session's login: the account is proven
   * live (a definitive rejection marks it failed) and the policy moves the
   * scope off it, rolling a fresh switch back to the account it left
   * (`AccountSwitchService.authFailure`). Never fails the report.
   */
  private async reportAuthFailure(session: { hostId: number; engine: string; providerSessionId?: string | null }, accountId: number): Promise<AuthFailureOutcome | null> {
    let env: Env | null = null;
    try {
      env = loadEnv();
    } catch {
      // No runner configuration here (tests, tools): no live check, nothing is concluded about the account.
    }
    const switches = new AccountSwitchService(this.db, this.keyring, env ? { prover: accountProverFor({ db: this.db, keyring: this.keyring, env }) } : {});
    try {
      return await switches.authFailure({ hostId: session.hostId, engine: session.engine as Engine, leaseId: session.providerSessionId ?? null, accountId, actor: null });
    } catch {
      // The failure report itself must still reach the watchdog.
    }
    return null;
  }
  private async activityOwned(sessionId: string, token: string, v: { last_progress_at: string; failure?: WatchdogFailure; retry_not_before?: string; quota_limit?: boolean; termination_unconfirmed?:boolean }, exhausted: QuotaExhaustion | null = null, failedOn: number | null = null, auth: AuthFailureOutcome | null = null, finishing = false) {
    const owner = ownerRuntimeFor(this.db)!, session = await this.bridge(sessionId, token);
    const engine = session.engine as Engine;
    const scope = { hostId: session.hostId, leaseId: session.providerSessionId ?? null };
    const reading = v.failure === 'capacity' && failedOn && session.upstreamSessionId ? await quotaSnapshot(this.db, failedOn, engine) : null;
    // A fresh reading of 100 %, or the provider's own refusal with a known
    // window. The refusal alone arms a reset recovery only where one can run to
    // its end: that recovery terminates the session, and only a resident daemon
    // resumes it. Elsewhere the session stays as it is, as before the refusal
    // was recorded.
    const address = session.agentBusAddressId ? owner.state.snapshot().addresses.get(session.agentBusAddressId) : undefined;
    const daemon = owner.state.snapshot().table('hostDaemons').get(session.hostId);
    const resident = !!address && !!daemon && daemonResidentFor(daemon.settings, address.username);
    const quota = reading ? quotaInterruption(reading, v.quota_limit === true, v.retry_not_before) ?? (resident ? exhaustionInterruption(exhausted, reading) : null) : null;
    // Where the pool decides the recovery, the reset of this one account is no
    // time to wait for: the first check comes soon and the gate
    // (`quotaRecoveryGate`) produces whatever wait the pool needs.
    const pooled = !!(quota || exhausted) && !!failedOn && await poolRecoveryApplies(this.db, engine, failedOn);
    // A turn the provider's quota ended (or whose login it rejected) can go on
    // at once where this very scope can switch to an account with room: the
    // session stays, its scope switches (Claude at once, mid-turn too), and one
    // continuation follows the switch, once the session uses the new login
    // (`quotaRecoveryGate`). That is the account policy's decision (`auto`);
    // only a wait for a reset needs the quota policy's auto-resume. A receiver
    // that cannot take a delivery while idle (Kimi) gets none: it would wait
    // for a person while the console showed it as automatic.
    const authFailed = v.failure === 'auth' && !!failedOn;
    let continues = false;
    let manual: string | null = null;
    if (!finishing && (quota || exhausted || authFailed) && failedOn && session.upstreamSessionId && session.agentBusAddressId && session.invocationKind !== 'peer_delivery') {
      const state = owner.state.snapshot(), receiver = receiverState(session.receiver);
      const live = state.table('agentWatchdogs').by('targetAddressId', session.agentBusAddressId).some(row => WATCHDOG_LIVE.includes(row.status));
      const pending = state.table('agentScheduleRuns').by('targetAddressId', session.agentBusAddressId).some(row => row.persistent && ['waiting','queued','leased','accepted','recovering','capacity_wait'].includes(row.status));
      const attached = !!receiver && !receiver.failure && !!receiver.probes.peer;
      // After a rejected login the scope may already be back on the account it
      // left (a rollback): that is a target as well, if it has room.
      const possible = !live && !pending && attached && (
        await poolContinuePossible(this.db, engine, failedOn, Date.now(), scope) ||
        (authFailed && auth?.rolled_back_to != null && await poolContinuePossible(this.db, engine, failedOn, Date.now()))
      );
      if (possible && !receiverIdleDelivery(receiver, engine)) manual = 'no_idle_delivery';
      else if (possible) {
        try {
          await this.enable(authFailed
            ? { target: `agent:${session.agentBusAddressId}`, task_key: `${AUTH_SWITCH_TASK}${session.upstreamSessionId}:${Date.now()}`, continuation: AUTH_SWITCH_CONTINUATION, duration_seconds: 7200, progress_timeout_seconds: 600 }
            : { target: `agent:${session.agentBusAddressId}`, task_key: `${QUOTA_SWITCH_TASK}${session.upstreamSessionId}:${Date.now()}`, continuation: QUOTA_SWITCH_CONTINUATION, duration_seconds: 7200, progress_timeout_seconds: 600 }, `quota:${sessionId}`, sessionId);
          continues = true;
        } catch (error) {
          // A session that cannot carry a watchdog (an older wrapper, a binding
          // that just changed) keeps the recovery it had before.
          if (!(error instanceof ConflictError || error instanceof ForbiddenError || error instanceof ValidationError)) throw error;
        }
      }
    }
    if (!continues && quota && failedOn && session.upstreamSessionId) {
      const state = owner.state.snapshot();
      const current = await this.forSession(sessionId);
      const message = !current ? state.table('agentBusMessages').by('deliverySessionId', sessionId).filter(row => row.targetAddressId === session.agentBusAddressId).sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0] : undefined;
      const scheduled = message ? state.table('agentScheduleRuns').by('messageId', message.id).find(row => row.persistent && ['queued','leased','accepted','recovering','capacity_wait'].includes(row.status)) : undefined;
      // The reset recovery requests termination and only a resident daemon
      // starts the session again; elsewhere arming it would end the session
      // for good, whichever proof (refusal or fresh full reading) came in.
      if (!current && !scheduled && quota.enabled && resident && session.invocationKind !== 'peer_delivery') await this.enable({ target: `agent:${session.agentBusAddressId}`, task_key: `quota:${session.upstreamSessionId}`, continuation: 'The previous turn was interrupted by a provider quota limit. Continue only its unfinished authorized task, preserving the existing native subagents. Check quota_get before heavy work. If the task is finished or canceled, report that and call watchdog_finish; do not invent new work.', duration_seconds: 604800, progress_timeout_seconds: 600 }, `quota:${sessionId}`, sessionId);
    }
    const now = new Date().toISOString(), progress = new Date(Math.min(Date.parse(v.last_progress_at), Date.parse(now))).toISOString();
    const current = owner.state.snapshot().table('agentWatchdogs').by('targetAddressId', session.agentBusAddressId!).find(row => row.nativeSessionId === session.upstreamSessionId && WATCHDOG_LIVE.includes(row.status));
    let authStopped = false;
    // Plain progress is RAM-only (control-plane/progress.ts): no owner command, no SQL.
    if (!quota && !v.failure) {
      if (current) noteWatchdogProgress(owner, current.id, progress, id => WATCHDOG_LIVE.includes(owner.state.snapshot().table('agentWatchdogs').get(id)?.status ?? ''));
      return this.snapshot(sessionId, token);
    }
    await mutateOwnerState(owner, { kind: 'watchdog.activity', payload: { sessionId, progress, failure: v.failure ?? null }, prepare: async context => {
      const live = await this.bridge(sessionId, token);
      if(v.failure && ['capacity','crash','hang'].includes(v.failure))stageSupervisorArm(context,context.draft.table('agentSessions').get(sessionId)!,this.keyring,now);
      const row = context.draft.table('agentWatchdogs').by('targetAddressId', live.agentBusAddressId!).find(row => row.nativeSessionId === live.upstreamSessionId && WATCHDOG_LIVE.includes(row.status));
      if (row && quotaSwitchWatchdog(row)) {
        // Neither terminated nor timed: it looks shortly whether the scope has
        // moved, and further failure reports of the same turn change nothing.
        const armedNow = row.status === 'watching' && !!failedOn;
        if (armedNow && (v.failure === 'capacity' || (v.failure === 'auth' && authSwitchWatchdog(row)))) {
          const at = new Date(Date.parse(now) + QUOTA_SWITCH_FIRST_CHECK_MS).toISOString();
          stageUpdate(context, 'agentWatchdogs', row.id, v.failure === 'auth'
            ? { quotaAccountId: failedOn, quotaWindow: AUTH_SWITCH_WINDOW, quotaResetAt: null, status: 'capacity_wait', lastError: 'auth_switch', updatedAt: now }
            : { quotaAccountId: failedOn, quotaWindow: exhausted?.window ?? quota?.kind ?? null,
                quotaResetAt: exhausted?.until ?? quota?.reset_at ?? null, status: 'capacity_wait', lastError: 'quota_switch', updatedAt: now });
          stageUpdate(context, 'agentSchedules', row.scheduleId, { atTime: at, nextDueAt: at, updatedAt: now });
        } else if (v.failure === 'auth' && row.quotaAttempts > 0) {
          // The one continuation already ran and met a rejected login: no second one.
          stageStopWatchdog(context, row, 'blocked', 'auth_rejected', now);
          authStopped = true;
        } else if (v.failure === 'blocked' || v.failure === 'user_stop') stageStopWatchdog(context, row, v.failure === 'blocked' ? 'blocked' : 'disabled', v.failure === 'blocked' ? 'provider_error' : 'user_stop', now);
        return null;
      }
      if (quota && failedOn && live.upstreamSessionId) {
        const message = !row ? context.draft.table('agentBusMessages').by('deliverySessionId', sessionId).filter(item => item.targetAddressId === live.agentBusAddressId).sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0] : undefined;
        const run = message ? context.draft.table('agentScheduleRuns').by('messageId', message.id).find(item => item.persistent && ['queued','leased','accepted','recovering','capacity_wait'].includes(item.status)) : undefined;
        if (run) stageUpdate(context, 'agentScheduleRuns', run.id, { quotaRecovery: { account_id: failedOn, native_session_id: live.upstreamSessionId, window: quota.kind, reset_at: quota.reset_at, attempts: run.quotaRecovery?.attempts ?? 0, attempt_at: run.quotaRecovery?.attempt_at ?? null, stop_id: run.quotaRecovery?.stop_id ?? null } });
        if (row) stageUpdate(context, 'agentWatchdogs', row.id, { quotaAccountId: failedOn, quotaWindow: quota.kind, quotaResetAt: quota.reset_at, ...(row.createdBy.startsWith('quota:') && quota.reset_at ? { deadlineAt: new Date(Math.max(Date.now() + 604800000, Date.parse(quota.reset_at) + 86400000)).toISOString() } : {}) });
      }
      if (!row) return null;
      if (row.deadlineAt <= now) { stageStopWatchdog(context, row, 'expired', 'deadline', now); return null; }
      if (v.failure === 'blocked' || v.failure === 'user_stop') { stageStopWatchdog(context, row, v.failure === 'blocked' ? 'blocked' : 'disabled', v.failure === 'blocked' ? (v.termination_unconfirmed ? 'termination_unconfirmed' : 'provider_error') : 'user_stop', now); return null; }
      // A recovery that restarts or re-prompts the session would only meet the
      // rejected login again: it stops, visibly.
      if (v.failure === 'auth') { stageStopWatchdog(context, row, 'blocked', 'auth_rejected', now); authStopped = true; return null; }
      if (progress > row.lastProgressAt) stageUpdate(context, 'agentWatchdogs', row.id, { lastProgressAt: progress, updatedAt: now });
      if (v.failure && row.status === 'watching') {
        if (row.createdBy === 'supervisor') {
          const work = context.draft.table('agentWorkStates').get(row.targetAddressId);
          if (work && !work.incidentAt) {
            const deadlineAt = new Date(Date.parse(now) + 7200000).toISOString();
            stageUpdate(context,'agentWorkStates',work.addressId,{incidentAt:now,deadlineAt});
            stageUpdate(context,'agentWatchdogs',row.id,{deadlineAt});
          }
        }
        const at = watchdogRetryTime(new Date(now), pooled ? undefined : quota?.reset_at ? quota.retry_at : v.retry_not_before);
        stageUpdate(context, 'agentWatchdogs', row.id, { status: v.failure === 'capacity' ? 'capacity_wait' : 'recovering', lastError: v.failure, updatedAt: now });
        stageUpdate(context, 'agentSchedules', row.scheduleId, { atTime: at, nextDueAt: at, updatedAt: now });
      }
      return null;
    } });
    // A rejected login that nothing continues is the operator's to see: one
    // notice per report (the wrapper reports a failed turn once).
    if (authFailed && !continues) {
      try {
        await createAdminEventsService(this.db).record({ type: 'agent.auth_stopped', hostId: session.hostId, payload: {
          session_id: sessionId, address_id: session.agentBusAddressId, engine, account_id: failedOn,
          account_rejected: auth?.account_rejected ?? null, rolled_back_to: auth?.rolled_back_to ?? null,
          reason: authStopped ? 'auth_rejected' : session.invocationKind === 'peer_delivery' ? 'peer_delivery' : 'no_continuation',
        } });
      } catch {
        // The report has been handled; a lost notice only hides it from the log.
      }
    }
    // The stop is on record whatever recovery followed: the operator sees what
    // the policies left to them, and a recovery already running is linked.
    // The provider's refusal is proof on its own, also where no marker is
    // kept and no reading is full: Codex reports its structured
    // usageLimitExceeded this way. Its window and reset are only inferred from
    // the readings; a bare default guess is not shown as a reset. As for the
    // marker, an unlimited or disabled account concludes nothing (Kimi reports
    // its 429 refusal the same way, interface-ckx.md). A refusal that cannot be
    // attributed to an account (it came from before the scope's switch) is
    // still a stop, without an account.
    const refused = v.quota_limit === true && !exhausted && failedOn
      && !reading?.unlimited && (!reading || reading.account_state === 'enabled') ? quotaExhaustionEnd(Date.now(), v.retry_not_before, reading?.windows ?? []) : null;
    const unattributed = v.quota_limit === true && !failedOn;
    if (v.failure === 'capacity' && (exhausted || quota || refused || unattributed) && session.invocationKind !== 'peer_delivery') {
      try {
        const stop = await recordQuotaStop(this.db, { sessionId, proof: exhausted || refused || unattributed ? 'quota_limit' : 'reading', accountId: failedOn ?? null,
          window: exhausted?.window ?? quota?.kind ?? refused?.window ?? null,
          resetAt: (exhausted && exhausted.source !== 'default' ? exhausted.until : null) ?? quota?.reset_at ?? (refused && refused.source !== 'default' ? refused.until : null) });
        // Automation that cannot happen is not shown as automatic: the stop
        // stays open for the operator, who is told why.
        if (stop && manual && !noticedManualStops.has(stop)) {
          if (noticedManualStops.size > 2000) noticedManualStops.clear();
          noticedManualStops.add(stop);
          await createAdminEventsService(this.db).record({ type: 'quota.stop.manual', hostId: session.hostId, payload: { quota_stop_id: stop, session_id: sessionId, engine, reason: manual } });
        }
      } catch {
        // The failure report itself has been handled; a lost record only hides the stop from the list.
      }
    }
    return this.snapshot(sessionId, token);
  }
  async tick(now = new Date()) {
    if (ownerRuntimeFor(this.db)) return tickOwnedWatchdogs(this.db, now);
    const rows = await this.db
      .select({ id: agentWatchdogs.id })
      .from(agentWatchdogs)
      .where(inArray(agentWatchdogs.status, WATCHDOG_LIVE))
      .orderBy(asc(agentWatchdogs.id));
    for (const { id } of rows)
      await this.db.transaction(async (tx) => {
        const row = await this.load(tx, id, true),
          timestamp = now.toISOString();
        if (!WATCHDOG_LIVE.includes(row.status)) return;
        if (row.deadlineAt <= timestamp) {
          await this.stop(tx, row, 'expired', 'deadline', timestamp);
          return;
        }
        let target;
        try {
          target = await this.eligible(tx, row.targetAddressId);
        } catch (e) {
          if (!(e instanceof ForbiddenError)) throw e;
          await this.stop(tx, row, 'blocked', 'target_unavailable', timestamp);
          return;
        }
        if (row.quotaAccountId && !(await watchdogQuotaAllowed(this.db, target.engine as Engine, row))) {
          await this.stop(tx, row, 'blocked', 'quota_policy_disabled', timestamp);
          return;
        }
        if (target.lastUpstreamSessionId !== row.nativeSessionId || target.continuity !== 'native') {
          await this.stop(tx, row, 'blocked', 'native_session_changed', timestamp);
          return;
        }
        const [original] = row.messageId
          ? await tx.select().from(agentBusMessages).where(eq(agentBusMessages.id, row.messageId))
          : [];
        if (original?.taskResultStatus || original?.status === 'canceled' || original?.cancelRequestedAt) {
          await this.stop(tx, row, 'completed', original.taskResultStatus ?? 'user_stop', timestamp);
          return;
        }
        const [run] = await tx
          .select()
          .from(agentScheduleRuns)
          .where(eq(agentScheduleRuns.scheduleId, row.scheduleId))
          .orderBy(desc(agentScheduleRuns.createdAt))
          .limit(1);
        if (run && ['completed', 'blocked', 'dead', 'canceled'].includes(run.status)) {
          const [message] = run.messageId
            ? await tx.select().from(agentBusMessages).where(eq(agentBusMessages.id, run.messageId))
            : [];
          await this.stop(
            tx,
            row,
            run.status === 'completed' ? 'completed' : 'blocked',
            message?.taskResultStatus ?? run.lastError ?? 'unknown',
            timestamp,
          );
          return;
        }
        const [session] = await tx
          .select()
          .from(agentSessions)
          .where(eq(agentSessions.id, target.currentSessionId ?? row.sessionId));
        if (session?.closeRequestedAt) {
          await this.stop(tx, row, 'disabled', 'user_stop', timestamp);
          return;
        }
        if (row.status !== 'watching' || row.quotaAccountId) return;
        if (session && !session.endedAt && Date.parse(session.heartbeatAt) > now.getTime() - 90000) return;
        const at = watchdogRetryTime(now);
        await tx
          .update(agentWatchdogs)
          .set({ status: 'recovering', lastError: 'connection_lost', updatedAt: timestamp })
          .where(eq(agentWatchdogs.id, id));
        await tx
          .update(agentSchedules)
          .set({ atTime: at, nextDueAt: at, updatedAt: timestamp })
          .where(eq(agentSchedules.id, row.scheduleId));
      });
  }
}
