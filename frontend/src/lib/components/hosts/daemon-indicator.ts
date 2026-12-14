/**
 * The Hosts row's daemon state in words (DESIGN.md Hosts, operator rule C1, contract rule `engine_dot`):
 * readiness is plain words, a state that settles by itself (busy, reconnecting, an install in progress,
 * access closed) is muted, and only a fault the operator has to fix (the server's red health) keeps a
 * tone and the danger glyph. No coloured dot: a dot beside a name means identity only.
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
}
export interface DaemonIndicatorView {
  /** The server state after the stale rule: a stale green reads as limited. */
  state: Exclude<DaemonHealthState, "disabled">;
  label: string;
  /** null: plain words in ink; muted: settles by itself; danger: the operator has to fix it. */
  tone: null | "muted" | "danger";
}

export const DAEMON_REASONS: Record<string, string> = {
  migration_pending: "Migration pending",
  installation_pending: "Installation pending",
  heartbeat_expired: "Daemon unreachable",
  reconnecting: "Reconnecting",
  service_user_mismatch: "Service user does not match",
  no_engine_ready: "No engine ready",
  engines_partially_ready: "Not every engine is ready",
  busy: "All slots in use",
  host_access_blocked: "Host access blocked",
  insecure_window_closed: "Access closed",
};

export function daemonIndicator(input: DaemonIndicatorInput): DaemonIndicatorView {
  const state = input.stale && input.state === "green" ? "yellow" : input.state === "disabled" ? "yellow" : input.state;
  if (state === "red") return { state, label: "Unavailable", tone: "danger" };
  if (input.accessBlocked) return { state, label: "Online · access blocked", tone: "muted" };
  if (state === "green") return { state, label: "Ready", tone: null };
  const busy = !input.stale && input.reasons.length > 0 && input.reasons.every((reason) => reason === "busy");
  return { state, label: busy ? "Busy" : "Limited", tone: "muted" };
}
