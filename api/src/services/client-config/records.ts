/** Small record helpers shared by every engine renderer. */

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function sortEntriesByName(entries: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return [...entries].sort((a, b) => {
    const an = normalizeName(a['name']) ?? '';
    const bn = normalizeName(b['name']) ?? '';
    return an.localeCompare(bn);
  });
}
