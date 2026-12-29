/**
 * Daemon (remote) conversations in the console: the join of a host-daemon
 * session with its Portal session, and the Sleeping rule.
 *
 * The admin snapshot marks a Portal session bound to a resumable daemon
 * session `sleeping` (`withSleepingLiveness`, so Overview, the rail badge and
 * Chatty count it), but stand-ins, folded runs, plan mode and Continue need the
 * daemon rows. The console derives them from the `/admin/host-daemons` rows it
 * loads anyway, by the same rule as the server (api/src/services/companion/remote.ts,
 * `daemonResumable` and `daemonLiveness`): idle or waiting, an address, a bound
 * Portal session with an upstream session id, and a startable host that offers the engine.
 */
import type { AgentSessionRow } from "../api/agentSessions";
import type { DaemonHost, RemoteSession } from "../api/hostDaemons";
import type { EventRow } from "../portal/types";
import type { DeliveryKind, LivenessCode } from "./types";

const RUNNING = ["queued", "running", "stopping"];
const RESUMABLE = ["idle", "waiting"];
const CLOSED = ["closed", "failed", "unknown"];
const STALE_DAEMON = ["heartbeat_expired", "reconnecting", "installation_pending"];

/** One daemon conversation as the console sees it. */
export interface DaemonLink {
  remote: RemoteSession;
  host: DaemonHost | undefined;
  /** The daemon's own listing class; it wins over the bound Portal session's. */
  liveness: LivenessCode;
  /** Wakes on the next message. */
  sleeping: boolean;
  /** An open plan-mode session (the plan-approval variant of a question). */
  plan: boolean;
  /**
   * A closed or failed session with a native transcript on a host that takes
   * work: a message starts it again there (PLAN §6 decision 8, "Continue").
   */
  continuable: boolean;
  /** The row is a stand-in: no Portal session is bound (yet), so there is no timeline or Portal route. */
  standIn: boolean;
}

/**
 * Whether a host can start or resume work now (`hostStartable` + `view.enabled`
 * in remote.ts). Free slots count queued, running and stopping sessions, like
 * the server, not `health.used_slots` (which leaves queued out).
 */
export function hostStartable(host: DaemonHost | undefined): boolean {
  if (!host || !host.enabled || host.deadline_expired) return false;
  const engines = host.engines ?? [];
  const used = host.sessions.filter((s) => RUNNING.includes(s.status)).length;
  return engines.length > 0 && host.max_parallel - used > 0 &&
    host.health.reasons.every((reason) => reason === "engines_partially_ready");
}

/** The daemon session is resumable: it sleeps and wakes on the next message. */
export function daemonSleeping(remote: RemoteSession, bound: AgentSessionRow | undefined, host: DaemonHost | undefined): boolean {
  // A standing agent is woken from every resting state, also after a close (services/host-daemon/standing.ts).
  const resting = RESUMABLE.includes(remote.status) || (!!remote.standingName && CLOSED.includes(remote.status));
  return resting && !!remote.addressId && !!bound?.upstream_session_id &&
    hostStartable(host) && (host?.engines ?? []).includes(remote.engine);
}

/**
 * The daemon conversation's liveness, mirroring the remote projection: its
 * presence first (writable, running on a reachable daemon, closed), then
 * `daemonLiveness(presence, resumable)`.
 */
export function daemonLiveness(remote: RemoteSession, bound: AgentSessionRow | undefined, host: DaemonHost | undefined): LivenessCode {
  const resumable = daemonSleeping(remote, bound, host);
  if (resumable) return "sleeping";
  const running = remote.status === "running";
  const writable = running && bound?.relay_ready === true && bound.read_only !== true;
  const daemonOnline = !!host && host.health.state !== "disabled" && !host.health.reasons.some((r) => STALE_DAEMON.includes(r));
  const presence = writable
    ? (bound?.presence ?? "working")
    : RUNNING.includes(remote.status) ? (daemonOnline ? "working" : "offline")
      : CLOSED.includes(remote.status) ? "ended" : "offline";
  if (presence === "ended") return "ended";
  return ["working", "listening", "idle"].includes(presence) ? "live" : "offline";
}

const startsOff = (host: DaemonHost) => !host.enabled || !!host.deadline_expired;

/**
 * The hosts an agent can be started on, and the ones left out because remote starts are off there: turned off, or
 * never turned on (such a host has no daemon row). A host that was asked for stays in the list, with its reason.
 */
