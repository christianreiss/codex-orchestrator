/**
 * Reads the export file of claude.ai or ChatGPT in the browser (docs/chat.md, "History"). The files can be
 * larger than a string can be, so nothing is parsed as a whole: the ZIP directory is read with `Blob.slice`,
 * an entry is inflated as a stream, and the top-level JSON array is cut into its conversations on the way.
 * Everything in such a file is untrusted text.
 */
import type { ImportedConversation, ImportSource } from "../api/chat.ts";

export type ImportedMessage = ImportedConversation["messages"][number];

/** The server's limits (api/src/services/chat/contracts.ts, `importSchema`). */
export const LIMITS = {
  conversations: 100, bytes: 30 * 1024 * 1024, messages: 5000, text: 200_000, title: 500, key: 200, files: 20, fileText: 2_000_000,
};
/** One conversation in the file; more than this cannot be held as one string. */
const ELEMENT_CHARS = 256 * 1024 * 1024;

export class ImportError extends Error {}
const notZip = () => new ImportError("This ZIP file cannot be read. Unpack it and pick conversations.json.");

// --- ZIP ---------------------------------------------------------------------

export interface ZipEntry { name: string; method: number; size: number; offset: number }

const bytesOf = async (blob: Blob, from: number, to: number) => new DataView(await blob.slice(from, to).arrayBuffer());
const big = (view: DataView, at: number) => Number(view.getBigUint64(at, true));

export async function zipEntries(blob: Blob): Promise<ZipEntry[]> {
  const from = Math.max(0, blob.size - 65_557 - 20);
  const tail = await bytesOf(blob, from, blob.size);
  let end = -1;
  for (let at = tail.byteLength - 22; at >= 0; at--) if (tail.getUint32(at, true) === 0x06054b50) { end = at; break; }
  if (end < 0) throw notZip();
  let count = tail.getUint16(end + 10, true), length = tail.getUint32(end + 12, true), start = tail.getUint32(end + 16, true);
  if (end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) {
    const at = big(tail, end - 20 + 8);
    const record = await bytesOf(blob, at, at + 56);
    if (record.byteLength < 56 || record.getUint32(0, true) !== 0x06064b50) throw notZip();
    count = big(record, 32); length = big(record, 40); start = big(record, 48);
  }
  const directory = await bytesOf(blob, start, start + length);
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > directory.byteLength || directory.getUint32(at, true) !== 0x02014b50) throw notZip();
    const method = directory.getUint16(at + 10, true);
    let size = directory.getUint32(at + 20, true);
    const plain = directory.getUint32(at + 24, true);
    const nameLength = directory.getUint16(at + 28, true), extraLength = directory.getUint16(at + 30, true), commentLength = directory.getUint16(at + 32, true);
    let offset = directory.getUint32(at + 42, true);
    const name = decoder.decode(new Uint8Array(directory.buffer, at + 46, nameLength));
    // ZIP64: what does not fit stands in the extra field, in this order and only if it did not fit.
    for (let extra = at + 46 + nameLength; extra + 4 <= at + 46 + nameLength + extraLength;) {
      const id = directory.getUint16(extra, true), bytes = directory.getUint16(extra + 2, true);
      if (id === 1) {
        let field = extra + 4;
        if (plain === 0xffffffff) field += 8;
        if (size === 0xffffffff) { size = big(directory, field); field += 8; }
        if (offset === 0xffffffff) offset = big(directory, field);
      }
      extra += 4 + bytes;
    }
    entries.push({ name, method, size, offset });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export async function zipStream(blob: Blob, entry: ZipEntry): Promise<ReadableStream<Uint8Array>> {
  if (entry.method !== 0 && entry.method !== 8) throw notZip();
  const header = await bytesOf(blob, entry.offset, entry.offset + 30);
  if (header.byteLength < 30 || header.getUint32(0, true) !== 0x04034b50) throw notZip();
  const start = entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
  const raw = blob.slice(start, start + entry.size).stream() as ReadableStream<Uint8Array>;
  return entry.method === 0 ? raw : raw.pipeThrough(new DecompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
}

/** The conversation files of an export, as streams opened one after the other. A plain JSON file is its own. */
export async function conversationSources(file: Blob): Promise<Array<() => Promise<ReadableStream<Uint8Array>>>> {
  const head = await bytesOf(file, 0, 4);
  if (head.byteLength < 4 || head.getUint32(0, true) !== 0x04034b50) return [async () => file.stream() as ReadableStream<Uint8Array>];
  const found = (await zipEntries(file))
    .filter((entry) => /(^|\/)conversations(-\d+)?\.json$/.test(entry.name) && !entry.name.startsWith("__MACOSX/"))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  if (!found.length) throw new ImportError("There is no conversations.json in this ZIP file.");
  return found.map((entry) => () => zipStream(file, entry));
}

// --- the top-level array -----------------------------------------------------

/** The elements of the JSON array the stream holds, one text each. */
export async function* arrayElements(stream: ReadableStream<Uint8Array>, limit = ELEMENT_CHARS): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const outside = /["{}[\],]/g;
  const inside = /["\\]/g;
  let depth = 0, quoted = false, escaped = false, opened = false, closed = false;
  let held: string[] = [], length = 0;
  const keep = (text: string) => {
    if (!text) return;
    length += text.length;
    if (length > limit) throw new ImportError("One conversation in this file is too large to read.");
    held.push(text);
  };
  const take = () => { const text = held.join("").trim(); held = []; length = 0; return text; };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true });
      let from = 0, at = 0;
      if (!opened) {
        const first = chunk.search(/[^\s\uFEFF]/);
        if (first >= 0) {
          if (chunk[first] !== "[") throw new ImportError("This is not an export of conversations.");
          opened = true; from = at = first + 1;
        } else from = at = chunk.length;
      }
      while (at < chunk.length && !closed) {
        if (escaped) { escaped = false; at++; continue; }
        const pattern = quoted ? inside : outside;
        pattern.lastIndex = at;
        const match = pattern.exec(chunk);
        if (!match) { at = chunk.length; break; }
        const char = match[0];
        at = match.index + 1;
        if (quoted) { if (char === "\\") escaped = true; else quoted = false; }
        else if (char === '"') quoted = true;
        else if (char === "{" || char === "[") depth++;
        else if (depth > 0) { if (char !== ",") depth--; }
        else if (char === "," || char === "]") {
          keep(chunk.slice(from, match.index));
          const element = take();
          if (element) yield element;
          from = at;
          closed = char === "]";
        }
      }
      if (!closed) keep(chunk.slice(from));
      if (done || closed) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  if (!closed) throw new ImportError("This file ends in the middle. Is the download complete?");
}

