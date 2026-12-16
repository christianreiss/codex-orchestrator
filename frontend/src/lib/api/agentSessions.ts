/**
 * Live agent sessions for the console.
 *
 * Owner events refresh presence and metadata; scoped SSE refreshes the selected
 * timeline. Reconnection resnapshots active queries. Browser transport state
 * never proves native client liveness.
 */
import { createMutation, createQuery, useQueryClient, type CreateMutationOptions } from "@tanstack/svelte-query";
import { accessDenied } from "./access-denied";
import { get } from "svelte/store";
import { api } from "./client";
import { authStore } from "../stores/auth";
import { createSessionWriter } from "./session-write";
import type { Agent, EventRow, PresenceTimings } from "#lib/portal/types.ts";
import type { DeliveryView, LastOperatorMessage, LivenessCode, MessageDelivery, NeedsOperator } from "#lib/agents/types.ts";

/** What the Git Director and Agent Messaging know about a session's work. */
export interface SessionWork {
  task: string | null;
  branch: string | null;
  target_branch: string | null;
  declared_paths: string[];
  /**
   * The registered worktree the session's cwd resolved into. Differs from the
   * cwd when the agent is working below the directory it registered.
   */
  worktree_path: string | null;
  address: string | null;
  address_alias: string | null;
}

export interface AgentSessionRow extends Agent {
  preview?: { summary: string; cursor: number; created_at: string } | null;
  host_id: number;
  invocation_kind: string;
  upstream_session_id: string | null;
  active_turn_id: string | null;
  work: SessionWork;
  /** S5: the server's listing class (admin snapshot: live|offline|ended; `sleeping` comes from the daemon join). */
  liveness?: LivenessCode | (string & {});
  /** S5: why the operator is needed, or null. Viewers without transcript access get `{kind, since, severity?}` only. */
  needs_operator?: NeedsOperator | null;
  /** S5: the newest operator message with its S6 delivery. */
  last_operator_message?: LastOperatorMessage | null;
}

export interface AgentSessionsResponse {
  /**
   * Whether the Agent Portal module is on. An empty list means two very
   * different things and this is what tells them apart: with the module off,
   * registration is discarded server-side and no wrapper can ever appear.
   */
  enabled: boolean;
  generated_at?: string;
  timings: PresenceTimings & { retention_hours: number };
  sessions: AgentSessionRow[];
}

export interface SessionEventsResponse {
  events: EventRow[];
  next_cursor: number;
  /** S6: deliveries of the session's non-terminal or recently changed messages, also outside the event tail. */
  deliveries?: MessageDelivery[];
}

export interface ForceCloseResult {
  forced: boolean;
  already_ended: boolean;
  status: string;
  ended_at: string | null;
  expires_at: string | null;
}

type MutationOpts<T, V> = Omit<CreateMutationOptions<T, Error, V, unknown>, "mutationFn">;

export const agentSessionKeys = {
  all: ["agent-sessions"] as const,
  list: ["agent-sessions", "list"] as const,
  events: (id: string) => ["agent-sessions", "events", id] as const,
};

/** The session list's query options, for a caller that also needs `enabled`. */
export function agentSessionsQueryOptions() {
  return {
    queryKey: agentSessionKeys.list,
    queryFn: ({ signal }: { signal: AbortSignal }) => boundedGet<AgentSessionsResponse>("/admin/agent-sessions", signal),
    // A 403 will not change on retry: it ends the placeholder at once ("No access").
    retry: (failures: number, error: unknown) => !accessDenied(error) && failures < 1,
  };
}

export function agentSessionsQuery() {
  return createQuery<AgentSessionsResponse>(() => agentSessionsQueryOptions());
}

/**
 * A session's timeline. Gated server-side on `agent_portal.reveal_transcript`,
 * so a viewer account gets a 403 here while the listing above still loads --
 * which is the intended split, not an error to surface loudly.
 */
export function sessionEventsQuery(sessionId: () => string | null) {
  // svelte-query 5 expects a store for changing options. Getters on a plain
  // object are read once, leaving the first null selection disabled forever.
  return createQuery<SessionEventsResponse>(() => ({
    queryKey: agentSessionKeys.events(sessionId() ?? ""),
    enabled: Boolean(sessionId()),
    queryFn: ({ queryKey, signal }) =>
      boundedGet<SessionEventsResponse>(
        `/admin/agent-sessions/${encodeURIComponent(String(queryKey[2]))}/events?tail=true&limit=250`,
        signal,
      ),
    retry: 1,
  }));
}

async function boundedGet<T>(path: string, signal: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(10_000);
  try {
    const combined = AbortSignal.any([signal, timeout]);
    const result = await api.get<T>(path, { signal: combined });
    combined.throwIfAborted();
    return result;
  } catch (error) {
    if (timeout.aborted && !signal.aborted) throw new Error("The request timed out. Retry to reconnect.");
    throw error;
  }
}

function sessionWriter() {
  return createSessionWriter({ actor: () => {
    const auth = get(authStore);
    return auth.authenticated && auth.user ? String(auth.user.id) : null;
  }, confirmed: (result) => {
    const row = result as Record<string, unknown>;
    return (typeof row.message_id === "string" && Boolean(row.message_id))
      || (typeof row.forced === "boolean" && typeof row.already_ended === "boolean" && typeof row.status === "string");
  } });
}

/**
 * Send an instruction, or answer the agent's open question.
 *
 * An open prompt expects an answer carrying its ID and version. A plain message
 * would leave the agent waiting on that prompt.
 */
