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
export interface ResearchQuestion { question: string; state: "waiting" | "running" | "done" | "failed"; pages: number; findings: number }
export type ResearchPart = { type: "research"; id: string; title: string; state: "planning" | "searching" | "writing" | "done" | "failed"; sources: number; questions: ResearchQuestion[] };
export type Mode = "chat" | "research";
export type Part =
  | ResearchPart
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "search"; id: string; query: string; results: SearchResult[] }
  | { type: "tool"; id: string; name: string; label: string; state: "running" | "ok" | "failed" }
  | { type: "action"; action: Action }
  /** One program the assistant ran; `output` once it ended. */
  | { type: "code"; id: string; language: string; code: string; output: string | null; state: "running" | "ok" | "failed" }
  /** Made by the assistant, where it appeared. */
  | { type: "file"; file: FileRef }
  /** Written or changed here; `version` is the one of this place. */
  | { type: "document"; document: DocumentRef };
export type FileKind = "image" | "pdf" | "text" | "table" | "office" | "archive" | "other";
export interface FileRef { id: string; name: string; media_type: string; size_bytes: number; kind: FileKind }
export type Preview =
  | { type: "image" }
  | { type: "text"; text: string; truncated: boolean }
  | { type: "table"; sheets: Array<{ name: string; rows: string[][]; more: boolean }> }
  | { type: "pages"; count: number }
  | { type: "none" };
export type DocumentKind = "markdown" | "code" | "html" | "svg" | "react" | "mermaid";
export interface DocumentRef { id: string; title: string; kind: DocumentKind; language: string | null; version: number }
export interface ChatDocument extends DocumentRef {
  content: string; trusted: boolean;
  versions: Array<{ version: number; by: "assistant" | "user"; created_at: string }>;
}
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
export interface ConversationDetail { conversation: Conversation; messages: Message[]; run: Run | null; documents: DocumentRef[] }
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
  preview: (id: string) => ["chat", "preview", id] as const,
  /** `0` is the newest version. */
  document: (id: string, version: number | null) => ["chat", "document", id, version ?? 0] as const,
  settings: ["chat", "settings"] as const,
};

export const fileUrl = (id: string) => `/admin/chat/files/${encodeURIComponent(id)}`;
export const eventsUrl = (runId: string) => `/admin/chat/runs/${encodeURIComponent(runId)}/events`;

export const pageUrl = (id: string, page: number) => `/admin/chat/files/${encodeURIComponent(id)}/pages/${page}`;
/** Every file the assistant made in the conversation, or in one answer of it. */
export const zipUrl = (conversation: string, message?: string) =>
  `/admin/chat/conversations/${encodeURIComponent(conversation)}/files.zip${message ? `?message=${encodeURIComponent(message)}` : ""}`;
export const viewUrl = (id: string, version: number) => `/admin/chat/documents/${encodeURIComponent(id)}/view?version=${version}`;
export const downloadUrl = (id: string, version: number, format: "source" | "docx" | "pdf") => `/admin/chat/documents/${encodeURIComponent(id)}/download?version=${version}&format=${format}`;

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
  send: (id: string, body: { client_message_id: string; parent_id: string | null; text: string; files: string[]; selection: Selection; web_search: boolean; mode?: Mode }) =>
    api.post<{ message: Message; answer: Message; run: Run }>(`/admin/chat/conversations/${encodeURIComponent(id)}/messages`, body),
  retry: (id: string, messageId: string, body: { client_message_id: string; selection: Selection; web_search: boolean; mode?: Mode }) =>
    api.post<{ answer: Message; run: Run }>(`/admin/chat/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/retry`, body),
  branch: (id: string, messageId: string) => api.post<ConversationDetail>(`/admin/chat/conversations/${encodeURIComponent(id)}/branch`, { message_id: messageId }),
  stop: (runId: string) => api.post<unknown>(`/admin/chat/runs/${encodeURIComponent(runId)}/stop`),
  upload: (file: File, signal?: AbortSignal) =>
    api.post<FileRef>(`/admin/chat/files?name=${encodeURIComponent(file.name)}`, file, { rawBody: true, headers: { "Content-Type": file.type || "application/octet-stream" }, signal }),
  discardFile: (id: string) => api.delete<unknown>(`/admin/chat/files/${encodeURIComponent(id)}`),
  decide: (actionId: string, approve: boolean) => api.post<Action>(`/admin/chat/actions/${encodeURIComponent(actionId)}/decision`, { approve }),
  seen: (id: string) => api.post<unknown>(`/admin/chat/conversations/${encodeURIComponent(id)}/seen`),
  preview: (id: string) => api.get<Preview>(`/admin/chat/files/${encodeURIComponent(id)}/preview`),
  document: (id: string, version: number | null) => {
    const params = new URLSearchParams(version ? { version: String(version) } : {});
    return api.get<ChatDocument>(`/admin/chat/documents/${encodeURIComponent(id)}?${params}`);
  },
  saveDocument: (id: string, base_version: number, content: string) => api.put<ChatDocument>(`/admin/chat/documents/${encodeURIComponent(id)}`, { base_version, content }),
  memories: () => api.get<Memories>(`/admin/chat/memories`),
  addMemory: (text: string) => api.post<Memories>(`/admin/chat/memories`, { text }),
  editMemory: (id: string, text: string) => api.patch<Memories>(`/admin/chat/memories/${encodeURIComponent(id)}`, { text }),
  deleteMemory: (id: string) => api.delete<Memories>(`/admin/chat/memories/${encodeURIComponent(id)}`),
  settings: () => api.get<ChatSettings>(`/admin/chat/settings`),
  saveSettings: (settings: ChatSettings) => api.put<unknown>(`/admin/chat/settings`, settings),
};
