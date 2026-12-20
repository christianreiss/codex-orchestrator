import { createMutation, createQuery, useQueryClient, type CreateMutationOptions } from "@tanstack/svelte-query";
import { api } from "./client";

/** The Fleet Advisor console view (`/admin/advisor/*`, docs/interface-api.md → Fleet Advisor). */
export type AdvisorStatus = "starting" | "open" | "failed" | "closed";
export type AdvisorTurnStatus = "pending" | "completed" | "failed" | "abandoned";

export interface AdvisorHealth {
  host: { id: number; fqdn: string; engines: string } | null;
  daemon: {
    enabled: boolean;
    connected: boolean;
    version: string | null;
    engines: string[];
    effort_version: number;
    connected_at: string | null;
    error: string | null;
    max_parallel: number;
    idle_minutes: number;
    busy: number;
    open: number;
  } | null;
  availability: {
    enabled: boolean;
    reason: string;
    default: { engine: string; model: string } | null;
    models: { engine: string; model: string; tier: number | null; efforts?: string[]; default_effort?: string | null }[];
  };
  guidance: { enabled: boolean; reason: string };
  last_24h: { opened: number; failed: number; turns: number };
}

export interface AdvisorCaller {
  address_id: string;
  name: string | null;
  engine: string | null;
  host: string | null;
}

export interface AdvisorSessionRow {
  advisor_session_id: string;
  caller: AdvisorCaller;
  kind: string;
  status: AdvisorStatus;
  busy: boolean;
  engine: string | null;
  model: string | null;
  effort: string | null;
  turns: number;
  verdict: string | null;
  close_reason: string | null;
  created_at: string;
  closed_at: string | null;
  duration_seconds: number | null;
}

export interface AdvisorTurn {
  turn: number;
  kind: string;
  model: string | null;
  effort: string | null;
  status: AdvisorTurnStatus;
  verdict: string | null;
  diagnostic: Record<string, unknown> | null;
  question: string | null;
  reply: string | null;
  started_at: string;
  finished_at: string | null;
  duration_seconds: number | null;
}

export interface AdvisorSessionDetail extends Omit<AdvisorSessionRow, "verdict"> {
  verdict: Record<string, unknown> | null;
  diagnostic: Record<string, unknown> | null;
  advisor_address: string | null;
  turn_log: AdvisorTurn[];
}

export type AdvisorFilter = { status: "" | "active" | "failed" | "closed" };

export const advisorKeys = {
  all: ["advisor"] as const,
  health: ["advisor", "health"] as const,
  sessions: (filter: AdvisorFilter) => ["advisor", "sessions", filter.status] as const,
  session: (id: string) => ["advisor", "session", id] as const,
};

export function advisorHealthQuery() {
  return createQuery<AdvisorHealth>(() => ({
    queryKey: advisorKeys.health,
    queryFn: () => api.get<AdvisorHealth>("/admin/advisor/health"),
  }));
}

export function advisorSessionsQuery(filter: () => AdvisorFilter) {
  return createQuery<{ sessions: AdvisorSessionRow[]; truncated: boolean }>(() => {
    const status = filter().status;
    return {
      queryKey: advisorKeys.sessions(filter()),
      queryFn: () => api.get<{ sessions: AdvisorSessionRow[]; truncated: boolean }>(`/admin/advisor/sessions${status ? `?status=${status}` : ""}`),
    };
  });
}

/** Questions and answers: only with `agent_portal.reveal_transcript` (`enabled`). */
export function advisorSessionQuery(id: () => string | null, enabled: () => boolean) {
  return createQuery<AdvisorSessionDetail>(() => ({
    queryKey: advisorKeys.session(id() ?? ""),
    queryFn: () => api.get<AdvisorSessionDetail>(`/admin/advisor/sessions/${encodeURIComponent(id()!)}`),
    enabled: id() !== null && enabled(),
  }));
}

export function advisorCloseMutation(opts: Omit<CreateMutationOptions<AdvisorSessionDetail, Error, string, unknown>, "mutationFn"> = {}) {
  const client = useQueryClient();
  return createMutation<AdvisorSessionDetail, Error, string>(() => ({
    mutationFn: (id: string) => api.post<AdvisorSessionDetail>(`/admin/advisor/sessions/${encodeURIComponent(id)}/close`, {}),
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: advisorKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}

/** Words for an availability or guidance reason; the code stays visible beside them. */
export const ADVISOR_REASON_WORDS: Record<string, string> = {
  ok: "Ready",
  advisor_host_missing: "The advisor container is not set up",
  agent_messaging_disabled: "Agent messaging is switched off",
  advisor_daemon_disabled: "The advisor daemon is switched off",
  advisor_daemon_unhealthy: "The advisor daemon is unhealthy",
  advisor_daemon_offline: "The advisor daemon has been offline for more than 6 hours",
  advisor_engine_unavailable: "No engine is active on the advisor",
  advisor_model_unavailable: "No allowed model is left for the advisor",
};

export const advisorReason = (reason: string) => ADVISOR_REASON_WORDS[reason] ?? reason;

export const ADVISOR_STATUS_WORDS: Record<AdvisorStatus, string> = {
  starting: "Starting",
  open: "Open",
  failed: "Failed",
  closed: "Closed",
};

export const ADVISOR_TURN_WORDS: Record<AdvisorTurnStatus, string> = {
  pending: "Waiting for the answer",
  completed: "Answered",
  failed: "Failed",
  abandoned: "Never answered",
};

export function durationWords(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}
