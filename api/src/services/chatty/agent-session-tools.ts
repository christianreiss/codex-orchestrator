import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { agentNativeControls, agentSessions, hostDaemonPortalBindings, hosts } from '../../db/schema.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ConflictError, NotFoundError, ServiceUnavailableError } from '../../http/errors.js';
import { createAgentPortalService } from '../agent-portal.js';
import { visibleHost } from '../internal-hosts.js';
import { NativeStopService } from '../native-stop.js';
import { listQuotaStops } from '../quota-stops.js';
import { createStartersReader } from '../../routes/admin/chatty/starters.js';
import { withSleepingLiveness } from '../companion/remote.js';
import { actorAccess } from './elements.js';
import { needsOperatorListed } from './needs-you.js';
import { define } from './tool-definition.js';
import type { ChattyTool, ToolContext } from './tools.js';

/**
 * Read tools for "why is my agent stuck" (operator decision 2026-11-29): session
 * metadata only. Every output is built from an explicit field allowlist, so a
 * pending question, notice summary, prompt or transcript text can never reach
 * the model. Stopping a session is the one write: a danger change that the
 * decision route only approves with the typed session name.
 */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const MAX_SESSIONS = 50;
const NEED_KINDS = ['question', 'blocker', 'notice', 'attention'] as const;
type NeedKind = (typeof NEED_KINDS)[number];
const at = (since: string | null, word: string) => (since ? ` (${word} ${since})` : '');
/** What the agent needs, by kind; an agent that is not listed (offline, ended, read-only) cannot be answered now. */
const NEED_HINTS: Record<NeedKind, (since: string | null, listed: boolean) => string> = {
  question: (since, listed) => `It ${listed ? 'is waiting for an answer to' : 'left'} its question${at(since, 'asked')}${listed ? '' : ' but is not reachable now'}.`,
  blocker: (since, listed) => `It is blocked and needs you${at(since, 'since')}${listed ? '' : '; it is not reachable now'}.`,
  notice: (since, listed) => `It left a notice for you${at(since, 'since')}${listed ? '' : '; it is not reachable now'}.`,
  attention: (since, listed) => `It asked for your attention${at(since, 'since')}${listed ? '' : '; it is not reachable now'}.`,
};

/** One session as the model sees it: state, timing and work context, never a body. */
export function sessionSummary(row: Record<string, unknown>, stops: readonly QuotaStopSummary[] = []) {
  const summary = sessionFields(row, stops);
  return { ...summary, hints: sessionHints(summary) };
}
function sessionFields(row: Record<string, unknown>, stops: readonly QuotaStopSummary[]) {
  const activity = isRecord(row.activity) ? row.activity : {};
  // The server's S5 decision, as Overview and the starters count it; only its kind and time, never its summary or choices.
  const needs = isRecord(row.needs_operator) ? row.needs_operator : null;
  const needKind = needs ? (NEED_KINDS.find((k) => k === needs.kind) ?? 'attention') : null;
  const attention = isRecord(row.attention) ? row.attention : null;
  const close = isRecord(row.close) ? row.close : null;
  const reboot = isRecord(row.reboot) ? row.reboot : null;
  const notices = Array.isArray(row.notices) ? row.notices : [];
  const sessionStops = stops.filter((s) => s.session_id === row.id);
  return {
    id: String(row.id),
    name: str(row.launch_name) ?? `session ${String(row.id).slice(0, 8)}`,
    launch_name: str(row.launch_name),
    task_title: str(row.task_title),
    engine: str(row.engine),
    host: str(row.host),
    host_id: typeof row.host_id === 'number' ? row.host_id : null,
    username: str(row.username),
    cwd: str(row.cwd),
    presence: str(row.presence),
    liveness: str(row.liveness),
    activity: {
      state: str(activity.state),
      wait_reason: str(activity.wait_reason),
      source: str(activity.source),
      changed_at: str(activity.changed_at),
    },
    waiting_for_answer: needs !== null && needsOperatorListed(row),
    needs: needs && needKind ? { kind: needKind, since: str(needs.since) } : null,
    attention: attention ? { severity: str(attention.severity) ?? 'attention', since: str(attention.since) } : null,
    open_notices: notices.length,
    relay_ready: row.relay_ready === true,
    active_turn_started_at: str(row.active_turn_started_at),
    started_at: str(row.started_at),
    heartbeat_at: str(row.heartbeat_at),
    last_event_at: str(row.last_event_at),
    ended_at: str(row.ended_at),
    close_requested: close ? str(close.state) ?? 'requested' : null,
    reboot: reboot ? str(reboot.state) : null,
    quota_stops: sessionStops.map(({ session_id: _s, ...stop }) => stop),
  };
}
type SessionSummary = ReturnType<typeof sessionFields>;

