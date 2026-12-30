import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { CommandGroup, CommandSource, PaletteCommand } from "./commands";
import type { Score } from "./rank";
import type { QuickHost, QuickProject, QuickSkill, QuickUser } from "#lib/api/quicksearch.ts";

// `commands.ts` reaches for icons, SvelteKit virtual modules and the stores its
// `run()` handlers drive — none of which node can resolve or load on its own.
// Only the registry itself is under test here, so every one of them is answered
// with a stub; `#lib/nav.ts` and `#lib/api/quicksearch.ts` stay real, because the id
// uniqueness invariant and the cache keys are exactly what we want to check.
const LUCIDE_STUB = "stub:lucide";
const NAVIGATION_STUB = "stub:app-navigation";
const PATHS_STUB = "stub:app-paths";
const THEME_STUB = "stub:theme-store";
const SIGN_OUT_STUB = "stub:sign-out";
const PALETTE_STUB = "stub:palette-store";

/** Every icon `commands.ts` and `nav.ts` import; the values are never rendered. */
const ICON_NAMES = [
  "Activity",
  "AppWindow",
  "Archive",
  "BookOpen",
  "Bot",
  "Brain",
  "CalendarClock",
  "CircleArrowUp",
  "CircleUser",
  "FileText",
  "FileUp",
  "FolderKanban",
  "Gauge",
  "GitMerge",
  "History",
  "House",
  "KeyRound",
  "Keyboard",
  "Library",
  "Lightbulb",
  "ListChecks",
  "Lock",
  "LogOut",
  "MessageSquareShare",
  "MessageSquareText",
  "MessageCircle",
  "MessagesSquare",
  "Monitor",
  "Moon",
  "Network",
  "Palette",
  "Plug",
  "Plus",
  "RadioTower",
  "ScrollText",
  "Server",
  "Settings",
  "SlidersHorizontal",
  "Smartphone",
  "SquareKanban",
  "SquareTerminal",
  "Sun",
  "Terminal",
  "UserCircle",
  "UserRoundCog",
  "Users",
  "Workflow",
  "Wrench",
  "Zap",
];

const STUB_SOURCES: Record<string, string> = {
  [LUCIDE_STUB]: ICON_NAMES.map((name) => `export const ${name} = "icon:${name}";`).join("\n"),
  [NAVIGATION_STUB]: `export function goto() {}`,
  [PATHS_STUB]: `export const resolve = (path) => "/" + path;`,
  [THEME_STUB]: `export function setTheme() {}`,
  [SIGN_OUT_STUB]: `export async function signOut() {}`,
  [PALETTE_STUB]: `export const commandPalette = { close() {} };`,
};

const STUBBED_SPECIFIERS: Record<string, string> = {
  "@lucide/svelte": LUCIDE_STUB,
  "$app/navigation": NAVIGATION_STUB,
  "$app/paths": PATHS_STUB,
  "#lib/stores/theme.ts": THEME_STUB,
  "#lib/auth/sign-out.ts": SIGN_OUT_STUB,
  "#lib/stores/command-palette.ts": PALETTE_STUB,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = STUBBED_SPECIFIERS[specifier];
    if (stub) return { url: stub, shortCircuit: true };
    // The sources want a real QueryClient, and svelte-query only re-exports the
    // one query-core defines — behind an entry point full of `.svelte` files.
    if (specifier === "@tanstack/svelte-query") {
      return nextResolve("@tanstack/query-core", context);
    }
    // Relative imports in `src` are written the way the bundler resolves them,
    // without the extension node insists on.
    if (specifier.startsWith("./") && !/\.\w+$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const source = STUB_SOURCES[url];
    if (source !== undefined) {
      return { format: "module", shortCircuit: true, source };
    }
    return nextLoad(url, context);
  },
});

// `node --test` strips types but resolves specifiers verbatim, and the hooks
// above are only in force once this module body runs, so the imports have to be
// dynamic. Types come from the casts.
const queryModule: string = "@tanstack/svelte-query";
const { QueryClient } = (await import(queryModule)) as typeof import("@tanstack/svelte-query");

