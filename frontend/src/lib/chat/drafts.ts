/** What is typed but not sent, kept per user and conversation in this browser. Storage that refuses is ignored. */
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const storage = (): Store | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
export const draftKey = (user: string | number, conversation: string | null) => `iris.chat.draft.${user}.${conversation ?? "new"}`;

export function readDraft(key: string, store: Store | null = storage()): string {
  try { return store?.getItem(key) ?? ""; } catch { return ""; }
}
export function writeDraft(key: string, text: string, store: Store | null = storage()): void {
  try {
    if (text) store?.setItem(key, text);
    else store?.removeItem(key);
  } catch { /* A full or blocked storage keeps the draft in the field only. */ }
}
