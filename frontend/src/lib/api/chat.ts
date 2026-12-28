/** Iris Chat over `/admin/chat` (docs/chat.md, "Console API"). Everything is scoped to the signed-in user by the server. */
import { api } from "./client.ts";
import type { Engine } from "../constants/engines.ts";

export type { Engine };
export interface Selection { engine: Engine; model: string; effort: string | null }
export interface ChatModel { id: string; label: string; efforts: string[]; default_effort: string | null }
export interface ChatEngine {
  engine: Engine; available: boolean; reason: string | null;
  images: boolean; documents: boolean; web_search: boolean; models: ChatModel[];
}
export interface ChatLimits { text_chars: number; files: number; file_bytes: number; accept: string[] }
export interface ChatStatus {
  enabled: boolean; available: boolean; reason: string | null;
  engines: ChatEngine[]; default: Selection | null; limits: ChatLimits;
}
export interface Conversation {
  id: string; title: string; selection: Selection | null; pinned: boolean; archived: boolean;
  created_at: string; updated_at: string; running: boolean;
  /** Something arrived by itself since the user last looked. */
  unread: boolean;
  /** Names of agents that still owe an answer. */
  waiting_for: string[];
}
export interface SearchResult { url: string; title: string }
export interface AgentRef {
  address: string; name: string; engine: string;
  kind: "reply" | "result" | "progress" | "message";
  status: "succeeded" | "failed" | "blocked" | "unknown" | null;
}
export interface Action {
  id: string; kind: "request_work" | "start_agent" | "save_knowledge" | "remember";
  title: string; detail: Array<{ label: string; value: string }>; text: string; confirm: string;
  state: "pending" | "running" | "done" | "failed" | "declined" | "expired";
  result: string | null;
}
export type Part =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "search"; id: string; query: string; results: SearchResult[] }
  | { type: "tool"; id: string; name: string; label: string; state: "running" | "ok" | "failed" }
  | { type: "action"; action: Action };
export interface FileRef { id: string; name: string; media_type: string; size_bytes: number }
export interface Usage { input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null }
export type MessageStatus = "complete" | "running" | "stopped" | "failed" | "interrupted";
export interface Message {
  id: string; parent_id: string | null; role: "user" | "assistant" | "agent"; created_at: string;
  status: MessageStatus; parts: Part[]; files: FileRef[];
  selection: Selection | null; usage: Usage | null; error: { code: string; message: string } | null;
  siblings: string[];
  /** Agent messages only. */
  from: AgentRef | null;
}
export interface Run { id: string; message_id: string; status: "running"; started_at: string }
export interface ConversationDetail { conversation: Conversation; messages: Message[]; run: Run | null }
export interface ConversationPage { conversations: Conversation[]; next_cursor: number | null }
export interface Memory { id: string; text: string; source: string; created_at: string }
export interface Memories { memories: Memory[] }
export interface ChatSettings { instructions: string; memory_enabled: boolean; selection: Selection | null }

export const chatKeys = {
  all: ["chat"] as const,
  status: ["chat", "status"] as const,
  lists: ["chat", "conversations"] as const,
  list: (archived: boolean, query: string) => ["chat", "conversations", archived, query] as const,
  conversation: (id: string) => ["chat", "conversation", id] as const,
  memories: ["chat", "memories"] as const,
  settings: ["chat", "settings"] as const,
};

export const fileUrl = (id: string) => `/admin/chat/files/${encodeURIComponent(id)}`;
export const eventsUrl = (runId: string) => `/admin/chat/runs/${encodeURIComponent(runId)}/events`;

// Every path stands written out: api/test/unit/routes/frontend-path-coverage.test.ts reads them.
export const chatApi = {
  status: () => api.get<ChatStatus>("/admin/chat/status"),
  setModule: (enabled: boolean) => api.put<unknown>("/admin/chat/module", { enabled }),
  list: (archived: boolean, query: string, cursor?: number | null) => {
    const params = new URLSearchParams({ archived: archived ? "1" : "0" });
    if (query) params.set("query", query);
    if (cursor != null) params.set("cursor", String(cursor));
    return api.get<ConversationPage>(`/admin/chat/conversations?${params}`);
  },
  create: (id: string, selection?: Selection | null) => api.post<unknown>("/admin/chat/conversations", { id, ...(selection ? { selection } : {}) }),
  get: (id: string) => api.get<ConversationDetail>(`/admin/chat/conversations/${encodeURIComponent(id)}`),
  update: (id: string, patch: Partial<Pick<Conversation, "title" | "pinned" | "archived" | "selection">>) => api.patch<unknown>(`/admin/chat/conversations/${encodeURIComponent(id)}`, patch),
  remove: (id: string) => api.delete<unknown>(`/admin/chat/conversations/${encodeURIComponent(id)}`),
  send: (id: string, body: { client_message_id: string; parent_id: string | null; text: string; files: string[]; selection: Selection; web_search: boolean }) =>
    api.post<{ message: Message; answer: Message; run: Run }>(`/admin/chat/conversations/${encodeURIComponent(id)}/messages`, body),
  retry: (id: string, messageId: string, body: { client_message_id: string; selection: Selection; web_search: boolean }) =>
    api.post<{ answer: Message; run: Run }>(`/admin/chat/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/retry`, body),
  branch: (id: string, messageId: string) => api.post<ConversationDetail>(`/admin/chat/conversations/${encodeURIComponent(id)}/branch`, { message_id: messageId }),
  stop: (runId: string) => api.post<unknown>(`/admin/chat/runs/${encodeURIComponent(runId)}/stop`),
  upload: (file: File, signal?: AbortSignal) =>
    api.post<FileRef>(`/admin/chat/files?name=${encodeURIComponent(file.name)}`, file, { rawBody: true, headers: { "Content-Type": file.type || "application/octet-stream" }, signal }),
  discardFile: (id: string) => api.delete<unknown>(`/admin/chat/files/${encodeURIComponent(id)}`),
  decide: (actionId: string, approve: boolean) => api.post<Action>(`/admin/chat/actions/${encodeURIComponent(actionId)}/decision`, { approve }),
  seen: (id: string) => api.post<unknown>(`/admin/chat/conversations/${encodeURIComponent(id)}/seen`),
  memories: () => api.get<Memories>(`/admin/chat/memories`),
  addMemory: (text: string) => api.post<Memories>(`/admin/chat/memories`, { text }),
  editMemory: (id: string, text: string) => api.patch<Memories>(`/admin/chat/memories/${encodeURIComponent(id)}`, { text }),
  deleteMemory: (id: string) => api.delete<Memories>(`/admin/chat/memories/${encodeURIComponent(id)}`),
  settings: () => api.get<ChatSettings>(`/admin/chat/settings`),
  saveSettings: (settings: ChatSettings) => api.put<unknown>(`/admin/chat/settings`, settings),
};
