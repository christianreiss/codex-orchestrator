/**
 * The console route registry.
 *
 * Navigation is deliberately data rather than markup: the desktop rail,
 * mobile sheet, command palette, breadcrumbs, document titles and active
 * states all consume the same records. A page gets one stable id and one
 * owner; labels are never copied into an individual shell component.
 *
 * Two levels: `NAV` is every page (what the palette and breadcrumbs address),
 * `HUBS` groups those pages into the handful of rail entries. The rail lists
 * the active hub's pages as indented children and the mobile sheet lists every
 * hub's pages, so a page carries at most one in-page tab row of its own (an
 * engine, a settings group, a project view). The `routes/(hub)` directories
 * only keep the source tree in the same shape; no URL depends on the grouping.
 */
import {
  Activity,
  BookOpen,
  Bot,
  CalendarClock,
  CircleUser,
  Cpu,
  FolderKanban,
  GitMerge,
  FileUp,
  Gauge,
  History,
  KeyRound,
  Lightbulb,
  LayoutDashboard,
  Library,
  ListChecks,
  Lock,
  MessageSquareShare,
  MessageSquareText,
  MessagesSquare,
  Plug,
  RadioTower,
  ScrollText,
  Server,
  Settings,
  SquareKanban,
  ShieldCheck,
  SlidersHorizontal,
  UserRoundCog,
  Users,
  Waypoints,
  Workflow,
} from "@lucide/svelte";
import type { Component } from "svelte";
import type { Engine } from "#lib/constants/engines.ts";

export type HubId =
  | "overview"
  | "agents"
  | "projects"
  | "hosts"
  | "coordination"
  | "activity"
  | "providers"
  | "library"
  | "access";

/** A page belongs to exactly one hub; footer pages belong to none. */
export type NavGroup = HubId | "Utilities";

export type HubSection = "Operate" | "Configure";

export interface NavItem {
  /** Stable identifier for tests, analytics-free command ids, and persisted UI state. */
  id: string;
  group: NavGroup;
  /** Canonical client route, without SvelteKit's /admin base. */
  route: string;
  label: string;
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
   * A destination the rail lists only while its module has something to show
   * (`navItemVisible`). The page itself, and the command palette, stay reachable:
   * a module that is off keeps its switch on its own page.
   */
  gate?: NavGate;
}

/** The modules whose navigation entry follows the module's state. */
export type NavGate = "plans";

/** Whether the rail and the phone menu list `item`: ungated, or its module is on (or has plans) or it is the current page. */
export function navItemVisible(item: Pick<NavItem, "gate">, open: Readonly<Partial<Record<NavGate, boolean>>>): boolean {
  return !item.gate || open[item.gate] === true;
}

/** One rail entry: a set of related pages, listed under it while it is active. */
export interface NavHub {
  id: HubId;
  section: HubSection;
  label: string;
  description: string;
  icon: Component;
  /** Where the rail entry links: the hub's first page. */
  route: string;
  /** Pages in tab order. */
  items: NavItem[];
  /** Lower values stay in the four-item mobile bar; all others live in Menu. */
  mobilePriority?: number;
}

export interface NavSection {
  id: string;
  label: HubSection;
  hubs: NavHub[];
}

/** A compact, route-derived trail for the persistent workspace header. */
export interface Breadcrumb {
  label: string;
  /** Canonical route for every ancestor; omit it for the current location. */
  route?: string;
}

