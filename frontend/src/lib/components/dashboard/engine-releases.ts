/**
 * When an upstream release lookup last ran, for "checked 12 min ago". `stale` means the fetch
 * has been failing: the API keeps serving the expired cache rather than breaking updates, so an
 * ageing check time is the only sign the whole fleet is being handed an old target.
 */
export function releaseCheck(iso?: string | null, stale?: boolean): { at: string; stale: boolean } | null {
  if (!iso || Number.isNaN(new Date(iso).getTime())) return null;
  return { at: iso, stale: Boolean(stale) };
}
