import { beforeAll, describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectRegisteredRoutes,
  expressionAt,
  firstArgument,
  inComment,
  matchingBracket,
  type RegisteredRoute,
  skipTypeArguments,
  sourceFiles,
  STRING_LITERAL,
} from './registered-routes.js';

/**
 * The admin UI reaches the backend through literal path strings in
 * `frontend/src/lib` and `frontend/src/routes` (`api.get("/admin/runner")`,
 * `` api.post(`/admin/hosts/${id}`) ``), and `api/src/routes` registers absolute
 * Fastify paths with no `register` prefixes — so the two sides can be compared
 * as text. Nothing did:
 * `frontend.check` only typechecks, `api.test` never looked at the frontend,
 * and renaming or dropping an admin endpoint left the dashboard 404ing with a
 * fully green gate.
 *
 * This scan resolves each call's path argument (module-local `const` paths and
 * path builders included), turns `${…}` segments into `:param`, and fails when
 * no route registered with the called verb can serve the result — an `api.post`
 * to a GET-only route 404s in the browser just as loudly as a dropped path.
 * `*.test.ts` files under those trees are skipped: the paths a spec hands its
 * fetch stub are fixtures, not calls the admin UI makes.
 *
 * Route components are scanned alongside the library because sign-in lives
 * entirely in `routes/login/+page.svelte` — its three `/admin/auth/…` posts
 * pass through no `lib` wrapper, so a scan rooted at `lib` alone would let a
 * rename break the login page with nothing failing.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
/** Trees the admin UI calls the API from, relative to the repository root. */
const FRONTEND_ROOTS = ['frontend/src/lib', 'frontend/src/routes'];

/**
 * Called endpoints — `METHOD /path`, `ANY_METHOD` for `apiFetch` — that
 * deliberately reach no Fastify route, and why: static assets and the like.
 * Empty today: `/admin/manual/*` looks like a static file tree but is served by
 * `registerAdminManualRoutes`.
 */
const NON_ROUTE_ENDPOINTS: Record<string, string> = {
  'GET /admin/projects/:param/board': 'The 1.0 board page (card #3): P5 removed its card routes and the P7 console page, which replaces this caller, merges right after. Remove these entries when P7 lands.',
  'POST /admin/projects/:param/board/cards': 'The 1.0 board page (card #3): P5 removed its card routes and the P7 console page, which replaces this caller, merges right after. Remove these entries when P7 lands.',
  'POST /admin/projects/:param/board/cards/:param': 'The 1.0 board page (card #3): P5 removed its card routes and the P7 console page, which replaces this caller, merges right after. Remove these entries when P7 lands.',
  'POST /admin/projects/:param/board/cards/:param/move': 'The 1.0 board page (card #3): P5 removed its card routes and the P7 console page, which replaces this caller, merges right after. Remove these entries when P7 lands.',
  'POST /admin/projects/:param/board/cards/:param/release': 'The 1.0 board page (card #3): P5 removed its card routes and the P7 console page, which replaces this caller, merges right after. Remove these entries when P7 lands.',
  'DELETE /admin/projects/:param/board/cards/:param': 'The 1.0 board page (card #3): P5 removed its card routes and the P7 console page, which replaces this caller, merges right after. Remove these entries when P7 lands.',
};

