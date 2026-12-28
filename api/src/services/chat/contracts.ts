/** Iris Chat: the shapes of docs/chat.md, "Console API". */
import { z } from 'zod';
import type { Engine } from '../../util/engine.js';
import type { ResearchState } from './research.js';

export const CHAT_ENABLED_FLAG = 'chat_enabled';
export const RUNNER_PROTOCOL = 1;
/** One turn may think, search and write for this long. */
export const TURN_SECONDS = 1200;
/** Answers written at the same time: by everybody, and by one user. */
export const MAX_RUNS = 6;
export const MAX_RUNS_PER_USER = 3;

export const TEXT_CHARS = 200_000;
export const MAX_FILES = 10;
export const FILE_BYTES = 30 * 1024 * 1024;
/** What one request to the runner may carry, all files together. */
export const TURN_FILE_BYTES = 32 * 1024 * 1024;
export const TEXT_FILE_CHARS = 200_000;
/** All files of one conversation. */
export const CONVERSATION_BYTES = 500 * 1024 * 1024;
/** One document, and what a conversation holds of them. */
export const DOCUMENT_CHARS = 500_000;
export const MAX_DOCUMENTS = 100;
export const MAX_VERSIONS = 200;
/** Programs one answer may run. */
export const MAX_PROGRAMS = 40;
export const MAX_MEMORIES = 200;
export const MEMORY_CHARS = 500;
/** Facts one call of `remember` may save: an import from another assistant is one call. */
export const MAX_FACTS = 100;
export const PAGE = 50;
/** Answers in a row that agent messages may start by themselves. */
export const MAX_AUTO_TURNS = 10;
export const ACTION_MS = 24 * 3_600_000;
/** Questions to agents and cards one answer may produce. */
export const MAX_ASKS = 8;
export const MAX_CARDS = 8;
export const UNSENT_FILE_MS = 24 * 3_600_000;

export interface ChatSelection {
  engine: Engine;
  model: string;
  effort: string | null;
}
export type MessageStatus = 'complete' | 'running' | 'stopped' | 'failed' | 'interrupted';
export interface SearchHit {
  url: string;
  title: string;
}
export type Part =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'search'; id: string; query: string; results: SearchHit[] }
  | { type: 'tool'; id: string; name: string; label: string; state: 'running' | 'ok' | 'failed' }
  | { type: 'action'; action: Action }
  | { type: 'code'; id: string; language: string; code: string; output: string | null; state: 'running' | 'ok' | 'failed' }
  | { type: 'file'; file: FileRef }
  | { type: 'document'; document: DocumentRef }
  | ResearchPart;
/** The progress of a deep research; one per answer. */
export interface ResearchPart {
  type: 'research';
  id: string;
  title: string;
  state: 'planning' | 'searching' | 'writing' | 'done' | 'failed';
  questions: Array<{ question: string; state: 'waiting' | 'running' | 'done' | 'failed'; pages: number; findings: number }>;
  sources: number;
}
export const DOCUMENT_KINDS = ['markdown', 'code', 'html', 'svg', 'react', 'mermaid'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];
export interface DocumentRef {
  id: string;
  title: string;
  kind: DocumentKind;
  language: string | null;
  version: number;
}
export interface DocumentView extends DocumentRef {
  content: string;
  trusted: boolean;
  versions: Array<{ version: number; by: 'assistant' | 'user'; created_at: string }>;
}
export type ActionKind = 'request_work' | 'start_agent' | 'save_knowledge' | 'remember';
export type ActionState = 'pending' | 'running' | 'done' | 'failed' | 'declined' | 'expired';
/** A card: what the user approves is exactly what it shows. */
export interface Action {
  id: string;
  kind: ActionKind;
  title: string;
  detail: Array<{ label: string; value: string }>;
  text: string;
  confirm: string;
  state: ActionState;
  result: string | null;
}
export interface AgentRef {
  address: string;
  name: string;
  engine: string;
  kind: 'reply' | 'result' | 'progress' | 'message';
  status: 'succeeded' | 'failed' | 'blocked' | 'unknown' | null;
}
export type FileKind = 'image' | 'pdf' | 'text' | 'table' | 'office' | 'archive' | 'other';
export interface FileRef {
  id: string;
  name: string;
  media_type: string;
  size_bytes: number;
  kind: FileKind;
}
export interface Usage {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
}
export interface TurnError {
  code: string;
  message: string;
}
/** What `chat_messages.body_enc` holds. */
export interface MessageBody {
  parts: Part[];
  files: FileRef[];
  usage: Usage | null;
  error: TurnError | null;
  /** Addresses of the pages this answer opened and the links they carried (`tools.ts`). */
  links?: string[];
  /** What a running research has gained; gone when it ends (`research.ts`). */
  research?: ResearchState;
  /** Who wrote it, on a message of the role `agent`. */
  from?: AgentRef;
}
export type MessageRole = 'user' | 'assistant' | 'agent';
export interface MessageView {
  id: string;
  parent_id: string | null;
  role: MessageRole;
  created_at: string;
  status: MessageStatus;
  parts: Part[];
  files: FileRef[];
  selection: ChatSelection | null;
  usage: Usage | null;
  error: TurnError | null;
  siblings: string[];
  from: AgentRef | null;
}
export interface ConversationView {
  id: string;
  title: string;
  selection: ChatSelection | null;
  pinned: boolean;
  archived: boolean;
  created_at: string;
  updated_at: string;
  running: boolean;
  unread: boolean;
  waiting_for: string[];
}
export interface RunView {
  id: string;
  message_id: string;
  status: 'running';
  started_at: string;
}

