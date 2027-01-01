/** Iris Chat over `/admin/chat` (docs/chat.md, "Console API"). Everything is scoped to the signed-in user by the server. */
import { api, ApiError } from "./client.ts";
import type { Engine } from "../constants/engines.ts";
import type { ChattyPreview } from "./chatty.ts";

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
  engines: ChatEngine[]; default: Selection | null; limits: ChatLimits; voice: Voice;
  /** This user has the switch "Fleet admin". */
  fleet_admin: boolean;
}
export interface Voice { state: "off" | "unreachable" | "missing" | "downloading" | "ready"; bytes: number; done: number; error: string | null; voices: string[] }
export interface Conversation {
  id: string; title: string; selection: Selection | null; pinned: boolean; archived: boolean;
  created_at: string; updated_at: string; running: boolean;
  /** Something arrived by itself since the user last looked. */
  unread: boolean;
  /** Names of agents that still owe an answer. */
  waiting_for: string[];
  project_id: string | null;
  /** A temporary chat is deleted then. */
  temporary_until: string | null;
  /** The chat has the tools of Chatty here. */
  fleet_admin: boolean;
  /** The chat uses no memory and nothing from other chats, and leaves nothing for them. */
  memory_off: boolean;
}
export interface SearchResult { url: string; title: string }
export interface AgentRef {
  address: string; name: string; engine: string;
  kind: "reply" | "result" | "progress" | "message";
  status: "succeeded" | "failed" | "blocked" | "unknown" | null;
}
export interface Action {
  id: string; kind: "request_work" | "start_agent" | "save_knowledge" | "remember" | "schedule_task" | "save_to_project" | "admin_change";
  title: string; detail: Array<{ label: string; value: string }>; text: string; confirm: string;
  /** Only `admin_change`: before and after, and the name to type for a dangerous one. */
  change?: ChattyPreview;
  state: "pending" | "running" | "done" | "failed" | "declined" | "expired";
  result: string | null;
}
export interface ResearchQuestion { question: string; state: "waiting" | "running" | "done" | "failed"; pages: number; findings: number }
export type ResearchPart = { type: "research"; id: string; title: string; state: "planning" | "searching" | "writing" | "done" | "failed"; sources: number; questions: ResearchQuestion[] };
export type Mode = "chat" | "research";
/** Who a document can be given to (docs/chat.md, "Console API"): agents that run, and hosts that can start one. */
export interface Taker { id: string; name: string; engine: string; host: string; presence: string; task: string | null; directory: string | null }
export interface TakerHost { id: number; name: string; engines: Engine[]; directory: string | null; recent: string[] }
export type Handover = { id: string; version: number; task: string } & ({ to: string } | { start: { host_id: number; engine: Engine; title: string; directory?: string } });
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
  /** What answered; null when nobody noted it. */
  source: "credit" | "subscription" | null;
  siblings: string[];
  /** Agent messages only. */
  from: AgentRef | null;
}
export interface Run { id: string; message_id: string; status: "running"; started_at: string }
export interface ConversationDetail { conversation: Conversation; messages: Message[]; run: Run | null; documents: DocumentRef[] }
export interface ConversationPage { conversations: Conversation[]; next_cursor: number | null }
export interface Memory { id: string; text: string; source: string; created_at: string }
export interface Memories { memories: Memory[] }
/** What later chats know of one. */
export interface Recap { conversation_id: string; title: string; project_id: string | null; gist: string; points: string[]; updated_at: string }
export interface RecapPage { recaps: Recap[]; next_cursor: number | null }
export interface ChatSettings { instructions: string; memory_enabled: boolean; recaps_enabled: boolean; selection: Selection | null; time_zone: string | null }
/** The fleet project a project is shared through. `slug` is null when it cannot be read: `missing` or `off`. */
export interface FleetLink { slug: string | null; title: string | null; state: "connected" | "archived" | "missing" | "off" }
export interface Project { id: string; name: string; conversations: number; files: number; created_at: string; updated_at: string; fleet: FleetLink | null; writable: boolean }
export interface ProjectFile extends FileRef { updated_at: string; host: string | null }
export interface ProjectDetail { project: Project & { instructions: string; instructions_version: string }; files: ProjectFile[]; memories: Memory[] }
/** A file that got another name, because its own was taken in the fleet project. */
export interface Renamed { from: string; to: string }
export interface Kept { name: string; project_id: string; project: string }
export interface MessageHit { conversation_id: string; message_id: string; title: string; role: "user" | "assistant" | "agent"; excerpt: string; created_at: string }
export interface ImportedConversation {
  key: string; title: string; created_at: string; updated_at: string; archived?: boolean; project_id?: string | null;
  messages: Array<{ role: "user" | "assistant"; text: string; created_at?: string | null; files?: Array<{ name: string; text: string }> }>;
}
export type ImportSource = "claude" | "chatgpt";
export interface Timing { kind: "once" | "cron" | "interval"; at: string | null; cron: string | null; interval_minutes: number | null; time_zone: string }
export interface TaskInput { name: string; prompt: string; timing: Timing; selection: Selection | null; web_search: boolean; mode: Mode; project_id: string | null; same_chat: boolean; enabled: boolean }
export interface Task extends TaskInput { id: string; next_at: string | null; last_at: string | null; conversation_id: string | null; created_at: string }
export interface PushState { key: string; devices: number }

