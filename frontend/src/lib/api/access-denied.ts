/**
 * Classifies a failed request as "you may not do this" rather than "it broke".
 *
 * Duck-typed on purpose: anything carrying `status: 403` counts, so this file
 * imports nothing and the state components can call it on whatever a query
 * hands them. A capability denial also names what was missing — the server
 * spreads `required_capability` onto the error envelope
 * (`api/src/http/plugins/capabilities.ts`), which `ApiError` keeps as `body`.
 */
export type AccessDenial = { capability: string | null };

export function accessDenied(error: unknown): AccessDenial | null {
  if (!error || typeof error !== "object") return null;
  const { status, body } = error as { status?: unknown; body?: unknown };
  if (status !== 403) return null;
  const required = body && typeof body === "object" ? (body as Record<string, unknown>).required_capability : undefined;
  return { capability: typeof required === "string" && required.trim() ? required : null };
}

/**
 * The one refusal a whole page shares: every read failed with a 403, none has data to show, and
 * all name the same capability (or none). The page then says "No access" once under its title
 * instead of once per region (INT-7). Null when any read loaded, failed otherwise, or the reads
 * were refused for different capabilities (each region names its own).
 */
export function sharedDenial(reads: readonly { isError: boolean; data: unknown; error: unknown }[]): AccessDenial | null {
  if (!reads.length) return null;
  let shared: AccessDenial | null = null;
  for (const read of reads) {
    const denial = read.isError && read.data === undefined ? accessDenied(read.error) : null;
    if (!denial) return null;
    if (shared && shared.capability !== denial.capability) return null;
    shared = denial;
  }
  return shared;
}

/**
 * The one failure a whole page shares: every read failed for the same reason and none has data to show,
 * as while the server restarts. The page then says it once instead of once per region (INT-7). Null for
 * a single read, a refusal, or reads that failed for different reasons.
 */
export function sharedFailure(reads: readonly { isError: boolean; data: unknown; error: unknown }[]): string | null {
  if (reads.length < 2) return null;
  const reasons = reads.map((read) => (read.isError && read.data === undefined && !accessDenied(read.error) ? errorText(read.error) : null));
  return reasons[0] && reasons.every((reason) => reason === reasons[0]) ? reasons[0] : null;
}

/** The sentence a denied region shows: what is missing, and who can fix it. */
export function accessDeniedText(capability: string | null | undefined): string {
  return capability
    ? `You need the ${capability} capability. An owner or admin can grant it.`
    : "Your account's role does not allow this. An owner or admin can grant it.";
}

/** The message an error region shows for a non-denial failure. */
export function errorText(error: unknown): string | null {
  if (error === null || error === undefined || error === false) return null;
  if (typeof error === "string") return error || null;
  if (error instanceof Error) return error.message || "Something went wrong.";
  return "Something went wrong.";
}

/**
 * What a list hands `DataTable.error`: the error itself when it is a denial
 * (so the table can say "No access"), otherwise the message, optionally
 * prefixed with the resource that failed to load.
 */
export function loadFailure(error: unknown, prefix?: string): Error | string | null {
  if (error === null || error === undefined || error === false) return null;
  if (accessDenied(error)) return error as Error;
  const text = errorText(error) ?? "Something went wrong.";
  return prefix ? `${prefix}: ${text}` : text;
}
