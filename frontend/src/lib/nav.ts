/**
 * The console route registry.
 *
 * Navigation is data rather than markup: the sidebar, the settings menu, the
 * phone menu, the command palette, breadcrumbs, document titles and active
 * states all consume the same records. A page gets one stable id and one
 * place; labels are never copied into an individual shell component.
 *
 * Four places exist, and every page has exactly one (`NAV-1`):
 *
 *   `rail`      a destination in the sidebar, always visible under its plain
 *               name. A group adds a quiet heading; it never folds.
 *   `parent`    a page that belongs to a rail destination (Questions under
 *               Projects) or to Settings (Usage limits). Its parent's tabs or
 *               the settings menu list it, and the parent stays lit.
 *   `help`      the manual, beside the account in the sidebar's foot.
 *   `mode`      Iris Chat, the other mode of the same frame: the switch at
 *               the head of the sidebar leads there (ModeSwitch).
 *
 * The `routes/(group)` directories only keep the source tree tidy; no URL
 * depends on the grouping.
 */
import {
  AppWindow,
  Archive,
  BookOpen,
  Bot,
  CalendarClock,
  CircleArrowUp,
  CircleUser,
  FileUp,
  Gauge,
  GitMerge,
  History,
  House,
  KeyRound,
  Library,
  Lightbulb,
  ListChecks,
  Lock,
  MessageSquareShare,
  MessageSquareText,
  MessageCircle,
  MessagesSquare,
  Plug,
  RadioTower,
  ScrollText,
  Server,
  Settings,
  SlidersHorizontal,
  SquareKanban,
  SquareTerminal,
  UserRoundCog,
  Users,
  Workflow,
} from "@lucide/svelte";
import type { Component } from "svelte";
import type { Engine } from "#lib/constants/engines.ts";
import { SETTINGS_GROUP_LABEL, isSettingsGroup, type SettingsGroup } from "#lib/components/settings/settings-anchors.ts";
import { PRODUCT_NAME } from "#lib/product.ts";

/** The sidebar's groups, in order. `main` carries no heading: it is what the console is about. */
export type RailGroupId = "main" | "automation" | "between" | "knowledge" | "system";

export interface NavItem {
  /** Stable identifier for tests, analytics-free command ids, and persisted UI state. */
  id: string;
  /** The sidebar group that lists the page. Exactly one of `rail`, `parent`, `help` and `mode` is set. */
  rail?: RailGroupId;
  /** The rail destination this page belongs to; `settings` puts it into the settings menu. */
  parent?: string;
  /** Listed beside the account in the sidebar's foot. */
  help?: true;
  /** Reached by the mode switch, not by an entry. */
  mode?: true;
  /** Canonical client route, without SvelteKit's /admin base. */
  route: string;
  label: string;
  /** One short line: what you find there. Shown in menus, the palette and the settings index. */
  description: string;
  keywords: string[];
  icon: Component;
  /** A route matcher where a simple route prefix is not sufficient. */
  match?: RegExp;
  /**
   * The one engine this destination serves. Its navigation entry is annotated
   * while that engine is switched off fleet-wide; it is never hidden, since
   * the content stays editable.
   */
  engine?: Engine;
  /**
   * A destination the sidebar lists only while its module has something to show
   * (`navItemVisible`). The page itself, and the command palette, stay reachable:
   * a module that is off keeps its switch on its own page.
   */
  gate?: NavGate;
}

/** The modules whose navigation entry follows the module's state. */
export type NavGate = "plans" | "browser";

/** Whether the sidebar and the phone menu list `item`: ungated, or its module says so, or it is the current page. */
export function navItemVisible(item: Pick<NavItem, "gate">, open: Readonly<Partial<Record<NavGate, boolean>>>): boolean {
  return !item.gate || open[item.gate] === true;
}

export interface RailGroup {
  id: RailGroupId;
  /** Absent for the first group, whose entries explain themselves. */
  label?: string;
  items: NavItem[];
}

/** One entry of the settings menu: a page of its own, or one group of the Settings page (`?group=`). */
export interface SettingsEntry {
  id: string;
  label: string;
  description: string;
  icon: Component;
  /** Base-relative href, with the query that selects a group of the Settings page. */
  href: string;
  keywords: string[];
  /** The page, unless this is a group of the Settings page. */
  item?: NavItem;
  group?: SettingsGroup;
}

