/** Bytes of chat files under DATA_ROOT/chat. Names and owners are in `chat_files`. */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ValidationError } from '../../http/errors.js';
import { FILE_BYTES, TEXT_FILE_CHARS, TURN_FILE_BYTES, type FileRef } from './contracts.js';
import type { TurnAttachment } from './runner.js';

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const PDF_TYPE = 'application/pdf';
export const TEXT_TYPE = 'text/plain';

const starts = (bytes: Buffer, text: string, at = 0) => bytes.subarray(at, at + text.length).toString('latin1') === text;

/** What the bytes are, whatever the browser called them; null when the chat cannot read it. */
export function sniff(bytes: Buffer): string | null {
  if (starts(bytes, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (starts(bytes, '\xff\xd8\xff')) return 'image/jpeg';
  if (starts(bytes, 'GIF87a') || starts(bytes, 'GIF89a')) return 'image/gif';
  if (starts(bytes, 'RIFF') && starts(bytes, 'WEBP', 8)) return 'image/webp';
  if (starts(bytes, '%PDF-')) return PDF_TYPE;
  if (bytes.includes(0)) return null;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return TEXT_TYPE;
  } catch {
    return null;
  }
}

/** A plain file name: no path, no control characters. */
export function fileName(value: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  const name = basename((value ?? '').replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return name.slice(0, 200) || 'file';
}

export class ChatFileBytes {
  private readonly root: string;
  constructor(dataRoot: string | undefined) {
    this.root = join(dataRoot ?? '/app/storage', 'chat');
  }
  private path(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ValidationError('Invalid file id');
    return join(this.root, id);
  }
  async write(id: string, bytes: Buffer): Promise<string> {
    if (!bytes.length) throw new ValidationError('The file is empty');
    if (bytes.length > FILE_BYTES) throw new ValidationError('The file is too large');
    const type = sniff(bytes);
    if (!type) throw new ValidationError('Only images, PDF and text files can be read here');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(this.path(id), bytes, { mode: 0o600, flag: 'wx' });
    return type;
  }
  read(id: string): Promise<Buffer> {
    return readFile(this.path(id));
  }
  async remove(ids: readonly string[]): Promise<void> {
    await Promise.all(ids.map((id) => rm(this.path(id), { force: true })));
  }
  /** Bytes whose row is gone: a deleted user, or a crash between the two. */
  async sweep(known: ReadonlySet<string>): Promise<void> {
    const present = await readdir(this.root).catch(() => [] as string[]);
    await this.remove(present.filter((id) => /^[0-9a-f-]{36}$/.test(id) && !known.has(id)));
  }

  /**
   * Files as a turn takes them: text goes into the prompt, images and PDFs go
   * along. `budget` is what the request may still carry; the newest files of a
   * long conversation matter most, so callers spend it on those first.
   */
  async forTurn(files: readonly FileRef[], budget: { bytes: number; files: number }) {
    const attachments: TurnAttachment[] = [], texts: string[] = [], omitted: string[] = [];
    for (const file of files) {
      const bytes = await this.read(file.id).catch(() => null);
      if (!bytes) {
        omitted.push(file.name);
        continue;
      }
      if (file.media_type === TEXT_TYPE) {
        const text = bytes.toString('utf8');
        texts.push(`<file name=${JSON.stringify(file.name)}>\n${text.slice(0, TEXT_FILE_CHARS)}\n</file>${text.length > TEXT_FILE_CHARS ? '\n(The file goes on; only its beginning is shown.)' : ''}`);
        continue;
      }
      if (budget.files < 1 || bytes.length > budget.bytes) {
        omitted.push(file.name);
        continue;
      }
      budget.files -= 1;
      budget.bytes -= bytes.length;
      attachments.push({ kind: file.media_type === PDF_TYPE ? 'document' : 'image', name: file.name, media_type: file.media_type, data: bytes.toString('base64') });
    }
    return { attachments, texts, omitted };
  }
}
export const turnBudget = () => ({ bytes: TURN_FILE_BYTES, files: 10 });
