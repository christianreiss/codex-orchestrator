/**
 * The send key of the agent chat composers. Enter sends and Shift+Enter adds a
 * line; Ctrl/⌘+Enter keeps sending too. On a coarse pointer (on-screen keyboard,
 * no Shift+Enter) a bare Enter stays a line break and the button sends.
 */
type Key = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "isComposing">;

export function isSendKey(event: Key, coarsePointer: boolean): boolean {
  if (event.key !== "Enter" || event.isComposing) return false;
  if (event.ctrlKey || event.metaKey) return true;
  return !event.shiftKey && !coarsePointer;
}
