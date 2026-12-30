/**
 * Which tab of /engines an anchor belongs to. A row opens itself when the hash names it, so the page
 * only brings the right engine on screen. Pure, so `node --test` can load it.
 */
import type { Engine } from "../../constants/engines";

/** `codex-defaults`, `claude-client`, `grok-danger`, `kimi-native-settings`: a row or group of one engine. */
const ENGINE_ANCHOR = /^(codex|claude|grok|kimi)-[a-z-]+$/;

/** The engine whose tab holds `#hash`. Null for page-level (`#engine-state`, `#defaults`) and unknown anchors: the current tab stays. */
export function tabEngineForHash(hash: string): Engine | null {
  const id = hash.replace(/^#/, "");
  if (id === "cdx-silent") return "codex";
  return (ENGINE_ANCHOR.exec(id)?.[1] as Engine | undefined) ?? null;
}

/** Rows inside the folded "Expert" part of an engine's page. */
const EXPERT_ANCHOR = /^(?:(?:codex|claude|grok|kimi)-(?:expert|native-settings)|codex-profile-settings|(?:grok|kimi)-advanced|claude-(?:env|hooks|status-line|settings-json))$/;

/** Whether `#hash` names a row of the "Expert" part, which then has to be open. */
export function isExpertAnchor(hash: string): boolean {
  return EXPERT_ANCHOR.test(hash.replace(/^#/, ""));
}

/** Sections that used to live on /engines and moved; the hash keeps its name on the new page. */
const MOVED_ANCHORS: Record<string, string> = {
  "quota-enforcement": "/limits",
  "cxx-rollout": "/settings",
  chatty: "/settings",
};

/** Base-relative `/page#hash` for a section that moved off /engines, else null. */
export function movedAnchorTarget(hash: string): string | null {
  const id = hash.replace(/^#/, "");
  const page = MOVED_ANCHORS[id];
  return page ? `${page}#${id}` : null;
}