/** Files that call a path built at runtime, and what feeds that path. */
const RUNTIME_PATH_CALLERS: Record<string, string> = {
  'frontend/src/lib/components/settings/RtkPolicyRow.svelte': 'endpoint selects fleet or host RTK policy POST by engine; RTK policy route tests and output-filtering browser tests cover each scope.',
  'frontend/src/lib/components/settings/RtkSettings.svelte': 'targetHost selects fleet or host RTK policy GET; RTK route tests cover both scopes and all three engines.',

  'frontend/src/lib/components/settings/QuotaPolicyEditor.svelte': 'Reactive account or engine policy endpoint; quota-policy route tests and account/engine browser flows exercise GET and PUT.',
  'frontend/src/lib/components/library/ArtifactEditor.svelte': 'cfg.api is a typed ClaudeArtifactApi selected from ARTIFACT_APIS; its get/delete methods and literal routes live in lib/api/claudeArtifacts.ts.',
  'frontend/src/lib/components/library/library-types.ts': 'api is a ClaudeArtifactApi, not the raw HTTP client; create/remove call its typed artifact store/delete methods.',
  'frontend/src/lib/components/portal/AttachmentList.svelte': 'attachmentBase selects session or shared-room URLs; room and direct-chat browser tests exercise both access paths.',
  'frontend/src/lib/components/portal/ChatUploads.svelte': 'attachmentBase selects session or shared-room upload/delete paths; server tests verify room and author binding.',
  'frontend/src/lib/components/portal/NewRoom.svelte': 'roomRoot targets the registered shared-chat create endpoint, exercised by admin-room-chats browser tests.',
  'frontend/src/lib/components/portal/RoomConversation.svelte': 'roomRoot builds shared-chat read/seen/send/manage operations; browser and MySQL tests cover these paths.',
  'frontend/src/lib/components/portal/MessageSearch.svelte': 'searchPath builds GET /admin/agent-messaging/search with an encoded query string; room-chat route tests cover the admin search route.',
  'frontend/src/lib/portal/chat-files.ts': 'attachmentBase selects session or room uploads, chunks and sealing; room API and existing attachment tests exercise the contracts.',

  'frontend/src/lib/api/nativeSettings.ts': 'Engine selects /admin/config, /admin/claude/config /admin/grok/config or /admin/kimi/config; the table below executes GET plus POST /render and /store for every engine and checks registered routes.',
  'frontend/src/lib/api/watchdogs.ts': 'Reactive target queries and versioned disable IDs use Watchdog routes; API and browser tests cover activation and disable.',
  'frontend/src/lib/api/schedules.ts': 'Schedule list pagination and detail IDs derive from reactive stores; schedule API and route tests cover methods, versions and target paths.',
  'frontend/src/lib/api/agentSessions.ts': 'A shared bounded GET helper receives the literal session list and encoded session timeline paths from the query builders; browser tests cover both routes and selection changes.',
  'frontend/src/lib/api/client.ts':
    'the client itself — every wrapper forwards the path its caller passed',
  'frontend/src/lib/api/memories.ts':
    'recordPath() builds /admin/memories/:scope and /admin/memories/:scope/:recordId from its arguments',
  'frontend/src/lib/api/settings.ts':
    'makeToggle() posts to the path its caller passes — each one is also read by a literal api.get here',
};

/** Marks a `${…}` the scan could not resolve to a string. */
const UNKNOWN = '\u0000';
/** A path segment that is a resolved `${…}` — it matches any route segment. */
const PARAM = ':param';
/**
 * The verb of an `apiFetch` call: its caller picks the method through `init`,
 * so the scan cannot read one off the call and matches any registered verb.
 */
const ANY_METHOD = '*';

interface CallSite {
  /** Path relative to the repository root. */
  file: string;
  line: number;
  /** Uppercase HTTP method the call issues, or `ANY_METHOD`. */
  method: string;
  /** Every path the call can request, or null when it is not statically known. */
  paths: string[] | null;
}

/** The `METHOD /path` key a call site's path is reported and allowlisted under. */
function endpointOf(method: string, path: string): string {
  return `${method} ${path}`;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const ARROW_BODY = /^(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]*)?=>/;

/** Text of the module-local `const <name> = …` initializer, or null. */
function declarationOf(name: string, source: string): string | null {
  const declaration = new RegExp(`\\b(?:const|let)\\s+${name}\\b[^=\\n]*=`).exec(source);
  if (!declaration) return null;
  const text = expressionAt(source, declaration.index + declaration[0].length).trim();
  return text.replace(/\s+as\s+const$/, '');
}

