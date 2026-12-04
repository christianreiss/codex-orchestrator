import { randomUUID } from 'node:crypto';
import { desc } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { agentQuotaStops, agentSchedules } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../http/errors.js';
import type { Keyring } from '../security/keyring.js';
import { encrypt } from '../security/secret-box.js';
import { mutateOwnerState, ownerRuntimeFor, requireOwnerRuntime, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import type { StateRow } from '../control-plane/state/catalog.js';
import { stageDelete, stageUpdate } from '../control-plane/state/rows.js';
import { stageStopWatchdog } from '../control-plane/state/session-lifecycle.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { ownerPresence } from '../control-plane/presence.js';
import { wsPublisher } from '../ws/publisher.js';
import { isEngine, type Engine } from '../util/engine.js';
import { receiverState } from './agent-receiver-state.js';
import { daemonResidentFor } from './host-daemon/policy.js';
import { readAccountPolicy, readLiveSwitch } from './account-policy.js';
import { quotaContinueFence, QUOTA_SWITCH_CONTINUATION, QUOTA_SWITCH_FIRST_CHECK_MS, QUOTA_SWITCH_TASK } from './watchdog-lifecycle.js';
import type { QuotaRecovery } from './quota-observation.js';

/**
 * Sessions stopped at a provider usage limit (`agent_quota_stops`). A stop is
 * recorded when a turn fails with capacity and the limit is proven; it shows
 * the operator what the automatic recovery (account policy `auto`, quota
 * policy auto-resume) leaves to them, and lets them resume it once:
 * - `continue`: a live Claude, Codex or Grok session with its receiver gets one continuation
 *   through the non-terminating quota-switch watchdog, after the switch or the
 *   reset (`quotaRecoveryGate`).
 * - `resume`: an ended session on a resident-daemon host is resumed from its
 *   exact transcript by a persistent `once` schedule; a missing transcript
 *   blocks it (`schedule_transcript_missing`), never a fresh session.
 * - `manual`: anything else; the list shows the command to run on the host.
 * The resume is the explicit operator intent the quota policy's auto-resume
 * switches wait for: the watchdog carries `quota_stop_id`, the schedule run
 * `quotaRecovery.stop_id`. Every other fence stays.
 *
 * States: open → recovering → resumed | dismissed | superseded | expired; a
 * recovery that ends without delivering puts the stop back to open with its
 * reason in `last_error`.
 */

export type QuotaStop = StateRow<'agentQuotaStops'>;
export type QuotaStopState = QuotaStop['state'];
export type QuotaStopProof = QuotaStop['proof'];
export type QuotaStopResumeMode = 'continue' | 'resume' | 'manual';

const LIVE_STATES: readonly string[] = ['open', 'recovering'];
const WATCHDOG_LIVE: readonly string[] = ['watching', 'recovering', 'capacity_wait'];
const RUN_PENDING: readonly string[] = ['waiting', 'queued', 'leased', 'accepted', 'recovering', 'capacity_wait'];
const RUN_TERMINAL: readonly string[] = ['completed', 'blocked', 'dead', 'canceled'];
/** An open stop nobody resumed is no longer listed as needing the operator after this. */
export const QUOTA_STOP_OPEN_MS = 7 * 86_400_000;
/** A closed stop (resumed, dismissed, superseded, expired) is deleted this long after it closed. */
export const QUOTA_STOP_RETENTION_MS = 30 * 86_400_000;
export const QUOTA_STOP_OPERATOR = 'An operator asked to resume this session. ';
const RESUME_PROMPT =
  QUOTA_STOP_OPERATOR +
  'The previous turn was interrupted by a provider quota limit. Continue only its unfinished authorized task, preserving the existing native subagents. Check quota_get before heavy work. If the task is finished or canceled, report that; do not invent new work.';
const PERSONA: Record<Engine, string> = { codex: 'cdx', claude: 'clx', grok: 'cgx', kimi: 'ckx' };

const openKey = (addressId: string, nativeSessionId: string) => `${addressId}:${nativeSessionId}`.slice(0, 300);
const publish = (id: string) => wsPublisher.publish('quota.stops.changed', { quota_stop_id: id });

type Tables = Pick<OwnerStateSnapshot, 'table'>;

/** Since when a later turn supersedes a quota-switch continuation: the stop it resumes, else its arming. */
export function quotaContinueSince(state: Tables, watchdog: { quotaStopId?: string | null; createdAt: string }): string {
  return (watchdog.quotaStopId ? state.table('agentQuotaStops').get(watchdog.quotaStopId)?.stoppedAt : undefined) ?? watchdog.createdAt;
}

/**
 * The quota recovery a resume schedule's run carries (schedules/owner.ts):
 * the gate waits for room or the reset and the operator's intent passes the
 * auto-resume switches. Null for a schedule no stop resumes.
 */
export function quotaStopRecovery(state: Tables, scheduleId: string): QuotaRecovery | null {
  const stop = state.table('agentQuotaStops').all().find((row) => row.scheduleId === scheduleId && row.resumeMode === 'resume');
  if (!stop?.accountId) return null;
  return {
    account_id: stop.accountId,
    window: stop.quotaWindow === 'short' ? 'short' : 'long',
    native_session_id: stop.nativeSessionId,
    reset_at: stop.resetAt,
    attempts: 0,
    attempt_at: null,
    stop_id: stop.id,
  };
}

/**
 * Records the stop of a native session at a usage limit (called from the
 * watchdog activity report, after the automatic recovery had its turn). A
 * recovery that already runs for the session is linked, never doubled; a
 * repeated report refreshes the open stop.
 */
export async function recordQuotaStop(
  db: Database,
  input: {
    sessionId: string;
    proof: QuotaStopProof;
    accountId: number | null;
    window: 'short' | 'long' | null;
    resetAt: string | null;
  },
): Promise<string | null> {
  const owner = ownerRuntimeFor(db);
  if (!owner) return null;
  let id: string | null = null;
  await mutateOwnerState(owner, {
    kind: 'quota.stop.record',
    payload: { sessionId: input.sessionId },
    prepare(context) {
      const draft = context.draft,
        now = new Date().toISOString();
      const session = draft.table('agentSessions').get(input.sessionId);
      if (!session?.agentBusAddressId || !session.upstreamSessionId || session.invocationKind === 'peer_delivery') return null;
      const address = draft.table('agentBusAddresses').get(session.agentBusAddressId);
      if (!address) return null;
      const key = openKey(address.id, session.upstreamSessionId);
      const watchdog = draft
        .table('agentWatchdogs')
        .by('targetAddressId', address.id)
        .find((row) => row.nativeSessionId === session.upstreamSessionId && WATCHDOG_LIVE.includes(row.status));
      const run = watchdog
        ? undefined
        : draft.table('agentScheduleRuns').by('targetAddressId', address.id).find((row) => row.persistent && RUN_PENDING.includes(row.status));
      const link = { watchdogId: watchdog?.id ?? null, scheduleId: watchdog?.scheduleId ?? run?.scheduleId ?? null };
      const existing = draft.table('agentQuotaStops').by('addressId', address.id).find((row) => row.openKey === key);
      const fields = {
        sessionId: session.id,
        accountId: input.accountId,
        quotaWindow: input.window,
        resetAt: input.resetAt,
        proof: input.proof,
        username: address.username,
        cwd: address.cwd,
      };
      if (existing) {
        id = existing.id;
        // A recovery owns it now; its outcome decides (`reconcileQuotaStops`).
        if (existing.state !== 'open') return null;
        stageUpdate(context, 'agentQuotaStops', existing.id, {
          ...fields,
          stoppedAt: now,
          ...(link.watchdogId || link.scheduleId ? { state: 'recovering', ...link } : {}),
          lastError: null,
          version: existing.version + 1,
          updatedAt: now,
        });
        return null;
      }
      id = randomUUID();
      const row: QuotaStop = {
        id,
        openKey: key,
        state: link.watchdogId || link.scheduleId ? 'recovering' : 'open',
        version: 1,
        addressId: address.id,
        nativeSessionId: session.upstreamSessionId,
        hostId: session.hostId,
        engine: session.engine,
        ...fields,
        stoppedAt: now,
        ...link,
        resumeMode: null,
        resumeRequestId: null,
        resolvedAt: null,
        resolvedBy: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      draft.upsert('agentQuotaStops', row);
      context.write(async (tx) => {
        await tx.insert(agentQuotaStops).values(row);
      });
      return null;
    },
  });
  if (id) publish(id);
  return id;
}

function close(context: OwnerMutationContext, stop: QuotaStop, state: QuotaStopState, now: string, patch: Partial<QuotaStop> = {}) {
  stageUpdate(context, 'agentQuotaStops', stop.id, {
    state,
    openKey: LIVE_STATES.includes(state) ? openKey(stop.addressId, stop.nativeSessionId) : null,
    ...(LIVE_STATES.includes(state) ? {} : { resolvedAt: now }),
    ...patch,
    version: stop.version + 1,
    updatedAt: now,
  });
}

/** What the record shows now: null when nothing changed. */
function settle(state: Tables, stop: QuotaStop, now: number): { state: QuotaStopState; lastError?: string | null } | null {
  if (stop.state === 'recovering') {
    if (stop.watchdogId) {
      const watchdog = state.table('agentWatchdogs').get(stop.watchdogId);
      if (watchdog && WATCHDOG_LIVE.includes(watchdog.status)) return null;
      if (watchdog?.status === 'completed') return { state: 'resumed' };
      if (watchdog?.lastError === 'quota_continue_superseded') return { state: 'superseded' };
      if (watchdog?.status === 'expired') return { state: 'expired' };
      return { state: 'open', lastError: watchdog?.lastError ?? watchdog?.status ?? 'recovery_ended' };
    }
    if (stop.scheduleId) {
      const runs = [...state.table('agentScheduleRuns').by('scheduleId', stop.scheduleId)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const schedule = state.table('agentSchedules').get(stop.scheduleId);
      const run = runs[0];
      if (run && !RUN_TERMINAL.includes(run.status)) return null;
      if (!run && schedule?.enabled && !schedule.deletedAt) return null;
      if (run?.status === 'completed') return { state: 'resumed' };
      return { state: 'open', lastError: run?.lastError ?? schedule?.pauseReason ?? 'recovery_ended' };
    }
    return { state: 'open', lastError: 'recovery_ended' };
  }
  if (stop.state !== 'open') return null;
  const address = state.table('agentBusAddresses').get(stop.addressId);
  if (!address || address.archivedAt || now - Date.parse(stop.stoppedAt) > QUOTA_STOP_OPEN_MS) return { state: 'expired' };
  // Another native session runs at the address: this one is over.
  if (address.lastUpstreamSessionId !== stop.nativeSessionId) return { state: 'superseded' };
  const session = address.currentSessionId ? state.table('agentSessions').get(address.currentSessionId) : undefined;
  if (session && !session.endedAt && session.upstreamSessionId === stop.nativeSessionId) {
    // Somebody resumed it by hand (`clx resume <id>`): a later launch with the same native session.
    if (session.id !== stop.sessionId && session.startedAt > stop.stoppedAt) return { state: 'resumed' };
    // A turn began after the stop: the session went on.
    if (quotaContinueFence(session, stop.stoppedAt, now) === 'superseded') return { state: 'superseded' };
  }
  return null;
}

/** Brings live stops up to date with their recovery and session (watchdog tick). */
export async function reconcileQuotaStops(db: Database, now = Date.now()): Promise<number> {
  const owner = ownerRuntimeFor(db);
  if (!owner) return 0;
  const changed: string[] = [];
  for (const stop of owner.state.snapshot().table('agentQuotaStops').all()) {
    if (!LIVE_STATES.includes(stop.state) || !settle(owner.state.snapshot(), stop, now)) continue;
    await mutateOwnerState(owner, {
      kind: 'quota.stop.reconcile',
      payload: { id: stop.id },
      prepare(context) {
        const current = context.draft.table('agentQuotaStops').get(stop.id);
        const next = current && LIVE_STATES.includes(current.state) ? settle(context.draft, current, now) : null;
        if (!current || !next) return null;
        close(context, current, next.state, new Date(now).toISOString(), next.state === 'open' ? { lastError: next.lastError ?? null, watchdogId: null, scheduleId: null, resumeMode: null } : {});
        changed.push(stop.id);
        return null;
      },
    });
  }
  for (const id of changed) publish(id);
  await pruneQuotaStops(db, now);
  return changed.length;
}

/**
 * Retention: deletes closed stops 30 days after they closed. Runs with the reconcile pass of the
 * watchdog tick; the scan is over the in-memory snapshot and writes only when something is due.
 */
export async function pruneQuotaStops(db: Database, now = Date.now()): Promise<number> {
  const owner = ownerRuntimeFor(db);
  if (!owner) return 0;
  const due = (stop: QuotaStop) =>
    !LIVE_STATES.includes(stop.state) && now - Date.parse(stop.resolvedAt ?? stop.updatedAt) > QUOTA_STOP_RETENTION_MS;
  if (!owner.state.snapshot().table('agentQuotaStops').all().some(due)) return 0;
  let removed = 0;
  await mutateOwnerState(owner, {
    kind: 'retention.quota-stops',
    payload: { now },
    prepare(context) {
      for (const stop of context.draft.table('agentQuotaStops').all())
        if (due(stop) && stageDelete(context, 'agentQuotaStops', stop.id)) removed++;
      return null;
    },
  });
  if (removed) wsPublisher.publish('quota.stops.changed', { removed });
  return removed;
}

/** How a stop can be resumed now, and why not when it cannot. */
export function quotaStopResume(
  state: OwnerStateSnapshot,
  stop: QuotaStop,
  /** Whether the session's receiver is attached to this owner (ownerPresence). */
  attached: (session: { id: string; bindingGeneration: number }, generation: string) => boolean,
): { mode: QuotaStopResumeMode; reason: string | null } {
  const address = state.table('agentBusAddresses').get(stop.addressId);
  if (!address || address.archivedAt || !address.enabled) return { mode: 'manual', reason: 'target_unavailable' };
  if (address.lastUpstreamSessionId !== stop.nativeSessionId || address.continuity !== 'native')
    return { mode: 'manual', reason: 'native_session_changed' };
  const session = address.currentSessionId ? state.table('agentSessions').get(address.currentSessionId) : undefined;
  const live = !!session && !session.endedAt && session.upstreamSessionId === stop.nativeSessionId;
  if (live) {
    // Claude, Codex and Grok report the refusal from a live receiver (cdx: the
    // structured usageLimitExceeded; cgx: the credit-exhaustion StopFailure),
    // so their continuation can follow it. Kimi rings only at prompt and Stop
    // boundaries and stays manual.
    if (address.engine !== 'claude' && address.engine !== 'codex' && address.engine !== 'grok') return { mode: 'manual', reason: 'live_session_engine' };
    const receiver = receiverState(session!.receiver);
    if (!receiver || receiver.failure || !receiver.probes.peer || !attached(session!, receiver.generation))
      return { mode: 'manual', reason: 'receiver_unavailable' };
    return { mode: 'continue', reason: null };
  }
  const daemon = state.table('hostDaemons').get(address.hostId);
  if (!daemon || !daemonResidentFor(daemon.settings, address.username)) return { mode: 'manual', reason: 'host_not_persistent' };
  return { mode: 'resume', reason: null };
}

export function quotaStopCommand(stop: Pick<QuotaStop, 'engine' | 'nativeSessionId'>): string {
  return `${isEngine(stop.engine) ? PERSONA[stop.engine] : 'cxx'} resume ${stop.nativeSessionId}`;
}

export interface QuotaStopView {
  id: string;
  state: QuotaStopState;
  version: number;
  engine: string;
  host: { id: number; fqdn: string | null };
  agent: { address: string; launch_name: string | null };
  session_id: string;
  native_session_id: string;
  username: string | null;
  cwd: string | null;
  account: { id: number; label: string | null } | null;
  window: string | null;
  reset_at: string | null;
  proof: string;
  stopped_at: string;
  watchdog_id: string | null;
  schedule_id: string | null;
  resume_mode: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  last_error: string | null;
  /** How the operator can resume it now (live stops only). */
  resume: { mode: QuotaStopResumeMode; reason: string | null; command: string } | null;
}

type Attached = Parameters<typeof quotaStopResume>[2];
const attachedTo = (owner: ReturnType<typeof requireOwnerRuntime>): Attached => {
  const presence = ownerPresence(owner);
  return (session, generation) => presence.hasReceiver(session.id, session.bindingGeneration, generation);
};

function view(state: OwnerStateSnapshot | null, stop: QuotaStop, attached: Attached = () => false): QuotaStopView {
  const address = state?.table('agentBusAddresses').get(stop.addressId);
  const host = state?.table('hosts').get(stop.hostId);
  const account = stop.accountId ? state?.table('providerAccounts').get(stop.accountId) : undefined;
  return {
    id: stop.id,
    state: stop.state,
    version: stop.version,
    engine: stop.engine,
    host: { id: stop.hostId, fqdn: host?.fqdn ?? null },
    agent: { address: `agent:${stop.addressId}`, launch_name: address?.launchName ?? null },
    session_id: stop.sessionId,
    native_session_id: stop.nativeSessionId,
    username: stop.username,
    cwd: stop.cwd,
    account: stop.accountId ? { id: stop.accountId, label: account?.label ?? null } : null,
    window: stop.quotaWindow,
    reset_at: stop.resetAt,
    proof: stop.proof,
    stopped_at: stop.stoppedAt,
    watchdog_id: stop.watchdogId,
    schedule_id: stop.scheduleId,
    resume_mode: stop.resumeMode,
    resolved_at: stop.resolvedAt,
    resolved_by: stop.resolvedBy,
    last_error: stop.lastError,
    resume:
      stop.state === 'open' && state
        ? { ...quotaStopResume(state, stop, attached), command: quotaStopCommand(stop) }
        : stop.state === 'open'
          ? { mode: 'manual', reason: null, command: quotaStopCommand(stop) }
          : null,
  };
}

/**
 * Whether the operator can act on a stop from the admin UI: an open stop the server can resume
 * (a live session with its receiver, or an ended one a resident daemon brings back), or a resume
 * already running. An open stop whose agent is gone, whose session changed or that only a command
 * on the host can resume is not: it stays on record (`all`) but asks nobody for anything.
 */
export const quotaStopActionable = (stop: Pick<QuotaStopView, 'state' | 'resume'>): boolean =>
  stop.state === 'recovering' || (stop.state === 'open' && (stop.resume?.mode === 'continue' || stop.resume?.mode === 'resume'));

/**
 * `GET /admin/quota-stops`: the actionable stops (`quotaStopActionable`); `all` lists every one on
 * record, closed and unactionable included. `actionable_count` counts open stops a resume from
 * here can continue (Needs you); `open_count` keeps counting every open stop.
 */
export async function listQuotaStops(db: Database, input: { all?: boolean } = {}, now = Date.now()) {
  const owner = ownerRuntimeFor(db);
  owner?.assertOwner();
  const state = owner?.state.snapshot() ?? null;
  const rows = state ? [...state.table('agentQuotaStops').all()] : ((await db.select().from(agentQuotaStops).orderBy(desc(agentQuotaStops.stoppedAt)).limit(500)) as QuotaStop[]);
  const attached = owner ? attachedTo(owner) : undefined;
  const views = rows.filter((row) => input.all || LIVE_STATES.includes(row.state)).map((row) => view(state, row, attached));
  const listed = views
    .filter((stop) => input.all || quotaStopActionable(stop))
    .sort((a, b) => b.stopped_at.localeCompare(a.stopped_at))
    .slice(0, 200);
  return {
    stops: listed,
    open_count: rows.filter((row) => row.state === 'open').length,
    actionable_count: views.filter((stop) => stop.state === 'open' && quotaStopActionable(stop)).length,
    recovering_count: rows.filter((row) => row.state === 'recovering').length,
    server_time: new Date(now).toISOString(),
  };
}

export const quotaStopResumeInput = z
  .object({ expected_version: z.number().int().positive(), client_request_id: z.guid() })
  .strict();
export const quotaStopDismissInput = z.object({ expected_version: z.number().int().positive().optional() }).strict();

function load(state: Tables, id: string): QuotaStop {
  const stop = state.table('agentQuotaStops').get(z.guid().parse(id));
  if (!stop) throw new NotFoundError('Quota stop not found', 'quota_stop_not_found');
  return stop;
}

/**
 * The provider scope of a stop: the scope of the lease the stopped session
 * registered with (migration 0161; a Grok or Kimi launch is a scope of its own, so a
 * host often has several on one account), else the scope of the stop's host,
 * engine and account when exactly one has it.
 */
function soleScope(state: OwnerStateSnapshot, stop: QuotaStop, now: number): string | null {
  const live = (row: { hostId: number; engine: string; accountId: number; ownershipMode: string | null; expiresAt: string }) =>
    row.hostId === stop.hostId && row.engine === stop.engine && row.accountId === stop.accountId && (row.ownershipMode === 'connection' || Date.parse(row.expiresAt) > now);
  const leaseId = state.table('agentSessions').get(stop.sessionId)?.providerSessionId;
  const lease = leaseId ? state.table('providerAccountSessions').get(leaseId) : undefined;
  if (lease && live(lease)) return lease.scopeId;
  const scopes = new Set(state.table('providerAccountSessions').all().filter(live).map((row) => row.scopeId));
  return scopes.size === 1 ? [...scopes][0]! : null;
}

export interface QuotaStopResumeDeps {
  /** Arms the quota-switch watchdog (WatchdogsService.enable); returns its id. */
  armContinuation(input: { target: string; task_key: string; continuation: string; actor: string }): Promise<string>;
  /** Requests the scope's switch (AccountSwitchService.requestSwitch, reason `admin`); whether a switch is now pending. */
  requestSwitch(input: { hostId: number; engine: Engine; scopeId: string; actor: string | null }): Promise<boolean>;
}

/**
 * `POST /admin/quota-stops/:id/resume`. Idempotent per `client_request_id`;
 * `expected_version` guards against acting on a stop that changed.
 */
export async function resumeQuotaStop(db: Database, keyring: Keyring, deps: QuotaStopResumeDeps, id: string, raw: unknown, actor: string) {
  const input = quotaStopResumeInput.parse(raw);
  const owner = requireOwnerRuntime(db);
  owner.assertOwner();
  const now = Date.now();
  let stop = load(owner.state.snapshot(), id);
  const attached = attachedTo(owner);
  if (stop.resumeRequestId === input.client_request_id) return { stop: view(owner.state.snapshot(), stop, attached), switch_requested: false };
  if (stop.version !== input.expected_version) throw new ConflictError('The stop changed; retrieve it again', 'quota_stop_version_conflict', { version: stop.version });
  if (stop.state !== 'open') throw new ConflictError('Only an open stop can be resumed', 'quota_stop_not_open', { state: stop.state });
  const how = quotaStopResume(owner.state.snapshot(), stop, attached);
  if (how.mode === 'manual')
    throw new ConflictError('This session cannot be resumed from here; run the command on its host', 'quota_stop_manual_resume', {
      reason: how.reason,
      command: quotaStopCommand(stop),
    });
  let switchRequested = false;
  let watchdogId: string | null = null;
  if (how.mode === 'continue') {
    // Under the manual policy nothing moves the scope by itself: the resume asks for it.
    if (stop.accountId && isEngine(stop.engine) && (await readLiveSwitch(db, stop.engine)) && (await readAccountPolicy(db, stop.engine)).mode === 'manual') {
      const scope = soleScope(owner.state.snapshot(), stop, now);
      if (scope)
        try {
          switchRequested = await deps.requestSwitch({ hostId: stop.hostId, engine: stop.engine, scopeId: scope, actor });
        } catch (error) {
          // No account with room: the continuation waits for the reset.
          if (!(error instanceof ConflictError || error instanceof NotFoundError)) throw error;
        }
    }
    watchdogId = await deps.armContinuation({
      target: `agent:${stop.addressId}`,
      task_key: `${QUOTA_SWITCH_TASK}${stop.nativeSessionId}:op:${input.client_request_id}`.slice(0, 255),
      continuation: QUOTA_STOP_OPERATOR + QUOTA_SWITCH_CONTINUATION,
      actor: `quota:stop:${stop.id}`,
    });
  }
  await mutateOwnerState(owner, {
    kind: 'quota.stop.resume',
    payload: { id: stop.id, mode: how.mode, actor },
    prepare(context) {
      const timestamp = new Date().toISOString();
      const current = context.draft.table('agentQuotaStops').get(stop.id);
      if (!current || current.version !== input.expected_version || current.state !== 'open') {
        // The stop moved while the continuation was armed: that continuation goes again.
        const armed = watchdogId ? context.draft.table('agentWatchdogs').get(watchdogId) : undefined;
        if (armed && WATCHDOG_LIVE.includes(armed.status)) stageStopWatchdog(context, armed, 'disabled', 'quota_stop_changed', timestamp);
        throw new ConflictError('The stop changed; retrieve it again', 'quota_stop_version_conflict');
      }
      if (how.mode === 'continue') {
        const armed = context.draft.table('agentWatchdogs').get(watchdogId!);
        if (!armed) throw new ConflictError('The continuation could not be armed', 'quota_stop_resume_failed');
        // The same wait the automatic continuation enters after a failed turn:
        // the first check comes soon, the gate decides from there.
        const at = new Date(Date.parse(timestamp) + QUOTA_SWITCH_FIRST_CHECK_MS).toISOString();
        const session = context.draft.table('agentSessions').get(current.sessionId);
        stageUpdate(context, 'agentWatchdogs', armed.id, {
          quotaStopId: current.id,
          quotaAccountId: current.accountId ?? session?.providerAccountId ?? null,
          quotaWindow: current.quotaWindow,
          quotaResetAt: current.resetAt,
          status: 'capacity_wait',
          lastError: 'quota_switch',
          updatedAt: timestamp,
        });
        stageUpdate(context, 'agentSchedules', armed.scheduleId, { atTime: at, nextDueAt: at, updatedAt: timestamp });
        close(context, current, 'recovering', timestamp, {
          watchdogId: armed.id,
          scheduleId: armed.scheduleId,
          resumeMode: 'continue',
          resumeRequestId: input.client_request_id,
          lastError: null,
        });
      } else {
        const address = context.draft.table('agentBusAddresses').get(current.addressId);
        const daemon = address ? context.draft.table('hostDaemons').get(address.hostId) : undefined;
        if (!address || address.lastUpstreamSessionId !== current.nativeSessionId || address.continuity !== 'native' || !daemon || !daemonResidentFor(daemon.settings, address.username))
          throw new ConflictError('The session can no longer be resumed from here', 'quota_stop_manual_resume', { command: quotaStopCommand(current) });
        if (context.draft.table('agentRebootHandoffs').by('addressId', address.id).some((row) => ['prepared', 'armed'].includes(row.status)))
          throw new ConflictError('Reboot recovery is active', 'reboot_recovery_active');
        const scheduleId = randomUUID();
        const schedule = {
          id: scheduleId,
          name: `Quota stop ${current.nativeSessionId}`.slice(0, 120),
          targetAddressId: address.id,
          promptEnc: encrypt(RESUME_PROMPT, keyring),
          kind: 'once',
          timezone: 'Europe/Berlin',
          persistent: 1,
          enabled: 1,
          progressTimeoutSeconds: 600,
          maxRecoveryAttempts: 3,
          nextDueAt: timestamp,
          atTime: timestamp,
          cronExpression: null,
          intervalMinutes: null,
          pauseReason: null,
          deletedAt: null,
          version: 1,
          createdBy: actor,
          updatedBy: actor,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        context.draft.upsert('agentSchedules', schedule);
        context.write(async (tx) => {
          await tx.insert(agentSchedules).values(schedule);
        });
        close(context, current, 'recovering', timestamp, {
          scheduleId,
          watchdogId: null,
          resumeMode: 'resume',
          resumeRequestId: input.client_request_id,
          lastError: null,
        });
      }
      adminAudit(context, 'quota_stop.resumed', { quota_stop_id: current.id, mode: how.mode, actor, switch_requested: switchRequested }, timestamp, current.hostId);
      return null;
    },
  });
  publish(stop.id);
  if (watchdogId) wsPublisher.publish('watchdogs.changed', { watchdog_id: watchdogId });
  else wsPublisher.publish('schedules.changed', {});
  stop = load(owner.state.snapshot(), stop.id);
  return { stop: view(owner.state.snapshot(), stop, attached), switch_requested: switchRequested };
}

/** `POST /admin/quota-stops/:id/dismiss` ("Mark handled"): ends the stop and any recovery the operator started for it. */
export async function dismissQuotaStop(db: Database, id: string, raw: unknown, actor: string) {
  const input = quotaStopDismissInput.parse(raw ?? {});
  const owner = requireOwnerRuntime(db);
  owner.assertOwner();
  const before = load(owner.state.snapshot(), id);
  const attached = attachedTo(owner);
  if (before.state === 'dismissed') return { stop: view(owner.state.snapshot(), before, attached) };
  await mutateOwnerState(owner, {
    kind: 'quota.stop.dismiss',
    payload: { id: before.id, actor },
    prepare(context) {
      const timestamp = new Date().toISOString();
      const current = load(context.draft, before.id);
      if (input.expected_version !== undefined && current.version !== input.expected_version)
        throw new ConflictError('The stop changed; retrieve it again', 'quota_stop_version_conflict', { version: current.version });
      if (!LIVE_STATES.includes(current.state)) throw new ConflictError('The stop is already closed', 'quota_stop_closed', { state: current.state });
      // Only a recovery the operator started here is the stop's own to end.
      if (current.state === 'recovering' && current.resumeMode) {
        const watchdog = current.watchdogId ? context.draft.table('agentWatchdogs').get(current.watchdogId) : undefined;
        if (watchdog && WATCHDOG_LIVE.includes(watchdog.status)) stageStopWatchdog(context, watchdog, 'disabled', 'quota_stop_dismissed', timestamp);
        const schedule = !watchdog && current.scheduleId ? context.draft.table('agentSchedules').get(current.scheduleId) : undefined;
        if (schedule?.enabled) {
          const run = context.draft.table('agentScheduleRuns').by('scheduleId', schedule.id).find((row) => RUN_PENDING.includes(row.status));
          // A resume already handed to the session is never revoked; it just stops repeating.
          if (run && ['waiting', 'recovering', 'capacity_wait'].includes(run.status))
            stageUpdate(context, 'agentScheduleRuns', run.id, { status: 'canceled', lastError: 'quota_stop_dismissed', updatedAt: timestamp });
          stageUpdate(context, 'agentSchedules', schedule.id, { enabled: 0, nextDueAt: null, pauseReason: 'quota_stop_dismissed', version: schedule.version + 1, updatedAt: timestamp });
        }
      }
      close(context, current, 'dismissed', timestamp, { resolvedBy: actor });
      adminAudit(context, 'quota_stop.dismissed', { quota_stop_id: current.id, actor, previous_state: current.state }, timestamp, current.hostId);
      return null;
    },
  });
  publish(before.id);
  return { stop: view(owner.state.snapshot(), load(owner.state.snapshot(), before.id), attached) };
}
