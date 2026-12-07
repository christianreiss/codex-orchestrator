import { ConflictError } from '../../http/errors.js';
import { PEER_BATCH_MAX_BYTES } from './peer-batch.js';

// MCP embeds the response both as structured content and as escaped JSON text.
// Bound the whole page, including its caller-provided metadata, with headroom
// below the wrapper's 2 MiB transport limit.
export function readMessagePage<Row, Message>(
  rows: Row[],
  project: (row: Row) => Message,
  envelope: Record<string, unknown>,
): { messages: Message[]; count: number } {
  const messages: Message[] = [];
  let bytes = Buffer.byteLength(JSON.stringify({ ...envelope, messages }));
  for (const row of rows) {
    const message = project(row);
    const size = Buffer.byteLength(JSON.stringify(message)) + 1;
    // Reserve growth of the final cursor; maximum-sized legal bodies fit alone
    // even when every character needs a six-byte JSON escape.
    if (bytes + size + 32 > 512 * 1024) {
      if (!messages.length)
        throw new ConflictError('Message exceeds response limit', 'agent_messaging_message_too_large');
      break;
    }
    messages.push(message);
    bytes += size;
  }
  return { messages, count: messages.length };
}

// Go's encoding/json adds six-byte escapes for these characters in the MCP text block.
function digestJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, '\\u0000'));
}

export function readDigestPage<Row extends { id: string; dispatchOrder: number }>(
  digestId: string,
  members: Row[],
  limit: number,
  project: (row: Row) => Record<string, unknown>,
) {
  const messages: Record<string, unknown>[] = [];
  let nextAfter: number | null = null;
  let usedBytes = 0;
  for (const [index, row] of members.slice(0, limit).entries()) {
    const cursor = index + 1 < members.length ? row.dispatchOrder : null;
    const capacity = PEER_BATCH_MAX_BYTES
      - digestJsonBytes({ digest_id: digestId, messages: [], next_after: cursor });
    let message = project(row);
    let bytes = digestJsonBytes(message);
    if (bytes > capacity) {
      message = {
        id: row.id,
        content_omitted: true,
        read_original: { tool: 'agent_message_get', arguments: { message_id: row.id } },
      };
      bytes = digestJsonBytes(message);
    }
    if (usedBytes + bytes > capacity) break;
    messages.push(message);
    usedBytes += bytes + 1; // Comma before the next entry.
    nextAfter = cursor;
  }
  return { digest_id: digestId, messages, next_after: nextAfter };
}
