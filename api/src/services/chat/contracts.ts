/** Iris Chat: the shapes of docs/chat.md, "Console API". */
import { wireOffsetDateTime } from '../../util/wire-datetime.js';
import { z } from 'zod';
import type { Engine } from '../../util/engine.js';
import type { ResearchState } from './research.js';
import type { ChattyPreview } from '../chatty/presentation.js';

export const CHAT_ENABLED_FLAG = 'chat_enabled';
export const VOICE_ENABLED_FLAG = 'chat_voice_enabled';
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
export const MAX_PROJECTS = 200;
export const MAX_TASKS = 50;
export const TASK_GAP_MS = 15 * 60_000;
export const MAX_CONVERSATIONS = 20_000;
export const PROJECT_BYTES = 500 * 1024 * 1024;
/** Text of project files that goes into every answer; more is read with the tools. */
export const PROJECT_TEXT_CHARS = 120_000;
export const INSTRUCTIONS_CHARS = 20_000;
export const TEMPORARY_MS = 24 * 3_600_000;
/** Programs one answer may run. */
export const MAX_PROGRAMS = 40;
export const MAX_MEMORIES = 200;
export const MEMORY_CHARS = 500;
/** A conversation is looked at once it has rested this long, and no longer when it has rested longer than that. */
export const RECAP_REST_MS = 3_600_000;
export const RECAP_KEEP_MS = 90 * 24 * 3_600_000;
/** Of so many conversations, those used last, an answer looks at the notes. */
export const MAX_RECAPS = 400;
/** Facts one call of `remember` may save: an import from another assistant is one call. */
export const MAX_FACTS = 100;
export const PAGE = 50;
/** Answers in a row that agent messages may start by themselves. */
export const MAX_AUTO_TURNS = 10;
export const ACTION_MS = 24 * 3_600_000;
/** Questions to agents and cards one answer may produce. */
export const MAX_ASKS = 8;
export const MAX_CARDS = 8;
/** A question or a task for an agent, without the document that goes along. */
export const MESSAGE_CHARS = 20_000;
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
export type ActionKind = 'request_work' | 'start_agent' | 'save_knowledge' | 'remember' | 'schedule_task' | 'save_to_project' | 'admin_change';
export type ActionState = 'pending' | 'running' | 'done' | 'failed' | 'declined' | 'expired';
/** A card: what the user approves is exactly what it shows. */
export interface Action {
  id: string;
  kind: ActionKind;
  title: string;
  detail: Array<{ label: string; value: string }>;
  text: string;
  confirm: string;
  /** Only `admin_change`: before and after, what happens, and the name to type for a dangerous one. */
  change?: ChattyPreview;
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
export type AnswerPayer = 'credit' | 'subscription';
/** What `chat_messages.body_enc` holds. */
export interface MessageBody {
  parts: Part[];
  files: FileRef[];
  usage: Usage | null;
  error: TurnError | null;
  /** What answered: the monthly API credit or a subscription account. */
  source?: AnswerPayer;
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
  /** What answered; null where nobody noted it, and on a research, which may use both. */
  source: AnswerPayer | null;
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
  project_id: string | null;
  /** When a temporary chat goes; null for an ordinary one. */
  temporary_until: string | null;
  /** The chat may administer the fleet here (`fleet-admin.ts`). */
  fleet_admin: boolean;
  /** Uses no memory and nothing from other chats, and leaves nothing for them. */
  memory_off: boolean;
}
/** What later conversations know of one: the heart of it in a sentence, and the points worth keeping. */
export interface RecapNote {
  gist: string;
  points: string[];
}
export interface Recap extends RecapNote {
  /** When the conversation was first noted, and when the note was last written. */
  since: string;
  at: string;
}
export interface RecapView extends RecapNote {
  conversation_id: string;
  title: string;
  project_id: string | null;
  updated_at: string;
}
/** The fleet project that keeps a chat project's files and instructions. */
export interface FleetLink {
  slug: string | null;
  title: string | null;
  /** `missing`: it was deleted. `off`: projects are off, or this user may not read them. */
  state: 'connected' | 'archived' | 'missing' | 'off';
}
export interface ProjectHead {
  id: string;
  name: string;
  conversations: number;
  files: number;
  created_at: string;
  updated_at: string;
  /** Null for a private project. */
  fleet: FleetLink | null;
  /** This user may change its files and instructions. */
  writable: boolean;
}
export interface ProjectView extends ProjectHead {
  instructions: string;
  /** Names the state of the instructions a change was made on. */
  instructions_version: string;
}
export interface ProjectFile extends FileRef {
  updated_at: string;
  /** The host an agent last wrote it from; null: the console or the chat. */
  host: string | null;
}
export interface SearchResult {
  conversation_id: string;
  message_id: string;
  title: string;
  role: MessageRole;
  excerpt: string;
  created_at: string;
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
export const createSchema = z.object({ id, selection: selectionSchema.nullable().optional(), project_id: id.nullable().optional(), temporary: z.boolean().default(false), fleet_admin: z.boolean().default(false), memory_off: z.boolean().default(false) }).strict();
export const patchSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    selection: selectionSchema.optional(),
    project_id: id.nullable().optional(),
    /** Keeps a temporary chat. */
    temporary: z.literal(false).optional(),
    fleet_admin: z.boolean().optional(),
    memory_off: z.boolean().optional(),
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
export function isTimeZone(value: string): boolean {
  try {
    return !!new Intl.DateTimeFormat('en', { timeZone: value });
  } catch {
    return false;
  }
}
export const settingsSchema = z
  .object({
    instructions: z.string().max(8000).default(''),
    memory_enabled: z.boolean().default(true),
    /** Notes from other conversations; they also need `memory_enabled`. */
    recaps_enabled: z.boolean().default(true),
    selection: selectionSchema.nullable().default(null),
    time_zone: z.string().max(64).refine(isTimeZone, 'Unknown time zone').nullable().default(null),
  })
  .strict();
export const projectSchema = z.object({ name: z.string().trim().min(1).max(200), instructions: z.string().max(INSTRUCTIONS_CHARS).default('') }).strict();
export const projectPatchSchema = z
  .object({ name: z.string().trim().min(1).max(200).optional(), instructions: z.string().max(INSTRUCTIONS_CHARS).optional(), instructions_version: z.string().max(64).optional() })
  .strict();
/** The slug of a fleet project that exists, or a new one under the project's name. */
export const connectSchema = z.union([z.object({ slug: z.string().trim().min(1).max(255) }).strict(), z.object({ create: z.literal(true) }).strict()]);
export const keepSchema = z.object({ version: z.number().int().min(1).optional(), replaces: z.string().max(64).optional() }).strict();
export const timingSchema = z
  .object({
    kind: z.enum(['once', 'cron', 'interval']), at: wireOffsetDateTime.nullable().default(null), cron: z.string().trim().max(120).nullable().default(null),
    interval_minutes: z.number().int().min(15).max(525_600).nullable().default(null), time_zone: z.string().max(64).refine(isTimeZone, 'Unknown time zone').default('UTC'),
  })
  .strict();
export type Timing = z.output<typeof timingSchema>;
export const taskSchema = z
  .object({
    name: z.string().trim().min(1).max(200), prompt: z.string().trim().min(1).max(30_000), timing: timingSchema, selection: selectionSchema.nullable().default(null),
    web_search: z.boolean().default(true), mode: z.enum(['chat', 'research']).default('chat'), project_id: id.nullable().default(null), same_chat: z.boolean().default(false), enabled: z.boolean().default(true),
  })
  .strict();
export type TaskInput = z.output<typeof taskSchema>;
export interface TaskView extends TaskInput {
  id: string;
  next_at: string | null;
  last_at: string | null;
  conversation_id: string | null;
  created_at: string;
}
const pushKey = (bytes: number) => z.string().max(200).refine((value) => Buffer.from(value, 'base64url').length === bytes, 'Invalid key');
export const pushSchema = z.object({ endpoint: z.url().max(2000), expirationTime: z.unknown().optional(), keys: z.object({ p256dh: pushKey(65), auth: pushKey(16) }) }).transform(({ endpoint, keys }) => ({ endpoint, keys }));
export type PushSubscriptionInput = z.output<typeof pushSchema>;
const time = z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid time').transform((value) => new Date(value).toISOString());
export const importSchema = z
  .object({
    source: z.enum(['claude', 'chatgpt']),
    conversations: z
      .array(
        z.object({
          key: z.string().min(1).max(200), title: z.string().max(500), created_at: time, updated_at: time, archived: z.boolean().default(false), project_id: id.nullable().default(null),
          messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(TEXT_CHARS), created_at: time.nullable().default(null), files: z.array(z.object({ name: z.string().max(500), text: z.string().max(2_000_000) }).strict()).max(20).default([]) }).strict()).min(1).max(5000),
        }).strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export type ImportInput = z.output<typeof importSchema>;
export const documentSchema = z
  .object({ base_version: z.number().int().min(1), content: z.string().max(DOCUMENT_CHARS), title: z.string().trim().min(1).max(200).optional() })
  .strict();
export const directorySchema = z.string().trim().max(1024).startsWith('/');
/** A document for an agent that runs (`to`), or for a new one on a host. The id is the card's, so a second click sends nothing twice. */
export const handoverSchema = z
  .object({
    id: z.guid().transform((value) => value.toLowerCase()), version: z.number().int().min(1), task: z.string().trim().min(1).max(MESSAGE_CHARS),
    to: z.guid().optional(),
    start: z.object({ host_id: z.number().int().min(1), engine: z.enum(['claude', 'codex', 'grok', 'kimi']), title: z.string().trim().min(1).max(120), directory: directorySchema.optional() }).strict().optional(),
  })
  .strict()
  .refine(({ to, start }) => !to !== !start, 'Either an agent or a host');
export type HandoverInput = z.output<typeof handoverSchema>;
export const decisionSchema = z.object({ approve: z.boolean(), confirm_text: z.string().max(500).optional() }).strict();
export const moduleSchema = z.object({ enabled: z.boolean(), voice: z.boolean().optional(), credit: z.boolean().optional() }).strict();
export const listSchema = z
  .object({
    archived: z.enum(['0', '1']).default('0'),
    query: z.string().trim().max(200).default(''),
    cursor: z.coerce.number().int().min(0).default(0),
    project: id.optional(),
  })
  .strict();
export const idSchema = z.object({ id }).passthrough();
/** `voice` comes only from the socket for speaking (`talk.ts`). */
export type SendInput = Omit<z.output<typeof sendSchema>, 'mode'> & { mode: 'chat' | 'research' | 'voice' };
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