/** Plain-language reasons a session is not progressing, from the fields above only. */
export function sessionHints(s: SessionSummary): string[] {
  const hints: string[] = [];
  if (s.ended_at) hints.push(`The session ended at ${s.ended_at}.`);
  if (s.needs) hints.push(NEED_HINTS[s.needs.kind](s.needs.since, s.waiting_for_answer));
  const stop = s.quota_stops.find((q) => q.state === 'open' || q.state === 'recovering');
  if (stop)
    hints.push(
      `It stopped at a provider usage limit${stop.window ? ` (${stop.window} window)` : ''}${stop.reset_at ? `; the limit resets at ${stop.reset_at}` : ''}${stop.state === 'recovering' ? '; recovery is armed' : ''}.`,
    );
  if (!s.ended_at && s.presence === 'offline') hints.push(`No heartbeat is fresh; last contact ${s.heartbeat_at ?? 'unknown'}.`);
  if (s.presence === 'working') hints.push(`It is working on a turn${s.active_turn_started_at ? ` since ${s.active_turn_started_at}` : ''}.`);
  if (s.activity.state === 'waiting' && s.activity.wait_reason && !s.needs)
    hints.push(`It reports waiting (${s.activity.wait_reason}).`);
  if (s.attention && !s.needs) hints.push(`It raised a ${s.attention.severity} notice${s.attention.since ? ` at ${s.attention.since}` : ''}.`);
  if (s.close_requested) hints.push(`A close was requested (${s.close_requested}).`);
  if (s.reboot) hints.push(`A planned host reboot is in progress (${s.reboot}).`);
  if (!hints.length && s.presence === 'listening') hints.push('It is idle and listening for messages.');
  return hints;
}

export interface QuotaStopSummary {
  id: string;
  state: string | null;
  engine: string | null;
  host: string | null;
  agent: string | null;
  session_id: string | null;
  account: string | null;
  window: string | null;
  reset_at: string | null;
  stopped_at: string | null;
  resolved_at: string | null;
  resume: string | null;
}
/** A quota stop without its proof, command or error text. */
export function quotaStopSummary(row: Record<string, unknown>): QuotaStopSummary {
  const host = isRecord(row.host) ? row.host : {};
  const agent = isRecord(row.agent) ? row.agent : {};
  const account = isRecord(row.account) ? row.account : null;
  const resume = isRecord(row.resume) ? row.resume : null;
  return {
    id: String(row.id),
    state: str(row.state),
    engine: str(row.engine),
    host: str(host.fqdn),
    agent: str(agent.launch_name),
    session_id: str(row.session_id),
    account: account ? (str(account.label) ?? `account ${String(account.id)}`) : null,
    window: str(row.window),
    reset_at: str(row.reset_at),
    stopped_at: str(row.stopped_at),
    resolved_at: str(row.resolved_at),
    resume: resume ? str(resume.mode) : null,
  };
}

async function sessions(c: ToolContext) {
  const portal = createAgentPortalService(c.db, c.env, c.keyring);
  if (!(await portal.isEnabled())) return { enabled: false as const, rows: [] as Record<string, unknown>[] };
  // Sleeping daemon conversations are listed, as in the Agents list and the starters.
  return { enabled: true as const, rows: await withSleepingLiveness(c, (await portal.listAgentsSnapshot()).sessions) };
}
async function stopsFor(c: ToolContext) {
  // A role without agent_messaging.read sees sessions but no quota-stop detail.
  if (!(await actorAccess(c))('agent_messaging.read')) return [];
  return (await listQuotaStops(c.db, { all: false })).stops.map((s) => quotaStopSummary(s as unknown as Record<string, unknown>));
}
const matches = (row: Record<string, unknown>, ref: string) => {
  const wanted = ref.trim().toLowerCase();
  return String(row.id).toLowerCase() === wanted || str(row.launch_name)?.toLowerCase() === wanted;
};

