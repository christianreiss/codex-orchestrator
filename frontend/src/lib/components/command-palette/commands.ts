/**
 * Cmd-K command registry.
 *
 * The palette renders commands organised into the following groups, in
 * order: Recent, Hosts, Navigation, Actions, Projects, Library, People,
 * Theme & session.
 *
 * Static commands (navigation, deep links, actions, theme, sign out) are
 * declared inline below; page destinations come from `lib/nav.ts` and the
 * sections inside those pages from `DEEP_NAV`. Dynamic command sources
 * (host/project/skill/person jump-to results) are produced by
 * `buildDynamicSources()` against a svelte-query `QueryClient` so the palette
 * stays interactive while the sources resolve, and lists are cached between
 * opens.
 */
import type { Component } from "svelte";
import type { Capability } from "#lib/auth/capabilities.ts";
import type { QueryClient } from "@tanstack/svelte-query";
import {
  Server,
  FolderKanban,
  ScrollText,
  Sun,
  Moon,
  Monitor,
  LogOut,
  Keyboard,
  Plus,
  Zap,
  Lock,
  Palette,
  Smartphone,
  Library,
  Network,
  Wrench,
  UserCircle,
  KeyRound,
  Activity,
  Brain,
  Terminal,
  FileText,
  Users,
} from "@lucide/svelte";
import { NAV } from "#lib/nav.ts";
import type { Engine } from "#lib/constants/engines.ts";
import { POLICY_PALETTE_ENTRIES } from "#lib/components/policies/policy-terms.ts";
import { setTheme } from "#lib/stores/theme.ts";
import { signOut } from "#lib/auth/sign-out.ts";
import { commandPalette } from "#lib/stores/command-palette.ts";
import { goto } from "$app/navigation";
import { resolve } from "$app/paths";
import {
  fetchHosts,
  fetchProjects,
  fetchSkills,
  fetchUsers,
  quickSearchKeys,
  type QuickHost,
  type QuickProject,
  type QuickSkill,
  type QuickUser,
} from "#lib/api/quicksearch.ts";

export const COMMAND_GROUPS = [
  "Recent",
  "Hosts",
  "Navigation",
  "Actions",
  "Projects",
  "Library",
  "People",
  "Theme & session",
] as const;
export type CommandGroup = (typeof COMMAND_GROUPS)[number];

export interface PaletteCommand {
  id: string;
  label: string;
  description?: string;
  hint?: string;
  group: CommandGroup;
  icon?: Component;
  keywords?: string[];
  /** The one engine this command serves: not offered while that engine is switched off fleet-wide. */
  engine?: Engine;
  /** Capabilities the command's route needs, all of them; without them it is not offered. */
  capabilities?: readonly Capability[];
  run: () => void | Promise<void>;
}

/** A dynamic command source. Returns commands for the given query string. */
export type CommandSource = (query: string) => PaletteCommand[] | Promise<PaletteCommand[]>;

/* -------------------------------------------------------------------------- */
/*  Static commands                                                            */
/* -------------------------------------------------------------------------- */

function navigateCommand(
  href: string,
  label: string,
  icon: Component,
  extraKeywords: string[] = [],
  description?: string,
): PaletteCommand {
  return {
    id: `nav:${href}`,
    label: `Go to ${label}`,
    description,
    group: "Navigation",
    icon,
    keywords: ["go", "navigate", "open", label.toLowerCase(), ...extraKeywords],
    run() {
      void goto(resolve(href.slice(1)));
      commandPalette.close();
    },
  };
}

/** A section or filtered view inside a page, addressed by query or hash. */
export interface DeepNavEntry {
  /** Base-relative route, with the query and hash that select the view. */
  href: string;
  label: string;
  icon: Component;
  description?: string;
  keywords?: string[];
  /** The one engine this view serves; see `PaletteCommand.engine`. */
  engine?: Engine;
}

