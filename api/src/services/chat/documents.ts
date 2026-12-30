/**
 * Documents beside a conversation (docs/chat.md, "Documents"). A change never
 * overwrites: each state is a version, whoever wrote it. The preview of a page
 * or an app is a document of its own that can reach nothing.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatDocuments, chatDocumentVersions } from '../../db/schema.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { DOCUMENT_CHARS, MAX_DOCUMENTS, MAX_VERSIONS, type DocumentKind, type DocumentRef, type DocumentView } from './contracts.js';
import { fileName } from './files.js';
import type { ChatSandbox } from './sandbox.js';
import { seal, unseal } from './sealed.js';

type Row = typeof chatDocuments.$inferSelect;
type Version = typeof chatDocumentVersions.$inferSelect;
export interface Owner {
  userId: number;
  conversationId: string;
}
export interface Edit {
  old_text: string;
  new_text: string;
}
const KEPT = 30;
const ENDINGS: Partial<Record<DocumentKind, string>> = { markdown: 'md', html: 'html', svg: 'svg', react: 'tsx', mermaid: 'mmd' };
const CODE_ENDINGS: Record<string, string> = {
  python: 'py', javascript: 'js', typescript: 'ts', bash: 'sh', shell: 'sh', sh: 'sh', go: 'go', rust: 'rs', java: 'java', kotlin: 'kt', c: 'c', cpp: 'cpp', csharp: 'cs', php: 'php', ruby: 'rb',
  sql: 'sql', yaml: 'yaml', json: 'json', toml: 'toml', css: 'css', lua: 'lua', perl: 'pl', swift: 'swift',
};

/** Applies edits one after the other; each old text must stand there exactly once. */
export function applyEdits(content: string, edits: readonly Edit[]): string {
  let text = content;
  for (const [index, { old_text, new_text }] of edits.entries()) {
    const at = text.indexOf(old_text);
    if (at < 0) throw new ValidationError(`Edit ${index + 1}: this text is not in the document. Read it again with read_document.`);
    if (text.indexOf(old_text, at + 1) >= 0) throw new ValidationError(`Edit ${index + 1}: this text occurs more than once; include more around it.`);
    text = text.slice(0, at) + new_text + text.slice(at + old_text.length);
  }
  return text;
}

/** No request, no cookie, no form; scripts only where the kind needs them. */
export const previewPolicy = (scripts: boolean) =>
  [
    scripts ? 'sandbox allow-scripts' : 'sandbox', "default-src 'none'", ...(scripts ? ["script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:", 'worker-src blob:'] : []),
    "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:', 'media-src data: blob:', "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'",
  ].join('; ');