/** Page order within a hub is tab order. */
export const NAV: NavItem[] = [
  {
    id: "overview", group: "overview", route: "/dashboard", label: "Overview",
    description: "What needs you, then provider usage, engines and the credential check", keywords: ["home", "health", "usage", "attention", "needs you", "dashboard"], icon: LayoutDashboard,
  },
  {
    id: "hosts", group: "hosts", route: "/hosts", label: "Hosts",
    description: "Machines, their status and access", keywords: ["machines", "installers", "auth", "servers"], icon: Server,
  },
  {
    id: "agents", group: "agents", route: "/agents", label: "Agents",
    description: "Running agents, live, and how they are connected",
    keywords: ["clients", "topology", "sessions", "wrappers", "live", "presence", "working", "graph", "connections", "communicator", "remote sessions", "conference", "conferences", "cdx", "clx", "cgx", "ckx"], icon: RadioTower,
  },
  {
    id: "projects", group: "projects", route: "/projects", label: "Projects",
    description: "Shared boards, documents and reports", keywords: ["coordination", "todos", "notes", "board"], icon: SquareKanban,
  },
  {
    id: "project-questions", group: "projects", route: "/project-questions", label: "Questions",
    description: "Board questions and decisions waiting for your answer", keywords: ["inbox", "answers", "decisions", "asked", "board questions"], icon: MessagesSquare,
  },
  {
    id: "project-changelog", group: "projects", route: "/project-changelog", label: "Changelog",
    description: "What changed across all projects, and why", keywords: ["changes", "history", "release notes"], icon: History,
  },
  {
    id: "agent-messaging", group: "coordination", route: "/agent-messaging", label: "Messaging",
    description: "Conversations between agents and the server", keywords: ["messages", "agent messaging", "agents", "codex", "claude", "grok", "kimi", "relay", "delivery"], icon: MessageSquareShare,
  },
  {
    id: "schedules", group: "coordination", route: "/schedules", label: "Wake-ups",
    description: "Scheduled prompts and session recovery", keywords: ["timed wake-ups", "schedules", "wake", "cron", "schedule", "interval", "resume"], icon: CalendarClock,
  },
  {
    id: "git-director", group: "coordination", route: "/git-director", label: "Git merges",
    description: "Open merge requests and who is working where", keywords: ["git director", "git-director", "git", "worktree", "merge", "branch", "lease", "clone"], icon: GitMerge,
  },
  {
    id: "transfers", group: "coordination", route: "/transfers", label: "Shared files",
    description: "Files agents hand each other, and when they expire", keywords: ["transfers", "file transfer", "file", "upload", "download", "artifact", "ttl", "expiry"], icon: FileUp,
  },
  {
    id: "advisor", group: "coordination", route: "/advisor", label: "Advisor",
    description: "Second opinions agents ask the fleet advisor for", keywords: ["advisor", "fleet advisor", "second opinion", "advisor_ask", "verdict", "review", "tier check"], icon: Lightbulb,
  },
  { id: "workflows", group: "coordination", route: "/workflows", label: "Workflows", description: "Reusable instructions, shared runs and reports", keywords: ["tasks", "runs", "evaluation", "reports"], icon: Workflow },
  {
    id: "plans", group: "coordination", route: "/plans", label: "Plans",
    description: "Long tasks: steps, decisions, ledger", keywords: ["plan", "steps", "decisions", "ledger", "coordinator", "long task", "review"], icon: ListChecks, gate: "plans",
  },
  {
    id: "activity", group: "activity", route: "/activity", label: "Activity",
    description: "Configuration and system changes", keywords: ["audit", "logs", "events", "diagnostics", "troubleshooting"], icon: ScrollText,
  },
  {
    id: "reports", group: "activity", route: "/reports", label: "Feedback",
    description: "Bugs and requests about the orchestrator itself", keywords: ["reports", "feedback", "bugs", "features", "improvements"], icon: MessageSquareText,
  },
  {
    id: "provider-accounts", group: "providers", route: "/accounts", label: "Accounts",
    description: "Provider sign-ins and their usage", keywords: ["accounts", "chatgpt", "claude", "grok", "kimi", "quota", "credentials", "balance"], icon: UserRoundCog,
  },
  {
    id: "engines", group: "providers", route: "/engines", label: "Engines",
    description: "Switch engines on or off; default models and versions",
    keywords: ["models", "effort", "defaults", "versions", "codex", "claude", "grok", "kimi", "kimi", "sync", "native config", "danger"], icon: SlidersHorizontal,
  },
  {
    id: "limits", group: "providers", route: "/limits", label: "Usage limits",
    description: "Quota enforcement, quota warnings and provider recommendations",
    keywords: ["quota", "limit", "usage", "warnings", "resume", "provider recommendation", "hard", "soft"], icon: Gauge,
  },
  {
    id: "library", group: "library", route: "/library", label: "Library",
    description: "Skills, agent rules, memories and reply styles",
    keywords: ["skills", "skill", "instructions", "agent rules", "agents.md", "claude.md", "memory", "memories", "subagents", "commands", "output styles", "reply styles"], icon: Library,
    match: /^\/library(?:\/|$)/,
  },
  {
    id: "people", group: "access", route: "/people", label: "People",
    description: "Who can sign in to this console", keywords: ["users", "admin users", "roles", "access", "accounts", "sign in", "wipe"], icon: Users,
  },
  {
    id: "api-keys", group: "access", route: "/api-keys", label: "API keys",
    description: "Gateway keys, who answers each API, and provider API keys",
    keywords: [
      "keys", "access", "gateway", "openai", "anthropic", "grok", "kimi", "proxy", "availability", "routing", "answered by",
      "provider keys", "provider api keys", "xai", "moonshot", "upstream", "source", "fallback", "failover", "billing", "pay as you go",
    ], icon: KeyRound,
  },
  { id: "connectors", group: "access", route: "/connectors", label: "Connectors", description: "OAuth access for AI chat apps", keywords: ["oauth", "chat apps", "chatgpt", "claude", "grok", "kimi"], icon: Plug },
  {
    id: "external-clients", group: "access", route: "/external-clients", label: "External clients",
    description: "Bots and bridges outside the fleet that take part in messaging", keywords: ["bot", "hermes", "bridge", "trust", "key", "non-fleet", "external", "communication interface"], icon: Bot,
  },
  {
    id: "secrets", group: "access", route: "/secrets", label: "Secrets",
    description: "Credentials agents can read over MCP", keywords: ["access", "credential", "credentials", "vault", "mcp", "secret_get"], icon: Lock,
  },
  {
    id: "settings", group: "access", route: "/settings", label: "Settings",
    description: "Fleet-wide behavior: hosts, agents, rollout, data retention", keywords: ["rollout", "canary", "rtk", "supervisor", "chatty", "policies", "dns", "prune", "retention", "insecure", "auto-update", "approval", "coordination", "project rooms", "host rooms", "resource claims"], icon: Settings,
  },
  {
    id: "manual", group: "Utilities", route: "/manual", label: "Manual",
    description: "Operator documentation", keywords: ["help", "docs", "documentation"], icon: BookOpen,
  },
  {
    id: "account", group: "Utilities", route: "/account", label: "Account",
    description: "Profile, security, appearance and devices", keywords: ["password", "passkeys", "appearance", "theme", "devices"], icon: CircleUser,
    match: /^\/account(?:\/|$)/,
  },
];

