import { api } from './client';
import type { ChattyActionElement } from '$lib/components/chatty/actions';
export type Engine = 'codex' | 'claude' | 'grok' | 'kimi';
export interface Selection { engine: Engine | null; model: string | null }
export interface ChattyStatus {
  visible: boolean; ready: boolean; enabled: boolean; knowledge_version: string;
  engines: Array<{ engine: Engine; ready: boolean; reason: string | null; default_model: string | null; models: Array<{ id: string; display_name: string }> }>;
}
/** Server-resolved reply elements; `path` is base-relative and built from an allowlisted template. */
export type ChattyElement =
  | { type: 'link'; kind: string; label: string; path: string }
  | { type: 'suggestion'; text: string }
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
export const chattyKeys = { status: ['chatty', 'status'] as const, session: ['chatty', 'session'] as const };
export const fetchChattyStatus = () => api.get<ChattyStatus>('/admin/chatty/status');
export const fetchChattySession = (before?: number) => api.get<ChattySnapshot>(`/admin/chatty/session${before ? `?before=${before}` : ''}`);
/** Only stable route identifiers; never DOM, query parameters or unsaved fields. */
export function chattyContext(path: string) {
  const route = path.slice('/admin'.length).split('/').filter(Boolean);
  const kinds = { hosts: 'host', projects: 'project', accounts: 'account' } as const;
  const kind = kinds[route[0] as keyof typeof kinds];
  if (kind && route[1]) return { page: route[0], kind, id: decodeURIComponent(route[1]) };
  if (route[0] === 'authoring' && route[1] === 'skills' && route[2]) return { page: 'authoring/skills', kind: 'skill', id: decodeURIComponent(route[2]) };
  return { page: route[0] ?? 'dashboard' };
}