// --- the two formats ----------------------------------------------------------

type Raw = Record<string, any>;
const isObject = (value: unknown): value is Raw => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" ? value : "");
/** An ISO time from text or epoch seconds, or null. */
function time(value: unknown): string | null {
  const date = typeof value === "number" ? new Date(value * 1000) : typeof value === "string" && value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) && date.getUTCFullYear() > 1970 && date.getUTCFullYear() < 9999 ? date.toISOString() : null;
}
/** Set by every cut; one conversation is converted at a time, without a pause in between. */
let shortened = false;
/** The first or the last `max` entries of a list, noting that some were left out. */
function most<T>(list: T[], max: number, from: "start" | "end" = "start"): T[] {
  if (list.length <= max) return list;
  shortened = true;
  return from === "start" ? list.slice(0, max) : list.slice(-max);
}
const cut = (text: string, max: number) => {
  if (text.length <= max) return text;
  shortened = true;
  // Never half a character.
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
};

function finish(key: string, title: string, created: string | null, updated: string | null, messages: ImportedMessage[], archived = false): ImportedConversation | null {
  const kept = most(messages.filter((m) => m.text.trim() || m.files?.length), LIMITS.messages, "end");
  if (!key || key.length > LIMITS.key || !kept.length) return null;
  const start = created ?? kept[0]!.created_at ?? updated ?? new Date(0).toISOString();
  return {
    key, title: cut(title.trim(), LIMITS.title) || "Untitled", created_at: start, updated_at: updated ?? kept.at(-1)!.created_at ?? start,
    ...(archived ? { archived: true } : {}), messages: kept,
  };
}

export function claudeConversation(raw: Raw): ImportedConversation | null {
  const messages: ImportedMessage[] = [];
  for (const message of Array.isArray(raw.chat_messages) ? raw.chat_messages : []) {
    if (!isObject(message) || (message.sender !== "human" && message.sender !== "assistant")) continue;
    const blocks = Array.isArray(message.content) && message.content.length ? message.content : [{ type: "text", text: message.text }];
    const text = blocks.filter((block: unknown) => isObject(block) && block.type === "text").map((block: Raw) => str(block.text)).filter(Boolean).join("\n\n");
    const files = most<Raw>((Array.isArray(message.attachments) ? message.attachments : [])
      .filter((file: unknown) => isObject(file) && str(file.extracted_content)), LIMITS.files)
      .map((file: Raw) => ({ name: cut(str(file.file_name) || "attachment.txt", 500), text: cut(file.extracted_content, LIMITS.fileText) }));
    messages.push({ role: message.sender === "human" ? "user" : "assistant", text: cut(text, LIMITS.text), created_at: time(message.created_at), ...(files.length ? { files } : {}) });
  }
  return finish(str(raw.uuid), str(raw.name), time(raw.created_at), time(raw.updated_at), messages);
}