export function startHosts(daemons: DaemonHost[], fleet: { id: number; fqdn: string }[], chosen: number) {
  const listed = daemons.filter((host) => !startsOff(host) || host.host_id === chosen);
  const all = new Map([...daemons.map((host) => [host.host_id, host.fqdn ?? "Unknown host"] as const), ...fleet.map((host) => [host.id, host.fqdn] as const)]);
  for (const host of listed) all.delete(host.host_id);
  return { listed, off: [...all].map(([id, fqdn]) => ({ id, fqdn })) };
}

/** Why a host takes no work now; empty when it does. */
export function hostBlockReason(host: DaemonHost | undefined): string {
  if (!host) return "Choose a host.";
  if (startsOff(host)) return "Remote starts are off on this host.";
  if (host.access?.allowed === false) return "Host access is closed. Enable access on the host page.";
  if (host.health.reasons.includes("heartbeat_expired")) return "This host is offline for remote starts: its service cxx-daemon is not connected.";
  if (host.health.state === "red" || host.health.state === "disabled") return "The host is unavailable. Check its connection on the host page.";
  return "";
}

/** A closed or failed session with a native transcript on a host that takes work (`continuable`). */
export function daemonContinuable(remote: RemoteSession, host: DaemonHost | undefined): boolean {
  return ["closed", "failed"].includes(remote.status) && !!remote.addressId && !hostBlockReason(host);
}

function link(remote: RemoteSession, bound: AgentSessionRow | undefined, host: DaemonHost | undefined): DaemonLink {
  const liveness = daemonLiveness(remote, bound, host);
  return {
    remote, host, liveness, sleeping: liveness === "sleeping",
    plan: remote.permissionMode === "plan" && !CLOSED.includes(remote.status),
    continuable: daemonContinuable(remote, host),
    standIn: !bound,
  };
}

/** The daemon session and host of a Portal session, bound by `sessionId` as the server binds it. */
export function daemonLink(agent: AgentSessionRow, hosts: readonly DaemonHost[] | null | undefined): DaemonLink | null {
  if (!hosts) return null;
  for (const host of hosts) {
    const remote = host.sessions.find((s) => s.sessionId === agent.id);
    if (remote) return link(remote, agent, host);
  }
  return null;
}

/**
 * A Portal-shaped row for a daemon session no Portal session is bound to:
 * a start the host has not registered yet, or a retained session whose
 * conversation expired. Its `id` is the daemon session id.
 */
export function daemonStandIn(remote: RemoteSession, host: DaemonHost | undefined): AgentSessionRow {
  const at = remote.lastActivityAt ?? remote.createdAt ?? null;
  return {
    id: remote.id, engine: remote.engine, host: host?.fqdn ?? "", host_id: host?.host_id ?? 0, username: host?.username ?? "",
    cwd: remote.cwd, status: remote.status, presence: "offline", relay_ready: false, liveness: undefined, read_only: true,
    launch_name: null, session_name: remote.title, task_title: remote.title, active_turn_started_at: null, active_turn_id: null,
    started_at: remote.createdAt ?? at ?? new Date(0).toISOString(), heartbeat_at: at ?? new Date(0).toISOString(), last_event_at: at,
    ended_at: null, expires_at: null, attention: null, notices: [], close_requested_at: null, close: null, pending_prompt: null,
    invocation_kind: "daemon", upstream_session_id: null, needs_operator: null, last_operator_message: null, preview: null,
    work: { task: remote.title, branch: null, target_branch: null, declared_paths: [], worktree_path: null, address: remote.addressId ? `agent:${remote.addressId}` : null, address_alias: null },
  };
}

/** The list's rows with their daemon links: one row per conversation. */
export interface DaemonJoin {
  rows: AgentSessionRow[];
  /** Daemon link per row id (Portal session id, or daemon session id for a stand-in). */
  links: ReadonlyMap<string, DaemonLink>;
}

const newer = (a: AgentSessionRow, b: AgentSessionRow) => Date.parse(b.last_event_at ?? b.started_at) - Date.parse(a.last_event_at ?? a.started_at);

/**
 * Daemon sessions as ordinary rows (PLAN WA6, the console's counterpart of
 * `CompanionRemote.project`). A daemon conversation is one row: its bound
 * Portal session, or the newest earlier run with the same agent address; the
 * other runs of that conversation are folded into it. A daemon session with
 * no Portal session yet is a stand-in row; one whose bound session is no
 * longer listed is left out, as the server does. Without daemon data (no
 * `agent_messaging.manage`, or still loading) the rows pass unchanged.
 */
