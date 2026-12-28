/** What the page and the reading worker say to each other. */
import type { ImportedConversation, ImportSource } from "../api/chat.ts";

export interface Found { source: ImportSource; key: string; title: string; created_at: string; messages: number }
export type ToReader = { type: "scan"; file: Blob } | { type: "send"; file: Blob; keys: string[]; project: string | null } | { type: "next" };
export type FromReader =
  | { type: "found"; items: Found[] }
  | { type: "scanned" }
  | { type: "part"; conversations: ImportedConversation[] }
  | { type: "sent"; tooLarge: number; shortened: number }
  | { type: "failed"; message: string };
