/**
 * Whether the Agents conversation list is folded to icons: a per-browser choice
 * kept in localStorage. Storage is optional; without it the list opens in full.
 */
type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

const KEY = "agents-list-collapsed-v1";

export function readListCollapsed(storage: Storage | null | undefined): boolean {
  try { return storage?.getItem(KEY) === "1"; } catch { return false; }
}

export function writeListCollapsed(storage: Storage | null | undefined, collapsed: boolean): void {
  try { storage?.setItem(KEY, collapsed ? "1" : "0"); } catch { /* Storage is optional. */ }
}