/** Top-level `key: value` pairs of an object literal, in source order. */
function objectEntries(objectText: string): { key: string; value: string }[] {
  const close = matchingBracket(objectText, 0);
  if (!objectText.startsWith('{') || close === -1) return [];
  const body = objectText.slice(1, close);
  const entries: { key: string; value: string }[] = [];
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && /[A-Za-z_$]/.test(c) && (i === 0 || /[,\s]/.test(body[i - 1]!))) {
      const name = /^[\w$]+/.exec(body.slice(i))![0];
      let after = i + name.length;
      while (/\s/.test(body[after] ?? '')) after++;
      if (body[after] === ':') {
        entries.push({ key: name, value: expressionAt(body, after + 1).replace(/,\s*$/, '').trim() });
      }
      i = after;
    }
  }
  return entries;
}

/** Every string an expression can evaluate to, or null when it is dynamic. */
function valuesOf(expression: string, source: string, depth = 0): string[] | null {
  const text = expression.trim();
  if (depth > 6 || !text) return null;

  const literal = STRING_LITERAL.exec(text);
  if (literal) return [literal[2]!];

  if (text.length > 1 && text.startsWith('`') && text.endsWith('`')) {
    return expandTemplate(text.slice(1, -1), source, depth);
  }

  if (ARROW_BODY.test(text)) {
    return valuesOf(text.slice(text.indexOf('=>') + 2), source, depth + 1);
  }

  if (IDENTIFIER.test(text)) {
    const declaration = declarationOf(text, source);
    return declaration === null ? null : valuesOf(declaration, source, depth + 1);
  }

  // `OBJ.prop`, `OBJ[expr]` and `OBJ.prop(args)` — object literals of paths and
  // path builders (`manualEndpoints.article(slug)`, `PREFIX[engine]`).
  const member = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*)|\[[^\]]*\])/.exec(text);
  if (member) {
    const object = declarationOf(member[1]!, source);
    if (object === null) return null;
    const entries = objectEntries(object);
    const selected = member[2] ? entries.filter((e) => e.key === member[2]) : entries;
    if (!selected.length) return null;
    const values = selected.map((entry) => valuesOf(entry.value, source, depth + 1));
    return values.some((v) => v === null) ? null : values.flatMap((v) => v!);
  }

  return null;
}

/** Every string a template literal body can produce; `${…}` it cannot resolve become `UNKNOWN`. */
function expandTemplate(body: string, source: string, depth: number): string[] {
  let produced = [''];
  let literal = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '$' && body[i + 1] === '{') {
      const end = matchingBracket(body, i + 1);
      const substituted = (end === -1 ? null : valuesOf(body.slice(i + 2, end), source, depth + 1)) ?? [
        UNKNOWN,
      ];
      const prefix = literal;
      produced = produced.flatMap((head) => substituted.map((value) => head + prefix + value));
      literal = '';
      i = end === -1 ? body.length : end;
      continue;
    }
    literal += body[i];
  }
  const suffix = literal;
  return produced.map((head) => head + suffix);
}

/**
 * Turn a resolved path into route shape: drop the query string, and replace
 * whole `${…}` segments with `:param`. A trailing unresolved `${…}` is a query
 * builder (`` `/admin/logs${qs}` ``); anywhere else it makes the path unknown.
 */
function normalizePath(raw: string): string | null {
  const query = raw.indexOf('?');
  const path = query === -1 ? raw : raw.slice(0, query);
  if (!path.startsWith('/')) return null;
  const segments = path.split('/');
  const normalized: string[] = [];
  for (const [index, segment] of segments.entries()) {
    if (!segment.includes(UNKNOWN)) normalized.push(segment);
    else if (segment === UNKNOWN) normalized.push(PARAM);
    else if (index === segments.length - 1 && segment.endsWith(UNKNOWN)) {
      normalized.push(segment.slice(0, -UNKNOWN.length));
    } else return null;
  }
  return normalized.join('/');
}

