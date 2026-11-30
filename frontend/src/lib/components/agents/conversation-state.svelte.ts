/**
 * Per-workspace conversation state for direct agent chats: drafts, uploads,
 * reply targets, unconfirmed sends and the one `submit` path.
 *
 * Created once by `AgentsWorkspace` during component init (the send mutation
 * needs the query client), so drafts survive deselection, room selection and
 * the agents/remote switch, and `DraftGuard` can read them. `submit` takes the
 * target row, so a caller can answer a row that is not the open conversation.
 */
import { fromStore } from "svelte/store";
import { toast } from "svelte-sonner";
import { sendMutation, type AgentSessionRow } from "$lib/api/agentSessions";
import type { UploadItem } from "$lib/portal/chat-files";

export type SendMetadata = { attachments?: string[]; reply_to?: number; choice_value?: string };
/** One send as the server saw it; a retry of unchanged text reuses it. */
export type SendIntent = { content: string; prompt: { id: string; version: number } | null; metadata: SendMetadata; actor: string };

export type ConversationStateOptions = {
  /** Whether the operator may send to this row now: permissions, fresh status and presence. */
  canSend: (target: AgentSessionRow) => boolean;
  /** The signed-in operator; an unconfirmed send is only retried by the same actor. */
  actor: () => string;
};

/** A send or close the server recorded but could not deliver. */
export function deliveryFailed(result: unknown) {
  return typeof result === "object" && result !== null && "status" in result
    && (result.status === "canceled" || result.status === "dead");
}

export class ConversationState {
  drafts = $state<Record<string, string>>({});
  uploads = $state<Record<string, UploadItem[]>>({});
  replyTargets = $state<Record<string, number | undefined>>({});
  failedSends = $state<Record<string, SendIntent>>({});
  /** The session info panel stays open across selections, as before the split. */
  detailsOpen = $state(false);
  /** Timeline follow state; selecting a conversation resets it with `resetScroll`. */
  atBottom = $state(true);
  missed = $state(0);

  readonly #options: ConversationStateOptions;
  readonly #send;

  constructor(options: ConversationStateOptions) {
    this.#options = options;
    this.#send = fromStore(sendMutation({ onError: (error) => toast.error(error.message) }));
  }

  get sending() { return this.#send.current.isPending; }

  /** Unsent text or uploads in any direct conversation. */
  get dirty() {
    return Object.values(this.drafts).some((draft) => draft.trim().length > 0) || Object.values(this.uploads).some((items) => items.length > 0);
  }

  draft(id: string) { return this.drafts[id] ?? ""; }
  setDraft(id: string, text: string) { this.drafts = { ...this.drafts, [id]: text }; }
  setUploads(id: string, items: UploadItem[]) { this.uploads = { ...this.uploads, [id]: items }; }
  setReplyTarget(id: string, cursor: number | undefined) { this.replyTargets = { ...this.replyTargets, [id]: cursor }; }

  /** The composer text repeats a send whose outcome is unknown. */
  retrying(id: string) {
    const failed = this.failedSends[id];
    return failed?.content === this.draft(id).trim() && failed?.actor === this.#options.actor();
  }

  resetScroll() { this.atBottom = true; this.missed = 0; }

  async submit(target: AgentSessionRow | null, text: string, currentQuestion = false): Promise<boolean> {
    if (!target || this.sending || !this.#options.canSend(target)) return false;
    const { id, pending_prompt: prompt } = target;
    const actor = this.#options.actor();
    const items = this.uploads[id] ?? [];
    if (items.some(i => i.state !== 'ready')) { toast.warning('Finish or remove pending uploads before sending.'); return false; }
    if (!text.trim() && !items.length) return false;
    const metadata = { attachments: items.map(i => i.id), reply_to: this.replyTargets[id], choice_value: currentQuestion ? text : undefined };
    const previous = this.failedSends[id];
    // A lost answer response may be followed by pending_prompt=null. Retrying
    // unchanged composer text must not turn the original answer into a message.
    const intent = (!prompt || prompt.id === previous?.prompt?.id) && previous?.actor === actor && previous.content === text.trim() && JSON.stringify({ ...metadata, choice_value: undefined }) === JSON.stringify({ ...previous.metadata, choice_value: undefined })
      ? previous : { content: text.trim(), prompt: prompt ? { id: prompt.id, version: prompt.version } : null, metadata, actor };
    try {
      const result = await this.#send.current.mutateAsync({ id, content: intent.content, prompt: intent.prompt, metadata: intent.metadata });
      const retained = { ...this.failedSends }; delete retained[id]; this.failedSends = retained;
      if (deliveryFailed(result)) {
        toast.warning("This instruction was not delivered. Your draft is kept.");
        return false;
      }
      // Preserve any edits made while this request was in flight.
      if ((this.drafts[id] ?? "").trim() === text.trim()) this.drafts = { ...this.drafts, [id]: "" };
      this.uploads = { ...this.uploads, [id]: [] }; this.replyTargets = { ...this.replyTargets, [id]: undefined };
      return true;
    } catch {
      // A later denial cannot prove an earlier ambiguous attempt was rejected.
      // Keep the original answer intent until success or an explicitly new send.
      this.failedSends = { ...this.failedSends, [id]: intent };
      return false;
    }
  }
}

export function createConversationState(options: ConversationStateOptions) {
  return new ConversationState(options);
}