const quicksearchModule: string = "#lib/api/quicksearch.ts";
const { quickSearchKeys } = (await import(
  quicksearchModule
)) as typeof import("#lib/api/quicksearch.ts");

const navModule: string = "#lib/nav.ts";
const { NAV } = (await import(navModule)) as typeof import("#lib/nav.ts");

const commandsModule: string = "./commands.ts";
const { COMMAND_GROUPS, DEEP_NAV, STATIC_COMMANDS, buildDynamicSources, buildRecentCommands, forFleet, forRole, groupOrder } =
  (await import(commandsModule)) as typeof import("./commands");
const rankModule: string = "./rank.ts";
const { listCommands } = (await import(rankModule)) as typeof import("./rank");
// The real scorer, past an entry point full of `.svelte` files.
const scoreModule: string = new URL("../../../../node_modules/bits-ui/dist/bits/command/compute-command-score.js", import.meta.url).href;
const { computeCommandScore } = (await import(scoreModule)) as { computeCommandScore: Score };

interface SeedRows {
  hosts?: QuickHost[];
  projects?: QuickProject[];
  skills?: QuickSkill[];
  users?: QuickUser[];
}

const clients: InstanceType<typeof QueryClient>[] = [];

/**
 * The four sources bound to a QueryClient that already holds every quick-search
 * list, so `fetchQuery` serves them from the cache and no fetcher ever runs.
 */
function sourcesFor(rows: SeedRows): CommandSource[] {
  const qc = new QueryClient();
  clients.push(qc);
  qc.setQueryData(quickSearchKeys.hosts, rows.hosts ?? []);
  qc.setQueryData(quickSearchKeys.projects, rows.projects ?? []);
  qc.setQueryData(quickSearchKeys.skills, rows.skills ?? []);
  qc.setQueryData(quickSearchKeys.users, rows.users ?? []);
  return buildDynamicSources(qc);
}

/** The ids a source produces for `query`, which is how we name the rows it kept. */
async function ids(source: CommandSource, query: string): Promise<string[]> {
  return (await source(query)).map((cmd) => cmd.id);
}

/** Twenty rows, to run each source past its cap. */
function many<T>(make: (n: number) => T): T[] {
  return Array.from({ length: 20 }, (_, n) => make(n));
}

// Cached lists live on the client's gc timer; dropping them keeps the run from
// idling until it expires.
after(() => {
  for (const qc of clients) qc.clear();
});

