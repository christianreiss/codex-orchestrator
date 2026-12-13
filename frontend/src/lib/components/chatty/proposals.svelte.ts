/**
 * State of the change cards that Chatty's action buttons open, keyed by the
 * signed proposal. The panel (Chatty.svelte) owns one instance, so minimizing
 * the panel unmounts the cards but keeps whether they are open, what the
 * server check returned, the receipt and the typed name (INT-3).
 */
import type { ChattyProposalCheck } from "#lib/api/chatty.ts";
import type { CardState } from "./presentation";

export type Verified = Extract<ChattyProposalCheck, { available: true }>;
/** `check_failed`: the server check itself did not answer (network, 5xx); the suggestion may still be fine. */
export type ProposalCardState = CardState | "check_failed";
export interface ProposalCard {
  open: boolean;
  checked: Verified | null;
  cardState: ProposalCardState;
  busy: boolean;
  error: string | null;
  summary: string[];
  receiptAt: string | null;
  drafts: { typed: string; note: string; declining: boolean };
}

export class ProposalCards {
  cards = $state<Record<string, ProposalCard>>({});

  get(proposal: string): ProposalCard {
    return (this.cards[proposal] ??= {
      open: false, checked: null, cardState: "checking", busy: false, error: null, summary: [], receiptAt: null,
      drafts: { typed: "", note: "", declining: false },
    });
  }
  isOpen(proposal: string) { return !!this.cards[proposal]?.open; }
  open(proposal: string) { this.get(proposal).open = true; }
  /** Folds a card. One that was never carried out checks afresh when it is opened again; a receipt stays. */
  close(proposal: string) {
    const card = this.cards[proposal];
    if (!card) return;
    card.open = false;
    if (["pending", "check_failed", "closed"].includes(card.cardState) && !card.busy) { card.cardState = "checking"; card.checked = null; card.error = null; }
  }
  clear() { this.cards = {}; }
}