/** What a stop is bound to. Stable on purpose: heartbeats and control freshness are left out. */
export interface StopIdentity {
  id: string;
  display_name: string;
  host: string;
  engine: string;
  ended: boolean;
  instance_id: string | null;
  binding_generation: number | null;
  stop_requested: boolean;
  daemon_managed: boolean;
}
export function ownerStopIdentity(s: OwnerStateSnapshot, id: string): StopIdentity | null {
  const session = s.table('agentSessions').get(id);
  const host = session ? s.hosts.get(session.hostId) : undefined;
  if (!session || !host || host.internalRole !== null) return null;
  const control = s.table('agentNativeControls').get(id);
  return {
    id,
    display_name: session.launchName ?? `session ${id.slice(0, 8)}`,
    host: host.fqdn,
    engine: session.engine,
    ended: !!session.endedAt,
    instance_id: control?.instanceId ?? null,
    binding_generation: control?.bindingGeneration ?? null,
    stop_requested: !!control?.requestId,
    daemon_managed: s.table('hostDaemonPortalBindings').by('portalSessionId', id).length > 0,
  };
}
async function stopIdentity(c: ToolContext, id: string): Promise<StopIdentity | null> {
  const owner = ownerRuntimeFor(c.db);
  if (owner) return ownerStopIdentity(owner.state.snapshot(), id);
  const [row] = await c.db
    .select({ session: agentSessions, fqdn: hosts.fqdn, control: agentNativeControls })
    .from(agentSessions)
    .innerJoin(hosts, eq(hosts.id, agentSessions.hostId))
    .leftJoin(agentNativeControls, eq(agentNativeControls.sessionId, agentSessions.id))
    .where(and(eq(agentSessions.id, id), visibleHost));
  if (!row) return null;
  const daemon = await c.db
    .select({ id: hostDaemonPortalBindings.portalSessionId })
    .from(hostDaemonPortalBindings)
    .where(eq(hostDaemonPortalBindings.portalSessionId, id))
    .limit(1);
  return {
    id,
    display_name: row.session.launchName ?? `session ${id.slice(0, 8)}`,
    host: row.fqdn,
    engine: row.session.engine,
    ended: !!row.session.endedAt,
    instance_id: row.control?.instanceId ?? null,
    binding_generation: row.control?.bindingGeneration ?? null,
    stop_requested: !!row.control?.requestId,
    daemon_managed: daemon.length > 0,
  };
}
/** The stop target, or a refusal in words before any card is shown. */
async function stoppable(c: ToolContext, id: string): Promise<StopIdentity> {
  const target = await stopIdentity(c, id);
  if (!target) throw new NotFoundError('Agent session not found');
  if (target.ended) throw new ConflictError(`${target.display_name} already ended`, 'native_stop_ended');
  if (target.daemon_managed)
    throw new ConflictError(`${target.display_name} runs under a daemon session; stop it from the daemon session instead`, 'native_stop_daemon_managed');
  if (!target.instance_id || target.binding_generation === null)
    throw new ConflictError(`${target.display_name} has no wrapper that accepts a remote stop`, 'native_stop_unavailable');
  if (target.stop_requested) throw new ConflictError(`A stop for ${target.display_name} is already in progress`, 'native_stop_in_progress');
  return target;
}
/** One stable request ID per (operator, session, process binding): a retry replays, never stops a successor. */
export function stopRequestId(userId: number, target: Pick<StopIdentity, 'id' | 'instance_id' | 'binding_generation'>) {
  const h = createHash('sha256').update(`chatty-native-stop:${userId}:${target.id}:${target.instance_id}:${target.binding_generation}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function agentSessionTools(): ChattyTool[] {
  return [
    define(
      'overview_read',
      "Read the Overview's Needs-you list (access approvals, agents waiting, temporary access, runner, account logins, banked resets, quota stops) with the operator's own read permissions.",
      'admin.read',
      {},
      async (c) => {
        const read = createStartersReader(c, undefined);
        const result = await read({ can: await actorAccess(c), userId: c.actor.userId });
        return {
          needs_you: result.needs_you.map(({ id, label, detail, count, tone }) => ({ id, label, detail: detail ?? null, count, tone })),
          failed: result.failed,
          calm: result.calm,
        };
      },
      { title: 'Read the Overview' },
    ),
    define(
      'agent_sessions_list',
      'List agent sessions with presence, activity, waiting state, quota stops and timing (metadata only: no messages, questions or transcripts). Optional query matches host, launch name, engine or working directory.',
      'agent_portal.read',
      { query: z.string().max(200).default(''), include_ended: z.boolean().default(false) },
      async (c, a) => {
        const { enabled, rows } = await sessions(c);
        if (!enabled) return { enabled: false, sessions: [] };
        const stops = await stopsFor(c);
        const q = a.query.trim().toLowerCase();
        const listed = rows
          .filter((r) => a.include_ended || !r.ended_at)
          .filter((r) => !q || [r.host, r.launch_name, r.engine, r.cwd, r.task_title].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)))
          .map((r) => sessionSummary(r, stops));
        return { enabled: true, total: listed.length, sessions: listed.slice(0, MAX_SESSIONS), truncated: listed.length > MAX_SESSIONS };
      },
      { title: 'List agent sessions' },
    ),
    define(
      'agent_session_read',
      'Read one agent session by ID or launch name: presence, activity, whether it waits for an answer, quota stops, notices (severity only), timing, and whether a remote stop is possible. Metadata only, never message bodies.',
      'agent_portal.read',
      { id: z.string().min(1).max(191) },
      async (c, a) => {
        const { enabled, rows } = await sessions(c);
        if (!enabled) throw new ServiceUnavailableError('Agent sessions are disabled', 'agent_portal_disabled');
        const found = rows.filter((r) => matches(r, a.id)).sort((x, y) => Number(!!x.ended_at) - Number(!!y.ended_at))[0];
        if (!found) throw new NotFoundError('Agent session not found');
        const summary = sessionSummary(found, await stopsFor(c));
        const control = await new NativeStopService(c.db).get(summary.id);
        return {
          ...summary,
          remote_stop: control
            ? { available: !!control.available, status: control.status }
            : { available: false, status: 'unsupported' },
        };
      },
      { title: 'Read agent session' },
    ),
    define(
      'quota_stops_list',
      'List agent sessions stopped at a provider usage limit, with account, window, reset time and resume mode. Never resumes or dismisses a stop.',
      'agent_messaging.read',
      { all: z.boolean().default(false) },
      async (c, a) => {
        const result = await listQuotaStops(c.db, { all: a.all });
        return {
          open: result.open_count,
          recovering: result.recovering_count,
          stops: result.stops.slice(0, MAX_SESSIONS).map((s) => quotaStopSummary(s as unknown as Record<string, unknown>)),
        };
      },
      { title: 'List quota stops' },
    ),
    define(
      'agent_session_stop',
      "Stop a live agent session's native process through the console's stop request (the agent's wrapper ends it; watchdogs and scheduled recovery of this run are cancelled). Danger: needs the session name typed to confirm.",
      'agent_portal.manage',
      { id: z.guid() },
      async (c, a) => {
        if (!(await createAgentPortalService(c.db, c.env, c.keyring).isEnabled()))
          throw new ServiceUnavailableError('Agent sessions are disabled', 'agent_portal_disabled');
        const target = await stoppable(c, a.id);
        const result = await new NativeStopService(c.db).request(
          a.id,
          stopRequestId(c.actor.userId, target),
          { instance_id: target.instance_id!, binding_generation: target.binding_generation! },
          c.actor.userId,
        );
        return { session: a.id, name: target.display_name, status: result.status, request_id: result.request_id, replayed: result.replayed };
      },
      {
        title: 'Stop agent session',
        confirm: true,
        snapshot: async (c, a) => stoppable(c, a.id),
        href: () => '/agents',
      },
    ),
  ];
}
