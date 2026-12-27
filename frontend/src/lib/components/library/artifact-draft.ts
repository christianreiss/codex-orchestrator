/** A subagent, command or reply style as its editor holds it: the whole file, and beside it the fields of its head. */
import type { ArtifactStorePayload, ArtifactView } from "#lib/api/types.ts";
import { asString, asStringArray } from "#lib/utils/artifact.ts";
import { headOf, splitTools } from "./frontmatter.ts";
import type { ArtifactTypeId } from "./library-types.ts";

/** `model` is empty where the document names none. */
export type ArtifactDraft = { body: string; description: string; model: string; color: string; tools: string; argumentHint: string };

export function readArtifact(type: ArtifactTypeId, data: Pick<ArtifactView, "body" | "description" | "model" | "frontmatter">): ArtifactDraft {
  const head = data.frontmatter ?? {};
  const tools = type === "commands" ? head["allowed-tools"] : head.tools;
  const hint = head["argument-hint"];
  return {
    body: data.body ?? "",
    description: data.description ?? "",
    model: data.model ?? "",
    color: asString(head.color),
    tools: (typeof tools === "string" ? splitTools(tools) : asStringArray(tools)).join(", "),
    // `[branch]` in a file reads as a list.
    argumentHint: Array.isArray(hint) ? `[${asStringArray(hint).join(", ")}]` : asString(hint),
  };
}

/**
 * What a save sends. The text carries the whole head, so a field goes along only when it was changed beside
 * the text, and as null when it was emptied. A text without a head gets them all.
 */
export function artifactFields(type: ArtifactTypeId, draft: ArtifactDraft, opened: ArtifactDraft): Omit<ArtifactStorePayload, "slug"> {
  const bare = !headOf(draft.body);
  const fields: Omit<ArtifactStorePayload, "slug"> = { body: draft.body };
  const send = (field: keyof ArtifactDraft): boolean => bare || draft[field] !== opened[field];
  const tools = splitTools(draft.tools);
  if (send("description")) fields.description = draft.description.trim() || null;
  if (type !== "output-styles" && send("model")) fields.model = draft.model || null;
  if (type === "subagents" && send("color")) fields.color = draft.color || null;
  if (type === "subagents" && send("tools")) fields.tools = tools.length ? tools : null;
  if (type === "commands" && send("tools")) fields.allowed_tools = tools.length ? tools : null;
  if (type === "commands" && send("argumentHint")) fields.argument_hint = draft.argumentHint.trim() || null;
  return fields;
}
