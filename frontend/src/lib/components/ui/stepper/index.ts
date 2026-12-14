import Root from "./stepper.svelte";

export interface StepperStep {
  id: string;
  label: string;
  /**
   * `done` renders a check mark and may only be set for a step whose outcome
   * is real. `skipped` renders "(skipped)" after the label; `visited` renders
   * nothing visible. Anything else shows the step number.
   */
  mark?: "done" | "skipped" | "visited" | null;
  /** Clickable. Unreachable steps render disabled. */
  reachable: boolean;
}

export { Root, Root as Stepper };
