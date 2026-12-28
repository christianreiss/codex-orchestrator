/**
 * Search through everything a user has written and been told. Messages are
 * sealed, so a search opens them, newest conversations first, and stops when it
 * has enough. It gives way to other work between batches.
 */
import { setImmediate as breathe } from 'node:timers/promises';
import { inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatMessages } from '../../db/schema.js';
import type { Keyring } from '../../security/keyring.js';
import { textOf, type MessageBody, type SearchResult } from './contracts.js';
import { unseal } from './sealed.js';

const BATCH = 25, SECONDS = 15, AROUND = 140;

/** Compared without case and accents. Keeps every character's place, so an excerpt can be cut from the original. */
export const folded = (text: string) => [...text.toLowerCase()].map((char) => (char.length === 1 ? (char.normalize('NFD')[0] ?? char) : char)).join('');
export const wordsOf = (query: string) => [...new Set(folded(query).split(/[^\p{L}\p{N}._@-]+/u).filter((word) => word.length > 1))].slice(0, 8);

/** Where all words stand in a text, as an excerpt; null when one is missing. */
export function excerpt(text: string, words: readonly string[], around = AROUND): string | null {
  const plain = folded(text), places = words.map((word) => plain.indexOf(word));
  if (!words.length || places.some((at) => at < 0)) return null;
  const at = Math.min(...places), from = Math.max(0, at - around), to = Math.min(text.length, at + around * 2);
  return `${from ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}`;
}

export async function searchMessages(
  db: Database, keyring: Keyring, conversations: readonly string[], query: string, limit: number, around = AROUND,
): Promise<{ hits: SearchResult[]; complete: boolean }> {
  const words = wordsOf(query), hits: SearchResult[] = [], end = Date.now() + SECONDS * 1000;
  if (!words.length) return { hits, complete: true };
  for (let at = 0; at < conversations.length; at += BATCH) {
    if (Date.now() > end) return { hits, complete: false };
    const batch = conversations.slice(at, at + BATCH);
    const rows = await db.select({ id: chatMessages.id, conversationId: chatMessages.conversationId, role: chatMessages.role, createdAt: chatMessages.createdAt, bodyEnc: chatMessages.bodyEnc }).from(chatMessages).where(inArray(chatMessages.conversationId, batch));
    const found = new Map<string, SearchResult>();
    for (const [index, row] of rows.entries()) {
      if (index % 50 === 49) await breathe();
      const text = excerpt(textOf(unseal<MessageBody>(row.bodyEnc, keyring).parts), words, around);
      const known = found.get(row.conversationId);
      // One hit per conversation, the newest.
      if (text && (!known || known.created_at < row.createdAt)) found.set(row.conversationId, { conversation_id: row.conversationId, message_id: row.id, role: row.role as SearchResult['role'], created_at: row.createdAt, title: '', excerpt: text });
    }
    for (const id of batch) {
      const hit = found.get(id);
      if (hit) hits.push(hit);
      if (hits.length >= limit) return { hits, complete: false };
    }
    await breathe();
  }
  return { hits, complete: true };
}
