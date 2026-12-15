/**
 * Answer hooks: a module that attaches its own meaning to a portal question
 * (card #2's plan decision batches) registers a hook here. The hook runs inside
 * the owner command that stores the operator's answer, so what it stages (board
 * answers, plan outcomes, unblocked steps) commits together with the answer or
 * not at all: a throwing hook rolls the answer back and the prompt stays open.
 * It may return a callback that runs once after the command committed.
 */
import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import type { StateRow } from '../../control-plane/state/catalog.js';

export interface PortalAnswerInput {
  readonly ctx: OwnerMutationContext;
  readonly prompt: Readonly<StateRow<'agentPrompts'>>;
  readonly session: Readonly<StateRow<'agentSessions'>>;
  /** The answer text as the operator sent it. */
  readonly text: string;
  /** The value of the button that was pressed, if any. */
  readonly choiceValue: string | undefined;
  readonly user: { readonly id: number; readonly name: string; readonly accessLevel: string };
}
export type PortalAnswerHook = (input: PortalAnswerInput) => (() => void) | void;

const hooks: PortalAnswerHook[] = [];

export function registerPortalAnswerHook(hook: PortalAnswerHook): void {
  if (!hooks.includes(hook)) hooks.push(hook);
}

/** Runs every hook; returns the after-commit callbacks. */
export function runPortalAnswerHooks(input: PortalAnswerInput): Array<() => void> {
  const after: Array<() => void> = [];
  for (const hook of hooks) {
    const done = hook(input);
    if (done) after.push(done);
  }
  return after;
}
