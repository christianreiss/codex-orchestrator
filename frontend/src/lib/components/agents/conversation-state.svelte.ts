/**
 * Per-workspace conversation state for direct agent chats: drafts, uploads,
 * reply targets, unconfirmed sends and the one `submit` path.
 *
 * Created once by the conversation host during component init (the send mutation
 * needs the query client), so drafts survive deselection, room selection and
 * the Chats/Graph switch, and `DraftGuard` can read them. `submit` takes the
 * target row, so a caller can answer a row that is not the open conversation.
 */
import { toast } from "svelte-sonner";
import { sendMutation, type AgentSessionRow } from "#lib/api/agentSessions.ts";
import { approvePlanMutation, daemonResumeMutation } from "#lib/api/hostDaemons.ts";
import type { DaemonLink } from "#lib/agents/daemon.ts";
import { canAnswerText, sendability } from "#lib/agents/liveness.ts";
import type { UploadItem } from "#lib/portal/chat-files.ts";
import { refusal, refusedOnArrival } from "./conversation-gate";
import { agentName } from "./session-text";

export type SendMetadata = { attachments?: string[]; reply_to?: number; choice_value?: string };
/** One send as the server saw it; a retry of unchanged text reuses it. */
export type SendIntent = { content: string; prompt: { id: string; version: number } | null; metadata: SendMetadata; actor: string };

/**
 * The browser's own knowledge of the newest send in a conversation (PLAN §1.2:
 * no outbox, only "sending" and "not sent"). The text stays in the composer
 * until the server confirms it; a choice answer carries its value here.
 */
export type LocalLine =
  | { kind: "sending"; choice?: string }
  /** The server refused it, or recorded it as undeliverable. */
  | { kind: "not_sent"; text: string; choice?: string }
  /** The response was lost; sending the same text again retries the same request. */
  | { kind: "unconfirmed"; choice?: string }
  /** Discarded by the operator; Undo restores what was cleared. */
  | { kind: "discarded"; draft: string; uploads: UploadItem[]; replyTo: number | undefined; failed: SendIntent | undefined; unconfirmed: boolean };

export type ConversationStateOptions = {
  /** Whether the operator may send to this row now: permissions and the conversation gate (never transport staleness). */
  canSend: (target: AgentSessionRow) => boolean;
  /** The signed-in operator; an unconfirmed send is only retried by the same actor. */
  actor: () => string;
  /** The row's daemon link (one join for list and conversation), or null. */
  daemon: (target: AgentSessionRow) => DaemonLink | null;
};

export class ConversationState {
  drafts = $state<Record<string, string>>({});
  uploads = $state<Record<string, UploadItem[]>>({});
  replyTargets = $state<Record<string, number | undefined>>({});
  failedSends = $state<Record<string, SendIntent>>({});
  /** The local state of the newest send per conversation. */
  local = $state<Record<string, LocalLine | undefined>>({});
  /** The session info panel stays open across selections, as before the split. */
  detailsOpen = $state(false);
  /** Timeline follow state; selecting a conversation resets it with `resetScroll`. */
  atBottom = $state(true);
  missed = $state(0);

  /** Plan approvals in flight or refused, per daemon session id. */
  approvals = $state<Record<string, { state: "pending" } | { state: "failed"; message: string }>>({});

  readonly #options: ConversationStateOptions;
  readonly #send;
  readonly #resume;
  readonly #approve;
  /**
   * Requests in flight, counted here rather than read from the mutation
   * store: a store read outside a reactive context (the list answering a row
   * whose conversation is closed) is a one-off snapshot, so `isPending` could
   * stay true after the request settled.
   */
  #pending = $state(0);

  constructor(options: ConversationStateOptions) {
    this.#options = options;
    // Failures are shown beside the composer (INT-5), never only as a toast.
    this.#send = sendMutation();
    this.#resume = daemonResumeMutation();
    this.#approve = approvePlanMutation();
  }

