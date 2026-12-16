import type { Engine } from "../constants/engines";
import {
  createMutation,
  createQuery,
  useQueryClient,
  type CreateMutationOptions,
  type CreateQueryOptions,
} from "@tanstack/svelte-query";
import { api } from "./client";
import { expectMessages } from "./answer-shape.ts";

export type AgentEngine = Engine;
export type AgentActor = AgentEngine | "server" | "external";
export interface AgentDeliveryDirection {
  source_engine: AgentActor;
  target_engine: AgentActor;
  total: number;
  pending: number;
  completed: number;
  dead: number;
  ambiguous: number;
}
/** Wake-up conversations are `active`; the server lists them under the `open` filter. */
export type AgentConversationStatus = "open" | "active" | "canceled";
export type AgentMessageStatus =
  | "queued"
  | "leased"
  | "accepted"
  | "completed"
  | "dead"
  | "ambiguous"
  | "expired"
  | "canceled"
  | "batched"
  | "digested"
  | "superseded";

export interface AgentMessagingState {
  enabled: boolean;
  initial_default: boolean;
  addresses: number;
  live_addresses: number;
  relays: number;
  open_conversations: number;
  /** Conversations not canceled (open and active). */
  conversations?: number;
  /** Queued, leased, accepted and held for a reboot: work that is still moving on its own. */
  in_flight?: number;
  /** Dead or ambiguous work whose transcript is gone and that waits for an operator's fresh-start approval. */
  needs_fresh_start?: number;
  messages: {
    reboot_hold?: number;
    queued: number;
    leased: number;
    accepted: number;
    dead: number;
    ambiguous: number;
  };
  directions: AgentDeliveryDirection[];
  /** Stored operator delivery and engine event receipts, separate from bus directions. */
  server_directions?: AgentDeliveryDirection[];
  delivery: "ordered_at_least_once" | string;
}

export interface AgentAddress {
  name?: string | null;
  id: string;
  address: string;
  alias: string | null;
  engine: AgentActor;
  host_id: number;
  fqdn?: string;
  username: string;
  cwd: string;
  enabled: boolean;
  continuity: "native" | "reset" | string;
  /**
   * Derived liveness, supplied by the surfaces that enumerate peers. Prefer
   * this over `readiness` for anything that means "is anyone there".
   */
  receiver?: import("#lib/portal/types.ts").ReceiverEvidence | null;
  presence?: "listening" | "online" | "resumable" | "offline" | "disabled";
  /**
   * Stored registration state, retained for compatibility. NOT a liveness
   * signal: for a session that never calls `agent_listen` it is written once at
   * registration and not again until finish, so it reads the same whether the
   * agent is working or was killed a month ago. `ready` was missing here.
   */
  readiness: "live" | "ready" | "resumable" | "offline" | "disabled" | string;
  adapter_protocol: string | null;
  adapter_capabilities: Record<string, unknown> | null;
  binding_generation: number;
  current_session_id: string | null;
  receive_heartbeat_at: string | null;
  last_seen_at: string | null;
  created_at: string;
}

export type AgentAddressIneligibleReason =
  | "master_disabled"
  | "insecure_window_closed"
  | "host_inactive"
  | "engine_disabled";

/** Host-enriched address returned by the admin operations listing. */
export interface AgentAdminAddress extends AgentAddress {
  engine: AgentEngine;
  queue_depth: number;
  host_secure: boolean;
  host_status: string;
  host_window_until: string | null;
  host_engines: AgentEngine[];
  eligible: boolean;
  ineligible_reason: AgentAddressIneligibleReason | string | null;
}