describe("STATIC_COMMANDS", () => {
  it("gives every command a unique id", () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const cmd of STATIC_COMMANDS) {
      if (seen.has(cmd.id)) duplicates.push(cmd.id);
      seen.add(cmd.id);
    }
    // A collision would silently resolve a persisted recent to another command.
    assert.deepEqual(duplicates, []);
  });

  it("puts every command in a group the palette renders", () => {
    for (const cmd of STATIC_COMMANDS) {
      assert.ok(
        (COMMAND_GROUPS as readonly string[]).includes(cmd.group),
        `${cmd.id} is in unknown group ${cmd.group}`,
      );
      assert.notEqual(groupOrder(cmd.group), -1, `${cmd.id} has no rank`);
    }
  });

  it("uses the plain page labels and none of the retired ones", () => {
    const labels = STATIC_COMMANDS.map((command) => command.label);
    for (const label of ["Go to Messaging", "Go to Wake-ups", "Go to Git merges", "Go to Shared files", "Go to Feedback", "Go to Connectors", "Go to External clients", "Go to People", "Go to API keys", "Go to Secrets", "Go to Settings"]) {
      assert.ok(labels.includes(label), `${label} is missing`);
    }
    for (const retired of ["Go to Agent Messaging", "Go to Agent Portal", "Go to Fleet Instructions", "Go to Admin Users", "Go to Messages", "Go to Timed wake-ups", "Go to Reports"]) {
      assert.ok(!labels.includes(retired), `${retired} should be gone`);
    }
  });

  it("is English throughout", () => {
    const text = STATIC_COMMANDS.map((command) => `${command.label} ${command.description ?? ""}`).join(" ");
    assert.doesNotMatch(text, /öffnen|Priorität|Hilfe/);
  });

  it("explains destinations and makes shared controls searchable for either engine", () => {
    const engines = STATIC_COMMANDS.find((command) => command.id === "nav:/engines");
    const rules = STATIC_COMMANDS.find((command) => command.id === "deep:/library/agent-rules");
    const accounts = STATIC_COMMANDS.find((command) => command.id === "nav:/accounts");
    assert.ok(engines);
    assert.ok(rules);
    assert.ok(accounts);
    for (const engine of ["codex", "claude", "grok", "kimi"]) {
      assert.ok(engines.keywords?.includes(engine));
      assert.ok(rules.keywords?.includes(engine));
      assert.ok(accounts.keywords?.includes(engine === "codex" ? "chatgpt" : engine));
    }
    assert.match(rules.description ?? "", /AGENTS\.md.*CLAUDE\.md/);
    for (const destination of NAV) {
      assert.ok(STATIC_COMMANDS.find((command) => command.id === `nav:${destination.route}`)?.description);
    }
  });

  it("reaches every account section from its own page, never the retired sub-pages", () => {
    const hrefs = DEEP_NAV.map((entry) => entry.href);
    for (const hash of ["#security", "#appearance", "#devices"]) assert.ok(hrefs.includes(`/account${hash}`));
    assert.ok(!hrefs.some((href) => /^\/account\/(password|passkeys|theme|devices)/.test(href)));
  });
});

describe("switched-off engines", () => {
  it("tags every engine-specific view with its engine", () => {
    for (const entry of DEEP_NAV) {
      const engine = new URLSearchParams(entry.href.split("#")[0].split("?")[1] ?? "").get("engine");
      if (engine) assert.equal(entry.engine, engine, entry.href);
    }
    for (const type of ["subagents", "commands", "output-styles"]) {
      assert.equal(DEEP_NAV.find((entry) => entry.href === `/library?type=${type}`)?.engine, "claude");
    }
  });

  it("offers none of an engine's views while it is off, recents included, but keeps the switch itself", () => {
    const off = new Set(["grok", "claude"]);
    const offered = forFleet([...buildRecentCommands(["deep:/engines?engine=grok#grok-native-settings"]), ...STATIC_COMMANDS], (engine) => !off.has(engine));
    const ids = offered.map((command) => command.id);
    assert.ok(!ids.some((id) => /engine=(grok|claude)|type=(subagents|commands|output-styles)/.test(id)), ids.filter((id) => /grok|claude/.test(id)).join(", "));
    assert.ok(ids.includes("deep:/engines?engine=codex#codex-native-settings"));
    assert.ok(ids.includes("deep:/engines#engine-state"));
    assert.equal(forFleet(STATIC_COMMANDS, () => true).length, STATIC_COMMANDS.length);
  });

  it("offers an action only to a role whose route accepts it", () => {
    const ids = (held: string[]) => forRole(STATIC_COMMANDS, (capability) => held.includes(capability)).map((command) => command.id);
    const actions = ["action:new-host", "action:quick-vm", "action:new-project", "action:provider-sign-in", "action:new-api-key"];
    assert.deepEqual(actions.filter((id) => ids([]).includes(id)), []);
    assert.deepEqual(actions.filter((id) => ids(["hosts.manage"]).includes(id)), ["action:quick-vm"]);
    assert.deepEqual(actions.filter((id) => ids(["auth.login"]).includes(id)), [], "sign-in needs both capabilities");
    assert.deepEqual(actions.filter((id) => ids(["auth.login", "auth.manage"]).includes(id)), ["action:provider-sign-in"]);
    assert.ok(ids([]).includes("action:open-shortcuts"));
    assert.equal(forRole(STATIC_COMMANDS, () => true).length, STATIC_COMMANDS.length);
  });

  it("names no engine in a description that is shown whichever engines are on", () => {
    for (const command of STATIC_COMMANDS.filter((candidate) => !candidate.engine)) {
      assert.doesNotMatch(command.description ?? "", /\b(Codex|Grok|Kimi Code|ChatGPT|OpenAI)\b/, command.id);
    }
  });
});

