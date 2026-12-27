import type { SetupStep } from "#lib/api/setup.ts";

export const STEP_LABELS: Record<SetupStep, string> = {
  infrastructure: "Infrastructure",
  owner: "Owner",
  engines: "Engines",
  auth: "Credentials",
  defaults: "Fleet defaults",
  policy: "Agent policy",
  modules: "Modules",
  collaboration: "Collaboration",
  host: "First host",
};

export interface StepMetaContext {
  ownerCreated: boolean;
  /** The credentials step has something typed that Continue will save. */
  authHasInput: boolean;
  /** An engine still waits for its sign-in. */
  authOpen: boolean;
  /** A hostname is typed and the host is not added yet. */
  hostHasInput: boolean;
  /** A host is added here and its install command still has to run. */
  hostInstalling: boolean;
  /** The host added here, once it has synced. */
  hostReady: string | null;
}

export interface StepMeta {
  /** The one question of the step. */
  title: string;
  description?: string;
  skippable: boolean;
  nextLabel: string;
  /** The button while its work runs. */
  busyLabel: string;
  /** The next thing to do is in the step itself, so the button that moves on stands back. */
  quiet?: boolean;
}

/** Question, one line and button wording of each wizard step. */
export function stepMeta(step: SetupStep, ctx: StepMetaContext): StepMeta {
  const next = { skippable: true, nextLabel: "Continue", busyLabel: "Saving…" };
  switch (step) {
    case "infrastructure":
      return { ...next, title: "Is the server ready?", skippable: false };
    case "owner":
      return ctx.ownerCreated
        ? { ...next, title: "This server has an owner", skippable: false }
        : { title: "Create the first owner", description: "Until you do, anyone who can open this page can claim this server.", skippable: false, nextLabel: "Create owner", busyLabel: "Creating…" };
    case "engines":
      return { ...next, title: "Which engines will this fleet run?", description: "Any number. Each host can still choose its own." };
    case "auth":
      return { ...next, title: "Add your engines' credentials", description: "One per engine serves the whole fleet.", nextLabel: ctx.authHasInput ? "Save and continue" : "Continue", busyLabel: "Checking…", quiet: ctx.authOpen && !ctx.authHasInput };
    case "defaults":
      return { ...next, title: "Which models should agents use?", description: "New sessions on every host start with these." };
    case "policy":
      return { ...next, title: "What should every agent know?", description: "A complete policy is in place. Your own rules are added to it." };
    case "modules":
      return { ...next, title: "What should agents share?", description: "You can change both at any time." };
    case "collaboration":
      return { ...next, title: "Who may write to agents?", description: "Only what you switch on here." };
    case "host":
      if (ctx.hostReady) return { title: `${ctx.hostReady} is ready`, description: "Start your first agent there.", skippable: false, nextLabel: "Open the console", busyLabel: "Finishing…" };
      if (ctx.hostInstalling) return { title: "Bring your host online", skippable: false, nextLabel: "Finish", busyLabel: "Finishing…", quiet: true };
      return { title: "Add your first host", description: "Optional. The console works without one.", skippable: false, nextLabel: ctx.hostHasInput ? "Add host" : "Finish", busyLabel: ctx.hostHasInput ? "Adding…" : "Finishing…" };
  }
}
