/**
 * The live connection tree: server → communicators → agent sessions.
 *
 * Mirrors `GET /admin/topology` (see `docs/interface-api.md`). Parentage is the
 * server's claim, made only from traffic it saw; nothing here infers it.
 *
 * Stopping an agent reuses the existing session contracts (`requestCloseMutation`,
 * `forceCloseMutation` in `agentSessions.ts`, and the daemon stop below), so
 * their durable-work semantics and idempotency are not restated. The one control
 * that is new is closing a communicator's socket.
 */
import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { get } from "svelte/store";
import { api } from "./client";
import { expectTopology } from "./answer-shape.ts";
import { authStore } from "../stores/auth";
import { createSessionWriter } from "./session-write";

// The wire shape of `GET /admin/topology` is the server's own type (an import-free file, so
// importing it only costs a compile-time check): a renamed or removed field fails `svelte-check`.
import type * as Wire from "../../../../api/src/services/topology/types.ts";

export type CommunicatorHealth = Wire.CommunicatorHealth;
export type AssociationState = Wire.AssociationState;
export type TopologyServer = Wire.TopologyServerNode;
export type TopologyCommunicator = Wire.TopologyCommunicatorNode;
export type ActionAvailability = Wire.ActionAvailability;
export type TopologyAssociation = Wire.TopologyAssociation;
export type TopologyAgent = Wire.TopologyAgentNode;
export type TopologyDisconnect = Wire.TopologyDisconnect;
export type Topology = Wire.TopologySnapshot;

export interface DisconnectResult {
  outcome: "closed" | "requested";
  connection_id: string;
  host_id: number;
  username: string;
  version: string;
  reconnect_expected: true;
  affected: { agent_ids: string[]; leases_reported: number };
  replayed: boolean;
}

export interface TerminateResult {
  /**
   * What the server observed — never a process exit, which it cannot see.
   * `acknowledged_closed`: the addressed owner process said it will stop, and its
   * connection then closed. `acknowledged`: it said so but is still connected.
   */
  outcome: "acknowledged_closed" | "acknowledged" | "refused" | "unacknowledged";
  connection_id: string;
  host_id: number;
  username: string;
  version: string;
  /** The owner's own account of itself; the server cannot observe a pid. */
  process: { pid: number | null; started_at: string | null };
  acknowledged: boolean;
  connection_closed: boolean;
  affected: { agent_ids: string[]; leases_reported: number };
  replayed: boolean;
}

export const topologyKeys = {
  all: ["topology"] as const,
};

export function topologyQuery() {
  return createQuery<Topology>(() => ({
    queryKey: topologyKeys.all,
    queryFn: ({ signal }) => api.get<unknown>("/admin/topology", { signal }).then(expectTopology<Topology>),
    // Owner transitions refresh the graph; reconnect resnapshots every active view.
    // Keep the last tree on screen while a refetch is in flight or has failed.
    placeholderData: (previous) => previous,
    retry: 1,
  }));
}

function writer(timeoutMs?: number) {
  return createSessionWriter({
    timeoutMs,
    actor: () => {
      const auth = get(authStore);
      return auth.authenticated && auth.user ? String(auth.user.id) : null;
    },
    confirmed: (result) => {
      const row = result as Record<string, unknown>;
      return typeof row.outcome === "string" || typeof row.status === "string" || typeof row.id === "string";
    },
  });
}

/** Closes one communicator socket. The communicator redials by itself. */
export function disconnectCommunicatorMutation() {
  const client = useQueryClient();
  const write = writer();
  return createMutation<DisconnectResult, Error, { target: TopologyCommunicator; note?: string }>(() => ({
    mutationFn: ({ target, note }) =>
      write(JSON.stringify(["disconnect", target.id, note ?? null]), (clientMessageId, signal) =>
        api.post<DisconnectResult>(
          `/admin/communicators/${encodeURIComponent(target.id)}/disconnect`,
          {
            client_message_id: clientMessageId,
            expect: { host_id: target.host_id, username: target.username },
            note: note || undefined,
          },
          { signal },
        ),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: topologyKeys.all });
      void client.invalidateQueries({ queryKey: ["communicators"] });
    },
  }));
}

/**
 * Asks the communicator owner process to stop. The server waits for the owner's
 * acknowledgement and then for its connection to close (up to ~13 s), so the
 * write is given longer than the 10 s default before it counts as uncertain.
 */
export function terminateCommunicatorMutation() {
  const client = useQueryClient();
  const write = writer(25_000);
  return createMutation<TerminateResult, Error, { target: TopologyCommunicator; note?: string }>(() => ({
    mutationFn: ({ target, note }) =>
      write(JSON.stringify(["terminate", target.id, note ?? null]), (clientMessageId, signal) =>
        api.post<TerminateResult>(
          `/admin/communicators/${encodeURIComponent(target.id)}/terminate`,
          { client_message_id: clientMessageId, expect: { host_id: target.host_id, username: target.username }, note: note || undefined },
          { signal },
        ),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: topologyKeys.all });
      void client.invalidateQueries({ queryKey: ["communicators"] });
    },
  }));
}

export interface StopDaemonResult {
  id: string;
  status: string;
}

/** Stops the process the host daemon launched for a session. */
export function stopDaemonSessionMutation() {
  const client = useQueryClient();
  const write = writer();
  return createMutation<StopDaemonResult, Error, { daemonSessionId: string }>(() => ({
    mutationFn: ({ daemonSessionId }) =>
      write(JSON.stringify(["stop", daemonSessionId]), (_clientMessageId, signal) =>
        api.post<StopDaemonResult>(`/admin/daemon-sessions/${encodeURIComponent(daemonSessionId)}/stop`, {}, { signal }),
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: topologyKeys.all });
      void client.invalidateQueries({ queryKey: ["agent-sessions"] });
      void client.invalidateQueries({ queryKey: ["daemon-sessions"] });
      void client.invalidateQueries({ queryKey: ["host-daemons"] });
    },
  }));
}

export function stopNativeSessionMutation() {
  const client = useQueryClient();
  const write = writer();
  return createMutation(() => ({
    mutationFn: (target: Pick<TopologyAgent, "id" | "native_control">) => {
      if (!target.native_control) throw new Error("Native process control is unavailable.");
      const expect = { instance_id: target.native_control.instance_id, binding_generation: target.native_control.binding_generation };
      return write(JSON.stringify(["native-stop", target.id, expect]), (key, signal) => api.post<{ status: string }>(`/admin/agent-sessions/${encodeURIComponent(target.id)}/stop`, { client_message_id: key, expect }, { signal }));
    },
    onSettled: () => client.invalidateQueries({ queryKey: topologyKeys.all }),
  }));
}