/** Deep-link navigation entries (in addition to top-level NAV). */
export const DEEP_NAV: DeepNavEntry[] = [
  { href: "/agents?view=graph", label: "Agents / Connection graph", icon: Network, description: "How hosts, agents and the orchestrator are connected", keywords: ["topology", "graph", "communicator", "connection"] },
  { href: "/activity?type=changes", label: "Activity / Admin changes", icon: ScrollText, description: "Who changed what in the console", keywords: ["audit", "events", "logs", "trail"] },
  { href: "/library?type=skills", label: "Library / Skills", icon: Library, description: "Reusable instructions agents can load", keywords: ["skill"] },
  {
    href: "/library/agent-rules",
    label: "Library / Agent rules",
    icon: FileText,
    description: "Instructions every agent receives (AGENTS.md / CLAUDE.md)",
    keywords: ["fleet instructions", "agents.md", "claude.md", "codex", "claude", "grok", "kimi", "policy"],
  },
  { href: "/library?type=memories", label: "Library / Memories", icon: Brain, description: "Shared notes agents can search and add to", keywords: ["memory", "notes"] },
  { href: "/library?type=subagents", label: "Library / Subagents", icon: Library, description: "Claude subagents", keywords: ["agents", "claude"], engine: "claude" },
  { href: "/library?type=commands", label: "Library / Commands", icon: Terminal, description: "Claude slash commands", keywords: ["slash", "claude"], engine: "claude" },
  { href: "/library?type=output-styles", label: "Library / Reply styles", icon: Library, description: "How Claude words its replies (output styles)", keywords: ["output styles", "claude"], engine: "claude" },
  // The one place a switched-off engine is managed, so it stays offered whatever is off.
  { href: "/engines#engine-state", label: "Engines / On and off", icon: Server, description: "Switch engines on or off for the whole fleet", keywords: ["master switch", "suspend", "enable", "disable", "codex", "claude", "grok", "kimi"] },
  { href: "/engines?engine=codex#codex-async-compaction", label: "Engines / Codex async compaction", icon: Wrench, description: "Experimental: prepare conversation compaction in the background (Codex 0.163.0+)", keywords: ["async compaction", "async", "compaction", "compact", "context", "codex", "experimental", "kompaktierung", "kompakt"], engine: "codex" },
  { href: "/engines?engine=codex#cdx-silent", label: "Engines / Silence cdx output", icon: Terminal, description: "Suppress non-essential output from cdx CLI invocations across the fleet", keywords: ["silent", "quiet", "cdx", "output", "codex", "wrapper"], engine: "codex" },
  { href: "/engines?engine=codex#codex-native-settings", label: "Engines / Codex native settings", icon: FileText, description: "Fleet-owned config.toml values for managed Codex clients", keywords: ["config.toml", "native config", "codex", "toml"], engine: "codex" },
  { href: "/engines?engine=codex#codex-profile-settings", label: "Engines / Codex profiles", icon: FileText, description: "Named Codex config profiles (cdx <profile>)", keywords: ["profile", "profiles", "config.toml", "codex"], engine: "codex" },
  { href: "/engines?engine=claude#claude-client", label: "Engines / Claude client settings", icon: FileText, description: "Owned Claude Code settings.json values: permissions, hooks, status line", keywords: ["settings.json", "permissions", "hooks", "status line", "advisor", "claude"], engine: "claude" },
  { href: "/engines?engine=claude#claude-native-settings", label: "Engines / Claude native settings", icon: FileText, description: "Fleet-owned native configuration for managed Claude clients", keywords: ["native config", "settings.json", "claude"], engine: "claude" },
  { href: "/engines?engine=grok#grok-native-settings", label: "Engines / Grok native settings", icon: FileText, description: "Fleet-owned native configuration for managed Grok clients", keywords: ["native config", "grok"], engine: "grok" },
  { href: "/engines?engine=kimi#kimi-native-settings", label: "Engines / Kimi Code native settings", icon: FileText, description: "Fleet-owned native configuration for managed Kimi Code clients", keywords: ["native config", "kimi"], engine: "kimi" },
  { href: "/settings?group=hosts", label: "Settings / Hosts", icon: Server, description: "Fleet-wide host behavior: auto-update, DNS, access requests", keywords: ["policies", "auto-update", "insecure", "dns", "temporary access"] }, // slop-ok: search synonym for the old words
  { href: "/settings?group=agents#agent-supervisor", label: "Settings / Agent supervisor", icon: Network, description: "External recovery and missing handoffs", keywords: ["supervisor", "capacity", "hang", "handoff", "recovery"] },
  { href: "/settings?group=agents#agent-coordination", label: "Settings / Agent coordination", icon: Network, description: "Fleet-wide project and host rooms and resource claims", keywords: ["coordination", "project rooms", "host rooms", "resource claims", "enable"] },
  { href: "/settings?group=rollout#cxx-rollout", label: "Settings / Host agent rollout", icon: Server, description: "Stage new host-agent releases: switch, halt, resume, promote", keywords: ["rollout", "canary", "cxx", "release", "stage", "wrapper"] },
  { href: "/settings?group=rollout#rtk", label: "Settings / Command output filtering", icon: Terminal, description: "RTK output filtering per engine", keywords: ["rtk", "output", "filter"] },
  { href: "/settings?group=retention#retention", label: "Settings / Data retention", icon: Activity, description: "Server history, audit retention and local session cleanup", keywords: ["prune", "logs", "retention", "cleanup"] },
  { href: "/account#security", label: "Account / Password & passkeys", icon: Lock, description: "Change your password or manage passkeys", keywords: ["password", "passkeys", "webauthn", "security"] },
  { href: "/account#appearance", label: "Account / Appearance", icon: Palette, description: "Light, dark or system theme", keywords: ["theme", "dark", "light"] },
  { href: "/account#devices", label: "Account / Companion devices", icon: Smartphone, description: "Pair or revoke an Android phone or KDE Plasma widget", keywords: ["android", "phone", "kde", "plasma", "widget", "companion", "pair"] },
  // Every Settings row, so a row's old or technical name (auto-update, reverse DNS) still finds it.
  ...POLICY_PALETTE_ENTRIES.map((entry) => ({ ...entry, icon: Wrench })),
];

