import { onDestroy } from "svelte";
import { createMutation } from "@tanstack/svelte-query";
import { releaseTakeover, startTakeover, type BrowserTakeover, type BrowserTask } from "#lib/api/browser.ts";

/**
 * Who steers the browser from this window: the operator watches, or controls it until they give it back.
 * The page and the screen's own window each have one. Create it while a component is being set up.
 */
export class BrowserDesk {
  /** Null while watching. A takeover without a tab has no lock: the operator only signs in somewhere. */
  control = $state.raw<{ takeover: BrowserTakeover | null } | null>(null);
  readonly take = createMutation<BrowserTakeover | null, Error, number | null>(() => ({ mutationFn: async (tab) => (tab === null ? null : startTakeover(tab)), onSuccess: (takeover) => (this.control = { takeover }) }));
  readonly give = createMutation<unknown, Error, string>(() => ({ mutationFn: releaseTakeover, onSuccess: () => (this.control = null) }));

  constructor() {
    // Leaving gives the browser back; a closed window does so on the server after half a minute.
    onDestroy(() => this.#release());
  }
  takeOver(task: BrowserTask | undefined): void {
    this.take.mutate(task?.tabs.at(-1)?.tab_id ?? null);
  }
  giveBack = (): void => {
    if (this.control?.takeover) this.give.mutate(this.control.takeover.id);
    else this.control = null;
  };
  /** The screen ended by itself. Giving back what is already back is harmless, a tab left locked is not. */
  ended = (): void => {
    this.#release();
    this.control = null;
  };
  #release(): void {
    if (this.control?.takeover) void releaseTakeover(this.control.takeover.id).catch(() => {});
  }
}
