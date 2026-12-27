/** The words of the Agent rules page for what the server only numbers or names. */
import { axesModifiedFrom, matchingPreset, type AxisEnforcement, type SecurityLevels, type SecurityPreset } from "#lib/api/agentPolicyProfiles.ts";

export const ANSWER_LENGTHS: Record<number, { label: string; hint: string }> = {
  0: { label: "Full", hint: "As long as it needs, result first" },
  1: { label: "Trimmed", hint: "No preamble, no summary" },
  2: { label: "Concise", hint: "A short paragraph or four bullets" },
  3: { label: "Brief", hint: "Three sentences at most" },
  4: { label: "Minimal", hint: "One or two sentences" },
};

/**
 * What stands behind an area of freedom. It is said for every area, because a level the engines cannot
 * enforce must never look like one they do.
 */
export const ENFORCEMENT: ReadonlyArray<{ id: AxisEnforcement; label: string }> = [
  { id: "mechanical", label: "Enforced by the engines" },
  { id: "partial", label: "Partly enforced, partly asked for" },
  { id: "prose_only", label: "Only asked for in the text" },
];

/** "Standard", or "Standard, 2 changed" for levels that match no preset. */
export function freedomLabel(presets: readonly SecurityPreset[], levels: SecurityLevels | null): string {
  if (!levels || !presets.length) return "Not available";
  const exact = matchingPreset([...presets], levels);
  if (exact) return exact.label;
  const [nearest] = presets.map((preset) => ({ preset, changed: axesModifiedFrom(preset, levels).length })).sort((a, b) => a.changed - b.changed);
  return `${nearest!.preset.label}, ${nearest!.changed} changed`;
}

const SPELLED: Record<string, string> = { api: "API", browseros: "BrowserOS", mcp: "MCP" };
/** "api_keys_in_chat" as "API keys in chat". */
export function sectionName(id: string): string {
  const words = id.split("_").map((word) => SPELLED[word] ?? word).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const LEFT_OUT: Record<string, string> = {
  config_missing: "no fleet configuration yet",
  no_messaging_or_director: "needs Messaging or Git merges",
  no_models: "no models",
  not_vip: "VIP hosts only",
  unsupported_engine: "not for this engine",
};
/** Why the server left a section out, in the words of the console. */
export const leftOutWhy = (reason: string): string => LEFT_OUT[reason] ?? (reason.endsWith("disabled") ? "off" : reason.replaceAll("_", " "));