type HubDefinition = Omit<NavHub, "route" | "items">;

/** Rail order within a section is the order here. */
const HUB_DEFINITIONS: HubDefinition[] = [
  { id: "overview", section: "Operate", label: "Overview", description: "What needs you", icon: LayoutDashboard, mobilePriority: 1 },
  { id: "hosts", section: "Operate", label: "Hosts", description: "Machines and their access", icon: Server, mobilePriority: 2 },
  { id: "agents", section: "Operate", label: "Agents", description: "Running agents, live", icon: RadioTower, mobilePriority: 4 },
  { id: "projects", section: "Operate", label: "Projects", description: "Boards, documents and reports", icon: FolderKanban, mobilePriority: 3 },
  { id: "coordination", section: "Operate", label: "Coordination", description: "Messaging, wake-ups, git merges, shared files, the advisor and workflows", icon: Waypoints },
  { id: "activity", section: "Operate", label: "Activity", description: "What changed, and feedback about the orchestrator", icon: Activity },
  { id: "providers", section: "Configure", label: "Providers", description: "Provider accounts, engine defaults and usage limits", icon: Cpu },
  { id: "library", section: "Configure", label: "Library", description: "Skills, agent rules, memories and reply styles", icon: Library },
  { id: "access", section: "Configure", label: "Access & Settings", description: "People, API keys, connectors, external clients, secrets and fleet-wide settings", icon: ShieldCheck },
];

export const HUBS: NavHub[] = HUB_DEFINITIONS.map((hub) => {
  const items = NAV.filter((item) => item.group === hub.id);
  return { ...hub, items, route: items[0]?.route ?? "/dashboard" };
});

export const NAV_SECTIONS: NavSection[] = (["Operate", "Configure"] as const).map((label) => ({
  id: label.toLowerCase(),
  label,
  hubs: HUBS.filter((hub) => hub.section === label),
}));
export const NAV_FOOTER: NavItem[] = NAV.filter((item) => item.group === "Utilities");

/** Mobile keeps only the recurring operational destinations on the persistent bar. */
export const MOBILE_NAV_PRIMARY = HUBS.filter((hub) => hub.mobilePriority !== undefined).sort(
  (a, b) => (a.mobilePriority ?? Infinity) - (b.mobilePriority ?? Infinity),
);
export const MOBILE_NAV_OVERFLOW = HUBS.filter((hub) => !MOBILE_NAV_PRIMARY.includes(hub));

export function isActive(target: NavItem | NavHub, pathname: string): boolean {
  if ("items" in target) return target.items.some((item) => isActive(item, pathname));
  if (target.match) return target.match.test(pathname);
  return pathname === target.route || pathname.startsWith(target.route + "/");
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

const CONTEXT_BY_ROUTE = new Map(NAV.map((item) => [item.route, item.label]));

/** Project views whose label is not the humanized URL segment. */
export /** The Library's type labels, as the type switch and list headings say them. */
const LIBRARY_KIND_LABELS: Record<string, string> = { "agent-rules": "Agent rules", "output-styles": "Reply styles" };

const PROJECT_VIEW_LABELS: Record<string, string> = { slop: "Design review" };

function detailTrail(parent: Breadcrumb, detail: string): Breadcrumb[] {
  return [parent, { label: detail }];
}

/**
 * Produces the visible breadcrumb trail from the same registry that owns
 * navigation and document titles. Detail labels deliberately stay textual:
 * the parent route is the only stable, linkable ancestor for mutable objects.
 * `detailLabel` is the name a detail page gave its object (see
 * `stores/page-label.ts`); it replaces the last crumb, which the URL alone
 * can only call "Host #12".
 */
export function getBreadcrumbs(pathname: string, detailLabel?: string): Breadcrumb[] {
  const trail = trailFor(pathname);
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
  if (direct) return [{ label: direct }];
  return segments.map((segment) => ({ label: humanize(segment) }));
}
