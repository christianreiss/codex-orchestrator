/**
 * The Library's kinds. Skills, subagents, commands and reply styles are plain named documents that
 * share one list and one editor; agent rules and memories have screens of their own under the same tabs.
 */
import type { Component } from "svelte";
import ClaudeMark from "./ClaudeMark.svelte";
import { skillsApi } from "#lib/api/skills.ts";
import { subagentsApi, subagentsKeys } from "#lib/api/subagents.ts";
import { commandsApi, commandsKeys } from "#lib/api/commands.ts";
import { outputStylesApi, outputStylesKeys } from "#lib/api/outputStyles.ts";
import type { ClaudeArtifactApi } from "#lib/api/claudeArtifacts.ts";
import type { ArtifactView, SkillRow } from "#lib/api/types.ts";

export type DocTypeId = "skills" | "subagents" | "commands" | "output-styles";
export type LibraryTypeId = DocTypeId | "agent-rules" | "memories";

export const DOC_TYPE_IDS: readonly DocTypeId[] = ["skills", "subagents", "commands", "output-styles"];
export const ARTIFACT_TYPE_IDS = ["subagents", "commands", "output-styles"] as const;
export type ArtifactTypeId = (typeof ARTIFACT_TYPE_IDS)[number];

export function isDocType(value: string | null | undefined): value is DocTypeId {
  return !!value && (DOC_TYPE_IDS as readonly string[]).includes(value);
}
export function isArtifactType(value: string | null | undefined): value is ArtifactTypeId {
  return !!value && (ARTIFACT_TYPE_IDS as readonly string[]).includes(value);
}

export type LibraryTypeMeta = {
  id: LibraryTypeId;
  label: string;
  /** Claude Code reads it, no other engine does: its tab carries Claude's logo, and is gone while Claude is off fleet-wide. */
  claudeOnly: boolean;
  icon?: Component<{ class?: string }>;
};

export const LIBRARY_TYPES: readonly LibraryTypeMeta[] = [
  { id: "skills", label: "Skills", claudeOnly: false },
  { id: "agent-rules", label: "Agent rules", claudeOnly: false },
  { id: "memories", label: "Memories", claudeOnly: false },
  { id: "subagents", label: "Subagents", claudeOnly: true, icon: ClaudeMark },
  { id: "commands", label: "Commands", claudeOnly: true, icon: ClaudeMark },
  { id: "output-styles", label: "Reply styles", claudeOnly: true, icon: ClaudeMark },
];

/** The types to offer: Claude-native ones disappear while Claude is switched off fleet-wide. */
export function offeredLibraryTypes(claudeEnabled: boolean): readonly LibraryTypeMeta[] {
  return claudeEnabled ? LIBRARY_TYPES : LIBRARY_TYPES.filter((entry) => !entry.claudeOnly);
}

export function libraryTypeMeta(id: LibraryTypeId): LibraryTypeMeta {
  return LIBRARY_TYPES.find((entry) => entry.id === id) ?? LIBRARY_TYPES[0]!;
}

export function parseLibraryType(value: string | null | undefined): LibraryTypeId {
  return LIBRARY_TYPES.some((entry) => entry.id === value) ? (value as LibraryTypeId) : "skills";
}

export function libraryListHref(type: LibraryTypeId): string {
  if (type === "agent-rules") return "/library/agent-rules";
  return type === "skills" ? "/library" : `/library?type=${type}`;
}

export function libraryDocHref(type: DocTypeId, slug: string): string {
  return `/library/${type}/${encodeURIComponent(slug)}`;
}

// ---- list configuration -----------------------------------------------------

/** What the shared list shows for one document, whatever API it came from. */
export type LibraryRow = {
  slug: string;
  name: string;
  description: string | null;
  /** Where it comes from when it is not this fleet's own ("Built in", "Matt Pocock"). Such a document is read-only here. */
  source: string | null;
  updatedAt: string | null;
  /** Hosts no longer get it; Restore brings it back. */
  deletedAt: string | null;
};

export const capitalized = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

/** The slug a name leads to: "Deploy verify" becomes "deploy-verify". */
export const slugOf = (name: string): string => name.trim().toLowerCase().replace(/[^a-z0-9._]+/g, "-").replace(/^[-._]+|-+$/g, "");

/** The one sentence every delete surface (list, editor) uses for what deleting means. */
export const deleteConsequence = (singular: string): string => `Hosts stop getting this ${singular}. Restore brings it back.`;

export type CreateInput = { slug: string; name: string; description: string };

export type DocListConfig = {
  id: DocTypeId;
  /** "skill", "subagent", "reply style": used in buttons, toasts and dialogs. */
  singular: string;
  plural: string;
  /** Skills carry a display name distinct from the slug at creation time. */
  hasDisplayName: boolean;
  slugPlaceholder: string;
  descriptionPlaceholder: string;
  emptyDescription: string;
  /** Query key of the list, and the prefix that invalidates list and details. */
  listKey: readonly string[];
  invalidateKey: readonly string[];
  load: () => Promise<LibraryRow[]>;
  create: (input: CreateInput) => Promise<{ slug: string }>;
  remove: (slug: string) => Promise<unknown>;
  /** Brings a deleted document back by storing it again as it was saved. */
  restore: (slug: string) => Promise<unknown>;
  deleteNote: string;
};

