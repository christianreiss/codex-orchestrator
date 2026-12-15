/**
 * The host page's one line on automatic removal (D-7): plain information, never a warning (C1).
 * The server names when the pruner removes the host and under which rule (`removal_at`,
 * `removal_reason`); this only words it. A temporary host says so always, a host that was never
 * installed says when it goes, and an offline host only once less than a week remains.
 */
import type { HostDetail } from "#lib/api/types.ts";

export const REMOVAL_NOTICE_WINDOW_MS = 7 * 86_400_000;

/** The sentence around the removal time, and whether "Keep host" belongs beside it. */
export interface RemovalNotice {
  before: string;
  at: string;
  after: string;
  keep: boolean;
}

export function hostRemovalNotice(
  host: Partial<Pick<HostDetail, "removal_at" | "removal_reason" | "temporary">>,
  now: number,
): RemovalNotice | null {
  const at = host.removal_at ?? "";
  const when = Date.parse(at);
  if (!Number.isFinite(when)) return null;
  switch (host.removal_reason) {
    case "temporary":
      return { before: "Temporary · removed 2 hours after its last contact (on ", at, after: ")", keep: true };
    case "not_installed":
      return { before: "Removed automatically on ", at, after: " unless it is installed by then", keep: false };
    case "inactive":
      return when - now < REMOVAL_NOTICE_WINDOW_MS
        ? { before: "Removed automatically on ", at, after: " if it stays offline", keep: false }
        : null;
    default:
      return null;
  }
}