/** The fleet's switches. `credit`: the monthly API credit answers before a subscription does. */
export interface ChatModule {
  enabled: boolean; voice: boolean; credit: boolean;
  credit_state: "none" | "ready" | "paused" | "used_up"; credit_renews_at: string | null;
}

export const chatKeys = {
  all: ["chat"] as const,
  module: ["chat", "module"] as const,
  status: ["chat", "status"] as const,
  lists: ["chat", "conversations"] as const,
  list: (archived: boolean, query: string) => ["chat", "conversations", archived, query] as const,
  conversation: (id: string) => ["chat", "conversation", id] as const,
  memories: ["chat", "memories"] as const,
  recaps: ["chat", "recaps"] as const,
  preview: (id: string) => ["chat", "preview", id] as const,
  /** `0` is the newest version. */
  document: (id: string, version: number | null) => ["chat", "document", id, version ?? 0] as const,
  settings: ["chat", "settings"] as const,
  projects: ["chat", "projects"] as const,
  project: (id: string) => ["chat", "project", id] as const,
  /** The conversations of one project. */
  projectList: (id: string) => ["chat", "conversations", "project", id] as const,
  search: (query: string) => ["chat", "search", query] as const,
  tasks: ["chat", "tasks"] as const,
};

/**
 * What several components ask for. A query keeps the function of the component that came last, even after that
 * one is gone, so the function holds the id itself and never a component's property.
 */
export const conversationQuery = (id: string) => ({ queryKey: chatKeys.conversation(id), queryFn: () => chatApi.get(id), retry: false as const });
export const projectListQuery = (id: string) => ({ queryKey: chatKeys.projectList(id), queryFn: () => chatApi.projectConversations(id) });

export const fileUrl = (id: string) => `/admin/chat/files/${encodeURIComponent(id)}`;
export const eventsUrl = (runId: string) => `/admin/chat/runs/${encodeURIComponent(runId)}/events`;

export const pageUrl = (id: string, page: number) => `/admin/chat/files/${encodeURIComponent(id)}/pages/${page}`;
/** Every file the assistant made in the conversation, or in one answer of it. */
export const zipUrl = (conversation: string, message?: string) =>
  `/admin/chat/conversations/${encodeURIComponent(conversation)}/files.zip${message ? `?message=${encodeURIComponent(message)}` : ""}`;
export const viewUrl = (id: string, version: number) => `/admin/chat/documents/${encodeURIComponent(id)}/view?version=${version}`;
export const downloadUrl = (id: string, version: number, format: "source" | "docx" | "pdf") => `/admin/chat/documents/${encodeURIComponent(id)}/download?version=${version}&format=${format}`;

export const exportUrl = (id: string, format: "md" | "docx" | "pdf") => `/admin/chat/conversations/${encodeURIComponent(id)}/export?format=${format}`;