export interface AgentConversationMetadata {
  id: string;
  address_a_id: string;
  address_b_id: string;
  created_by_address_id: string;
  status: AgentConversationStatus;
  next_sequence: number;
  last_activity_at: string;
  canceled_by: string | null;
  cancel_reason: string | null;
  canceled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentConversation extends AgentConversationMetadata {
  address_a: AgentAddress;
  address_b: AgentAddress;
}

export interface AgentMessageMetadata {
  delivery_timing?: 'immediate' | 'after_turn';
  requested_delivery_timing?: 'immediate' | 'after_turn';
  effective_delivery_timing?: 'immediate' | 'after_turn' | null;
  timing_fallback_reason?: string | null;
  delivery_class?: 'information' | 'progress' | 'notice' | 'coordination';
  coalesce_key?: string | null;
  related_work_id?: string | null;
  event_count?: number;
  event_first_at?: string | null;
  event_last_at?: string | null;
  digest_id?: string | null;
  superseded_by_id?: string | null;
  presented_at?: string | null;
  target_session_id?: string | null;
  execution_contract_version?: number;
  work_kind?: string | null;
  execution_version?: number;
  task_result_status?: string | null;
  /** Server verdict: Redrive would be accepted for this message. */
  redrivable?: boolean;
  /** Server verdict: waits for a fresh-start approval (transcript missing, no grant yet). */
  needs_fresh_start?: boolean;
  id: string;
  conversation_id: string;
  sequence: number;
  reply_to_message_id: string | null;
  redrive_of_message_id: string | null;
  sender: AgentAddress;
  target: AgentAddress;
  kind: string;
  content_bytes: number;
  status: AgentMessageStatus;
  attempts: number;
  expires_at: string;
  quota_emulation_wait?: { account_id: number; native_session_id: string | null; reset_at: string; manual_resume?: boolean } | null;
  last_error_code: string | null;
  accepted_at: string | null;
  completed_at: string | null;
  ambiguous_at: string | null;
  dead_at: string | null;
  expired_at: string | null;
  canceled_at: string | null;
  created_at: string;
  updated_at: string;
  /** Decoded body; only present on the reveal-gated transcript read. */
  content?: string;
  /** The agent's explicit task reports, oldest first; only on the transcript read. */
  task_results?: Array<{ claim_id: string; created_at: string; task_result: { status: string; summary: string } }>;
}

export interface AgentMessagingToggleResult {
  enabled: boolean;
  canceled: number;
  ambiguous: number;
  conversations: number;
  relays: number;
  bindings: number;
}

export interface AgentConversationFilters {
  status?: AgentConversationStatus;
  limit?: number;
  /** Include the server's own service traffic (hidden by default). */
  includeService?: boolean;
  /** Agent name, alias or address on either side. */
  participant?: string;
}

export interface AgentMessageFilters {
  messageId?: string;
  conversationId?: string;
  status?: AgentMessageStatus;
  /** `fresh_start` lists only work waiting for a fresh-start approval. */
  needs?: "fresh_start";
  limit?: number;
  includeService?: boolean;
  participant?: string;
  /** TanStack query gate; false is used for an invalid non-empty UUID filter. */
  enabled?: boolean;
}

/** Trust the server's complete eligibility decision; disabling is always allowed. */
export function agentAddressToggleDisabled(
  address: Pick<AgentAdminAddress, "enabled" | "eligible">,
): boolean {
  return !address.enabled && !address.eligible;
}

export function agentAddressIneligibleReasonLabel(reason: string | null): string | null {
  if (reason === null) return null;
  if (reason === "master_disabled") return "Fleet switch is off";
  if (reason === "host_inactive") return "Host is not active";
  if (reason === "insecure_window_closed") {
    return "Insecure host — allowed window is closed";
  }
  if (reason === "engine_disabled") return "Address engine is disabled on this host";
  return "Address is not eligible";
}

/** Short muted reason an address cannot be reached; null when it needs no words (module off, or reachable). */
export function agentAddressUnreachableNote(reason: string | null, moduleEnabled: boolean): string | null {
  if (reason === null || !moduleEnabled || reason === "master_disabled") return null;
  if (reason === "host_inactive") return "Not reachable: host is not active";
  if (reason === "insecure_window_closed") return "Not reachable: insecure host, window closed";
  if (reason === "engine_disabled") return "Not reachable: engine is off for this host";
  return "Not reachable";
}

type MutationOpts<T, V> = Omit<CreateMutationOptions<T, Error, V, unknown>, "mutationFn">;

export const agentMessagingKeys = {
  all: ["agent-messaging"] as const,
  state: ["agent-messaging", "state"] as const,
  addresses: ["agent-messaging", "addresses"] as const,
  conversations: ["agent-messaging", "conversations"] as const,
  messages: ["agent-messaging", "messages"] as const,
};

function normalizedLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 100;
  return Math.max(1, Math.min(500, Math.trunc(value)));
}