describe("engine settings are searchable", () => {
  const anchorsModule: string = "../engines/engine-anchors.ts";
  const componentsDir = fileURLToPath(new URL("..", import.meta.url));
  const enginesPage = fileURLToPath(new URL("../../../routes/(providers)/engines/+page.svelte", import.meta.url));

  /** A simplified form of the palette's match: the query is a substring of the label, description or a keyword. */
  function search(query: string): string[] {
    const needle = query.toLowerCase();
    return STATIC_COMMANDS.filter((cmd) =>
      [cmd.label, cmd.description ?? "", ...(cmd.keywords ?? [])].some((text) => text.toLowerCase().includes(needle)),
    ).map((cmd) => cmd.id);
  }

  function readSvelte(dir: string): string {
    return readdirSync(dir, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? readSvelte(join(dir, e.name)) : e.name.endsWith(".svelte") ? readFileSync(join(dir, e.name), "utf8") : ""))
      .join("\n");
  }

  it("finds each Settings row by its old or technical name", () => {
    assert.ok(search("auto-update").includes("deep:/settings?group=rollout#auto-update"));
    assert.ok(search("reverse dns").includes("deep:/settings?group=hosts#reverse-dns"));
    assert.ok(search("look up host names").includes("deep:/settings?group=hosts#reverse-dns"));
  });

  it("finds Codex async compaction by English and German terms", () => {
    for (const term of ["compaction", "async", "compact", "kompakt", "kompaktierung"]) {
      assert.ok(
        search(term).includes("deep:/engines?engine=codex#codex-async-compaction"),
        `"${term}" does not reach the async compaction setting`,
      );
    }
  });

  it("sends every /engines entry to the tab that holds its anchor", async () => {
    const { tabEngineForHash } = (await import(anchorsModule)) as typeof import("../engines/engine-anchors");
    const entries = DEEP_NAV.filter((entry) => entry.href.startsWith("/engines"));
    assert.ok(entries.length >= 8, `only ${entries.length} /engines entries`);
    for (const entry of entries) {
      const [path, hash = ""] = entry.href.split("#");
      const engine = new URLSearchParams(path.split("?")[1] ?? "").get("engine");
      if (hash === "engine-state") {
        assert.equal(engine, null, entry.href);
        continue;
      }
      assert.equal(tabEngineForHash(hash), engine, `${entry.href}: query engine disagrees with the anchor's tab`);
    }
  });

  it("targets ids that exist in the page source", () => {
    const source = readSvelte(componentsDir);
    for (const id of ["codex-async-compaction", "cdx-silent", "claude-client", "claude-own-memory", "claude-feedback-survey"]) {
      assert.ok(source.includes(`id="${id}"`), `no element with id="${id}"`);
    }
    assert.ok(readFileSync(enginesPage, "utf8").includes('id="engine-state"'));
    // The per-engine ids are template literals; check the template instead of the expansion.
    assert.ok(source.includes('`${engine}-${profiles ? "profile" : "native"}-settings`'));
  });
});

