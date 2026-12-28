/**
 * Turns a run's result into MCP content.
 *
 * Neo hands bytes over as `{"$neo":"bytes","base64"}`, or as a blob to fetch
 * when they are large. A model cannot use either inside JSON, so pictures
 * become MCP images and every other file goes to the transfer pool; the result
 * names the picture or the transfer in its place.
 */
import type { NeoReply } from './neo-client.js';

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** A picture above this goes to the transfer pool: it has to fit into one MCP message on every engine. */
export const MAX_INLINE_IMAGE_BYTES = 1_500_000;
export const MAX_INLINE_IMAGES = 4;
/** A result nested deeper is kept as text; Neo itself stops at about 50. */
const MAX_DEPTH = 60;

export function sniffType(bytes: Buffer): { mime: string; ext: string; image: boolean } {
  const head = bytes.subarray(0, 12);
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png', image: true };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg', image: true };
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp', image: true };
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf', image: false };
  return { mime: 'application/octet-stream', ext: 'bin', image: false };
}

export interface ReplySinks {
  blob(id: string): Promise<Buffer>;
  /** Stores a file in the transfer pool; null when File Transfer is off. */
  store(name: string, mime: string, bytes: Buffer): Promise<{ transfer_id: string; expires_at: string } | null>;
}

function neoBytes(value: unknown): { base64: string } | { blob: string } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v['$neo'] === 'bytes' && typeof v['base64'] === 'string') return { base64: v['base64'] };
  if (v['$neo'] === 'blob' && typeof v['id'] === 'string') return { blob: v['id'] };
  return null;
}

/** Neo writes a string as a JSON literal. A snapshot of a page reads better, and costs less, with real line breaks. */
function plain(text: string, value: unknown): string {
  if (typeof value !== 'string') return text;
  const literal = JSON.stringify(value);
  return text.startsWith(literal) ? value + text.slice(literal.length) : text;
}

export async function replyContent(reply: NeoReply, sinks: ReplySinks): Promise<McpContent[]> {
  const images: McpContent[] = [];
  let files = 0;
  let replaced = false;

  const convert = async (value: unknown, depth: number): Promise<unknown> => {
    const source = neoBytes(value);
    if (source) {
      replaced = true;
      const bytes = 'base64' in source ? Buffer.from(source.base64, 'base64') : await sinks.blob(source.blob);
      const type = sniffType(bytes);
      if (type.image && bytes.length <= MAX_INLINE_IMAGE_BYTES && images.length < MAX_INLINE_IMAGES) {
        images.push({ type: 'image', data: bytes.toString('base64'), mimeType: type.mime });
        return `[image ${images.length}]`;
      }
      files += 1;
      const stored = await sinks.store(`browser-${files}.${type.ext}`, type.mime, bytes);
      return stored
        ? { ...stored, mime_type: type.mime, size_bytes: bytes.length }
        : `[${type.mime}, ${bytes.length} bytes, not returned: File Transfer is off]`;
    }
    if (depth >= MAX_DEPTH || !value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) out.push(await convert(item, depth + 1));
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = await convert(item, depth + 1);
    return out;
  };

  const value = await convert(reply.value, 0);
  if (!replaced) return reply.text.map((text) => ({ type: 'text' as const, text: plain(text, reply.value) }));
  // Neo's own text would repeat the bytes; the converted value takes its place.
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }, ...images];
}
