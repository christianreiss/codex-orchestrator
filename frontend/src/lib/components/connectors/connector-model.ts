/** The chat apps, and what a scope allows: four parts, each with its line in words and the fields that belong to it. */
import type { Connection, Policy, Scope } from "#lib/api/connectors.ts";

export type AppId = keyof Policy["providers"];
export const CHAT_APPS = [
  { id: "chatgpt", name: "ChatGPT", engine: "codex" },
  { id: "claude", name: "Claude", engine: "claude" },
  { id: "grok", name: "Grok", engine: "grok" },
  { id: "kimi", name: "Kimi Code", engine: "kimi" },
] as const;
export type ChatApp = (typeof CHAT_APPS)[number];
export const chatApp = (id: string): ChatApp | undefined => CHAT_APPS.find((app) => app.id === id);
export const appName = (id: string): string => chatApp(id)?.name ?? id;

export type Access = "ro" | "rw";
const WORDS: Record<Access, string> = { ro: "Read only", rw: "Read and write" };
export const accessOptions = (most: Access = "rw") => [{ value: "off", label: "No access" }, { value: "ro", label: WORDS.ro }, ...(most === "rw" ? [{ value: "rw", label: WORDS.rw }] : [])];

export type PartId = "hosts" | "projects" | "shared" | "tools";
type Area = { id: string; label: string };
/** A riskier right. It means nothing without `access` to its `area`, so it is offered and kept only with it. */
type Right = { id: string; label: string; hint?: string; area: string; access: Access };
export const PARTS: readonly { id: PartId; label: string; areas: readonly Area[]; rights: readonly Right[] }[] = [
  {
    id: "hosts", label: "Hosts and agents",
    areas: [{ id: "hosts", label: "Hosts" }, { id: "coordination", label: "Agents on them" }],
    rights: [{ id: "delegate", label: "Give agents work", hint: "An agent then does anything it may do on its host.", area: "coordination", access: "rw" }],
  },
  { id: "projects", label: "Projects", areas: [{ id: "projects", label: "Projects" }], rights: [{ id: "delete", label: "Delete projects", hint: "For good, with everything in them.", area: "projects", access: "rw" }] },
  {
    id: "shared", label: "Shared fleet data",
    areas: [{ id: "memory", label: "Memory" }, { id: "content", label: "Skills and secrets" }, { id: "workflows", label: "Workflows" }, { id: "feedback", label: "Feedback" }],
    rights: [{ id: "secrets.metadata", label: "See which secrets exist", area: "content", access: "ro" }, { id: "secrets.reveal", label: "Read the values of secrets", area: "content", access: "ro" }],
  },
  { id: "tools", label: "Tools", areas: [], rights: [] },
];
const part = (id: PartId) => PARTS.find((entry) => entry.id === id)!;
export const reaches = (scope: Scope, right: Right): boolean => scope.categories[right.area] === "rw" || scope.categories[right.area] === right.access;

/** `into` with one part taken from `from`: a part is edited and saved without touching the others. */
export function takePart(id: PartId, from: Scope, into: Scope): Scope {
  const { areas, rights } = part(id);
  const categories = { ...into.categories };
  for (const area of areas) {
    const access = from.categories[area.id];
    if (access) categories[area.id] = access;
    else delete categories[area.id];
  }
  const own = (name: string) => rights.some((right) => right.id === name);
  return {
    ...into,
    categories,
    sensitive: [...into.sensitive.filter((name) => !own(name)), ...from.sensitive.filter(own)],
    ...(id === "hosts" ? { hosts: from.hosts } : id === "projects" ? { projects: from.projects } : id === "shared" ? { global: from.global } : { tools: from.tools }),
  };
}

export function samePart(id: PartId, a: Scope, b: Scope): boolean {
  const { areas, rights } = part(id);
  const key = (scope: Scope) => JSON.stringify([
    areas.map((area) => scope.categories[area.id] ?? "off"),
    rights.map((right) => scope.sensitive.includes(right.id)),
    id === "hosts" ? [...scope.hosts].sort((x, y) => x - y) : id === "projects" ? [...scope.projects].sort() : id === "shared" ? scope.global : [...scope.tools].sort(),
  ]);
  return key(a) === key(b);
}

/** A change of access takes the rights with it that no longer mean anything. */
export function setAccess(scope: Scope, area: string, access: string): Scope {
  const categories = { ...scope.categories };
  if (access === "ro" || access === "rw") categories[area] = access;
  else delete categories[area];
  const next = { ...scope, categories };
  const rights = PARTS.flatMap((entry) => entry.rights);
  return { ...next, sensitive: scope.sensitive.filter((name) => { const right = rights.find((entry) => entry.id === name); return !right || right.area !== area || reaches(next, right); }) };
}

/** One part in words ("3 of 12 · Read only"). Without `totals` it leaves the count out, for a place that names the objects. */
export function partValue(id: PartId, scope: Scope, totals?: { hosts: number; projects: number }): string {
  const { hosts, coordination, projects } = scope.categories;
  const may = (name: string) => scope.sensitive.includes(name) && part(id).rights.some((right) => right.id === name && reaches(scope, right));
  const some = (picked: number, total: number | undefined) => (picked === 0 ? "None picked" : total !== undefined && (picked === total ? `All ${total}` : `${picked} of ${total}`));
  const words = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" · ");
  if (id === "hosts") {
    if (!hosts && !coordination) return "No access";
    return words(some(scope.hosts.length, totals?.hosts), WORDS[hosts === "rw" || coordination === "rw" ? "rw" : "ro"], coordination && (may("delegate") ? "gives agents work" : "sees agents"));
  }
  if (id === "projects") return projects ? words(some(scope.projects.length, totals?.projects), WORDS[projects], may("delete") && "may delete") : "No access";
  if (id === "tools") return scope.tools.length ? `${scope.tools.length} picked` : "All";
  if (!scope.global) return "No access";
  const areas = part("shared").areas.filter((area) => scope.categories[area.id]).map((area) => (area.id === "content" ? "Skills" : area.label));
  return [...areas, may("secrets.reveal") ? "Secret values" : may("secrets.metadata") && "Secret names"].filter(Boolean).join(", ") || "Nothing picked";
}

/** What a consent can offer: a part the policy leaves empty is not shown at all. */
export function offered(id: PartId, limit: Scope): boolean {
  return id === "tools" || ((id !== "shared" || limit.global) && part(id).areas.some((area) => limit.categories[area.id]));
}

/** Consent starts with looking at hosts and projects, as far as the policy allows it, and with none of them picked. */
export function firstScope(limit: Scope): Scope {
  const categories: Scope["categories"] = {};
  for (const area of ["hosts", "projects"]) if (limit.categories[area]) categories[area] = "ro";
  return { categories, tools: [], hosts: [], projects: [], global: false, sensitive: [] };
}

/** The connections a policy ends once it is saved: all of them when it switches connectors off, else those of an app it no longer allows. */
export const endedBy = (policy: Policy, connections: readonly Connection[]): Connection[] =>
  connections.filter((connection) => !policy.enabled || !policy.providers[connection.provider as AppId]);