/** The nodes of the branch ChatGPT last showed, oldest first. */
function branch(mapping: Raw, current: unknown): Raw[] {
  let at = typeof current === "string" && isObject(mapping[current]) ? current : null;
  if (!at) {
    let newest = -Infinity;
    for (const [id, node] of Object.entries(mapping)) {
      if (!isObject(node) || (Array.isArray(node.children) && node.children.length)) continue;
      const made = Number((node.message as Raw | undefined)?.create_time) || 0;
      if (made > newest) { newest = made; at = id; }
    }
  }
  const seen = new Set<string>();
  const path: Raw[] = [];
  while (at && !seen.has(at) && isObject(mapping[at])) {
    seen.add(at);
    path.push(mapping[at]);
    at = typeof mapping[at].parent === "string" ? mapping[at].parent : null;
  }
  return path.reverse();
}

const CITATIONS = /\uE200[^\uE201]*\uE201/g;

export function chatgptConversation(raw: Raw): ImportedConversation | null {
  const messages: ImportedMessage[] = [];
  for (const node of isObject(raw.mapping) ? branch(raw.mapping, raw.current_node) : []) {
    const message = node.message;
    if (!isObject(message)) continue;
    const role = message.author?.role;
    if ((role !== "user" && role !== "assistant") || message.metadata?.is_visually_hidden_from_conversation) continue;
    if (str(message.recipient) && message.recipient !== "all") continue;
    const content = isObject(message.content) ? message.content : {};
    let text = "";
    if (content.content_type === "text" || content.content_type === "multimodal_text") text = (Array.isArray(content.parts) ? content.parts : []).filter((part: unknown) => typeof part === "string" && part).join("\n\n");
    else if (content.content_type === "code" && str(content.text)) text = `\`\`\`\n${content.text}\n\`\`\``;
    else continue;
    text = text.replace(CITATIONS, "");
    if (!text.trim()) continue;
    messages.push({ role, text: cut(text, LIMITS.text), created_at: time(message.create_time) });
  }
  return finish(str(raw.conversation_id) || str(raw.id), str(raw.title), time(raw.create_time), time(raw.update_time), messages, raw.is_archived === true);
}

/** `shortened`: something in it was longer than the server takes and was cut. */
export interface Read { source: ImportSource; conversation: ImportedConversation; shortened: boolean }

/**
 * Every conversation of the export, one at a time. `keep` leaves out those nobody asked for before they are
 * converted. What holds no message the chat can take is left out.
 */
export async function* readExport(file: Blob, keep?: (key: string) => boolean): AsyncGenerator<Read> {
  let source: ImportSource | null = null;
  for (const open of await conversationSources(file)) {
    for await (const element of arrayElements(await open())) {
      let raw: unknown;
      try { raw = JSON.parse(element); } catch { throw new ImportError("This file is damaged: it is not valid JSON."); }
      if (!isObject(raw)) continue;
      const kind: ImportSource | null = isObject(raw.mapping) ? "chatgpt" : Array.isArray(raw.chat_messages) ? "claude" : null;
      if (!kind || (source && kind !== source)) continue;
      source = kind;
      if (keep && !keep(str(kind === "claude" ? raw.uuid : raw.conversation_id || raw.id))) continue;
      shortened = false;
      const conversation = kind === "claude" ? claudeConversation(raw) : chatgptConversation(raw);
      if (conversation) yield { source: kind, conversation, shortened };
    }
  }
  if (!source) throw new ImportError("No conversations of claude.ai or ChatGPT were found in this file.");
}

/** Parts the server takes: at most 100 conversations and 30 MB. One that alone is larger goes to `tooLarge`. */
export async function* parts(
  items: AsyncIterable<ImportedConversation>, tooLarge: (conversation: ImportedConversation) => void, limits = LIMITS,
): AsyncGenerator<ImportedConversation[]> {
  const encoder = new TextEncoder();
  let part: ImportedConversation[] = [], size = 0;
  for await (const conversation of items) {
    const bytes = encoder.encode(JSON.stringify(conversation)).length + 1;
    if (bytes > limits.bytes) { tooLarge(conversation); continue; }
    if (part.length && (part.length >= limits.conversations || size + bytes > limits.bytes)) { yield part; part = []; size = 0; }
    part.push(conversation);
    size += bytes;
  }
  if (part.length) yield part;
}
