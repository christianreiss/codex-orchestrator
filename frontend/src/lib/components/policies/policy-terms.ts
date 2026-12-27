/**
 * The canonical names of Settings rows, kept as search terms.
 *
 * A row's plain label is what the operator reads; its implementation name
 * (`auto-update`, `reverse DNS`, `prune policy`) is what docs, the
 * CLI and old habits use. A row names the first term behind its info mark
 * ("Also called …"), and the command palette and "Find a setting" offer every
 * row through `POLICY_PALETTE_ENTRIES`, so searching for the old word still
 * lands on the setting.
 *
 * Pure and import-free so `node --test` can load it.
 */
export type PolicyGroup = "hosts" | "agents" | "terminal" | "rollout" | "retention";

export interface PolicyTerms {
  group: PolicyGroup;
  /** The row's plain label. */
  label: string;
  /** Canonical name first, then other words the row is known by. */
  terms: readonly string[];
}

export const POLICY_TERMS: Readonly<Record<string, PolicyTerms>> = {
  "host-spawn": { group: "hosts", label: "Host setup by agents", terms: ["System Spawn", "provision", "installer", "vip"] },
  "auto-update": { group: "rollout", label: "Automatic updates", terms: ["auto-update", "autoupdate", "upgrade", "versions"] },
  "launch-picker": { group: "terminal", label: "Model picker at the start", terms: ["launch picker", "launch-picker", "model picker"] },
  "reverse-dns": { group: "hosts", label: "DNS name check", terms: ["reverse DNS", "ptr", "look up host names"] },
  "prune-policy": { group: "hosts", label: "Removal of inactive hosts", terms: ["prune policy", "inactivity", "stale hosts"] },
  "api-keys-in-chat": { group: "agents", label: "Guidance on keys pasted in chat", terms: ["API keys in chat", "secrets in chat"] },
  "model-tier-check": { group: "agents", label: "Model check against the task", terms: ["model-tier self-check", "tier", "underclassed"] },
  "subagent-model-selection": { group: "agents", label: "Model choice for delegated work", terms: ["subagent model selection", "delegation", "subagents"] },
  "model-tiers": { group: "agents", label: "Model tiers", terms: ["model tier placements", "tier", "model class", "drag"] },
  authorization: { group: "agents", label: "Role checks", terms: ["authorization mode", "strict", "capabilities", "rbac"] },
  "agent-sessions": { group: "agents", label: "Agent sessions", terms: ["agent portal", "transcripts", "sessions"] },
  "session-housekeeping": { group: "retention", label: "Agent sessions on the hosts", terms: ["session housekeeping", "clean up old sessions", "cleanup", "disk space"] },
};

/** The word a row names behind its info mark, or undefined for a row without one. */
export function policyTerm(id: string): string | undefined {
  return POLICY_TERMS[id]?.terms[0];
}

/** One command-palette entry per row: same shape as the palette's deep-link entries, minus the icon. */
export const POLICY_PALETTE_ENTRIES = Object.entries(POLICY_TERMS).map(([id, entry]) => ({
  href: `/settings?group=${entry.group}#${id}`,
  label: `Settings / ${entry.label}`,
  keywords: [...entry.terms],
}));
