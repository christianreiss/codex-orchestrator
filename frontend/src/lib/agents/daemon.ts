/**
 * Daemon (remote) conversations in the console: the join of a host-daemon
 * session with its Portal session, and the Sleeping rule.
 *
 * The admin snapshot never says `sleeping` (PLAN §3.4: the companion projection
 * only covers the operator's own daemon sessions). The console derives it from
 * the `/admin/host-daemons` rows it loads anyway, by the same rule as
 * `CompanionRemote.project` (api/src/services/companion/remote.ts, `resumable`
 * and `daemonLiveness`): idle or waiting, an address, a bound Portal session
 * with an upstream session id, and a startable host that offers the engine.
 */
import type { AgentSessionRow } from "../api/agentSessions";
import type { DaemonHost, RemoteSession } from "../api/hostDaemons";
import type { LivenessCode } from "./types";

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
  return RESUMABLE.includes(remote.status) && !!remote.addressId && !!bound?.upstream_session_id &&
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

/** The daemon session and host of a Portal session, bound by `sessionId` as the server binds it. */
export function daemonLink(agent: AgentSessionRow, hosts: readonly DaemonHost[] | null | undefined): DaemonLink | null {
  if (!hosts) return null;
  for (const host of hosts) {
    const remote = host.sessions.find((s) => s.sessionId === agent.id);
    if (remote) {
      const liveness = daemonLiveness(remote, agent, host);
      return {
        remote, host, liveness, sleeping: liveness === "sleeping",
        plan: remote.permissionMode === "plan" && !["closed", "failed"].includes(remote.status),
      };
    }
  }
  return null;
}

/**
 * The daemon session behind an agent row for display (status, continue,
 * stop): by bound session id, or by the agent address an earlier run of the
 * same conversation registered (carried from portal/remote-sessions.ts).
 */
export function remoteForAgent(agent: AgentSessionRow | undefined, sessions: readonly RemoteSession[]): RemoteSession | undefined {
  if (!agent) return undefined;
  return sessions.find((remote) => remote.sessionId === agent.id ||
    (remote.addressId && agent.work.address === `agent:${remote.addressId}`));
}
