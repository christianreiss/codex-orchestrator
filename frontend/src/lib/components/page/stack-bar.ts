/**
 * The widths of a `StackBar`: each part's share of the total in percent. A part with nothing in it
 * takes no room (0 stays 0); a part with something keeps at least `min` percent, so a single host
 * among hundreds stays visible, and the others give up that room in proportion. An empty total has
 * no bar at all (null), never a bar full of nothing.
 *
 * Pure and import-free so `node --test` can load it.
 */
export interface StackPart {
  id: string;
  count: number;
}

export function stackWidths<T extends StackPart>(parts: readonly T[], min = 2): Array<T & { width: number }> | null {
  const total = parts.reduce((sum, part) => sum + Math.max(0, part.count), 0);
  if (total <= 0) return null;
  const shown = parts.filter((part) => part.count > 0);
  const raw = shown.map((part) => (part.count / total) * 100);
  // Lift the small parts to the minimum, then scale the rest down so the bar still sums to 100.
  const lifted = raw.map((width) => Math.max(width, min));
  const extra = lifted.reduce((sum, width) => sum + width, 0) - 100;
  const large = raw.reduce((sum, width) => sum + (width > min ? width : 0), 0);
  return shown.map((part, i) => {
    const width = raw[i]! > min && large > 0 ? raw[i]! - (extra * raw[i]!) / large : lifted[i]!;
    return { ...part, width: Math.round(width * 100) / 100 };
  });
}
