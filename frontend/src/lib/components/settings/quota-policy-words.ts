/** An engine's warning and resume rules in words, as its row on Usage limits says them. */
import type { EmulationSettings, QuotaPolicy } from "./QuotaPolicyEditor.svelte";

/** When agents are warned. Two different thresholds are told by the first one; the editor names both. */
export function warningWords(policy: QuotaPolicy): string {
  const { short_warn_percent: short, long_warn_percent: long } = policy;
  if (short === null && long === null) return "No warnings";
  if (short === null || long === null) return `Warns at ${short ?? long}%, ${short === null ? "long" : "short"} window only`;
  return short === long ? `Warns at ${short}%` : `Warns from ${Math.min(short, long)}%`;
}

/** What happens to work a limit interrupted. */
export function resumeWords(policy: QuotaPolicy): string {
  if (policy.short_auto_resume && policy.long_auto_resume) return "Interrupted work resumes after every reset.";
  if (policy.short_auto_resume) return "Interrupted work resumes after a short window's reset.";
  if (policy.long_auto_resume) return "Interrupted work resumes after a long window's reset.";
  return "Interrupted work waits for you.";
}

/** The budget the fleet makes up where the provider has no short window; null while it is off. */
export function emulationWords(emulation: EmulationSettings | undefined): string | null {
  if (!emulation?.enabled) return null;
  return `Emulated ${emulation.window_hours}-hour quota: ${emulation.action === "hard_stop" ? "stops new work when it is used up." : "only warns."}`;
}

/** What one emulated window may use of the week, in percent. */
export const emulatedShare = (hours: number): string => ((100 * hours) / 168).toFixed(2);