function buildNavigationCommands(): PaletteCommand[] {
  const cmds: PaletteCommand[] = [];
  for (const n of NAV) {
    cmds.push(navigateCommand(n.route, n.label, n.icon, n.keywords, n.description));
  }
  for (const d of DEEP_NAV) {
    cmds.push({
      id: `deep:${d.href}`,
      label: `Go to ${d.label}`,
      description: d.description,
      group: "Navigation",
      icon: d.icon,
      keywords: ["go", "navigate", "open", d.label.toLowerCase(), ...(d.keywords ?? [])],
      engine: d.engine,
      run() {
        void goto(resolve(d.href.slice(1)));
        commandPalette.close();
      },
    });
  }
  return cmds;
}

function buildActionCommands(): PaletteCommand[] {
  return [
    {
      id: "action:new-host",
      capabilities: ["hosts.security_transition"],
      label: "Add host",
      description: "Register a machine and choose its engines",
      group: "Actions",
      icon: Plus,
      keywords: ["host", "add", "register", "create"],
      run() {
        void goto(resolve("hosts?dialog=new-host"));
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("codex:open-new-host"));
        }
        commandPalette.close();
      },
    },
    {
      id: "action:quick-vm",
      capabilities: ["hosts.manage"],
      label: "Quick VM",
      description: "Create a temporary host for a short-lived machine",
      group: "Actions",
      icon: Zap,
      keywords: ["vm", "quick", "temporary", "host"],
      run() {
        // The /hosts route listens for either the query string or this event.
        void goto(resolve("hosts?dialog=quick-vm"));
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("codex:open-quick-vm"));
        }
        commandPalette.close();
      },
    },
    {
      id: "action:new-project",
      capabilities: ["projects.manage"],
      label: "New project",
      description: "Create a shared workspace with a board, documents and reports",
      group: "Actions",
      icon: Plus,
      keywords: ["project", "create", "new"],
      run() {
        void goto(resolve("projects?dialog=new"));
        commandPalette.close();
      },
    },
    {
      id: "action:provider-sign-in",
      capabilities: ["auth.login", "auth.manage"],
      label: "Sign in to a provider account",
      description: "Add a subscription account by signing in from the console",
      group: "Actions",
      icon: KeyRound,
      keywords: ["sign in", "login", "log in", "account", "provider", "add account", "claude", "codex", "chatgpt", "subscription"],
      run() {
        void goto(resolve("accounts?login=new"));
        commandPalette.close();
      },
    },
    {
      id: "action:new-api-key",
      capabilities: ["keys.manage"],
      label: "New API key",
      description: "Issue a key for an inference gateway",
      group: "Actions",
      icon: Plus,
      keywords: ["api", "key", "gateway", "openai", "anthropic", "claude", "grok", "kimi", "create"],
      run() {
        void goto(resolve("api-keys?dialog=new"));
        commandPalette.close();
      },
    },
    {
      id: "action:open-shortcuts",
      label: "Keyboard shortcuts",
      hint: "?",
      group: "Actions",
      icon: Keyboard,
      keywords: ["shortcuts", "help", "keys", "keyboard"],
      run() {
        commandPalette.close();
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("codex:open-shortcuts"));
        }
      },
    },
    {
      id: "action:sign-out",
      label: "Sign out",
      group: "Actions",
      icon: LogOut,
      keywords: ["logout", "sign out", "exit"],
      async run() {
        commandPalette.close();
        await signOut();
      },
    },
  ];
}