// Every path stands written out: api/test/unit/routes/frontend-path-coverage.test.ts reads them.
export const chatApi = {
  status: () => api.get<ChatStatus>("/admin/chat/status"),
  module: () => api.get<ChatModule>("/admin/chat/module"),
  setModule: (change: { enabled: boolean; voice?: boolean; credit?: boolean }) => api.put<ChatModule>("/admin/chat/module", change),
  prepareVoice: () => api.post<Voice>("/admin/chat/voice/prepare"),
  list: (archived: boolean, query: string, cursor?: number | null) => {
    const params = new URLSearchParams({ archived: archived ? "1" : "0" });
    if (query) params.set("query", query);
    if (cursor != null) params.set("cursor", String(cursor));
    return api.get<ConversationPage>(`/admin/chat/conversations?${params}`);
  },
  projectConversations: (project: string, cursor?: number | null) => {
    const params = new URLSearchParams({ archived: "0", project });
    if (cursor != null) params.set("cursor", String(cursor));
    return api.get<ConversationPage>(`/admin/chat/conversations?${params}`);
  },
  create: (id: string, selection?: Selection | null, options: { project_id?: string | null; temporary?: boolean; fleet_admin?: boolean; memory_off?: boolean } = {}) =>
    api.post<unknown>("/admin/chat/conversations", { id, ...(selection ? { selection } : {}), ...(options.project_id ? { project_id: options.project_id } : {}), ...(options.temporary ? { temporary: true } : {}), ...(options.fleet_admin ? { fleet_admin: true } : {}), ...(options.memory_off ? { memory_off: true } : {}) }),
  get: (id: string) => api.get<ConversationDetail>(`/admin/chat/conversations/${encodeURIComponent(id)}`),
  update: (id: string, patch: Partial<Pick<Conversation, "title" | "pinned" | "archived" | "selection" | "project_id" | "fleet_admin" | "memory_off">> & { temporary?: false }) => api.patch<unknown>(`/admin/chat/conversations/${encodeURIComponent(id)}`, patch),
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
  takers: () => api.get<{ agents: Taker[]; hosts: TakerHost[] }>(`/admin/chat/agents`),
  handOver: (documentId: string, body: Handover) => api.post<Action>(`/admin/chat/documents/${encodeURIComponent(documentId)}/handover`, body),
  decide: (actionId: string, approve: boolean, confirm_text?: string) => api.post<Action>(`/admin/chat/actions/${encodeURIComponent(actionId)}/decision`, { approve, ...(confirm_text ? { confirm_text } : {}) }),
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
  recaps: (cursor: number) => api.get<RecapPage>(`/admin/chat/recaps?cursor=${cursor}`),
  deleteRecap: (id: string) => api.delete<unknown>(`/admin/chat/recaps/${encodeURIComponent(id)}`),
  settings: () => api.get<ChatSettings>(`/admin/chat/settings`),
  saveSettings: (settings: ChatSettings) => api.put<unknown>(`/admin/chat/settings`, settings),
  search: (query: string) => api.get<{ results: MessageHit[]; complete: boolean }>(`/admin/chat/search?${new URLSearchParams({ query })}`),
  projects: () => api.get<{ projects: Project[]; can_connect: boolean }>(`/admin/chat/projects`),
  createProject: (name: string) => api.post<Project>(`/admin/chat/projects`, { name }),
  project: (id: string) => api.get<ProjectDetail>(`/admin/chat/projects/${encodeURIComponent(id)}`),
  updateProject: (id: string, patch: { name?: string; instructions?: string; instructions_version?: string }) => api.patch<Project>(`/admin/chat/projects/${encodeURIComponent(id)}`, patch),
  deleteProject: (id: string) => api.delete<unknown>(`/admin/chat/projects/${encodeURIComponent(id)}`),
  /** Without a slug a new fleet project is made. */
  shareProject: (id: string, slug: string) => api.post<{ project: Project; renamed: Renamed[] }>(`/admin/chat/projects/${encodeURIComponent(id)}/fleet`, slug ? { slug } : { create: true }),
  unshareProject: (id: string) => api.delete<{ project: Project }>(`/admin/chat/projects/${encodeURIComponent(id)}/fleet`),
  /** `replaces`: the file with this name that may go (`takenBy`). */
  keepDocument: (id: string, version: number, replaces?: string) => api.post<Kept>(`/admin/chat/documents/${encodeURIComponent(id)}/project`, { version, replaces }),
  uploadProjectFile: (project: string, file: File, replaces = "") =>
    api.post<FileRef | null>(`/admin/chat/files?name=${encodeURIComponent(file.name)}&project=${encodeURIComponent(project)}${replaces && `&replaces=${encodeURIComponent(replaces)}`}`, file, { rawBody: true, headers: { "Content-Type": file.type || "application/octet-stream" } }),
  deleteProjectFile: (project: string, file: string) => api.delete<unknown>(`/admin/chat/projects/${encodeURIComponent(project)}/files/${encodeURIComponent(file)}`),
  importKnown: (source: ImportSource, keys: string[], signal?: AbortSignal) => api.post<{ keys: string[] }>(`/admin/chat/import/known`, { source, keys }, { signal }),
  importConversations: (source: ImportSource, conversations: ImportedConversation[], signal?: AbortSignal) =>
    api.post<{ imported: number; skipped: number }>(`/admin/chat/import`, { source, conversations }, { signal }),
  tasks: () => api.get<{ tasks: Task[] }>(`/admin/chat/tasks`),
  createTask: (task: TaskInput) => api.post<Task>(`/admin/chat/tasks`, task),
  updateTask: (id: string, task: TaskInput) => api.put<Task>(`/admin/chat/tasks/${encodeURIComponent(id)}`, task),
  deleteTask: (id: string) => api.delete<unknown>(`/admin/chat/tasks/${encodeURIComponent(id)}`),
  runTask: (id: string) => api.post<{ conversation_id: string }>(`/admin/chat/tasks/${encodeURIComponent(id)}/run`),
  previewTask: (timing: Timing) => api.post<{ next: string[] }>(`/admin/chat/tasks/preview`, timing),
  push: () => api.get<PushState>(`/admin/chat/push`),
  subscribePush: (subscription: PushSubscriptionJSON) => api.post<PushState>(`/admin/chat/push`, { subscription }),
  unsubscribePush: (endpoint: string) => api.delete<PushState>(`/admin/chat/push`, { body: { endpoint } }),
  testPush: () => api.post<{ sent: number }>(`/admin/chat/push/test`),
};

/** The file that has the name already, when that is why a save was refused. */
export const takenBy = (cause: unknown) =>
  cause instanceof ApiError && cause.code === "chat_project_file_exists" ? (cause.body as { file: { id: string; name: string } }).file : null;
