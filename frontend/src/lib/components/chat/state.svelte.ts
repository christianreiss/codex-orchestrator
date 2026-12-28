/** What the chat keeps beside the server while the console is open: the phone's pane, and files not yet sent. */
import type { FileRef } from "#lib/api/chat.ts";

export const chatUi = $state({ list: false, memory: false });

export interface Attachment { key: string; name: string; type: string; size: number; state: "uploading" | "ready" | "failed"; file?: FileRef; error?: string; source?: File }
/** Unsent files per conversation ("new" before the first message). */
export const attachments = $state<Record<string, Attachment[]>>({});
