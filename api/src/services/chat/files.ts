/**
 * Bytes of chat files under DATA_ROOT/chat; names and owners are in `chat_files`.
 * Beside a file whose text the sandbox took out stands that text, `<id>.text`.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { ValidationError } from '../../http/errors.js';
import { FILE_BYTES, TEXT_FILE_CHARS, TURN_FILE_BYTES, type FileKind, type FileRef } from './contracts.js';
import type { TurnAttachment } from './runner.js';

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const PDF_TYPE = 'application/pdf';
export const TEXT_TYPE = 'text/plain';
const OTHER_TYPE = 'application/octet-stream', ZIP_TYPE = 'application/zip', RTF_TYPE = 'application/rtf';
const ZIPPED: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroenabled.12',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.epub': 'application/epub+zip',
};
const COMPOUND: Record<string, string> = { '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint' };
const TABLES = new Set(['.xlsx', '.xlsm', '.xls', '.ods', '.csv', '.tsv']);

const starts = (bytes: Buffer, text: string, at = 0) => bytes.subarray(at, at + text.length).toString('latin1') === text;
const ending = (name: string) => extname(name).toLowerCase();

/** What the bytes are. The name only tells apart what looks the same from outside, like the office formats. */
export function sniff(bytes: Buffer, name = ''): string {
  if (starts(bytes, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (starts(bytes, '\xff\xd8\xff')) return 'image/jpeg';
  if (starts(bytes, 'GIF87a') || starts(bytes, 'GIF89a')) return 'image/gif';
  if (starts(bytes, 'RIFF') && starts(bytes, 'WEBP', 8)) return 'image/webp';
  if (starts(bytes, '%PDF-')) return PDF_TYPE;
  if (starts(bytes, 'PK\x03\x04')) return ZIPPED[ending(name)] ?? ZIP_TYPE;
  if (starts(bytes, '\xd0\xcf\x11\xe0')) return COMPOUND[ending(name)] ?? OTHER_TYPE;
  if (starts(bytes, '{\\rtf')) return RTF_TYPE;
  if (bytes.includes(0)) return OTHER_TYPE;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return TEXT_TYPE;
  } catch {
    return OTHER_TYPE;
  }
}
/** A recording, by its first bytes. A film counts too: its sound is what can be written down. */
export function isRecording(bytes: Buffer): boolean {
  return (
    starts(bytes, 'OggS') || starts(bytes, 'fLaC') || starts(bytes, 'ID3') || starts(bytes, '#!AMR') || starts(bytes, '\x1a\x45\xdf\xa3') || (starts(bytes, 'RIFF') && starts(bytes, 'WAVE', 8)) ||
    (starts(bytes, 'ftyp', 4) && !/^(heic|heix|mif1|avif)/.test(bytes.subarray(8, 12).toString('latin1'))) || (bytes[0] === 0xff && [0xe3, 0xf1, 0xf2, 0xf3, 0xf9, 0xfa, 0xfb].includes(bytes[1]!))
  );
}
export function kindOf(name: string, mediaType: string): FileKind {
  if ((IMAGE_TYPES as readonly string[]).includes(mediaType)) return 'image';
  if (mediaType === PDF_TYPE) return 'pdf';
  if (mediaType === OTHER_TYPE) return 'other';
  if (TABLES.has(ending(name))) return 'table';
  if (mediaType === TEXT_TYPE) return 'text';
  return mediaType === ZIP_TYPE ? 'archive' : 'office';
}
/** What the chat takes without the sandbox. */
export const readable = (mediaType: string) => mediaType === PDF_TYPE || mediaType === TEXT_TYPE || (IMAGE_TYPES as readonly string[]).includes(mediaType);

/** Without what a name could hide or break a line with. */
// eslint-disable-next-line no-control-regex
export const printable = (name: string) => name.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim();
/** A plain file name: no path, no control characters. */
export function fileName(value: string | undefined): string {
  return printable(basename((value ?? '').replaceAll('\\', '/'))).slice(0, 200) || 'file';
}
/** The name of a file in the one directory a program has: agents file under paths, and longer names than a disk takes. */
export function plainName(name: string): string {
  const flat = name.replaceAll('/', '_');
  if (Buffer.byteLength(flat) <= 250) return flat;
  const end = extname(flat).slice(0, 20);
  return `${Buffer.from(flat).subarray(0, 200).toString('utf8').replace(/\ufffd+$/, '')}${end}`;
}
/** One file per name, the newest; what a program finds in its directory. */
export function newestByName<T extends { name: string }>(files: readonly T[]): T[] {
  return [...new Map(files.map((file) => [file.name, file])).values()];
}

const ID = /^[0-9a-f-]{36}$/;
export class ChatFileBytes {
  private readonly root: string;
  constructor(
    dataRoot: string | undefined,
    /** Files that a fleet project keeps. */
    private readonly fleet?: { read(id: string): Buffer | null; ids(): string[] },
  ) {
    this.root = join(dataRoot ?? '/app/storage', 'chat');
  }
  private path(id: string): string {
    if (!ID.test(id)) throw new ValidationError('Invalid file id');
    return join(this.root, id);
  }
  async write(id: string, bytes: Buffer): Promise<void> {
    if (!bytes.length) throw new ValidationError('The file is empty');
    if (bytes.length > FILE_BYTES) throw new ValidationError('The file is too large');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(this.path(id), bytes, { mode: 0o600, flag: 'wx' });
  }
  async read(id: string): Promise<Buffer> {
    return this.fleet?.read(id) ?? readFile(this.path(id));
  }
  async writeText(id: string, text: string): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(`${this.path(id)}.text`, text, { mode: 0o600 });
  }
  /** The text of a file: its own, or what was taken out of it. Null when there is none. */
  async text(file: Pick<FileRef, 'id' | 'media_type'>): Promise<string | null> {
    if (file.media_type === TEXT_TYPE) return this.read(file.id).then((bytes) => bytes.toString('utf8'), () => null);
    return readFile(`${this.path(file.id)}.text`, 'utf8').catch(() => null);
  }
  async remove(ids: readonly string[]): Promise<void> {
    await Promise.all(ids.flatMap((id) => [rm(this.path(id), { force: true }), rm(`${this.path(id)}.text`, { force: true })]));
  }
  /** Bytes whose row is gone: a deleted user, or a crash between the two. */
  async sweep(known: ReadonlySet<string>): Promise<void> {
    const present = new Set((await readdir(this.root).catch(() => [] as string[])).map((entry) => entry.replace(/\.text$/, '')));
    const kept = new Set(this.fleet?.ids());
    await this.remove([...present].filter((id) => ID.test(id) && !known.has(id) && !kept.has(id)));
  }

  /**
   * Files as a turn takes them: text goes into the prompt, images and PDFs go
   * along. `budget` is what the request may still carry; the newest files of a
   * long conversation matter most, so callers spend it on those first.
   */
  async forTurn(files: readonly FileRef[], budget: { bytes: number; files: number }) {
    const attachments: TurnAttachment[] = [], texts: string[] = [], omitted: string[] = [];
    for (const file of files) {
      if (file.kind !== 'image' && file.media_type !== PDF_TYPE) {
        const text = await this.text(file);
        texts.push(
          text === null
            ? `(The file ${file.name} is attached. It has no text of its own; a program can work with it.)`
            : `<file name=${JSON.stringify(file.name)}>\n${text.slice(0, TEXT_FILE_CHARS)}\n</file>${text.length > TEXT_FILE_CHARS ? '\n(The file goes on; only its beginning is shown.)' : ''}`,
        );
        continue;
      }
      const bytes = await this.read(file.id).catch(() => null);
      if (!bytes || budget.files < 1 || bytes.length > budget.bytes) {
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
