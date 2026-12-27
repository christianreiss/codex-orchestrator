import {
  createQuery,
  createMutation,
  useQueryClient,
} from "@tanstack/svelte-query";
import { ApiError, apiFetch } from "./client";
export interface Schedule {
  id: string;
  name: string;
  target: string;
  prompt?: string;
  kind: "once" | "cron" | "interval";
  at: string | null;
  cron: string | null;
  interval_minutes: number | null;
  timezone: string;
  enabled: boolean;
  persistent: boolean;
  progress_timeout_seconds: number | null;
  max_recovery_attempts?: number | null;
  pause_reason?: string | null;
  version: number;
  next_due_at: string | null;
  created_by: string;
  updated_by: string;
  updated_at?: string;
  /** Newest run, list only. */
  last_run?: { status: string; reason: string | null; at: string } | null;
  /** List only: stuck until an operator acts (the server's `scheduleNeedsOperator`, D-12). */
  needs_operator?: boolean;
}
export interface ScheduleList {
  schedules: Schedule[];
  next_cursor: string | null;
  /** Wake-ups stuck until an operator acts, counted over the whole list, not this page. */
  needs_operator?: number;
}
export interface ScheduleRun {
  id: string;
  due_at: string;
  status: string;
  recovery_count: number;
  task_result_status?: string | null;
  delivery_reason?: string | null;
  warning_at?: string | null;
  last_error: string | null;
  next_attempt_at: string;
}
export interface ScheduleDetail {
  schedule: Schedule;
  runs: ScheduleRun[];
}
export const scheduleKeys = { all: ["schedules"] as const };
export function schedulesQuery(after: () => string | undefined) {
  return createQuery(() => {
    const value = after();
    return {
      queryKey: [...scheduleKeys.all, "list", value],
      queryFn: () =>
        apiFetch<ScheduleList>(
          "/admin/schedules" + (value ? "?after=" + value : ""),
        ),
    };
  });
}
/** The count of stuck wake-ups for the Overview's Needs you: one row is enough to carry it. */
export function stuckWakeUpsQuery(enabled: () => boolean) {
  return createQuery(() => ({
    queryKey: [...scheduleKeys.all, "needs-operator"],
    enabled: enabled(),
    queryFn: () => apiFetch<ScheduleList>("/admin/schedules?limit=1"),
  }));
}
export function scheduleQuery(id: () => string) {
  return createQuery(() => {
    const value = id();
    return {
      queryKey: [...scheduleKeys.all, "detail", value],
      enabled: !!value,
      queryFn: () => apiFetch<ScheduleDetail>("/admin/schedules/" + value),
    };
  });
}
/** The server's words for this are for an agent ("retrieve again"); here the lists read it again by themselves. */
function inWords(error: unknown): unknown {
  return error instanceof ApiError && error.code === "schedule_version_conflict"
    ? new ApiError({ status: error.status, code: error.code, message: "Somebody changed it in the meantime" })
    : error;
}
/** A change to a wake-up. Whoever asks for it shows a refusal where it was asked for (INT-3). */
export function scheduleMutation(onSuccess: () => void = () => undefined) {
  const client = useQueryClient();
  return createMutation<
    unknown,
    Error,
    { method: "POST" | "PATCH" | "DELETE"; id?: string; body: unknown }
  >(() => ({
    meta: { inlineError: true },
    mutationFn: async ({ method, id, body }) => {
      try {
        return await apiFetch("/admin/schedules" + (id ? "/" + id : ""), { method, body });
      } catch (error) {
        throw inWords(error);
      }
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: scheduleKeys.all });
      onSuccess();
    },
    // Another change came first: the refusal shows together with the state it was refused for, and the next try sends that version.
    onError: (error) => {
      const read = client.invalidateQueries({ queryKey: scheduleKeys.all });
      return error instanceof ApiError && error.status === 409 ? read : undefined;
    },
  }));
}
