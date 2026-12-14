/**
 * One way to stop an agent, shared by every surface that offers it.
 *
 * The mechanism follows what the agent is, never what the caller prefers:
 * a daemon-launched session is stopped through its host daemon, a native
 * session whose wrapper announced process control is stopped through that
 * wrapper (with a receipt to read back), and anything else is only asked to
 * close. "Force end" is a record-only action that never touches the process.
 * The mutations themselves live in `topology.ts` and `agentSessions.ts` and
 * keep their idempotency keys; this module only picks, words and reads back.
 */
import { api } from "./client";
import { forceCloseMutation, requestCloseMutation } from "./agentSessions";
import { UncertainSessionWrite, transientSessionWrite } from "./session-write";
import { stopDaemonSessionMutation, stopNativeSessionMutation, type TopologyAgent } from "./topology";

export type StopMechanism = "daemon" | "native" | "close";

/** What the dialog needs to know about an agent; both Topology and portal rows map onto it. */
export interface StopTarget {
  id: string;
  name: string;
  host: string;
  daemon?: { session_id: string; status?: string } | null;
  native_control?: TopologyAgent["native_control"];
  /** Whether a polite close can reach the agent now (topology `actions.request_close`); absent means unknown, offered as before. */
  request_close?: { allowed: boolean; reason: string | null };
  /** The agent's one state word, for the words around a refused close. */
  state?: string;
}

/** The server's rule for `request_close` (topology `requestCloseAvailability`), from a portal row. */
export function requestCloseOf(row: { ended_at?: string | null; close?: unknown; relay_ready?: boolean }): { allowed: boolean; reason: string | null } {
  if (row.ended_at) return { allowed: false, reason: "session_ended" };
  if (row.close) return { allowed: false, reason: "close_already_requested" };
  if (!row.relay_ready) return { allowed: false, reason: "agent_not_listening" };
  return { allowed: true, reason: null };
}

/** A host-daemon session that may have no registered agent behind it. */
export interface RemoteTarget {
  id: string;
  title: string;
  host: string;
}

export type OutcomeTone = "success" | "warning";
export interface StopOutcome {
  title: string;
  tone: OutcomeTone;
  lines: string[];
}

export function stopMechanism(agent: StopTarget | null, remote?: RemoteTarget | null): StopMechanism {
  if (remote || agent?.daemon) return "daemon";
  if (agent?.native_control?.available) return "native";
  return "close";
}

/** The daemon session id to stop, whichever way the caller identified it. */
export function daemonSessionId(agent: StopTarget | null, remote?: RemoteTarget | null): string | null {
  return remote?.id ?? agent?.daemon?.session_id ?? null;
}

export function daemonOutcome(status: string): StopOutcome {
  if (status === "stopping" || status === "closed") {
    return { title: status === "closed" ? "Session ended" : "Stop requested", tone: "success", lines: [`Daemon session is now “${status}”. The host daemon stops the process on its next sweep.`] };
  }
  return { title: "Stop not confirmed", tone: "warning", lines: [`The server answered, but the daemon session is “${status}”, not stopping. Check the live view before acting again.`] };
}

export function nativeRequestedOutcome(): StopOutcome {
  return { title: "Process stop requested", tone: "success", lines: ["The owning wrapper sends TERM, then KILL after five seconds if needed. Waiting for its exit receipt."] };
}

/** Status read from `GET /admin/agent-sessions/:id/stop`; null while the wrapper has said nothing final. */
export function nativeReceiptOutcome(status: string): StopOutcome | null {
  if (status === "exited") return { title: "Process exited", tone: "success", lines: ["The owning wrapper observed the native process exit. Recovery of this execution is disabled."] };
  if (status === "unknown") return { title: "Stop outcome unknown", tone: "warning", lines: ["The wrapper has not supplied a recent receipt. No exit is assumed; a delayed receipt will update this status."] };
  if (status === "refused") return { title: "Process stop refused", tone: "warning", lines: ["The owning wrapper could not signal this process."] };
  return null;
}

export function closeOutcome(): StopOutcome {
  return { title: "Close request queued", tone: "success", lines: ["The agent picks it up the next time it listens; the live view shows when it does. Nothing was stopped by force."] };
}

export function forceOutcome(forced: boolean): StopOutcome {
  return {
    title: forced ? "Session record ended" : "Already ended",
    tone: "success",
    lines: [forced ? "The server now treats the session as finished. The process itself was not touched." : "Nothing changed: the session had already ended."],
  };
}

export interface StopFailure {
  message: string;
  /** The request may have been applied; a retry reuses its idempotency key. */
  uncertain: boolean;
}

export function stopFailure(error: unknown): StopFailure {
  const failure = (error ?? {}) as { status?: number; message?: string };
  if (error instanceof UncertainSessionWrite || transientSessionWrite(error)) {
    return { uncertain: true, message: "Not confirmed: the request may or may not have arrived. Check the live status before trying again; trying again sends the same request." };
  }
  if (failure.status === 404) return { uncertain: false, message: "That agent is already gone, so there was nothing to act on." };
  if (failure.status === 403) return { uncertain: false, message: "You are not allowed to stop this agent." };
  return { uncertain: false, message: failure.message || "The action failed." };
}

export function fetchNativeReceipt(id: string, signal?: AbortSignal) {
  return api.get<{ status: string }>(`/admin/agent-sessions/${encodeURIComponent(id)}/stop`, { signal });
}

/** Mutations for one dialog instance. Call during component initialisation. */
export function createAgentStop() {
  const daemon = stopDaemonSessionMutation();
  const native = stopNativeSessionMutation();
  const close = requestCloseMutation();
  const force = forceCloseMutation();
  return {
    async stop(agent: StopTarget | null, remote?: RemoteTarget | null): Promise<StopOutcome> {
      const mechanism = stopMechanism(agent, remote);
      if (mechanism === "daemon") {
        const id = daemonSessionId(agent, remote);
        if (!id) throw new Error("The target is no longer connected.");
        return daemonOutcome((await daemon.mutateAsync({ daemonSessionId: id })).status);
      }
      if (!agent) throw new Error("The target is no longer connected.");
      if (mechanism === "native") {
        await native.mutateAsync(agent);
        return nativeRequestedOutcome();
      }
      await close.mutateAsync({ id: agent.id });
      return closeOutcome();
    },
    async forceEnd(agent: StopTarget): Promise<StopOutcome> {
      return forceOutcome((await force.mutateAsync({ id: agent.id })).forced);
    },
  };
}