export interface SettingsSection {
  id: string;
  label: string;
  entries: SettingsEntry[];
}

/** A compact, route-derived trail: the page header shows its ancestors, Chatty its last part. */
export interface Breadcrumb {
  label: string;
  /** Canonical route for every ancestor; omit it for the current location. */
  route?: string;
}

/** Order within a group is the order here. */
export const NAV: NavItem[] = [
  {
    id: "overview", rail: "main", route: "/dashboard", label: "Overview",
    description: "What needs you, then usage and engines", keywords: ["home", "health", "usage", "attention", "needs you", "dashboard"], icon: House,
  },
  {
    id: "agents", rail: "main", route: "/agents", label: "Agents",
    description: "Running agents, live, and a chat with each",
    keywords: ["clients", "topology", "sessions", "wrappers", "live", "presence", "working", "graph", "connections", "communicator", "remote sessions", "conference", "conferences", "cdx", "clx", "cgx", "ckx"], icon: RadioTower,
  },
  {
    id: "projects", rail: "main", route: "/projects", label: "Projects",
    description: "Boards, documents and reports", keywords: ["coordination", "todos", "notes", "board"], icon: SquareKanban,
  },
  {
    id: "project-questions", parent: "projects", route: "/project-questions", label: "Questions",
    description: "Questions and decisions waiting for your answer", keywords: ["inbox", "answers", "decisions", "asked", "board questions"], icon: MessagesSquare,
  },
  {
    id: "project-changelog", parent: "projects", route: "/project-changelog", label: "Changelog",
    description: "What changed across all projects, and why", keywords: ["changes", "history", "release notes"], icon: History,
  },
  {
    id: "hosts", rail: "main", route: "/hosts", label: "Hosts",
    description: "Machines, their status and access", keywords: ["machines", "installers", "auth", "servers", "access requests", "temporary access", "approval", "insecure"], icon: Server, // slop-ok: a search term people still type, never shown
  },
  {
    id: "provider-accounts", rail: "main", route: "/accounts", label: "Accounts",
    description: "Provider sign-ins and how much of each is used", keywords: ["accounts", "chatgpt", "claude", "grok", "kimi", "quota", "credentials", "balance", "providers"], icon: UserRoundCog,
  },
  {
    id: "chat", mode: true, route: "/chat", label: "Chat",
    description: "A general assistant with its own history and memory", keywords: ["iris chat", "assistant", "ask", "question", "write"], icon: MessageCircle,
  },
  {
    id: "workflows", rail: "automation", route: "/workflows", label: "Workflows",
    description: "Reusable instructions, shared runs and reports", keywords: ["tasks", "runs", "evaluation", "reports"], icon: Workflow,
  },
  {
    id: "plans", rail: "automation", route: "/plans", label: "Plans",
    description: "Long tasks: steps, decisions, resources", keywords: ["plan", "steps", "decisions", "resources", "ledger", "coordinator", "long task", "review"], icon: ListChecks, gate: "plans",
  },
  {
    id: "schedules", rail: "automation", route: "/schedules", label: "Wake-ups",
    description: "Agents woken at a set time", keywords: ["timed wake-ups", "schedules", "wake", "cron", "schedule", "interval", "resume"], icon: CalendarClock,
  },
  {
    id: "browser", rail: "automation", route: "/browser", label: "Browser",
    description: "The browser your agents share, live", keywords: ["website", "web", "login", "sign in", "screen", "neo", "browseros", "captcha", "take over"], icon: AppWindow, gate: "browser",
  },
  {
    id: "agent-messaging", rail: "between", route: "/agent-messaging", label: "Messaging",
    description: "What agents write to each other", keywords: ["messages", "agent messaging", "agents", "codex", "claude", "grok", "kimi", "relay", "delivery"], icon: MessageSquareShare,
  },
  {
    id: "git-director", rail: "between", route: "/git-director", label: "Git merges",
    description: "Who works where, and whose merge is next", keywords: ["git director", "git-director", "git", "worktree", "merge", "branch", "lease", "clone"], icon: GitMerge,
  },
  {
    id: "transfers", rail: "between", route: "/transfers", label: "Shared files",
    description: "Files agents hand each other", keywords: ["transfers", "file transfer", "file", "upload", "download", "artifact", "ttl", "expiry"], icon: FileUp,
  },
  {
    id: "advisor", rail: "between", route: "/advisor", label: "Advisor",
    description: "Second opinions agents ask for", keywords: ["advisor", "fleet advisor", "second opinion", "advisor_ask", "verdict", "review", "tier check"], icon: Lightbulb,
  },
  {
    id: "library", rail: "knowledge", route: "/library", label: "Library",
    description: "Skills, agent rules, memories and reply styles",
    keywords: ["skills", "skill", "instructions", "agent rules", "agents.md", "claude.md", "memory", "memories", "subagents", "commands", "output styles", "reply styles"], icon: Library,
    match: /^\/library(?:\/|$)/,
  },
  {
    id: "secrets", rail: "knowledge", route: "/secrets", label: "Secrets",
    description: "Credentials agents can read", keywords: ["access", "credential", "credentials", "vault", "mcp", "secret_get"], icon: Lock,
  },
  {
    id: "activity", rail: "system", route: "/activity", label: "Activity",
    description: "What changed in the fleet, and who did it", keywords: ["audit", "logs", "events", "diagnostics", "troubleshooting"], icon: ScrollText,
  },
  {
    id: "reports", rail: "system", route: "/reports", label: "Feedback",
    description: `Bugs and requests about ${PRODUCT_NAME} itself`, keywords: ["reports", "feedback", "bugs", "features", "improvements"], icon: MessageSquareText,
  },
  {
    id: "settings", rail: "system", route: "/settings", label: "Settings",
    description: "Everything you can set, in one place", keywords: ["rollout", "canary", "rtk", "supervisor", "chatty", "policies", "dns", "prune", "retention", "auto-update", "coordination", "project rooms", "host rooms", "resource claims", "preferences", "configure"], icon: Settings,
  },
  {
    id: "engines", parent: "settings", route: "/engines", label: "Engines",
    description: "Switch engines on or off, default models and versions",
    keywords: ["models", "effort", "defaults", "versions", "codex", "claude", "grok", "kimi", "sync", "native config", "danger"], icon: SlidersHorizontal,
  },
  {
    id: "limits", parent: "settings", route: "/limits", label: "Usage limits",
    description: "When to warn, when to stop, which provider to suggest",
    keywords: ["quota", "limit", "usage", "warnings", "resume", "provider recommendation", "hard", "soft"], icon: Gauge,
  },
  {
    id: "people", parent: "settings", route: "/people", label: "People",
    description: "Who can sign in to this console", keywords: ["users", "admin users", "roles", "access", "accounts", "sign in", "wipe"], icon: Users,
  },
  {
    id: "api-keys", parent: "settings", route: "/api-keys", label: "API keys",
    description: "App keys and who answers each API",
    keywords: [
      "keys", "access", "gateway", "openai", "anthropic", "grok", "kimi", "proxy", "availability", "routing", "answered by",
      "provider keys", "provider api keys", "xai", "moonshot", "upstream", "source", "fallback", "failover", "billing", "pay as you go",
    ], icon: KeyRound,
  },
  {
    id: "connectors", parent: "settings", route: "/connectors", label: "Connectors",
    description: "Let AI chat apps read the fleet", keywords: ["oauth", "chat apps", "chatgpt", "claude", "grok", "kimi"], icon: Plug,
  },
  {
    id: "external-clients", parent: "settings", route: "/external-clients", label: "External clients",
    description: "Bots and bridges that take part in messaging", keywords: ["bot", "hermes", "bridge", "trust", "key", "non-fleet", "external", "communication interface"], icon: Bot,
  },
  {
    id: "account", parent: "settings", route: "/account", label: "My account",
    description: "Your sign-in, appearance and paired devices", keywords: ["password", "passkeys", "appearance", "theme", "devices", "profile"], icon: CircleUser,
    match: /^\/account(?:\/|$)/,
  },
  {
    id: "manual", help: true, route: "/manual", label: "Manual",
    description: "How everything works", keywords: ["help", "docs", "documentation"], icon: BookOpen,
  },
];

