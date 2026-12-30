/**
 * What the search (Ctrl K) offers, in the groups of `COMMAND_GROUPS`.
 *
 * Static commands (pages, the views inside them, actions, theme) are declared
 * here; pages come from `lib/nav.ts`, the views inside pages from `DEEP_NAV`.
 * Hosts, projects, skills and people come from `buildDynamicSources()` against
 * a svelte-query `QueryClient`, so the list stays usable while they load and
 * is cached between opens.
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
import { PRODUCT_NAME } from "#lib/product.ts";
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
  "Actions",
  "Navigation",
  "Hosts",
  "Projects",
  "Library",
  "People",
  "Theme",
  /** The typed text as a question: fits anything, so it always stands last. */
  "Chatty",
] as const;
export type CommandGroup = (typeof COMMAND_GROUPS)[number];

export interface PaletteCommand {
  id: string;
  /** The whole name, as a screen reader hears it: "Go to Engines / Silent start". */
  label: string;
  /** What the row shows of it when `place` says the rest: "Silent start". Defaults to `label`. */
  name?: string;
  /** The page it leads into, quiet at the end of the row: "Engines". */
  place?: string;
  /** One short line; only what the name does not say. */
  description?: string;
  /** The key that does the same while the search is closed. */
  hint?: string;
  group: CommandGroup;
  icon?: Component;
  keywords?: string[];
  /** A view inside a page: offered once something is typed, so the opened list stays short. */
  deep?: boolean;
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
  { href: "/agents?view=graph", label: "Agents / Connection graph", icon: Network, description: `How hosts, agents and ${PRODUCT_NAME} are connected`, keywords: ["topology", "graph", "communicator", "connection"] },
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
  { href: "/library?type=subagents", label: "Library / Subagents", icon: Library, description: "Claude only", keywords: ["agents", "claude"], engine: "claude" },
  { href: "/library?type=commands", label: "Library / Commands", icon: Terminal, description: "Slash commands, Claude only", keywords: ["slash", "claude"], engine: "claude" },
  { href: "/library?type=output-styles", label: "Library / Reply styles", icon: Library, description: "How Claude words its replies (output styles)", keywords: ["output styles", "claude"], engine: "claude" },
  // The one place a switched-off engine is managed, so it stays offered whatever is off.
  { href: "/engines#engine-state", label: "Engines / On and off", icon: Server, description: "For the whole fleet", keywords: ["switch engines", "master switch", "suspend", "enable", "disable", "codex", "claude", "grok", "kimi"] },
  { href: "/engines?engine=codex#codex-async-compaction", label: "Engines / Codex async compaction", icon: Wrench, description: "Experimental: shortens long conversations in the background", keywords: ["async compaction", "async", "compaction", "compact", "context", "codex", "experimental", "kompaktierung", "kompakt"], engine: "codex" },
  { href: "/engines?engine=codex#cdx-silent", label: "Engines / Silent start", icon: Terminal, description: "cdx shows no start screen and prints only errors", keywords: ["silent", "silence", "quiet", "cdx", "output", "codex", "wrapper", "start screen"], engine: "codex" },
  { href: "/engines?engine=codex#codex-native-settings", label: "Engines / Codex native settings", icon: FileText, description: "config.toml values the fleet owns", keywords: ["config.toml", "native config", "codex", "toml"], engine: "codex" },
  { href: "/engines?engine=codex#codex-profile-settings", label: "Engines / Codex profiles", icon: FileText, description: "Started with cdx <profile>", keywords: ["profile", "profiles", "config.toml", "codex"], engine: "codex" },
  { href: "/engines?engine=claude#claude-client", label: "Engines / Claude options", icon: FileText, description: "Permissions, auto-compact, memory, questions", keywords: ["claude client settings", "permissions", "settings.json", "auto-compact", "claude"], engine: "claude" },
  { href: "/engines?engine=claude#claude-own-memory", label: "Engines / Claude's own memory", icon: Brain, description: "Whether Claude keeps notes of its own on the hosts", keywords: ["auto memory", "autoMemoryEnabled", "MEMORY.md", "notes", "claude"], engine: "claude" },
  { href: "/engines?engine=claude#claude-feedback-survey", label: "Engines / Feedback questions from Claude", icon: Wrench, description: "Rating and transcript questions in the terminal", keywords: ["survey", "feedback", "transcript", "training", "rating", "how is claude doing", "claude"], engine: "claude" },
  { href: "/engines?engine=claude#claude-hooks", label: "Engines / Claude hooks and environment", icon: FileText, description: "Hooks, environment variables, status line", keywords: ["settings.json", "hooks", "env", "environment variables", "status line", "claude"], engine: "claude" },
  { href: "/engines?engine=claude#claude-native-settings", label: "Engines / Claude native settings", icon: FileText, description: "settings.json values the fleet owns", keywords: ["native config", "native configuration", "settings.json", "claude"], engine: "claude" },
  { href: "/engines?engine=grok#grok-native-settings", label: "Engines / Grok native settings", icon: FileText, keywords: ["native config", "native configuration", "grok"], engine: "grok" },
  { href: "/engines?engine=kimi#kimi-native-settings", label: "Engines / Kimi Code native settings", icon: FileText, keywords: ["native config", "native configuration", "kimi"], engine: "kimi" },
  { href: "/settings?group=hosts", label: "Settings / Hosts", icon: Server, description: "DNS name check, new and inactive hosts", keywords: ["policies"] },
  { href: "/settings?group=agents#agent-supervisor", label: "Settings / Agent supervisor", icon: Network, description: "External recovery and missing handoffs", keywords: ["supervisor", "capacity", "hang", "handoff", "recovery"] },
  { href: "/settings?group=agents#agent-coordination", label: "Settings / Agent coordination", icon: Network, description: "Project and host rooms, resource claims", keywords: ["coordination", "project rooms", "host rooms", "resource claims", "enable"] },
  { href: "/settings?group=agents#calls", label: "Settings / Calls from agents", icon: Smartphone, description: "Whether an agent may ring the Android app", keywords: ["call", "phone", "ring", "voice", "android"] },
  { href: "/settings?group=rollout#cxx-rollout", label: "Settings / Updates", icon: Server, description: "New host-agent versions in stages: halt, resume, release to all", keywords: ["rollout", "canary", "soak", "wave", "promote", "cxx", "release", "stage", "wrapper"] },
  { href: "/settings?group=terminal#rtk", label: "Settings / Command output filtering", icon: Terminal, description: "Shorter output from noisy commands", keywords: ["rtk", "output", "filter"] },
  { href: "/settings?group=terminal#speech-input", label: "Settings / Speech input", icon: Terminal, description: "Dictate to an agent in the terminal", keywords: ["voice", "dictation", "microphone"] },
  { href: "/settings?group=retention#retention", label: "Settings / Retention", icon: Activity, description: "Server history, audit trail, session cleanup", keywords: ["prune", "logs", "retention", "cleanup"] },
  { href: "/account#security", label: "My account / Password & passkeys", icon: Lock, keywords: ["change your password", "passkeys", "webauthn", "security"] },
  { href: "/account#appearance", label: "My account / Appearance", icon: Palette, description: "Light, dark or system theme", keywords: ["theme", "dark", "light"] },
  { href: "/account#devices", label: "My account / Companion devices", icon: Smartphone, description: "Pair or revoke an Android phone or KDE Plasma widget", keywords: ["android", "phone", "kde", "plasma", "widget", "companion", "pair"] },
  // Every Settings row, so a row's old or technical name (auto-update, reverse DNS) still finds it.
  ...POLICY_PALETTE_ENTRIES.map((entry) => ({ ...entry, icon: Wrench })),
];