const CALLER = /\b(?:api\.(get|post|put|patch|delete)|apiFetch)\b/g;

function collectCallSites(): CallSite[] {
  const sites: CallSite[] = [];
  for (const root of FRONTEND_ROOTS) {
    for (const file of sourceFiles(join(REPO, root), ['.ts', '.svelte'])) {
      // A spec's fetch-stub fixtures are not admin UI call sites.
      if (file.endsWith('.test.ts')) continue;
      const source = readFileSync(join(REPO, root, file), 'utf8');
      for (const match of source.matchAll(CALLER)) {
        const at = match.index;
        // `export async function apiFetch<T>(path, …)` declares the client.
        if (source.slice(0, at).trimEnd().endsWith('function') || inComment(source, at)) continue;
        const open = skipTypeArguments(source, at + match[0].length);
        if (source[open] !== '(') continue;
        const argument = firstArgument(source, open);
        const resolved = argument === null ? null : valuesOf(argument, source);
        const normalized = resolved?.map(normalizePath) ?? null;
        sites.push({
          file: `${root}/${file}`,
          line: source.slice(0, at).split('\n').length,
          method: match[1] ? match[1].toUpperCase() : ANY_METHOD,
          paths: normalized?.some((path) => path === null) ? null : (normalized as string[] | null),
        });
      }
    }
  }
  return sites;
}

/**
 * True when `route` can serve a `method` call to `called`: the verbs must agree
 * (`ANY_METHOD` agrees with all of them) and `:param` on either side matches
 * any segment.
 */
function servedBy(method: string, called: string, route: RegisteredRoute): boolean {
  if (method !== ANY_METHOD && method !== route.method) return false;
  const call = called.split('/');
  const registered = route.path.split('/');
  if (call.length !== registered.length) return false;
  return call.every(
    (segment, index) =>
      segment === PARAM || registered[index]!.startsWith(':') || segment === registered[index],
  );
}

const sites = collectCallSites();
const routes = collectRegisteredRoutes();
const routePaths = routes.map((route) => route.path);
const calledPaths = new Set(sites.flatMap((site) => site.paths ?? []));
const calledEndpoints = new Set(
  sites.flatMap((site) => (site.paths ?? []).map((path) => endpointOf(site.method, path))),
);

