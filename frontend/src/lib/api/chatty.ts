import type { Engine } from "../constants/engines";
export type { Engine };
import { api } from './client';
import type { ChattyActionElement } from '#lib/components/chatty/actions.ts';
export interface Selection { engine: Engine | null; model: string | null }
export interface ChattyStatus {
  visible: boolean; ready: boolean; enabled: boolean; knowledge_version: string;
  engines: Array<{ engine: Engine; ready: boolean; reason: string | null; default_model: string | null; models: Array<{ id: string; display_name: string }> }>;
  /** The operator's running request, so the closed launcher can show it (also one started in another tab). Absent on an older API. */
  active?: { id: string; phase: ChattyPhase } | null;
}
export type ChattyCardTone = 'success' | 'warning' | 'danger' | 'neutral';
/** A server-built entity card (host, account, workflow run) with live fields; the panel re-checks its shape. */
export interface ChattyCard {
  type: 'card'; kind: 'host' | 'account' | 'workflow_run'; kicker: string; title: string;
  status: { label: string; tone: ChattyCardTone } | null;
  updated: { label: string; at: string } | null;
  fields: Array<{ label: string; value: string; tone?: ChattyCardTone }>;
  meters: Array<{ label: string; percent: number; resets_at: string | null }>;
  path: string; link_label: string;
}
/** GET /admin/chatty/starters: the Overview's "Needs you" rows as questions, plus page starters. */
export interface ChattyStarters {
  needs_you: Array<{ id: string; label: string; detail?: string; prompt: string; count: number; tone: 'danger' | 'warning' | 'info' }>;
  failed: string[];
  calm: boolean;
  page: Array<{ label: string; prompt: string }>;
}
/** Server-resolved reply elements; `path` is base-relative and built from an allowlisted template. */
export type ChattyElement =
  | { type: 'link'; kind: string; label: string; path: string }
  | { type: 'suggestion'; text: string }
  | ChattyCard
  | ChattyActionElement;
/** Fresh server re-check of an action button for this admin session; nothing is executed. */
export type ChattyProposalCheck =
  | { available: false; reason: string; detail: string }
  | {
      available: true; action: string; risk: 'safe' | 'confirm' | 'danger'; label: string; title: string; summary: string[];
      confirm_label: string; confirm_text: string | null; target: { kind: string; id: number; name: string } | null;
      plan: unknown; params: Record<string, unknown>; expires_at: string;
    };
export const verifyChattyProposal = (proposal: string) => api.post<ChattyProposalCheck>('/admin/chatty/proposals/verify', { proposal });
/**
 * Wire contract (Chatty overhaul phase A). Every field below is server-built;
 * the panel never shows a tool name or raw JSON outside "Technical details".
 * Must match api/src/services/chatty/presentation.ts.
 */