  get sending() { return this.#pending > 0; }

  /**
   * The message goes to the daemon (wake a sleeping conversation, restart an
   * ended one) rather than the Portal session. An open question is always
   * answered through the Portal answer route: the server delivers it to a live
   * agent and, for a sleeping daemon conversation, wakes it with the answer.
   */
  resumes(target: AgentSessionRow): DaemonLink | null {
    const link = this.#options.daemon(target);
    if (!link || target.pending_prompt) return null;
    const value = sendability(target, link);
    return value === "wakes" || value === "restarts" ? link : null;
  }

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

  #setLocal(id: string, line: LocalLine | undefined) { this.local = { ...this.local, [id]: line }; }

  #forget(id: string) { const retained = { ...this.failedSends }; delete retained[id]; this.failedSends = retained; }

  /** Clear the unsent draft, uploads and unconfirmed intent; the line offers Undo. A choice goes alone: the composer holds another message. */
  discard(id: string) {
    const line = this.local[id];
    const failed = this.failedSends[id];
    this.#forget(id);
    if ((line?.kind === "not_sent" || line?.kind === "unconfirmed") && line.choice) return this.#setLocal(id, undefined);
    this.#setLocal(id, { kind: "discarded", draft: this.draft(id), uploads: this.uploads[id] ?? [], replyTo: this.replyTargets[id], failed, unconfirmed: line?.kind === "unconfirmed" });
    this.drafts = { ...this.drafts, [id]: "" };
    this.uploads = { ...this.uploads, [id]: [] };
    this.replyTargets = { ...this.replyTargets, [id]: undefined };
  }

  /** Restore what Discard cleared, unless the operator has written something new since. */
  undoDiscard(id: string) {
    const line = this.local[id];
    if (line?.kind !== "discarded") return;
    if (!this.draft(id).trim()) this.drafts = { ...this.drafts, [id]: line.draft };
    if (!(this.uploads[id] ?? []).length) this.uploads = { ...this.uploads, [id]: line.uploads };
    if (this.replyTargets[id] === undefined) this.replyTargets = { ...this.replyTargets, [id]: line.replyTo };
    if (line.failed) this.failedSends = { ...this.failedSends, [id]: line.failed };
    this.#setLocal(id, line.unconfirmed ? { kind: "unconfirmed" } : undefined);
  }

  /** Hide the "Discarded · Undo" line. */
  dismiss(id: string) { if (this.local[id]?.kind === "discarded") this.#setLocal(id, undefined); }

  async submit(target: AgentSessionRow | null, text: string, currentQuestion = false): Promise<boolean> {
    if (!target || this.sending || !this.#options.canSend(target)) return false;
    const link = this.resumes(target);
    if (link) return this.#run(() => this.#resumeDaemon(target.id, link, text));
    return this.#run(() => this.#submit(target, text, currentQuestion));
  }

  async #run(work: () => Promise<boolean>): Promise<boolean> {
    this.#pending++;
    try { return await work(); } finally { this.#pending--; }
  }

  /** The resume body is only the instruction: attachments and reply targets cannot travel with it. */
  async #resumeDaemon(id: string, link: DaemonLink, text: string): Promise<boolean> {
    const prompt = text.trim();
    if (!prompt) return false;
    this.#setLocal(id, { kind: "sending" });
    try {
      await this.#resume.mutateAsync({ id: link.remote.id, prompt });
      this.#setLocal(id, undefined);
      if ((this.drafts[id] ?? "").trim() === prompt) this.drafts = { ...this.drafts, [id]: "" };
      return true;
    } catch (error) {
      const text = refusal(error);
      this.#setLocal(id, text ? { kind: "not_sent", text } : { kind: "unconfirmed" });
      return false;
    }
  }

  /** Approve a plan-mode daemon session (the decision bar's "Approve plan"). */
  async approvePlan(target: AgentSessionRow, link: DaemonLink): Promise<boolean> {
    const id = link.remote.id;
    if (this.approvals[id]?.state === "pending") return false;
    const open = target.pending_prompt;
    const prompt = open && !link.standIn
      ? { id: open.id, version: open.version, choice: open.answer_mode !== "text" && Boolean(open.choices?.some((choice) => choice.value === "approve")) }
      : undefined;
    this.approvals = { ...this.approvals, [id]: { state: "pending" } };
    try {
      await this.#approve.mutateAsync({ id, agent: prompt ? target.id : undefined, prompt });
      const next = { ...this.approvals }; delete next[id]; this.approvals = next;
      return true;
    } catch (error) {
      this.approvals = { ...this.approvals, [id]: { state: "failed", message: `${error instanceof Error ? error.message : "The approval was not confirmed."} Retry sends the same request.` } };
      return false;
    }
  }

  /** With `currentQuestion`, `text` is a choice of the open question: an answer of its own, sent without what waits in the composer. */
  async #submit(target: AgentSessionRow, text: string, currentQuestion: boolean): Promise<boolean> {
    // A busy agent holds a plain message and the server delivers it as the answer to the open question.
    const asMessage = canAnswerText(target, this.#options.daemon(target), target.pending_prompt?.answer_mode) && !currentQuestion;
    const { id } = target;
    const prompt = asMessage ? null : target.pending_prompt;
    const actor = this.#options.actor();
    const items = currentQuestion ? [] : (this.uploads[id] ?? []);
    if (items.some(i => i.state !== 'ready')) { toast.warning('Finish or remove pending uploads before sending.'); return false; }
    if (!text.trim() && !items.length) return false;
    const metadata = { attachments: items.map(i => i.id), reply_to: currentQuestion ? undefined : this.replyTargets[id], choice_value: currentQuestion ? text : undefined };
    const previous = this.failedSends[id];
    // A lost answer response may be followed by pending_prompt=null. Retrying
    // unchanged composer text must not turn the original answer into a message.
    const intent = (!prompt || prompt.id === previous?.prompt?.id) && previous?.actor === actor && previous.content === text.trim() && JSON.stringify({ ...metadata, choice_value: undefined }) === JSON.stringify({ ...previous.metadata, choice_value: undefined })
      ? previous : { content: text.trim(), prompt: prompt ? { id: prompt.id, version: prompt.version } : null, metadata, actor };
    const choice = currentQuestion ? text : undefined;
    this.#setLocal(id, { kind: "sending", choice });
    try {
      const result = await this.#send.mutateAsync({ id, content: intent.content, prompt: intent.prompt, metadata: intent.metadata });
      // A choice that went through leaves a typed message whose own answer was lost to its retry.
      if (!currentQuestion || intent === previous) this.#forget(id);
      const refused = refusedOnArrival(result, agentName(target), Date.now());
      if (refused) {
        this.#setLocal(id, { kind: "not_sent", text: refused, choice });
        return false;
      }
      this.#setLocal(id, undefined);
      // Only what was sent goes: edits made while it was in flight stay, and so does everything a choice did not take.
      if ((this.drafts[id] ?? "").trim() === text.trim()) this.drafts = { ...this.drafts, [id]: "" };
      this.uploads = { ...this.uploads, [id]: (this.uploads[id] ?? []).filter((item) => !metadata.attachments.includes(item.id)) };
      if (this.replyTargets[id] === metadata.reply_to) this.replyTargets = { ...this.replyTargets, [id]: undefined };
      return true;
    } catch (error) {
      // A later denial cannot prove an earlier ambiguous attempt was rejected.
      // Keep the original answer intent until success or an explicitly new send.
      this.failedSends = { ...this.failedSends, [id]: intent };
      const text = refusal(error);
      this.#setLocal(id, text ? { kind: "not_sent", text, choice } : { kind: "unconfirmed", choice });
      return false;
    }
  }
}

export function createConversationState(options: ConversationStateOptions) {
  return new ConversationState(options);
}