const id = z.guid().transform((value) => value.toLowerCase());
export const selectionSchema = z
  .object({
    engine: z.enum(['codex', 'claude', 'grok', 'kimi']),
    model: z.string().trim().min(1).max(128),
    effort: z.string().trim().min(1).max(16).nullable().default(null),
  })
  .strict();
export const createSchema = z.object({ id, selection: selectionSchema.nullable().optional() }).strict();
export const patchSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    selection: selectionSchema.optional(),
  })
  .strict();
export const sendSchema = z
  .object({
    client_message_id: id,
    parent_id: id.nullable(),
    text: z.string().max(TEXT_CHARS),
    files: z.array(id).max(MAX_FILES).default([]),
    selection: selectionSchema,
    web_search: z.boolean().default(true),
    mode: z.enum(['chat', 'research']).default('chat'),
  })
  .strict()
  .refine((value) => value.text.trim() !== '' || value.files.length > 0, { message: 'Write something or add a file', path: ['text'] });
export const retrySchema = z
  .object({ client_message_id: id, selection: selectionSchema, web_search: z.boolean().default(true), mode: z.enum(['chat', 'research']).default('chat') })
  .strict();
export const branchSchema = z.object({ message_id: id }).strict();
export const memorySchema = z.object({ text: z.string().trim().min(1).max(MEMORY_CHARS) }).strict();
export const settingsSchema = z
  .object({
    instructions: z.string().max(8000).default(''),
    memory_enabled: z.boolean().default(true),
    selection: selectionSchema.nullable().default(null),
  })
  .strict();
export const documentSchema = z
  .object({ base_version: z.number().int().min(1), content: z.string().max(DOCUMENT_CHARS), title: z.string().trim().min(1).max(200).optional() })
  .strict();
export const decisionSchema = z.object({ approve: z.boolean() }).strict();
export const moduleSchema = z.object({ enabled: z.boolean() }).strict();
export const listSchema = z
  .object({
    archived: z.enum(['0', '1']).default('0'),
    query: z.string().trim().max(200).default(''),
    cursor: z.coerce.number().int().min(0).default(0),
  })
  .strict();
export const idSchema = z.object({ id }).passthrough();
export type SendInput = z.output<typeof sendSchema>;
export type RetryInput = z.output<typeof retrySchema>;
export type ChatSettings = z.output<typeof settingsSchema>;

/** A conversation is named by its first question until a model or the user names it. */
export function firstTitle(text: string, files: readonly FileRef[]): string {
  const flat = text.replace(/\s+/g, ' ').trim() || files[0]?.name || 'New chat';
  return flat.length <= 60 ? flat : `${flat.slice(0, 59).trimEnd()}…`;
}
/** The files of a message, those its author attached and those an answer made. */
export const filesOf = (body: Pick<MessageBody, 'files' | 'parts'>): FileRef[] => [...body.files, ...body.parts.flatMap((part) => (part.type === 'file' ? [part.file] : []))];
export const textOf = (parts: readonly Part[]) =>
  parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