export function sendMutation(
  opts: MutationOpts<unknown, { id: string; content: string; prompt?: { id: string; version: number } | null; metadata?: {attachments?:string[];reply_to?:number;choice_value?:string} }> = {},
) {
  const client = useQueryClient();
  const write = sessionWriter();
  return createMutation<unknown, Error, { id: string; content: string; prompt?: { id: string; version: number } | null; metadata?: {attachments?:string[];reply_to?:number;choice_value?:string} }>(() => ({
    mutationFn: ({ id, content, prompt, metadata }) => {
      const session = encodeURIComponent(id);
      return write(JSON.stringify(["send", id, content, prompt ?? null, metadata ?? {}]), (clientMessageId, signal) => prompt
        ? api.post(`/admin/agent-sessions/${session}/prompts/${encodeURIComponent(prompt.id)}/answer`, {
            client_message_id: clientMessageId,
            answer: content,
            metadata,
            version: prompt.version,
          }, { signal })
        : api.post(`/admin/agent-sessions/${session}/messages`, {
            client_message_id: clientMessageId,
            content,
            metadata,          }, { signal }));
    },
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: agentSessionKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}

/** Ask the agent to wrap up. Queued for it to honour; see force for the rest. */
export function requestCloseMutation(opts: MutationOpts<unknown, { id: string; note?: string }> = {}) {
  const client = useQueryClient();
  const write = sessionWriter();
  return createMutation<unknown, Error, { id: string; note?: string }>(() => ({
    mutationFn: ({ id, note }) =>
      write(JSON.stringify(["close", id, note ?? null]), (clientMessageId, signal) => api.post(`/admin/agent-sessions/${encodeURIComponent(id)}/close`, {
        client_message_id: clientMessageId,
        note,
      }, { signal })),
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: agentSessionKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}

export function forceCloseMutation(opts: MutationOpts<ForceCloseResult, { id: string; note?: string }> = {}) {
  const client = useQueryClient();
  const write = sessionWriter();
  return createMutation<ForceCloseResult, Error, { id: string; note?: string }>(() => ({
    mutationFn: ({ id, note }) =>
      write(JSON.stringify(["force", id, note ?? null]), (clientMessageId, signal) => api.post<ForceCloseResult>(`/admin/agent-sessions/${encodeURIComponent(id)}/close/force`, {
        client_message_id: clientMessageId,
        note,
      }, { signal })),
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: agentSessionKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}

export function reconnectReceiverMutation() {
  const client = useQueryClient();
  return createMutation(() => ({
    mutationFn: (id: string) => api.post(`/admin/agent-sessions/${id}/receiver/verify`, {}),
    onSuccess: () => client.invalidateQueries({ queryKey: agentSessionKeys.all }),
  }));
}

/**
 * Withdraw an operator message the server still holds (`queued` only; WA0).
 * Idempotent server-side: a repeat answers `already_canceled: true`. A leased
 * or delivered message is 409 `agent_message_not_cancelable`, which the caller
 * shows beside the message.
 */
/** Marks an open notice of the conversation resolved (`POST /admin/agent-sessions/{id}/notices/resolve`). */
export function resolveNoticeMutation(opts: MutationOpts<unknown, { id: string; noticeId: string }> = {}) {
  const client = useQueryClient();
  return createMutation<unknown, Error, { id: string; noticeId: string }>(() => ({
    mutationFn: ({ id, noticeId }) =>
      api.post(`/admin/agent-sessions/${encodeURIComponent(id)}/notices/resolve`, {
        notice_id: noticeId,
        client_event_id: crypto.randomUUID(),
      }),
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: agentSessionKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}

/**
 * "Dismiss" on a terminal-approval notice that no longer applies
 * (`POST /admin/agent-sessions/{id}/attention/dismiss`). It approves and denies
 * nothing; a cursor the server no longer has open changes nothing.
 */
export function dismissAttentionMutation(opts: MutationOpts<unknown, { id: string; cursor: number }> = {}) {
  const client = useQueryClient();
  return createMutation<unknown, Error, { id: string; cursor: number }>(() => ({
    mutationFn: ({ id, cursor }) =>
      api.post(`/admin/agent-sessions/${encodeURIComponent(id)}/attention/dismiss`, { event_cursor: cursor }),
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: agentSessionKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}

/**
 * "Got it" on an important message (`POST /admin/agent-sessions/{id}/important/acknowledge`).
 * Idempotent server-side: every device and retry lands on the same receipt.
 */
export function acknowledgeImportantMutation(opts: MutationOpts<unknown, { id: string; cursor: number }> = {}) {
  const client = useQueryClient();
  return createMutation<unknown, Error, { id: string; cursor: number }>(() => ({
    mutationFn: ({ id, cursor }) =>
      api.post(`/admin/agent-sessions/${encodeURIComponent(id)}/important/acknowledge`, { event_cursor: cursor }),
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: agentSessionKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}

export function withdrawMessageMutation(opts: MutationOpts<unknown, { id: string; messageId: string }> = {}) {
  const client = useQueryClient();
  return createMutation<unknown, Error, { id: string; messageId: string }>(() => ({
    mutationFn: ({ id, messageId }) =>
      api.post(`/admin/agent-sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/cancel`, {}),
    ...opts,
    onSettled: (...args) => {
      void client.invalidateQueries({ queryKey: agentSessionKeys.all });
      opts.onSettled?.(...args);
    },
  }));
}
