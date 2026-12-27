/** A design review in words. No Svelte, so it is unit-testable. */
import type { SlopFinding, SlopRunSummary } from "#lib/api/projects.ts";

/** What the rubric means by its codes; agents write the codes, so both are shown. */
export const SEVERITIES: Array<{ code: SlopFinding["priority"]; words: string }> = [
  { code: "P0", words: "Must be fixed" },
  { code: "P1", words: "Should be fixed" },
  { code: "P2", words: "Minor" },
];

export const running = (run: Pick<SlopRunSummary, "status"> | null): boolean => run?.status === "scanning" || run?.status === "reviewing" || run?.status === "validating";

/** The Fleet Advisor's answer; a quick scan has none. */
const VERDICTS: Record<string, string> = { agree: "No objections", disagree: "Changes needed", needs_info: "More evidence needed" };

function outcome(run: SlopRunSummary): string {
  if (run.status === "failed") return "Did not finish";
  if (run.status === "incomplete") return "Incomplete";
  return VERDICTS[run.verdict?.verdict ?? ""] ?? (run.mode === "quick" ? "Quick scan" : "Reviewed");
}

/** Open findings only; the server counts the explained ones apart. */
export function findingsWord(counts: SlopRunSummary["counts"]): string | null {
  if (!counts) return null;
  const open = SEVERITIES.reduce((sum, { code }) => sum + (counts[code] ?? 0), 0);
  return open === 0 ? "no findings" : open === 1 ? "1 finding" : `${open} findings`;
}

export const runName = (run: Pick<SlopRunSummary, "mode">): string => (run.mode === "full" ? "Full review" : "Quick scan");

/** Where a design stands after its latest run, e.g. "Changes needed · 7 findings". Beside the run's name a quick scan only says what it found. */
export function resultWords(run: SlopRunSummary | null, named = false): string {
  if (!run) return "Not reviewed yet";
  if (running(run)) return run.status === "scanning" ? "Scanning…" : "Reviewing…";
  const words = outcome(run);
  return [named && words === runName(run) ? null : words, findingsWord(run.counts)].filter(Boolean).join(" · ");
}

/** The code itself says why it stays this way (`slop-ok: <reason>`): listed apart, because it is no longer open. */
export const explained = (finding: SlopFinding): boolean => Boolean(finding.suppression);

export const bySeverity = (findings: SlopFinding[]) => SEVERITIES.map((severity) => ({ ...severity, findings: findings.filter((finding) => finding.priority === severity.code && !explained(finding)) })).filter((group) => group.findings.length > 0);
