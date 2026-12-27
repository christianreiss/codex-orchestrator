/**
 * Step model of `LiveSteps`: work the console started that runs elsewhere (a
 * host, the server, an agent), shown as an ordered list of steps that advance
 * as the server reports them. Pure, so the state rules are unit-tested.
 */

export type StepState = "pending" | "active" | "done" | "failed" | "skipped";

export interface LiveStep {
  /** Stable within one list; announcements compare steps by id. */
  id: string;
  label: string;
  state: StepState;
  /** Short supporting text: what the step waits for, or what it left behind. */
  detail?: string | null;
  /** When the step was reached, as reported by the server. */
  at?: string | null;
  /** The active step is for a person to do: its mark rests in amber instead of spinning. */
  waiting?: boolean;
}

/** The word each state is announced and read with; the visible glyph is never the only cue. */
export const STEP_WORDS: Readonly<Record<StepState, string>> = Object.freeze({
  pending: "pending",
  active: "in progress",
  done: "done",
  failed: "failed",
  skipped: "skipped",
});

/** How a step reads: its state, or that it waits for the operator. */
export const stepWords = (step: Pick<LiveStep, "state" | "waiting">): string => (step.state === "active" && step.waiting ? "waiting for you" : STEP_WORDS[step.state]);

/** A step that is reached once the server records a time for it. */
export interface Milestone {
  id: string;
  label: string;
  at: string | null | undefined;
  /** Shown while this is the step being waited on. */
  hint?: string | null;
}

/**
 * Milestones to steps: a milestone with a time is done; the first one without
 * a time is the one being waited on (active, with its hint); the rest pend.
 */
export function stepsFromMilestones(milestones: readonly Milestone[]): LiveStep[] {
  const waiting = milestones.findIndex((m) => !m.at);
  return milestones.map((m, i) => {
    if (m.at) return { id: m.id, label: m.label, state: "done", at: m.at, detail: null };
    if (i === waiting) return { id: m.id, label: m.label, state: "active", at: null, detail: m.hint ?? null };
    return { id: m.id, label: m.label, state: "pending", at: null, detail: null };
  });
}

/**
 * What a polite live region says when the steps change: each step whose state
 * moved, in list order ("Wrapper installed: done. First sync: in progress.").
 * Silent on the first render (`previous` null) and when nothing moved.
 */
export function stepAnnouncement(previous: readonly LiveStep[] | null, next: readonly LiveStep[]): string {
  if (!previous) return "";
  const before = new Map(previous.map((s) => [s.id, s.state]));
  const moved = next.filter((s) => before.get(s.id) !== s.state);
  return moved.map((s) => `${s.label}: ${stepWords(s)}.`).join(" ");
}