export function joinDaemon(agents: readonly AgentSessionRow[], hosts: readonly DaemonHost[] | null | undefined): DaemonJoin {
  const links = new Map<string, DaemonLink>();
  if (!hosts) return { rows: [...agents], links };
  const folded = new Set<string>();
  const standIns: AgentSessionRow[] = [];
  for (const host of hosts) {
    for (const remote of host.sessions) {
      const runs = agents.filter((a) => a.id === remote.sessionId || (!!remote.addressId && a.work?.address === `agent:${remote.addressId}`));
      const bound = runs.find((a) => a.id === remote.sessionId) ?? [...runs].sort(newer)[0];
      if (bound) {
        if (links.has(bound.id)) continue;
        links.set(bound.id, link(remote, bound, host));
        for (const run of runs) if (run.id !== bound.id) folded.add(run.id);
      } else if (!remote.sessionId) {
        const row = daemonStandIn(remote, host);
        links.set(row.id, link(remote, undefined, host));
        standIns.push(row);
      }
    }
  }
  return { rows: [...agents.filter((a) => !folded.has(a.id) || links.has(a.id)), ...standIns], links };
}

/** The row of a daemon session (deep link `?remote=<id>`), by its daemon session id. */
export function rowForRemote(join: DaemonJoin, remoteId: string): AgentSessionRow | undefined {
  return join.rows.find((row) => join.links.get(row.id)?.remote.id === remoteId);
}

/**
 * Why a message cannot resume or restart this daemon conversation now; empty
 * when it can (the old Remote sessions footer: host, running work, transcript).
 */
export function resumeBlockReason(remote: RemoteSession, host: DaemonHost | undefined): string {
  const blocked = hostBlockReason(host);
  if (blocked) return blocked;
  if (["queued", "running", "stopping"].includes(remote.status)) return "Wait until the agent has finished its current work.";
  if (!["idle", "waiting", "closed", "failed"].includes(remote.status)) return "The outcome of the last run is unknown. Check the host before continuing.";
  if (!remote.addressId) return "No native transcript is available to continue. Start a new session.";
  return "";
}

/**
 * The delivery word of the newest operator message of a daemon conversation
 * while it resumes (Android §1.6 daemon ladder). A resume is a transcript
 * event without S6 delivery, so the word comes from `remote_status`: queued
 * is "Waking agent…", running or stopping is "Working", and idle or waiting
 * is "Replied" only once an agent message follows the operator's.
 */
export function daemonLadder(status: string, events: readonly Pick<EventRow, "type" | "cursor">[]): DeliveryKind | null {
  const own = events.findLast((event) => event.type === "user_message");
  if (!own) return null;
  if (status === "queued") return "waking";
  if (status === "running" || status === "stopping") return "working";
  if (status === "idle" || status === "waiting") {
    return events.some((event) => event.cursor > own.cursor && event.type === "assistant_message") ? "replied" : "waking";
  }
  return null;
}

/**
 * The daemon session behind an agent row for display (status, continue,
 * stop): by bound session id, or by the agent address an earlier run of the
 * same conversation registered.
 */
export function remoteForAgent(agent: AgentSessionRow | undefined, sessions: readonly RemoteSession[]): RemoteSession | undefined {
  if (!agent) return undefined;
  return sessions.find((remote) => remote.sessionId === agent.id ||
    (remote.addressId && agent.work.address === `agent:${remote.addressId}`));
}

/** The status of a daemon session in words, for a stand-in row's pane. */
export function remoteState(status: string): { label: string; detail: string } {
  switch (status) {
    case "queued": return { label: "Queued", detail: "Waiting for the host to accept the start request." };
    case "running": return { label: "Running", detail: "The remote process is running. Its conversation appears when registered." };
    case "idle": return { label: "Ready to continue", detail: "Send a new instruction to continue this conversation." };
    case "waiting": return { label: "Waiting for input", detail: "The session is waiting for your next instruction." };
    case "stopping": return { label: "Stopping", detail: "The host has been asked to stop this session." };
    case "closed": return { label: "Ended", detail: "The process has ended. You can continue if its native transcript is still available." };
    case "failed": return { label: "Failed", detail: "The last operation failed. Check its details before continuing." };
    default: return { label: "Outcome unknown", detail: "The result has not been confirmed. Check the host before starting more work." };
  }
}