const page = (body: string, head = '') =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}</head><body>${body}</body></html>`;
const escaped = (text: string) => text.replace(/[&<>]/g, (mark) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[mark]!);

export class ChatDocuments {
  /** Built previews, newest last. */
  private readonly built = new Map<string, string>();
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
    private readonly sandbox: ChatSandbox,
  ) {}

  private ref(row: Row, version = row.version): DocumentRef {
    return { id: row.id, title: unseal<string>(row.titleEnc, this.keyring), kind: row.kind as DocumentKind, language: row.language, version };
  }
  private async row(userId: number, id: string): Promise<Row> {
    const [row] = await this.db.select().from(chatDocuments).where(eq(chatDocuments.id, id)).limit(1);
    if (!row || row.userId !== userId) throw new NotFoundError('Document not found');
    return row;
  }
  private async version(id: string, version: number): Promise<Version> {
    const [row] = await this.db.select().from(chatDocumentVersions).where(and(eq(chatDocumentVersions.documentId, id), eq(chatDocumentVersions.version, version))).limit(1);
    if (!row) throw new NotFoundError('There is no such version');
    return row;
  }
  /** Newest first. */
  async of(owner: Owner): Promise<DocumentRef[]> {
    const rows = await this.db.select().from(chatDocuments).where(eq(chatDocuments.conversationId, owner.conversationId));
    return rows.filter((row) => row.userId === owner.userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((row) => this.ref(row));
  }
  /** The model names a document by the beginning of its id. */
  async find(owner: Owner, id: string): Promise<DocumentRef> {
    const found = (await this.of(owner)).filter((document) => document.id.startsWith(id.trim().toLowerCase()));
    if (id.trim().length < 6 || found.length !== 1) throw new NotFoundError('There is no document with this id in this conversation');
    return found[0]!;
  }
  async get(userId: number, id: string, version?: number): Promise<DocumentView> {
    const row = await this.row(userId, id), state = await this.version(id, version ?? row.version);
    const all = await this.db
      .select({ version: chatDocumentVersions.version, by: chatDocumentVersions.author, created_at: chatDocumentVersions.createdAt })
      .from(chatDocumentVersions).where(eq(chatDocumentVersions.documentId, id));
    return {
      ...this.ref(row, state.version), content: unseal<string>(state.contentEnc, this.keyring), trusted: state.trusted === 1,
      versions: all.sort((a, b) => a.version - b.version) as DocumentView['versions'],
    };
  }
  /** Who changed a document last, for those whose newest state is the user's. */
  async changedByUser(owner: Owner, since: string): Promise<DocumentRef[]> {
    const documents = await this.of(owner);
    if (!documents.length) return [];
    const rows = await this.db
      .select({ id: chatDocumentVersions.documentId, version: chatDocumentVersions.version, author: chatDocumentVersions.author, at: chatDocumentVersions.createdAt })
      .from(chatDocumentVersions).where(inArray(chatDocumentVersions.documentId, documents.map((document) => document.id)));
    return documents.filter((document) => rows.some((row) => row.id === document.id && row.version === document.version && row.author === 'user' && row.at > since));
  }

  async create(owner: Owner, input: { title: string; kind: DocumentKind; language: string | null; content: string; trusted: boolean }): Promise<DocumentRef> {
    this.assertSize(input.content);
    const now = new Date().toISOString(), id = randomUUID();
    const row: Row = {
      id, conversationId: owner.conversationId, userId: owner.userId, kind: input.kind, language: input.language, titleEnc: seal(input.title, this.keyring), version: 1, createdAt: now, updatedAt: now,
    };
    const first = this.state(row, 1, 'assistant', input.trusted, input.content, now);
    await mutateOwnerState(this.owner, {
      kind: 'chat.document.create',
      payload: { id },
      prepare: (c) => {
        if (!c.draft.table('chatConversations').has(owner.conversationId)) throw new NotFoundError('Conversation not found');
        if (c.draft.table('chatDocuments').by('conversationId', owner.conversationId).length >= MAX_DOCUMENTS)
          throw new ConflictError(`A conversation holds at most ${MAX_DOCUMENTS} documents`, 'chat_documents_full');
        c.draft.upsert('chatDocuments', row);
        c.write(async (tx) => {
          await tx.insert(chatDocuments).values(row);
          await tx.insert(chatDocumentVersions).values(first);
        });
        return null;
      },
    });
    return this.ref(row);
  }
  /** A new version on top of `base`; refused when somebody was faster. */
  async change(
    userId: number, id: string, base: number, by: 'assistant' | 'user', change: { content: string; title?: string; trusted: boolean },
  ): Promise<DocumentRef> {
    this.assertSize(change.content);
    const row = await this.row(userId, id), before = await this.version(id, row.version);
    if (unseal<string>(before.contentEnc, this.keyring) === change.content && change.title === undefined) return this.ref(row);
    const now = new Date().toISOString(), next = base + 1;
    // What once had a foreign say in it stays that way, whoever edits it.
    const state = this.state(row, next, by, change.trusted && before.trusted === 1, change.content, now);
    await mutateOwnerState(this.owner, {
      kind: 'chat.document.change',
      payload: { id, version: next },
      prepare: (c) => {
        const current = c.draft.table('chatDocuments').get(id);
        if (!current) throw new NotFoundError('Document not found');
        if (current.version !== base) throw new ConflictError('The document has changed meanwhile', 'chat_document_changed');
        if (next > MAX_VERSIONS) throw new ConflictError(`A document holds at most ${MAX_VERSIONS} versions`, 'chat_document_full');
        stageUpdate(c, 'chatDocuments', id, { version: next, updatedAt: now, ...(change.title === undefined ? {} : { titleEnc: seal(change.title, this.keyring) }) });
        c.write((tx) => tx.insert(chatDocumentVersions).values(state));
        return null;
      },
    });
    return this.ref(await this.row(userId, id));
  }
  private state(row: Row, version: number, author: 'assistant' | 'user', trusted: boolean, content: string, createdAt: string): Version {
    return { documentId: row.id, version, userId: row.userId, author, trusted: trusted ? 1 : 0, contentEnc: seal(content, this.keyring), createdAt };
  }
  private assertSize(content: string): void {
    if (content.length > DOCUMENT_CHARS) throw new ValidationError(`A document holds at most ${DOCUMENT_CHARS} characters`);
  }

  /** The isolated page of a document, and the policy it is sent with. */
  async view(userId: number, id: string, version?: number): Promise<{ html: string; policy: string }> {
    const document = await this.get(userId, id, version), { kind, content } = document;
    if (kind === 'markdown' || kind === 'code') throw new NotFoundError('This document has no preview');
    if (kind === 'svg') return { html: page(content, '<style>body{margin:0;display:grid;place-items:center;min-height:100vh}svg{max-width:100%;height:auto}</style>'), policy: previewPolicy(false) };
    if (kind === 'html') return { html: /<html[\s>]/i.test(content) ? content : page(content), policy: previewPolicy(true) };
    const key = `${id}:${document.version}`;
    let html = this.built.get(key);
    if (!html) {
      const result = await this.sandbox.build(kind, content);
      if (!result.html) return { html: page(`<pre style="white-space:pre-wrap;padding:1rem">${escaped(result.error ?? 'The preview could not be built.')}</pre>`), policy: previewPolicy(false) };
      html = result.html;
      this.built.set(key, html);
      while (this.built.size > KEPT) this.built.delete(this.built.keys().next().value!);
    }
    return { html, policy: previewPolicy(true) };
  }
  async download(userId: number, id: string, version: number | undefined, format: 'source' | 'docx' | 'pdf'): Promise<{ name: string; bytes: Buffer; type: string }> {
    const { title, kind, language, content } = await this.get(userId, id, version), base = fileName(title).slice(0, 120);
    if (format === 'source') return { name: `${base}.${ENDINGS[kind] ?? CODE_ENDINGS[language?.toLowerCase() ?? ''] ?? 'txt'}`, bytes: Buffer.from(content), type: 'text/plain; charset=utf-8' };
    if (kind !== 'markdown') throw new ValidationError('Only a text can be downloaded in this format');
    const bytes = await this.sandbox.export(content, format);
    if (!bytes) throw new ConflictError('The document could not be converted', 'chat_document_export');
    return { name: `${base}.${format}`, bytes, type: 'application/octet-stream' };
  }
}