describe("deep-link navigation commands", () => {
  const routesDir = fileURLToPath(new URL("../../../routes", import.meta.url));

  /** Segment patterns of every `+page.svelte` under `src/routes`. */
  function collectRoutes(dir: string, segments: string[], out: string[][]): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name === "+page.svelte")) {
      out.push(segments);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        collectRoutes(join(dir, entry.name), [...segments, ...(/^\(.*\)$/.test(entry.name) ? [] : [entry.name])], out);
      }
    }
  }

  const routes: string[][] = [];
  collectRoutes(routesDir, [], routes);

  /** True if `href` (query string stripped) resolves to one of those routes. */
  function resolves(href: string): boolean {
    const wanted = href.split("?")[0].split("/").filter(Boolean);
    return routes.some(
      (route) =>
        route.length === wanted.length &&
        route.every((segment, i) => segment.startsWith("[") || segment === wanted[i]),
    );
  }

  // Deep links name a filtered view or a section of a page by query or hash;
  // the route itself is what has to exist.
  const deepIds = STATIC_COMMANDS.filter((cmd) => cmd.id.startsWith("deep:")).map((cmd) => cmd.id);
  const deepHrefs = DEEP_NAV.map((entry) => entry.href.split("#")[0]);
  const navIds = NAV.map((item) => `nav:${item.route}`);

  it("found the route tree and the deep-link entries", () => {
    assert.ok(routes.length > 10, `only ${routes.length} routes discovered under ${routesDir}`);
    assert.ok(deepHrefs.length >= 10, `only ${deepHrefs.length} deep-link commands in the registry`);
    assert.equal(deepIds.length, DEEP_NAV.length);
    assert.equal(resolves("/dashboard"), true);
    assert.equal(resolves("/engines"), true);
    assert.equal(resolves("/hosts/42"), true);
    assert.equal(resolves("/hosts/42/nope"), false);
  });

  it("points every deep-link href at a real page", () => {
    // Renaming a route directory otherwise leaves the palette entry 404ing.
    for (const href of deepHrefs) {
      assert.ok(resolves(href), `deep link ${href} has no +page.svelte`);
    }
  });

  it("keeps the ids built from those hrefs clear of the NAV-derived ones", () => {
    assert.ok(navIds.length >= 5, `only ${navIds.length} NAV items to collide with`);
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const id of [...navIds, ...deepIds]) {
      if (seen.has(id)) duplicates.push(id);
      seen.add(id);
    }
    assert.deepEqual(duplicates, []);
  });
});

describe("listCommands", () => {
  const command = (id: string, more: Partial<PaletteCommand> = {}): PaletteCommand => ({ id, label: id, group: "Projects", run() {}, ...more });
  /** What the search lists, flat: "Group: row, row" in the order it is read. */
  const listed = (query: string, found: PaletteCommand[] = [], commands = STATIC_COMMANDS) =>
    listCommands(commands, found, query, computeCommandScore).map(([group, rows]) => [group, rows.map((row) => row.name ?? row.label)] as const);
  const rows = (query: string, found?: PaletteCommand[]) => listed(query, found).flatMap(([, names]) => names);

  it("opens with what was used last, what to do and the pages, not with every view inside them", () => {
    const recents = buildRecentCommands(["deep:/engines?engine=grok#grok-native-settings"]);
    const groups = listed("", [command("project"), command("renew", { group: "Actions" })], [...recents, ...STATIC_COMMANDS]);
    assert.deepEqual(groups.map(([group]) => group), ["Recent", "Actions", "Navigation", "Theme"]);
    assert.deepEqual(groups[0]![1], ["Grok native settings"]);
    assert.equal(groups[1]![1][0], "renew", "what the fleet needs stands before the fixed actions");
    assert.deepEqual(groups[2]![1], NAV.map((item) => item.label));
  });

  it("puts the page of that name first, then what only mentions it", () => {
    assert.equal(rows("hosts")[0], "Hosts");
    assert.equal(rows("Engines")[0], "Engines");
    assert.equal(rows("go to agents")[0], "Agents");
    assert.equal(rows("dark mode")[0], "Dark theme");
  });

  it("puts a setting before the page that lists it", () => {
    assert.deepEqual(rows("canary"), ["Updates", "Settings"]);
    assert.deepEqual(rows("auto-update"), ["Automatic updates", "Settings"]);
  });

  it("finds words that stand in different parts of a row, and a piece of a word", () => {
    assert.deepEqual(rows("claude permissions"), ["Claude options"]);
    assert.equal(rows("survey")[0], "Feedback questions from Claude");
    assert.equal(rows("auto memory")[0], "Claude's own memory");
    assert.deepEqual(rows("oauth"), ["Connectors"]);
    assert.equal(rows("ssagi")[0], "Messaging");
  });

  it("guesses from scattered letters only while nothing really matches", () => {
    assert.equal(rows("hsts")[0], "Hosts");
    assert.ok(rows("hsts").length <= 5);
    assert.ok(!rows("dns").includes("Codex native settings"));
    assert.deepEqual(rows("why is web01 offline"), []);
  });

  it("keeps what a fleet list found by a field the row does not show, and the question for Chatty last", () => {
    const question = command("question", { group: "Chatty" });
    const found = [question, command("Crane"), command("web01.example.com", { group: "Hosts" })];
    assert.deepEqual(rows("lovelace", found), ["web01.example.com", "Crane", "question"]);
    assert.equal(rows("web01", found)[0], "web01.example.com");
    assert.equal(rows("host", found).at(-1), "question");
  });
});