describe('frontend API path coverage', () => {
  it('extracts the calls and routes it is meant to compare', () => {
    // A scan that silently matches nothing would pass every other assertion.
    expect(sites.length).toBeGreaterThan(140);
    expect(routePaths.length).toBeGreaterThan(150);
    expect(routePaths).toContain('/admin/runner/run');
    expect(calledPaths.has('/admin/runner/run')).toBe(true);
    // Resolved through a module-local const, an object literal and a builder.
    expect(calledPaths.has('/admin/projects/:param/notes/:param')).toBe(true);
    expect(calledPaths.has('/admin/openai/keys')).toBe(true);
    expect(calledPaths.has('/admin/claude/keys')).toBe(true);
    expect(calledPaths.has('/admin/manual/article/:param')).toBe(true);
    // Query strings are not path segments.
    expect(calledPaths.has('/admin/memories/audit')).toBe(true);
    // The verb travels with the path, so a GET-only route cannot absorb a POST.
    expect(calledEndpoints.has('DELETE /admin/agents/versions/:param')).toBe(true);
    expect(calledEndpoints.has('DELETE /admin/users/:param')).toBe(true);
    // Called from a route component, not the library — sign-in is the whole reason
    // `frontend/src/routes` is scanned.
    expect(calledEndpoints.has('POST /admin/auth/login/method')).toBe(true);
    expect(calledEndpoints.has('POST /admin/auth/passkey/login/options')).toBe(true);
    expect(calledEndpoints.has('POST /admin/auth/passkey/login')).toBe(true);
  });

  it('registers a route for every method and path the admin UI calls', () => {
    const missing = sites.flatMap((site) =>
      (site.paths ?? [])
        .filter(
          (path) =>
            !(endpointOf(site.method, path) in NON_ROUTE_ENDPOINTS) &&
            !routes.some((route) => servedBy(site.method, path, route)),
        )
        .map((path) => `${site.file}:${site.line} calls ${endpointOf(site.method, path)}`),
    );
    expect(
      missing,
      'register the method and path under api/src/routes, fix the call, ' +
        'or record it in NON_ROUTE_ENDPOINTS here with a reason',
    ).toEqual([]);
  });

  it('accounts for every call whose path is built at runtime', () => {
    const unexplained = sites
      .filter((site) => site.paths === null && !(site.file in RUNTIME_PATH_CALLERS))
      .map((site) => `${site.file}:${site.line}`);
    expect(
      unexplained,
      'call a literal path, or record the file in RUNTIME_PATH_CALLERS with a reason',
    ).toEqual([]);
  });

  it('keeps both allowlists free of stale entries', () => {
    const stale = [
      ...Object.keys(NON_ROUTE_ENDPOINTS).filter((endpoint) => {
        const space = endpoint.indexOf(' ');
        const [method, path] = [endpoint.slice(0, space), endpoint.slice(space + 1)];
        return (
          !calledEndpoints.has(endpoint) || routes.some((route) => servedBy(method, path, route))
        );
      }),
      ...Object.keys(RUNTIME_PATH_CALLERS).filter(
        (file) => !sites.some((site) => site.file === file && site.paths === null),
      ),
    ];
    expect(stale).toEqual([]);
    for (const reason of [...Object.values(NON_ROUTE_ENDPOINTS), ...Object.values(RUNTIME_PATH_CALLERS)]) {
      expect(reason.trim()).not.toBe('');
      expect(reason).not.toContain('\n');
    }
  });
});

describe('native settings runtime endpoint coverage', () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let nativeSettingsApi: {
    get(engine: string): Promise<unknown>;
    render(engine: string, settings: Record<string, unknown>): Promise<unknown>;
    store(engine: string, settings: Record<string, unknown>, sha: string | null, revision: string | null): Promise<unknown>;
  };
  beforeAll(async () => {
    vi.doMock(join(REPO, 'frontend/src/lib/api/client.ts'), () => ({
      api: {
        get: async (path: string) => { calls.push({ method: 'GET', path }); },
        post: async (path: string, body: unknown) => { calls.push({ method: 'POST', path, body }); },
      },
    }));
    // Dynamic loading executes the actual frontend helper without pulling its
    // browser client (or the frontend TypeScript project) into the API build.
    ({ nativeSettingsApi } = await import(join(REPO, 'frontend/src/lib/api/nativeSettings.ts')));
  });

  it.each([
    ['codex', '/admin/config'],
    ['claude', '/admin/claude/config'],
    ['grok', '/admin/grok/config'],
    ['kimi', '/admin/kimi/config'],
  ])('serves every %s config fetch, render and store request', async (engine, path) => {
    calls.length = 0;
    const settings = { native_settings: {} };
    await nativeSettingsApi.get(engine!);
    await nativeSettingsApi.render(engine!, settings);
    await nativeSettingsApi.store(engine!, settings, 'digest', 'revision');
    expect(calls).toEqual([
      { method: 'GET', path },
      { method: 'POST', path: `${path}/render`, body: { settings } },
      { method: 'POST', path: `${path}/store`, body: { settings, sha256: 'digest', expected_revision: 'revision' } },
    ]);
    for (const call of calls) {
      expect(routes.some(route => servedBy(call.method, call.path, route)), endpointOf(call.method, call.path)).toBe(true);
    }
  });
});
