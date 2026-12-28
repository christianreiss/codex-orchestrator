/** The files of one conversation as the tools of an answer use them. */
import { randomUUID } from 'node:crypto';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import { CONVERSATION_BYTES, PROJECT_BYTES, PROJECT_TEXT_CHARS, type FileRef } from './contracts.js';
import { excerpt, wordsOf } from './search.js';
import { type ChatFileBytes, fileName, isRecording, kindOf, newestByName, PDF_TYPE, readable, sniff, TEXT_TYPE } from './files.js';
import type { ChatSandbox, SandboxFile } from './sandbox.js';
import { WORKSPACE_BYTES } from './sandbox.js';
import type { ChatStore } from './store.js';
import type { ChatVoice } from './voice.js';

export interface Owner {
  userId: number;
  conversationId: string;
}
export type Preview =
  | { type: 'image' }
  | { type: 'text'; text: string; truncated: boolean }
  | { type: 'table'; sheets: Array<{ name: string; rows: string[][]; more: boolean }> }
  | { type: 'pages'; count: number }
  | { type: 'none' };
const PREVIEW_CHARS = 200_000;
const KEPT_PAGES = 60;

export class ChatWorkspace {
  /** Rendered pages, newest last. */
  private readonly pages = new Map<string, Buffer>();
  constructor(
    private readonly store: ChatStore,
    private readonly bytes: ChatFileBytes,
    readonly sandbox: ChatSandbox,
    private readonly voice: ChatVoice,
  ) {}

