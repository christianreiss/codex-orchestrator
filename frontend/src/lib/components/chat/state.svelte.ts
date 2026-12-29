/** What the chat keeps beside the server while the console is open: the phone's pane, and files not yet sent. */
import type { Action, FileRef } from "#lib/api/chat.ts";

/** What the server answered to a click on a card, until the conversation is read again. */
export const decisions = $state<Record<string, Action>>({});

export const chatUi = $state({
  /** The list over the conversation: the page itself on a phone, a sheet beside the folded sidebar. */
  list: false,
  /** What the list shows. It outlives the list, which comes and goes with the sidebar. */
  search: "",
  archived: false,
  memory: false,
  /** The dialog of the first use of speaking. */
  voiceSetup: false,
  /** The document that is being given to an agent: the version that was on screen at the click. */
  handover: null as { conversation: string; id: string; version: number; title: string } | null,
  /** A card to scroll to once the conversation shows it. */
  reveal: null as string | null,
  /** The list of a conversation's documents and files. */
  files: false,
  preview: null as FileRef | null,
  /** The document beside the conversation; `version` null follows the newest. */
  document: null as { conversation: string; id: string; version: number | null } | null,
  /** The card that opened the panel: it gets the keyboard back. */
  opener: null as HTMLElement | null,
  /** The panel holds text that is not saved. */
  unsaved: false,
});
/** Documents the panel has opened by itself once, or the user has closed: they do not open by themselves again. */
export const offered = new Set<string>();

export interface Attachment { key: string; name: string; type: string; size: number; state: "uploading" | "ready" | "failed"; file?: FileRef; error?: string; source?: File }
/** Unsent files per conversation ("new" before the first message). */
export const attachments = $state<Record<string, Attachment[]>>({});
