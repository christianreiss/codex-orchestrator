/**
 * The unsaved edits of one card: what differs from the card as it was loaded, and the save that carries
 * the revision it was loaded with. A background refresh never replaces a draft. Somebody else's change in
 * between is a conflict the operator answers ("Show their version", "Keep mine"); nothing merges silently.
 */
import { SvelteSet } from "svelte/reactivity";
import { runBoardWrite, type CardDetail } from "#lib/api/board.ts";
import { CARD_FIELDS, changedFields, conflictOf, fieldErrorMap, newRequestId, refusalSentence } from "./board-model.ts";

type Host = {
  slug: () => string;
  /** Due dates' companions, dependencies and a blocked reason, exist on free boards only. */
  free: () => boolean;
  nameOf: (id: string) => string;
  /** The server took the change. */
  onSaved: (update: Partial<CardDetail>) => void;
  /** Read the card again. */
  reread: () => Promise<CardDetail | null>;
};

const pad = (n: number) => String(n).padStart(2, "0");
/** An instant as a `datetime-local` input takes it, in the operator's own time. */
function toLocalInput(iso: string | null): string {
  const at = iso ? new Date(iso) : null;
  if (!at || !Number.isFinite(at.getTime())) return "";
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}
const numbers = (list: readonly number[]) => list.map((n) => `#${n}`).join(", ");

export class CardDraft {
  values = $state<Record<string, string>>({});
  labels = $state("");
  due = $state("");
  dependsOn = $state("");
  blocked = $state("");
  /** The parts open for editing: a text by its field name, or "facts". */
  readonly editing = new SvelteSet<string>();
  busy = $state(false);
  saved = $state(false);
  error = $state<string | null>(null);
  errors = $state<Record<string, string>>({});
  conflict = $state<ReturnType<typeof conflictOf>>(null);

  /** The card as the fields were filled: a save sends only what differs from it. */
  #base = $state.raw<CardDetail | null>(null);
  #revision = $state(0);
  /** One id per intent, kept while the server has not answered it. */
  #requestId: string | null = null;
  #host: Host;

  readonly editable = $derived(new Set(this.#base?.permissions.editable_fields ?? []));
  readonly manages = $derived(this.#base?.permissions.can_manage_labels ?? false);
  readonly patch = $derived.by(() => {
    const base = this.#base;
    if (!base) return {};
    const out: Record<string, unknown> = changedFields(base as unknown as Record<string, unknown>, Object.fromEntries(Object.entries(this.values).filter(([key]) => this.editable.has(key))));
    if (this.manages) {
      const labels = this.labels.split(",").map((label) => label.trim()).filter(Boolean);
      if (labels.join(",") !== base.labels.join(",")) out.labels = labels;
      if (this.due !== toLocalInput(base.due_at)) out.due_at = this.due ? new Date(this.due).toISOString() : null;
      if (this.dependsOn.trim() !== numbers(base.depends_on)) out.depends_on = this.dependsOn.split(/[\s,]+/).filter(Boolean).map((part) => Number(part.replace(/^#/, "")));
      if (this.#host.free() && this.blocked !== (base.blocked_reason ?? "")) out.blocked_reason = this.blocked || null;
    }
    return out;
  });
  readonly dirty = $derived(Object.keys(this.patch).length > 0);

  constructor(host: Host) {
    this.#host = host;
  }

  #load(card: CardDetail): void {
    const from = card as unknown as Record<string, unknown>;
    this.values = Object.fromEntries(CARD_FIELDS.map(({ key }) => [key, from[key] == null ? "" : String(from[key])]));
    this.labels = card.labels.join(", ");
    this.due = toLocalInput(card.due_at);
    this.dependsOn = numbers(card.depends_on);
    this.blocked = card.blocked_reason ?? "";
    this.#base = card;
    this.#revision = card.revision;
  }
  #settle(): void {
    this.error = null;
    this.errors = {};
    this.conflict = null;
    this.#requestId = null;
  }

  /** The card on screen: another one replaces the draft, a newer state of the same one only while nothing is unsaved. */
  follow(card: CardDetail): void {
    if (this.#base?.id !== card.id) {
      this.clear();
      this.#load(card);
    } else if (!this.dirty && !this.conflict && card.revision !== this.#revision) this.#load(card);
  }
  /** No card any more. The guard asked before it went, so nothing typed is kept. */
  clear(): void {
    this.#base = null;
    this.#settle();
    this.editing.clear();
    this.saved = false;
  }
  undo(card: CardDetail): void {
    this.#load(card);
    this.#settle();
    this.editing.clear();
  }

  async save(): Promise<void> {
    const base = this.#base;
    if (!base || this.busy || !this.dirty) return;
    if (Array.isArray(this.patch.depends_on) && (this.patch.depends_on as number[]).some((n) => !Number.isInteger(n) || n <= 0)) {
      this.errors = { depends_on: "Card numbers, like #2, #3." };
      this.error = "Check the marked field.";
      this.editing.add("facts");
      return;
    }
    this.#requestId ??= newRequestId();
    this.busy = true;
    this.saved = false;
    const result = await runBoardWrite<CardDetail>("board_card_update", { slug: this.#host.slug(), card: base.id, expected_revision: this.#revision, patch: this.patch }, this.#requestId);
    this.busy = false;
    // The operator went on to another card meanwhile: this answer is not about that one.
    if (this.#base?.id !== base.id) return;
    if (result.ok) {
      this.undo({ ...base, ...result.value.result });
      this.saved = true;
      this.#host.onSaved(result.value.result);
      return;
    }
    this.conflict = conflictOf(result.error);
    this.errors = fieldErrorMap(result.error?.field_errors);
    this.error = this.conflict ? null : (refusalSentence(result.error, this.#host.nameOf) ?? result.message) + (result.uncertain ? " Try again: the change is not made twice." : "");
    if (!result.uncertain) this.#requestId = null;
  }

  async showTheirs(): Promise<void> {
    this.#settle();
    const fresh = await this.#host.reread();
    if (fresh) this.undo(fresh);
  }
  async keepMine(): Promise<void> {
    const current = this.conflict?.currentRevision;
    await this.#host.reread();
    if (current) this.#revision = current;
    this.#settle();
  }
}
