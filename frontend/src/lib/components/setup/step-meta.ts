import type { SetupStep } from "#lib/api/setup.ts";

export const STEP_LABELS: Record<SetupStep, string> = {
  infrastructure: "Infrastructure",
  owner: "Owner",
  engines: "Engines",
  auth: "Accounts",
  defaults: "Fleet defaults",
  policy: "Agent rules",
  modules: "Modules",
  collaboration: "Collaboration",
  host: "First host",
};

export interface StepMetaContext {
  ownerCreated: boolean;
  /** The accounts step has something typed that Continue will save. */
  authHasInput: boolean;
  /** An engine still waits for its sign-in. */
  authOpen: boolean;
  /** The server refused to store the model defaults: the step may then be left without them. */
  defaultsRefused: boolean;
  /** The rules hosts get were written by hand, so none can be added here. */
  rulesByHand: boolean;
  /** A hostname is typed and the host is not added yet. */
  hostHasInput: boolean;
  /** A host is added here and its install command still has to run. */
  hostInstalling: boolean;
  /** The host added here, once it has synced. */
  hostReady: string | null;
  /** The first agent on that host, while it is there. */
  agentName: string | null;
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
      return { ...next, title: "Is the server ready?", description: "Short steps; only the first two are required.", skippable: false };
    case "owner":
      return ctx.ownerCreated
        ? { ...next, title: "This server has an owner", skippable: false }
        : { title: "Create the first owner", description: "Until you do, anyone who can open this page can claim this server.", skippable: false, nextLabel: "Create owner", busyLabel: "Creating…" };
    case "engines":
      return { ...next, title: "Which engines will this fleet run?", description: "Any number. Each host can still choose its own." };
    case "auth":
      return { ...next, title: "Add your accounts", description: "One per engine serves the whole fleet.", nextLabel: ctx.authHasInput ? "Save and continue" : "Continue", busyLabel: "Checking…", quiet: ctx.authOpen && !ctx.authHasInput };
    case "defaults":
      return { ...next, title: "Which models should agents use?", description: "New sessions on every host start with these.", skippable: ctx.defaultsRefused, nextLabel: "Save and continue" };
    case "policy":
      return { ...next, title: "What should every agent know?", description: ctx.rulesByHand ? "The rules of this fleet are written by hand." : "Standard rules are in place. Yours are added to them." };
    case "modules":
      return { ...next, title: "What should agents share?", description: "You can change both at any time." };
    case "collaboration":
      return { ...next, title: "Who may write to agents?", description: "Only what you switch on here." };
    case "host":
      if (ctx.hostReady && ctx.agentName) return { title: `${ctx.agentName} is there`, description: `Your first agent, on ${ctx.hostReady}.`, skippable: false, nextLabel: "Open the conversation", busyLabel: "Finishing…" };
      if (ctx.hostReady) return { title: `${ctx.hostReady} is ready`, description: "Start your first agent there.", skippable: false, nextLabel: "Open the console", busyLabel: "Finishing…" };
      if (ctx.hostInstalling) return { title: "Bring your host online", skippable: false, nextLabel: "Finish", busyLabel: "Finishing…", quiet: true };
      return { title: "Add your first host", description: "Optional. The console works without one.", skippable: false, nextLabel: ctx.hostHasInput ? "Add host" : "Finish", busyLabel: ctx.hostHasInput ? "Adding…" : "Finishing…" };
  }
}
