/**
 * The Library's content types. Four of them (skills, subagents, commands,
 * reply styles) are plain named documents and share one list and one editor;
 * agent rules and memories have their own screens but live on the same type
 * switch.
 */
import type { Component } from "svelte";
import Layers from "@lucide/svelte/icons/layers";
import Bot from "@lucide/svelte/icons/bot";
import SquareTerminal from "@lucide/svelte/icons/square-terminal";
import Palette from "@lucide/svelte/icons/palette";
import Brain from "@lucide/svelte/icons/brain";
import ScrollText from "@lucide/svelte/icons/scroll-text";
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

/** One entry on the type switch. `href` is where the chip goes. */
export type LibraryTypeMeta = {
  id: LibraryTypeId;
  /** Plain label shown on the chip and in the page description. */
  label: string;
  /** The canonical term, kept as helper text. */
  canonical?: string;
  /** One line under the page title. */
  description: string;
  /** Claude-native content has no counterpart on any other engine; hidden while Claude is off fleet-wide. */
  claudeOnly: boolean;
  icon: Component;
};

/** Shown once, as the caption of the type switch, while a Claude-only type is open. */
export const CLAUDE_ONLY_NOTE = "Claude-only: synced to Claude Code hosts, ignored by every other engine.";

export const LIBRARY_TYPES: readonly LibraryTypeMeta[] = [
  {
    id: "skills", label: "Skills", icon: Layers, claudeOnly: false,
    description: "Reusable step-by-step procedures agents can invoke by name.",
  },
  {
    id: "agent-rules", label: "Agent rules", canonical: "fleet instructions · AGENTS.md", icon: ScrollText, claudeOnly: false,
    description: "The instructions every agent in the fleet starts from.",
  },
  {
    id: "memories", label: "Memories", icon: Brain, claudeOnly: false,
    description: "Durable notes agents keep across sessions, by fleet, project and host.",
  },
  {
    id: "subagents", label: "Subagents", icon: Bot, claudeOnly: true,
    description: "Focused assistants Claude can delegate to.",
  },
  {
    id: "commands", label: "Commands", canonical: "slash commands", icon: SquareTerminal, claudeOnly: true,
    description: "Reusable slash-command prompts.",
  },
  {
    id: "output-styles", label: "Reply styles", canonical: "output styles", icon: Palette, claudeOnly: true,
    description: "How Claude formats and phrases its replies.",
  },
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

export type StatusBadge = { label: string; variant: "secondary" };

/** What the shared list shows for one document, whatever API it came from. */
export type LibraryRow = {
  slug: string;
  name: string;
  description: string | null;
  /** Only an exception earns a chip: a managed or imported source, or a deleted document. A healthy row has none. */
  status: StatusBadge | null;
  updatedAt: string | null;
  /** Managed or synchronized rows cannot be deleted from the console. */
  locked: boolean;
  /** Soft-deleted: hosts no longer get it, and the only action left is Restore in the editor. */
  deleted: boolean;
};

/** The one sentence every delete surface (list, editor, dialog) uses for what deleting means. */
export function deleteConsequence(singular: string): string {
  return `Hosts stop receiving this ${singular}. You can bring it back with Restore, or by creating it again with the same slug.`;
}

export type CreateInput = { slug: string; name: string; description: string };

export type DocListConfig = {
  id: DocTypeId;
  /** "skill", "subagent", "reply style": used in buttons, toasts and dialogs. */
  singular: string;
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

function skillStatus(row: SkillRow): StatusBadge | null {
  if (row.deleted_at) return { label: "deleted", variant: "secondary" };
  if (row.source_type?.trim()) {
    return { label: row.source_type.toLowerCase().includes("mattpocock") ? "Matt Pocock" : row.source_type, variant: "secondary" };
  }
  if (row.managed) return { label: "managed", variant: "secondary" };
  return null;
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
    status: row.deleted_at ? { label: "deleted", variant: "secondary" } : null,
    updatedAt: row.updated_at ?? null,
    locked: false,
    deleted: !!row.deleted_at,
  };
}

function artifactConfig(
  id: ArtifactTypeId,
  api: ClaudeArtifactApi,
  keys: { all: readonly string[]; list: () => readonly string[] },
  text: Pick<DocListConfig, "singular" | "slugPlaceholder" | "descriptionPlaceholder" | "emptyDescription">,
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
    hasDisplayName: true,
    slugPlaceholder: "e.g. project-coordination",
    descriptionPlaceholder: "When this skill should be invoked…",
    emptyDescription: "Skills give agents reusable step-by-step procedures they can invoke by name.",
    listKey: ["skills"],
    invalidateKey: ["skills"],
    load: async () =>
      (await skillsApi.list()).skills.map((row) => ({
        slug: row.slug,
        name: row.display_name || row.slug,
        description: row.description ?? null,
        status: skillStatus(row),
        updatedAt: row.updated_at ?? null,
        locked: !!row.managed || !!row.source_type?.trim(),
        deleted: !!row.deleted_at,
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
    slugPlaceholder: "e.g. code-reviewer",
    descriptionPlaceholder: "When this subagent should be invoked…",
    emptyDescription: "Subagents are focused, reusable assistants Claude can delegate to. Create one to get started.",
  }),
  commands: artifactConfig("commands", commandsApi, commandsKeys, {
    singular: "command",
    slugPlaceholder: "e.g. review",
    descriptionPlaceholder: "What this command does…",
    emptyDescription: "Commands are reusable slash-command prompts Claude can run on demand.",
  }),
  "output-styles": artifactConfig("output-styles", outputStylesApi, outputStylesKeys, {
    singular: "reply style",
    slugPlaceholder: "e.g. concise",
    descriptionPlaceholder: "What this reply style changes…",
    emptyDescription: "Reply styles change how Claude formats and phrases its responses.",
  }),
};

/** API + query keys for the three Claude-native document types. */
export const ARTIFACT_APIS: Record<ArtifactTypeId, { api: ClaudeArtifactApi; keys: typeof subagentsKeys }> = {
  subagents: { api: subagentsApi, keys: subagentsKeys },
  commands: { api: commandsApi, keys: commandsKeys },
  "output-styles": { api: outputStylesApi, keys: outputStylesKeys },
};
