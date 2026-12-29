import {
  createQuery,
  createMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/svelte-query";
import { get } from "svelte/store";
import type { Engine } from "#lib/portal/types.ts";
import { authStore } from "../stores/auth";
import { api } from "./client";
import { expectDaemonHosts } from "./answer-shape.ts";
import { createSessionWriter } from "./session-write";
export interface DaemonSettings {
  enabled: boolean;
  resident_enabled?: boolean;
  lifetime_minutes?: number | null;
  expires_at?: string | null;
  username: string;
  default_cwd: string;
  max_parallel: number;
  idle_minutes: number;
  question_minutes: number;
}
export interface RemoteSession {
  id: string;
  title: string;
  engine: Engine;
  createdAt?: string;
  lastActivityAt?: string;
  cwd: string;
  status: string;
  sessionId: string | null;
  addressId: string | null;
  /** `plan` while the session awaits plan approval; null runs with the host posture. */
  permissionMode?: "plan" | null;
  /** Standing agent: its reserved launch name. Any message wakes it, timeouts never close it. */
  standingName?: string | null;
  operations?: {
    id: string;
    status: string;
    createdAt?: string;
    result: { reply?: string; error?: string } | null;
  }[];
}
export interface DaemonHost extends DaemonSettings {
  spawn?: { sourceHostId: number; operationId: string } | null;
  deadline_expired?: boolean;
  host_id: number;
  fqdn?: string;
  /** The host itself is connected, whatever its daemon does. */
  host_online?: boolean;
  access?: { allowed: boolean; reason: string | null; secure: boolean; enabled_until: string | null };
  health: {
    presence_source?: "connection";
    state: "disabled" | "green" | "yellow" | "red";
    reasons: string[];
    heartbeat_at: string | null;
    evaluated_at: string;
    used_slots: number;
    max_slots: number;
  };
  engines?: Engine[];
  /** 1 when the host daemon (cxx 0.9.146+) can run Claude/Grok turns in plan mode; Kimi prompt mode rejects --plan. */
  permission_mode_version?: number;
  sessions: RemoteSession[];
}
export const daemonDefaults: DaemonSettings = {
  enabled: false,
  resident_enabled: false,
  username: "root",
  default_cwd: "",
  max_parallel: 8,
  idle_minutes: 60,
  question_minutes: 1440,
};
export function hostDaemonsQuery(enabled: () => boolean = () => true) {
  return createQuery(() => ({
    enabled: enabled(),
    queryKey: ["host-daemons"],
    queryFn: () => api.get<unknown>("/admin/host-daemons").then(expectDaemonHosts),

  }));
}
export function hostDaemonQuery(id: string | number) {
  return createQuery(() => ({
    queryKey: ["host-daemons", String(id)],
    queryFn: () => api.get<DaemonHost>(`/admin/hosts/${id}/daemon`),

  }));
}
export function configureDaemon(qc: QueryClient, id: string | number) {
  return createMutation(() => ({
    mutationFn: (settings: DaemonSettings) =>
      api.put(`/admin/hosts/${id}/daemon`, settings),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["host-daemons"] }),
  }));
}

function daemonWriter() {
  return createSessionWriter({
    actor: () => {
      const auth = get(authStore);
      return auth.authenticated && auth.user ? String(auth.user.id) : null;
    },
    // The daemon routes answer with the accepted operation, not a message.
    confirmed: (result) => typeof (result as Record<string, unknown>).operation_id === "string" || typeof (result as Record<string, unknown>).session_id === "string",
  });
}

/**
 * Wake or restart a daemon conversation with the operator's next instruction
 * (`POST /admin/daemon-sessions/:id/messages`). The resume is a transcript
 * event without S6 delivery; an exact retry after a lost response reuses its
 * request id, so the server never runs the instruction twice.
 */
export function daemonResumeMutation() {
  const client = useQueryClient();
  const write = daemonWriter();
  return createMutation<unknown, Error, { id: string; prompt: string }>(() => ({
    mutationFn: ({ id, prompt }) => write(JSON.stringify(["resume", id, prompt]), (clientMessageId, signal) =>
      api.post(`/admin/daemon-sessions/${encodeURIComponent(id)}/messages`, { prompt, client_message_id: clientMessageId }, { signal })),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["host-daemons"] });
      void client.invalidateQueries({ queryKey: ["agent-sessions"] });
    },
  }));
}

/**
 * Mark or unmark a daemon session as a standing agent
 * (`PUT /admin/daemon-sessions/:id/standing`). Idempotent: the same value twice
 * changes nothing, so a retry after a lost response is safe.
 */
export function daemonStandingMutation() {
  const client = useQueryClient();
  return createMutation<{ standing: boolean; standing_name: string | null; changed: boolean }, Error, { id: string; standing: boolean }>(() => ({
    mutationFn: ({ id, standing }) =>
      api.put(`/admin/daemon-sessions/${encodeURIComponent(id)}/standing`, { standing }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["host-daemons"] });
      void client.invalidateQueries({ queryKey: ["agent-sessions"] });
    },
  }));
}

/**
 * Approve a plan-mode daemon session. With its plan question still open the
 * approval switches the mode without a resume of its own and answers that
 * question (the Portal answer resumes the agent); otherwise the mode switch
 * resumes the session with the execution turn. Both steps are idempotent and
 * a retry after a lost response reuses the request id.
 */
export function approvePlanMutation() {
  const client = useQueryClient();
  const keys = new Map<string, string>();
  return createMutation<unknown, Error, { id: string; agent?: string; prompt?: { id: string; version: number; choice: boolean } }>(() => ({
    mutationFn: async ({ id, agent, prompt }) => {
      const signature = JSON.stringify([get(authStore).user?.id, id, prompt?.id ?? null]);
      const key = keys.get(signature) ?? crypto.randomUUID();
      keys.set(signature, key);
      const result = !agent || !prompt
        ? await api.post(`/admin/daemon-sessions/${encodeURIComponent(id)}/permission-mode`, { mode: "default", client_message_id: key })
        : await api.post(`/admin/daemon-sessions/${encodeURIComponent(id)}/permission-mode`, { mode: "default" }).then(() =>
          api.post(`/admin/agent-sessions/${encodeURIComponent(agent)}/prompts/${encodeURIComponent(prompt.id)}/answer`, {
            client_message_id: key, version: prompt.version,
            ...(prompt.choice ? { answer: "approve", metadata: { choice_value: "approve" } } : { answer: "Approve plan & execute" }),
          }));
      keys.delete(signature);
      return result;
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["host-daemons"] });
      void client.invalidateQueries({ queryKey: ["agent-sessions"] });
    },
  }));
}