function buildThemeSessionCommands(): PaletteCommand[] {
  return [
    {
      id: "theme:light",
      label: "Switch to Light",
      group: "Theme & session",
      icon: Sun,
      keywords: ["theme", "light", "appearance"],
      run() {
        setTheme("light");
        commandPalette.close();
      },
    },
    {
      id: "theme:dark",
      label: "Switch to Dark",
      group: "Theme & session",
      icon: Moon,
      keywords: ["theme", "dark", "appearance"],
      run() {
        setTheme("dark");
        commandPalette.close();
      },
    },
    {
      id: "theme:system",
      label: "Switch to System",
      group: "Theme & session",
      icon: Monitor,
      keywords: ["theme", "system", "auto", "appearance"],
      run() {
        setTheme("system");
        commandPalette.close();
      },
    },
  ];
}

export const STATIC_COMMANDS: PaletteCommand[] = [
  ...buildNavigationCommands(),
  ...buildActionCommands(),
  ...buildThemeSessionCommands(),
];

/**
 * Build "Recent" group entries from a list of previously-invoked static
 * command ids (most recent first). Each entry is a shallow copy of the
 * matching `STATIC_COMMANDS` entry with its group overridden to "Recent"
 * and its id prefixed so cmdk doesn't see a duplicate id alongside the
 * original entry in its own group. Ids with no matching static command
 * (stale/renamed) are dropped.
 */
/**
 * The commands to offer: drops those serving an engine that is switched off
 * fleet-wide (the "engine-state" entry has no engine and always stays).
 */
export function forFleet(commands: PaletteCommand[], isEnabled: (engine: Engine) => boolean): PaletteCommand[] {
  return commands.filter((command) => !command.engine || isEnabled(command.engine));
}

/** Drops the commands whose action the signed-in role cannot perform (they would end in a 403). */
export function forRole(commands: PaletteCommand[], can: (capability: Capability) => boolean): PaletteCommand[] {
  return commands.filter((command) => !command.capabilities || command.capabilities.every(can));
}

export function buildRecentCommands(ids: string[]): PaletteCommand[] {
  const byId = new Map(STATIC_COMMANDS.map((cmd) => [cmd.id, cmd]));
  const recents: PaletteCommand[] = [];
  for (const id of ids) {
    const cmd = byId.get(id);
    if (!cmd) continue;
    recents.push({ ...cmd, id: `recent:${cmd.id}`, group: "Recent" });
  }
  return recents;
}

/* -------------------------------------------------------------------------- */
/*  Dynamic command sources                                                    */
/* -------------------------------------------------------------------------- */

const QUICKSEARCH_STALE_MS = 60_000;

/** Lightweight client-side fuzzy: case-insensitive substring across any term. */
function matches(haystack: Array<string | null | undefined>, q: string): boolean {
  if (!q) return true;
  const needle = q.toLowerCase();
  for (const h of haystack) {
    if (!h) continue;
    if (h.toLowerCase().includes(needle)) return true;
  }
  return false;
}

