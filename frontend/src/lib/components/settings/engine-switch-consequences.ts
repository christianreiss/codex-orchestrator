/** What turning a whole engine on or off does, as the confirmation says it. Import-free, so `node --test` reads it as it is. */

export interface EngineSwitchContext {
  /** Display name, e.g. "Grok". */
  label: string;
  /** Wrapper command, e.g. "cgx". */
  command: string;
  /** Active hosts that have this engine; `null` while that is unknown: the copy drops the number rather than guess. */
  activeHosts: number | null;
  /** Base paths of the enabled APIs this engine answers by default; `null` while that is unknown. */
  routedApis: string[] | null;
  /** No engine would be left on anywhere in the fleet. */
  lastEnabled: boolean;
}

export interface EngineSwitchConfirmCopy {
  title: string;
  description: string;
  consequences: string[];
  /** Said above the list; only for turning off the last engine. */
  warning: string | null;
  confirmLabel: string;
  destructive: boolean;
}

export function engineSwitchConfirmCopy(enabling: boolean, ctx: EngineSwitchContext): EngineSwitchConfirmCopy {
  const { label, command, activeHosts, routedApis } = ctx;
  const hosts = activeHosts === null ? `Every active host with ${label}` : `${activeHosts} active ${activeHosts === 1 ? "host" : "hosts"}`;
  const keys = (then: string) => {
    if (routedApis === null) return `API keys that ${label} answers, assigned to it or by default, ${then}.`;
    const apis = new Intl.ListFormat("en-GB").format(routedApis);
    return `API keys assigned to ${label} ${then}${apis ? `, as do unassigned ones on ${apis}` : "; no API uses it by default"}.`;
  };

  if (enabling) {
    return {
      title: `Turn on ${label} for the fleet?`,
      description: "Hosts that have it assigned use it again, without a reinstall.",
      consequences: [
        `${hosts}: ${command} works again at the next start, or within 15 minutes.`,
        "The server renews, checks and assigns its accounts again.",
        keys("work again"),
        "After a long pause, check Accounts first: one may need a new sign-in.",
      ],
      warning: null,
      confirmLabel: `Turn on ${label}`,
      destructive: false,
    };
  }

  return {
    title: `Turn off ${label} for the fleet?`,
    description: "Nothing is uninstalled and no sign-in is deleted. Its settings stay editable.",
    consequences: [
      `${hosts}: ${command} no longer starts, syncs, updates or gets messages.`,
      "Running sessions go on with the account they have; no new one starts.",
      "Its accounts are no longer renewed; after a long pause they may need a new sign-in.",
      "The server stops checking its accounts and refuses new sign-ins and installers.",
      keys("get error 503"),
    ],
    warning: ctx.lastEnabled ? `${label} is the last engine that is on. No host can start an agent until you turn one on again; this console keeps working.` : null,
    confirmLabel: ctx.lastEnabled ? "Turn off every engine" : `Turn off ${label}`,
    destructive: true,
  };
}
