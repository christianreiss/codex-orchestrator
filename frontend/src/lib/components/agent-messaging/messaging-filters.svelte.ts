/** What the Messaging page shows, kept in its address: the view, one search for all of them, and each view's filters. Construct during component init. */
import type { AgentMessageStatus } from "#lib/api/agentMessaging.ts";
import { resolve } from "$app/paths";
import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
import { DELIVERY_FILTERS } from "./messaging-words";

export const VIEWS = [
  { value: "conversations", label: "Conversations" },
  { value: "deliveries", label: "Deliveries" },
  { value: "addresses", label: "Addresses" },
  { value: "groups", label: "Groups" },
] as const;
export type MessagingView = (typeof VIEWS)[number]["value"];
export const CONVERSATION_STATES = [{ value: "all", label: "All" }, { value: "open", label: "Open" }, { value: "canceled", label: "Canceled" }] as const;
type ConversationState = (typeof CONVERSATION_STATES)[number]["value"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** How many rows the server is asked for; "Show more" takes the next one. */
const LIMITS = [50, 100, 250, 500];
const DEFAULTS = { view: "conversations", participant: "", conversation_status: "all", message_status: "all", needs: "", conversation_id: "", message_id: "", group: "", service: "", limit: "100" };
/** An address can carry anything; an unknown value counts as the default. */
const known = <T extends string>(options: readonly { value: T }[], value: string, fallback: T): T => options.find((option) => option.value === value)?.value ?? fallback;

export class MessagingFilters {
  readonly #url = new UrlFilters({ ...DEFAULTS });
  /** The search once typing pauses: what the server is asked. */
  participant = $state("");

  constructor() {
    this.participant = this.#url.values.participant.trim();
    $effect(() => {
      const next = this.search.trim();
      const timer = setTimeout(() => (this.participant = next), 300);
      return () => clearTimeout(timer);
    });
  }

  get view(): MessagingView { return known(VIEWS, this.#url.values.view, "conversations"); }
  /** The address of a view; the search and every filter go with it. */
  href(view: MessagingView): string {
    const query = new URLSearchParams(Object.entries({ ...this.#url.values, view }).filter(([key, value]) => value !== DEFAULTS[key as keyof typeof DEFAULTS]));
    return resolve("agent-messaging") + (query.size ? `?${query}` : "");
  }
  get search() { return this.#url.values.participant; }
  set search(next: string) { this.#url.values.participant = next; }
  get includeService() { return this.#url.values.service === "1"; }
  set includeService(next: boolean) { this.#url.values.service = next ? "1" : ""; }

  get conversationState(): ConversationState { return known(CONVERSATION_STATES, this.#url.values.conversation_status, "all"); }
  set conversationState(next: ConversationState) { this.#url.values.conversation_status = next; }

  /** The delivery state, or `fresh_start` for the work that waits for an operator's approval. */
  get delivery() { return this.needs ?? known(DELIVERY_FILTERS, this.#url.values.message_status, "all"); }
  set delivery(next: string) { Object.assign(this.#url.values, { needs: next === "fresh_start" ? next : "", message_status: next === "fresh_start" ? "all" : next }); }
  get needs() { return this.#url.values.needs === "fresh_start" ? ("fresh_start" as const) : undefined; }
  get messageStatus() { return this.delivery === "all" || this.needs ? undefined : (this.delivery as AgentMessageStatus); }

  get conversationId() { return this.#url.values.conversation_id; }
  set conversationId(next: string) { this.#url.values.conversation_id = next; }
  get validConversationId() { const id = this.conversationId.trim(); return UUID.test(id) ? id : undefined; }
  get conversationIdValid() { return this.conversationId.trim() === "" || this.validConversationId !== undefined; }
  get messageId() { return this.#url.values.message_id || undefined; }

  /** The followed thing whose sheet is open: a group's short name, or a topic such as `agent:…`. */
  get group() { return this.#url.values.group; }
  set group(next: string) { this.#url.values.group = next; }

  get limit() { const limit = Number(this.#url.values.limit); return LIMITS.includes(limit) ? limit : 100; }
  get canShowMore() { return this.limit < LIMITS.at(-1)!; }
  showMore() { this.#url.values.limit = String(LIMITS.find((limit) => limit > this.limit) ?? this.limit); }

  /** How many filters behind the Filter button narrow the open view. */
  get active() {
    const { view } = this;
    if (view === "conversations") return Number(this.conversationState !== "all") + Number(this.includeService);
    if (view === "deliveries") return Number(this.delivery !== "all") + Number(this.conversationId.trim() !== "") + Number(!!this.messageId) + Number(this.includeService);
    return 0;
  }
  /** Something keeps rows out of the list; the server's own messages only add some. */
  get narrowed() { return this.search.trim() !== "" || this.active > Number(this.includeService); }
  clear() { Object.assign(this.#url.values, { ...DEFAULTS, view: this.view, group: this.group }); }
  /** The deliveries, all of them or those of one conversation. */
  openDeliveries(conversationId = "") { Object.assign(this.#url.values, { ...DEFAULTS, view: "deliveries", conversation_id: conversationId }); }
}