describe("groupOrder", () => {
  it("ranks each group by its position in COMMAND_GROUPS", () => {
    COMMAND_GROUPS.forEach((group, index) => {
      assert.equal(groupOrder(group), index);
    });
  });

  it("is -1 for a group that is not declared", () => {
    assert.equal(groupOrder("Bookmarks" as CommandGroup), -1);
  });
});

describe("buildRecentCommands", () => {
  it("is empty without recorded ids", () => {
    assert.deepEqual(buildRecentCommands([]), []);
  });

  it("keeps the ids in the order they were given, not registry order", () => {
    // "theme:system" trails "action:quick-vm" in STATIC_COMMANDS.
    const recents = buildRecentCommands(["theme:system", "action:quick-vm"]);
    assert.deepEqual(
      recents.map((cmd) => cmd.id),
      ["recent:theme:system", "recent:action:quick-vm"],
    );
  });

  it("drops ids no static command answers to", () => {
    const recents = buildRecentCommands(["action:new-host", "nav:/retired", "theme:light"]);
    assert.deepEqual(
      recents.map((cmd) => cmd.id),
      ["recent:action:new-host", "recent:theme:light"],
    );
  });

  it("copies the matched command into the Recent group without touching it", () => {
    const original = STATIC_COMMANDS.find((cmd) => cmd.id === "action:open-shortcuts");
    assert.ok(original);

    const [recent] = buildRecentCommands(["action:open-shortcuts"]);
    assert.ok(recent);
    assert.equal(recent.id, "recent:action:open-shortcuts");
    assert.equal(recent.group, "Recent");
    // Shallow copy: everything else is the very same value.
    assert.equal(recent.label, original.label);
    assert.equal(recent.hint, original.hint);
    assert.equal(recent.icon, original.icon);
    assert.equal(recent.keywords, original.keywords);
    assert.equal(recent.run, original.run);

    assert.equal(original.id, "action:open-shortcuts");
    assert.equal(original.group, "Actions");
  });
});