  /** Stores one file; what the sandbox can read gets its text beside it. `owner.conversationId` is null until it is sent. */
  async add(userId: number, conversationId: string | null, name: string, bytes: Buffer, projectId: string | null = null): Promise<FileRef> {
    if (isRecording(bytes)) return this.add(userId, conversationId, `${fileName(name)}.txt`, Buffer.from(await this.written(bytes)), projectId);
    const clean = fileName(name), media_type = sniff(bytes, clean);
    const sandbox = readable(media_type) ? false : await this.sandbox.available();
    if (!readable(media_type) && !sandbox) throw new ConflictError('Only images, PDF and text files can be read right now', 'chat_file_type');
    const file: FileRef = { id: randomUUID(), name: clean, media_type, size_bytes: bytes.length, kind: kindOf(clean, media_type) };
    await this.bytes.write(file.id, bytes);
    try {
      if (sandbox && file.kind !== 'other') {
        const read = await this.sandbox.read({ name: clean, bytes });
        if (read) await this.bytes.writeText(file.id, read.text);
      }
      await this.store.addFile(userId, file, conversationId, projectId ? PROJECT_BYTES : CONVERSATION_BYTES, projectId);
    } catch (error) {
      await this.bytes.remove([file.id]);
      throw error;
    }
    return file;
  }
  /** What a recording says. The recording itself is not kept. */
  private async written(bytes: Buffer): Promise<string> {
    if (!(await this.sandbox.available())) throw new ConflictError('Recordings cannot be read right now', 'chat_file_type');
    const { state } = await this.voice.state();
    if (state !== 'ready') throw new ConflictError(state === 'missing' || state === 'downloading' ? 'Recordings need the speech models. Set up speaking first.' : 'Recordings cannot be read right now', 'voice_missing');
    const sound = await this.sandbox.sound({ name: 'recording', bytes });
    if (!sound) throw new ConflictError('This recording cannot be read', 'chat_file_type');
    if (sound === 'too_long') throw new ConflictError('A recording may have at most 15 minutes', 'chat_recording_long');
    const text = await this.voice.hear(sound);
    if (!text) throw new ConflictError('Nothing was understood in this recording', 'chat_recording_empty');
    return text;
  }
  /** The files of the project and of the conversation; of two with one name the conversation's. */
  async files(owner: Owner): Promise<FileRef[]> {
    const project = this.store.projectOf(owner.conversationId), own = await this.store.conversationFiles(owner.userId, owner.conversationId);
    return newestByName([...(project ? await this.store.projectFiles(owner.userId, project) : []), ...own]);
  }
  /** What a project's files say, whole while they fit together; the names of the others. */
  async projectText(userId: number, projectId: string): Promise<{ texts: string[]; others: string[] }> {
    const texts: string[] = [], others: string[] = [];
    let room = PROJECT_TEXT_CHARS;
    for (const file of newestByName(await this.store.projectFiles(userId, projectId))) {
      const text = file.kind === 'image' ? null : await this.text(file).catch(() => null);
      if (text === null || text.length > room) {
        others.push(file.name);
        continue;
      }
      room -= text.length;
      texts.push(`<file name=${JSON.stringify(file.name)}>\n${text}\n</file>`);
    }
    return { texts, others };
  }
  /** Lines of all files that hold every word. */
  async grep(owner: Owner, query: string): Promise<Array<{ file: string; excerpt: string }>> {
    const words = wordsOf(query), found: Array<{ file: string; excerpt: string }> = [];
    for (const file of await this.files(owner)) {
      if (file.kind === 'image' || file.kind === 'other') continue;
      const text = (await this.text(file).catch(() => null)) ?? '';
      let kept = 0;
      for (const paragraph of text.split(/\n{2,}/)) {
        const hit = excerpt(paragraph, words, 300);
        if (hit) found.push({ file: file.name, excerpt: hit });
        if ((hit && ++kept >= 8) || found.length >= 40) break;
      }
      if (found.length >= 40) break;
    }
    return found;
  }
  async find(owner: Owner, name: string): Promise<FileRef> {
    const files = await this.files(owner), wanted = name.trim().toLowerCase();
    const found = files.find((file) => file.name === name) ?? files.find((file) => file.name.toLowerCase() === wanted);
    if (!found) throw new NotFoundError(`There is no file "${name}". Files here: ${files.map((file) => file.name).join(', ') || 'none'}`);
    return found;
  }
  read(file: FileRef): Promise<Buffer> {
    return this.bytes.read(file.id);
  }
  private async load(file: FileRef): Promise<SandboxFile> {
    return { name: file.name, bytes: await this.bytes.read(file.id) };
  }
  /** Everything the sandbox can take at once, the newest first when there is more. */
  private async all(owner: Owner): Promise<SandboxFile[]> {
    const loaded: SandboxFile[] = [];
    let room = WORKSPACE_BYTES;
    for (const file of (await this.files(owner)).reverse()) {
      if (file.size_bytes > room) continue;
      room -= file.size_bytes;
      loaded.push(await this.load(file));
    }
    return loaded;
  }
  /** Runs a program in the conversation's directory and keeps what it made. */
  async run(owner: Owner, language: string, code: string, signal: AbortSignal) {
    const { output, ...result } = await this.sandbox.run(language, code, await this.all(owner), signal);
    const made: FileRef[] = [];
    if (!result.error) for (const file of output) made.push(await this.add(owner.userId, owner.conversationId, file.name, file.bytes));
    return { ...result, made };
  }
  async text(file: FileRef): Promise<string | null> {
    const known = await this.bytes.text(file);
    if (known !== null || file.kind === 'image' || file.kind === 'other' || !(await this.sandbox.available())) return known;
    const read = await this.sandbox.read(await this.load(file));
    if (read) await this.bytes.writeText(file.id, read.text);
    return read?.text ?? null;
  }
  async page(file: FileRef, page: number): Promise<{ bytes: Buffer; count: number } | null> {
    const key = `${file.id}:${page}`, kept = this.pages.get(key), count = this.pages.get(`${file.id}:count`);
    if (kept && count) return { bytes: kept, count: count.readUInt32LE() };
    const drawn = await this.sandbox.pages(await this.load(file), page, page + 3);
    if (!drawn) return null;
    const total = Buffer.alloc(4);
    total.writeUInt32LE(drawn.count);
    this.pages.set(`${file.id}:count`, total);
    for (const { page: number, bytes } of drawn.pages) this.pages.set(`${file.id}:${number}`, bytes);
    while (this.pages.size > KEPT_PAGES) this.pages.delete(this.pages.keys().next().value!);
    const bytes = drawn.pages.find((entry) => entry.page === page)?.bytes;
    return bytes ? { bytes, count: drawn.count } : null;
  }
  async preview(file: FileRef): Promise<Preview> {
    if (file.kind === 'image') return { type: 'image' };
    const sandbox = await this.sandbox.available();
    if (file.kind === 'table' && sandbox) {
      const sheets = await this.sandbox.sheets(await this.load(file));
      if (sheets) return { type: 'table', sheets };
    }
    if ((file.media_type === PDF_TYPE || file.kind === 'office') && sandbox) {
      const first = await this.page(file, 1);
      if (first) return { type: 'pages', count: first.count };
    }
    const text = file.media_type === TEXT_TYPE ? await this.bytes.text(file) : await this.text(file);
    return text === null ? { type: 'none' } : { type: 'text', text: text.slice(0, PREVIEW_CHARS), truncated: text.length > PREVIEW_CHARS };
  }
}