function hostCommand(h: QuickHost): PaletteCommand {
  const tags: string[] = [];
  if (h.vip) tags.push("VIP");
  if (h.secure === false) tags.push("Insecure");
  const labelSuffix = tags.length ? ` · ${tags.join(" · ")}` : "";
  return {
    id: `host:${h.id}`,
    label: `${h.fqdn}${labelSuffix}`,
    group: "Hosts",
    icon: Server,
    keywords: ["host", h.fqdn.toLowerCase(), h.status ?? ""],
    run() {
      void goto(resolve(`hosts/${h.id}`));
      commandPalette.close();
    },
  };
}

function projectCommand(p: QuickProject): PaletteCommand {
  const label = p.title || p.name || p.slug;
  return {
    id: `project:${p.slug}`,
    label,
    group: "Projects",
    icon: FolderKanban,
    keywords: ["project", p.slug.toLowerCase(), (p.name ?? "").toLowerCase()],
    run() {
      void goto(resolve(`projects/${p.slug}`));
      commandPalette.close();
    },
  };
}

function skillCommand(s: QuickSkill): PaletteCommand {
  const label = s.display_name || s.name || s.slug;
  return {
    id: `skill:${s.slug}`,
    label,
    description: "Skill",
    group: "Library",
    icon: Library,
    keywords: ["skill", s.slug.toLowerCase(), (s.name ?? "").toLowerCase()],
    run() {
      void goto(resolve(`library/skills/${encodeURIComponent(s.slug)}`));
      commandPalette.close();
    },
  };
}

function userCommand(u: QuickUser): PaletteCommand {
  const label = u.name ? `${u.name} (${u.username})` : u.username;
  return {
    id: `user:${u.id}`,
    label,
    group: "People",
    icon: UserCircle,
    keywords: ["user", u.username.toLowerCase(), (u.name ?? "").toLowerCase(), (u.email ?? "").toLowerCase()],
    run() {
      void goto(resolve(`people?user=${encodeURIComponent(String(u.id))}`));
      commandPalette.close();
    },
  };
}

/**
 * Build dynamic command sources bound to the given QueryClient. Lists are
 * fetched lazily via `fetchQuery`, cached across opens, and filtered
 * client-side by the current query string.
 *
 * Each source returns immediately if the data is cached; otherwise it
 * resolves once the underlying request completes. The palette must not
 * block its initial render on these — it should append results as they
 * arrive.
 */
export function buildDynamicSources(qc: QueryClient): CommandSource[] {
  const MAX = 12;
  const cap = <T>(arr: T[]) => arr.slice(0, MAX);

  const hostSource: CommandSource = async (query) => {
    const rows = await qc.fetchQuery({
      queryKey: quickSearchKeys.hosts,
      queryFn: fetchHosts,
      staleTime: QUICKSEARCH_STALE_MS,
    });
    const filtered = rows.filter((h) => matches([h.fqdn, h.status], query));
    return cap(filtered).map(hostCommand);
  };

  const projectSource: CommandSource = async (query) => {
    const rows = await qc.fetchQuery({
      queryKey: quickSearchKeys.projects,
      queryFn: fetchProjects,
      staleTime: QUICKSEARCH_STALE_MS,
    });
    const filtered = rows.filter((p) => matches([p.slug, p.name, p.title, p.description], query));
    return cap(filtered).map(projectCommand);
  };

  const skillSource: CommandSource = async (query) => {
    const rows = await qc.fetchQuery({
      queryKey: quickSearchKeys.skills,
      queryFn: fetchSkills,
      staleTime: QUICKSEARCH_STALE_MS,
    });
    const filtered = rows.filter((s) =>
      matches([s.slug, s.name, s.display_name, s.description], query),
    );
    return cap(filtered).map(skillCommand);
  };

  const userSource: CommandSource = async (query) => {
    const rows = await qc.fetchQuery({
      queryKey: quickSearchKeys.users,
      queryFn: fetchUsers,
      staleTime: QUICKSEARCH_STALE_MS,
    });
    const filtered = rows.filter((u) => matches([u.username, u.name, u.email], query));
    return cap(filtered).map(userCommand);
  };

  return [hostSource, projectSource, skillSource, userSource];
}

/**
 * Ranked order for groups when rendering. The palette uses this to keep
 * sections consistent regardless of which dynamic source resolved first.
 */
export function groupOrder(group: CommandGroup): number {
  return COMMAND_GROUPS.indexOf(group);
}
