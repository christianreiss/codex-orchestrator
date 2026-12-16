/**
 * One verdict sentence at the top of a page (Direction B, docs/contracts/status-terms.json
 * `fact_order`): the lead says whether anything needs the operator, the parts follow in the
 * shared order (quota, then activity). Each surface builds its own from the signals it already
 * reads; this module holds only the shape and the rules every builder shares.
 *
 * Rules: a part that could not be read is named ("hosts unavailable"), never a zero; a pending
 * part is left out; the lead is calm only when every readable signal answered and none waits.
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */

export type VerdictTone = "ok" | "warning" | "danger" | "muted";

export interface VerdictPart {
  text: string;
  tone: VerdictTone;
  /** Route inside the console, without the base path. */
  href?: string;
  /**
   * The calm lead ("Nothing needs you"): every readable signal answered and none waits. The web
   * console does not render it (operator decision 2026-12-16): the line starts with its first fact.
   * The words stay for the other clients and the tests.
   */
  calm?: true;
}

export interface Verdict {
  lead: VerdictPart;
  parts: VerdictPart[];
}

export type Readout<T> =
  | { status: "hidden" }
  | { status: "denied" }
  | { status: "pending" }
  | { status: "error" }
  | { status: "ok"; value: T };

export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The sentence as plain text, for an accessible name or a test: "2 things need you · 5 of 8 hosts online". */
export function verdictText(verdict: Verdict): string {
  return [verdict.lead, ...verdict.parts].map((part) => part.text).join(" · ");
}

/**
 * The lead for a count of things waiting, the reads that failed and whether all answered. `calm`
 * replaces "Nothing needs you" where a page names its group differently (Hosts: "Nothing needs
 * attention"); the refused-read and pending leads follow it.
 */
export function attentionLead(input: { waiting: number; danger: boolean; failed: string[]; denied: string[]; pending: boolean; noun?: [string, string]; calm?: string }): VerdictPart {
  const [one, many] = input.noun ?? ["thing needs you", "things need you"];
  const calm = input.calm ?? "Nothing needs you";
  const what = calm.replace(/^Nothing /, "");
  if (input.waiting > 0) return { text: plural(input.waiting, one, many), tone: input.danger ? "danger" : "warning" };
  if (input.failed.length) return { text: `Could not check ${list(input.failed)}`, tone: "warning" };
  if (input.pending) return { text: `Checking what ${what}…`, tone: "muted" };
  // Something this operator may not read could be waiting: never claim that nothing is.
  if (input.denied.length) return { text: `Nothing you can see ${what}`, tone: "muted" };
  return { text: calm, tone: "ok", calm: true };
}

export function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

type Readable<D> = { isError: boolean; error?: unknown; data: D | undefined };

/** A query as a verdict input: hidden when not allowed, denied on a 403, then error, pending or the picked value. */
export function readout<D, T>(allowed: boolean, query: Readable<D>, pick: (data: D) => T): Readout<T> {
  if (!allowed) return { status: "hidden" };
  if (query.data !== undefined) return { status: "ok", value: pick(query.data) };
  if (query.isError) {
    const status = (query.error as { status?: unknown } | null | undefined)?.status;
    return status === 403 ? { status: "denied" } : { status: "error" };
  }
  return { status: "pending" };
}