function normalizedText(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

export function agentMessagingStateQuery(enabled: () => boolean = () => true) {
  return createQuery<AgentMessagingState>(() => ({
    queryKey: agentMessagingKeys.state,
    enabled: enabled(),
    queryFn: () => api.get<AgentMessagingState>("/admin/agent-messaging/state"),
  }));
}

export function agentMessagingAddressesQuery(enabled: () => boolean = () => true) {
  return createQuery<{ addresses: AgentAdminAddress[] }>(() => ({
    queryKey: agentMessagingKeys.addresses,
    enabled: enabled(),
    queryFn: () => api.get<{ addresses: AgentAdminAddress[] }>("/admin/agent-messaging/addresses"),
  }));
}

export function agentMessagingConversationsQuery(
  filters: AgentConversationFilters = {},
): CreateQueryOptions<{ conversations: AgentConversation[] }, Error> {
  const status = normalizedText(filters.status) as AgentConversationStatus | undefined;
  const limit = normalizedLimit(filters.limit);
  const participant = normalizedText(filters.participant);
  const includeService = filters.includeService === true;
  const query = queryString({ status, limit, participant, include_service: includeService ? 1 : undefined });
  return {
    queryKey: [...agentMessagingKeys.conversations, { status: status ?? null, limit, participant: participant ?? null, includeService }] as const,
    queryFn: () =>
      api.get<{ conversations: AgentConversation[] }>(
        `/admin/agent-messaging/conversations${query}`,
      ),
  };
}

export function agentMessagingMessagesQuery(
  filters: AgentMessageFilters = {},
): CreateQueryOptions<{ messages: AgentMessageMetadata[] }, Error> {
  const conversationId = normalizedText(filters.conversationId);
  const messageId = normalizedText(filters.messageId);
  const status = normalizedText(filters.status) as AgentMessageStatus | undefined;
  const limit = normalizedLimit(filters.limit);
  const enabled = filters.enabled !== false;
  const participant = normalizedText(filters.participant);
  const includeService = filters.includeService === true;
  const needs = filters.needs;
  const query = queryString({ conversation_id: conversationId, message_id: messageId, status, needs, limit, participant, include_service: includeService ? 1 : undefined });
  return {
    queryKey: [
      ...agentMessagingKeys.messages,
      { conversation_id: conversationId ?? null, message_id: messageId ?? null, status: status ?? null, ...(filters.needs ? { needs: filters.needs } : {}), limit, participant: participant ?? null, includeService, enabled },
    ] as const,
    queryFn: () =>
      api.get<unknown>(`/admin/agent-messaging/messages${query}`).then(expectMessages<{ messages: AgentMessageMetadata[] }>),
    enabled,
  };
}

/**
 * The same selection as `agentMessagingMessagesQuery`, each message with its
 * decoded body (`agent_messaging.reveal_content`). The server writes one audit
 * row per read. `gcTime: 0` keeps decoded text out of the cache once no view
 * shows it any more.
 */
export function agentMessagingTranscriptQuery(
  filters: AgentMessageFilters = {},
): CreateQueryOptions<{ messages: AgentMessageMetadata[] }, Error> {
  const conversationId = normalizedText(filters.conversationId);
  const messageId = normalizedText(filters.messageId);
  const status = normalizedText(filters.status) as AgentMessageStatus | undefined;
  const limit = normalizedLimit(filters.limit);
  const enabled = filters.enabled !== false;
  const participant = normalizedText(filters.participant);
  const includeService = filters.includeService === true;
  return {
    queryKey: [
      ...agentMessagingKeys.messages,
      "transcript",
      { conversation_id: conversationId ?? null, message_id: messageId ?? null, status: status ?? null, ...(filters.needs ? { needs: filters.needs } : {}), limit, participant: participant ?? null, includeService, enabled },
    ] as const,
    queryFn: () =>
      api.post<unknown>("/admin/agent-messaging/messages/read", {
        conversation_id: conversationId,
        message_id: messageId,
        status,
        needs: filters.needs,
        limit,
        participant,
        include_service: includeService || undefined,
      }).then(expectMessages<{ messages: AgentMessageMetadata[] }>),
    enabled,
    gcTime: 0,
  };
}

function invalidateAll() {
  const client = useQueryClient();
  return () => void client.invalidateQueries({ queryKey: agentMessagingKeys.all });
}

export function agentMessagingStateMutation(
  opts: MutationOpts<AgentMessagingToggleResult, boolean> = {},
) {
  const invalidate = invalidateAll();
  return createMutation<AgentMessagingToggleResult, Error, boolean>(() => ({
    mutationFn: (enabled) =>
      api.post<AgentMessagingToggleResult>("/admin/agent-messaging/state", { enabled }),
    ...opts,
    onSettled: (...args) => {
      invalidate();
      opts.onSettled?.(...args);
    },
  }));
}

export function agentAddressEnabledMutation(opts: MutationOpts<unknown, { id: string; enabled: boolean }> = {}) {
  const invalidate = invalidateAll();
  return createMutation<unknown, Error, { id: string; enabled: boolean }>(() => ({
    mutationFn: ({ id, enabled }) => api.post(`/admin/agent-messaging/addresses/${id}/enabled`, { enabled }),
    ...opts,
    onSettled: (...args) => {
      invalidate();
      opts.onSettled?.(...args);
    },
  }));
}

export function agentAddressAliasMutation(opts: MutationOpts<unknown, { id: string; alias: string | null }> = {}) {
  const invalidate = invalidateAll();
  return createMutation<unknown, Error, { id: string; alias: string | null }>(() => ({
    mutationFn: ({ id, alias }) => api.patch(`/admin/agent-messaging/addresses/${id}`, { alias }),
    ...opts,
    onSettled: (...args) => {
      invalidate();
      opts.onSettled?.(...args);
    },
  }));
}

export function agentConversationCancelMutation(opts: MutationOpts<unknown, { id: string; reason?: string }> = {}) {
  const invalidate = invalidateAll();
  return createMutation<unknown, Error, { id: string; reason?: string }>(() => ({
    mutationFn: ({ id, reason }) => api.post(`/admin/agent-messaging/conversations/${id}/cancel`, { reason: reason ?? null }),
    ...opts,
    onSettled: (...args) => {
      invalidate();
      opts.onSettled?.(...args);
    },
  }));
}

export function agentMessageRedriveMutation(opts: MutationOpts<unknown, string> = {}) {
  const invalidate = invalidateAll();
  return createMutation<unknown, Error, string>(() => ({
    mutationFn: (id) => api.post(`/admin/agent-messaging/messages/${id}/redrive`),
    ...opts,
    onSettled: (...args) => {
      invalidate();
      opts.onSettled?.(...args);
    },
  }));
}

export async function approveAgentFreshStart(id: string, version: number, reason: string) {
  return api.post(`/admin/agent-messaging/messages/${id}/fresh-start`, { version, reason });
}

/** The other way out of the fresh-start queue: cancel the work, write no grant. */
export async function discardAgentFreshStart(id: string, version: number, reason: string) {
  return api.post(`/admin/agent-messaging/messages/${id}/discard`, { version, reason });
}
