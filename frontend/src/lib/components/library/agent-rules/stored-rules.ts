/** The agent rules as the server stores them and as the editor holds them. */
import type { SecurityAxisId, SecurityLevels } from "#lib/api/agentPolicyProfiles.ts";
import type { AgentPolicyModuleId, AgentsDocument } from "#lib/api/types.ts";
import { sameValue, type Stored } from "../arrival.ts";

export type Rules = {
  modules: AgentPolicyModuleId[];
  custom: string;
  /** The text itself, which Manual writes. */
  content: string;
  /** The text the parts make. */
  composed: string;
  /** It was put together from parts. One written by hand was not. */
  built: boolean;
};

export const NO_RULES: Rules = { modules: [], custom: "", content: "", composed: "", built: true };

/**
 * The newest version, also while hosts are locked to an older one: the next save replaces it. One written by
 * hand has no parts to restore, so every default part is on and its text stands under Custom instructions;
 * nothing of that is stored until Save.
 */
export function storedRules(data: Partial<Pick<AgentsDocument, "content" | "builder_state" | "builder_catalog" | "newest" | "revision">>): Stored<Rules> {
  const { content = "", builder_state: parts } = data.newest ?? data;
  if (parts) return { revision: data.revision, value: { modules: [...parts.enabled_modules], custom: parts.custom_instructions, content, composed: content, built: true } };
  const modules = (data.builder_catalog?.modules ?? []).filter((module) => module.default_enabled).map((module) => module.id as AgentPolicyModuleId);
  return { revision: data.revision, value: { modules, custom: content.trim(), content, composed: "", built: false } };
}

/** What a mode changes: the text, or the parts and the operator's own words. The order of the parts is the server's business. */
export const rulesKey = (rules: Rules, byHand: boolean): unknown => (byHand ? rules.content : [rules.modules.toSorted(), rules.custom]);

/** The words of one editor. */
const half = ({ modules, custom, content }: Rules, byHand: boolean): Partial<Rules> => (byHand ? { content } : { modules, custom });
/** Unsaved words of the editor that is not open, or null: whatever happens to the open one, they come back with their mode. */
export const closedDraft = (draft: Rules, stored: Rules, byHand: boolean): Partial<Rules> | null =>
  sameValue(rulesKey(draft, !byHand), rulesKey(stored, !byHand)) ? null : half(draft, !byHand);
/** What the operator wrote of a draft: the open editor as it stands, the closed one only where it has unsaved words. */
export const ownRules = (draft: Rules, stored: Rules, byHand: boolean): Partial<Rules> => ({ ...half(draft, byHand), ...closedDraft(draft, stored, byHand) });

/** The areas a draft of the freedom levels changes. An area somebody else has set to the same level is none of them. */
export const changedLevels = (draft: Partial<SecurityLevels>, stored: SecurityLevels): Partial<SecurityLevels> =>
  Object.fromEntries(Object.entries(draft).filter(([id, level]) => stored[id as SecurityAxisId] !== level));

/** How many versions a new limit deletes; 0 keeps every one. */
export const deletedBy = (keep: number, stored: number): number => (keep > 0 ? Math.max(0, stored - keep) : 0);
