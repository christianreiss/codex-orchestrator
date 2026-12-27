/** The draft of one Library document. Construct it while the component initialises: it follows the query the document is read with. */
import { untrack } from "svelte";
import { arrival, sameValue, type Stored } from "./arrival";

export class DocumentDraft<T extends object, Answer extends object = object> {
  draft = $state<T>({} as T);
  /** What the draft started from; null until the first answer. */
  base = $state.raw<Stored<T> | null>(null);
  /** What somebody else stored while this was being written. */
  theirs = $state.raw<Stored<T> | null>(null);
  /** The own words, while theirs are on screen. */
  mine = $state.raw<Partial<T> | null>(null);
  private key!: (value: T) => unknown;
  private own!: (draft: T, stored: T) => Partial<T>;
  dirty = $derived(this.base !== null && !sameValue(this.key(this.draft), this.key(this.base.value)));

  /**
   * Answers wait while `busy`: what a save stores must not look like somebody else's change, and an answer
   * from before it is about to be replaced. `key` is the part of the value that counts as a change, `own`
   * what is kept of a draft when it stands against a later version: the rest is that version's.
   */
  constructor(empty: T, answer: () => Answer | undefined, read: (answer: Answer) => Stored<T>, busy: () => boolean, key: (value: T) => unknown = (value) => value, own: (draft: T, stored: T) => Partial<T> = (draft) => draft) {
    this.draft = empty;
    this.key = key;
    this.own = own;
    let seen: Answer | undefined;
    $effect(() => {
      const next = answer();
      if (!next || next === seen || busy()) return;
      seen = next;
      untrack(() => this.receive(read(next)));
    });
  }

  private receive(next: Stored<T>): void {
    const how = arrival(this.key(this.draft), this.base && { ...this.base, value: this.key(this.base.value) }, { ...next, value: this.key(next.value) });
    if (how === "adopt") return this.load(next);
    this.theirs = how === "conflict" ? next : null;
    if (how === "keep") this.base = next;
  }
  /** Take over a stored version as the clean draft. */
  load(next: Stored<T>): void {
    this.draft = $state.snapshot(next.value) as T;
    this.base = next;
    this.theirs = null;
  }

  saved(sent: T, revision?: string | null): void {
    this.base = { value: sent, revision };
    this.theirs = this.mine = null;
  }
  /** Back to what is stored, by whomever. */
  undo(): void {
    const stored = this.theirs ?? this.base;
    if (stored) this.load(stored);
  }
  /** The draft stays; saving it now replaces theirs. */
  keepMine(): void {
    this.showTheirs();
    this.backToMine();
  }
  showTheirs(): void {
    if (!this.theirs || !this.base) return;
    this.mine = $state.snapshot(this.own(this.draft, this.base.value)) as Partial<T>;
    this.load(this.theirs);
  }
  backToMine(): void {
    Object.assign(this.draft, this.mine);
    this.mine = null;
  }
}

/** What a frame around the draft needs to know of it, whatever the document. */
export type DraftState = Pick<DocumentDraft<object>, "dirty" | "theirs" | "mine" | "undo" | "keepMine" | "showTheirs" | "backToMine">;