const byId = new Map(NAV.map((item) => [item.id, item]));

/** The registry record of a page; throws on an id the registry does not know. */
export function navItem(id: string): NavItem {
  const item = byId.get(id);
  if (!item) throw new Error(`Unknown page ${id}`);
  return item;
}

const RAIL_LABELS: { id: RailGroupId; label?: string }[] = [
  { id: "main" },
  { id: "automation", label: "Automation" },
  { id: "between", label: "Between agents" },
  { id: "knowledge", label: "Knowledge" },
  { id: "system", label: "System" },
];

/** The sidebar, top to bottom. */
export const RAIL: RailGroup[] = RAIL_LABELS.map((group) => ({ ...group, items: NAV.filter((item) => item.rail === group.id) }));

/** The four recurring destinations of the phone's tab bar; the rest lives in its menu. */
export const MOBILE_NAV_PRIMARY: NavItem[] = ["overview", "agents", "projects", "hosts"].map(navItem);

/** The pages of one rail destination, itself first: its tab row ("Projects", "Questions", "Changelog"). */
export function areaTabs(id: string): NavItem[] {
  return [navItem(id), ...NAV.filter((item) => item.parent === id)];
}

/** The tab row a location belongs to: its rail destination with the pages under it, or none for a page that stands alone. */
export function areaFor(pathname: string): NavItem[] {
  const own = NAV.find((item) => item.route === pathname);
  const root = own?.parent && own.parent !== "settings" ? own.parent : own?.id;
  if (!root || root === "settings") return [];
  const tabs = areaTabs(root);
  return tabs.length > 1 ? tabs : [];
}

