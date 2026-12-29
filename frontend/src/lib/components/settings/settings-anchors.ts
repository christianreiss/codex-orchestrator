/**
 * URL routing for /settings. Each group is a page of its own (`?group=`); every
 * section and row keeps its own `id`, so a link such as `/settings#retention` or
 * the old flat-page `#agent-coordination` still lands on the right row: the
 * hash names the group that holds it, and that group opens first.
 *
 * Pure and import-free at runtime so `node --test` can load it.
 */
export const SETTINGS_GROUPS = ["hosts", "agents", "terminal", "rollout", "retention"] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

export const SETTINGS_GROUP_LABEL: Record<SettingsGroup, string> = {
  hosts: "Hosts",
  agents: "Agents",
  terminal: "Terminal",
  rollout: "Updates",
  retention: "Retention",
};

/** The name of the page itself: Hosts and Agents are pages of their own, so their settings say what they are. */
export const SETTINGS_GROUP_TITLE: Record<SettingsGroup, string> = { ...SETTINGS_GROUP_LABEL, hosts: "Host settings", agents: "Agent settings" };

const GROUP_OF_ID: Record<string, SettingsGroup> = {
  hosts: "hosts",
  "reverse-dns": "hosts",
  "host-spawn": "hosts",
  "host-lifecycle": "hosts",
  "prune-policy": "hosts",
  agents: "agents",
  "agent-sessions": "agents",
  calls: "agents",
  "api-keys-in-chat": "agents",
  "model-tier-check": "agents",
  "subagent-model-selection": "agents",
  "model-tiers": "agents",
  authorization: "agents",
  "agent-coordination": "agents",
  "agent-supervisor": "agents",
  chatty: "agents",
  terminal: "terminal",
  "launch-picker": "terminal",
  rtk: "terminal",
  "speech-input": "terminal",
  "auto-update": "rollout",
  "cxx-rollout": "rollout",
  "wrapper-rollout": "rollout",
  "host-agent-levels": "rollout",
  retention: "retention",
  "session-housekeeping": "retention",
};

/** Rows that are gone. A link to one still opens the group that held it. */
const RETIRED_IDS: Record<string, SettingsGroup> = { "insecure-approval": "hosts" };

/** Every row id the page can be linked to, for the e2e check that each one exists in the DOM. */
export const SETTINGS_ANCHOR_IDS = Object.keys(GROUP_OF_ID);

export function isSettingsGroup(value: unknown): value is SettingsGroup {
  return typeof value === "string" && (SETTINGS_GROUPS as readonly string[]).includes(value);
}

/** The group that holds `#hash`; null for an unknown id so the current one stays. */
export function settingsGroupForHash(hash: string): SettingsGroup | null {
  let id = hash.replace(/^#/, "");
  try {
    id = decodeURIComponent(id);
  } catch {
    // A malformed escape cannot name a row; fall through to the raw text.
  }
  if (Object.hasOwn(GROUP_OF_ID, id)) return GROUP_OF_ID[id]!;
  return Object.hasOwn(RETIRED_IDS, id) ? RETIRED_IDS[id]! : null;
}
