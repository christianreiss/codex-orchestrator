import { ownedCredentialDeadline } from '../control-plane/credentials.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { tickOwnedSchedules, sweepOwnedSchedules, mutateOwnedSchedule, scheduleInputFrom } from './schedules/owner.js';
import { randomUUID } from 'node:crypto';
import { desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { agentSchedules, agentScheduleRuns, agentBusMessages } from '../db/schema.js';
import type { Keyring } from '../security/keyring.js';
import { decrypt } from '../security/secret-box.js';
import { safeHashEqual } from './agent-messaging/internals.js';
import { NotFoundError, ForbiddenError, ValidationError } from '../http/errors.js';
import { readFleetEngineState } from './engine-switch.js';
import { activeHostEngines } from './host-engine-policy.js';
import { isEngine } from '../util/engine.js';
import { messagingHostEligible } from './agent-messaging/eligibility.js';
import { wsPublisher } from '../ws/publisher.js';
import { nextOccurrence, scheduleInput, type ScheduleInput } from './schedules/timing.js';
import { scheduleNeedsOperator } from './schedules/attention.js';
import { sha256Hex } from '../security/hash.js';

type Schedule = typeof agentSchedules.$inferSelect;
const activeStatuses = ['waiting', 'queued', 'leased', 'accepted', 'recovering', 'capacity_wait'];

export class SchedulesService {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
  ) {}
  private decode(value: string) {
    return decrypt(value, this.keyring);
  }
  private view(row: Omit<Schedule, 'promptEnc'> & { promptEnc?: string }, reveal = false) {
    const { prompt: _unused, ...input } = scheduleInputFrom(row);
    const prompt = reveal ? this.decode(row.promptEnc!) : undefined;
    return {
      ...input,
      ...(reveal ? { prompt } : {}),
      id: row.id,
      next_due_at: row.nextDueAt,
      pause_reason: row.pauseReason,
      version: row.version,
      created_by: row.createdBy,
      updated_by: row.updatedBy,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }
  /**
   * Whether `target` (`agent:<uuid>`) names an agent of host `hostId`, and
   * whether a host's secret scope narrows it (see `secret-scope.ts`), both as
   * the owner state holds them now.
   */
  targetsHost(target: unknown, hostId: number): boolean {
    if (typeof target !== 'string' || !/^agent:[0-9a-f-]{36}$/i.test(target)) return false;
    const owner = ownerRuntimeFor(this.db); owner.assertOwner();
    return owner.state.snapshot().addresses.get(target.slice(6).toLowerCase())?.hostId === hostId;
  }
  /** The `agent:<uuid>` a schedule wakes, or null for an unknown one. */
  targetOf(id: unknown): string | null {
    if (typeof id !== 'string') return null;
    const owner = ownerRuntimeFor(this.db); owner.assertOwner();
    const row = owner.state.snapshot().table('agentSchedules').get(id);
    return row && !row.deletedAt ? `agent:${row.targetAddressId}` : null;
  }
  async list(args: Record<string, unknown> = {}) {
    const { limit, after } = z
      .object({
        limit: z.coerce.number().int().min(1).max(200).default(100),
        after: z.guid().optional(),
      })
      .strict()
      .parse(args);
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); const state = owner.state.snapshot();
    const all = state.table('agentSchedules').all().filter(row => !row.deletedAt && !state.table('agentWatchdogs').by('scheduleId', row.id).length);
    const rows = all.filter(row => !after || row.id > after).sort((a,b) => a.id.localeCompare(b.id)).slice(0, limit + 1);
    // The newest run, so a wake-up whose runs keep stopping on its configuration shows it in the list.
    const lastRun = (id: string) => {
      const run = [...state.table('agentScheduleRuns').by('scheduleId', id)].sort((a, b) => b.dueAt.localeCompare(a.dueAt) || b.createdAt.localeCompare(a.createdAt))[0];
      return run ? { status: run.status, reason: run.lastError, at: run.dueAt } : null;
    };
    // Counted over every wake-up, not this page: the Overview reads it with limit=1 (D-12).
    const needsOperator = all.filter(row => scheduleNeedsOperator(row, lastRun(row.id))).length;
    return {
      schedules: rows.slice(0, limit).map(row => { const run = lastRun(row.id); return { ...this.view(row), last_run: run, needs_operator: scheduleNeedsOperator(row, run) }; }),
      next_cursor: rows.length > limit ? rows[limit - 1]!.id : null,
      needs_operator: needsOperator,
    };
  }
  private async load(db: Pick<Database, 'select'>, id: string) {
    const owner = ownerRuntimeFor(db);
    owner.assertOwner(); const row = owner.state.snapshot().table('agentSchedules').get(id) ?? (await db.select().from(agentSchedules).where(eq(agentSchedules.id, id)))[0];
    if (!row || row.deletedAt) throw new NotFoundError('Schedule not found', 'schedule_not_found');
    const content = (await db.select({ promptEnc: agentSchedules.promptEnc }).from(agentSchedules).where(eq(agentSchedules.id, id)))[0];
    if (!content) throw new NotFoundError('Schedule content not found');
    return { ...row, ...content };
  }
  async get(raw: unknown) {
    const id = z.guid().parse(raw),
      row = await this.load(this.db, id);
    const runs = await this.db
      .select()
      .from(agentScheduleRuns)
      .where(eq(agentScheduleRuns.scheduleId, id))
      .orderBy(desc(agentScheduleRuns.createdAt))
      .limit(100);
    const messages = runs.some((r) => r.messageId)
      ? await this.db
          .select({
            id: agentBusMessages.id,
            result: agentBusMessages.taskResultStatus,
            status: agentBusMessages.status,
            reason: agentBusMessages.lastErrorCode,
          })
          .from(agentBusMessages)
          .where(
            inArray(
              agentBusMessages.id,
              runs.flatMap((r) => (r.messageId ? [r.messageId] : [])),
            ),
          )
      : [];
    return {
      schedule: this.view(row, true),
      runs: runs.map((r) => ({
        id: r.id,
        due_at: r.dueAt,
        status: r.status,
        message_id: r.messageId,
        persistent: !!r.persistent,
        recovery_count: r.recoveryCount,
        max_recovery_attempts: r.maxRecoveryAttempts,
        warning_at: r.warningAt,
        task_result_status: messages.find((m) => m.id === r.messageId)?.result ?? null,
        transport_status: messages.find((m) => m.id === r.messageId)?.status ?? null,
        delivery_reason: messages.find((m) => m.id === r.messageId)?.reason ?? null,
        next_attempt_at: r.nextAttemptAt,
        last_error: r.lastError,
        updated_at: r.updatedAt,
      })),
    };
  }
  private first(v: ScheduleInput, now: Date) {
    if (v.kind !== 'once') return nextOccurrence(v, now);
    if (new Date(v.at!).getTime() <= now.getTime())
      throw new ValidationError('Wake time must be in the future');
    return new Date(v.at!).toISOString();
  }
  async create(raw: unknown, actor: string) {
    const v = scheduleInput.parse(raw),
      id = randomUUID();
    this.first(v, new Date());
    await mutateOwnedSchedule(this.db, this.keyring, 'create', id, actor, v); await this.changed(id); return this.get(id);
  }
  async update(raw: Record<string, unknown>, actor: string) {
    const id = z.guid().parse(raw.id),
      version = z.number().int().positive().parse(raw.version);
    const patch = { ...raw };
    delete patch.id;
    delete patch.version;
    await mutateOwnedSchedule(this.db, this.keyring, 'update', id, actor, patch, version); await this.changed(id); return this.get(id);
  }
  async remove(raw: Record<string, unknown>, actor: string) {
    const { id, version } = z
        .object({ id: z.guid(), version: z.number().int().positive() })
        .strict()
        .parse(raw);
    await mutateOwnedSchedule(this.db, this.keyring, 'remove', id, actor, {}, version); await this.changed(id); return { id, deleted: true };
  }
  private async changed(id: string) {
    wsPublisher.publish('schedules.changed', { schedule_id: id }); return;
  }
  async tick(now = new Date()) {
    return tickOwnedSchedules(this.db, this.keyring, now);
  }
  /**
   * Retires wake-ups nobody can answer any more, 24 h after their agent is gone
   * (the same grace an agent name stays reserved). A finished one-shot is
   * deleted; a recurring one is paused with `pause_reason = agent_gone`, which
   * the operator can undo with Enable. Persistent schedules are left alone while
   * their agent's address exists: resuming dormant agents is their purpose.
   * Watchdog schedules keep their own lifecycle.
   */
  async sweepStale(now = new Date(), actor = 'system:sweep') {
    return sweepOwnedSchedules(this.db, now, actor);
  }
  /**
   * Polled by every live session (every 5 s). One statement reads the bridge credential, binding, host, fleet flags,
   * the governing schedule, an open prompt and the active persistent run; it used to be six to seven reads. The
   * decisions and response shapes are unchanged.
   */
  async sessionPolicy(sessionId: string, token: string) {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); const state = owner.state.snapshot(), session = state.sessions.get(sessionId);
    if (!session || session.endedAt || ownedCredentialDeadline(state, 'session', sessionId) <= Date.now() || !safeHashEqual(session.bridgeTokenHash, sha256Hex(token))) throw new ForbiddenError('Invalid session bridge', 'schedule_bridge_invalid');
    const address = session.agentBusAddressId ? state.addresses.get(session.agentBusAddressId) : undefined;
    if (!address || !address.enabled || address.archivedAt || address.currentSessionId !== sessionId || state.table('versions').get('api_disabled')?.version === '1' || state.table('versions').get('agent_messaging_enabled')?.version !== '1') return { progress_timeout_seconds: null };
    const host = state.hosts.get(session.hostId);
    if (!host || session.hostAuthFingerprint !== host.authFingerprint || !messagingHostEligible(host) || !isEngine(address.engine) || !activeHostEngines(host.engines, await readFleetEngineState(this.db)).includes(address.engine)) return { progress_timeout_seconds: null };
    const enabled = state.table('agentSchedules').by('targetAddressId', address.id).filter(row => row.enabled && !row.deletedAt && !state.table('agentWatchdogs').by('scheduleId', row.id).length);
    const schedules = enabled.filter(row => row.persistent).sort((a,b) => (a.progressTimeoutSeconds ?? 0) - (b.progressTimeoutSeconds ?? 0));
    // An accepted execution retains its snapshot even when future settings change.
    const active = state.table('agentScheduleRuns').by('targetAddressId', address.id).filter(row => row.persistent && activeStatuses.includes(row.status) && enabled.some(schedule => schedule.id === row.scheduleId) && (session.activeTurnId || row.messageId && state.table('agentBusMessages').get(row.messageId)?.status === 'accepted')).sort((a,b) => (a.progressTimeoutSeconds ?? 0) - (b.progressTimeoutSeconds ?? 0))[0];
    const openPrompt = state.table('agentPrompts').by('sessionId', sessionId).some(row => row.status === 'open');
    return { progress_timeout_seconds: openPrompt ? null : active?.progressTimeoutSeconds ?? (session.activeTurnId && schedules[0]?.nextDueAt ? schedules[0].progressTimeoutSeconds : null), binding_generation: address.bindingGeneration };
  }
}