function buildNavigationCommands(): PaletteCommand[] {
  const cmds: PaletteCommand[] = [];
  const open = (href: string) => () => {
    void goto(resolve(href.slice(1)));
    commandPalette.close();
  };
  const words = (label: string, keywords: string[] = []) => ["go", "navigate", "open", label.toLowerCase(), ...keywords];
  for (const n of NAV) {
    cmds.push({
      id: `nav:${n.route}`,
      label: `Go to ${n.label}`,
      name: n.label,
      place: NAV.find((item) => item.id === n.parent)?.label,
      description: n.description,
      group: "Navigation",
      icon: n.icon,
      keywords: words(n.label, n.keywords),
      run: open(n.route),
    });
  }
  for (const d of DEEP_NAV) {
    const [place, name] = d.label.split(" / ");
    cmds.push({
      id: `deep:${d.href}`,
      label: `Go to ${d.label}`,
      name,
      place,
      description: d.description,
      group: "Navigation",
      icon: d.icon,
      keywords: words(d.label, d.keywords),
      engine: d.engine,
      deep: true,
      run: open(d.href),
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
      hint: "N",
      group: "Actions",
      icon: Plus,
      keywords: ["host", "add", "register a machine", "create", "new", "install"],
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
      description: "A temporary host for a short-lived machine",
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
      description: "With a board, documents and reports",
      group: "Actions",
      icon: Plus,
      keywords: ["project", "create", "new", "shared workspace"],
      run() {
        void goto(resolve("projects?dialog=new"));
        commandPalette.close();
      },
    },
    {
      id: "action:provider-sign-in",
      capabilities: ["auth.login", "auth.manage"],
      label: "Sign in to a provider account",
      description: "Adds a subscription account",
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
      description: "For an inference gateway",
      group: "Actions",
      icon: Plus,
      keywords: ["api", "key", "issue", "gateway", "openai", "anthropic", "claude", "grok", "kimi", "create"],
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

function buildThemeCommands(): PaletteCommand[] {
  return [
    {
      id: "theme:light",
      label: "Light theme",
      group: "Theme",
      icon: Sun,
      keywords: ["switch to light", "light mode", "appearance"],
      run() {
        setTheme("light");
        commandPalette.close();
      },
    },
    {
      id: "theme:dark",
      label: "Dark theme",
      group: "Theme",
      icon: Moon,
      keywords: ["switch to dark", "dark mode", "appearance"],
      run() {
        setTheme("dark");
        commandPalette.close();
      },
    },
    {
      id: "theme:system",
      label: "System theme",
      group: "Theme",
      icon: Monitor,
      keywords: ["switch to system", "auto", "appearance"],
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
  ...buildThemeCommands(),
];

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

/**
 * The "Recent" group from the ids of commands used before, the latest first:
 * copies with their own id, since the original stands in its own group too.
 * An id no static command answers to (retired, renamed) is dropped.
 */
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
  return {
    id: `host:${h.id}`,
    label: h.fqdn,
    description: [h.vip && "VIP host", h.secure === false && "Untrusted host"].filter(Boolean).join(" · ") || undefined,
    group: "Hosts",
    icon: Server,
    keywords: ["host", h.vip ? "VIP" : "", h.status ?? ""],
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
    place: "Skills",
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
  return {
    id: `user:${u.id}`,
    label: u.name || u.username,
    description: u.name ? u.username : undefined,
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