const settingsPage = (id: string): SettingsEntry => {
  const item = navItem(id);
  return { id, label: item.label, description: item.description, icon: item.icon, href: item.route, keywords: item.keywords, item };
};
const SETTINGS_GROUP_ENTRY: Record<SettingsGroup, { description: string; icon: Component }> = {
  hosts: { description: "Joining and leaving", icon: Server },
  agents: { description: "Permissions, recovery, Chatty", icon: RadioTower },
  terminal: { description: "Model picker, output, speech", icon: SquareTerminal },
  rollout: { description: "How new versions reach the hosts", icon: CircleArrowUp },
  retention: { description: "Sessions and history", icon: Archive },
};
const settingsGroup = (group: SettingsGroup): SettingsEntry => ({
  id: `settings-${group}`, label: SETTINGS_GROUP_LABEL[group], ...SETTINGS_GROUP_ENTRY[group], href: `/settings?group=${group}`, keywords: [], group,
});

/** The settings menu: beside every settings page from lg, and the content of the Settings index. */
export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: "fleet", label: "Fleet", entries: [settingsGroup("hosts"), settingsGroup("agents"), settingsPage("engines"), settingsPage("limits"), settingsGroup("terminal"), settingsGroup("rollout"), settingsGroup("retention")] },
  { id: "access", label: "Access", entries: [settingsPage("people"), settingsPage("api-keys"), settingsPage("connectors"), settingsPage("external-clients")] },
  { id: "you", label: "You", entries: [settingsPage("account")] },
];

export function isActive(target: NavItem, pathname: string): boolean {
  if (target.match) return target.match.test(pathname);
  return pathname === target.route || pathname.startsWith(target.route + "/");
}

/** Whether a sidebar entry is lit: on its own page and on every page that belongs to it. */
export function isRailActive(target: NavItem, pathname: string): boolean {
  return isActive(target, pathname) || NAV.some((item) => item.parent === target.id && isActive(item, pathname));
}

/**
 * How a sidebar entry is announced: "page" is the link to where you are, "true" one that only holds it.
 * A group of the settings (`?group=`) has its own link in the settings menu, so there "Settings" holds it.
 */
export function railMark(target: NavItem, pathname: string, group: string | null): "page" | "true" | undefined {
  if (!isRailActive(target, pathname)) return undefined;
  return isActive(target, pathname) && !(target.id === "settings" && isSettingsGroup(group)) ? "page" : "true";
}

/** Whether the settings menu stands beside this page. */
export function inSettings(pathname: string): boolean {
  return isRailActive(navItem("settings"), pathname);
}

/** The settings entry a location shows: a page by its path, a group of the Settings page by its query. */
export function isSettingsEntryActive(entry: SettingsEntry, pathname: string, group: string | null): boolean {
  if (entry.item) return isActive(entry.item, pathname);
  return pathname === "/settings" && isSettingsGroup(group) && entry.group === group;
}