/** Where a skill comes from; null for the fleet's own. */
export function skillSource(row: Pick<SkillRow, "managed" | "source_type">): string | null {
  const type = row.source_type?.trim();
  if (type) return type.toLowerCase().includes("mattpocock") ? "Matt Pocock" : type;
  return row.managed ? "Built in" : null;
}

function skillManifest({ slug, name, description }: CreateInput): string {
  const title = name || slug;
  const desc = description || "Describe when this skill should be invoked.";
  return `---\nname: ${title}\ndescription: ${desc}\n---\n\n# ${title}\n\n## When to use\n\n${desc}\n\n## Steps\n\n1. ...\n`;
}

function artifactRow(row: ArtifactView): LibraryRow {
  return {
    slug: row.slug,
    name: row.display_name || row.slug,
    description: row.description,
    source: null,
    updatedAt: row.updated_at ?? null,
    deletedAt: row.deleted_at ?? null,
  };
}

function artifactConfig(
  id: ArtifactTypeId,
  api: ClaudeArtifactApi,
  keys: { all: readonly string[]; list: () => readonly string[] },
  text: Pick<DocListConfig, "singular" | "plural" | "slugPlaceholder" | "descriptionPlaceholder" | "emptyDescription">,
): DocListConfig {
  return {
    id,
    ...text,
    hasDisplayName: false,
    listKey: keys.list(),
    invalidateKey: keys.all,
    load: async () => (await api.list()).artifacts.map(artifactRow),
    create: ({ slug, description }) => api.store({ slug, description, body: "" }),
    remove: (slug) => api.delete(slug),
    restore: async (slug) => {
      const data = await api.get(slug);
      const tools = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []);
      const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
      return api.store({
        slug,
        description: data.description ?? "",
        model: data.model || undefined,
        body: data.body ?? "",
        ...(id === "subagents" ? { color: text(data.frontmatter?.color), tools: tools(data.frontmatter?.tools) } : {}),
        ...(id === "commands" ? { argument_hint: text(data.frontmatter?.argument_hint), allowed_tools: tools(data.frontmatter?.allowed_tools) } : {}),
      });
    },
    deleteNote: deleteConsequence(text.singular),
  };
}

export const DOC_LISTS: Record<DocTypeId, DocListConfig> = {
  skills: {
    id: "skills",
    singular: "skill",
    plural: "skills",
    hasDisplayName: true,
    slugPlaceholder: "project-coordination",
    descriptionPlaceholder: "Use it when …",
    emptyDescription: "A skill is a procedure agents can call by name.",
    listKey: ["skills"],
    invalidateKey: ["skills"],
    load: async () =>
      (await skillsApi.list()).skills.map((row) => ({
        slug: row.slug,
        name: row.display_name || row.slug,
        description: row.description ?? null,
        source: skillSource(row),
        updatedAt: row.updated_at ?? null,
        deletedAt: row.deleted_at ?? null,
      })),
    create: (input) =>
      skillsApi.store({ slug: input.slug, display_name: input.name, description: input.description, manifest: skillManifest(input) }),
    remove: (slug) => skillsApi.delete(slug),
    restore: async (slug) => {
      const data = await skillsApi.get(slug);
      return skillsApi.store({ slug, manifest: data.manifest ?? "", display_name: data.display_name ?? undefined, description: data.description ?? undefined });
    },
    deleteNote: deleteConsequence("skill"),
  },
  subagents: artifactConfig("subagents", subagentsApi, subagentsKeys, {
    singular: "subagent",
    plural: "subagents",
    slugPlaceholder: "code-reviewer",
    descriptionPlaceholder: "Use it when …",
    emptyDescription: "A subagent is an assistant Claude hands a task to.",
  }),
  commands: artifactConfig("commands", commandsApi, commandsKeys, {
    singular: "command",
    plural: "commands",
    slugPlaceholder: "review",
    descriptionPlaceholder: "Reviews the current diff",
    emptyDescription: "A command is a prompt you start in Claude Code with a slash.",
  }),
  "output-styles": artifactConfig("output-styles", outputStylesApi, outputStylesKeys, {
    singular: "reply style",
    plural: "reply styles",
    slugPlaceholder: "concise",
    descriptionPlaceholder: "Short answers, result first",
    emptyDescription: "A reply style changes how Claude words its answers.",
  }),
};

/** API + query keys for the three Claude-native document types. */
export const ARTIFACT_APIS: Record<ArtifactTypeId, { api: ClaudeArtifactApi; keys: typeof subagentsKeys }> = {
  subagents: { api: subagentsApi, keys: subagentsKeys },
  commands: { api: commandsApi, keys: commandsKeys },
  "output-styles": { api: outputStylesApi, keys: outputStylesKeys },
};
