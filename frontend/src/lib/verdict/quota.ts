/**
 * The quota part of a verdict sentence and the one tone rule for quota on every console surface
 * (Overview, Accounts; contract rule `quota_colour`): colour by consequence. An engine warns only
 * when the operator has to act before the reset (operator rule C1):
 *   - no account has room left: every usable account is at its limit (`atLimit`), or
 *   - the forecast runs out before the reset: no usable account has headroom (`noRoom`) and the
 *     server's pace verdict is Too hot (it runs dry an hour or more before the window resets).
 * Near quota that lasts until the reset, or that has no forecast, is information: muted words,
 * because it settles by itself at the reset. The pace word follows the server (D-17, 2026-12-14):
 * Too hot (dry within 24 h or before the engine's next weekly reset) takes the warning tone in
 * words, its bars stay as they are while there is headroom; Tight (a dry span after an account has
 * refilled) is muted.
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */
import type { VerdictPart } from "./verdict";

export interface QuotaFact {
  label: string;
  /** The server's pace verdict code; null when the engine is not paced or the pace is not read yet. */
  verdict: "hot" | "tight" | "on_course" | "room" | "unknown" | null;
  /** No usable account of the engine has headroom (the Accounts "near quota" pool rule). */
  noRoom: boolean;
  /** Every usable account of the engine is at its limit: nothing can take work now. */
  atLimit?: boolean;
  /** The engine pools several accounts. */
  pooled?: boolean;
  /** Where the part links; none when the sentence sits on the owning page's own tab. */
  href?: string;
  /**
   * The engine already has a counted sign-in row in Needs you: the Overview lead counts the engine
   * once, not again for a Too hot pace (C-16).
   */
  signIn?: boolean;
}

export type QuotaConsequence = "at_limit" | "runs_out" | "near" | "hot" | "tight" | "calm";

/** What an engine's quota means for the operator, worst first. */
export function quotaConsequence(fact: Pick<QuotaFact, "verdict" | "noRoom" | "atLimit">): QuotaConsequence {
  if (fact.atLimit) return "at_limit";
  if (fact.noRoom && fact.verdict === "hot") return "runs_out";
  if (fact.noRoom) return "near";
  if (fact.verdict === "hot") return "hot";
  if (fact.verdict === "tight") return "tight";
  return "calm";
}

/** The one tone question: does this engine's quota take the warning tone (bars, words, verdict)? */
export const quotaWarns = (fact: Pick<QuotaFact, "verdict" | "noRoom" | "atLimit">): boolean => {
  const consequence = quotaConsequence(fact);
  return consequence === "at_limit" || consequence === "runs_out";
};

/** The engine's quota in words beside its bars and on its tab; null when there is nothing to say. */
export function quotaWords(fact: Pick<QuotaFact, "verdict" | "noRoom" | "atLimit" | "pooled">): { text: string; warns: boolean } | null {
  switch (quotaConsequence(fact)) {
    case "at_limit": return { text: fact.pooled ? "No account has room" : "At limit", warns: true };
    case "runs_out": return { text: "Runs out before the reset", warns: true };
    case "near": return { text: "Near quota", warns: false };
    default: return null;
  }
}

export function quotaParts(facts: readonly QuotaFact[]): VerdictPart[] {
  const link = (fact: QuotaFact) => (fact.href ? { href: fact.href } : {});
  const of = (kind: QuotaConsequence) => facts.filter((fact) => quotaConsequence(fact) === kind);
  const parts: VerdictPart[] = [
    ...of("at_limit").map((fact): VerdictPart => ({ text: fact.pooled ? `${fact.label} has no room left` : `${fact.label} at limit`, tone: "warning", ...link(fact) })),
    ...of("runs_out").map((fact): VerdictPart => ({ text: `${fact.label} runs out before the reset`, tone: "warning", ...link(fact) })),
    // Too hot needs the operator (fewer agents, a banked reset, another account); Tight does not yet.
    ...of("hot").map((fact): VerdictPart => ({ text: `${fact.label} pace too hot`, tone: "warning", ...link(fact) })),
    ...of("near").map((fact): VerdictPart => ({ text: `${fact.label} near quota`, tone: "muted", ...link(fact) })),
    ...of("tight").map((fact): VerdictPart => ({ text: `${fact.label} pace tight`, tone: "muted", ...link(fact) })),
  ];
  if (!parts.length && facts.some((fact) => fact.verdict === "on_course" || fact.verdict === "room")) {
    parts.push({ text: "quota on course", tone: "muted", ...(facts[0]?.href ? { href: facts[0].href } : {}) });
  }
  return parts;
}