function humanize(segment: string): string {
  try {
    const value = decodeURIComponent(segment).replace(/[-_]/g, " ");
    return value ? value[0].toUpperCase() + value.slice(1) : value;
  } catch {
    const value = segment.replace(/[-_]/g, " ");
    return value ? value[0].toUpperCase() + value.slice(1) : value;
  }
}

const CONTEXT_BY_ROUTE = new Map(NAV.map((item) => [item.route, item]));

/** The Library's type labels, as the type switch and list headings say them. */
const LIBRARY_KIND_LABELS: Record<string, string> = { "agent-rules": "Agent rules", "output-styles": "Reply styles" };

/** Project views whose label is not the humanized URL segment. */
const PROJECT_VIEW_LABELS: Record<string, string> = { slop: "Design review" };

function detailTrail(parent: Breadcrumb, detail: string): Breadcrumb[] {
  return [parent, { label: detail }];
}

/**
 * Produces the trail from the same registry that owns navigation and document
 * titles; the page header links its ancestors. Detail labels deliberately stay textual:
 * the parent route is the only stable, linkable ancestor for mutable objects.
 * `detailLabel` is the name a detail page gave its object (see
 * `stores/page-label.ts`); it replaces the last crumb, which the URL alone
 * can only call "Host #12".
 */
export function getBreadcrumbs(pathname: string, detailLabel?: string): Breadcrumb[] {
  const trail = trailFor(pathname);
  // One group of the Settings page is a page of its own under the index ("Settings / Retention").
  if (pathname === "/settings" && detailLabel?.trim() && detailLabel !== "Settings") return [{ label: "Settings", route: "/settings" }, { label: detailLabel.trim() }];
  if (!detailLabel?.trim() || trail.length < 2) return trail;
  return [...trail.slice(0, -1), { ...trail[trail.length - 1]!, label: detailLabel.trim() }];
}

function trailFor(pathname: string): Breadcrumb[] {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0 || pathname === "/dashboard") return [{ label: "Overview" }];
  if (pathname.startsWith("/workflows/")) {
    const root = { label: "Workflows", route: "/workflows" };
    if (segments[1] === "runs") return segments[2] ? [root, { label: "Runs", route: "/workflows/runs" }, { label: "Run report" }] : [root, { label: "Runs" }];
    if (segments[1] === "definitions") return [root, { label: humanize(segments[2] ?? "Definition") }];
    return [root, { label: "New workflow" }];
  }
  if (pathname.startsWith("/plans/")) return detailTrail({ label: "Plans", route: "/plans" }, "Plan");
  if (pathname.startsWith("/hosts/")) return detailTrail({ label: "Hosts", route: "/hosts" }, `Host #${humanize(segments[1] ?? "")}`);
  if (pathname.startsWith("/projects/")) {
    const project = humanize(segments[1] ?? "");
    return segments[2]
      ? [{ label: "Projects", route: "/projects" }, { label: project, route: `/projects/${encodeURIComponent(segments[1] ?? "")}` }, { label: PROJECT_VIEW_LABELS[segments[2]] ?? humanize(segments[2]) }]
      : detailTrail({ label: "Projects", route: "/projects" }, project);
  }
  if (pathname === "/library/agent-rules") return [{ label: "Library" }]; // a tab of the Library, with an address of its own
  if (pathname.startsWith("/library/")) {
    const kind = LIBRARY_KIND_LABELS[segments[1] ?? ""] ?? humanize(segments[1] ?? "");
    return segments[2]
      ? [{ label: "Library", route: "/library" }, { label: kind, route: `/library?type=${encodeURIComponent(segments[1] ?? "")}` }, { label: humanize(segments[2]) }]
      : detailTrail({ label: "Library", route: "/library" }, kind);
  }
  if (pathname.startsWith("/manual/")) return detailTrail({ label: "Manual", route: "/manual" }, humanize(segments[1] ?? ""));
  if (pathname === "/login") return [{ label: "Sign in" }];
  if (pathname === "/password/reset") return [{ label: "Reset password" }];
  if (pathname === "/setup") return [{ label: "Setup" }];
  if (pathname === "/assistant") return [{ label: "Chatty" }];

  const direct = CONTEXT_BY_ROUTE.get(pathname);
  if (direct?.parent === "settings") return detailTrail({ label: "Settings", route: "/settings" }, direct.label);
  if (direct) return [{ label: direct.label }];
  return segments.map((segment) => ({ label: humanize(segment) }));
}
