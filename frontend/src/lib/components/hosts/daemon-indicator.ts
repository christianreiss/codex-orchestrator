/**
 * Whether agents can be started on a host from the console, in words (operator rule C1, contract rule
 * `engine_dot`). Ready is plain words, a state that settles by itself (busy, reconnecting, an install in
 * progress, access closed) is muted, and only a fault the operator has to fix (the server's red health)
 * keeps a tone and the danger glyph. No coloured dot: a dot beside a name means identity only.
 *
 * The service behind it is called `cxx daemon` on the host; the console names what it is for.
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */
export type DaemonHealthState = "disabled" | "green" | "yellow" | "red";
export interface DaemonIndicatorInput {
  state: DaemonHealthState;
  reasons: readonly string[];
  /** The live status is not known (the admin socket is closed or the evaluation is old). */
  stale: boolean;
  /** The host is reachable but its access window is closed (`insecure_window_closed`). */
  accessBlocked: boolean;
  /** The host itself is connected. False: it is switched off or away, and its daemon with it. */
  hostOnline?: boolean;
}
export interface DaemonIndicatorView {
  /** The server state after the stale rule: a stale green reads as limited. */
  state: Exclude<DaemonHealthState, "disabled">;
  /** Follows "Remote starts". */
  label: string;
  /** null: plain words in ink; muted: settles by itself; danger: the operator has to fix it. */
  tone: null | "muted" | "danger";
}

export const DAEMON_REASONS: Record<string, string> = {
  migration_pending: "update pending",
  installation_pending: "install pending",
  heartbeat_expired: "its service cxx-daemon is not connected",
  reconnecting: "reconnecting",
  service_user_mismatch: "it runs as another user than the service account",
  no_engine_ready: "no engine is ready",
  engines_partially_ready: "not every engine is ready",
  busy: "all places in use",
  host_access_blocked: "access is blocked",
  insecure_window_closed: "access is closed",
};

export function daemonIndicator(input: DaemonIndicatorInput): DaemonIndicatorView {
  const state = input.stale && input.state === "green" ? "yellow" : input.state === "disabled" ? "yellow" : input.state;
  // A machine that is off is no fault; a machine that is there without its service is one.
  if (state === "red" && input.reasons.every((reason) => reason === "heartbeat_expired")) return { state, label: "offline", tone: input.hostOnline === false ? "muted" : "danger" };
  if (state === "red") return { state, label: "unavailable", tone: "danger" };
  if (input.accessBlocked) return { state, label: "need open access", tone: "muted" };
  if (state === "green") return { state, label: "ready", tone: null };
  const busy = !input.stale && input.reasons.length > 0 && input.reasons.every((reason) => reason === "busy");
  return { state, label: busy ? "busy" : "limited", tone: "muted" };
}
