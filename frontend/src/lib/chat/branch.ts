/** Where a message stands among its alternatives (`2 / 3`) and which message the arrows lead to. */
export interface Branch { position: number; total: number; previous: string | null; next: string | null }
export function branchOf(message: { id: string; siblings: string[] }): Branch | null {
  const index = message.siblings.indexOf(message.id);
  if (index < 0 || message.siblings.length < 2) return null;
  return { position: index + 1, total: message.siblings.length, previous: message.siblings[index - 1] ?? null, next: message.siblings[index + 1] ?? null };
}
