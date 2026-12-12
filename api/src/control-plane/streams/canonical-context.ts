import { AsyncLocalStorage } from 'node:async_hooks';
import { ownerRuntimeFor, type OwnerMutationContext } from '../state/runtime.js';

/** Apart from canonical-state.ts, so readers of the ledger do not import its writers (an import cycle). */
const context = new AsyncLocalStorage<OwnerMutationContext>();
export const runInCanonicalContext = <T>(mutation: OwnerMutationContext, run: () => T): T => context.run(mutation, run);
export function canonicalContext() {
  return context.getStore();
}
/** The credential state this code must read: the open transaction's draft, else the owner's snapshot, else undefined (plain SQL). */
export function canonicalState(db: object) {
  return context.getStore()?.draft ?? ownerRuntimeFor(db)?.state.snapshot();
}
