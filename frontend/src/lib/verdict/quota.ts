/**
 * The quota part of a verdict sentence, one rule for every surface (Overview, Accounts): only what
 * changes a decision. An engine with no room left (`noRoom`: no usable account has headroom)
 * outranks a pace that runs too hot; a calm fleet says "quota on course" once. The one tone source:
 * only an engine with no room left warns; a hot pace is information in the muted tone, because it
 * settles by itself at the next reset and nothing waits on the operator (operator rule C1).
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */
import type { VerdictPart } from "./verdict";

export interface QuotaFact {
  label: string;
  /** The server's pace verdict code; null when the engine is not paced or the pace is not read yet. */
  verdict: "hot" | "on_course" | "room" | "unknown" | null;
  /** No usable account of the engine has room left (the Accounts rule). */
  noRoom: boolean;
  /** The engine pools several accounts: "has no room left"; a single account is "near quota" (Quota by engine's words). */
  pooled?: boolean;
  /** Where the part links; none when the sentence sits on the owning page's own tab. */
  href?: string;
}

export function quotaParts(facts: readonly QuotaFact[]): VerdictPart[] {
  const parts: VerdictPart[] = [];
  const full = facts.filter((fact) => fact.noRoom);
  const hot = facts.filter((fact) => !fact.noRoom && fact.verdict === "hot");
  const link = (fact: QuotaFact) => (fact.href ? { href: fact.href } : {});
  for (const fact of full) parts.push({ text: fact.pooled ? `${fact.label} has no room left` : `${fact.label} near quota`, tone: "warning", ...link(fact) });
  for (const fact of hot) parts.push({ text: `${fact.label} pace too hot`, tone: "muted", ...link(fact) });
  if (!full.length && !hot.length && facts.some((fact) => fact.verdict === "on_course" || fact.verdict === "room")) {
    parts.push({ text: "quota on course", tone: "muted", ...(facts[0]?.href ? { href: facts[0].href } : {}) });
  }
  return parts;
}
