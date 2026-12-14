/**
 * One question before a change that widens trust or ends running work (D-2,
 * INT-4). The control calls `ask(value)` and awaits it: the promise resolves
 * once the change is saved and rejects with `ConfirmCancelled` when the
 * operator cancels, so a controlled switch or select never moves ahead of the
 * server. Pair it with a `ConfirmDialog` bound to `open`, `busy` and `error`.
 * Changes that narrow trust stay one click and do not go through a gate.
 */
export class ConfirmCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "ConfirmCancelled";
  }
}

export const isConfirmCancelled = (err: unknown): boolean => err instanceof ConfirmCancelled;

export class ConfirmGate<T> {
  open = $state(false);
  busy = $state(false);
  error = $state<string | null>(null);
  value = $state<T | null>(null);
  #settle: { resolve: () => void; reject: (err: unknown) => void } | null = null;

  /** Opens the question for `value`; settles when it is saved or cancelled. */
  ask(value: T): Promise<void> {
    this.#settle?.reject(new ConfirmCancelled());
    this.value = value;
    this.error = null;
    this.open = true;
    return new Promise((resolve, reject) => (this.#settle = { resolve, reject }));
  }

  /** Runs the save; a failure stays in the dialog beside the task. */
  async confirm(save: (value: T) => Promise<unknown>, failure: string): Promise<void> {
    if (this.value === null) return;
    this.busy = true;
    this.error = null;
    try {
      await save(this.value);
      const settle = this.#settle;
      this.#settle = null;
      this.open = false;
      settle?.resolve();
    } catch (err) {
      this.error = `${failure}: ${(err instanceof Error && err.message) || "the server returned no reason"}`;
    } finally {
      this.busy = false;
    }
  }

  /** The dialog closed without saving. */
  cancel(): void {
    const settle = this.#settle;
    this.#settle = null;
    settle?.reject(new ConfirmCancelled());
  }
}