export type ChattyActivityKind = 'discover' | 'docs' | 'read' | 'check' | 'error';
export interface ChattyTarget { kind: string; id: string | number; name: string }
/** One step of a run, templated per tool from its human title and the resolved entity. */
export interface ChattyActivity { kind: ChattyActivityKind; label: string; target?: ChattyTarget }
export type ChattyRisk = 'confirm' | 'danger';
export interface ChattyChange { field: string; label: string; before: string; after: string }
/** Human preview of one mutation, built from the tool's arguments and the target snapshot. */
export interface ChattyPreview {
  title: string;
  target: (ChattyTarget & { label: string; href?: string }) | null;
  changes: ChattyChange[];
  consequences: string[];
  risk: ChattyRisk;
  confirm_label: string;
  /** Exact text the operator types for a danger change (server-enforced), otherwise null. */
  confirm_text: string | null;
}
export type ChattyOutcome = 'approved' | 'rejected' | 'applied' | 'refused' | 'unknown';
export type ChattyPhase = 'queued' | 'thinking' | 'tool' | 'waiting_input' | 'waiting_confirmation';
export interface ChattyEvent {
  id: number; kind: string; runId: string | null; createdAt: string;
  body: {
    text?: string; id?: string; tool?: string; description?: string; arguments?: unknown; before?: unknown; result?: unknown; href?: string;
    status?: string; error?: boolean; engine?: string; model?: string; fallback?: boolean; options?: string[];
    sources?: Array<{ id: string; title: string; heading: string; href: string; body: string }>; elements?: ChattyElement[]; elements_omitted?: number;
    context?: { page: string; kind?: string; id?: string } | null;
    /** `status` events (progress and tool errors). Older events carry only `text`. */
    activity?: ChattyActivity;
    /** `action` events. Older events carry only `description`/`arguments`/`before`. */
    preview?: ChattyPreview; expires_at?: string;
    /** `result` events. */
    outcome?: ChattyOutcome; summary?: string[]; note?: string;
  };
}
export interface ChattyActive {
  id: string; status: string; generation: number; steps: number;
  /** Absent on an older API; derive from `status` then. */
  phase?: ChattyPhase; started_at?: string; pending_action_id?: string | null;
}
export interface ChattySnapshot {
  generation: number; selection: Selection; events: ChattyEvent[]; has_older: boolean;
  active: ChattyActive | null;
}
/** Body of POST /admin/chatty/actions/:id/decision. A wrong or missing confirm_text on a danger preview is a 409 `chatty_confirm_text`. */
export interface ChattyDecision { generation: number; approve: boolean; confirm_text?: string; note?: string }
export const chattyKeys = {
  status: ['chatty', 'status'] as const, session: ['chatty', 'session'] as const, starters: ['chatty', 'starters'] as const,
  conversations: ['chatty', 'conversations'] as const,
};
/** History bounds (server: CHATTY_HISTORY_LIMIT / CHATTY_HISTORY_DAYS in api/src/services/chatty/contracts.ts). */
export const CHATTY_HISTORY = { limit: 50, days: 90 } as const;
/** One entry of the history directory (GET /admin/chatty/conversations): the current conversation first, then archived ones. */
export interface ChattyConversationSummary { generation: number; title: string; current: boolean; created_at: string; updated_at: string }
export interface ChattyConversationList { generation: number; limit: number; conversations: ChattyConversationSummary[] }
/** GET /admin/chatty/conversations/:generation. Archived conversations are read-only. */
export interface ChattyConversation {
  generation: number; current: boolean; read_only: boolean; title: string; created_at: string; updated_at: string;
  events: ChattyEvent[]; has_older: boolean;
}
export const fetchChattyStatus = () => api.get<ChattyStatus>('/admin/chatty/status');
export const fetchChattySession = (before?: number) => api.get<ChattySnapshot>(`/admin/chatty/session${before ? `?before=${before}` : ''}`);
export const fetchChattyConversations = () => api.get<ChattyConversationList>('/admin/chatty/conversations');
export const fetchChattyConversation = (generation: number, before?: number) =>
  api.get<ChattyConversation>(`/admin/chatty/conversations/${generation}${before ? `?before=${before}` : ''}`);
/** "New chat": archives the current conversation (read-only from then on) and starts the next one. */
export const startChattyConversation = () => api.post<{ generation: number; archived: boolean }>('/admin/chatty/conversations');
/** Deletes one conversation; deleting the current one starts a new conversation. */
export const deleteChattyConversation = (generation: number) => api.delete<{ generation: number; deleted: boolean }>(`/admin/chatty/conversations/${generation}`);
export const fetchChattyStarters = (context: { page: string; kind?: string }) => {
  const query = new URLSearchParams({ page: context.page, ...(context.kind ? { kind: context.kind } : {}) });
  return api.get<ChattyStarters>(`/admin/chatty/starters?${query}`);
};
/** Only stable route identifiers; never DOM, query parameters or unsaved fields. */
export function chattyContext(path: string): { page: string; kind?: string; id?: string } {
  const route = path.slice('/admin'.length).split('/').filter(Boolean);
  const kinds = { hosts: 'host', projects: 'project' } as const;
  const kind = kinds[route[0] as keyof typeof kinds];
  const id = (i: number) => decodeURIComponent(route[i]!);
  if (kind && route[1]) return { page: route[0]!, kind, id: id(1) };
  if (route[0] === 'library' && route[1] === 'skills' && route[2]) return { page: 'library/skills', kind: 'skill', id: id(2) };
  if (route[0] === 'workflows' && route[1] === 'definitions' && route[2]) return { page: 'workflows', kind: 'workflow', id: id(2) };
  if (route[0] === 'workflows' && route[1] === 'runs' && route[2]) return { page: 'workflows', kind: 'workflow_run', id: id(2) };
  return { page: route[0] ?? 'dashboard' };
}