describe("buildDynamicSources", () => {
  const HOSTS: QuickHost[] = [
    { id: 1, fqdn: "alpha.example.com", status: "online" },
    { id: 2, fqdn: "beta.example.com", status: "degraded" },
    { id: 3, fqdn: "gamma.internal", status: null },
  ];
  const PROJECTS: QuickProject[] = [
    {
      slug: "orchestrator",
      name: "Control plane",
      title: "Fleet console",
      description: "Runs everything",
    },
    { slug: "wrappers", name: null, title: null, description: null },
  ];
  const SKILLS: QuickSkill[] = [
    {
      slug: "crane-deploy",
      name: "legacy-id",
      display_name: "Ship the API",
      description: "Rolls out a build",
    },
    { slug: "triage", name: null, display_name: null, description: null },
  ];
  const USERS: QuickUser[] = [
    { id: 4242, username: "ada", name: "Ada Lovelace", email: "ada@corp.example" },
    { id: 7, username: "grace", name: null, email: null },
  ];

  const all = () => sourcesFor({ hosts: HOSTS, projects: PROJECTS, skills: SKILLS, users: USERS });

  it("exposes one source per quick-search entity", () => {
    assert.equal(all().length, 4);
  });

  describe("hosts", () => {
    const source = () => all()[0]!;

    it("filters case-insensitively on fqdn and status", async () => {
      assert.deepEqual(await ids(source(), "ALPHA"), ["host:1"]);
      assert.deepEqual(await ids(source(), "example.COM"), ["host:1", "host:2"]);
      assert.deepEqual(await ids(source(), "Degraded"), ["host:2"]);
      assert.deepEqual(await ids(source(), "nothing"), []);
    });

    it("returns every host for an empty query", async () => {
      assert.deepEqual(await ids(source(), ""), ["host:1", "host:2", "host:3"]);
    });
  });

  describe("projects", () => {
    const source = () => all()[1]!;

    it("filters case-insensitively on slug, name, title and description", async () => {
      assert.deepEqual(await ids(source(), "ORCHEST"), ["project:orchestrator"]);
      assert.deepEqual(await ids(source(), "control"), ["project:orchestrator"]);
      assert.deepEqual(await ids(source(), "CONSOLE"), ["project:orchestrator"]);
      assert.deepEqual(await ids(source(), "everything"), ["project:orchestrator"]);
      assert.deepEqual(await ids(source(), "WRAPP"), ["project:wrappers"]);
    });

    it("returns every project for an empty query", async () => {
      assert.deepEqual(await ids(source(), ""), ["project:orchestrator", "project:wrappers"]);
    });
  });

  describe("skills", () => {
    const source = () => all()[2]!;

    it("filters case-insensitively on slug, name, display_name and description", async () => {
      assert.deepEqual(await ids(source(), "CRANE-"), ["skill:crane-deploy"]);
      assert.deepEqual(await ids(source(), "legacy"), ["skill:crane-deploy"]);
      assert.deepEqual(await ids(source(), "ship the"), ["skill:crane-deploy"]);
      assert.deepEqual(await ids(source(), "ROLLS"), ["skill:crane-deploy"]);
      assert.deepEqual(await ids(source(), "Triage"), ["skill:triage"]);
    });

    it("returns every skill for an empty query", async () => {
      assert.deepEqual(await ids(source(), ""), ["skill:crane-deploy", "skill:triage"]);
    });
  });

  describe("users", () => {
    const source = () => all()[3]!;

    it("filters case-insensitively on username, name and email", async () => {
      assert.deepEqual(await ids(source(), "GRACE"), ["user:7"]);
      assert.deepEqual(await ids(source(), "lovelace"), ["user:4242"]);
      assert.deepEqual(await ids(source(), "CORP.example"), ["user:4242"]);
      // The id is not one of the searched fields.
      assert.deepEqual(await ids(source(), "4242"), []);
    });

    it("returns every user for an empty query", async () => {
      assert.deepEqual(await ids(source(), ""), ["user:4242", "user:7"]);
    });
  });

  describe("with more rows than the palette shows", () => {
    const sources = () =>
      sourcesFor({
        hosts: many((n) => ({ id: n, fqdn: `host-${n}.example.com`, status: "online" })),
        projects: many((n) => ({ slug: `project-${n}` })),
        skills: many((n) => ({ slug: `skill-${n}` })),
        users: many((n) => ({ id: n, username: `user-${n}` })),
      });

    it("caps every source at twelve results", async () => {
      for (const source of sources()) {
        assert.equal((await source("")).length, 12);
      }
    });

    it("keeps the first twelve rows, in order", async () => {
      const [hostSource] = sources();
      assert.ok(hostSource);
      assert.deepEqual(
        await ids(hostSource, "example.com"),
        Array.from({ length: 12 }, (_, n) => `host:${n}`),
      );
    });
  });
});
